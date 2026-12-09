const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { proto } = require('@whiskeysockets/baileys');

const {
    createApp,
    formatJid,
    loadOrCreateToken,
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
    createSanitizedLogger,
    formatErrorBriefly,
    sanitizePayload,
    handleBackgroundError,
    getSocketGeneration,
    setSocketGeneration,
    getLastSyncedGeneration,
    setLastSyncedGeneration,
    getCurrentGroupSyncPromise,
    getCurrentGroupSyncPromiseGen,
    setCurrentGroupSyncPromiseGen,
    setSock,
    getConnectionState
} = require('./engine.js');

function makeRequest(port, requestPath, method = 'GET', token = null, body = null) {
    return new Promise((resolve, reject) => {
        const headers = {};
        if (token) headers['X-WatsUp-Token'] = token;
        if (body) headers['Content-Type'] = 'application/json';

        const request = http.request({
            hostname: '127.0.0.1',
            port,
            path: requestPath,
            method,
            headers
        }, (response) => {
            let rawBody = '';
            response.on('data', (chunk) => { rawBody += chunk; });
            response.on('end', () => {
                let parsedBody = rawBody;
                try { parsedBody = JSON.parse(rawBody); } catch (err) {}
                resolve({ statusCode: response.statusCode, body: parsedBody });
            });
        });

        request.on('error', reject);
        if (body) request.write(JSON.stringify(body));
        request.end();
    });
}

async function listen(app) {
    const server = http.createServer(app);
    const port = await new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
    return { server, port };
}

async function closeServer(server) {
    await new Promise((resolve) => server.close(resolve));
}

async function waitUntil(predicate, timeoutMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (!(await predicate())) {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for test condition.');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

test('formatJid accepts supported formats and rejects alphabetic manual input', () => {
    assert.equal(formatJid('213661834572'), '213661834572@s.whatsapp.net');
    assert.equal(formatJid('  +1 (234) 567-890  '), '1234567890@s.whatsapp.net');
    assert.equal(formatJid('213661834572@s.whatsapp.net'), '213661834572@s.whatsapp.net');
    assert.equal(formatJid('12345678-90123@g.us'), '12345678-90123@g.us');
    assert.equal(formatJid('12036320293029@g.us'), '12036320293029@g.us');
    assert.equal(formatJid('123456789@lid'), '123456789@lid');
    assert.equal(formatJid('abc123'), null);
    assert.equal(formatJid('john@gmail.com'), null);
    assert.equal(formatJid('12345'), null);
});

test('loadOrCreateToken replaces malformed tokens and fails when it cannot write', () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-token-test-'));
    const testTokenPath = path.join(tempDirectory, '.watsup_ipc_token');

    try {
        for (const malformedToken of ['', 'abc123', 'z'.repeat(64)]) {
            fs.writeFileSync(testTokenPath, malformedToken, 'utf8');
            const generatedToken = loadOrCreateToken(testTokenPath);
            assert.match(generatedToken, /^[a-f0-9]{64}$/);
            assert.equal(fs.readFileSync(testTokenPath, 'utf8'), generatedToken);
        }

        const validToken = 'a'.repeat(64);
        fs.writeFileSync(testTokenPath, validToken, 'utf8');
        assert.equal(loadOrCreateToken(testTokenPath), validToken);

        if (process.platform !== 'win32') {
            assert.equal(fs.statSync(testTokenPath).mode & 0o777, 0o600);
        }

        const unwritablePath = path.join(tempDirectory, 'missing-parent', 'token');
        assert.throws(() => loadOrCreateToken(unwritablePath), /Critical:/);
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('createApp instances isolate authorization, progress, and send locks', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-factory-test-'));
    const dummyPath = path.join(tempDirectory, 'payload.txt');
    fs.writeFileSync(dummyPath, 'factory isolation payload', 'utf8');

    const tokenA = 'a'.repeat(64);
    const tokenB = 'b'.repeat(64);
    const deferredA = createDeferred();
    let appACalls = 0;
    let appBCalls = 0;

    const appA = createApp({
        ipcToken: tokenA,
        connectionState: { status: 'connected' },
        getSock: () => ({
            sendMessage: async (jid, content) => {
                appACalls += 1;
                content.document.stream.resume();
                return deferredA.promise;
            }
        })
    });
    const appB = createApp({
        ipcToken: tokenB,
        connectionState: { status: 'connected' },
        getSock: () => ({
            sendMessage: async (jid, content) => {
                appBCalls += 1;
                content.document.stream.resume();
            }
        })
    });

    const listenerA = await listen(appA);
    const listenerB = await listen(appB);
    try {
        const requestA = makeRequest(listenerA.port, '/api/send', 'POST', tokenA, {
            filePath: dummyPath,
            recipient: '213661834572'
        });
        await waitUntil(() => appACalls === 1);

        const responseB = await makeRequest(listenerB.port, '/api/send', 'POST', tokenB, {
            filePath: dummyPath,
            recipient: '213661834572'
        });
        assert.equal(responseB.statusCode, 200, 'App B must not share App A send lock.');
        assert.equal(appBCalls, 1);

        const statusA = await makeRequest(listenerA.port, '/api/status', 'GET', tokenA);
        const statusB = await makeRequest(listenerB.port, '/api/status', 'GET', tokenB);
        assert.equal(statusA.body.uploadProgress.active, true);
        assert.equal(statusB.body.uploadProgress.active, false);

        const crossTokenResponse = await makeRequest(listenerB.port, '/api/status', 'GET', tokenA);
        assert.equal(crossTokenResponse.statusCode, 401);

        deferredA.resolve();
        assert.equal((await requestA).statusCode, 200);
    } finally {
        deferredA.resolve();
        await closeServer(listenerA.server);
        await closeServer(listenerB.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('send lock survives rejected requests and releases after socket failure', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-lock-test-'));
    const dummyPath = path.join(tempDirectory, 'payload.txt');
    fs.writeFileSync(dummyPath, 'concurrency payload', 'utf8');

    const token = '1'.repeat(64);
    const deferredA = createDeferred();
    let sendCalls = 0;
    let sendImplementation = () => deferredA.promise;
    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        getSock: () => ({
            sendMessage: async (...args) => {
                sendCalls += 1;
                args[1].document.stream.resume();
                return sendImplementation(...args);
            }
        })
    });
    const listener = await listen(app);

    const sendBody = { filePath: dummyPath, recipient: '213661834572' };
    try {
        const requestA = makeRequest(listener.port, '/api/send', 'POST', token, sendBody);
        await waitUntil(() => sendCalls === 1);

        const initialStatus = await makeRequest(listener.port, '/api/status', 'GET', token);
        assert.equal(initialStatus.body.uploadProgress.active, true);
        assert.equal(initialStatus.body.uploadProgress.fileName, 'payload.txt');
        assert.equal(initialStatus.body.uploadProgress.totalBytes, fs.statSync(dummyPath).size);

        const responseB = await makeRequest(listener.port, '/api/send', 'POST', token, sendBody);
        const responseC = await makeRequest(listener.port, '/api/send', 'POST', token, sendBody);
        assert.equal(responseB.statusCode, 409);
        assert.equal(responseC.statusCode, 409);

        const validationFailure = await makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: path.join(tempDirectory, 'missing.txt'),
            recipient: '213661834572'
        });
        assert.equal(validationFailure.statusCode, 400);

        const statusAfterRejectedRequests = await makeRequest(listener.port, '/api/status', 'GET', token);
        assert.equal(statusAfterRejectedRequests.body.uploadProgress.active, true);
        assert.equal(statusAfterRejectedRequests.body.uploadProgress.fileName, initialStatus.body.uploadProgress.fileName);
        assert.equal(statusAfterRejectedRequests.body.uploadProgress.totalBytes, initialStatus.body.uploadProgress.totalBytes);
        assert.equal(sendCalls, 1);

        deferredA.reject(new Error('Mock socket failure'));
        const failedA = await requestA;
        assert.equal(failedA.statusCode, 500);

        const statusAfterFailure = await makeRequest(listener.port, '/api/status', 'GET', token);
        assert.equal(statusAfterFailure.body.uploadProgress.active, false);

        sendImplementation = async () => {};
        const responseD = await makeRequest(listener.port, '/api/send', 'POST', token, sendBody);
        assert.equal(responseD.statusCode, 200);
        assert.equal(sendCalls, 2);

        const missingTokenResponse = await makeRequest(listener.port, '/api/status');
        const wrongTokenResponse = await makeRequest(listener.port, '/api/status', 'GET', 'short');
        assert.equal(missingTokenResponse.statusCode, 401);
        assert.equal(wrongTokenResponse.statusCode, 401);
    } finally {
        deferredA.resolve();
        await closeServer(listener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('all /api/* endpoints reject requests with missing or invalid token with 401', async () => {
    const token = 'c'.repeat(64);
    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        getSock: () => ({})
    });
    const { server, port } = await listen(app);
    try {
        const endpoints = [
            { path: '/api/status', method: 'GET', body: null },
            { path: '/api/contacts', method: 'GET', body: null },
            { path: '/api/logout', method: 'POST', body: {} },
            { path: '/api/cancel', method: 'POST', body: {} },
            { path: '/api/send', method: 'POST', body: { filePath: 'foo.txt', recipient: '123' } }
        ];
        for (const ep of endpoints) {
            // 1. Missing token
            const res1 = await makeRequest(port, ep.path, ep.method, null, ep.body);
            assert.equal(res1.statusCode, 401, `Endpoint ${ep.path} must reject missing token`);

            // 2. Invalid token
            const res2 = await makeRequest(port, ep.path, ep.method, 'invalid_token_here', ep.body);
            assert.equal(res2.statusCode, 401, `Endpoint ${ep.path} must reject invalid token`);
        }
    } finally {
        await closeServer(server);
    }
});

test('JSON payload exceeding 10kb is rejected with 413 Payload Too Large', async () => {
    const token = 'd'.repeat(64);
    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        getSock: () => ({})
    });
    const { server, port } = await listen(app);
    try {
        // Create a body larger than 10kb
        const heavyBody = { data: 'x'.repeat(11 * 1024) };
        const res = await makeRequest(port, '/api/send', 'POST', token, heavyBody);
        assert.equal(res.statusCode, 413);
        assert.deepEqual(res.body, {
            success: false,
            error: 'Payload Too Large: Maximum allowed size is 10kb'
        });
    } finally {
        await closeServer(server);
    }
});

test('importing engine.js does not change umask, create files, or bind ports in a fresh process', () => {
    const cp = require('child_process');
    const script = `
        const fs = require('fs');
        const http = require('http');
        const path = require('path');
        const initialUmask = process.umask ? process.umask() : 0;
        let fileCreated = false;
        let dirCreated = false;
        let serverListening = false;
        const origWrite = fs.writeFileSync;
        fs.writeFileSync = (...args) => {
            fileCreated = true;
            return origWrite(...args);
        };
        const origMkdir = fs.mkdirSync;
        fs.mkdirSync = (...args) => {
            dirCreated = true;
            return origMkdir(...args);
        };
        const origListen = http.Server.prototype.listen;
        http.Server.prototype.listen = (...args) => {
            serverListening = true;
            return origListen(...args);
        };
        require('./engine.js');
        const finalUmask = process.umask ? process.umask() : 0;
        console.log(JSON.stringify({
            umaskMatches: initialUmask === finalUmask,
            fileCreated,
            dirCreated,
            serverListening
        }));
    `;
    const output = cp.execSync('node -e "' + script.replace(/"/g, '\\"').replace(/\n/g, ' ') + '"', { encoding: 'utf8' }).trim();
    const result = JSON.parse(output);
    assert.equal(result.umaskMatches, true);
    assert.equal(result.fileCreated, false);
    assert.equal(result.dirCreated, false);
    assert.equal(result.serverListening, false);
});

test('failure to apply chmod on token or credentials directory propagates error to fail startup', () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-chmod-test-'));
    const testTokenPath = path.join(tempDirectory, '.watsup_ipc_token');
    fs.writeFileSync(testTokenPath, 'e'.repeat(64), 'utf8');

    const originalChmod = fs.chmodSync;
    fs.chmodSync = (filePath, mode) => {
        if (filePath === testTokenPath || filePath === tempDirectory) {
            throw new Error('Chmod failed on simulated locked file');
        }
        return originalChmod(filePath, mode);
    };

    try {
        assert.throws(() => loadOrCreateToken(testTokenPath), /Chmod failed/);
        assert.throws(() => enforceSecurePermissions(tempDirectory), /Chmod failed/);
    } finally {
        fs.chmodSync = originalChmod;
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('secureAtomicWriteFile writes content and enforces 0600 permissions', (t) => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-write-test-'));
    const testFile = path.join(tempDirectory, 'test_file.txt');
    try {
        secureAtomicWriteFile(testFile, 'hello secure file', { encoding: 'utf8' });
        assert.equal(fs.readFileSync(testFile, 'utf8'), 'hello secure file');

        if (process.platform === 'win32') {
            t.skip('POSIX permission bits are not supported on Windows.');
        } else {
            const stat = fs.statSync(testFile);
            assert.equal(stat.mode & 0o777, 0o600);
        }
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('contacts_cache.json and qr.png are written with 0600 permissions on POSIX using temp directory', async (t) => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-perm-test-'));
    const tempCachePath = path.join(tempDirectory, 'contacts_cache.json');
    const tempQrPath = path.join(tempDirectory, 'qr.png');

    try {
        const cachedList = [{ id: '123@s.whatsapp.net', name: 'Alice' }];
        secureAtomicWriteJson(tempCachePath, cachedList);

        assert.ok(fs.existsSync(tempCachePath));
        if (process.platform === 'win32') {
            t.skip('POSIX permission bits are not supported on Windows.');
        } else {
            const cacheStat = fs.statSync(tempCachePath);
            assert.equal(cacheStat.mode & 0o777, 0o600);
        }

        await writeQrSecurely('https://whatsapp.com', tempQrPath);
        assert.ok(fs.existsSync(tempQrPath));
        assert.ok(fs.statSync(tempQrPath).size > 0);

        if (process.platform === 'win32') {
            t.skip('POSIX permission bits are not supported on Windows.');
        } else {
            const qrStat = fs.statSync(tempQrPath);
            assert.equal(qrStat.mode & 0o777, 0o600);
        }
    } finally {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('formatErrorBriefly redacts keys, sessions, tokens, and raw buffers', () => {
    const sensitiveToken = 'a'.repeat(64);
    const err1 = new Error('Connection failed because token ' + sensitiveToken + ' is invalid');
    const brief1 = formatErrorBriefly(err1);
    assert.match(brief1, /\[REDACTED_/);
    assert.ok(!brief1.includes(sensitiveToken));

    const err2 = { name: 'BaileysError', message: 'Failed to write session state', statusCode: 403, code: 'WRITE_FAIL' };
    const brief2 = formatErrorBriefly(err2);
    assert.equal(brief2, '[BaileysError] Failed to write [REDACTED_SESSION] state (Status: 403) (Code: WRITE_FAIL)');

    const errWithNumData = { name: 'Error', message: 'bad-request', output: { statusCode: 500 }, data: 400 };
    assert.equal(formatErrorBriefly(errWithNumData), '[Error] bad-request (Status: 500) (Data: 400)');

    const errWithStrData = { name: 'Error', message: 'fail', data: 'bad token for 68337409228891@lid' };
    const briefStrData = formatErrorBriefly(errWithStrData);
    assert.match(briefStrData, /\(Data: bad \[REDACTED_TOKEN\] for \[REDACTED_JID\]\)$/);
    assert.ok(!briefStrData.includes('68337409228891@lid'));
});


test('fetchGroupsList deduplicates concurrent group sync requests', async () => {
    const cachePath = path.join(__dirname, 'contacts_cache.json');
    const originalCacheExists = fs.existsSync(cachePath);
    const originalCacheContent = originalCacheExists ? fs.readFileSync(cachePath) : null;

    // Reset internal state
    const state = getConnectionState();
    state.status = 'connected';
    state.groupsSynced = false;
    setSocketGeneration(10);
    setLastSyncedGeneration(-1);
    setCurrentGroupSyncPromiseGen(-1);

    const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-contacts-test-'));
    const testCachePath = path.join(testTempDir, 'contacts_cache.json');
    const testContactsMap = new Map();

    let fetchCount = 0;
    const mockSock = {
        groupFetchAllParticipating: async () => {
            fetchCount++;
            await new Promise((resolve) => setTimeout(resolve, 50));
            return { '123@g.us': { subject: 'Test Group' } };
        }
    };
    setSock(mockSock);

    // Call fetchGroupsList concurrently passing isolated dependencies
    const p1 = fetchGroupsList(testContactsMap, testCachePath);
    const p2 = fetchGroupsList(testContactsMap, testCachePath);
    const p3 = fetchGroupsList(testContactsMap, testCachePath);

    await Promise.all([p1, p2, p3]);

    assert.equal(fetchCount, 1, 'groupFetchAllParticipating must be called exactly once.');
    assert.equal(getLastSyncedGeneration(), 10, 'lastSyncedGeneration must be set to current socket generation.');

    // Assert isolated cache was written to correctly
    assert.ok(fs.existsSync(testCachePath), 'Isolated test cache file must exist');
    const testCacheData = JSON.parse(fs.readFileSync(testCachePath, 'utf8'));
    assert.equal(testCacheData.length, 1, 'Test cache must contain exactly 1 entry');
    assert.equal(testCacheData[0].id, '123@g.us', 'Group JID match');

    // Assert no leakage to production contacts_cache.json
    if (originalCacheExists) {
        assert.ok(fs.existsSync(cachePath), 'Production cache must still exist');
        assert.deepEqual(fs.readFileSync(cachePath), originalCacheContent, 'Production cache content must be unchanged');
    } else {
        assert.ok(!fs.existsSync(cachePath), 'Production cache must not have been created');
    }

    // Clean up test temp dir
    fs.rmSync(testTempDir, { recursive: true, force: true });
});

test('fetchGroupsList allows new sync on reconnect socket generation change and discards outdated results', async () => {
    const cachePath = path.join(__dirname, 'contacts_cache.json');
    const originalCacheExists = fs.existsSync(cachePath);
    const originalCacheContent = originalCacheExists ? fs.readFileSync(cachePath) : null;

    // Reset internal state
    const state = getConnectionState();
    state.status = 'connected';
    state.groupsSynced = false;
    setSocketGeneration(20);
    setLastSyncedGeneration(-1);
    setCurrentGroupSyncPromiseGen(-1);

    const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-contacts-test-'));
    const testCachePath = path.join(testTempDir, 'contacts_cache.json');
    const testContactsMap = new Map();

    let resolveFetchPromise;
    const fetchPromise = new Promise((resolve) => {
        resolveFetchPromise = resolve;
    });

    let fetchCount = 0;
    const mockSock1 = {
        groupFetchAllParticipating: async () => {
            fetchCount++;
            await fetchPromise; // Block until we simulate reconnect
            return { '999@g.us': { subject: 'Stale Group' } };
        }
    };
    setSock(mockSock1);

    // Start sync 1 (socket generation 20) with isolated dependencies
    const p1 = fetchGroupsList(testContactsMap, testCachePath);

    // Now simulate reconnect (socket generation changes to 21)
    setSocketGeneration(21);

    let fetchCount2 = 0;
    const mockSock2 = {
        groupFetchAllParticipating: async () => {
            fetchCount2++;
            return { '888@g.us': { subject: 'Fresh Group' } };
        }
    };
    setSock(mockSock2);

    // Start sync 2 (socket generation 21) with isolated dependencies
    const p2 = fetchGroupsList(testContactsMap, testCachePath);

    // Resolve first sync promise
    resolveFetchPromise();

    await Promise.all([p1, p2]);

    assert.equal(fetchCount, 1, 'First mock socket fetch must be called.');
    assert.equal(fetchCount2, 1, 'Second mock socket fetch must be called.');
    assert.equal(getLastSyncedGeneration(), 21, 'lastSyncedGeneration should reflect the latest successful generation.');

    // Assert only the fresh group (from generation 21) was saved to the test cache
    assert.ok(fs.existsSync(testCachePath), 'Isolated test cache file must exist');
    const testCacheData = JSON.parse(fs.readFileSync(testCachePath, 'utf8'));
    assert.equal(testCacheData.length, 1, 'Test cache must contain exactly 1 entry');
    assert.equal(testCacheData[0].id, '888@g.us', 'Should only keep Fresh Group from generation 21');
    assert.equal(testCacheData[0].name, '👥 [Group] Fresh Group', 'Name match');

    // Assert no leakage to production contacts_cache.json
    if (originalCacheExists) {
        assert.ok(fs.existsSync(cachePath), 'Production cache must still exist');
        assert.deepEqual(fs.readFileSync(cachePath), originalCacheContent, 'Production cache content must be unchanged');
    } else {
        assert.ok(!fs.existsSync(cachePath), 'Production cache must not have been created');
    }

    // Clean up test temp dir
    fs.rmSync(testTempDir, { recursive: true, force: true });
});

test('fetchGroupsList authoritative sync and stale group pruning', async () => {
    const cachePath = path.join(__dirname, 'contacts_cache.json');
    const originalCacheExists = fs.existsSync(cachePath);
    const originalCacheContent = originalCacheExists ? fs.readFileSync(cachePath) : null;

    const testTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-contacts-prune-'));
    const testCachePath = path.join(testTempDir, 'contacts_cache.json');

    const testContactsMap = new Map();
    testContactsMap.set('111@s.whatsapp.net', { id: '111@s.whatsapp.net', name: '👤 John Doe' });
    testContactsMap.set('old-group@g.us', { id: 'old-group@g.us', name: '👥 [Group] Old Group' });
    testContactsMap.set('keep-group@g.us', { id: 'keep-group@g.us', name: '👥 [Group] Keep Group' });

    const state = getConnectionState();
    state.status = 'connected';
    state.groupsSynced = false;
    setSocketGeneration(30);
    setLastSyncedGeneration(-1);
    setCurrentGroupSyncPromiseGen(-1);

    // 1. Sync returns only keep-group (updated) and a new-group
    const mockSock = {
        groupFetchAllParticipating: async () => {
            return {
                'keep-group@g.us': { subject: 'Keep Group Updated' },
                'new-group@g.us': { subject: 'New Group' }
            };
        }
    };
    setSock(mockSock);

    await fetchGroupsList(testContactsMap, testCachePath);

    // Assertions:
    assert.ok(testContactsMap.has('111@s.whatsapp.net'), 'Personal contact must remain');
    assert.ok(!testContactsMap.has('old-group@g.us'), 'Stale group must be pruned');
    assert.equal(testContactsMap.get('keep-group@g.us').name, '👥 [Group] Keep Group Updated', 'Keep group subject must be updated');
    assert.ok(testContactsMap.has('new-group@g.us'), 'New group must be added');

    // Assert cache was written
    assert.ok(fs.existsSync(testCachePath), 'Test cache must exist');
    let testCacheData = JSON.parse(fs.readFileSync(testCachePath, 'utf8'));
    assert.equal(testCacheData.length, 3, 'Cache must contain exactly 3 contacts');

    // 2. Test empty groups result -> prunes all groups
    setSocketGeneration(31);
    setSock({
        groupFetchAllParticipating: async () => {
            return {};
        }
    });
    await fetchGroupsList(testContactsMap, testCachePath);
    assert.equal(testContactsMap.size, 1, 'Only 1 contact should remain in the map');
    assert.ok(testContactsMap.has('111@s.whatsapp.net'), 'Personal contact must remain');

    // 3. Test outdated generation -> does not modify or write anything
    testContactsMap.set('another-group@g.us', { id: 'another-group@g.us', name: '👥 [Group] Another Group' });
    const cachedList = Array.from(testContactsMap.values());
    fs.writeFileSync(testCachePath, JSON.stringify(cachedList), 'utf8');
    const testCacheBeforeOutdated = fs.readFileSync(testCachePath, 'utf8');

    setSocketGeneration(32);
    let resolveOutdated;
    const outdatedPromise = new Promise((resolve) => { resolveOutdated = resolve; });
    setSock({
        groupFetchAllParticipating: async () => {
            await outdatedPromise;
            return { 'new-outdated-group@g.us': { subject: 'Outdated Group' } };
        }
    });

    const pOutdated = fetchGroupsList(testContactsMap, testCachePath);
    setSocketGeneration(33);
    resolveOutdated();
    await pOutdated;

    assert.ok(!testContactsMap.has('new-outdated-group@g.us'), 'Outdated group must not be added to map');
    assert.equal(fs.readFileSync(testCachePath, 'utf8'), testCacheBeforeOutdated, 'Cache must not be modified by outdated sync');

    // Assert no leakage to production contacts_cache.json
    if (originalCacheExists) {
        assert.ok(fs.existsSync(cachePath), 'Production cache must still exist');
        assert.deepEqual(fs.readFileSync(cachePath), originalCacheContent, 'Production cache content must be unchanged');
    } else {
        assert.ok(!fs.existsSync(cachePath), 'Production cache must not have been created');
    }

    // Clean up test temp dir
    fs.rmSync(testTempDir, { recursive: true, force: true });
});

test('POST /api/send transition progress phases correctly', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-send-phase-'));
    const dummyPath = path.join(tempDirectory, 'payload.txt');
    fs.writeFileSync(dummyPath, 'a'.repeat(2 * 1024 * 1024), 'utf8'); // 2MB

    const token = 'c'.repeat(64);
    const deferred = createDeferred();
    let capturedStream = null;

    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        getSock: () => ({
            sendMessage: async (jid, content) => {
                capturedStream = content.document.stream;
                return deferred.promise;
            }
        })
    });

    const listener = await listen(app);
    try {
        let hasResolved = false;
        const sendPromise = makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: dummyPath,
            recipient: '213661834572'
        });
        sendPromise.then(() => { hasResolved = true; });

        // 1. Wait for streaming phase (active=true)
        await waitUntil(async () => {
            const status = await makeRequest(listener.port, '/api/status', 'GET', token);
            return status.body.uploadProgress.active === true && status.body.uploadProgress.phase === 'streaming';
        });

        // Ensure capturedStream is now available and resume it
        assert.ok(capturedStream, 'Stream should have been captured');
        capturedStream.resume();

        // 2. Wait for awaiting_confirmation (active=true, percentage=99)
        await waitUntil(async () => {
            const status = await makeRequest(listener.port, '/api/status', 'GET', token);
            return status.body.uploadProgress.phase === 'awaiting_confirmation';
        }, 3000);

        const checkStatus = (await makeRequest(listener.port, '/api/status', 'GET', token)).body.uploadProgress;
        assert.equal(checkStatus.active, true);
        assert.equal(checkStatus.percentage, 99);
        assert.equal(hasResolved, false, 'HTTP request must remain pending before sendMessage resolves');

        // 3. Resolve sendMessage call
        deferred.resolve({ key: { id: 'msg123' } });

        const result = await sendPromise;
        assert.equal(result.statusCode, 200);

        // Ensure status reflects completed (active=false, percentage=100)
        const finalStatus = (await makeRequest(listener.port, '/api/status', 'GET', token)).body.uploadProgress;
        assert.equal(finalStatus.active, false);
        assert.equal(finalStatus.percentage, 100);
        assert.equal(finalStatus.phase, 'completed');
        assert.equal(finalStatus.bytesSent, finalStatus.totalBytes);
    } finally {
        deferred.resolve();
        await closeServer(listener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('POST /api/send handles sendMessage failure and releases lock', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-send-fail-'));
    const dummyPath = path.join(tempDirectory, 'payload.txt');
    fs.writeFileSync(dummyPath, 'a'.repeat(1 * 1024 * 1024), 'utf8'); // 1MB

    const token = 'c'.repeat(64);
    const deferred = createDeferred();

    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        getSock: () => ({
            sendMessage: async (jid, content) => {
                content.document.stream.resume();
                await new Promise((resolve) => {
                    content.document.stream.on('end', resolve);
                    content.document.stream.on('error', resolve);
                });
                throw new Error('Socket closed abruptly');
            }
        })
    });

    const listener = await listen(app);
    try {
        const sendPromise = makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: dummyPath,
            recipient: '213661834572'
        });

        const result = await sendPromise;
        assert.equal(result.statusCode, 500);

        const status = (await makeRequest(listener.port, '/api/status', 'GET', token)).body.uploadProgress;
        assert.equal(status.active, false);
        assert.equal(status.phase, 'failed');
        assert.match(status.error, /Socket closed abruptly/);

        // Verify the lock is released and subsequent request succeeds or gets accepted
        const app2 = createApp({
            ipcToken: token,
            connectionState: { status: 'connected' },
            getSock: () => ({
                sendMessage: async (jid, content) => {
                    content.document.stream.resume();
                    await new Promise((resolve) => {
                        content.document.stream.on('end', resolve);
                        content.document.stream.on('error', resolve);
                    });
                    return { key: { id: 'msg456' } };
                }
            })
        });
        const listener2 = await listen(app2);
        try {
            const sendPromiseNext = await makeRequest(listener2.port, '/api/send', 'POST', token, {
                filePath: dummyPath,
                recipient: '213661834572'
            });
            assert.equal(sendPromiseNext.statusCode, 200);
        } finally {
            await closeServer(listener2.server);
        }
    } finally {
        await closeServer(listener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('handleBackgroundError side/lateral error during active send does not impact progress or locks', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-bg-err-'));
    const dummyPath = path.join(tempDirectory, 'payload.txt');
    fs.writeFileSync(dummyPath, 'a'.repeat(2 * 1024 * 1024), 'utf8'); // 2MB

    const token = 'd'.repeat(64);
    const deferred = createDeferred();

    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        getSock: () => ({
            sendMessage: async (jid, content) => {
                const stream = content.document.stream;
                const drained = new Promise((resolve) => {
                    stream.on('end', resolve);
                    stream.on('close', resolve);
                    stream.on('error', resolve);
                });
                stream.resume();
                const [res] = await Promise.all([deferred.promise, drained]);
                return res;
            }
        })
    });

    const listener = await listen(app);
    try {
        // 1. Start upload A
        const sendPromiseA = makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: dummyPath,
            recipient: '213661834572'
        });

        // Wait for streaming phase
        await waitUntil(async () => {
            const status = await makeRequest(listener.port, '/api/status', 'GET', token);
            const progress = status.body.uploadProgress;
            return progress.active === true && (progress.phase === 'streaming' || progress.phase === 'awaiting_confirmation');
        });

        const snapshot = (await makeRequest(listener.port, '/api/status', 'GET', token)).body.uploadProgress;

        // 2. Intercept a lateral/background decryption error
        const bgError = new Error('decryption failed for inbound encrypted message');
        bgError.name = 'DecryptionError';
        bgError.raw = Buffer.from('raw encrypted message payload');

        const logs = [];
        const mockLogger = {
            error: (msg, payload) => { logs.push(msg + (payload ? ' ' + payload : '')); },
            warn: (msg) => { logs.push(msg); }
        };

        handleBackgroundError(bgError, mockLogger);

        // Assert log message does not contain raw buffer or sensitive unredacted token
        const fullLogStr = logs.join('\n');
        assert.match(fullLogStr, /Unhandled Rejection/);
        assert.ok(!fullLogStr.includes('raw encrypted message payload'));

        // 3. Assert active progress state is still streaming/awaiting_confirmation and unaffected
        const statusCheck = (await makeRequest(listener.port, '/api/status', 'GET', token)).body.uploadProgress;
        assert.equal(statusCheck.active, true);
        assert.equal(statusCheck.totalBytes, snapshot.totalBytes);
        assert.ok(statusCheck.bytesSent >= snapshot.bytesSent);
        assert.ok(statusCheck.phase === 'streaming' || statusCheck.phase === 'awaiting_confirmation');

        // 4. Assert concurrent request B still returns 409
        const sendPromiseB = await makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: dummyPath,
            recipient: '213661834572'
        });
        assert.equal(sendPromiseB.statusCode, 409);

        // Resolve A
        deferred.resolve({ key: { id: 'msg123' } });
        const resultA = await sendPromiseA;
        assert.equal(resultA.statusCode, 200);

        // Verify completion fields
        const postStatus = (await makeRequest(listener.port, '/api/status', 'GET', token)).body.uploadProgress;
        assert.equal(postStatus.active, false);
        assert.equal(postStatus.percentage, 100);
        assert.equal(postStatus.phase, 'completed');
        assert.equal(postStatus.bytesSent, postStatus.totalBytes);

        // 5. Assert next request succeeds after A completes
        const sendPromiseC = await makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: dummyPath,
            recipient: '213661834572'
        });
        assert.equal(sendPromiseC.statusCode, 200);

    } finally {
        deferred.resolve();
        await closeServer(listener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('createSanitizedLogger recursively redacts sensitive data and JIDs', async () => {
    const logs = [];
    const destination = new (require('stream').Writable)({
        write(chunk, encoding, callback) {
            logs.push(chunk.toString());
            callback();
        }
    });

    const testLogger = createSanitizedLogger(destination, { level: 'info' });
    testLogger.info({
        msg: 'unhandled error occurred',
        raw: 'sensitive raw payload string',
        token: 'sensitive token string',
        node: { content: 'sensitive node content data' },
        buffer: Buffer.from('some secret byte data'),
        jid: '1234567890@s.whatsapp.net',
        otherField: 'safe data value',
        err: new Error('critical key lookup failed')
    });

    // Wait a brief moment for pino to write
    await new Promise(resolve => setTimeout(resolve, 50));

    const loggedStr = logs.join('\n');

    // Assert sensitive fields are redacted
    assert.ok(!loggedStr.includes('sensitive raw payload string'), 'Should redact raw field');
    assert.ok(!loggedStr.includes('sensitive token string'), 'Should redact token field');
    assert.ok(!loggedStr.includes('sensitive node content data'), 'Should redact node.content');
    assert.ok(!loggedStr.includes('some secret byte data'), 'Should redact buffer');
    assert.ok(!loggedStr.includes('1234567890@s.whatsapp.net'), 'Should redact JID');

    // Assert safe/generic fields are preserved
    assert.ok(loggedStr.includes('unhandled error occurred'), 'Should preserve msg text');
    assert.ok(loggedStr.includes('safe data value'), 'Should preserve safe fields');
    assert.ok(loggedStr.includes('critical [REDACTED_KEY] lookup failed'), 'Should preserve error message');
});

test('waitUntil awaits async predicates and throws on timeout', async () => {
    let callCount = 0;
    const asyncPredicate = async () => {
        callCount++;
        return callCount >= 3;
    };

    await waitUntil(asyncPredicate, 500);
    assert.ok(callCount >= 3, 'Should wait until predicate evaluates to true');

    // Test timeout throwing
    let timedOut = false;
    try {
        await waitUntil(async () => false, 100);
    } catch (err) {
        if (err.message.includes('Timed out')) {
            timedOut = true;
        }
    }
    assert.ok(timedOut, 'Should throw a timeout error if predicate never returns true');
});

test('resolveWhatsAppVersion prefers live WA Web version when isLatest is true', async () => {
    const mockLogger = { log() {}, warn() {}, error() {} };
    let waWebCalledWith = null;
    let baileysCalled = false;

    const result = await resolveWhatsAppVersion({
        fetchWaWeb: async (opts) => {
            waWebCalledWith = opts;
            return { version: [2, 3000, 1057592915], isLatest: true };
        },
        fetchBaileys: async () => {
            baileysCalled = true;
            return { version: [2, 3000, 1023223821], isLatest: true };
        },
        logger: mockLogger
    });

    assert.equal(waWebCalledWith.timeout, 10000);
    assert.ok(waWebCalledWith.signal instanceof AbortSignal, 'resolveWhatsAppVersion must pass AbortSignal timeout for fetch compatibility');
    assert.equal(baileysCalled, false);
    assert.deepEqual(result, {
        version: [2, 3000, 1057592915],
        isLatest: true,
        source: 'wa-web'
    });
});

test('resolveWhatsAppVersion falls back to fetchLatestBaileysVersion when WA Web fetch returns isLatest false or throws', async () => {
    const mockLogger = { log() {}, warn() {}, error() {} };

    const resultFromStale = await resolveWhatsAppVersion({
        fetchWaWeb: async () => ({
            version: [2, 3000, 1023223821],
            isLatest: false,
            error: new Error('blocked')
        }),
        fetchBaileys: async () => ({
            version: [2, 3000, 1057599999],
            isLatest: true
        }),
        logger: mockLogger
    });

    assert.deepEqual(resultFromStale, {
        version: [2, 3000, 1057599999],
        isLatest: true,
        source: 'baileys'
    });

    const resultFromThrow = await resolveWhatsAppVersion({
        fetchWaWeb: async () => {
            throw new Error('network error');
        },
        fetchBaileys: async () => ({
            version: [2, 3000, 1057598888],
            isLatest: true
        }),
        logger: mockLogger
    });

    assert.deepEqual(resultFromThrow, {
        version: [2, 3000, 1057598888],
        isLatest: true,
        source: 'baileys'
    });
});

test('resolveWhatsAppVersion ignores stale isLatest false results and uses updated fallback tuple', async () => {
    const mockLogger = { log() {}, warn() {}, error() {} };

    const result = await resolveWhatsAppVersion({
        fetchWaWeb: async () => {
            throw new Error('ECONNRESET');
        },
        fetchBaileys: async () => ({
            version: [2, 3000, 1023223821],
            isLatest: false,
            error: new Error('404')
        }),
        logger: mockLogger
    });

    assert.deepEqual(result, {
        version: FALLBACK_WA_VERSION,
        isLatest: false,
        source: 'fallback'
    });
});

test('getReconnectDelayMs applies capped exponential backoff', () => {
    assert.equal(getReconnectDelayMs(0), 3000);
    assert.equal(getReconnectDelayMs(1), 6000);
    assert.equal(getReconnectDelayMs(2), 12000);
    assert.equal(getReconnectDelayMs(3), 24000);
    assert.equal(getReconnectDelayMs(4), 30000);
    assert.equal(getReconnectDelayMs(10), 30000);
    assert.equal(getReconnectDelayMs(-5), 3000);
    assert.equal(getReconnectDelayMs(NaN), 3000);
    assert.equal(getReconnectDelayMs('invalid'), 3000);
});

test('POST /api/send rejects 0-byte files, symlinks, and protected internal security files', async (t) => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-send-sec-'));
    const customAuthDir = path.join(tempDirectory, 'auth_info_baileys');
    fs.mkdirSync(customAuthDir, { recursive: true });
    const credsFile = path.join(customAuthDir, 'creds.json');
    fs.writeFileSync(credsFile, '{"me":{"id":"123"}}', 'utf8');

    const customTokenPath = path.join(tempDirectory, '.watsup_ipc_token');
    const token = 'f'.repeat(64);
    fs.writeFileSync(customTokenPath, token, 'utf8');

    const emptyFile = path.join(tempDirectory, 'empty.bin');
    fs.writeFileSync(emptyFile, Buffer.alloc(0));

    const validFile = path.join(tempDirectory, 'valid.bin');
    fs.writeFileSync(validFile, 'hello world', 'utf8');

    const symlinkFile = path.join(tempDirectory, 'link_to_valid.bin');

    const app = createApp({
        ipcToken: token,
        authDir: customAuthDir,
        tokenPath: customTokenPath,
        connectionState: { status: 'connected' },
        getSock: () => ({
            sendMessage: async (jid, content) => {
                content.document.stream.resume();
                return { key: { id: 'ok' } };
            }
        })
    });

    const listener = await listen(app);
    try {
        const emptyRes = await makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: emptyFile,
            recipient: '213661834572'
        });
        assert.equal(emptyRes.statusCode, 400);
        assert.match(emptyRes.body.error, /empty/i);

        const credsRes = await makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: credsFile,
            recipient: '213661834572'
        });
        assert.equal(credsRes.statusCode, 403);
        assert.match(credsRes.body.error, /Forbidden/i);

        const tokenRes = await makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: customTokenPath,
            recipient: '213661834572'
        });
        assert.equal(tokenRes.statusCode, 403);

        let symlinkCreated = true;
        try {
            fs.symlinkSync(validFile, symlinkFile);
        } catch (err) {
            symlinkCreated = false;
        }
        if (symlinkCreated) {
            const symRes = await makeRequest(listener.port, '/api/send', 'POST', token, {
                filePath: symlinkFile,
                recipient: '213661834572'
            });
            assert.equal(symRes.statusCode, 400);
            assert.match(symRes.body.error, /Symbolic links/i);
        }
    } finally {
        await closeServer(listener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('isProtectedInternalPath identifies auth files and tokens while allowing user files', () => {
    const authCreds = path.join(__dirname, 'auth_info_baileys', 'creds.json');
    const ipcToken = path.join(__dirname, '.watsup_ipc_token');
    const normalUserFile = path.join(os.tmpdir(), 'user_video.mp4');

    assert.equal(isProtectedInternalPath(authCreds), true);
    assert.equal(isProtectedInternalPath(ipcToken), true);
    assert.equal(isProtectedInternalPath(normalUserFile), false);
});

test('sanitizePayload handles circular references and redacts expanded sensitive keys', () => {
    const payload = {
        authorization: 'Bearer secret123',
        cookie: 'session=abc',
        secret: 'top-secret',
        password: 'hunter2',
        lidMessage: 'peer from 68337409228891@lid failed',
        safe: 'visible'
    };
    payload.self = payload;

    const sanitized = sanitizePayload(payload);
    assert.equal(sanitized.authorization, '[REDACTED_AUTHORIZATION]');
    assert.equal(sanitized.cookie, '[REDACTED_COOKIE]');
    assert.equal(sanitized.secret, '[REDACTED_SECRET]');
    assert.equal(sanitized.password, '[REDACTED_PASSWORD]');
    assert.equal(sanitized.lidMessage, 'peer from [REDACTED_JID] failed');
    assert.equal(sanitized.safe, 'visible');
    assert.equal(sanitized.self, '[REDACTED_CIRCULAR]');
});

test('POST /api/cancel aborts an active upload and releases send lock', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-cancel-test-'));
    const dummyPath = path.join(tempDirectory, 'payload.bin');
    fs.writeFileSync(dummyPath, 'c'.repeat(512 * 1024), 'utf8');

    const token = 'e'.repeat(64);
    let streamStarted = createDeferred();
    let allowFinish = false;
    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        getSock: () => ({
            sendMessage: async (jid, content) => {
                const stream = content.document.stream;
                if (!allowFinish) {
                    streamStarted.resolve();
                    await new Promise((resolve, reject) => {
                        stream.on('error', reject);
                        stream.on('end', resolve);
                    });
                    return { key: { id: 'never' } };
                }
                stream.resume();
                await new Promise((resolve, reject) => {
                    stream.on('end', resolve);
                    stream.on('error', reject);
                });
                return { key: { id: 'ok' } };
            }
        })
    });

    const listener = await listen(app);
    try {
        const sendPromise = makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: dummyPath,
            recipient: '213661834572'
        });
        await streamStarted.promise;

        const cancelRes = await makeRequest(listener.port, '/api/cancel', 'POST', token, {});
        assert.equal(cancelRes.statusCode, 200);
        assert.equal(cancelRes.body.cancelled, true);

        const abortedSend = await sendPromise;
        assert.equal(abortedSend.statusCode, 499);
        assert.equal(abortedSend.body.cancelled, true);

        const statusAfterCancel = await makeRequest(listener.port, '/api/status', 'GET', token);
        assert.equal(statusAfterCancel.body.uploadProgress.active, false);
        assert.equal(statusAfterCancel.body.uploadProgress.phase, 'cancelled');

        allowFinish = true;
        const nextSend = await makeRequest(listener.port, '/api/send', 'POST', token, {
            filePath: dummyPath,
            recipient: '213661834572'
        });
        assert.equal(nextSend.statusCode, 200);
    } finally {
        await closeServer(listener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('createTrackedUpload streams over HTTP with live progress, host fallback, and AbortSignal cancellation', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-tracked-upload-'));
    const encFile = path.join(tempDirectory, 'enc.bin');
    const totalBytes = 1024 * 1024;
    fs.writeFileSync(encFile, Buffer.alloc(totalBytes, 1));

    const capturedRequests = [];
    const failingHandler = (req, res) => {
        req.resume();
        res.statusCode = 500;
        res.end('fail');
    };
    const successHandler = (req, res) => {
        let receivedBytes = 0;
        req.on('data', (chunk) => {
            receivedBytes += chunk.length;
        });
        req.on('end', () => {
            capturedRequests.push({
                method: req.method,
                url: req.url,
                headers: req.headers,
                receivedBytes
            });
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                url: 'https://mmg.whatsapp.net/v/t62/test',
                direct_path: '/v/t62/test',
                meta_hmac: 'hmac123',
                fbid: 'fbid123',
                ts: 1700000000,
                handle: 'handle-xyz'
            }));
        });
    };

    let slowSocket = null;
    const stallHandler = (req, res) => {
        slowSocket = req.socket;
        req.on('data', () => {});
        // Keep response open until aborted
    };

    const failingListener = await listen(failingHandler);
    const successListener = await listen(successHandler);
    const stallListener = await listen(stallHandler);

    try {
        const refreshCalls = [];
        const ac = new AbortController();
        const updates = [];
        const trackedUpload = createTrackedUpload({
            sock: {
                refreshMediaConn: async (force) => {
                    refreshCalls.push(force);
                    return {
                        auth: 'auth+token/1',
                        hosts: [
                            { hostname: `127.0.0.1:${failingListener.port}` },
                            { hostname: `127.0.0.1:${successListener.port}` }
                        ]
                    };
                }
            },
            signal: ac.signal,
            protocol: 'http:',
            logger: { log() {}, warn() {} },
            onProgress: (p) => updates.push(p)
        });

        const result = await trackedUpload(encFile, {
            mediaType: 'document',
            fileEncSha256B64: 'abc+/==',
            timeoutMs: 5000
        });

        assert.deepEqual(refreshCalls, [false]);
        assert.equal(capturedRequests.length, 1);
        assert.equal(capturedRequests[0].method, 'POST');
        assert.match(capturedRequests[0].url, /^\/mms\/document\/abc-_\?auth=auth%2Btoken%2F1&token=abc-_$/);
        assert.equal(capturedRequests[0].headers['origin'], 'https://web.whatsapp.com');
        assert.equal(capturedRequests[0].headers['content-type'], 'application/octet-stream');
        assert.equal(capturedRequests[0].headers['content-length'], String(totalBytes));
        assert.equal(capturedRequests[0].receivedBytes, totalBytes);

        assert.deepEqual(result, {
            mediaUrl: 'https://mmg.whatsapp.net/v/t62/test',
            directPath: '/v/t62/test',
            meta_hmac: 'hmac123',
            fbid: 'fbid123',
            ts: 1700000000,
            handle: 'handle-xyz'
        });

        assert.ok(updates.length >= 1, 'Expected at least one live upload progress update');
        const lastUpdate = updates[updates.length - 1];
        assert.equal(lastUpdate.loaded, totalBytes);
        assert.equal(lastUpdate.total, totalBytes);
        assert.equal(lastUpdate.phase, 'awaiting_confirmation');
        assert.equal(lastUpdate.percentage, 99);
        assert.ok(lastUpdate.speedBytesPerSec > 0);
        assert.ok(lastUpdate.etaSeconds >= 0);

        // Pre-aborted signal must fail immediately with ERR_UPLOAD_CANCELLED
        ac.abort();
        await assert.rejects(
            () => trackedUpload(encFile, { mediaType: 'document', fileEncSha256B64: 'abc', timeoutMs: 1000 }),
            (err) => err && err.code === 'ERR_UPLOAD_CANCELLED'
        );

        // Mid-request abort must cancel in-flight request with ERR_UPLOAD_CANCELLED
        const midAbort = new AbortController();
        const midUpload = createTrackedUpload({
            sock: {
                refreshMediaConn: async () => ({
                    auth: 'auth2',
                    hosts: [{ hostname: `127.0.0.1:${stallListener.port}` }]
                })
            },
            signal: midAbort.signal,
            protocol: 'http:',
            logger: { log() {}, warn() {} },
            onProgress: (p) => {
                if (p.loaded >= totalBytes && !midAbort.signal.aborted) {
                    midAbort.abort();
                }
            }
        });

        await assert.rejects(
            () => midUpload(encFile, { mediaType: 'document', fileEncSha256B64: 'abc', timeoutMs: 5000 }),
            (err) => err && err.code === 'ERR_UPLOAD_CANCELLED'
        );
    } finally {
        if (slowSocket && !slowSocket.destroyed) {
            try { slowSocket.destroy(); } catch (e) {}
        }
        await closeServer(failingListener.server);
        await closeServer(successListener.server);
        await closeServer(stallListener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('GET /api/contacts?refresh=1 triggers forced group sync', async () => {
    const token = 'a'.repeat(64);
    const calls = [];
    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        fetchGroupsList: async (force = false) => {
            calls.push(Boolean(force));
        },
        getSock: () => ({})
    });

    const listener = await listen(app);
    try {
        const normalRes = await makeRequest(listener.port, '/api/contacts', 'GET', token);
        assert.equal(normalRes.statusCode, 200);
        const refreshRes = await makeRequest(listener.port, '/api/contacts?refresh=1', 'GET', token);
        assert.equal(refreshRes.statusCode, 200);
        assert.deepEqual(calls, [false, true]);
    } finally {
        await closeServer(listener.server);
    }
});

test('shouldSyncInitialHistoryMessage allows only lightweight LID-mapping sync types', () => {
    const { HistorySyncType } = proto.HistorySync;
    assert.equal(shouldSyncInitialHistoryMessage({ syncType: HistorySyncType.INITIAL_BOOTSTRAP }), true);
    assert.equal(shouldSyncInitialHistoryMessage({ syncType: HistorySyncType.PUSH_NAME }), true);
    assert.equal(shouldSyncInitialHistoryMessage({ syncType: HistorySyncType.NON_BLOCKING_DATA }), true);

    assert.equal(shouldSyncInitialHistoryMessage({ syncType: HistorySyncType.RECENT }), false);
    assert.equal(shouldSyncInitialHistoryMessage({ syncType: HistorySyncType.FULL }), false);
    assert.equal(shouldSyncInitialHistoryMessage({ syncType: HistorySyncType.ON_DEMAND }), false);
    assert.equal(shouldSyncInitialHistoryMessage({ syncType: HistorySyncType.INITIAL_STATUS_V3 }), false);

    assert.equal(shouldSyncInitialHistoryMessage({}), false);
    assert.equal(shouldSyncInitialHistoryMessage(null), false);
    assert.equal(shouldSyncInitialHistoryMessage(undefined), false);
});

test('POST /api/logout times out hanging sock.logout(), ends socket, calls onLogout before deleteAuthFolder, and resets state', async () => {
    const token = 'b'.repeat(64);
    const callOrder = [];
    const state = {
        status: 'connected',
        userInfo: { id: '12345@s.whatsapp.net' },
        qrAvailable: true,
        groupsSynced: true
    };

    const mockSock = {
        logout: () => new Promise(() => {}), // Never resolves
        end: () => { callOrder.push('sock.end'); }
    };

    const app = createApp({
        ipcToken: token,
        logoutTimeoutMs: 50,
        connectionState: state,
        getSock: () => mockSock,
        onLogout: () => { callOrder.push('onLogout'); },
        deleteAuthFolder: () => { callOrder.push('deleteAuthFolder'); }
    });

    const listener = await listen(app);
    try {
        const startedAt = Date.now();
        const res = await makeRequest(listener.port, '/api/logout', 'POST', token, {});
        const elapsedMs = Date.now() - startedAt;

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.ok(elapsedMs < 1500, `Expected quick timeout fallback, got ${elapsedMs}ms`);
        assert.deepEqual(callOrder, ['onLogout', 'sock.end', 'deleteAuthFolder']);
        assert.deepEqual(state, {
            status: 'disconnected',
            userInfo: null,
            qrAvailable: false,
            groupsSynced: false
        });
    } finally {
        await closeServer(listener.server);
    }
});

test('createTrackedUpload refreshes media connection and retries once on HTTP 401/403', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-upload-401-'));
    const encFile = path.join(tempDirectory, 'enc.bin');
    fs.writeFileSync(encFile, Buffer.alloc(64 * 1024, 2));

    let attemptUrls = [];
    const serverListener = await listen((req, res) => {
        attemptUrls.push(req.url);
        req.resume();
        req.on('end', () => {
            if (req.url.includes('auth=expired-token')) {
                res.statusCode = 401;
                res.end('unauthorized');
                return;
            }
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({
                url: 'https://mmg.whatsapp.net/v/t62/refreshed',
                direct_path: '/v/t62/refreshed'
            }));
        });
    });

    try {
        const refreshCalls = [];
        const trackedUpload = createTrackedUpload({
            sock: {
                refreshMediaConn: async (force) => {
                    refreshCalls.push(Boolean(force));
                    return {
                        auth: force ? 'fresh-token' : 'expired-token',
                        hosts: [{ hostname: `127.0.0.1:${serverListener.port}` }]
                    };
                }
            },
            protocol: 'http:',
            logger: { log() {}, warn() {} }
        });

        const result = await trackedUpload(encFile, {
            mediaType: 'document',
            fileEncSha256B64: 'xyz',
            timeoutMs: 3000
        });

        assert.deepEqual(refreshCalls, [false, true]);
        assert.equal(attemptUrls.length, 2);
        assert.match(attemptUrls[0], /auth=expired-token/);
        assert.match(attemptUrls[1], /auth=fresh-token/);
        assert.equal(result.mediaUrl, 'https://mmg.whatsapp.net/v/t62/refreshed');
        assert.equal(result.directPath, '/v/t62/refreshed');
    } finally {
        await closeServer(serverListener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});

test('POST /api/logout clears contactsMap and removes persisted cache file', async () => {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'watsup-logout-cache-'));
    const tempCachePath = path.join(tempDirectory, 'contacts_cache.json');
    fs.writeFileSync(tempCachePath, JSON.stringify([{ id: '123@s.whatsapp.net', name: 'Alice' }]), 'utf8');

    const contacts = new Map([['123@s.whatsapp.net', { id: '123@s.whatsapp.net', name: 'Alice' }]]);
    const token = 'c'.repeat(64);
    const app = createApp({
        ipcToken: token,
        connectionState: { status: 'connected' },
        contactsMap: contacts,
        cachePath: tempCachePath,
        deleteAuthFolder: () => {},
        getSock: () => ({})
    });

    const listener = await listen(app);
    try {
        const res = await makeRequest(listener.port, '/api/logout', 'POST', token, {});
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.equal(contacts.size, 0);
        assert.equal(fs.existsSync(tempCachePath), false);
    } finally {
        await closeServer(listener.server);
        fs.rmSync(tempDirectory, { recursive: true, force: true });
    }
});
