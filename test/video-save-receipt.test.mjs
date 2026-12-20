import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createVideoTasks } from '../desktop/video-tasks.cjs';
import { createSaveReceipts } from '../desktop/video-save-receipt.cjs';
import { createNetwork } from '../desktop/network.cjs';

const minute = 60_000;
const taskId = 'bv_0123456789abcdef0123456789abcdef';
const site = 'https://oneyes.ai';
const channel = { id: 'oneyes-minimax', baseUrl: site, apiKey: 'fixture-video-key', oneYes: { accountId: 42 } };
const target = { projectId: 'project', nodeId: 'node' };
const bytes = Buffer.concat([Buffer.from([0, 0, 0, 20]), Buffer.from('ftypisom0000isom')]);
const hash = data => createHash('sha256').update(data).digest('hex');
const tag = '"oneyes-canvas-saved-v1-' + bytes.length + '-' + hash(bytes) + '"';
const reply = (status = 304, headers = { ETag: tag }) => new Response(null, { status, headers });
async function until(check) {
    for (let i = 0; i < 500; i++) {
        if (await check()) return;
        await delay(10);
    }
    assert.fail('receipt state did not settle');
}

async function fixture(t, options = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-save-ack-'));
    let journal;
    const f = { directory, gets: [], heads: [], channels: [channel], now: Date.now(), reply: () => reply(),
        stored: () => JSON.parse(journal).jobs[0], records: [], fail: () => false };
    f.setJobs = jobs => { journal = JSON.stringify({ version: 1, jobs }); };
    f.jobs = () => JSON.parse(journal).jobs;
    const start = () => createVideoTasks({
        directory, interval: 60_000, receiptNow: () => f.now,
        vault: {
            read: async () => journal,
            write: async value => {
                const entry = JSON.parse(value).jobs[0];
                if (f.fail(entry)) throw Error('unwritable');
                if (entry.saveReceipt) f.records.push(entry.saveReceipt);
                journal = value;
            },
        },
        probe: async () => ({ mimeType: 'video/mp4' }),
        credentials: async () => [channel],
        receiptCredentials: async () => f.channels,
        fetcher: async (url, init) => {
            f.gets.push([url, init.method]);
            if (f.intercept) return f.intercept(url, init);
            return url.endsWith('/content') ? new Response(options.bytes || bytes, { headers: { 'Content-Type': 'video/mp4' } })
                : Response.json({ status: 'completed' });
        },
        receiptFetcher: async (url, init) => {
            f.heads.push({ url, init, atSend: f.stored() });
            return f.reply(init);
        },
    });
    f.manager = start();
    t.after(async () => { await f.manager.close(); await rm(directory, { recursive: true, force: true }); });
    f.restart = async () => { await f.manager.close(); f.manager = start(); await f.manager.list(); };
    const key = await f.manager.prepare({ site, channelId: channel.id, apiKey: channel.apiKey, accountId: 42, target, model: 'video', provider: 'openai' });
    await f.manager.beforeSubmit(key, site + '/v1/videos', { Authorization: 'Bearer ' + channel.apiKey }, '{}');
    await f.manager.receipt(key, Response.json({ request_id: taskId }));
    await until(() => f.stored().state === 'saved');
    f.now = f.stored().resultSavedAt;
    f.attach = overrides => f.manager.attachResult({ key, taskId, ...target, sha256: f.stored().result?.sha256, ...overrides });
    f.path = join(directory, 'video-results', key + '.video');
    f.local = 'oneyes-canvas://app/video-tasks/' + key + '/content';
    return f;
}

test('conditional HEAD only follows verified MP4, durable matching attachment and attempt reservation', async t => {
    const f = await fixture(t);
    assert.deepEqual(await readFile(f.path), bytes);
    assert.equal((await f.manager.request(new Request(f.local, { method: 'HEAD' }))).status, 200);
    const range = await f.manager.request(new Request(f.local, { headers: { Range: 'bytes=0-3' } }));
    assert.equal(range.status, 206);
    await range.arrayBuffer();
    for (const invalid of [{ taskId: 'other' }, { sha256: '0'.repeat(64) }, { nodeId: 'other' }, { projectId: 'other' }]) {
        assert.equal(await f.attach(invalid), false);
    }
    f.fail = job => Boolean(job.canvasAttachment);
    await assert.rejects(f.attach(), /无法确认/);
    assert.equal(f.heads.length, 0);
    f.fail = () => false;
    assert.deepEqual(await Promise.all([f.attach(), f.attach()]), [true, true]);
    await until(() => f.stored().saveReceipt?.state === 'confirmed');
    assert.equal(f.heads.length, 1);
    const { url, init, atSend } = f.heads[0];
    assert.equal(atSend.canvasAttachment, hash(bytes));
    assert.equal(atSend.saveReceipt.attempts, 1);
    assert.equal(url, site + '/v1/videos/' + taskId + '/content');
    assert.deepEqual({ ...init, signal: undefined }, {
        method: 'HEAD', credentials: 'omit', redirect: 'manual', cache: 'no-store', signal: undefined,
        headers: { Authorization: 'Bearer ' + channel.apiKey, 'If-None-Match': tag },
    });
    assert.doesNotMatch(JSON.stringify(f.stored()), /fixture-video-key|Bearer|Authorization|If-None-Match/);
    assert.equal((await f.manager.list())[0].saveReceipt, undefined);
    await f.restart();
    await f.attach();
    await f.manager.close();
    assert.equal(f.heads.length, 1);
    assert.deepEqual(f.gets, [[site + '/v1/videos/' + taskId, 'GET'], [site + '/v1/videos/' + taskId + '/content', 'GET']]);
});

test('interrupted reserve and invalid MP4 header do not send, downgrade or delete the local video', async t => {
    for (const badFile of [false, true]) {
        const f = await fixture(t, badFile ? { bytes: Buffer.from('other container') } : {});
        let attempted = false;
        f.fail = job => { attempted = Boolean(job.saveReceipt); return attempted; };
        assert.equal(await f.attach(), true);
        if (!badFile) await until(() => attempted);
        await f.manager.close();
        assert.equal(f.heads.length, 0);
        assert.equal(f.stored().state, 'saved');
        assert.equal(f.stored().canvasAttachment, hash(await readFile(f.path)));
    }
});

test('offline, rate limit and temporary failures persist 5/30/120 minute delays, capped at four total across restarts', async t => {
    const f = await fixture(t);
    f.reply = () => {
        if (f.heads.length === 1) throw Error('offline');
        if (f.heads.length === 2) return reply(429, { 'Retry-After': '2400' });
        return reply(503);
    };
    for (const [index, minutes] of [5, 40, 120, 0].entries()) {
        await f.attach();
        await until(() => f.records.length === (index + 1) * 2);
        assert.equal(f.heads.length, index + 1);
        const record = f.stored().saveReceipt;
        assert.equal(record.attempts, index + 1);
        assert.equal(record.state, minutes ? 'pending' : 'exhausted');
        assert.equal(f.stored().state, 'saved');
        if (minutes) {
            assert.equal(record.nextAt, f.now + minutes * minute);
            f.now = record.nextAt - 1;
            await f.restart();
            await f.attach();
            await f.manager.wake();
            assert.equal(f.heads.length, index + 1);
            await f.restart();
            f.now++;
            assert.equal(f.heads.length, index + 1, 'must revalidate the canvas on boot');
        }
    }
    f.now += 10 * minute;
    await f.restart();
    await f.attach();
    await f.manager.close();
    assert.equal(f.gets.length, 2);
    assert.equal(f.heads.length, 4);
    assert.deepEqual(await readFile(f.path), bytes);
});

test('412 resumes the saved original across restarts, with no repeated creation, download or extra attachment', async t => {
    const f = await fixture(t);
    f.reply = () => reply(412, { 'Retry-After': '90000' });
    await Promise.all([f.attach(), f.attach()]);
    await until(() => f.records.length === 2);
    const first = f.stored();
    assert.equal(first.state, 'saved');
    assert.equal(first.saveReceipt.state, 'pending');
    assert.equal(first.saveReceipt.nextAt, first.resultSavedAt + 25 * 60 * minute);
    f.now = first.saveReceipt.nextAt - 1;
    await f.restart();
    await f.attach();
    assert.equal(f.heads.length, 1);
    f.reply = () => reply(304, {});
    f.now++;
    await Promise.all([f.attach(), f.manager.wake(), f.attach()]);
    await until(() => f.stored().saveReceipt.state === 'confirmed');
    await f.restart();
    await f.attach();
    assert.equal(f.heads.length, 2);
    assert.equal(f.gets.length, 2);
    for (const { init, url } of f.heads) {
        assert.equal(url, site + '/v1/videos/' + taskId + '/content');
        assert.equal(init.method, 'HEAD');
        assert.deepEqual([...new Headers(init.headers)], [['authorization', 'Bearer ' + channel.apiKey], ['if-none-match', tag]]);
    }
    assert.deepEqual(await readFile(f.path), bytes);
});

test('repeated 412 exhausts only the confirmation budget, even after a restart', async t => {
    const f = await fixture(t);
    f.reply = () => reply(412);
    for (const [i, delay] of [5, 30, 120, 0].entries()) {
        await f.attach();
        await until(() => f.records.length === (i + 1) * 2);
        assert.equal(f.stored().state, 'saved');
        if (delay) {
            assert.equal(f.stored().saveReceipt.nextAt, f.now + delay * minute);
            f.now += delay * minute;
            await f.restart();
        }
    }
    assert.equal(f.stored().saveReceipt.state, 'exhausted');
    await f.restart();
    await f.attach();
    assert.equal(f.heads.length, 4);
    assert.equal(f.gets.length, 2);
    assert.deepEqual(await readFile(f.path), bytes);
});

test('cold start waits for the same account and credential, then resends only the conditional HEAD', async t => {
    const f = await fixture(t);
    f.reply = () => reply(503);
    await f.attach();
    await until(() => f.records.length === 2);
    f.now += 5 * minute;
    await f.restart();
    f.reply = () => reply();
    f.channels = [];
    await f.attach();
    await delay(20);
    assert.equal(f.heads.length, 1);
    f.channels = [channel];
    await f.manager.wake();
    await until(() => f.stored().saveReceipt?.state === 'confirmed');
    assert.equal(f.heads.length, 2);
    assert.equal(f.gets.length, 2);
});

test('file changed before retry cannot generate a receipt or cause a recovery request', async t => {
    const f = await fixture(t);
    f.reply = () => reply(503);
    await f.attach();
    await until(() => f.records.length === 2);
    await writeFile(f.path, Buffer.alloc(bytes.length));
    f.now += 5 * minute;
    await f.manager.wake();
    await delay(30);
    assert.equal(f.heads.length, 1);
    assert.equal(f.gets.length, 2);
    assert.equal(f.stored().saveReceipt.state, 'pending');
});

test('closing aborts outstanding HEAD; restart cannot spend the reserved attempt twice', async t => {
    const f = await fixture(t);
    f.reply = init => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    await f.attach();
    await until(() => f.heads.length === 1);
    await f.restart();
    assert.equal(f.heads[0].init.signal.aborted, true);
    await f.attach();
    assert.equal(f.stored().saveReceipt.attempts, 1);
    f.now += 5 * minute;
    f.reply = () => reply();
    await f.manager.wake();
    await until(() => f.stored().saveReceipt.state === 'confirmed');
    assert.equal(f.heads.length, 2);
});

function simulate({ job = {}, channels = [channel], response = reply(), elapsed = 0, file = true } = {}) {
    const record = { key: 'job', taskId, site, target, channelId: channel.id, credential: hash(channel.apiKey), accountId: 42,
        state: 'saved', provider: 'openai', requestUrl: site + '/v1/videos', canvasAttachment: hash(bytes), resultSavedAt: 500,
        result: { mimeType: 'video/mp4', bytes: bytes.length, sha256: hash(bytes) }, ...job };
    const calls = [];
    const worker = createSaveReceipts({
        credentials: async () => channels, now: () => 500 + elapsed,
        validFile: async () => file, persist: async (item, previous, next) => {
            assert.equal(item.saveReceipt, previous);
            item.saveReceipt = next;
            return true;
        },
        fetcher: async (url, init) => { calls.push([url, init.method]); return response; },
    });
    worker.attach(record);
    return new Promise(resolve => setImmediate(async () => { await worker.close(); resolve({ calls, record }); }));
}

test('rejects ambiguous identity, noncanonical ID, old tasks, changed site, missing files and unrecorded results', async () => {
    for (const job of [
        { taskId: taskId.toUpperCase() }, { taskId: taskId + '0' }, { taskId: 'bv_' + 'a'.repeat(31) }, { taskId: 'old-task' },
        { taskId: taskId + '/extra' }, { taskId: [taskId] }, { accountId: undefined }, { legacy: true }, { channelId: 'other' },
        { provider: 'gemini' }, { site: 'https://oneyes.ai.example' }, { requestUrl: 'https://api.oneyes.ai/v1/videos' },
        { requestUrl: undefined }, { canvasAttachment: undefined }, { target: undefined }, { result: undefined }, { state: 'saving' },
        { result: { bytes: bytes.length, mimeType: 'video/webm', sha256: hash(bytes) } },
    ]) assert.deepEqual((await simulate({ job })).calls, []);
    for (const change of [{ id: 'other' }, { oneYes: undefined }, { oneYes: { accountId: 2 } }, { baseUrl: 'https://api.oneyes.ai' },
        { apiKey: 'other' }, { baseUrl: 'http://oneyes.ai' }]) {
        assert.deepEqual((await simulate({ channels: [{ ...channel, ...change }] })).calls, []);
    }
    assert.deepEqual((await simulate({ file: false })).calls, []);
    assert.equal((await simulate({ elapsed: 72 * 60 * minute - 1 })).calls.length, 1);
    assert.deepEqual((await simulate({ elapsed: 72 * 60 * minute })).calls, []);
    const baseUrl = 'https://api.oneyes.ai/v1';
    assert.deepEqual((await simulate({ job: { site: baseUrl, requestUrl: baseUrl + '/videos' }, channels: [{ ...channel, baseUrl }] })).calls,
        [[baseUrl + '/videos/' + taskId + '/content', 'HEAD']]);
});

test('same-origin 304 confirms without requiring a redundant echo, conflicting tags are rejected; cache misses/old services are terminal, Retry-After respects the deadline', async () => {
    for (const response of [reply(304, { ETag: 'W/' + tag }), reply(304, { ETag: '"other"' }), reply(200), reply(302),
        reply(401), reply(404), reply(405), reply(501), { status: 304, url: 'https://api.oneyes.ai', headers: new Headers({ ETag: tag }) }]) {
        const { record } = await simulate({ response });
        assert.equal(record.saveReceipt.state, 'unsupported');
        assert.equal(record.state, 'saved');
    }
    assert.equal((await simulate({ response: reply(304, {}) })).record.saveReceipt.state, 'confirmed');
    assert.equal((await simulate({ response: reply(412, { 'Retry-After': '86400' }) })).record.saveReceipt.nextAt, 500 + 86400000);
    assert.equal((await simulate({ response: reply(429, { 'Retry-After': '259200' }) })).record.saveReceipt.state, 'exhausted');
    assert.equal((await simulate({ response: reply(408) })).record.saveReceipt.nextAt, 500 + 5 * minute);
    assert.equal((await simulate({ response: reply(503) })).record.saveReceipt.nextAt, 500 + 5 * minute);
});

test('same-origin transport refuses URL rewriting without sending credentials', async () => {
    const seen = [];
    const network = await createNetwork(async url => { seen.push(url); return reply(); });
    network.configure({ proxyEnabled: true, proxyMode: 'forwarder', proxyUrl: 'https://forwarder.invalid' });
    await assert.rejects(network.fetchSameOrigin(site, { method: 'HEAD' }));
    assert.deepEqual(seen, []);
    network.configure({});
    assert.equal((await network.fetchSameOrigin(site, { method: 'HEAD' })).status, 304);
    assert.deepEqual(seen, [site]);
    network.close();
});

test('two local records of a single authenticated task share one in-flight HEAD, retry schedule and completed receipt across restart', async t => {
    const f = await fixture(t);
    const original = f.stored();
    await f.manager.close();
    const copy = { ...original, key: '11111111-2222-4444-8888-111111111111', target: { ...target, nodeId: 'second' } };
    await writeFile(join(f.directory, 'video-results', copy.key + '.video'), bytes);
    f.setJobs([original, copy]);
    await f.restart();
    f.reply = () => reply(412);
    const attachCopy = () => f.manager.attachResult({ key: copy.key, ...copy.target, taskId, sha256: hash(bytes) });
    assert.deepEqual(await Promise.all([f.attach(), attachCopy()]), [true, true]);
    await until(() => f.jobs().some(item => item.saveReceipt?.state === 'pending' && f.heads.length > 0));
    await f.restart();
    assert.equal(f.heads.length, 1);
    await attachCopy();
    await f.attach();
    await f.restart();
    assert.equal(f.heads.length, 1);
    f.now += 5 * minute;
    f.reply = () => reply(304, {});
    await attachCopy();
    await until(() => f.jobs().some(item => item.saveReceipt?.state === 'confirmed'));
    await f.restart();
    await Promise.all([f.attach(), attachCopy()]);
    await f.manager.close();
    assert.equal(f.heads.length, 2);
    assert.equal(f.gets.length, 2);
    assert.ok(f.jobs().every(item => item.state === 'saved'));
    assert.equal(Math.max(...f.jobs().map(item => item.saveReceipt?.attempts ?? 0)), 2);
});

test('a pre-migration saved result cannot reset the 72 hour deadline after the original file is retrieved again', async t => {
    const f = await fixture(t);
    const original = f.stored();
    const old = f.now - 72 * 60 * minute;
    await f.manager.close();
    f.setJobs([{ ...original, resultSavedAt: undefined, createdAt: old - 1000, updatedAt: old }]);
    await rm(f.path);
    await f.restart();
    await until(() => f.stored().state === 'saved');
    assert.equal(f.stored().resultSavedAt, old);
    assert.equal(await f.attach(), true);
    await f.restart();
    await f.attach();
    await f.manager.close();
    assert.deepEqual(f.heads, []);
    assert.equal(f.gets.length, 4);
    assert.deepEqual(f.gets.slice(2), [[site + '/v1/videos/' + taskId, 'GET'], [site + '/v1/videos/' + taskId + '/content', 'GET']]);
    assert.deepEqual(await readFile(f.path), bytes);
});

test('wake during cold recovery waits for the interrupted GET and resumes the original file without a new generation', async t => {
    const f = await fixture(t);
    const savedAt = f.stored().resultSavedAt;
    await f.manager.close();
    await rm(f.path);
    let stopped = false;
    f.intercept = (_, { signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => setImmediate(() => {
            stopped = true;
            reject(signal.reason);
        }), { once: true });
    });
    await f.restart();
    await until(() => f.gets.length === 3);
    f.intercept = undefined;
    await f.manager.wake();
    await until(() => f.stored().state === 'saved');
    assert.equal(stopped, true);
    const original = site + '/v1/videos/' + taskId;
    assert.deepEqual(f.gets.slice(2), [[original, 'GET'], [original, 'GET'], [original + '/content', 'GET']]);
    assert.equal(f.stored().resultSavedAt, savedAt);
    assert.deepEqual(await readFile(f.path), bytes);
    assert.deepEqual(f.heads, []);
    await f.attach();
    await until(() => f.stored().saveReceipt?.state === 'confirmed');
    assert.equal(f.heads.length, 1);
});
