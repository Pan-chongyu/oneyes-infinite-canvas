// Offline contract fixture. Capture only the real serialized JSON body, never headers.
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const { createDiagnostics } = require('../desktop/diagnostics.cjs');
const metadata = { version: require('../package.json').version, platform: 'windows', arch: 'x64', os_release: '10.0.26100', electron: '44.9.1' };
let request;
const client = await createDiagnostics({
    metadata, clock: () => Date.UTC(2026, 11, 18, 0, 0, 0),
    vault: { read: async () => null, write: async () => {} },
    fetcher: async (url, init) => {
        assert.equal(new URL(url).pathname, '/api/canvas/errors');
        assert.equal(request, undefined);
        request = init.body;
        return new Response('{}');
    },
});
try {
    await client.flush();
    const examples = [
        ['account', 'request', 'account-connect', 'connect', 'ipc', { code: 'ECONNREFUSED' }, { duration_ms: 18 }],
        ['account', 'request', 'account-connect', 'connect', 'http', { status: 401 }, { attempt: 1, duration_ms: 127 }],
        ['image', 'submit', 'image-submit', 'submit', 'http', { status: 422 }, { duration_ms: 54 }],
        ['image', 'poll', 'image-poll', 'poll', 'http', { status: 429 }, { retryable: true }],
        ['image', 'download', 'image-download', 'download', 'http', { status: 503 }, {}],
        ['image', 'save', 'image-save', 'save', 'local', { code: 'ENOSPC' }, {}],
        ['models', 'request', 'models-fetch', 'request', 'http', { status: 401 }, { duration_ms: 203 }],
        ['models', 'sync', 'models-sync', 'sync', 'local', { name: 'SyntaxError' }, { reason: 'invalid-data' }],
        ['agent', 'request', 'agent-thread', 'rpc', 'stdio', { code: 'ERR_AGENT_RPC_PARAMS', status: 400 }, {}],
        ['agent', 'crash', 'agent-request', 'exit', undefined, { code: 'ERR_AGENT_EXIT' }, { exit_code: 1 }],
        ['agent', 'request', 'agent-request', 'request', 'http', { status: 413 }, { retryable: false, duration_ms: 0 }],
    ];
    for (const [component, stage, operation, phase, transport, error, fields] of examples) {
        await client.report({ component, stage, operation, error: { message: 'PRIVATE', ...error },
            diagnosis: { phase, transport, ...fields, context: 'PRIVATE' }, stack: ['main.cjs:100:21'] });
    }
    await client.flush();
    assert.equal(JSON.parse(request).events.length, examples.length);
    assert.doesNotMatch(request, /PRIVATE|Authorization|Bearer|https?:|context|secret|password/i);
    assert.ok(Buffer.byteLength(request) <= 8192);
    if (process.argv[2]) await writeFile(process.argv[2], request, 'utf8');
    else process.stdout.write(request);
} finally { await client.close(); }
