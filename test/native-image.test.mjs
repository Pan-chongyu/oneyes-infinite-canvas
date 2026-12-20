import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspace } from '../desktop/workspace.cjs';

const folder = fileURLToPath(new URL('../desktop/media-bin/', import.meta.url));
const binary = name => join(folder, name + (process.platform === 'win32' ? '.exe' : ''));
const native = existsSync(binary('oneyes-upscale')) && existsSync(binary('ffmpeg')) ? test : test.skip;
const exec = promisify(execFile);
const ref = { store: 'image', key: 'image:synthetic' };
const origin = 'oneyes-canvas://app/workspace/';
async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-preview-'));
    let lib = createWorkspace(directory);
    t.after(async () => { await lib.close(); await rm(directory, { recursive: true, force: true }); });
    return {
        directory, cache: join(directory, 'previews'), get lib() { return lib; },
        async restart(custom) { await lib.close(); lib = createWorkspace(directory, custom); },
        async image(size, codec = 'png') {
            const result = await exec(binary('ffmpeg'), ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=' + size + ',format=rgba',
                '-frames:v', '1', '-c:v', codec, '-f', 'image2pipe', 'pipe:1'], { windowsHide: true, encoding: 'buffer' });
            return result.stdout;
        },
        async save(data) {
            const token = await lib.call('write', { ...ref, bytes: data.length, mime: 'application/octet-stream' });
            assert.equal((await lib.request(new Request(origin + token, { method: 'PUT', body: data }))).status, 204);
        },
        async inspect(data, signal) {
            const token = await lib.call('inspectImage');
            return lib.request(new Request(origin + token, { method: 'PUT', body: data, signal }));
        },
        async preview(token) {
            return lib.request(new Request(origin + (token || await lib.call('previewImage', ref))));
        },
    };
}

native('desktop decodes by bytes, rejects invalid originals safely and consumes only single-use tickets', async t => {
    const f = await fixture(t);
    for (const format of ['png', 'mjpeg', 'libwebp']) {
        const data = await f.image('114x62', format);
        const response = await f.inspect(data);
        assert.equal(response.status, 200, format);
        assert.deepEqual(await response.json(), { width: 114, height: 62 });
    }
    const bad = await f.inspect(Buffer.from('not-an-image'));
    assert.equal(bad.status, 422);
    assert.equal(await bad.text(), '');
    const small = await f.image('8x10');
    await f.save(small);
    const ticket = await f.lib.call('previewImage', ref);
    assert.equal((await f.preview(ticket)).status, 204);
    assert.equal((await f.preview(ticket)).status, 404);
    await assert.rejects(f.lib.call('previewImage', { ...ref, store: 'media' }));
    const controller = new AbortController();
    controller.abort();
    assert.equal((await f.inspect(small, controller.signal)).status, 422);
});

native('previews follow the original UUID through restart, replacement, stale reads and deletion', async t => {
    const f = await fixture(t);
    const wide = await f.image('1536x768');
    await f.save(wide);
    const response = await f.preview();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/webp');
    const cached = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(await (await f.inspect(cached)).json(), { width: 768, height: 384 });
    assert.equal((await readdir(f.cache)).length, 1);
    await f.restart(join(f.directory, 'no-engine'));
    assert.deepEqual(Buffer.from(await (await f.preview()).arrayBuffer()), cached);
    const stale = await f.lib.call('previewImage', ref);
    const tall = await f.image('512x1024');
    await f.save(tall);
    assert.equal((await f.preview(stale)).status, 422);
    assert.deepEqual(await readdir(f.cache), []);
    assert.equal((await f.preview()).status, 422);
    await f.restart();
    const result = Buffer.from(await (await f.preview()).arrayBuffer());
    assert.deepEqual(await (await f.inspect(result)).json(), { width: 384, height: 768 });
    const item = await f.lib.call('read', ref);
    assert.deepEqual(Buffer.from(await (await f.lib.request(new Request(origin + item.token))).arrayBuffer()), tall);
    await f.lib.call('remove', ref);
    assert.deepEqual(await readdir(f.cache), []);
    assert.equal(await f.lib.call('previewImage', ref), null);
});

native('a corrupted preview is rebuilt and a corrupt original is never accepted as its replacement', async t => {
    const f = await fixture(t);
    const source = await f.image('1440x900');
    await f.save(source);
    const first = Buffer.from(await (await f.preview()).arrayBuffer());
    const [name] = await readdir(f.cache);
    await writeFile(join(f.cache, name), 'RIFF-bad');
    assert.deepEqual(Buffer.from(await (await f.preview()).arrayBuffer()), first);
    const [id] = await readdir(join(f.directory, 'originals'));
    await writeFile(join(f.directory, 'originals', id), Buffer.alloc(source.length));
    await writeFile(join(f.cache, name), 'bad');
    assert.equal((await f.preview()).status, 422);
});

native('startup discards only interrupted preview writes, never a neighbouring file', async t => {
    const f = await fixture(t);
    await f.save(await f.image('32x20'));
    assert.equal((await f.preview()).status, 204);
    const before = await readdir(f.cache);
    await writeFile(join(f.cache, '12345678-1234-4321-8080-112233445566.part'), 'partial');
    await writeFile(join(f.cache, 'user.part'), 'preserved');
    await f.restart();
    await f.lib.call('stats');
    assert.deepEqual((await readdir(f.cache)).sort(), [...before, 'user.part'].sort());
});

native('native edits read verified bytes once, preserve originals across restart and reject replaced tickets', async t => {
    const f = await fixture(t);
    const data = await f.image('116x62');
    await f.save(data);
    const tokenFor = edit => f.lib.call('editImage', { ...ref, edit });
    const get = token => f.lib.request(new Request(origin + token));
    const crop = { kind: 'crop', x: 0.25, y: 0, width: 0.5, height: 1 };
    const split = { kind: 'split', columns: 2, rows: 2, verticalLines: [0.25], horizontalLines: [0.5] };
    const ticket = await tokenFor(split);
    const response = await get(ticket);
    assert.equal(response.status, 200);
    assert.equal((await get(ticket)).status, 404);
    const bytes = Buffer.from(await response.arrayBuffer());
    let offset = 0;
    for (const width of [29, 87, 29, 87]) {
        const length = Number(bytes.readBigUInt64BE(offset));
        offset += 8;
        const png = bytes.subarray(offset, offset + length);
        assert.deepEqual(await (await f.inspect(png)).json(), { width, height: 31 });
        offset += length;
    }
    assert.equal(offset, bytes.length);
    await f.restart();
    const result = Buffer.from(await (await get(await tokenFor(crop))).arrayBuffer());
    assert.equal(Number(result.readBigUInt64BE()), result.length - 8);
    assert.deepEqual(await (await f.inspect(result.subarray(8))).json(), { width: 58, height: 62 });
    const stored = await f.lib.call('read', ref);
    assert.deepEqual(Buffer.from(await (await get(stored.token)).arrayBuffer()), data);
    const stale = await tokenFor(crop);
    await f.save(await f.image('22x18'));
    assert.equal((await get(stale)).status, 409);
    for (const invalid of [{ ...crop, width: Infinity }, { ...split, verticalLines: ['0.5'] }, { kind: 'other' }, { kind: 'reference', format: 'jpeg' }])
        await assert.rejects(tokenFor(invalid));
    await assert.rejects(f.lib.call('editImage', { ...ref, store: 'media', edit: crop }));
});

native('native reference files use the actual encoding, EXIF orientation and omit camera metadata', async t => {
    const f = await fixture(t);
    const jpeg = await f.image('116x62', 'mjpeg');
    const exif = Buffer.from([255,225,0,34,69,120,105,102,0,0,73,73,42,0,8,0,0,0,1,0,18,1,3,0,1,0,0,0,6,0,0,0,0,0,0,0,255,226,0,10,77,80,70,0,0,0,0,0]);
    const source = Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
    await f.save(source);
    for (const format of ['webp', 'png']) {
        const edit = { kind: 'reference', format };
        const stored = await f.lib.call('editImage', { ...ref, edit });
        const direct = await f.lib.call('editImage', { store: 'image', edit });
        const result = await f.lib.request(new Request(origin + stored));
        assert.equal(result.headers.get('content-type'), 'image/' + format);
        const data = Buffer.from(await result.arrayBuffer());
        const response = await f.lib.request(new Request(origin + direct, { method: 'PUT', body: source }));
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), data);
        assert.deepEqual(await (await f.inspect(data)).json(), { width: 62, height: 116 });
        if (format === 'webp') assert.equal(data.toString('ascii', 12, 16), 'VP8L');
        assert.equal(data.includes(Buffer.from('Exif')), false);
    }
    const edit = { kind: 'reference', format: 'png' };
    const put = async body => f.lib.request(new Request(origin + await f.lib.call('editImage', { store: 'image', edit }), { method: 'PUT', body }));
    assert.equal((await put('not-a-picture')).status, 422);
    const token = await f.lib.call('editImage', { store: 'image', edit });
    const request = new Request(origin + token, { method: 'PUT', duplex: 'half', body: new ReadableStream({ start(c) { c.enqueue(source); } }) });
    const pending = f.lib.request(request);
    await f.lib.call('release', { token });
    assert.equal((await pending).status, 422);
    assert.equal((await put(source)).status, 200);
});
