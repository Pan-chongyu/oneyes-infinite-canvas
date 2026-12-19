import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createImageTasks } from '../desktop/image-tasks.cjs';
import { digest } from '../desktop/image-files.cjs';
import { createVault } from '../desktop/vault.cjs';

const key = 'fixture-secret', job = { id: 'local', credential: digest(key) };
const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
const endpoint = 'https://oneyes.ai/v1/images/generations/async';
const bytes = Buffer.from('fixture');
const remote = 'https://files.example.test/result?signature=private';
const ready = { id: 'abc_1', status: 'completed', result: { data: [{ url: remote }] } };
const processing = { id: 'abc_1', status: 'processing' };
async function setup(t, handler) {
    const root = await mkdtemp(join(tmpdir(), 'canvas-inbox-'));
    const vault = createVault(root, 'image-tasks');
    const events = new EventEmitter();
    const requests = [], errors = [];
    let account = 1;
    const start = () => createImageTasks({
        directory: root, vault, verify: async path => assert.deepEqual(await readFile(path), bytes),
        fetcher: async (url, options) => {
            requests.push([url, options.method]);
            if (url === remote) {
                assert.equal(options.credentials, 'omit');
                assert.equal(options.redirect, 'error');
                assert.equal(new Headers(options.headers).has('authorization'), false);
                return new Response(bytes, { headers: { 'Content-Type': 'image/png' } });
            }
            assert.equal(options.headers.Authorization, headers.authorization);
            return handler(url, options);
        },
        credentials: async () => [{ apiKey: key, oneYes: { accountId: account } }],
        changed: id => events.emit('change', id), report: event => errors.push(event),
    });
    let inbox = start();
    t.after(async () => { await inbox.close(); await rm(root, { recursive: true, force: true }); });
    return { root, vault, requests, errors, account(id) { account = id; },
        restart: async () => { await inbox.close(); inbox = start(); await inbox.restored; },
        get inbox() { return inbox; },
        submit: () => inbox.submit(job.id, endpoint, headers, '{"prompt":"fixture-only"}'),
        async state(status) {
            for (;;) {
                const { promise, resolve } = Promise.withResolvers();
                events.once('change', resolve);
                try {
                    const view = await inbox.call('state', job);
                    if (view?.status === status) return view;
                    await promise;
                } finally { events.off('change', resolve); }
            }
        },
    };
}

test('native inbox durably saves a completed POST without a poll or renderer and recovers a corrupt copy using only GET', async t => {
    const f = await setup(t, () => Response.json(ready));
    assert.equal((await (await f.submit()).json()).task_id, 'abc_1');
    const saved = await f.state('ready');
    assert.deepEqual(f.requests, [[endpoint, 'POST'], [remote, 'GET']]);
    const journal = await f.vault.read();
    for (const privateData of [key, 'signature=', 'fixture-only', 'Bearer ']) assert.equal(journal.includes(privateData), false);
    assert.equal(saved.files[0].sha256, digest(bytes));
    const folder = join(f.root, 'image-inbox');
    const names = await readdir(folder);
    assert.equal(names.length, 1);
    await writeFile(join(folder, names[0]), Buffer.alloc(bytes.length));
    await f.restart();
    await f.state('ready');
    assert.deepEqual(f.requests.slice(2), [['https://oneyes.ai/v1/images/tasks/abc_1', 'GET'], [remote, 'GET']]);
    const url = 'oneyes-canvas://app/image-inbox/local/0/' + saved.files[0].sha256;
    f.account(2);
    assert.equal((await f.inbox.request(new Request(url))).status, 403);
    f.account(1);
    assert.deepEqual(Buffer.from(await (await f.inbox.request(new Request(url))).arrayBuffer()), bytes);
    await f.inbox.call('imported', { ...job, remoteId: ready.id, imported: [] });
    assert.equal((await readdir(folder)).length, 1);
    await f.inbox.call('imported', { ...job, remoteId: ready.id, imported: [0] });
    assert.deepEqual(await readdir(folder), []);
    assert.equal(await f.inbox.call('state', job), undefined);
});

test('lost response retains unknown state and never resubmits on restart or wake', async t => {
    const f = await setup(t, () => { throw Error('connection lost'); });
    assert.equal((await f.submit()).status, 502);
    await f.restart();
    await f.inbox.wake();
    assert.equal((await f.inbox.call('resume', job)).status, 'uncertain');
    assert.equal(f.requests.length, 1);
    await assert.rejects(f.submit());
    assert.equal(f.requests.length, 1);
});

test('pause, restart and account change never poll under another account even with the same key', async t => {
    const f = await setup(t, (_, opts) => Response.json(opts.method === 'POST' ? processing : ready));
    await f.submit();
    await f.inbox.call('pause', job);
    await f.restart();
    await f.inbox.wake();
    assert.equal((await f.inbox.call('state', job)).status, 'paused');
    f.account(2);
    await f.inbox.call('resume', job);
    await f.state('credentials');
    assert.equal(f.requests.length, 1);
    f.account(1);
    await f.inbox.wake();
    await f.state('ready');
    assert.equal(f.requests.filter(x => x[1] === 'POST').length, 1);
});

test('adopted receipts keep original ID, ignore untrusted poll URLs and retry only missing indices', async t => {
    const f = await setup(t, () => Response.json({ ...ready, result: { data: [{ url: remote }, { url: remote }] } }));
    await f.inbox.call('track', { ...job, remoteId: ready.id, imported: [0], pollUrl: 'https://unused.invalid' });
    const state = await f.state('ready');
    assert.deepEqual(state.files.map(x => x.index), [1]);
    assert.deepEqual(f.requests, [['https://oneyes.ai/v1/images/tasks/abc_1', 'GET'], [remote, 'GET']]);
    assert.equal(await f.inbox.call('state', { ...job, credential: digest('other') }), undefined);
    await assert.rejects(f.inbox.submit('other', 'https://other.invalid/v1/images/generations/async', headers, '{}'));
});

test('terminal and cancelled results survive restart and never reach the transfer stage', async t => {
    for (const status of ['failed', 'cancelled', 'expired']) {
        const f = await setup(t, () => Response.json({ ...ready, status, error: 'PRIVATE' }));
        await f.submit();
        const view = await f.state('failed');
        assert.ok(!view.error.includes('PRIVATE'));
        assert.equal(f.errors.length, status === 'cancelled' ? 0 : 1);
        await f.restart();
        await f.inbox.call('resume', job);
        assert.equal(f.requests.length, 1);
    }
});

test('concurrent identical submissions reserve the local job before making any paid request', async t => {
    const f = await setup(t, () => Response.json(processing));
    const results = await Promise.allSettled([f.submit(), f.submit()]);
    assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal(results.filter(x => x.status === 'rejected').length, 1);
    assert.equal(f.requests.length, 1);
    const mismatch = await f.inbox.call('track', { ...job, remoteId: 'other' });
    assert.equal(mismatch, undefined);
    await f.inbox.call('pause', job);
});

test('a secondary durable receipt repairs the pre-submit journal after a write interruption', async t => {
    const f = await setup(t, () => Response.json(ready));
    await f.inbox.restored;
    await f.vault.write(JSON.stringify({ version: 1, jobs: [{ ...job, status: 'submitting', pollMs: 2500, files: [] }] }));
    await f.restart();
    assert.equal((await f.inbox.call('state', job)).status, 'uncertain');
    await f.inbox.call('track', { ...job, remoteId: ready.id });
    await f.state('ready');
    assert.deepEqual(f.requests, [['https://oneyes.ai/v1/images/tasks/abc_1', 'GET'], [remote, 'GET']]);
});

test('concurrent adoption and a paused in-flight GET cannot overwrite a user decision', async t => {
    const began = Promise.withResolvers(), response = Promise.withResolvers();
    const f = await setup(t, () => { began.resolve(); return response.promise; });
    await Promise.all([1, 2].map(() => f.inbox.call('track', { ...job, remoteId: ready.id })));
    await began.promise;
    await f.inbox.call('pause', job);
    response.resolve(Response.json(ready));
    await f.inbox.call('remove', job);
    await f.restart();
    assert.equal(await f.inbox.call('state', job), undefined);
    assert.equal(f.requests.length, 1);
    assert.equal(f.requests[0][1], 'GET');
});

test('an original persisted inline with a real receipt is validated without any network download', async t => {
    const f = await setup(t, () => Response.json({ ...ready, result: { data: [{ b64_json: bytes.toString('base64') }] } }));
    await f.submit();
    const view = await f.state('ready');
    assert.equal(view.files[0].sha256, digest(bytes));
    assert.equal(f.requests.length, 1);
    const disk = await f.vault.read();
    assert.equal(disk.includes(bytes.toString('base64')), false);
    assert.equal(disk.includes('data:image/'), false);
});

test('invalid inline data and incomplete originals remain recoverable and cannot be acknowledged', async t => {
    for (const b64_json of ['not valid!', Buffer.from('invalid pixels').toString('base64')]) {
        const f = await setup(t, () => Response.json({ ...ready, result: { data: [{ b64_json }] } }));
        await f.submit();
        const state = await f.state('waiting');
        assert.equal(state.files.length, 0);
        await f.inbox.call('imported', { ...job, remoteId: ready.id, imported: [0] });
        assert.equal((await f.inbox.call('state', job)).remoteId, ready.id);
        assert.equal(f.errors.length, 1);
        assert.equal(f.errors[0].operation, 'image-save');
        await f.inbox.call('pause', job);
    }
});
