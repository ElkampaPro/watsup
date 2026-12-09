const pino = require('pino');

function redactBriefText(text) {
    let sanitized = String(text);
    sanitized = sanitized.replace(/[a-fA-F0-9]{64}/g, '[REDACTED_HEX_64]');
    sanitized = sanitized.replace(/(?:session|token|qr|key)/gi, (m) => `[REDACTED_${m.toUpperCase()}]`);
    sanitized = sanitized.replace(/\b\d{5,20}@(s\.whatsapp\.net|g\.us|c\.us|lid)\b/g, '[REDACTED_JID]');
    return sanitized;
}

function formatErrorBriefly(err) {
    if (!err) return 'Unknown error';
    const message = redactBriefText(err.message || String(err));
    const errorType = err.name || 'Error';
    const statusCode = err.statusCode || (err.output && err.output.statusCode) || '';
    const code = err.code || '';
    let brief = `[${errorType}] ${message}`;
    if (statusCode) brief += ` (Status: ${statusCode})`;
    if (code) brief += ` (Code: ${code})`;
    if (err.data !== undefined && err.data !== null) {
        if (typeof err.data === 'number' && Number.isFinite(err.data)) {
            brief += ` (Data: ${err.data})`;
        } else if (typeof err.data === 'string' && err.data.trim().length > 0 && err.data.length <= 64) {
            brief += ` (Data: ${redactBriefText(err.data.trim())})`;
        }
    }
    return brief;
}

const SENSITIVE_PAYLOAD_KEYS = new Set([
    'token',
    'ipctoken',
    'qr',
    'key',
    'session',
    'raw',
    'content',
    'authorization',
    'cookie',
    'secret',
    'password',
    'creds',
    'privatekey',
    'x-watsup-token'
]);

function sanitizePayload(val, depth = 0, seen = new WeakSet()) {
    if (depth > 4) return '[REDACTED_MAX_DEPTH]';
    if (val === null || val === undefined) return val;

    if (typeof val === 'object' && (Buffer.isBuffer(val) || val.constructor?.name === 'Buffer' || val._isBuffer)) {
        return '[REDACTED_BUFFER]';
    }

    if (typeof val === 'object') {
        if (seen.has(val)) {
            return '[REDACTED_CIRCULAR]';
        }
        seen.add(val);
        try {
            if (Array.isArray(val)) {
                return val.map(item => sanitizePayload(item, depth + 1, seen));
            }

            if (val instanceof Error) {
                const sanitizedErr = {
                    name: val.name,
                    message: sanitizePayload(val.message, depth + 1, seen),
                    statusCode: val.statusCode || (val.output && val.output.statusCode)
                };
                if (val.code) sanitizedErr.code = val.code;
                return sanitizedErr;
            }

            if (val.type === 'Buffer' && Array.isArray(val.data)) {
                return '[REDACTED_BUFFER]';
            }

            const sanitized = {};
            for (const k of Object.keys(val)) {
                const kl = k.toLowerCase();
                if (SENSITIVE_PAYLOAD_KEYS.has(kl)) {
                    sanitized[k] = `[REDACTED_${k.toUpperCase()}]`;
                } else {
                    sanitized[k] = sanitizePayload(val[k], depth + 1, seen);
                }
            }
            return sanitized;
        } finally {
            seen.delete(val);
        }
    }

    if (typeof val === 'string') {
        let msg = val;
        msg = msg.replace(/[a-fA-F0-9]{128,}/g, '[REDACTED_HEX_LARGE]');
        msg = msg.replace(/[a-fA-F0-9]{64}/g, '[REDACTED_HEX_64]');
        msg = msg.replace(/(?:session|token|qr|key)/gi, (m) => `[REDACTED_${m.toUpperCase()}]`);
        msg = msg.replace(/node\.content/gi, '[REDACTED_NODE_CONTENT]');
        msg = msg.replace(/Buffer\s*<[a-fA-F0-9\s]*>/gi, '[REDACTED_BUFFER]');
        msg = msg.replace(/\b\d{5,20}@(s\.whatsapp\.net|g\.us|c\.us|lid)\b/g, '[REDACTED_JID]');
        return msg;
    }

    return val;
}

function createSanitizedLogger(destination, options = {}) {
    const defaultPaths = [
        '*.content',
        '*.raw',
        '*.key',
        '*.message.conversation',
        '*.message.extendedTextMessage',
        'token',
        'ipcToken',
        'qr'
    ];

    const pinoOptions = {
        level: options.level || 'warn',
        formatters: {
            log(object) {
                return sanitizePayload(object);
            }
        },
        redact: {
            paths: defaultPaths,
            censor: '[REDACTED]'
        }
    };

    if (options.transport && !destination) {
        pinoOptions.transport = options.transport;
    }

    return destination ? pino(pinoOptions, destination) : pino(pinoOptions);
}

module.exports = {
    formatErrorBriefly,
    sanitizePayload,
    createSanitizedLogger
};
