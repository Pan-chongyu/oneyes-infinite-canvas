const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { createReadStream, createWriteStream } = require('node:fs');
const { join } = require('node:path');
const { Readable, Transform, Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { hashPattern } = require('./collaboration-wire.cjs');

const digest = async path => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
};

function createRoomAssets({ directory, peers, send, changed, report }) {
    const incoming = new Map(), waiting = new Map(), active = new Map(), verified = new Map();
    let closed = false, ready, scanning, dirty = false, manifests;
    const ensure = () => ready ||= fs.mkdir(directory, { mode: 0o700, recursive: true }).then(async () => {
        const files = await fs.readdir(directory);
        await Promise.all(files.filter(name => /^[a-f0-9-]+\.part$/.test(name)).map(name => fs.rm(join(directory, name), { force: true })));
    }).catch(error => { ready = undefined; throw error; });
    const pathFor = hash => join(directory, hash);
    const locate = async hash => {
        try {
            const path = pathFor(hash), info = await fs.stat(path);
            if (!info.isFile()) return;
            const record = verified.get(hash);
            if (record?.size === info.size && record.mtimeMs === info.mtimeMs) return info;
            if (await digest(path) !== hash) return;
            verified.set(hash, info);
            return info;
        }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    };
    async function publish(temp, hash) {
        if (closed) throw Error('协作素材传输已停止');
        try { await fs.link(temp, pathFor(hash)); }
        catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (await digest(pathFor(hash)) !== hash) await fs.rename(temp, pathFor(hash));
        }
        verified.set(hash, await fs.stat(pathFor(hash)));
        await fs.rm(temp, { force: true });
    }
    const transfer = (peer, value) => {
        const operation = (peer.outboundMedia || Promise.resolve()).then(async () => {
            const hash = value.hash, requestId = value.requestId, file = await locate(hash);
            if (!file) return send(peer, { type: 'asset-missing', hash, requestId });
            await send(peer, { type: 'asset-start', hash, requestId, size: file.size });
            for await (const chunk of createReadStream(pathFor(hash), { highWaterMark: 256 * 1024 })) {
                await send(peer, { type: 'asset-chunk', hash, requestId, data: chunk.toString('base64') });
            }
            await send(peer, { type: 'asset-end', hash, requestId });
        });
        peer.outboundMedia = operation.catch(() => {});
        return operation;
    };
    async function receive(peer, value) {
        const hash = value.hash;
        if (typeof hash !== 'string' || !hashPattern.test(hash)) throw Error('无效素材标识');
        if (value.type === 'asset-get') return transfer(peer, value);
        const waiter = waiting.get(hash);
        if (!waiter || waiter.peer !== peer || waiter.requestId !== value.requestId) return;
        if (value.type === 'asset-missing') { waiter.resolve(false); return; }
        if (value.type === 'asset-start') {
            if (!Number.isSafeInteger(value.size) || value.size < 0 || incoming.has(peer)) throw Error('无效素材清单');
            await ensure();
            const path = join(directory, crypto.randomUUID() + '.part');
            const handle = await fs.open(path, 'wx', 0o600);
            if (closed || waiting.get(hash) !== waiter) {
                await handle.close(); await fs.rm(path, { force: true }); return;
            }
            incoming.set(peer, { hash, size: value.size, written: 0, path, handle, digest: crypto.createHash('sha256') });
            return;
        }
        const entry = incoming.get(peer);
        if (!entry || entry.hash !== hash) throw Error('素材传输顺序无效');
        if (value.type === 'asset-chunk') {
            const chunk = Buffer.from(value.data, 'base64');
            entry.written += chunk.length;
            if (entry.written > entry.size) throw Error('素材长度无效');
            await entry.handle.writeFile(chunk); entry.digest.update(chunk);
            return;
        }
        if (value.type !== 'asset-end') throw Error('不支持的素材消息');
        incoming.delete(peer);
        try {
            await entry.handle.close();
            if (entry.written !== entry.size || entry.digest.digest('hex') !== hash) throw Error('素材校验失败');
            if (waiting.get(hash) !== waiter) return;
            await publish(entry.path, hash);
            waiter.resolve(true); changed(hash);
        } finally {
            await fs.rm(entry.path, { force: true });
        }
    }
    async function disconnect(peer) {
        for (const waiter of waiting.values()) if (waiter.peer === peer) waiter.resolve(false);
        const entry = incoming.get(peer);
        incoming.delete(peer);
        if (entry) {
            await entry.handle.close().catch(() => {});
            await fs.rm(entry.path, { force: true });
        }
    }
    function obtain(hash) {
        if (active.has(hash)) return active.get(hash);
        const result = (async () => {
            if (await locate(hash)) return true;
            for (const peer of peers()) {
                if (closed) return false;
                let resolve;
                const done = new Promise(finish => { resolve = finish; });
                const waiter = { peer, resolve, requestId: crypto.randomUUID() };
                waiting.set(hash, waiter);
                try {
                    await send(peer, { type: 'asset-get', hash, requestId: waiter.requestId });
                    if (await done) return true;
                } catch { /* Try another authenticated member. */ }
                finally { if (waiting.get(hash) === waiter) waiting.delete(hash); }
            }
            return false;
        })().finally(() => active.delete(hash));
        active.set(hash, result);
        return result;
    }
    function prefetch(map) {
        manifests = map; dirty = true;
        if (closed || scanning || !peers().length) return;
        scanning = (async () => {
            do {
                dirty = false;
                const hashes = new Set(Array.from(manifests.values(), item => item?.hash).filter(hash => typeof hash === 'string' && hashPattern.test(hash)));
                for (const hash of hashes) {
                    if (closed || !peers().length) return;
                    await obtain(hash);
                }
            } while (dirty);
        })().catch(report).finally(() => { scanning = undefined; });
    }
    async function write(request, expected) {
        await ensure();
        const temp = join(directory, crypto.randomUUID() + '.part'), digest = crypto.createHash('sha256');
        let bytes = 0;
        try {
            if (request.body) await pipeline(Readable.fromWeb(request.body), new Transform({
                transform(chunk, _encoding, done) { digest.update(chunk); bytes += chunk.length; done(null, chunk); },
            }), createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
            else await fs.writeFile(temp, Buffer.alloc(0), { flag: 'wx', mode: 0o600 });
            const hash = digest.digest('hex');
            if (expected && hash !== expected) throw Error('素材内容校验失败');
            await publish(temp, hash);
            return expected ? new Response(null, { status: 204 }) : Response.json({ hash, bytes, mime: request.headers.get('content-type') || 'application/octet-stream' });
        } finally {
            await fs.rm(temp, { force: true });
        }
    }
    return {
        receive, disconnect, prefetch,
        async request(request) {
            if (closed) return new Response(null, { status: 409 });
            const pathname = new URL(request.url).pathname;
            if (request.method === 'POST' && pathname === '/collaboration/hash') {
                const digest = crypto.createHash('sha256'); let bytes = 0;
                if (request.body) await pipeline(Readable.fromWeb(request.body), new Writable({
                    write(chunk, _encoding, done) { digest.update(chunk); bytes += chunk.length; done(); },
                }));
                return Response.json({ hash: digest.digest('hex'), bytes });
            }
            const match = /^\/collaboration\/assets\/(new|[a-f0-9]{64})$/.exec(pathname);
            if (!match) return new Response(null, { status: 400 });
            const hash = match[1];
            if (request.method === 'PUT') return write(request, hash === 'new' ? undefined : hash);
            if (hash === 'new') return new Response(null, { status: 400 });
            if (request.method === 'HEAD') return new Response(null, { status: await locate(hash) ? 200 : 404 });
            if (request.method !== 'GET') return new Response(null, { status: 405 });
            if (!await obtain(hash) || closed) return new Response(null, { status: 404 });
            return new Response(Readable.toWeb(createReadStream(pathFor(hash))), { headers: { 'content-type': 'application/octet-stream' } });
        },
        async close() {
            closed = true;
            for (const waiter of waiting.values()) waiter.resolve(false);
            await Promise.allSettled([...incoming.keys()].map(disconnect));
            await scanning;
        },
    };
}

module.exports = { createRoomAssets };
