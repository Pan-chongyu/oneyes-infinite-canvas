import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm, readdir, writeFile, readFile, rename } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createWorkspace } from '../desktop/workspace.cjs';

const origin = 'oneyes-canvas://app/workspace/';
const project = (id, title = id) => JSON.stringify({ id, title, nodes: [
    { id: 'ref', metadata: { storageKey: 'image:a' } },
    { id: 'config', metadata: { composerContent: '@[node:ref]', references: ['image:a'], imageTaskId: 'simulated' } },
], connections: [{ fromNodeId: 'ref', toNodeId: 'config' }] });
async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'canvas-library-本机 '));
    let workspace = createWorkspace(root);
    t.after(async () => {
        await workspace?.close();
        await rm(root, { recursive: true, force: true });
    });
    return {
        root, get lib() { return workspace; },
        async restart(change) {
            await workspace.close();
            workspace = null;
            await change?.(root);
            workspace = createWorkspace(root);
        },
    };
}
async function put(lib, ref, data, args = {}) {
    const token = await lib.call('write', { ...ref, bytes: Buffer.byteLength(data), mime: 'application/octet-stream', ...args });
    return lib.request(new Request(origin + token, { method: 'PUT', body: data }));
}
async function get(lib, ref) {
    const entry = await lib.call('read', ref);
    const response = await lib.request(new Request(origin + entry.token));
    assert.equal(response.status, 200);
    return response.text();
}
test('project transactions preserve order, references and tombstones, and reject stale writers', async t => {
    const f = await fixture(t);
    assert.equal(await f.lib.call('load'), null);
    const initial = await f.lib.call('commit', { revision: null, order: ['a', 'b'], documents: [project('a'), project('b')], deleted: '[]' });
    const changed = await f.lib.call('commit', { revision: initial.revision, documents: [project('a', '新版')] });
    assert.equal(changed.changed, 1);
    await assert.rejects(f.lib.call('commit', { revision: initial.revision, documents: [project('b', 'stale')] }));
    await assert.rejects(f.lib.call('commit', { revision: changed.revision, documents: [project('b', 'rollback'), '{'] }));
    await f.restart();
    const saved = await f.lib.call('load');
    assert.deepEqual(saved.documents, [project('a', '新版'), project('b')]);
    assert.equal(saved.revision, changed.revision);
    const deleted = JSON.stringify([{ id: 'a', deletedAt: '2026-12-19T00:00:00Z' }]);
    await f.lib.call('commit', { revision: saved.revision, documents: [], order: ['b'], deleted });
    await f.restart();
    assert.deepEqual((await f.lib.call('load')).documents, [project('b')]);
    assert.equal((await f.lib.call('load')).deleted, deleted);
});
test('file storage keeps bytes on interrupted replacement, isolates stores and prevents stale re-import', async t => {
    const f = await fixture(t);
    const ref = { key: 'image:../素材/a', store: 'image' };
    const media = { ...ref, store: 'media' };
    assert.equal((await put(f.lib, ref, 'original')).status, 204);
    assert.equal((await put(f.lib, media, 'video')).status, 204);
    assert.equal((await put(f.lib, ref, 'partial', { bytes: 20 })).status, 500);
    assert.equal((await put(f.lib, ref, 'legacy', { adopt: true })).status, 409);
    await f.restart();
    assert.equal(await get(f.lib, ref), 'original');
    assert.equal(await get(f.lib, media), 'video');
    assert.equal((await put(f.lib, ref, 'new')).status, 204);
    assert.equal(await get(f.lib, ref), 'new');
    await f.lib.call('remove', ref);
    await f.restart();
    assert.deepEqual(await f.lib.call('read', ref), { deleted: true });
    assert.equal((await put(f.lib, ref, 'stale', { adopt: true })).status, 409);
    assert.deepEqual(await f.lib.call('stats'), { projects: 0, files: 1, bytes: 5 });
    assert.equal((await readdir(join(f.root, 'originals'))).length, 1);
});
test('private transfer tickets are single use, method bound and cannot open arbitrary paths', async t => {
    const { lib } = await fixture(t);
    const ref = { store: 'image', key: 'not-a-path' };
    await assert.rejects(lib.call('link', ref));
    await assert.rejects(lib.call('write', { ...ref, store: '../', bytes: 1, mime: 'image/png' }));
    const token = await lib.call('write', { ...ref, bytes: 1, mime: 'image/png' });
    assert.equal((await lib.request(new Request(origin + token))).status, 404);
    const send = () => lib.request(new Request(origin + token, { method: 'PUT', body: 'x' }));
    assert.equal((await send()).status, 204);
    assert.equal((await send()).status, 404);
    const meta = await lib.call('read', ref);
    lib.clearTickets();
    assert.equal((await lib.request(new Request(origin + meta.token))).status, 404);
    assert.equal((await lib.request(new Request(origin + '../library.sqlite'))).status, 404);
    assert.equal(Object.hasOwn(meta, 'file'), false);
});
test('losing the SQLite index cannot turn an existing library into a blank project or erase originals', async t => {
    const f = await fixture(t);
    await put(f.lib, { store: 'image', key: 'image:a' }, 'preserved');
    await f.restart(root => rename(join(root, 'library.sqlite'), join(root, 'index.backup')));
    await assert.rejects(f.lib.call('load'));
    await assert.rejects(f.lib.call('commit', { revision: null, order: [], documents: [], deleted: '[]' }));
    const folder = join(f.root, 'originals');
    const [file] = await readdir(folder);
    assert.equal(await readFile(join(folder, file), 'utf8'), 'preserved');
});
test('same-size corruption and unknown schemas are rejected without resetting existing data', async t => {
    const f = await fixture(t);
    const ref = { store: 'media', key: 'audio:a' };
    await put(f.lib, ref, 'abcd');
    const folder = join(f.root, 'originals');
    const [file] = await readdir(folder);
    await writeFile(join(folder, file), 'dcba');
    await assert.rejects(get(f.lib, ref));
    await f.restart(root => {
        const db = new DatabaseSync(join(root, 'library.sqlite'));
        db.exec('PRAGMA user_version=99');
        db.close();
    });
    await assert.rejects(f.lib.call('load'));
    assert.equal(await readFile(join(folder, file), 'utf8'), 'dcba');
});
