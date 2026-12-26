'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { Console } = require('node:console');
const { PassThrough } = require('node:stream');

const GoogleAuth = require('../lib/google-auth');
const NestConnection = require('../lib/nest-connection');
const log = {
    info: console.info,
    debug: console.debug,
    error: console.error
};

async function listen(t, handler) {
    const server = http.createServer(handler);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    return 'http://127.0.0.1:' + server.address().port + '/issueToken';
}

test('uses rotated Google cookies on renewal and after restart', async t => {
    const storagePath = fs.mkdtempSync(path.join(os.tmpdir(), 'homebridge-nest-test-'));
    t.after(() => fs.rmSync(storagePath, { recursive: true, force: true }));
    const requests = [];
    const issueToken = await listen(t, (request, response) => {
        requests.push(request.headers.cookie);
        if (requests.length === 2) {
            response.writeHead(429, { 'Set-Cookie': 'SIDCC=; Max-Age=0' });
            response.end();
            return;
        }
        const setCookies = requests.length === 1 ? [
            'SIDCC=rotated==; Priority=High',
            'deleteMe=; Max-Age=0',
            'expired=; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
            'keep=latest; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT'
        ] : ['SIDCC=second'];
        response.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': setCookies });
        response.end(JSON.stringify({ access_token: 'local-test-token' }));
    });

    const config = { issueToken, cookies: 'SID=original; SIDCC=first; deleteMe=old; expired=old; keep=old' };
    const first = new GoogleAuth(config, storagePath, log);
    assert.equal((await first.exchange(2000)).access_token, 'local-test-token');
    await assert.rejects(first.exchange(2000), { status: 429 });

    const restarted = new GoogleAuth(config, storagePath, log);
    await restarted.exchange(2000);
    await restarted.exchange(2000);
    assert.deepEqual(requests, [
        config.cookies,
        'SID=original; SIDCC=rotated==; keep=latest',
        'SID=original; SIDCC=rotated==; keep=latest',
        'SID=original; SIDCC=second; keep=latest'
    ]);

    const recaptured = new GoogleAuth({ issueToken, cookies: 'SID=fresh' }, storagePath, log);
    await recaptured.exchange(2000);
    assert.equal(requests[4], 'SID=fresh');
    if (process.platform !== 'win32') {
        for (const file of fs.readdirSync(storagePath)) {
            assert.equal(fs.statSync(path.join(storagePath, file)).mode & 0o777, 0o600);
        }
    }
});

test('concurrent Nest authentication calls share one Google exchange', async t => {
    let requests = 0;
    const issueToken = await listen(t, (_request, response) => {
        requests++;
        response.writeHead(400);
        response.end();
    });
    const connection = new NestConnection({ googleAuth: { issueToken, cookies: 'SID=local' } }, log, false, false);

    assert.deepEqual(await Promise.all([connection.auth(true), connection.auth()]), [false, false]);
    assert.equal(requests, 1);
    assert.equal(await connection.auth(), false);
    assert.equal(requests, 2);
});

test('preemptive Google session rejection preserves active Nest session safely without leaking secrets', async t => {
    const output = new PassThrough();
    const logger = new Console({ stdout: output, stderr: output });
    const issueToken = await listen(t, (_request, response) => {
        response.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': 'SIDCC=; Max-Age=0'
        });
        response.end(JSON.stringify({ error: 'USER_LOGGED_OUT', detail: 'private-response-detail' }));
    });
    const connection = new NestConnection({ googleAuth: { issueToken, cookies: 'SID=private-cookie; SIDCC=original' } }, logger, false, false);
    t.after(() => connection.clearPreemptiveReauthTimer());
    connection.connected = true;
    connection.hasAuthenticatedOnce = true;
    connection.token = 'still-valid-nest-session';
    connection.config.access_token = 'still-valid-nest-jwt';

    assert.equal(await connection.auth(true), false);
    assert.equal(connection.connected, true);
    assert.equal(connection.token, 'still-valid-nest-session');
    assert.equal(connection.config.access_token, 'still-valid-nest-jwt');
    assert.equal(connection.authFailed, true);
    assert.equal(connection.preemptiveReauthTimer, null);
    assert.equal(connection.googleAuth.cookies, 'SID=private-cookie; SIDCC=original');
    const messages = output.read(output.readableLength).toString();
    assert.match(messages, /Google token exchange rejected \(code USER_LOGGED_OUT\)/);
    assert.match(messages, /Capture fresh issueToken and cookies/);
    assert.match(messages, /Keeping the current Nest session active until it expires/);
    assert.doesNotMatch(messages, /private-cookie|private-response-detail|still-valid-nest/);
});

test('non-preemptive Google session rejection clears expired Nest session and notifies bound accessories', async t => {
    const output = new PassThrough();
    const logger = new Console({ stdout: output, stderr: output });
    const issueToken = await listen(t, (_request, response) => {
        response.writeHead(200, {
            'Content-Type': 'application/json',
            'Set-Cookie': 'NID=anon; Domain=.google.com; Path=/; HttpOnly'
        });
        response.end(JSON.stringify({ error: 'USER_LOGGED_OUT', detail: 'No active session found.' }));
    });
    const connection = new NestConnection({ googleAuth: { issueToken, cookies: 'SID=private-cookie; SIDCC=original' } }, logger, false, false);
    t.after(() => connection.clearPreemptiveReauthTimer());
    connection.connected = true;
    connection.hasAuthenticatedOnce = true;
    connection.token = 'expired-nest-session';
    connection.config.access_token = 'expired-nest-jwt';

    const pushed = [];
    const fakeService = {
        getCharacteristic: () => ({ updateValue: value => pushed.push(value) })
    };
    connection.accessories = {
        lock1: { boundCharacteristics: [[fakeService, 'LockCurrentState', () => 1]] }
    };

    assert.equal(await connection.auth(), false);
    assert.equal(connection.connected, false);
    assert.equal(connection.token, null);
    assert.equal(connection.config.access_token, undefined);
    assert.equal(connection.authFailed, true);
    assert.equal(connection.preemptiveReauthTimer, null);
    assert.equal(pushed.length, 1);
    assert.ok(pushed[0] instanceof Error);
    assert.equal(connection.googleAuth.cookies, 'SID=private-cookie; SIDCC=original');
});

test('concurrent preemptive auth joined by non-preemptive auth disconnects on USER_LOGGED_OUT', async t => {
    let release;
    const gate = new Promise(resolve => {
        release = resolve;
    });
    const issueToken = await listen(t, async (_request, response) => {
        await gate;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'USER_LOGGED_OUT' }));
    });
    const connection = new NestConnection({ googleAuth: { issueToken, cookies: 'SID=local' } }, log, false, false);
    t.after(() => connection.clearPreemptiveReauthTimer());
    connection.connected = true;
    connection.hasAuthenticatedOnce = true;
    connection.token = 'expired-midflight-session';

    const p1 = connection.auth(true);
    const p2 = connection.auth();
    release();
    assert.deepEqual(await Promise.all([p1, p2]), [false, false]);
    assert.equal(connection.connected, false);
    assert.equal(connection.token, null);
    assert.equal(connection.authFailed, true);
});

test('preemptive transient errors preserve active session and reschedule retry with backoff', async t => {
    const issueToken = await listen(t, (_request, response) => {
        response.writeHead(429);
        response.end();
    });
    const connection = new NestConnection({ googleAuth: { issueToken, cookies: 'SID=local' } }, log, false, false);
    t.after(() => connection.clearPreemptiveReauthTimer());
    connection.connected = true;
    connection.hasAuthenticatedOnce = true;
    connection.token = 'live-nest-session';
    connection.config.access_token = 'live-nest-jwt';

    assert.equal(await connection.auth(true), false);
    assert.equal(connection.connected, true);
    assert.equal(connection.token, 'live-nest-session');
    assert.equal(connection.config.access_token, 'live-nest-jwt');
    assert.equal(connection.authFailed, false);
    assert.notEqual(connection.preemptiveReauthTimer, null);
    assert.equal(connection.preemptiveRetryDelaySeconds, 120);

    assert.equal(await connection.auth(true), false);
    assert.equal(connection.preemptiveRetryDelaySeconds, 240);
});

test('post-startup non-preemptive transient error schedules automatic recovery timer', async t => {
    const issueToken = await listen(t, (_request, response) => {
        response.writeHead(503);
        response.end();
    });
    const connection = new NestConnection({ googleAuth: { issueToken, cookies: 'SID=local' } }, log, false, false);
    t.after(() => connection.clearPreemptiveReauthTimer());
    connection.connected = true;
    connection.hasAuthenticatedOnce = true;
    connection.token = 'expired-nest-session';

    assert.equal(await connection.auth(), false);
    assert.equal(connection.connected, false);
    assert.equal(connection.token, null);
    assert.equal(connection.authFailed, false);
    assert.notEqual(connection.preemptiveReauthTimer, null);
});

test('warns safely when configured cookies include Chrome/Edge DBSC cookie without exposing values', () => {
    const output = new PassThrough();
    const logger = new Console({ stdout: output, stderr: output });
    new GoogleAuth({
        issueToken: 'https://accounts.google.com/o/oauth2/iframerpc?action=issueToken',
        cookies: '__Secure-3PSID=secret-sid-val; __Secure-3PSIDTS=secret-dbsc-val; __Secure-3PSIDCC=secret-cc-val'
    }, undefined, logger);
    const messages = output.read(output.readableLength).toString();
    assert.match(messages, /device-bound session cookie\(s\) \(__Secure-3PSIDTS\)/);
    assert.doesNotMatch(messages, /secret-sid-val|secret-dbsc-val|secret-cc-val/);
});

test('NestDeviceAccessory returns error only on terminal disconnect and returns normal value during preemptive retry', () => {
    const { NestDeviceAccessory } = require('../lib/nest-device-accessory')();
    const handlers = {};
    const fakeChar = {
        on(event, fn) {
            handlers[event] = fn;
            return this;
        }
    };
    const fakeService = {
        getCharacteristic: () => fakeChar
    };
    const conn = { connected: true, authFailed: false };
    const fakeAccessory = {
        conn,
        name: 'Test Lock',
        log,
        boundCharacteristics: []
    };
    let setCalls = 0;
    NestDeviceAccessory.prototype.bindCharacteristic.call(
        fakeAccessory,
        fakeService,
        'LockCurrentState',
        'Locked',
        () => 1,
        (_val, cb) => {
            setCalls++;
            cb(null);
        }
    );

    // Healthy state
    handlers.get((err, val) => {
        assert.equal(err, null);
        assert.equal(val, 1);
    });
    // Preemptive auth failure while session is still live -> still returns live state
    conn.authFailed = true;
    handlers.get((err, val) => {
        assert.equal(err, null);
        assert.equal(val, 1);
    });
    // Terminal disconnect after session expires -> surfaces error to HomeKit instead of stale Locked
    conn.connected = false;
    handlers.get((err, val) => {
        assert.ok(err instanceof Error);
        assert.equal(val, undefined);
    });
    handlers.set(0, err => {
        assert.ok(err instanceof Error);
    });
    assert.equal(setCalls, 0);
    // Transient disconnect (not terminal) -> does not flicker unavailable
    conn.authFailed = false;
    handlers.get((err, val) => {
        assert.equal(err, null);
        assert.equal(val, 1);
    });
});

test('Nest session 503 during preemptive auth preserves active session and schedules retry', async t => {
    const NestEndpoints = require('../lib/nest-endpoints');
    const sessionUrl = await listen(t, (_request, response) => {
        response.writeHead(503);
        response.end();
    });
    const connection = new NestConnection({ access_token: 'still-valid-jwt' }, log, false, false);
    const prevSessionUrl = NestEndpoints.URL_NEST_AUTH;
    NestEndpoints.URL_NEST_AUTH = sessionUrl;
    t.after(() => {
        NestEndpoints.URL_NEST_AUTH = prevSessionUrl;
        connection.clearPreemptiveReauthTimer();
    });
    connection.connected = true;
    connection.hasAuthenticatedOnce = true;
    connection.token = 'live-nest-session';

    assert.equal(await connection.auth(true), false);
    assert.equal(connection.connected, true);
    assert.equal(connection.token, 'live-nest-session');
    assert.equal(connection.authFailed, false);
    assert.notEqual(connection.preemptiveReauthTimer, null);
});

test('does not log arbitrary Google error response contents', async t => {
    const output = new PassThrough();
    const logger = new Console({ stdout: output, stderr: output });
    const issueToken = await listen(t, (_request, response) => {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'SID=private-cookie-value' }));
    });
    const connection = new NestConnection({ googleAuth: { issueToken, cookies: 'SID=private-cookie' } }, logger, false, false);

    assert.equal(await connection.auth(), false);
    const messages = output.read(output.readableLength).toString();
    assert.match(messages, /INVALID_GOOGLE_RESPONSE/);
    assert.doesNotMatch(messages, /private-cookie/);
});
