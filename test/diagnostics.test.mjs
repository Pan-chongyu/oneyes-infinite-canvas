import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
const require = createRequire(import.meta.url);
const { createVault } = require('../desktop/vault.cjs');
const { createDiagnostics } = require('../desktop/diagnostics.cjs');
const { normalize } = require('../desktop/diagnostic-format.cjs');
const metadata = { version: '0.20.63', platform: 'macos', arch: 'arm64', os_release: '24.6.0', electron: '44.9.1' };

test('string errors, nested causes and fixed operations retain root classifications without private context', () => {
    assert.equal(normalize({ error: 'Invalid image data PRIVATE' }).reason, 'invalid-image');
    const cause = Object.assign(new Error('socket PRIVATE'), { code: 'ECONNRESET', status: 502 });
    const outer = new Error('friendly message PRIVATE', { cause });
    cause.cause = outer;
    const safe = normalize({ component: 'video', stage: 'download', operation: 'video-content', error: outer });
    assert.equal(safe.reason, 'server'); assert.equal(safe.code, 'ECONNRESET'); assert.equal(safe.status, 502); assert.equal(safe.operation, 'video-content');
    assert.doesNotMatch(JSON.stringify(safe), /PRIVATE|socket|friendly/);
    assert.equal(normalize({ error: outer, operation: 'PRIVATE-URL-token' }).operation, undefined);
    assert.equal(normalize({ error: new DOMException('timed out', 'TimeoutError') }).reason, 'timeout');
    assert.equal(normalize({ error: new DOMException('The operation was aborted due to timeout', 'TimeoutError') }).reason, 'timeout');
    assert.equal(normalize({ error: { response: { status: 422 } } }).reason, 'invalid-data');
});

test('verified recovery persists exact receipts across restart, ignores unrelated failures and records recurrence anew', async () => {
    let saved, online = false;
    const received = [], vault = { read: async () => saved, write: async value => { saved = value; } };
    const fetcher = async (_url, init) => { if (!online) throw Error('offline'); received.push(JSON.parse(init.body)); return new Response('{}'); };
    let client = await createDiagnostics({ vault, metadata, fetcher });
    const scope = { component: 'update', stage: 'check', operation: 'update-feed' };
    try {
        await client.report({ ...scope, error: new Error('network') });
        const first = JSON.parse(saved).pending[0].id;
        await client.report({ component: 'video', stage: 'poll', operation: 'video-grok', error: new Error('not found') });
        await client.recover(scope); await client.flush(); await client.close();
        assert.deepEqual(JSON.parse(saved).resolved, [first]); assert.equal(JSON.parse(saved).pending.length, 1);
        online = true;
        client = await createDiagnostics({ vault, metadata, fetcher }); await client.flush();
        assert.deepEqual(received.at(-1).resolved, [first]); assert.equal(received.at(-1).events[0].component, 'video');
        assert.deepEqual(JSON.parse(saved).resolved, []);
        await client.report({ ...scope, error: new Error('network') });
        assert.notEqual(JSON.parse(saved).pending[0].id, first);
        await client.recover({ ...scope, operation: 'update-package' });
        assert.equal(JSON.parse(saved).pending.length, 1);
    } finally { await client.close(); }
});

test('incomplete, invalid and unrelated recovery scopes cannot clear a pending Agent request', async () => {
    let saved;
    const client = await createDiagnostics({ metadata,
        vault: { read: async () => null, write: async value => { saved = value; } },
        fetcher: async () => { throw Error('offline'); } });
    try {
        await client.flush();
        const scope = { component: 'agent', stage: 'request', operation: 'agent-request' };
        await client.report({ ...scope, error: { status: 413 } });
        const id = JSON.parse(saved).pending[0].id;
        for (const change of [{ operation: undefined }, { operation: 'invalid' }, { operation: 'agent-models' },
            { stage: 'invalid' }, { component: undefined }]) {
            await client.recover({ ...scope, ...change });
            assert.equal(JSON.parse(saved).pending[0].id, id);
            assert.deepEqual(JSON.parse(saved).resolved, []);
        }
        await client.recover(scope);
        assert.deepEqual(JSON.parse(saved).resolved, [id]);
    } finally { await client.close(); }
});

test('recovery while an error upload is in flight sends a later tombstone without removing a fresh failure', async () => {
    let saved, started, release;
    const received = [], entered = new Promise(resolve => { started = resolve; }), blocked = new Promise(resolve => { release = resolve; });
    const client = await createDiagnostics({ vault: { read: async () => saved, write: async value => { saved = value; } }, metadata,
        fetcher: async (_url, init) => { received.push(JSON.parse(init.body)); if (received.length === 1) { started(); await blocked; } return new Response('{}'); } });
    const input = { component: 'agent', stage: 'request', operation: 'agent-models', error: new Error('network') };
    try {
        await client.flush(); await client.report(input);
        const first = JSON.parse(saved).pending[0].id, upload = client.flush(); await entered;
        await client.recover(input); await client.report(input); release(); await upload; await client.flush();
        assert.deepEqual(received[1].resolved, [first]); assert.equal(received[1].events.length, 1); assert.notEqual(received[1].events[0].id, first);
    } finally { release(); await client.close(); }
});

test('Agent startup diagnostics distinguish configuration, port, permissions and runtime without raw messages', () => {
    for (const [code, reason] of [['ERR_AGENT_CONFIG', 'configuration'], ['EADDRINUSE', 'configuration'], ['EPERM', 'permission'], ['EACCES', 'permission'], ['ERR_MODULE_NOT_FOUND', 'runtime'], ['ERR_AGENT_EXIT', 'runtime']]) {
        const safe = normalize({ component: 'agent', stage: 'startup', error: { code, message: 'PRIVATE token=SECRET' } });
        assert.equal(safe.code, code); assert.equal(safe.reason, reason); assert.equal(safe.stage, 'startup');
        assert.doesNotMatch(JSON.stringify(safe), /PRIVATE|SECRET/);
    }
});
test('redaction keeps technical classification and source locations without credentials or user content', () => {
    const value = normalize({ component: 'image', stage: 'submit', error: { name: 'TypeError', message: 'Invalid image data; prompt: private content sk-SECRET', code: 'Bearer SECRET', stack: 'Error: secret\n at method (/Users/private-name/app/desktop/main.cjs:2:4)\n at https://file.test/secret.png?token=PRIVATE\n at index-abc.js:1:2' }, prompt: 'PRIVATE', apiKey: 'SECRET' });
    assert.equal(value.reason, 'invalid-image'); assert.equal(value.error_type, 'TypeError');
    assert.deepEqual(value.stack, ['main.cjs:2:4', 'index-abc.js:1:2']);
    assert.doesNotMatch(JSON.stringify(value), /SECRET|PRIVATE|private-name|prompt|file.test|secret/);
});
test('encrypted offline queue survives restart, authenticates and deduplicates without replaying business requests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-diagnostics-'));
    const received = []; let registered = false, online = false, identity;
    const server = createServer(async (req, res) => {
        let raw = ''; for await (const chunk of req) raw += chunk;
        received.push({ path: req.url, data: JSON.parse(raw), token: req.headers.authorization });
        if (req.url.endsWith('/register')) { registered = true; identity = req.headers.authorization; }
        res.writeHead(registered ? 200 : 401); res.end('{}');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const fetcher = (url, init) => { if (!online) throw Error('offline'); assert.equal(init.redirect, 'error'); assert.equal(init.credentials, 'omit'); return fetch('http://127.0.0.1:' + server.address().port + new URL(url).pathname, init); };
    let client;
    try {
        client = await createDiagnostics({ vault: createVault(dir, 'diagnostics'), fetcher, metadata });
        const input = { component: 'image', stage: 'poll', error: new TypeError('fetch failed APIKey=PRIVATE prompt=PRIVATE') };
        await client.report(input); await client.report(input); await client.flush(); await client.close();
        assert.doesNotMatch(await readFile(join(dir, 'diagnostics.enc'), 'utf8'), /PRIVATE|TypeError/);
        const pending = JSON.parse(await createVault(dir, 'diagnostics').read());
        assert.equal(pending.pending.length, 1); assert.equal(pending.pending[0].count, 2);
        online = true;
        client = await createDiagnostics({ vault: createVault(dir, 'diagnostics'), fetcher, metadata });
        await client.flush();
        assert.equal(received.length, 3);
        assert.equal(received[0].path, '/api/canvas/errors'); assert.equal(received[1].path, '/api/canvas/register');
        assert.equal(received[0].token, identity); assert.equal(received[2].token, identity);
        assert.equal(received[2].data.events[0].count, 2);
        assert.doesNotMatch(JSON.stringify(received), /PRIVATE|prompt|APIKey/);
        assert.equal(JSON.parse(await createVault(dir, 'diagnostics').read()).pending.length, 0);
        await client.report({ component: 'app', stage: 'request', error: new DOMException('cancelled', 'AbortError') });
        assert.equal(JSON.parse(await createVault(dir, 'diagnostics').read()).pending.length, 0);
    } finally { await client?.close(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); }
});
test('disabled diagnostics do not read storage or contact production', async () => {
    const client = await createDiagnostics({ enabled: false, vault: { read() { throw Error('unexpected'); } }, fetcher() { throw Error('unexpected'); } });
    await client.report({ error: new Error('test') }); await client.flush(); await client.close();
});
test('an acknowledgement cannot remove a later occurrence; failed uploads retain data', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-diagnostics-race-'));
    let release, entered, responseStatus = 200;
    const started = new Promise(resolve => { entered = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    const vault = createVault(dir, 'diagnostics');
    const client = await createDiagnostics({ vault, metadata, fetcher: async () => { entered(); await wait; return new Response('{}', { status: responseStatus }); } });
    const input = { component: 'webdav', stage: 'sync', error: new Error('network') };
    try {
        await client.flush(); // Initial empty flush.
        await client.report(input);
        const upload = client.flush(); await started;
        await client.report(input); release(); await upload;
        let state = JSON.parse(await vault.read());
        assert.equal(state.pending.length, 1); assert.equal(state.pending[0].count, 1);
        responseStatus = 503; await client.flush();
        assert.equal(JSON.parse(await vault.read()).pending.length, 1);
        responseStatus = 200; await client.flush();
        assert.equal(JSON.parse(await vault.read()).pending.length, 0);
    } finally { release(); await client.close(); await rm(dir, { recursive: true, force: true }); }
});

test('closed diagnosis schema preserves zero/false, rejects non-integers, unsafe strings and extra context', () => {
    const { safeDiagnosis } = require('../desktop/diagnostic-format.cjs');
    const valid = { operation: 'agent-thread', phase: 'rpc', reason: 'rpc-params', transport: 'stdio',
        duration_ms: 0, attempt: 1, retryable: false, exit_code: -2147483648 };
    assert.deepEqual(safeDiagnosis({ ...valid, context: 'PRIVATE', headers: { Authorization: 'PRIVATE' }, url: 'PRIVATE' }), valid);
    assert.deepEqual(safeDiagnosis({ duration_ms: 86400000, attempt: 1000, exit_code: 4294967295, retryable: true }),
        { duration_ms: 86400000, attempt: 1000, exit_code: 4294967295, retryable: true });
    for (const value of [null, [], 'PRIVATE', { operation: 'PRIVATE', phase: 'PRIVATE', reason: 'unknown', transport: 'PRIVATE' },
        { attempt: 0, duration_ms: -1, exit_code: -2147483649, retryable: 0 },
        { attempt: 1001, duration_ms: 86400001, exit_code: 4294967296, retryable: 'true' },
        { attempt: 1.5, duration_ms: NaN, exit_code: Infinity }, { attempt: '1', duration_ms: false, exit_code: null },
        Object.create({ duration_ms: 1, operation: 'agent-thread', retryable: false })]) assert.equal(safeDiagnosis(value), undefined);
    const safe = normalize({ component: 'agent', stage: 'request', error: { code: 'ERR_AGENT_RPC_PARAMS',
        diagnosticOperation: 'agent-thread', stack: 'Error: PRIVATE\n at file:///PRIVATE/PRIVATE.ts:2:3\n at /PRIVATE/codex-client.ts:3:4',
        message: 'PRIVATE', diagnosis: { transport: 'stdio', url: 'PRIVATE' } } });
    assert.deepEqual(safe.stack, ['codex-client.ts:3:4']);
    assert.deepEqual(safe.diagnosis, { operation: 'agent-thread', phase: 'rpc', reason: 'rpc-params', transport: 'stdio' });
    assert.doesNotMatch(JSON.stringify(safe), /PRIVATE/);
    assert.deepEqual(normalize(safe), safe);
    assert.equal(normalize({ error: { status: 413 } }).reason, 'invalid-data');
    assert.equal(normalize({ error: { status: 401, message: '没有分组权限' } }).reason, 'authentication');
    assert.equal(normalize({ component: 'webdav', stage: 'sync', error: {} }).diagnosis, undefined);
});

test('timings and attempt counts merge while distinct phases, transports and exit codes remain independent', async () => {
    let stored;
    const bodies = [];
    const client = await createDiagnostics({ metadata: { ...metadata, context: 'PRIVATE' },
        vault: { read: async () => null, write: async value => { stored = value; } },
        fetcher: async (_url, init) => { bodies.push(init.body); return new Response('{}'); } });
    try {
        await client.flush();
        const input = { component: 'account', stage: 'request', operation: 'account-connect', error: { status: 401, message: 'PRIVATE' } };
        for (const attempt of [1, 2]) await client.report({ ...input, diagnosis: {
            phase: 'connect', transport: 'http', attempt, duration_ms: attempt * 30, retryable: attempt === 1, credentials: 'PRIVATE' } });
        await client.report({ ...input, diagnosis: { phase: 'connect', transport: 'ipc' } });
        await client.report({ ...input, diagnosis: { phase: 'request', transport: 'http' } });
        for (const exit_code of [0, 1]) await client.report({ component: 'agent', stage: 'crash', error: {
            code: 'ERR_AGENT_EXIT', diagnosis: { phase: 'exit', exit_code, detail: 'PRIVATE' } } });
        assert.doesNotMatch(stored, /PRIVATE/);
        await client.flush();
        assert.equal(bodies.length, 1);
        assert.doesNotMatch(bodies[0], /PRIVATE|Bearer|secret|credentials/);
        const { events } = JSON.parse(bodies[0]);
        assert.equal(new Set(events.map(event => event.fingerprint)).size, 5);
        assert.equal(events.length, 5);
        assert.equal(events[0].count, 2);
        assert.deepEqual(events[0].diagnosis, { operation: 'account-connect', phase: 'connect', transport: 'http',
            reason: 'authentication', attempt: 2, duration_ms: 60, retryable: false });
        assert.equal(events[3].diagnosis.exit_code, 0);
    } finally { await client.close(); }
});

test('a legacy receiver gets the original IDs on the next normal flush, with no extra retries on outages', async () => {
    for (const reject of [400, 422, 503, 429]) {
        let stored;
        const bodies = [];
        const client = await createDiagnostics({ metadata, vault: { read: async () => null, write: async value => { stored = value; } },
            fetcher: async (url, init) => {
                assert.equal(new URL(url).pathname, '/api/canvas/errors');
                assert.equal(init.credentials, 'omit');
                assert.ok(Buffer.byteLength(init.body) <= 8192);
                bodies.push(JSON.parse(init.body)); return new Response('{}', { status: bodies.length === 1 ? reject : 200 });
            } });
        try {
            await client.flush();
            await client.report({ component: 'image', stage: 'submit', operation: 'image-submit', error: { status: 422 }, diagnosis: { transport: 'http' } });
            await client.report({ component: 'agent', stage: 'request', operation: 'agent-thread', error: { code: 'ERR_AGENT_RPC_PARAMS' } });
            await client.flush();
            assert.equal(bodies.length, 1);
            assert.equal(JSON.parse(stored).pending[0].diagnosis.transport, 'http');
            await client.flush();
            assert.equal(bodies.length, 2);
            assert.equal(bodies[0].events[0].id, bodies[1].events[0].id);
            assert.equal(bodies[0].events[0].fingerprint, bodies[1].events[0].fingerprint);
            if (reject === 400 || reject === 422) {
                assert.ok(bodies[1].events.every(event => !('diagnosis' in event)));
                assert.equal(bodies[1].events[0].operation, undefined);
                assert.equal(bodies[1].events[1].operation, 'agent-thread');
            } else assert.deepEqual(bodies[1], bodies[0]);
            assert.deepEqual(JSON.parse(stored).pending, []);
        } finally { await client.close(); }
    }
});

test('restart rebuilds persisted rows from the whitelist, batches stay within the management envelope', async () => {
    let saved;
    const bodies = [], vault = { read: async () => saved, write: async value => { saved = value; } };
    const fetcher = async (_url, init) => { bodies.push(init.body); return new Response('{}'); };
    const client = await createDiagnostics({ metadata, vault, fetcher });
    await client.flush();
    for (let i = 1; i <= 27; i++) await client.report({ component: 'image', stage: 'poll', operation: 'image-poll',
        error: { status: 503 }, stack: ['image-tasks.ts:' + i + ':1'], diagnosis: { phase: 'poll', attempt: i, transport: 'http' } });
    await client.close();
    const pending = JSON.parse(saved);
    for (const row of pending.pending) {
        row.diagnosis.context = 'PRIVATE'; row.diagnosis.reason = 'PRIVATE'; row.url = 'PRIVATE'; row.stack.push('PRIVATE.ts:7:8');
    }
    saved = JSON.stringify(pending);
    const restored = await createDiagnostics({ metadata, vault, fetcher });
    try {
        await restored.flush(); await restored.flush(); await restored.flush();
        assert.ok(bodies.length >= 2);
        for (const body of bodies) { assert.ok(Buffer.byteLength(body) <= 8192); assert.doesNotMatch(body, /PRIVATE/); }
        assert.deepEqual(bodies.flatMap(body => JSON.parse(body).events.map(row => row.id)), pending.pending.map(row => row.id));
    } finally { await restored.close(); }
});

test('renderer operations retain the entry point and the original exception type across both privacy boundaries', () => {
    for (const phase of ['window-error', 'react-caught', 'react-uncaught', 'unhandled-rejection']) {
        const failure = new TypeError('Cannot read properties of null PRIVATE');
        failure.stack = 'TypeError: PRIVATE\n at handler (oneyes-canvas://app/assets/index-BFLUQx-m.js:10:129863)\n at /PRIVATE/secret.js:4:8';
        const row = normalize({ component: 'app', stage: 'renderer', error: failure, diagnosis: { phase, context: 'PRIVATE' } });
        assert.equal(row.operation, 'app-renderer');
        assert.equal(row.reason, 'runtime');
        assert.deepEqual(row.diagnosis, { phase, operation: 'app-renderer', reason: 'runtime' });
        assert.deepEqual(row.stack, ['index-BFLUQx-m.js:10:129863']);
        assert.doesNotMatch(JSON.stringify(row), /PRIVATE|handler|secret|context|app\//);
        assert.deepEqual(normalize(row), row);
    }
    assert.equal(normalize({ component: 'app', stage: 'renderer', error: { name: 'TypeError', message: 'Failed to fetch' } }).reason, 'network');
    assert.equal(normalize({ component: 'app', stage: 'renderer', error: { name: 'TypeError', message: 'cannot read properties of undefined (reading cancel)' } }).reason, 'runtime');
    assert.equal(normalize({ component: 'app', stage: 'renderer', operation: 'agent-thread', error: Error('PRIVATE') }).operation, 'agent-thread');
    assert.equal(normalize({ component: 'app', stage: 'crash', error: Error('PRIVATE') }).operation, undefined);
});

test('incident classifications survive the real queue and old receivers get the same event IDs without extensions', async t => {
    const batches = [];
    const client = await createDiagnostics({
        vault: { read: async () => null, write: async () => {} }, metadata,
        fetcher: async (_, init) => {
            batches.push(JSON.parse(init.body));
            return new Response('{}', { status: batches.length === 1 ? 422 : 200 });
        },
    });
    t.after(() => client.close());
    await client.flush();
    const cases = [
        ['app', 'renderer', 'app-renderer', 'window-error', 'runtime', new TypeError('PRIVATE')],
        ['app', 'renderer', 'app-renderer', 'react-uncaught', 'runtime', new TypeError('PRIVATE')],
        ['models', 'request', 'models-fetch', 'request', 'network', new Error('net::ERR_CONNECTION_RESET')],
        ['image', 'poll', 'image-poll', 'poll', 'server', { status: 503, message: 'PRIVATE cancelled' }],
        ['video', 'submit', 'video-bridge', 'submit', 'invalid-data', { status: 400, diagnosis: { reason: 'invalid-data' } }],
        ['update', 'check', 'update-feed', 'check', 'integrity', { diagnosis: { reason: 'integrity' } }],
    ];
    for (const [component, stage, operation, phase, , error] of cases) {
        await client.report(normalize({ component, stage, operation, error,
            diagnosis: { phase, context: 'PRIVATE' }, stack: ['PRIVATE', 'index-C1FmZpJD.js:443:11469'] }));
    }
    await client.flush();
    const [primary] = batches;
    assert.deepEqual(primary.events.map(e => [e.component, e.stage, e.operation, e.diagnosis.operation, e.diagnosis.phase, e.reason, e.diagnosis.reason, e.count]),
        cases.map(([part, stage, op, phase, reason]) => [part, stage, op, op, phase, reason, reason, 1]));
    assert.doesNotMatch(JSON.stringify(primary), /PRIVATE|context|message|headers|accountId|apiKey|https:/);
    await client.flush();
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1].events.map(row => row.id), primary.events.map(row => row.id));
    assert.deepEqual(batches[1].events.map(row => row.operation), [undefined, undefined, undefined, undefined, undefined, 'update-feed']);
    assert.ok(batches[1].events.every(row => !('diagnosis' in row)));
});
