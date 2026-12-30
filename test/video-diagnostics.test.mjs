import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { videoRequestDiagnostic, safeVideoDiagnostics, videoDiagnosticReport } from '../desktop/video-diagnostics.mjs';
import { videoErrorMessages } from '../desktop/video-errors.mjs';
const { createVideoTasks } = createRequire(import.meta.url)('../desktop/video-tasks.cjs');
const base = 'https://oneyes.ai', task = 'bv_fixture_video';
const br = digit => 'br_' + digit.repeat(32);
const gateway = '12345678-1234-1234-1234-123456789abc';
const secret = 'sk-private https://private.invalid/ref.png C:\\private\\image.png prompt-secret';

test('dedicated extension source is separate from indexed references, normalized only once', () => {
    const field = param => videoRequestDiagnostic(base + '/v1/videos', {
        error: { code: 'invalid_reference_format', param, message: secret },
    }, {}, 400, { extensionSource: true });
    assert.equal(field('extend_video_url').referenceIssues[0].index, 0);
    assert.equal(field('extend_video').referenceIssues[0].kind, 'video');
    const submit = field('reference_videos[0]');
    assert.equal(submit.referenceIssues[0].index, 1);
    assert.equal(field('reference_images[0]').referenceIssues[0].index, 0);
    assert.equal(safeVideoDiagnostics({ submit }).submit.referenceIssues[0].index, 1);
    assert.doesNotMatch(JSON.stringify(submit), /private|https:/);
    const typed = videoRequestDiagnostic(base + '/v1/videos', {
        error: { code: 'invalid_reference', reference_errors: [{ kind: 'video', index: 0, code: 'invalid_reference' }] },
    }, {}, 400, { extensionSource: true });
    assert.equal(typed.referenceIssues[0].index, 0);
});

test('bridge IDs are exact, separate from task IDs and accepted only from the account response', () => {
    assert.equal(videoRequestDiagnostic(base, { bridge_request_id: br('a'), request_id: task }, {}, 200).bridgeRequestId, br('a'));
    assert.equal(videoRequestDiagnostic(base, {}, new Headers({ 'X-Request-ID': br('b') }), 200).bridgeRequestId, br('b'));
    assert.equal(videoRequestDiagnostic(base, { bridge_request_id: br('a').toUpperCase() }, {}, 200).bridgeRequestId, undefined);
    assert.equal(videoRequestDiagnostic('https://external.invalid', { bridge_request_id: br('a') }, { 'x-request-id': gateway }, 400).bridgeRequestId, undefined);
    assert.equal(videoRequestDiagnostic(base, { request_id: br('a') }, {}, 200).bridgeRequestId, undefined);
    const diagnostic = videoRequestDiagnostic(base, { error: { code: 'invalid_reference_format', message: secret } }, { 'x-request-id': gateway }, 400);
    assert.equal(diagnostic.gatewayRequestId, gateway); assert.equal(diagnostic.errorCode, 'invalid_reference_format');
    assert.doesNotMatch(diagnostic.message, /private|prompt-secret/);
    assert.deepEqual(safeVideoDiagnostics({ arbitrary: diagnostic, poll: { ...diagnostic, bridgeRequestId: secret, apiKey: secret } }).poll.bridgeRequestId, undefined);
    for (const model of ['video sk-private', 'video [api key sk-private]', 'C:\\private\\image.png', 'https://private.invalid']) {
        const report = JSON.parse(videoDiagnosticReport({ model, taskId: 'sk-private' }));
        assert.equal(report.modelId, undefined); assert.equal(report.taskId, undefined);
    }
});

async function fixture(t, fetcher, retryLargeMaterial = false, references = []) {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-diagnostics-'));
    let stored; const vault = { read: async () => stored, write: async value => { stored = value; } };
    const done = Promise.withResolvers();
    const manager = () => createVideoTasks({ directory, vault, credentials: async () => [], fetcher,
        probe: async () => ({ width: 4, height: 3, durationMs: 1000, mimeType: 'video/mp4' }),
        changed: jobs => { if (jobs[0]?.state === 'saved') done.resolve(jobs[0]); } });
    const instance = manager(); t.after(async () => { await instance.close(); await rm(directory, { recursive: true, force: true }); });
    const key = await instance.prepare({ site: base, apiKey: secret, channelId: 'fixture', model: 'fixture::seedance-2.0-fast-discount [720p 4-15s ¥1.078/条]', provider: 'openai', retryLargeMaterial, references, parameters: { prompt: secret } });
    const headers = { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', 'Idempotency-Key': key };
    await instance.beforeSubmit(key, base + '/v1/videos', headers, JSON.stringify({ model: 'fixture', prompt: secret }));
    return { instance, key, manager, done: done.promise, journal: () => JSON.parse(stored) };
}

test('creation, latest query and binary download diagnostics survive restart without changing the receipt or issuing POST', async t => {
    const paths = [];
    const f = await fixture(t, async (url, options) => {
        assert.equal(options.method, 'GET'); paths.push(url);
        return url.endsWith('/content') ? new Response('video', { headers: { 'Content-Type': 'video/mp4', 'X-Request-ID': br('c') } })
            : Response.json({ status: 'completed', bridge_request_id: br('b') }, { headers: { 'X-Request-ID': br('b') } });
    });
    await f.instance.receipt(f.key, Response.json({ request_id: task, bridge_request_id: br('a') }));
    const job = await f.done; await f.instance.close();
    assert.equal(job.taskId, task); assert.equal(job.diagnostics.submit.bridgeRequestId, br('a')); assert.equal(job.diagnostics.poll.bridgeRequestId, br('b')); assert.equal(job.diagnostics.download.bridgeRequestId, br('c'));
    assert.equal(paths.length, 2); assert.ok(paths.every(url => url.includes('/' + task)));
    const report = videoDiagnosticReport(job), copy = JSON.parse(report);
    assert.equal(copy.taskId, task); assert.equal(copy.jobId, job.diagnosticId); assert.notEqual(copy.jobId, f.key);
    assert.equal(copy.modelId, 'seedance-2.0-fast-discount [720p 4-15s ¥1.078/条]');
    assert.equal(copy.requests.submit.stage, 'submit'); assert.ok(copy.requests.submit.localTime); assert.ok(copy.timeZone);
    assert.doesNotMatch(report, /sk-private|prompt-secret|private.invalid|private\\|idempotency|credential|parameters|reference|fixture::/);
    assert.ok(!report.includes(f.key));
    const restored = f.manager(); t.after(() => restored.close());
    assert.deepEqual((await restored.list())[0].diagnostics, job.diagnostics);
    assert.equal((await restored.list())[0].diagnosticId, job.diagnosticId); assert.equal(paths.length, 2);
});

test('gateway-replaced HTTP 409 keeps the original idempotency record and safe gateway ID without fabricating a task or replaying', async t => {
    let calls = 0;
    const f = await fixture(t, async () => { calls++; throw Error('must never query without a receipt'); });
    await f.instance.receipt(f.key, new Response('<html>' + secret + '</html>', { status: 409, headers: { 'X-Request-ID': gateway } }));
    const job = (await f.instance.list())[0]; assert.equal(job.state, 'unknown'); assert.equal(job.taskId, undefined);
    assert.equal(job.idempotencyKey, f.key); assert.equal(job.diagnostics.submit.gatewayRequestId, gateway); assert.equal(job.diagnostics.submit.bridgeRequestId, undefined);
    assert.equal(f.journal().jobs[0].idempotencyKey, f.key); assert.equal(calls, 0);
    assert.doesNotMatch(videoDiagnosticReport(job), /prompt-secret|sk-private|private.invalid|idempotency/);
    assert.ok(!videoDiagnosticReport(job).includes(f.key));
});

test('an explicitly unsent busy response retains the first valid bridge submit ID when the original key receives its receipt', async t => {
    const f = await fixture(t, async () => Response.json({ status: 'processing', bridge_request_id: br('c') }), true);
    await f.instance.receipt(f.key, Response.json({ error: { code: 'large_material_busy' }, bridge_request_id: br('a') }, { status: 429 }));
    await f.instance.receipt(f.key, Response.json({ request_id: task, bridge_request_id: br('b') }));
    const job = (await f.instance.list())[0];
    assert.equal(job.taskId, task); assert.equal(job.diagnostics.submit.bridgeRequestId, br('a')); assert.equal(job.idempotencyKey, f.key);
});

test('a material rejection after an explicitly unsent busy response persists the actual phase, without inventing a receipt', async t => {
    const f = await fixture(t, async () => { assert.fail('rejected submission has no task to query'); }, true);
    await f.instance.receipt(f.key, Response.json({ error: { code: 'large_material_busy' }, bridge_request_id: br('a') }, { status: 429 }));
    await f.instance.receipt(f.key, Response.json({ error: { code: 'invalid_reference_format', stage: 'submit', upload_completed: true }, bridge_request_id: br('b') },
        { status: 400, headers: { 'x-request-id': gateway } }));
    const original = (await f.instance.list())[0];
    assert.equal(original.state, 'failed');
    assert.equal(original.taskId, undefined);
    assert.equal(original.idempotencyKey, f.key);
    assert.equal(original.diagnostics.submit.bridgeRequestId, br('a'));
    assert.equal(original.diagnostics.submit.gatewayRequestId, gateway);
    assert.equal(original.diagnostics.submit.errorCode, 'invalid_reference_format');
    assert.equal(original.diagnostics.submit.uploadCompleted, true);
    assert.equal(original.diagnostics.submit.referenceIssues, undefined);
});

test('the native journal retains a fixed material error without claiming a location from the site address alone', async t => {
    // This real build timestamp contains the digits of the old canary amount.
    // Keep it in the regression and check a distinct decimal across the whole record.
    t.mock.method(Date, 'now', () => 1797308711075);
    const f = await fixture(t, async () => { assert.fail('failed submission has no receipt to query'); });
    await f.instance.receipt(f.key, Response.json({ error: { code: 'reference_upload_failed', type: 'video_error',
        message: '参考音频 3，OpaqueVendor https://opaque.invalid 余额 7308.459167' } }, { status: 424 }));
    const saved = f.journal().jobs[0];
    assert.equal(saved.createdAt, Date.now());
    assert.equal(saved.taskId, undefined);
    assert.equal(saved.diagnostics.submit.referenceIssues, undefined);
    assert.equal(saved.diagnostics.submit.message, videoErrorMessages.reference_upload_failed);
    assert.equal(saved.reason, videoErrorMessages.reference_upload_failed);
    assert.doesNotMatch(JSON.stringify(saved), /OpaqueVendor|opaque\.invalid|余额|7308\.459167|\b7308\b/);
});

test('unknown rejection survives a renderer crash with typed candidates, no guessed blame or file details', async t => {
    const refs = ['image', 'image', 'video', 'audio'].map((kind, i) => ({ kind, id: 'node-' + i, storageKey: secret }));
    const f = await fixture(t, async () => { assert.fail('must not query a rejected submission'); }, false, refs);
    await f.instance.receipt(f.key, Response.json({ error: { code: 'invalid_reference_format', message: secret,
        stage: 'submit', upload_completed: true, reference_errors: [{ kind: 'video', index: 7 }] } },
        { status: 400, headers: { 'X-Request-ID': gateway } }));
    await f.instance.close();
    const reopened = f.manager();
    try {
        const [job] = await reopened.list();
        assert.equal(job.taskId, undefined);
        const { submit } = safeVideoDiagnostics(JSON.parse(JSON.stringify(job.diagnostics)));
        assert.equal(submit.referenceIssues, undefined);
        assert.equal(submit.gatewayRequestId, gateway);
        assert.deepEqual(submit.referenceCandidates, [{ kind: 'image', index: 0 }, { kind: 'image', index: 1 },
            { kind: 'video', index: 0 }, { kind: 'audio', index: 0 }]);
        assert.doesNotMatch(JSON.stringify(submit), /private|node-|url|storageKey|prompt-secret/);
        assert.equal(safeVideoDiagnostics({ submit }, [{}, ...refs]).submit.referenceCandidates, undefined);
    } finally { await reopened.close(); }
});

test('generic submission rejection retains only valid type-local positions after a cold start', async t => {
    const f = await fixture(t, async () => { assert.fail('no task lookup for a rejected request'); }, false,
        [{ id: 'img', kind: 'image' }, { id: 'v0', kind: 'video' }, { id: 'v1', kind: 'video' }, { id: 'sound', kind: 'audio' }]);
    await f.instance.receipt(f.key, Response.json({ error: { code: 'invalid_request_error', message: secret,
        reference_errors: [{ kind: 'image', index: 1, code: 'media_too_large' },
            { kind: 'video', index: 1, code: 'invalid_reference_format' }, { kind: 'audio', index: 0, code: 'invalid_reference' }] } },
        { status: 400, headers: { 'X-Request-ID': gateway } }));
    await f.instance.close();
    const reopened = f.manager();
    try {
        const [job] = await reopened.list();
        assert.equal(job.taskId, undefined);
        assert.equal(job.state, 'failed');
        assert.equal(job.errorCode, 'invalid_reference');
        assert.equal(job.diagnostics.submit.referenceCandidates, undefined);
        assert.equal(job.diagnostics.submit.gatewayRequestId, gateway);
        assert.deepEqual(job.diagnostics.submit.referenceIssues, [
            { kind: 'video', index: 1, code: 'invalid_reference_format' }, { kind: 'audio', index: 0, code: 'invalid_reference' }]);
        assert.ok(!JSON.stringify(job.diagnostics).includes(secret));
    } finally { await reopened.close(); }
});
