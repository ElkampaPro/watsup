/**
 * WatsUp Streamer - engine.js
 * High-performance, zero-browser WhatsApp client engine.
 * Connects directly using @whiskeysockets/baileys raw websockets.
 * Exposes a secure localhost REST API to interface with local frontend wrappers.
 */

const http = require('http');
const https = require('https');
const express = require('express');
const {
    default: makeWASocket,
    proto,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    MEDIA_PATH_MAP,
    DEFAULT_ORIGIN,
    encodeBase64EncodedStringForUpload
} = require('@whiskeysockets/baileys');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { Transform } = require('stream');

// Import modularized utility functions
const jidUtils = require('./jid_utils.js');
const secureFs = require('./secure_fs.js');
const ipcSecurity = require('./ipc_security.js');
const loggerModule = require('./logger.js');

const formatJid = jidUtils.formatJid;
const secureAtomicWriteFile = secureFs.secureAtomicWriteFile;
const secureAtomicWriteJson = secureFs.secureAtomicWriteJson;
const formatErrorBriefly = loggerModule.formatErrorBriefly;
const sanitizePayload = loggerModule.sanitizePayload;
const createSanitizedLogger = loggerModule.createSanitizedLogger;

function handleBackgroundError(reason, logger = console) {
    const brief = formatErrorBriefly(reason);
    const sanitizedReason = sanitizePayload(reason);
    if (brief.includes('init queries Timed Out') || brief.includes('Timed Out')) {
        logger.warn(`[Engine] Connection Warning (init queries Timed Out): ${brief}`);
    } else {
        logger.error(`[Engine] Unhandled Rejection: ${brief}`);
        if (reason && typeof reason === 'object') {
            logger.error('[Engine] Sanitized Error Payload:', JSON.stringify(sanitizedReason));
        }
    }
}



const PORT = 5001;

// Path declarations
const authDir = path.join(__dirname, 'auth_info_baileys');
const cachePath = path.join(__dirname, 'contacts_cache.json');
const tokenPath = path.join(__dirname, '.watsup_ipc_token');
const TOKEN_PATTERN = ipcSecurity.TOKEN_PATTERN;
/**
 * Loads a valid IPC token or replaces an invalid/missing token atomically.
 * Passing a custom path keeps tests isolated from the real project token.
 */
function loadOrCreateToken(customTokenPath = tokenPath) {
    return ipcSecurity.loadOrCreateToken(customTokenPath);
}

// Progress monitoring transform stream
class ProgressStream extends Transform {
    constructor(totalBytes, onProgress) {
        super();
        this.totalBytes = totalBytes;
        this.bytesRead = 0;
        this.onProgress = onProgress;
    }

    _transform(chunk, encoding, callback) {
        this.bytesRead += chunk.length;
        const percentage = this.totalBytes > 0
            ? Math.min(Math.round((this.bytesRead / this.totalBytes) * 100), 99) // Cap at 99% until socket resolves
            : 99;
        this.onProgress(this.bytesRead, this.totalBytes, percentage);
        this.push(chunk);
        callback();
    }
}

// Global engine states
let sock = null;
let connectionState = {
    status: 'disconnected', // 'disconnected' | 'connecting' | 'connected'
    userInfo: null,          // Logged-in WhatsApp details
    qrAvailable: false,
    groupsSynced: false
};

let currentSocketGeneration = 0;
let lastSyncedGeneration = -1;
let currentGroupSyncPromise = null;
let currentGroupSyncPromiseGen = -1;

const contactsMap = new Map();

/**
 * Standard utility to fetch extension mimetype without heavy third-party overhead
 */
function getMimeType(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    const mimeTypes = {
        '.mp4': 'video/mp4',
        '.mkv': 'video/x-matroska',
        '.avi': 'video/x-msvideo',
        '.mov': 'video/quicktime',
        '.wmv': 'video/x-ms-wmv',
        '.zip': 'application/zip',
        '.rar': 'application/x-rar-compressed',
        '.tar': 'application/x-tar',
        '.gz': 'application/gzip',
        '.pdf': 'application/pdf',
        '.iso': 'application/x-iso9660-image',
        '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav'
    };
    return mimeTypes[ext] || 'application/octet-stream';
}

/**
 * Loads cached contacts from disk to ensure offline persistence
 */
function loadContactsCache() {
    try {
        if (fs.existsSync(cachePath)) {
            const data = fs.readFileSync(cachePath, 'utf8');
            const cachedList = JSON.parse(data);
            for (const contact of cachedList) {
                if (contact && contact.id) {
                    contactsMap.set(contact.id, contact);
                }
            }
            console.log(`[Cache] Restored ${contactsMap.size} contacts from contacts_cache.json`);
        }
    } catch (err) {
        console.error('[Cache] Error loading contacts cache:', err);
    }
}

/**
 * Saves current memory contacts map to disk cache
 */
function saveContactsCache(overrideContactsMap, overrideCachePath) {
    const activeContactsMap = overrideContactsMap || contactsMap;
    const activeCachePath = overrideCachePath || cachePath;
    try {
        const cachedList = Array.from(activeContactsMap.values());
        secureAtomicWriteJson(activeCachePath, cachedList);
    } catch (err) {
        console.error('[Cache] Error writing contacts cache:', err);
    }
}

/**
 * Deletes authentication credentials directory to allow fresh pairing
 */
function deleteAuthFolder() {
    if (fs.existsSync(authDir)) {
        try {
            fs.rmSync(authDir, { recursive: true, force: true });
            console.log('[Auth] Session credentials directory wiped.');
        } catch (err) {
            console.error('[Auth] Error executing credentials wipe:', err);
        }
    }
}

async function writeQrSecurely(qr, filePath) {
    const buffer = await new Promise((resolve, reject) => {
        const QRCode = require('qrcode');
        QRCode.toBuffer(qr, { width: 260, margin: 1 }, (err, buf) => {
            if (err) reject(err);
            else resolve(buf);
        });
    });
    secureAtomicWriteFile(filePath, buffer);
}

function enforceSecurePermissions(directory = authDir) {
    const extraFiles = directory === authDir ? [
        tokenPath,
        cachePath,
        path.join(__dirname, 'qr.png'),
        path.join(__dirname, 'engine.log'),
        path.join(__dirname, 'ui_error.log'),
        path.join(__dirname, '.watsup_engine.pid')
    ] : [];
    secureFs.enforceSecurePermissions(directory, { extraFiles });
}

function normalizeForCompare(targetPath) {
    let resolved;
    try {
        resolved = fs.realpathSync(targetPath);
    } catch (err) {
        resolved = path.resolve(targetPath);
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isProtectedInternalPath(candidateRealPath, config = {}) {
    if (typeof candidateRealPath !== 'string' || !candidateRealPath.trim()) {
        return false;
    }
    const normalizedCandidate = normalizeForCompare(candidateRealPath);

    const protectedDirs = [authDir];
    if (config.authDir) {
        protectedDirs.push(config.authDir);
    }
    for (const dirPath of protectedDirs) {
        const normalizedDir = normalizeForCompare(dirPath);
        const dirPrefix = normalizedDir.endsWith(path.sep) ? normalizedDir : `${normalizedDir}${path.sep}`;
        if (normalizedCandidate === normalizedDir || normalizedCandidate.startsWith(dirPrefix)) {
            return true;
        }
    }

    const protectedFiles = [
        tokenPath,
        cachePath,
        path.join(__dirname, 'qr.png'),
        path.join(__dirname, 'engine.log'),
        path.join(__dirname, 'engine.log.1'),
        path.join(__dirname, 'ui_error.log'),
        path.join(__dirname, '.watsup_engine.pid'),
        path.join(__dirname, 'engine_out.log'),
        path.join(__dirname, 'engine_err.log')
    ];
    if (config.tokenPath) protectedFiles.push(config.tokenPath);
    if (config.cachePath) protectedFiles.push(config.cachePath);

    for (const filePath of protectedFiles) {
        if (normalizedCandidate === normalizeForCompare(filePath)) {
            return true;
        }
    }

    return false;
}

const FALLBACK_WA_VERSION = [2, 3000, 1058093442];
const VERSION_FETCH_TIMEOUT_MS = 10000;
const RECONNECT_BASE_DELAY_MS = 3000;
const RECONNECT_MAX_DELAY_MS = 30000;

let consecutiveDisconnects = 0;
let reconnectTimer = null;
let isShuttingDown = false;

function isValidVersionTuple(version) {
    return Array.isArray(version) && version.length === 3 && version.every((part) => Number.isInteger(part) && part >= 0);
}

function getReconnectDelayMs(attempt, baseDelayMs = RECONNECT_BASE_DELAY_MS, maxDelayMs = RECONNECT_MAX_DELAY_MS) {
    const safeAttempt = Math.max(0, Number.isInteger(attempt) ? attempt : 0);
    return Math.min(baseDelayMs * Math.pow(2, safeAttempt), maxDelayMs);
}

function buildVersionFetchOptions(timeoutMs) {
    const opts = { timeout: timeoutMs };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        opts.signal = AbortSignal.timeout(timeoutMs);
    }
    return opts;
}

async function resolveWhatsAppVersion(deps = {}) {
    const {
        fetchWaWeb = fetchLatestWaWebVersion,
        fetchBaileys = fetchLatestBaileysVersion,
        fallbackVersion = FALLBACK_WA_VERSION,
        timeoutMs = VERSION_FETCH_TIMEOUT_MS,
        logger = console
    } = deps;

    try {
        const waWeb = await fetchWaWeb(buildVersionFetchOptions(timeoutMs));
        if (waWeb && waWeb.isLatest && isValidVersionTuple(waWeb.version)) {
            logger.log(`[Baileys] Dynamically fetched latest WA Web version: ${waWeb.version.join('.')} (source: wa-web, isLatest: true)`);
            return { version: waWeb.version, isLatest: true, source: 'wa-web' };
        }
        const detail = waWeb?.error ? formatErrorBriefly(waWeb.error) : 'isLatest=false';
        logger.warn(`[Baileys] WA Web version fetch unavailable (${detail}); trying Baileys fallback...`);
    } catch (err) {
        logger.warn(`[Baileys] WA Web version fetch failed (${formatErrorBriefly(err)}); trying Baileys fallback...`);
    }

    try {
        const baileys = await fetchBaileys(buildVersionFetchOptions(timeoutMs));
        if (baileys && baileys.isLatest && isValidVersionTuple(baileys.version)) {
            logger.log(`[Baileys] Dynamically fetched latest WA Web version: ${baileys.version.join('.')} (source: baileys, isLatest: true)`);
            return { version: baileys.version, isLatest: true, source: 'baileys' };
        }
        const detail = baileys?.error ? formatErrorBriefly(baileys.error) : 'isLatest=false';
        logger.warn(`[Baileys] Baileys version fetch unavailable (${detail}); using fallback version.`);
    } catch (err) {
        logger.warn(`[Baileys] Baileys version fetch failed (${formatErrorBriefly(err)}); using fallback version.`);
    }

    const fallbackCopy = [...fallbackVersion];
    logger.warn(`[Baileys] Using fallback WA Web version: ${fallbackCopy.join('.')} (source: fallback, isLatest: false)`);
    return { version: fallbackCopy, isLatest: false, source: 'fallback' };
}

function scheduleReconnect(delayMs) {
    if (isShuttingDown) {
        return;
    }
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (isShuttingDown) {
            return;
        }
        connectToWhatsApp().catch((err) => {
            connectionState.status = 'disconnected';
            connectionState.userInfo = null;
            console.error('[Baileys] Reconnection attempt failed:', formatErrorBriefly(err));
            const retryDelay = getReconnectDelayMs(consecutiveDisconnects++);
            scheduleReconnect(retryDelay);
        });
    }, delayMs);
}

const LIGHTWEIGHT_HISTORY_SYNC_TYPES = new Set([
    proto?.HistorySync?.HistorySyncType?.INITIAL_BOOTSTRAP,
    proto?.HistorySync?.HistorySyncType?.PUSH_NAME,
    proto?.HistorySync?.HistorySyncType?.NON_BLOCKING_DATA
].filter((v) => v !== undefined));

function shouldSyncInitialHistoryMessage(notification) {
    return Boolean(notification && LIGHTWEIGHT_HISTORY_SYNC_TYPES.has(notification.syncType));
}

/**
 * Spawns the raw WebSocket connection to WhatsApp Web servers
 */
async function connectToWhatsApp() {
    const myGeneration = ++currentSocketGeneration;
    console.log('[Baileys] Launching WhatsApp WebSocket driver...');
    connectionState.status = 'connecting';
    connectionState.userInfo = null;

    if (!fs.existsSync(authDir)) {
        fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    }
    enforceSecurePermissions(authDir);

    const { state, saveCreds } = await useMultiFileAuthState(authDir);

    // High efficiency, silent logging configuration with redaction
    const silentLogger = createSanitizedLogger(null, {
        level: 'warn',
        transport: {
            target: 'pino-pretty',
            options: { colorize: true }
        }
    });

    // Fetch the latest WhatsApp Web version dynamically to avoid connection code 405 error
    const { version } = await resolveWhatsAppVersion();

    sock = makeWASocket({
        auth: state,
        logger: silentLogger,
        version: version,
        // Mimic an Android tablet / desktop on Linux for optimal and fast upload limits
        browser: ['Linux', 'Chrome', '120.0.0.0'],
        syncFullHistory: false,   // Do not sync history to conserve system RAM
        shouldSyncHistoryMessage: shouldSyncInitialHistoryMessage,
        // Sending files and fetching groups do not need the optional props,
        // blocklist and privacy queries that can time out during startup.
        fireInitQueries: false,
        connectTimeoutMs: 60000,  // Increase connect timeout to 60s
        defaultQueryTimeoutMs: 180000, // Increase query timeout to 180s to avoid init queries timeout
        keepAliveIntervalMs: 15000 // Send keep-alive ping frame every 15s to prevent timeouts during heavy media transfers
    });

    sock.ev.on('creds.update', async () => {
        if (myGeneration !== currentSocketGeneration) {
            return;
        }
        try {
            await saveCreds();
            enforceSecurePermissions(authDir);
        } catch (err) {
            console.error('[Auth] Failed to save credentials securely:', err);
        }
    });

    sock.ev.on('connection.update', async (update) => {
        if (myGeneration !== currentSocketGeneration) {
            return;
        }
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            consecutiveDisconnects = 0;
            console.log('\n======================================================================');
            console.log('🚨 NEW PAIRING QR CODE GENERATED!');
            console.log('Please scan this with your phone under Linked Devices in WhatsApp:');
            console.log('======================================================================\n');

            // Print the QR code directly in the terminal using ANSI characters
            qrcodeTerminal.generate(qr, { small: true });

            console.log('\n======================================================================\n');
            connectionState.status = 'disconnected';
            connectionState.qrAvailable = true;

            // Generate PNG and save it to disk as qr.png for Tkinter UI to display
            writeQrSecurely(qr, path.join(__dirname, 'qr.png'))
                .then(() => {
                    console.log('[Engine] QR code image written to disk: qr.png');
                })
                .catch((err) => {
                    console.error('[Engine] Failed to save QR code image:', err);
                });
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

            connectionState.status = 'disconnected';
            connectionState.userInfo = null;
            connectionState.qrAvailable = false;
            connectionState.groupsSynced = false;

            // Delete qr.png if it exists
            const qrFile = path.join(__dirname, 'qr.png');
            if (fs.existsSync(qrFile)) {
                try { fs.unlinkSync(qrFile); } catch (e) {}
            }

            if (isShuttingDown) {
                console.log('[Baileys] Socket closed during shutdown.');
                return;
            }

            if (shouldReconnect) {
                const retryDelayMs = getReconnectDelayMs(consecutiveDisconnects);
                consecutiveDisconnects += 1;
                console.log(`[Baileys] Sockets closed (Reason: ${statusCode}). Attempting Reconnection: true (in ${(retryDelayMs / 1000).toFixed(0)}s)`);
                scheduleReconnect(retryDelayMs);
            } else {
                console.log(`[Baileys] Sockets closed (Reason: ${statusCode}). Attempting Reconnection: false`);
                console.log('[Baileys] Logged out. Wiping session files to allow new pairing...');
                deleteAuthFolder();
                consecutiveDisconnects = 0;
                scheduleReconnect(RECONNECT_BASE_DELAY_MS);
            }
        } else if (connection === 'open') {
            consecutiveDisconnects = 0;
            console.log('\n======================================================================');
            console.log('🎉 WHATSAPP CONNECTION SUCCESSFULLY ESTABLISHED!');
            const rawNumber = (sock?.user?.id || '').split(':')[0];
            const maskedNumber = rawNumber.length > 4
                ? rawNumber.slice(0, 3) + '***' + rawNumber.slice(-2)
                : '***';
            console.log(`Linked User: +${maskedNumber} (${sock?.user?.name || 'Device'})`);
            console.log('======================================================================\n');

            connectionState.status = 'connected';
            connectionState.userInfo = sock.user;
            connectionState.qrAvailable = false;
            connectionState.groupsSynced = false;

            // Trigger dynamic group sync immediately on login
            // We temporarily bypass throttle to ensure fresh sync on startup
            lastGroupSyncTime = 0;
            fetchGroupsList().catch(() => {});

            // Delete qr.png if it exists
            const qrFile = path.join(__dirname, 'qr.png');
            if (fs.existsSync(qrFile)) {
                try { fs.unlinkSync(qrFile); } catch (e) {}
            }
        }
    });

    // Capture contacts from syncing events
    const cacheContacts = (contacts) => {
        if (!contacts) return;
        let updated = false;
        for (const contact of contacts) {
            if (contact && contact.id) {
                // Ignore groups in standard contacts catalog syncing to avoid duplicate styling
                if (contact.id.endsWith('@g.us')) continue;
                if (!formatJid(contact.id)) continue;

                const rawName = contact.name || contact.notify || contact.verifiedName || null;
                if (rawName) {
                    const nameWithPrefix = rawName.startsWith('👤 ') ? rawName : `👤 ${rawName}`;
                    contactsMap.set(contact.id, { id: contact.id, name: nameWithPrefix });
                    updated = true;
                } else if (!contactsMap.has(contact.id)) {
                    const digits = contact.id.split('@')[0];
                    contactsMap.set(contact.id, { id: contact.id, name: `👤 +${digits}` });
                    updated = true;
                }
            }
        }
        if (updated) saveContactsCache();
    };

    sock.ev.on('messaging-history.set', ({ contacts, chats }) => {
        console.log('[Baileys] History synced. Parsing contacts and chats...');
        cacheContacts(contacts);

        if (chats) {
            let updated = false;
            for (const chat of chats) {
                if (chat && chat.id && formatJid(chat.id) && !contactsMap.has(chat.id)) {
                    const isGroup = chat.id.endsWith('@g.us');
                    const prefix = isGroup ? '👥 [Group] ' : '👤 ';
                    const rawName = chat.name || chat.notify || (isGroup ? 'Unnamed Group' : `+${chat.id.split('@')[0]}`);
                    const nameWithPrefix = rawName.startsWith(prefix) ? rawName : `${prefix}${rawName}`;

                    contactsMap.set(chat.id, { id: chat.id, name: nameWithPrefix });
                    updated = true;
                }
            }
            if (updated) saveContactsCache();
        }
    });

    sock.ev.on('contacts.upsert', (contacts) => {
        cacheContacts(contacts);
    });

    sock.ev.on('contacts.update', (contacts) => {
        cacheContacts(contacts);
    });
}

const NEWSLETTER_MEDIA_PATHS = {
    audio: '/newsletter/newsletter-audio',
    gif: '/newsletter/newsletter-gif',
    image: '/newsletter/newsletter-image',
    ptt: '/newsletter/newsletter-ptt',
    ptv: '/newsletter/newsletter-ptv',
    sticker: '/newsletter/newsletter-sticker',
    video: '/newsletter/newsletter-video'
};

function createCancelledUploadError() {
    const abortErr = new Error('Upload cancelled by user.');
    abortErr.code = 'ERR_UPLOAD_CANCELLED';
    return abortErr;
}

function createTrackedUpload({ sock: targetSock, signal, logger = console, onProgress, protocol = 'https:' }) {
    return async (encFilePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter } = {}) => {
        if (signal?.aborted) {
            throw createCancelledUploadError();
        }

        let encTotalBytes = 0;
        try {
            encTotalBytes = fs.statSync(encFilePath).size;
        } catch (err) {
            encTotalBytes = 0;
        }

        const mediaPath = (newsletter ? NEWSLETTER_MEDIA_PATHS[mediaType] : undefined) ?? MEDIA_PATH_MAP[mediaType];
        if (typeof mediaPath !== 'string') {
            throw new Error(`Unsupported media type for upload: ${mediaType}`);
        }

        let uploadInfo = await targetSock.refreshMediaConn(false);
        const encodedHash = encodeBase64EncodedStringForUpload(fileEncSha256B64);

        const streamUploadToUrl = (urlStr, redirectCount = 0) => {
            if (redirectCount > 5) {
                return Promise.reject(new Error('Too many redirects'));
            }
            if (signal?.aborted) {
                return Promise.reject(createCancelledUploadError());
            }

            const parsedUrl = new URL(urlStr);
            const isHttp = parsedUrl.protocol === 'http:';
            const httpMod = isHttp ? http : https;

            return new Promise((resolve, reject) => {
                let settled = false;
                let loaded = 0;
                const uploadStart = Date.now();
                let lastLoggedPct = -1;
                let readStream = null;
                let meterStream = null;
                let req = null;

                const cleanup = () => {
                    if (signal && onAbortHandler) {
                        signal.removeEventListener('abort', onAbortHandler);
                    }
                };

                const finishResolve = (val) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve(val);
                };

                const finishReject = (err) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    if (readStream && !readStream.destroyed) {
                        try { readStream.destroy(); } catch (e) {}
                    }
                    if (meterStream && !meterStream.destroyed) {
                        try { meterStream.destroy(); } catch (e) {}
                    }
                    if (req && !req.destroyed) {
                        try { req.destroy(); } catch (e) {}
                    }
                    reject(err);
                };

                const onAbortHandler = () => {
                    finishReject(createCancelledUploadError());
                };

                if (signal) {
                    signal.addEventListener('abort', onAbortHandler, { once: true });
                }

                const port = parsedUrl.port || (isHttp ? 80 : 443);
                req = httpMod.request({
                    hostname: parsedUrl.hostname,
                    port,
                    path: parsedUrl.pathname + parsedUrl.search,
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/octet-stream',
                        Origin: DEFAULT_ORIGIN,
                        'Content-Length': encTotalBytes
                    },
                    timeout: timeoutMs || 180000
                }, (res) => {
                    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                        res.resume();
                        let nextUrl;
                        try {
                            nextUrl = new URL(res.headers.location, urlStr).toString();
                        } catch (urlErr) {
                            finishReject(urlErr);
                            return;
                        }
                        settled = true;
                        cleanup();
                        if (readStream && !readStream.destroyed) {
                            try { readStream.destroy(); } catch (e) {}
                        }
                        if (meterStream && !meterStream.destroyed) {
                            try { meterStream.destroy(); } catch (e) {}
                        }
                        streamUploadToUrl(nextUrl, redirectCount + 1).then(resolve, reject);
                        return;
                    }

                    let body = '';
                    res.on('data', (chunk) => {
                        body += chunk;
                    });
                    res.on('end', () => {
                        if (res.statusCode && res.statusCode >= 400) {
                            const statusErr = new Error(`Upload host returned HTTP ${res.statusCode}`);
                            statusErr.statusCode = res.statusCode;
                            finishReject(statusErr);
                            return;
                        }
                        try {
                            finishResolve(body ? JSON.parse(body) : undefined);
                        } catch (parseErr) {
                            finishResolve(undefined);
                        }
                    });
                    res.on('error', finishReject);
                });

                req.on('error', finishReject);
                req.on('timeout', () => {
                    finishReject(new Error('Upload timeout'));
                });
                req.on('close', () => {
                    if (readStream && !readStream.readableEnded && !readStream.destroyed) {
                        try { readStream.destroy(); } catch (e) {}
                    }
                    if (meterStream && !meterStream.destroyed) {
                        try { meterStream.destroy(); } catch (e) {}
                    }
                });

                readStream = fs.createReadStream(encFilePath, { highWaterMark: 256 * 1024 });
                meterStream = new Transform({
                    transform(chunk, encoding, callback) {
                        loaded = encTotalBytes > 0 ? Math.min(loaded + chunk.length, encTotalBytes) : loaded + chunk.length;
                        const elapsedSec = Math.max((Date.now() - uploadStart) / 1000, 0.001);
                        const speedBytesPerSec = Math.round(loaded / elapsedSec);
                        const remainingBytes = encTotalBytes > 0 ? Math.max(encTotalBytes - loaded, 0) : 0;
                        const etaSeconds = (encTotalBytes > 0 && speedBytesPerSec > 0)
                            ? Math.round(remainingBytes / speedBytesPerSec)
                            : null;
                        const percentage = encTotalBytes > 0
                            ? Math.min(Math.round((loaded / encTotalBytes) * 100), 99)
                            : 0;
                        const phase = (encTotalBytes > 0 && loaded >= encTotalBytes)
                            ? 'awaiting_confirmation'
                            : 'uploading';

                        if (typeof onProgress === 'function') {
                            onProgress({
                                loaded,
                                total: encTotalBytes,
                                percentage,
                                speedBytesPerSec,
                                etaSeconds,
                                phase
                            });
                        }

                        const rounded = Math.floor(percentage / 10) * 10;
                        if (rounded > lastLoggedPct) {
                            const mbLoaded = (loaded / (1024 * 1024)).toFixed(2);
                            const mbTotal = (encTotalBytes / (1024 * 1024)).toFixed(2);
                            const mbPerSec = (speedBytesPerSec / (1024 * 1024)).toFixed(2);
                            if (typeof logger?.log === 'function') {
                                logger.log(`[Pipeline] Uploaded ${rounded}% (${mbLoaded} MB / ${mbTotal} MB @ ${mbPerSec} MB/s)`);
                            }
                            lastLoggedPct = rounded;
                        }

                        this.push(chunk);
                        callback();
                    }
                });

                readStream.on('error', finishReject);
                meterStream.on('error', finishReject);
                readStream.pipe(meterStream).pipe(req);
            });
        };

        const hosts = Array.isArray(uploadInfo?.hosts) ? [...uploadInfo.hosts] : [];
        let urls;
        let refreshedAuth = false;

        for (let i = 0; i < hosts.length; i++) {
            const refreshHostsAndReset = async () => {
                refreshedAuth = true;
                try {
                    const refreshed = await targetSock.refreshMediaConn(true);
                    if (refreshed) {
                        uploadInfo = refreshed;
                        if (Array.isArray(refreshed.hosts) && refreshed.hosts.length > 0) {
                            hosts.splice(0, hosts.length, ...refreshed.hosts);
                            i = -1;
                        } else {
                            i -= 1;
                        }
                        return true;
                    }
                } catch (refreshErr) {
                    if (typeof logger?.warn === 'function') {
                        logger.warn(`[Pipeline] Failed to refresh media connection: ${formatErrorBriefly(refreshErr)}`);
                    }
                }
                return false;
            };

            const hostname = hosts[i]?.hostname;
            if (!hostname) continue;
            if (signal?.aborted) {
                throw createCancelledUploadError();
            }

            const auth = encodeURIComponent(uploadInfo?.auth || '');
            const url = `${protocol}//${hostname}${mediaPath}/${encodedHash}?auth=${auth}&token=${encodedHash}`;
            try {
                const result = await streamUploadToUrl(url);
                if (result?.url || result?.direct_path) {
                    urls = {
                        mediaUrl: result.url,
                        directPath: result.direct_path,
                        meta_hmac: result.meta_hmac,
                        fbid: result.fbid,
                        ts: result.ts,
                        ...(typeof result.handle === 'string' && result.handle ? { handle: result.handle } : {})
                    };
                    break;
                }
                if (!refreshedAuth) {
                    await refreshHostsAndReset();
                    continue;
                }
                throw new Error(`Upload failed on ${hostname}: empty response payload`);
            } catch (err) {
                if (signal?.aborted || err?.code === 'ERR_UPLOAD_CANCELLED') {
                    throw err?.code === 'ERR_UPLOAD_CANCELLED' ? err : createCancelledUploadError();
                }
                if (typeof logger?.warn === 'function') {
                    logger.warn(`[Pipeline] Upload attempt failed on ${hostname}: ${formatErrorBriefly(err)}`);
                }
                if ((err?.statusCode === 401 || err?.statusCode === 403) && !refreshedAuth) {
                    await refreshHostsAndReset();
                }
            }
        }

        if (!urls) {
            throw new Error('Media upload failed on all hosts');
        }
        return urls;
    };
}

let lastGroupSyncTime = 0;
async function fetchGroupsList(overrideContactsMap, overrideCachePath, force = false) {
    if (!sock || connectionState.status !== 'connected') return;
    const myGen = currentSocketGeneration;
    const activeContactsMap = overrideContactsMap || contactsMap;
    const activeCachePath = overrideCachePath || cachePath;

    if (currentGroupSyncPromise && currentGroupSyncPromiseGen === myGen) {
        return currentGroupSyncPromise;
    }

    if (!force && lastSyncedGeneration === myGen) {
        connectionState.groupsSynced = true;
        return;
    }

    currentGroupSyncPromiseGen = myGen;
    currentGroupSyncPromise = (async () => {
        try {
            console.log('[Engine] Syncing WhatsApp groups list from server...');
            const groups = await sock.groupFetchAllParticipating();

            if (currentSocketGeneration !== myGen) {
                console.log('[Engine] Discarding group sync result from outdated socket generation.');
                return;
            }

            let updated = false;

            // 1. Delete stale groups ending in @g.us not returned by server
            for (const [jid, contact] of activeContactsMap.entries()) {
                if (jid.endsWith('@g.us') && !groups[jid]) {
                    activeContactsMap.delete(jid);
                    updated = true;
                }
            }

            // 2. Add or update current groups
            for (const jid in groups) {
                const group = groups[jid];
                const expectedName = `👥 [Group] ${group.subject}`;
                const existing = activeContactsMap.get(jid);
                if (!existing || existing.name !== expectedName) {
                    activeContactsMap.set(jid, { id: jid, name: expectedName });
                    updated = true;
                }
            }

            if (updated) {
                saveContactsCache(activeContactsMap, activeCachePath);
            }
            console.log(`[Engine] Synced ${Object.keys(groups).length} WhatsApp groups successfully.`);
            lastSyncedGeneration = myGen;
            connectionState.groupsSynced = true;
        } catch (err) {
            console.error('[Engine] Error syncing WhatsApp groups list:', formatErrorBriefly(err));
            if (currentSocketGeneration === myGen) {
                connectionState.groupsSynced = true;
            }
        } finally {
            if (currentSocketGeneration === myGen) {
                currentGroupSyncPromise = null;
            }
        }
    })();

    return currentGroupSyncPromise;
}

/* ==========================================
   SECURE LOCAL REST API (127.0.0.1 only)
   ========================================== */

function createApp(config = {}) {
    const app = express();
    const activeToken = config.ipcToken || loadOrCreateToken(config.tokenPath || tokenPath);
    const activeState = config.connectionState || connectionState;
    const getActiveSock = config.getSock || (() => sock);
    const activeContacts = config.contactsMap || contactsMap;
    const activeCachePath = config.cachePath || cachePath;
    const syncGroups = config.fetchGroupsList || ((force = false) => fetchGroupsList(activeContacts, activeCachePath, force));
    const clearAuth = config.deleteAuthFolder || deleteAuthFolder;
    const onLogout = typeof config.onLogout === 'function' ? config.onLogout : null;

    if (!TOKEN_PATTERN.test(activeToken)) {
        throw new Error('IPC token must be a 64-character hexadecimal string.');
    }

    let sendInProgress = false;
    let activeAbortController = null;
    const uploadProgress = {
        active: false,
        fileName: '',
        bytesSent: 0,
        totalBytes: 0,
        percentage: 0,
        phase: 'idle',
        speedBytesPerSec: 0,
        etaSeconds: null,
        error: null
    };

    app.use(express.json({ limit: '10kb' }));

    app.use('/api', ipcSecurity.createIpcAuthMiddleware(activeToken));

    app.get('/api/status', (req, res) => {
        res.json({
            ...activeState,
            uploadProgress: { ...uploadProgress }
        });
    });

    app.get('/api/contacts', async (req, res) => {
        const forceRefresh = req.query && (req.query.refresh === '1' || req.query.refresh === 'true');
        if (forceRefresh) {
            await Promise.resolve(syncGroups(true)).catch(() => {});
        } else {
            Promise.resolve(syncGroups(false)).catch(() => {});
        }

        const list = Array.from(activeContacts.values());
        list.sort((a, b) => a.name.localeCompare(b.name));

        const currentSock = getActiveSock();
        if (currentSock && currentSock.user && typeof currentSock.user.id === 'string') {
            const myNumber = currentSock.user.id.split(':')[0];
            list.unshift({
                id: `${myNumber}@s.whatsapp.net`,
                name: '👤 [Me] Chat with Yourself'
            });
        }
        res.json(list);
    });

    const logoutTimeoutMs = typeof config.logoutTimeoutMs === 'number' ? config.logoutTimeoutMs : 5000;

    app.post('/api/logout', async (req, res) => {
        console.log('[Server] Processing logout call.');
        const currentSock = getActiveSock();
        let logoutTimer = null;
        let timedOut = false;

        const finalizeLocalReset = () => {
            if (onLogout) onLogout();
            if (currentSock && typeof currentSock.end === 'function') {
                try { currentSock.end(); } catch (e) {}
            }
            clearAuth();
            activeContacts.clear();
            if (activeCachePath) {
                try {
                    if (fs.existsSync(activeCachePath)) {
                        fs.unlinkSync(activeCachePath);
                    }
                } catch (e) {}
            }
            if (!config.deleteAuthFolder) {
                const qrFile = path.join(__dirname, 'qr.png');
                try {
                    if (fs.existsSync(qrFile)) {
                        fs.unlinkSync(qrFile);
                    }
                } catch (e) {}
            }
            Object.assign(activeState, { status: 'disconnected', userInfo: null, qrAvailable: false, groupsSynced: false });
        };

        try {
            if (currentSock && typeof currentSock.logout === 'function') {
                await Promise.race([
                    Promise.resolve(currentSock.logout()),
                    new Promise((_, reject) => {
                        logoutTimer = setTimeout(() => {
                            timedOut = true;
                            reject(new Error('Logout request timed out'));
                        }, logoutTimeoutMs);
                        if (typeof logoutTimer.unref === 'function') {
                            logoutTimer.unref();
                        }
                    })
                ]);
            }
            finalizeLocalReset();
            res.json({ success: true, message: 'Logged out successfully.' });
        } catch (err) {
            const label = timedOut ? '[Server] Logout timed out cleanly; forcing local wipe:' : '[Server] Error handling clean logout:';
            console.error(label, formatErrorBriefly(err));
            finalizeLocalReset();
            res.json({ success: true, message: 'Forced session wipe completed.' });
        } finally {
            if (logoutTimer) {
                clearTimeout(logoutTimer);
                logoutTimer = null;
            }
        }
    });

    app.post('/api/cancel', (req, res) => {
        if (!sendInProgress || !activeAbortController) {
            return res.json({ success: true, cancelled: false, message: 'No active file transmission to cancel.' });
        }
        console.log('[Pipeline] Cancellation requested by user.');
        uploadProgress.phase = 'cancelling';
        activeAbortController.abort();
        return res.json({ success: true, cancelled: true, message: 'Cancellation requested.' });
    });

    app.post('/api/send', async (req, res) => {
        let fileStream = null;
        let progressStream = null;
        let lockAcquired = false;
        let abortController = null;
        let onAbort = null;
        try {
            const { filePath, recipient } = req.body || {};

            if (typeof filePath !== 'string' || !filePath.trim()) {
                return res.status(400).json({ success: false, error: 'filePath parameter must be a non-empty string.' });
            }
            if (typeof recipient !== 'string' || !recipient.trim()) {
                return res.status(400).json({ success: false, error: 'recipient JID parameter must be a non-empty string.' });
            }

            let fileStats;
            try {
                fileStats = fs.lstatSync(filePath);
            } catch (statErr) {
                return res.status(400).json({ success: false, error: `Local file not found at location: ${filePath}` });
            }

            if (fileStats.isSymbolicLink()) {
                return res.status(400).json({ success: false, error: 'Symbolic links are not allowed for file transmission.' });
            }
            if (!fileStats.isFile()) {
                return res.status(400).json({ success: false, error: 'Provided path is not a regular file.' });
            }
            if (fileStats.size === 0) {
                return res.status(400).json({ success: false, error: 'Cannot transmit an empty (0-byte) file.' });
            }

            let resolvedFilePath;
            try {
                resolvedFilePath = fs.realpathSync(filePath);
            } catch (resolveErr) {
                return res.status(400).json({ success: false, error: `Local file not found at location: ${filePath}` });
            }

            if (isProtectedInternalPath(resolvedFilePath, { authDir: config.authDir, tokenPath: config.tokenPath, cachePath: config.cachePath })) {
                return res.status(403).json({ success: false, error: 'Forbidden: Refusing to transmit internal engine security files.' });
            }

            const jid = formatJid(recipient);
            if (!jid) {
                return res.status(400).json({ success: false, error: 'Invalid recipient JID format.' });
            }

            const currentSock = getActiveSock();
            if (activeState.status !== 'connected' || !currentSock) {
                return res.status(400).json({ success: false, error: 'WhatsApp engine is currently disconnected.' });
            }

            if (sendInProgress) {
                return res.status(409).json({ success: false, error: 'Another file transmission is currently in progress.' });
            }
            sendInProgress = true;
            lockAcquired = true;

            const startTime = Date.now();
            const fileName = path.basename(resolvedFilePath);
            const totalBytes = fileStats.size;
            Object.assign(uploadProgress, {
                active: true,
                fileName,
                bytesSent: 0,
                totalBytes,
                percentage: 0,
                phase: 'streaming',
                speedBytesPerSec: 0,
                etaSeconds: null,
                error: null
            });

            abortController = new AbortController();
            activeAbortController = abortController;

            const useTrackedUpload = typeof currentSock.refreshMediaConn === 'function';
            let lastLoggedPercent = -1;
            fileStream = fs.createReadStream(resolvedFilePath, { highWaterMark: 1024 * 1024 });
            progressStream = new ProgressStream(totalBytes, (bytesRead, total, percentage) => {
                const elapsedSec = Math.max((Date.now() - startTime) / 1000, 0.001);
                uploadProgress.bytesSent = bytesRead;
                uploadProgress.percentage = percentage;
                uploadProgress.speedBytesPerSec = Math.round(bytesRead / elapsedSec);

                if (!useTrackedUpload && bytesRead >= total && uploadProgress.phase === 'streaming') {
                    uploadProgress.phase = 'awaiting_confirmation';
                }

                const rounded = Math.floor(percentage / 10) * 10;
                if (rounded > lastLoggedPercent) {
                    console.log(`[Pipeline] Streamed ${rounded}% (${(bytesRead / (1024 * 1024)).toFixed(2)} MB / ${(total / (1024 * 1024)).toFixed(2)} MB)`);
                    lastLoggedPercent = rounded;
                }
            });
            fileStream.on('error', (streamErr) => {
                if (progressStream && !progressStream.destroyed) {
                    progressStream.destroy(streamErr);
                }
            });
            onAbort = () => {
                const cancelErr = new Error('Upload cancelled by user.');
                cancelErr.code = 'ERR_UPLOAD_CANCELLED';
                if (fileStream && !fileStream.destroyed) {
                    try { fileStream.destroy(cancelErr); } catch (e) {}
                }
                if (progressStream && !progressStream.destroyed) {
                    try { progressStream.destroy(cancelErr); } catch (e) {}
                }
            };
            abortController.signal.addEventListener('abort', onAbort, { once: true });
            fileStream.pipe(progressStream);

            const messagePayload = {
                document: { stream: progressStream },
                mimetype: getMimeType(resolvedFilePath),
                fileName
            };
            if (useTrackedUpload) {
                const trackedUpload = createTrackedUpload({
                    sock: currentSock,
                    signal: abortController.signal,
                    logger: console,
                    onProgress: (p) => {
                        uploadProgress.bytesSent = p.loaded;
                        uploadProgress.totalBytes = p.total;
                        uploadProgress.percentage = p.percentage;
                        uploadProgress.speedBytesPerSec = p.speedBytesPerSec;
                        uploadProgress.etaSeconds = p.etaSeconds;
                        uploadProgress.phase = p.phase;
                    }
                });
                await currentSock.sendMessage(jid, messagePayload, { upload: trackedUpload });
            } else {
                await currentSock.sendMessage(jid, messagePayload);
            }

            if (abortController.signal.aborted) {
                const cancelErr = new Error('Upload cancelled by user.');
                cancelErr.code = 'ERR_UPLOAD_CANCELLED';
                throw cancelErr;
            }

            const durationMs = Date.now() - startTime;
            const sizeMb = totalBytes / (1024 * 1024);
            const speedMbps = durationMs > 0 ? (sizeMb * 8) / (durationMs / 1000) : 0;

            uploadProgress.bytesSent = totalBytes;
            uploadProgress.percentage = 100;
            uploadProgress.phase = 'completed';
            uploadProgress.speedBytesPerSec = durationMs > 0 ? Math.round(totalBytes / (durationMs / 1000)) : 0;
            uploadProgress.etaSeconds = 0;

            console.log(`[Pipeline] Successfully sent ${fileName} (${sizeMb.toFixed(2)} MB) in ${(durationMs / 1000).toFixed(2)}s (${speedMbps.toFixed(2)} Mbps)`);

            res.json({ success: true, message: 'File streamed and sent successfully!' });
        } catch (err) {
            if (fileStream) {
                try { fileStream.destroy(); } catch (cleanupErr) {}
            }
            if (progressStream) {
                try { progressStream.destroy(); } catch (cleanupErr) {}
            }
            if (abortController && (abortController.signal.aborted || err?.code === 'ERR_UPLOAD_CANCELLED')) {
                console.warn('[Pipeline] Transfer cancelled by user.');
                uploadProgress.phase = 'cancelled';
                uploadProgress.error = 'Upload cancelled by user.';
                uploadProgress.speedBytesPerSec = 0;
                uploadProgress.etaSeconds = null;
                return res.status(499).json({ success: false, cancelled: true, error: 'Upload cancelled by user.' });
            }
            console.error('[Pipeline] High-performance transfer failed:', formatErrorBriefly(err));
            uploadProgress.phase = 'failed';
            uploadProgress.error = formatErrorBriefly(err);
            uploadProgress.speedBytesPerSec = 0;
            uploadProgress.etaSeconds = null;
            res.status(500).json({ success: false, error: 'Transmission failed: Internal server error' });
        } finally {
            if (abortController && onAbort) {
                abortController.signal.removeEventListener('abort', onAbort);
            }
            if (abortController && activeAbortController === abortController) {
                activeAbortController = null;
            }
            if (fileStream && !fileStream.destroyed) {
                try { fileStream.destroy(); } catch (cleanupErr) {}
            }
            if (progressStream && !progressStream.destroyed) {
                try { progressStream.destroy(); } catch (cleanupErr) {}
            }
            if (lockAcquired) {
                sendInProgress = false;
                uploadProgress.active = false;
            }
        }
    });

    // Custom error handling middleware for Express
    app.use((err, req, res, next) => {
        if (err && err.type === 'entity.too.large') {
            return res.status(413).json({ success: false, error: 'Payload Too Large: Maximum allowed size is 10kb' });
        }
        res.status(500).json({ success: false, error: 'Transmission failed: Internal server error' });
    });

    return app;
}

function startEngine() {
    isShuttingDown = false;
    process.on('unhandledRejection', (reason, promise) => {
        handleBackgroundError(reason);
    });
    process.on('uncaughtException', (err) => {
        console.error('[Engine] Uncaught Exception:', formatErrorBriefly(err));
        if (err && typeof err === 'object') {
            const sanitizedErr = sanitizePayload(err);
            console.error('[Engine] Sanitized Exception Payload:', JSON.stringify(sanitizedErr));
        }
    });

    if (process.platform !== 'win32') {
        process.umask(0o077);
    }
    enforceSecurePermissions(authDir);
    const token = loadOrCreateToken();
    loadContactsCache();

    const app = createApp({
        ipcToken: token,
        connectionState,
        getSock: () => sock,
        onLogout: () => {
            currentSocketGeneration += 1;
            if (sock && typeof sock.end === 'function') {
                try { sock.end(); } catch (e) {}
            }
            sock = null;
            consecutiveDisconnects = 0;
            scheduleReconnect(RECONNECT_BASE_DELAY_MS);
        }
    });

    const server = app.listen(PORT, '127.0.0.1', () => {
        console.log(`===========================================================`);
        console.log(` 🚀 WatsUp Desktop Engine is running locally`);
        console.log(` IPC API listening on: http://127.0.0.1:${PORT}`);
        console.log(` Strictly locked to loopback (local loop only)`);
        console.log(`===========================================================`);
    });

    const gracefulShutdown = (signal) => {
        if (isShuttingDown) return;
        isShuttingDown = true;
        console.log(`[Engine] Received ${signal}. Shutting down cleanly...`);
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (sock && typeof sock.end === 'function') {
            try { sock.end(); } catch (e) {}
        }
        const failsafe = setTimeout(() => process.exit(0), 3000);
        if (typeof failsafe.unref === 'function') {
            failsafe.unref();
        }
        server.close(() => {
            clearTimeout(failsafe);
            process.exit(0);
        });
    };

    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

    connectToWhatsApp().catch((err) => {
        connectionState.status = 'disconnected';
        connectionState.userInfo = null;
        console.error('[Baileys] Failed to initialize WhatsApp connection:', err);
    });
    return server;
}

if (require.main === module) {
    try {
        startEngine();
    } catch (err) {
        console.error('[Engine] Startup failed:', err.message);
        process.exitCode = 1;
    }
}

module.exports = {
    createApp,
    startEngine,
    loadOrCreateToken,
    formatJid,
    getMimeType,
    secureAtomicWriteFile,
    secureAtomicWriteJson,
    writeQrSecurely,
    enforceSecurePermissions,
    isProtectedInternalPath,
    createTrackedUpload,
    fetchGroupsList,
    resolveWhatsAppVersion,
    shouldSyncInitialHistoryMessage,
    getReconnectDelayMs,
    FALLBACK_WA_VERSION,
    sanitizePayload,
    handleBackgroundError,
    formatErrorBriefly,
    createSanitizedLogger,
    getSocketGeneration: () => currentSocketGeneration,
    setSocketGeneration: (val) => { currentSocketGeneration = val; },
    getLastSyncedGeneration: () => lastSyncedGeneration,
    setLastSyncedGeneration: (val) => { lastSyncedGeneration = val; },
    getCurrentGroupSyncPromise: () => currentGroupSyncPromise,
    getCurrentGroupSyncPromiseGen: () => currentGroupSyncPromiseGen,
    setCurrentGroupSyncPromiseGen: (val) => { currentGroupSyncPromiseGen = val; },
    setSock: (s) => { sock = s; },
    getConnectionState: () => connectionState
};
