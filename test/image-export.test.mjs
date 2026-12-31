import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createImageExport } from '../desktop/image-export.cjs';
import { synthetic } from './fixtures/image-range.cjs';

const root = 'oneyes-canvas://app/image-export/';
const put = (token, body, signal) => new Request(root + token, { method: 'PUT', body, signal, duplex: 'half' });

test('native save dialog is asynchronous and may cancel without any file writes or path exposure', async () => {
    let called = 0;
    const response = Promise.withResolvers();
    const service = createImageExport(async options => {
        called++;
        assert.equal(options.defaultPath, '原始图.png');
        assert.deepEqual(options.filters, [{ name: 'PNG', extensions: ['png'] }]);
        return response.promise;
    });
    for (const name of ['../file.png', 'C:\\folder\\safe.png', 'bad.exe', 'name.png\0.svg', 'image.html', 'https://example.test/img.jpg']) {
        await assert.rejects(service.select(name, 1));
    }
    await assert.rejects(service.select('原始图.png', 0));
    assert.equal(called, 0);
    const selected = service.select('原始图.png', 12);
    assert.equal(called, 1);
    response.resolve({ canceled: true });
    assert.equal(await selected, undefined);
    assert.equal((await service.request(put('unknown', 'untrusted'))).status, 404);
    await service.close();
});

test('one-shot image exports stream exact bytes, retain existing files on interruption and invalidate old selections', async t => {
    const folder = await mkdtemp(join(tmpdir(), 'canvas-export-'));
    const name = '原图 1.png', filePath = join(folder, name);
    const service = createImageExport(async () => ({ canceled: false, filePath }));
    t.after(async () => { await service.close(); await rm(folder, { force: true, recursive: true }); });
    const png = synthetic();
    await writeFile(filePath, 'keep');
    const select = () => service.select(name, png.length);
    const cleared = await select();
    service.clear();
    assert.equal((await service.request(put(cleared, png))).status, 404);
    const released = await select();
    service.release(released);
    assert.equal((await service.request(put(released, png))).status, 404);
    for (const corrupt of [png.subarray(0, 1), Buffer.concat([png, Buffer.of(1)])]) {
        const token = await select();
        assert.equal((await service.request(put(token, corrupt))).status, 500);
        assert.equal((await service.request(put(token, png))).status, 404);
    }
    const controller = new AbortController();
    const interrupted = new ReadableStream({ start(c) { c.enqueue(png.subarray(0, 1234)); } });
    const aborted = service.request(put(await select(), interrupted, controller.signal));
    controller.abort();
    assert.equal((await aborted).status, 500);
    assert.equal(await readFile(filePath, 'utf8'), 'keep');
    assert.deepEqual(await readdir(folder), [name]);
    const token = await select();
    assert.ok(!token.includes(name) && !token.includes(folder));
    assert.equal((await service.request(new Request(root + token))).status, 404);
    assert.equal((await service.request(put(token, png))).status, 204);
    assert.equal((await service.request(put(token, png))).status, 404);
    assert.deepEqual(await readFile(filePath), png);
    assert.deepEqual(await readdir(folder), [name]);
});

test('navigation during an open dialog or a mismatched destination cannot open a write ticket', async () => {
    const response = Promise.withResolvers();
    const service = createImageExport(() => response.promise);
    const choice = service.select('file.jpg', 42);
    service.clear();
    response.resolve({ filePath: join(tmpdir(), 'wrong.exe'), canceled: false });
    assert.equal(await choice, undefined);
    await assert.rejects(service.select('file.jpg', 42));
    await service.close();
});
