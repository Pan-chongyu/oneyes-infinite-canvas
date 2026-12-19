import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir, rm, access, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const require = createRequire(import.meta.url);
const { createUpdater, FULL_DOWNLOAD_CHUNK_BYTES } = require('../desktop/updater.cjs');
const { updateTarget } = require('../desktop/update-platform.cjs');
const { prepareInstall } = require('../desktop/update-install.cjs');
const { readManifest, filename, RELEASE_ROOT, newer } = require('../desktop/update-policy.cjs');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const target = { platform: 'win32', arch: 'arm64', format: 'nsis', destination: 'C:\\Apps\\OneYes Canvas', executable: 'C:\\Apps\\OneYes Canvas\\OneYes Canvas.exe' };
function release(version = '0.21.0', payload = Buffer.from('fixture-installer')) {
    const file = filename(version, target.platform, target.arch, target.format);
    const entry = { file, url: `${RELEASE_ROOT}/download/v${version}/${file}`, size: payload.length, sha256: createHash('sha256').update(payload).digest('hex') };
    const text = JSON.stringify({ schema: 1, version, notes: '更新内容', platforms: { 'win32-arm64-nsis': entry } });
    return { text, signature: sign(null, Buffer.from(text), privateKey).toString('base64'), payload, entry };
}
async function fixture(t, extra = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-ota-')); t.after(() => rm(directory, { recursive: true, force: true }));
    let current = release(), corrupt = false, offline = false, installs = [], requests = [];
    const options = { currentVersion: '0.20.20', directory, target: async () => target, publicKey,
        fetcher: async url => {
            requests.push(url); if (offline) throw new Error('network');
            if (url.endsWith('.sig')) return new Response(current.signature);
            if (url.endsWith('.json')) return new Response(current.text);
            return new Response(corrupt ? Buffer.from('bad-installer') : (url.endsWith('.delta') ? (current.deltaPayload || current.payload) : current.payload));
        }, install: async plan => installs.push(plan), ...extra };
    const updater = createUpdater(options); t.after(() => updater.close());
    return { updater, options, directory, installs, requests, setRelease: value => { current = value; }, corrupt: value => { corrupt = value; }, offline: value => { offline = value; } };
}
test('diagnostics preserve real check/download/install stages, HTTP causes and verified recovery', async t => {
    const errors = [], recoveries = [];
    const f = await fixture(t, { onError: (error, stage, operation) => errors.push({ error, stage, operation }), onRecovered: (stage, operation) => recoveries.push({ stage, operation }) });
    f.offline(true); await f.updater.check();
    assert.equal(errors.at(-1).stage, 'check'); assert.equal(errors.at(-1).operation, 'update-feed');
    f.offline(false); await f.updater.check();
    assert.ok(recoveries.some(item => item.stage === 'check' && item.operation === 'update-feed'));
    assert.ok(recoveries.some(item => item.stage === 'download' && item.operation === 'update-package'));
    const failInstall = Object.assign(new Error('permission'), { code: 'EPERM' });
    const install = createUpdater({ ...f.options, install: async () => { throw failInstall; } }); t.after(() => install.close());
    await install.check(); await install.apply();
    assert.equal(errors.at(-1).stage, 'install'); assert.equal(errors.at(-1).error, failInstall);
    const http = createUpdater({ ...f.options, directory: join(f.directory, 'http'), fetcher: async () => new Response('{}', { status: 503 }) }); t.after(() => http.close());
    await http.check(); assert.equal(errors.at(-1).error.status, 503); assert.equal(errors.at(-1).stage, 'check');
    const download = createUpdater({ ...f.options, directory: join(f.directory, 'download'), fetcher: async url => url.endsWith('.json') ? new Response(release().text) : url.endsWith('.sig') ? new Response(release().signature) : new Response('', { status: 404 }) }); t.after(() => download.close());
    await download.check(); assert.equal(errors.at(-1).error.status, 404); assert.equal(errors.at(-1).stage, 'download');
});
test('manifest pins signatures, stable versions, release destination, native arch and independent formats', () => {
    const r = release(); assert.equal(readManifest(r.text, r.signature, target, publicKey).version, '0.21.0');
    assert.throws(() => readManifest(r.text + ' ', r.signature, target, publicKey), /签名/);
    assert.throws(() => readManifest(r.text, r.signature, target, generateKeyPairSync('ed25519').publicKey), /签名/);
    assert.throws(() => readManifest(r.text, r.signature, { ...target, arch: 'x64' }, publicKey), /未找到/);
    const changed = JSON.parse(r.text); changed.platforms['win32-arm64-nsis'].url = 'https://evil.test/payload.exe';
    const text = JSON.stringify(changed), sig = sign(null, Buffer.from(text), privateKey).toString('base64');
    assert.throws(() => readManifest(text, sig, target, publicKey), /未找到/);
    assert.ok(newer('1.2.0', '1.1.9')); assert.ok(!newer('1.0.0', '2.0.0'));
    assert.match(filename('1.2.3', 'linux', 'arm64', 'rpm'), /aarch64\.rpm$/);
    assert.match(filename('1.2.3', 'linux', 'x64', 'deb'), /amd64\.deb$/);
});

test('installer preparation retains OS causes, and recovery requires a successful installed-version marker', async t => {
    const f = await fixture(t), root = join(f.directory, 'ota');
    await mkdir(root);
    const cause = Object.assign(new Error('PRIVATE path'), { code: 'EPERM' });
    await assert.rejects(prepareInstall({ platform: 'darwin', folder: root, root, version: '0.21.0', destination: join(f.directory, 'OneYes Canvas.app') }, { command: async () => { throw cause; } }), error => error.cause === cause && /macOS/.test(error.message));
    const recovered = [], options = { ...f.options, onRecovered: (stage, operation) => recovered.push({ stage, operation }) };
    const first = createUpdater(options); t.after(() => first.close()); await first.start();
    assert.ok(!recovered.some(item => item.stage === 'install'));
    await writeFile(join(root, 'installed-0.20.20.ok'), 'ready');
    const restarted = createUpdater(options); t.after(() => restarted.close()); await restarted.start();
    assert.ok(recovered.some(item => item.stage === 'install' && item.operation === 'update-installer'));
});
test('download persists verified bytes, restores offline after restart, revalidates before install, cleans prior versions', async t => {
    const f = await fixture(t);
    await mkdir(join(f.directory, 'ota/0.19.0'), { recursive: true }); await writeFile(join(f.directory, 'ota/0.19.0/old.exe'), 'old');
    await f.updater.check(); assert.equal(f.updater.state().status, 'ready'); assert.equal(f.updater.state().progress, 100);
    await assert.rejects(access(join(f.directory, 'ota/0.19.0')));
    const restarted = createUpdater(f.options); t.after(() => restarted.close()); f.offline(true);
    await restarted.check(); assert.equal(restarted.state().status, 'ready');
    await restarted.apply(); assert.equal(f.installs.length, 1); assert.equal(f.installs[0].arch, 'arm64');
    const file = join(f.directory, 'ota/0.21.0', release().entry.file); await writeFile(file, 'tamper');
    const tampered = createUpdater(f.options); t.after(() => tampered.close());
    f.offline(false); await tampered.check(); await writeFile(file, 'tamper'); await tampered.apply();
    assert.equal(tampered.state().status, 'error'); assert.equal(f.installs.length, 1);
    await tampered.check(); assert.equal(tampered.state().status, 'ready');
    const installed = createUpdater({ ...f.options, currentVersion: '0.21.0' }); t.after(() => installed.close());
    await installed.check(); assert.equal(installed.state().status, 'current'); await assert.rejects(access(join(f.directory, 'ota/0.21.0')));
});
async function deltaFixture(t, scenario = '') {
    const f = await fixture(t);
    const base = Buffer.from('fixture-installer-'.repeat(2000)), next = Buffer.from('fixture-installer-'.repeat(1999) + 'small-change');
    const work = await mkdtemp(join(tmpdir(), 'canvas-delta-')); t.after(() => rm(work, { recursive: true, force: true }));
    await writeFile(join(work, 'base.bin'), base); await writeFile(join(work, 'next.bin'), next);
    const { loadBsdiff } = await import('bsdiff-wasm');
    const module = await loadBsdiff(); module.FS.mkdir('/working'); module.FS.mount(module.NODEFS, { root: work }, '/working'); module.FS.chdir('/working'); module.callMain(['base.bin', 'next.bin', 'patch.bin']);
    const patch = await readFile(join(work, 'patch.bin'));
    const baseFile = filename('0.20.20', target.platform, target.arch, target.format), deltaFile = `${filename('0.21.0', target.platform, target.arch, target.format)}.from-0.20.20.delta`;
    const baseHash = createHash('sha256').update(base).digest('hex'), nextHash = createHash('sha256').update(next).digest('hex'), patchHash = createHash('sha256').update(patch).digest('hex');
    const delta = { from: '0.20.20', file: deltaFile, url: `${RELEASE_ROOT}/download/v0.21.0/${deltaFile}`, size: patch.length, sha256: patchHash, baseFile, baseSize: base.length, baseSha256: baseHash, targetSha256: nextHash, targetSize: next.length };
    if (scenario === 'wrong-platform') delta.file = delta.file.replace('Windows-arm64', 'Windows-x64');
    const text = JSON.stringify({ schema: 1, version: '0.21.0', notes: 'delta', platforms: { [target.platform + '-' + target.arch + '-' + target.format]: { file: filename('0.21.0', target.platform, target.arch, target.format), url: `${RELEASE_ROOT}/download/v0.21.0/${filename('0.21.0', target.platform, target.arch, target.format)}`, size: next.length, sha256: nextHash } }, deltas: { [target.platform + '-' + target.arch + '-' + target.format]: { '0.20.20': delta } } });
    const signature = sign(null, Buffer.from(text), privateKey).toString('base64');
    const baseText = JSON.stringify({ schema: 1, version: '0.20.20', notes: 'base', platforms: { [target.platform + '-' + target.arch + '-' + target.format]: { file: baseFile, url: `${RELEASE_ROOT}/download/v0.20.20/${baseFile}`, size: base.length, sha256: baseHash } } });
    const baseFolder = join(f.directory, 'ota', scenario === 'legacy-cache' ? '0.20.20' : 'base-0.20.20');
    await mkdir(baseFolder, { recursive: true }); await writeFile(join(baseFolder, baseFile), scenario === 'corrupt-base' ? Buffer.alloc(base.length) : base); await writeFile(join(baseFolder, 'canvas-latest.json'), baseText); await writeFile(join(baseFolder, 'canvas-latest.json.sig'), sign(null, Buffer.from(baseText), privateKey).toString('base64'));
    if (scenario === 'missing-base') await rm(baseFolder, { recursive: true, force: true });
    if (scenario === 'invalid-base-signature') await writeFile(join(baseFolder, 'canvas-latest.json.sig'), 'untrusted');
    let deltaPayload = scenario === 'corrupt-patch' ? Buffer.alloc(patch.length) : scenario === 'truncated-patch' ? patch.subarray(0, 12) : patch;
    if (scenario === 'wrong-target') {
        // This patch has a valid signed hash but reconstructs different bytes.
        await writeFile(join(work, 'next.bin'), Buffer.alloc(next.length)); module.callMain(['base.bin', 'next.bin', 'wrong.bin']);
        deltaPayload = await readFile(join(work, 'wrong.bin'));
        const data = JSON.parse(text), wrong = data.deltas['win32-arm64-nsis']['0.20.20'];
        wrong.sha256 = createHash('sha256').update(deltaPayload).digest('hex'); wrong.size = deltaPayload.length;
        const changed = JSON.stringify(data);
        f.setRelease({ text: changed, signature: sign(null, Buffer.from(changed), privateKey).toString('base64'), payload: next, deltaPayload });
    } else f.setRelease({ text, signature, payload: next, deltaPayload });
    return { ...f, next, patch, baseFolder, baseFile };
}
test('uses a signed delta when the verified current installer is cached, then validates the reconstructed full installer', async t => {
    const f = await deltaFixture(t), { next } = f;
    await f.updater.check(); assert.equal(f.updater.state().mode, 'delta'); assert.equal(f.updater.state().status, 'ready');
    await f.updater.apply(); assert.equal(f.installs.length, 1); assert.deepEqual(await readFile(f.installs[0].file), next); assert.ok(f.requests.some(url => url.endsWith('.delta')));
});
test('delta failures fall back to the signed full package and never execute partial updates', async t => {
    for (const scenario of ['missing-base', 'corrupt-base', 'invalid-base-signature', 'wrong-platform', 'corrupt-patch', 'missing-patch', 'wrong-target']) await t.test(scenario, async t => {
        const f = await deltaFixture(t, scenario);
        const updater = scenario === 'missing-patch' ? createUpdater({ ...f.options, fetcher: (url, init) => url.endsWith('.delta') ? new Response(null, { status: 404 }) : f.options.fetcher(url, init) }) : f.updater;
        t.after(() => updater.close());
        await updater.check(); assert.equal(updater.state().status, 'ready'); assert.equal(updater.state().mode, 'full');
        await updater.apply(); assert.deepEqual(await readFile(f.installs[0].file), f.next);
        const files = await readdir(join(f.directory, 'ota/0.21.0')); assert.ok(!files.some(file => /\.(delta|part)$/.test(file)));
    });
});

test('a ready cached update installs on the first click without waiting for a stalled background check', async t => {
    const f = await fixture(t); await f.updater.check();
    let entered; const started = new Promise(resolve => { entered = resolve; });
    const requests = [];
    const updater = createUpdater({ ...f.options, fetcher: async (_url, { signal }) => {
        entered(); requests.push(signal);
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } }); t.after(() => updater.close());
    const checking = updater.check(); await started;
    assert.equal(updater.state().status, 'ready');
    const first = updater.apply(), duplicate = updater.apply();
    assert.equal(updater.state().status, 'installing');
    assert.equal(first, duplicate);
    await Promise.all([first, duplicate, checking]);
    assert.equal(f.installs.length, 1);
    assert.ok(requests.every(signal => signal.aborted));
});

test('full downloads resume across restart, send If-Range, and hash the whole assembled file', async t => {
    const r = release(), prefix = r.payload.subarray(0, 7), ranges = [];
    let interrupted = true;
    const f = await fixture(t, { fetcher: async (url, init) => {
        if (url.endsWith('.sig')) return new Response(r.signature);
        if (url.endsWith('.json')) return new Response(r.text);
        ranges.push(init.headers);
        if (interrupted) {
            interrupted = false;
            return new Response(new ReadableStream({ start(controller) { controller.enqueue(prefix); }, pull(controller) { controller.error(new Error('disconnected')); } }), { headers: { ETag: '"fixed"' } });
        }
        assert.equal(init.headers.Range, `bytes=${prefix.length}-`);
        assert.equal(init.headers['If-Range'], '"fixed"');
        return new Response(r.payload.subarray(prefix.length), { status: 206, headers: { 'Content-Range': `bytes ${prefix.length}-${r.payload.length - 1}/${r.payload.length}`, ETag: '"fixed"' } });
    } });
    await f.updater.check(); assert.equal(f.updater.state().status, 'error');
    const file = join(f.directory, 'ota/0.21.0', r.entry.file);
    assert.deepEqual(await readFile(file + '.part'), prefix);
    f.updater.close();
    const restarted = createUpdater(f.options); t.after(() => restarted.close());
    await restarted.check(); assert.equal(restarted.state().status, 'ready');
    assert.deepEqual(await readFile(file), r.payload);
    await assert.rejects(access(file + '.part')); await assert.rejects(access(file + '.part.json'));
    assert.equal(ranges.length, 2);
    await restarted.apply(); assert.equal(f.installs.length, 1);
});

test('resume handles ignored, invalid and stale ranges without mixing releases or installing corrupt bytes', async t => {
    for (const scenario of ['ignored', 'wrong-range', 'unsatisfiable', 'bad-prefix', 'different-release']) await t.test(scenario, async t => {
        const r = release(), f = await fixture(t), prefix = r.payload.subarray(0, 5);
        const folder = join(f.directory, 'ota/0.21.0'), file = join(folder, r.entry.file);
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, 'canvas-latest.json'), r.text); await writeFile(join(folder, 'canvas-latest.json.sig'), r.signature);
        await writeFile(file + '.part', scenario === 'bad-prefix' ? Buffer.alloc(5) : prefix);
        await writeFile(file + '.part.json', JSON.stringify({ url: r.entry.url, size: r.entry.size, sha256: scenario === 'different-release' ? 'wrong' : r.entry.sha256 }));
        const ranges = [];
        const updater = createUpdater({ ...f.options, fetcher: async (url, init) => {
            if (url.endsWith('.sig')) return new Response(r.signature);
            if (url.endsWith('.json')) return new Response(r.text);
            ranges.push(init.headers?.Range);
            if (init.headers?.Range && scenario === 'unsatisfiable') return new Response(null, { status: 416 });
            if (init.headers?.Range && scenario === 'wrong-range') return new Response(prefix, { status: 206, headers: { 'Content-Range': `bytes 0-4/${r.payload.length}` } });
            if (init.headers?.Range && scenario === 'bad-prefix') return new Response(r.payload.subarray(5), { status: 206, headers: { 'Content-Range': `bytes 5-${r.payload.length - 1}/${r.payload.length}` } });
            return new Response(r.payload);
        } }); t.after(() => updater.close());
        await updater.check();
        if (scenario === 'bad-prefix') {
            assert.equal(updater.state().status, 'error'); await updater.apply(); assert.equal(f.installs.length, 0);
            await assert.rejects(access(file + '.part'));
            await updater.check();
        }
        assert.equal(updater.state().status, 'ready'); assert.deepEqual(await readFile(file), r.payload);
        assert.equal(ranges[0], scenario === 'different-release' ? undefined : 'bytes=5-');
    });
});

test('a signed full package resumes within its second chunk and stays ready offline', async t => {
    const chunk = FULL_DOWNLOAD_CHUNK_BYTES;
    const bytes = Buffer.alloc(chunk * 2 + 41);
    bytes.fill(1, 0, chunk); bytes.fill(2, chunk, chunk * 2); bytes.fill(3, chunk * 2);
    const r = release('0.21.0', bytes), requests = [], progress = [];
    const f = await fixture(t, {
        changed: state => { if (state.status === 'downloading' && state.mode === 'chunked') progress.push(state.downloaded); },
        fetcher: async (url, init) => {
            if (url.endsWith('.sig')) return new Response(r.signature);
            if (url.endsWith('.json')) return new Response(r.text);
            assert.equal(url, r.entry.url);
            const { Range, 'If-Range': validator } = init.headers;
            requests.push({ range: Range, validator });
            const match = /^bytes=(\d+)-(\d+)$/.exec(Range);
            assert.ok(match, 'large packages always start with a bounded request');
            const start = Number(match[1]), end = Number(match[2]);
            const body = bytes.subarray(start, start === chunk ? start + 37 : end + 1);
            return new Response(body, { status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, ETag: '"immutable"' } });
        },
    });
    await f.updater.check();
    assert.equal(f.updater.state().status, 'error');
    assert.match(f.updater.state().error, /重试后将继续下载/);
    const file = join(f.directory, 'ota/0.21.0', r.entry.file);
    assert.deepEqual(await readFile(file + '.part'), bytes.subarray(0, chunk + 37));
    await f.updater.apply(); assert.equal(f.installs.length, 0);
    f.updater.close();
    const restarted = createUpdater(f.options); t.after(() => restarted.close());
    await restarted.check();
    assert.deepEqual(requests, [
        { range: `bytes=0-${chunk - 1}`, validator: undefined },
        { range: `bytes=${chunk}-${chunk * 2 - 1}`, validator: '"immutable"' },
        { range: `bytes=${chunk + 37}-${chunk * 2 - 1}`, validator: '"immutable"' },
        { range: `bytes=${chunk * 2}-${bytes.length - 1}`, validator: '"immutable"' },
    ]);
    assert.ok(progress.every((value, index) => index === 0 || value >= progress[index - 1]), 'resuming preserves displayed bytes');
    assert.equal(restarted.state().status, 'ready');
    assert.equal(restarted.state().mode, 'chunked');
    assert.equal(restarted.state().downloaded, bytes.length);
    assert.equal(restarted.state().reused, 0);
    await assert.rejects(access(file + '.part')); await assert.rejects(access(file + '.part.json'));
    await assert.rejects(access(file + '.part.json.tmp'));
    const offline = createUpdater({ ...f.options, fetcher: async () => { throw Error('offline'); } }); t.after(() => offline.close());
    await offline.check(); assert.equal(offline.state().mode, 'chunked');
    await offline.apply(); assert.equal(f.installs.length, 1);
    assert.deepEqual(await readFile(f.installs[0].file), bytes);
});

test('full chunk downloads fall back safely when a server or proxy rejects a range', async t => {
    const chunk = FULL_DOWNLOAD_CHUNK_BYTES;
    const r = release('0.21.0', Buffer.alloc(chunk + 29, 7));
    for (const scenario of ['ignored', 'bad-range', 'unsatisfiable', 'changed-etag', 'corrupt-body', 'overlong-body']) await t.test(scenario, async t => {
        const requests = [];
        const f = await fixture(t, { fetcher: async (url, init) => {
            if (url.endsWith('.sig')) return new Response(r.signature);
            if (url.endsWith('.json')) return new Response(r.text);
            const range = init.headers?.Range;
            requests.push(range);
            if (!range || scenario === 'ignored' && requests.length === 2) return new Response(r.payload);
            if (scenario === 'unsatisfiable') return new Response(null, { status: 416 });
            const [, startText, endText] = /^bytes=(\d+)-(\d+)$/.exec(range);
            const start = Number(startText), end = Number(endText);
            const headers = { 'Content-Range': scenario === 'bad-range' ? `bytes 1-${end}/${r.payload.length}` : `bytes ${start}-${end}/${r.payload.length}`,
                ETag: scenario === 'changed-etag' && start > 0 ? '"changed"' : '"original"' };
            const body = scenario === 'corrupt-body' && start > 0 ? Buffer.alloc(end - start + 1) :
                r.payload.subarray(start, scenario === 'overlong-body' ? end + 2 : end + 1);
            return new Response(body, { status: 206, headers });
        } });
        await f.updater.check();
        const file = join(f.directory, 'ota/0.21.0', r.entry.file);
        await assert.rejects(access(file + '.part'));
        await f.updater.apply();
        if (scenario === 'corrupt-body' || scenario === 'overlong-body') {
            assert.equal(f.updater.state().status, 'error');
            assert.equal(f.installs.length, 0);
            await assert.rejects(access(file));
            return;
        }
        const first = `bytes=0-${chunk - 1}`, second = `bytes=${chunk}-${r.payload.length - 1}`;
        assert.deepEqual(requests, scenario === 'ignored' ? [first, second] : scenario === 'changed-etag' ? [first, second, undefined] : [first, undefined]);
        assert.equal(f.updater.state().mode, 'full');
        assert.equal(f.installs.length, 1);
        assert.deepEqual(await readFile(file), r.payload);
    });
});

test('an interrupted delta retains its prefix for retry instead of downloading the full installer', async t => {
    const f = await deltaFixture(t, 'truncated-patch');
    await f.updater.check(); assert.equal(f.updater.state().status, 'error');
    const partial = join(f.directory, 'ota/0.21.0', filename('0.21.0', target.platform, target.arch, target.format) + '.from-0.20.20.delta.part');
    assert.equal((await readFile(partial)).length, 12);
    assert.ok(!f.requests.some(url => url.endsWith('.exe')), 'a network interruption should not discard the delta and fetch a full package');
    const updater = createUpdater({ ...f.options, fetcher: async (url, init) => {
        if (!url.endsWith('.delta')) return f.options.fetcher(url, init);
        assert.equal(init.headers.Range, 'bytes=12-');
        return new Response(f.patch.subarray(12), { status: 206, headers: { 'Content-Range': `bytes 12-${f.patch.length - 1}/${f.patch.length}` } });
    } }); t.after(() => updater.close());
    await updater.check(); assert.equal(updater.state().status, 'ready'); assert.equal(updater.state().mode, 'delta');
    await updater.apply(); assert.deepEqual(await readFile(f.installs[0].file), f.next);
});
test('promotes legacy OTA cache, retains the installed base after restart and removes older bases', async t => {
    const f = await deltaFixture(t, 'legacy-cache');
    await mkdir(join(f.directory, 'ota/base-0.19.0'), { recursive: true });
    await f.updater.check(); assert.equal(f.updater.state().mode, 'delta');
    await access(join(f.directory, 'ota/base-0.20.20', f.baseFile)); await assert.rejects(access(f.baseFolder)); await assert.rejects(access(join(f.directory, 'ota/base-0.19.0')));
    f.offline(true);
    const upgraded = createUpdater({ ...f.options, currentVersion: '0.21.0' }); t.after(() => upgraded.close());
    await upgraded.check();
    assert.deepEqual(await readFile(join(f.directory, 'ota/base-0.21.0', filename('0.21.0', target.platform, target.arch, target.format))), f.next);
    await assert.rejects(access(join(f.directory, 'ota/base-0.20.20')));
});
test('corrupt/truncated downloads and network failures are retryable and never installed; newer cache is replaced', async t => {
    const f = await fixture(t); f.corrupt(true); await f.updater.check();
    assert.equal(f.updater.state().status, 'error'); await f.updater.apply(); assert.equal(f.installs.length, 0);
    f.corrupt(false); await f.updater.check(); assert.equal(f.updater.state().status, 'ready');
    f.setRelease(release('0.22.0')); await f.updater.check(); assert.equal(f.updater.state().version, '0.22.0');
    await assert.rejects(access(join(f.directory, 'ota/0.21.0')));
    await writeFile(join(f.directory, 'ota/install-error.txt'), 'cancelled');
    const restarted = createUpdater(f.options); t.after(() => restarted.close()); await restarted.start();
    assert.equal(restarted.state().status, 'error'); assert.match(restarted.state().error, /上次更新未完成/);
    await restarted.check(); assert.equal(restarted.state().status, 'ready');
});
test('checks are serialized and stop after shutdown; unknown formats never install', async t => {
    const f = await fixture(t); await Promise.all([f.updater.check(), f.updater.check()]);
    assert.equal(f.requests.filter(s => s.endsWith('.exe')).length, 1);
    f.updater.close(); const before = f.requests.length; await f.updater.check(); assert.equal(f.requests.length, before);
    const unsupported = await fixture(t, { target: async () => { throw new Error('当前安装格式不支持自动更新'); } });
    await unsupported.updater.check(); assert.equal(unsupported.updater.state().supported, false); assert.equal(unsupported.requests.length, 0);
});
test('native hardware selection handles Windows emulation and Rosetta independently of installed programs', async () => {
    assert.equal((await updateTarget({ platform: 'win32', machine: 'ARM64', execPath: 'C:\\Apps\\Canvas.exe' })).arch, 'arm64');
    const home = await mkdtemp(join(tmpdir(), 'canvas-target-'));
    try {
        const result = await updateTarget({ platform: 'darwin', machine: 'x86_64', execPath: join(home, 'OneYes Canvas.app/Contents/MacOS/OneYes Canvas'), command: async () => ({ stdout: '1\n' }) });
        assert.equal(result.arch, 'arm64'); assert.equal(result.format, 'zip');
        const appimage = join(home, 'app.AppImage'); await writeFile(appimage, 'fixture');
        assert.equal((await updateTarget({ platform: 'linux', machine: 'aarch64', env: { APPIMAGE: appimage } })).format, 'AppImage');
        assert.equal((await updateTarget({ platform: 'linux', machine: 'x86_64', env: {}, execPath: appimage, command: async (bin) => { if (bin === 'dpkg-query') throw Error(); return { stdout: 'oneyes-canvas' }; } })).format, 'rpm');
    } finally { await rm(home, { recursive: true, force: true }); }
});
test('installer plans use quoted argument arrays, verify macOS identity and retain original until successful startup', async t => {
    const root = await mkdtemp(join(tmpdir(), 'canvas-plan-')); t.after(() => rm(root, { recursive: true, force: true }));
    const plan = { ...target, root, folder: root, file: join(root, 'setup.exe'), version: '0.21.0', sha256: 'a'.repeat(64) }, starts = [];
    const apply = await prepareInstall(plan, { parentPid: 123, start: async (...args) => starts.push(args) });
    await apply(); assert.ok(starts[0][0].endsWith('\\WindowsPowerShell\\v1.0\\powershell.exe'));assert.deepEqual(starts[0][2],{cwd:root,ready:true});
    assert.deepEqual(JSON.parse(await readFile(join(root, 'install-plan.json'), 'utf8')).destination, target.destination);
    assert.equal(JSON.parse(await readFile(join(root, 'install-plan.json'), 'utf8')).sha256,plan.sha256);
    assert.ok(starts[0][1].includes('-STA'));
    assert.equal(JSON.parse(await readFile(join(root, 'install-plan.json'), 'utf8')).ack, join(root, 'installed-0.21.0.ok'));
    await access(JSON.parse(await readFile(join(root, 'install-plan.json'), 'utf8')).icon);
    const mac = { ...plan, platform: 'darwin', format: 'zip', destination: join(root, 'OneYes Canvas.app'), executable: join(root, 'OneYes Canvas.app/Contents/MacOS/OneYes Canvas') };
    await assert.rejects(prepareInstall(mac, { command: async () => ({ stdout: 'other.app' }) }), /身份/);
    const script = await readFile('desktop/update-unix.sh', 'utf8'); assert.match(script, /while \[ ! -f "\$ack" \]/); assert.match(script, /mv "\$backup" "\$destination"/);
});

test('install reports real verification progress before saving, preparing and handing off to the native window', async t => {
    const states = [], payload = Buffer.alloc(256 * 1024, 7);
    const f = await fixture(t, { changed: state => states.push(state), install: async (_plan, progress) => { progress('saving'); progress('preparing'); progress('handoff'); } });
    f.setRelease(release('0.21.0', payload));
    await f.updater.check(); states.length = 0;
    await f.updater.apply();
    const verification = states.filter(state => state.phase === 'verifying');
    assert.equal(verification[0].progress, 0); assert.equal(verification.at(-1).progress, 100);
    assert.ok(verification.some(state => state.progress > 0 && state.progress < 100));
    assert.deepEqual([...new Set(states.map(state => state.phase))], ['verifying', 'preparing', 'saving', 'handoff']);
    assert.equal(states.at(-1).status, 'installing');
});

test('Windows installer failure markers explain the failed stage without raw helper output and permit retry', async t => {
    for (const [stage, message] of [['prepare', '更新助手'], ['integrity', '校验失败'], ['installer', '系统授权'], ['version', '未替换为新版本'], ['launch', '未能重新打开'], ['space', '磁盘空间不足'], ['locked', '正在使用'], ['access', '目录不可写']]) {
        const f = await fixture(t), errorFile = join(f.directory, 'ota/install-error.txt');
        await mkdir(join(f.directory, 'ota')); await writeFile(errorFile, '\ufeffwindows-' + stage + '\r\n');
        await f.updater.start(); assert.equal(f.updater.state().status, 'error'); assert.ok(f.updater.state().error.includes(message));
        assert.equal(f.requests.length, 0); await assert.rejects(access(errorFile));
        await f.updater.check(); assert.equal(f.updater.state().status, 'ready');
    }
});
test('explicit Windows re-download replaces a damaged installer and keeps diagnostics without starting installation', async t => {
    const f = await fixture(t), root = join(f.directory, 'ota');
    await f.updater.check();
    const target = join(root, '0.21.0', release().entry.file);
    await writeFile(target, 'bad bytes');
    await writeFile(join(root, 'install-error.txt'), 'windows-integrity');
    await writeFile(join(root, 'install-diagnostic.txt'), 'windows-integrity');
    f.updater.close();
    const restarted = createUpdater(f.options);
    t.after(() => restarted.close());
    await restarted.start({ redownload: true });
    assert.equal(restarted.state().status, 'ready');
    assert.deepEqual(await readFile(target), release().payload);
    assert.equal(await readFile(join(root, 'install-diagnostic.txt'), 'utf8'), 'windows-integrity');
    assert.equal(f.installs.length, 0);
    await restarted.apply();
    assert.equal(f.installs[0].currentVersion, '0.20.20');
});
test('local disk errors are actionable without leaking file paths or blaming connectivity', async t => {
    for (const [code, expected] of [['ENOSPC', /磁盘空间/], ['EACCES', /权限/], ['EPERM', /权限/], ['EBUSY', /正在使用/]]) {
        const f = await fixture(t, { install: async () => { throw Object.assign(Error('private_folder'), { code }); } });
        await f.updater.check();
        await f.updater.apply();
        assert.match(f.updater.state().error, expected);
        assert.doesNotMatch(f.updater.state().error, /private_folder|网络/);
    }
});
test('Linux AppImage helper replaces and reopens, rolls back a failed launch without deleting the installed version', { skip: process.platform !== 'linux' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'canvas-install-')); t.after(() => rm(root, { recursive: true, force: true }));
    const destination = join(root, 'OneYes Canvas.AppImage'), stage = join(root, 'new.AppImage'), ack = join(root, 'ready'), errorFile = join(root, 'error'), oldMarker = join(root, 'old-opened');
    const quote = text => "'" + text.replaceAll("'", "'\\''") + "'";
    const old = `#!/bin/sh\ntouch ${quote(oldMarker)}\n`;
    await writeFile(destination, old, { mode: 0o755 }); await writeFile(stage, `#!/bin/sh\ntouch ${quote(ack)}\n`, { mode: 0o755 });
    const run = promisify(execFile), args = ['desktop/update-unix.sh', 'AppImage', '2147483647', destination, stage, errorFile, destination, ack];
    await run('/bin/sh', args); await assert.rejects(access(destination + '.oneyes-previous')); await access(ack);
    await rm(ack); await writeFile(destination, old, { mode: 0o755 }); await writeFile(stage, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    await assert.rejects(run('/bin/sh', args)); assert.equal(await readFile(destination, 'utf8'), old); await access(errorFile);
    // The rollback intentionally reopens the original app asynchronously; wait for that fixture to finish writing before cleanup.
    while (!await access(oldMarker).then(() => true, () => false)) await new Promise(resolve => setTimeout(resolve, 10));
});

test('feed check failures remain visible with an authenticated cache, keep its installer, and only recover on valid signed metadata', async t => {
    const events = [], recovered = [];
    const { normalize } = require('../desktop/diagnostic-format.cjs');
    const f = await fixture(t);
    await f.updater.check();
    const { text, signature } = release();
    const malformed = 'null', signedMalformed = sign(null, Buffer.from(malformed), privateKey).toString('base64');
    for (const [failure, reason] of [['net','network'], ['asset','not-found'], ['invalid','invalid-data'], ['signature','integrity'], ['denied','permission']]) {
        events.length = 0; recovered.length = 0;
        let broken = true;
        const current = createUpdater({ ...f.options,
            onError: (error, stage, operation) => events.push(normalize({ component: 'update', stage, operation, error })),
            onRecovered: (stage, operation) => recovered.push(operation),
            fetcher: async url => {
                if (!broken) return new Response(url.endsWith('.sig') ? signature : text);
                if (failure === 'net') throw new Error('net::ERR_CONNECTION_RESET PRIVATE');
                if (failure === 'asset') throw Object.assign(new Error('PRIVATE'), { diagnosis: { reason: 'not-found' } });
                if (failure === 'denied') return new Response('PRIVATE', { status: 403 });
                if (failure === 'invalid') return new Response(url.endsWith('.sig') ? signedMalformed : malformed);
                return new Response(url.endsWith('.sig') ? 'PRIVATE' : text);
            },
        });
        t.after(() => current.close());
        await current.check();
        assert.equal(current.state().status, 'ready', failure);
        assert.equal(events.length, 1, failure);
        assert.equal(events[0].operation, 'update-feed');
        assert.equal(events[0].reason, reason);
        assert.equal(events[0].diagnosis.operation, 'update-feed');
        assert.equal(events[0].diagnosis.phase, 'check');
        assert.equal(events[0].diagnosis.transport, 'http');
        assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
        assert.ok(!recovered.includes('update-feed'));
        broken = false;
        await current.check();
        assert.equal(recovered.filter(operation => operation === 'update-feed').length, 1);
        assert.equal(events.length, 1);
        await current.apply();
        assert.equal(f.installs.at(-1).version, '0.21.0');
    }
});

test('actual feed resolution distinguishes a missing asset, unverifiable redirect, bad metadata and offline failure without false recovery', async t => {
    const { createReleaseFetcher } = require('../desktop/release-fetch.cjs');
    const { normalize } = require('../desktop/diagnostic-format.cjs');
    for (const [scenario, reason] of [['absent', 'not-found'], ['unsafe', 'integrity'], ['metadata', 'invalid-data'], ['offline', 'network']]) {
        const reports = [], recovered = [];
        const fetcher = createReleaseFetcher({ request: async (url) => {
            assert.ok(url.startsWith('https://api.github.com/') || url.startsWith('https://github.com/'));
            if (scenario === 'offline') throw Error('net::ERR_NAME_NOT_RESOLVED');
            if (scenario === 'metadata') return Response.json({ assets: {} });
            if (scenario === 'absent') return Response.json({ assets: [] });
            if (url.endsWith('/latest')) return Response.json({ assets: ['canvas-latest.json','canvas-latest.json.sig'].map((name, i) => ({ id: i + 1, state: 'uploaded', name })) });
            return new Response(null, { status: 302, headers: { location: 'https://PRIVATE.invalid/file' } });
        } });
        const f = await fixture(t, { fetcher,
            onError: (error, stage, operation) => reports.push(normalize({ component: 'update', stage, operation, error })),
            onRecovered: (_, op) => recovered.push(op),
        });
        await Promise.all([f.updater.check(), f.updater.check()]);
        assert.equal(f.updater.state().status, 'error');
        assert.deepEqual(reports.map(row => [row.operation, row.reason, row.diagnosis?.phase]), [['update-feed', reason, 'check']]);
        assert.doesNotMatch(JSON.stringify(reports), /PRIVATE|github|credentials|https:/i);
        assert.equal(f.installs.length, 0);
        assert.deepEqual(recovered, []);
    }
});
