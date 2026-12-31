import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { imageFiles, digest } from '../desktop/image-files.cjs';
import { createImageTasks } from '../desktop/image-tasks.cjs';
import { imageRetryDelay, imageTransfer } from '../desktop/image-transfer.cjs';

const remote = 'https://files.example.test/original?signature=fixture';
const job = { id: 'local', remoteId: 'receipt', credential: digest('mock'), account: digest('123') };
const input = Buffer.from('ABCDEFGHIJ');
const etag = '"original"';
async function root(t) {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-resume-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

test('restart after 4,849,664 bytes downloads only 4,591,989 more, serves exact PNG, then cleans the imported inbox', async t => {
    const dir = await root(t);
    const run = async mode => JSON.parse((await promisify(execFile)(process.execPath,
        ['test/fixtures/image-range.cjs', dir, mode])).stdout);
    assert.deepEqual(await run('start'), { transferred: 4849664, queries: 1, downloads: 1 });
    assert.deepEqual(await run('restore'), { transferred: 4591989, queries: 1, downloads: 1 });
});

function stream(headers = {}, start = input.subarray(0, 4)) {
    let controller;
    const response = new Response(new ReadableStream({ start(c) { controller = c; c.enqueue(start); } }), { headers: {
        'content-type': 'image/png', 'content-length': input.length, etag, ...headers,
    } });
    if (headers['content-length'] === '') response.headers.delete('content-length');
    return { response, controller };
}
function ranged(extra = {}, bytes = input.subarray(4)) {
    return new Response(bytes, { status: 206, headers: {
        'content-type': 'image/png', etag, 'content-range': 'bytes 4-9/10', 'content-length': '6', ...extra,
    } });
}
async function staged(t, headers) {
    const dir = await root(t);
    const signal = new AbortController().signal;
    const logs = [], requests = [], first = stream(headers);
    let next = first.response;
    const files = imageFiles(dir, async (_url, options) => {
        requests.push(options.headers);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.method, 'GET');
        return next;
    }, async path => assert.deepEqual(await readFile(path), input));
    const save = (record = job, index = 0, url = remote) => files.save(record, index, url, signal, value => {
        logs.push(value);
        if (next === first.response && value.receivedBytes === 4) first.controller.error(Error('interrupted'));
    });
    await assert.rejects(save(), /interrupted/);
    return { files, dir: join(dir, 'image-inbox'), save, requests, logs, send(response) { next = response; } };
}
const full = { Accept: 'image/*' };
const resume = { ...full, Range: 'bytes=4-', 'If-Range': etag };

test('only a strong validator, matched task and intact on-disk prefix permit appending', async t => {
    for (const kind of ['weak', 'no-length', 'damaged', 'sidecar', 'account', 'key', 'task', 'index', 'url', 'encoded']) {
        const f = await staged(t, kind === 'weak' ? { etag: 'W/' + etag } : kind === 'no-length' ? { 'content-length': '' } :
            kind === 'encoded' ? { 'content-encoding': 'br' } : {});
        const file = (await readdir(f.dir)).find(x => x.endsWith('.part'));
        if (kind === 'damaged') await writeFile(join(f.dir, file), Buffer.from('WXYZ'));
        if (kind === 'sidecar') await writeFile(join(f.dir, file + '.json'), '{invalid');
        const record = { ...job };
        if (kind === 'account') record.account = digest('other');
        if (kind === 'key') record.credential = digest('other');
        if (kind === 'task') record.remoteId = 'other';
        f.send(new Response(input));
        const item = await f.save(record, Number(kind === 'index'), kind === 'url' ? remote.replace('/original', '/changed') : remote);
        assert.deepEqual(f.requests[1], full, kind);
        assert.equal(item.sha256, digest(input));
    }
});

test('inconsistent 206, changed validator, truncated range and 416 never publish a corrupt image', async t => {
    for (const reply of [ranged({ 'content-range': 'bytes 3-9/10' }), ranged({ 'content-range': 'bytes 4-9/11' }),
        ranged({ 'content-range': 'bytes 4-8/10' }), ranged({ 'content-length': '7' }), ranged({ etag: '"changed"' }),
        ranged({ 'content-encoding': 'gzip' }), ranged({ etag: 'W/' + etag }), new Response(null, { status: 416 }),
        new Response(null, { status: 412 })]) {
        const f = await staged(t);
        f.send(reply);
        await assert.rejects(f.save());
        assert.deepEqual(f.requests[1], resume);
        assert.deepEqual(await readdir(f.dir), []);
        f.send(new Response(input));
        assert.equal((await f.save()).sha256, digest(input));
        assert.deepEqual(f.requests[2], full);
    }
    const f = await staged(t);
    f.send(ranged({}, Buffer.from('EF')));
    await assert.rejects(f.save(), /未完整/);
    assert.ok(!(await readdir(f.dir)).some(x => x.endsWith('.image')));
    f.send(ranged({ 'content-range': 'bytes 6-9/10', 'content-length': '4' }, Buffer.from('GHIJ')));
    assert.equal((await f.save()).sha256, digest(input));
    assert.equal(f.requests[2].Range, 'bytes=6-');
});

test('200 replaces instead of appending, expired link preserves the prefix, tail beyond checkpoint is excluded', async t => {
    const a = await staged(t);
    a.send(new Response(input, { headers: { etag: '"new"', 'Content-Type': 'image/png' } }));
    assert.equal((await a.save()).sha256, digest(input));
    assert.deepEqual(a.requests[1], resume);
    const b = await staged(t);
    b.send(new Response(null, { status: 403 }));
    await assert.rejects(b.save(), { status: 403 });
    await appendFile(join(b.dir, (await readdir(b.dir)).find(x => x.endsWith('.part'))), 'unverified');
    b.send(ranged());
    assert.equal((await b.save(job, 0, remote.replace('fixture', 'renewed'))).sha256, digest(input));
    assert.deepEqual(b.requests[2], resume);
    assert.deepEqual(b.logs.slice(-2).map(x => x.phase), ['verifying', 'saving']);
    const sample = b.logs.find(x => x.phase === 'download' && x.receivedBytes === input.length);
    assert.equal(sample.totalBytes, input.length);
    assert.ok(sample.bytesPerSecond > 0);
});

function clock(t) {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100000 });
    return ms => t.mock.timers.tick(ms);
}
async function until(condition) {
    const deadline = performance.now() + 20000;
    while (!await condition()) {
        if (performance.now() >= deadline) assert.fail("synthetic transfer did not reach the expected stage");
        await setImmediate();
    }
}
const receipt = (...urls) => Response.json({ task_id: job.remoteId, status: 'completed', result: { data: urls.map(url => ({ url })) } });
async function queueTest(t, fetcher) {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-queue-'));
    const progress = [], requests = [], reports = [];
    const create = () => createImageTasks({
        directory, credentials: async () => [{ apiKey: 'mock', oneYes: { accountId: 123 } }],
        fetcher: (url, init) => {
            requests.push({ url, ...init });
            assert.equal(init.method, 'GET');
            return fetcher(url, init);
        },
        progress: (_, index, value) => progress.push({ index, ...value }),
        report: entry => reports.push(entry),
        verify: async path => assert.deepEqual(await readFile(path), input),
    });
    let queue = create();
    const call = op => queue.call(op, job);
    const state = () => call('state');
    const is = status => until(async () => (await state()).status === status);
    t.after(async () => {
        await queue.close();
        await rm(directory, { recursive: true, force: true });
        assert.ok(requests.every(entry => entry.method === 'GET'));
    });
    await call('track');
    return { requests, reports, progress, call, state, is, directory, wake: () => queue.wake(),
        restart: async () => { await queue.close(); queue = create(); await queue.restored; } };
}

test('query and connection idle at 15 seconds, a body at 20 seconds; a stale manual callback cannot abort a progressing leg', async t => {
    const tick = clock(t);
    for (const phase of ['query', 'connecting', 'download']) {
        const mark = [], transfer = imageTransfer(new AbortController().signal, (value, retry) => mark.push({ value, retry }));
        const stop = phase === 'download' ? 20000 : 15000;
        const wait = transfer.wait(() => new Promise(() => {}), { phase, receivedBytes: 0 });
        tick(4999);
        assert.equal(mark.length, 0);
        tick(1);
        assert.equal(mark[0].value.stalled, true);
        tick(stop - 5001);
        assert.equal(transfer.signal.aborted, false);
        tick(1);
        await assert.rejects(wait, { code: 'ETIMEDOUT' });
    }
    const info = [];
    const transfer = imageTransfer(new AbortController().signal, (_, retry) => info.push(retry));
    const { response, controller } = stream({}, new Uint8Array());
    const chunks = transfer.chunks(response.body, () => ({ phase: 'download' }));
    for (const byte of input) {
        const next = chunks.next();
        tick(15000);
        controller.enqueue(Buffer.of(byte));
        assert.equal((await next).value[0], byte);
        info.at(-1)();
        assert.equal(transfer.signal.aborted, false);
    }
    controller.close();
    assert.equal((await chunks.next()).done, true);
    assert.equal(Date.now(), 300000, 'slow progress must not trigger a lifetime deadline');
    const noProgress = imageTransfer(new AbortController().signal, () => {});
    const empty = stream({}, new Uint8Array());
    const reading = noProgress.chunks(empty.response.body, () => ({ phase: 'download' })).next();
    await setImmediate(); tick(19000);
    empty.controller.enqueue(new Uint8Array());
    await setImmediate(); tick(1000);
    await assert.rejects(reading, { code: 'ETIMEDOUT' });
});

test('a hung original query reconnects once after a manual request, coalesces repeat clicks and ignores late results', async t => {
    const tick = clock(t), old = Promise.withResolvers();
    let queries = 0;
    const f = await queueTest(t, url => url === remote ? new Response(input) : ++queries === 1 ? old.promise : receipt(remote));
    await until(() => queries === 1);
    const repeated = () => Promise.all(Array.from({ length: 6 }, () => f.call('resume')));
    tick(4999); await repeated();
    assert.equal(f.requests.length, 1);
    tick(1);
    assert.equal((await f.state()).transfers[-1].stalled, true);
    await repeated();
    assert.equal(f.requests[0].signal.aborted, true);
    await until(() => f.progress.some(value => value.retryAt));
    tick(0);
    await f.is('ready');
    old.resolve(receipt(remote + '-stale'));
    await setImmediate();
    assert.equal(queries, 2);
    assert.equal(f.requests.length, 3);
    assert.equal(f.reports.length, 0);
    assert.deepEqual((await f.state()).transfers, {});
});

test('Retry-After survives restart, focus and repeated clicks, backoff is capped and pausing cancels a stalled GET', async t => {
    const tick = clock(t);
    assert.deepEqual([0,1,2,3,4,5,100].map(i => imageRetryDelay(i)), [2500,5000,10000,20000,30000,30000,30000]);
    assert.equal(imageRetryDelay(99, 90000), 90000);
    let queries = 0;
    const f = await queueTest(t, () => ++queries === 1 ? new Response(null, { status: 503, headers: { 'Retry-After': '60' } }) : new Promise(() => {}));
    await f.is('waiting');
    tick(10000);
    await f.call('resume');
    await f.wake();
    await f.restart();
    tick(49999);
    await f.call('resume');
    assert.equal(queries, 1);
    tick(1);
    await until(() => queries === 2);
    tick(15000);
    await until(() => f.progress.at(-1)?.retryAt === Date.now() + 2500);
    tick(2499); await f.wake(); await f.call('resume');
    assert.equal(queries, 2);
    tick(1);
    await until(() => queries === 3);
    tick(15000);
    await until(() => f.progress.at(-1)?.retryAt === Date.now() + 5000);
    tick(5000);
    await until(() => queries === 4);
    await f.call('pause');
    tick(60000); await f.wake();
    assert.equal(queries, 4);
    assert.equal((await f.state()).status, 'paused');
    assert.equal(f.requests.at(-1).signal.aborted, true);
    assert.equal(f.reports.length, 3);
});

test('one stalled image resumes while a sibling is still receiving and a completed index is never refetched', async t => {
    const tick = clock(t), a = stream(), b = stream();
    let attempts = 0, queries = 0;
    const sibling = remote + '-b', saved = remote + '-c';
    const f = await queueTest(t, (url, { headers }) => {
        if (url === remote) {
            if (!attempts++) return a.response;
            assert.deepEqual(headers, resume);
            return ranged();
        }
        if (url === sibling) return b.response;
        if (url === saved) return new Response(input);
        queries++;
        return receipt(remote, sibling, saved);
    });
    await until(async () => (await f.state()).files.length === 1 && [0,1].every(i => f.progress.some(p => p.index === i && p.receivedBytes === 4)));
    tick(10000);
    b.controller.enqueue(input.subarray(4, 6));
    await until(() => f.progress.some(p => p.index === 1 && p.receivedBytes === 6));
    await setImmediate();
    tick(10000);
    await until(() => f.progress.at(-1)?.retryAt === Date.now() + 2500);
    tick(2500);
    await until(async () => (await f.state()).files.length === 2);
    b.controller.enqueue(input.subarray(6));
    b.controller.close();
    await f.is('ready');
    assert.equal(queries, 2);
    assert.equal(attempts, 2);
    assert.equal(f.requests.filter(x => x.url === sibling).length, 1);
    assert.equal(f.requests.filter(x => x.url === saved).length, 1);
    assert.equal(f.reports.length, 1);
    assert.equal(f.reports[0].operation, 'image-download');
});

test('a complete file staged just before process loss is verified, journalled and imported without a query', async t => {
    const directory = await root(t);
    const verify = async path => {
        assert.deepEqual(await readFile(path), input);
        return { width: 3, height: 4 };
    };
    const files = imageFiles(directory, () => new Response(input), verify);
    const saved = await files.save(job, 0, remote, new AbortController().signal, () => {});
    let journal = JSON.stringify({ version: 1, jobs: [{ ...job, files: [], expectedImages: 1, status: 'saving' }] });
    let requests = 0;
    const queue = createImageTasks({
        directory, verify, credentials: async () => [{ apiKey: 'mock', oneYes: { accountId: 123 } }],
        vault: { read: async () => journal, write: async text => { journal = text; } },
        fetcher: async () => { requests++; throw Error('no network needed'); },
    });
    try {
        await queue.restored;
        await until(async () => (await queue.call('state', job)).status === 'ready');
        assert.deepEqual((await queue.call('state', job)).files, [saved]);
        await queue.call('imported', { ...job, imported: [0] });
        assert.deepEqual(await readdir(join(directory, 'image-inbox')), []);
        assert.equal(requests, 0);
    } finally { await queue.close(); }
});

test('manual continued download after an expired signed URL re-queries the same receipt, never forwards auth, and preserves the prefix', async t => {
    const tick = clock(t);
    const initial = stream();
    let queries = 0;
    const f = await queueTest(t, (url, options) => {
        if (!url.startsWith('https://files.example.test/')) {
            assert.equal(new URL(url).pathname, '/v1/images/tasks/receipt');
            return receipt(remote + ++queries);
        }
        if (url === remote + '1') return initial.response;
        assert.deepEqual(options.headers, resume);
        if (url === remote + '2') return new Response(null, { status: 403 });
        return ranged();
    });
    await until(() => f.progress.some(event => event.receivedBytes === 4));
    await setImmediate();
    tick(5000);
    await Promise.all([f.call('resume'), f.call('resume')]);
    await until(() => f.progress.at(-1)?.retryAt === Date.now());
    tick(0);
    await until(() => f.progress.at(-1)?.retryAt === Date.now() + 2500);
    tick(2500);
    await f.is('ready');
    assert.equal(queries, 3);
    assert.equal(f.reports.length, 1);
    assert.equal(f.reports[0].error.status, 403);
    assert.equal((await f.state()).files[0].sha256, digest(input));
    assert.ok(!JSON.stringify(f.progress).includes('signature='));
});

test('terminal or unauthorized original GET does not loop, trigger downloads or resubmit', async t => {
    const tick = clock(t);
    for (const code of [401, 403, 404, 410]) {
        const f = await queueTest(t, () => new Response(null, { status: code }));
        await f.is(code <= 403 ? 'credentials' : 'failed');
        tick(60000);
        await setImmediate();
        assert.equal(f.requests.length, 1);
        assert.equal(f.reports[0].diagnosis.retryable, false);
        if (code > 403) {
            await f.call('resume');
            await f.restart();
            assert.equal(f.requests.length, 1);
        }
        assert.equal((await f.state()).remoteId, job.remoteId);
    }
});

test('successful status responses also throttle rechecks across restarts without delaying the available original', async t => {
    const tick = clock(t);
    let polls = 0, downloads = 0;
    const f = await queueTest(t, url => {
        if (url === remote) return ++downloads === 1 ? new Response(null, { status: 403 }) : new Response(input);
        if (++polls === 1) return Response.json({ task_id: job.remoteId, status: 'processing' }, { headers: { 'Retry-After': '60' } });
        const response = receipt(remote);
        response.headers.set('Retry-After', '30');
        return response;
    });
    await until(async () => (await f.state()).pollMs === 60000);
    tick(10000);
    await f.restart();
    tick(49999);
    await f.call('resume');
    await setImmediate();
    assert.equal(polls, 1);
    tick(1);
    await f.is('waiting');
    assert.equal(polls, 2);
    assert.equal(downloads, 1);
    await f.restart();
    tick(29999);
    await f.call('resume');
    await setImmediate();
    assert.equal(polls, 2);
    tick(1);
    await f.is('ready');
    assert.equal(polls, 3);
    assert.equal(downloads, 2);
});
