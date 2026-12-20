const { Worker } = require('node:worker_threads');
const { createHash, randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { open, mkdir, rename, unlink, readdir, lstat } = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { createStillImages, editArguments } = require('./still-image.cjs');

const root = 'oneyes-canvas://app/workspace/';
const problem = () => Error('本机项目库读写失败，请检查磁盘空间和文件权限。');
const filename = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function createWorkspace(directory, binaries = join(__dirname, 'media-bin'), savedVideo) {
    const originals = join(directory, 'originals');
    const waiting = new Map(), tickets = new Map(), writing = new Set();
    const images = createStillImages({ directory, binaries, current: item => query('original', { store: 'image', key: item.key }) });
    const workerFile = join(__dirname.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2'), 'workspace-db.cjs');
    const worker = new Worker(workerFile, { workerData: { canvasLibrary: directory } });
    let ended = false, closing = false;
    function failed() {
        ended = true;
        for (const pending of waiting.values()) pending.reject(problem());
        waiting.clear();
    }
    worker.on('error', failed);
    worker.on('exit', failed);
    worker.on('message', ({ id, result, error }) => {
        const pending = waiting.get(id);
        if (!pending) return;
        waiting.delete(id);
        if (error) pending.reject(problem());
        else pending.resolve(result);
    });
    function query(op, args) {
        return new Promise((resolve, reject) => {
            if (ended) return reject(problem());
            const id = randomUUID();
            waiting.set(id, { resolve, reject });
            try { worker.postMessage({ op, args, id }); }
            catch { waiting.delete(id); reject(problem()); }
        });
    }
    const ready = (async () => {
        await mkdir(originals, { recursive: true, mode: 0o700 });
        if (!(await lstat(originals)).isDirectory()) throw problem();
        await query('stats');
        await images.cleanup(filename);
        for (const name of await readdir(originals)) {
            if (name.endsWith('.part') && filename.test(name.slice(0, -5)))
                await unlink(join(originals, name)).catch(() => {});
        }
    })();
    ready.catch(() => {});
    async function discard(file) {
        if (file && filename.test(file)) {
            await images.discard(file);
            await unlink(join(originals, file)).catch(() => {});
        }
    }
    function issue(data) {
        const token = randomUUID();
        tickets.set(token, data);
        return token;
    }
    async function call(op, args = {}) {
        if (closing) throw problem();
        try {
            await ready;
            if (op === 'load' || op === 'stats') return await query(op);
            if (op === 'commit') return await query(op, args);
            if (op === 'release') {
                images.cancel(args.token);
                return tickets.delete(args.token);
            }
            if (op === 'editImage' && args.store === 'image' && args.key === undefined)
                return issue({ method: 'PUT', image: 'edit', edit: editArguments(args.edit) });
            if (op === 'inspectImage') return issue({ method: 'PUT', image: 'inspect' });
            const { store, key } = args;
            if (store !== 'image' && store !== 'media') throw problem();
            if (op === 'keys') return await query('keys', { store });
            if (typeof key !== 'string' || !key || key.includes('\0')) throw problem();
            const ref = { store, key };
            if (op === 'remove') {
                await discard(await query('remove', ref));
                return;
            }
            if (op === 'editImage' && store === 'image') {
                const edit = editArguments(args.edit);
                const item = await query('original', ref);
                if (!item) return null;
                if (!item.file || !filename.test(item.file)) throw problem();
                return issue({ method: 'GET', item, image: 'edit', edit });
            }
            if (op === 'previewImage' && store === 'image') {
                const item = await query('original', ref);
                if (!item?.file || !filename.test(item.file)) return null;
                return issue({ method: 'GET', item, image: 'preview' });
            }
            if (op === 'read') {
                const item = await query('original', ref);
                if (!item) return null;
                if (!item.file) return { deleted: true };
                if (!filename.test(item.file)) throw problem();
                return { token: issue({ method: 'GET', item }), mime: item.mime, bytes: item.bytes, digest: item.digest };
            }
            if (op === 'write') {
                const { bytes, mime, adopt } = args;
                if (!Number.isSafeInteger(bytes) || bytes < 0 || typeof mime !== 'string' || /[^\x20-\x7e]/.test(mime)) throw problem();
                return issue({ method: 'PUT', item: { ...ref, bytes, mime, adopt: adopt === true } });
            }
            throw problem();
        } catch { throw problem(); }
    }
    async function stage(item, { body, signal }) {
        const file = randomUUID(), path = join(originals, file), temporary = path + '.part';
        const hash = createHash('sha256');
        let bytes = 0;
        try {
            const handle = await open(temporary, 'wx', 0o600);
            try {
                if (body) for await (const chunk of body) {
                    signal.throwIfAborted();
                    bytes += chunk.byteLength;
                    if (bytes > item.bytes) throw problem();
                    hash.update(chunk);
                    await handle.writeFile(chunk);
                }
                if (bytes !== item.bytes || signal.aborted) throw problem();
                await handle.sync();
            } finally { await handle.close(); }
            const digest = hash.digest('hex');
            const check = createHash('sha256');
            for await (const chunk of createReadStream(temporary, { signal })) check.update(chunk);
            if (check.digest('hex') !== digest || signal.aborted) throw problem();
            return { ...item, file, digest };
        } catch (error) { await unlink(temporary).catch(() => {}); throw error; }
    }
    async function save(item, request) {
        const staged = await stage(item, request);
        const { file } = staged, path = join(originals, file), temporary = path + '.part';
        try {
            await rename(temporary, path);
            // An interrupted commit can be ambiguous. Never remove a final file
            // unless the index confirms it is no longer the current original.
            const result = await query('link', staged);
            if (result.conflict) {
                await discard(file);
                return new Response(null, { status: 409 });
            }
            await discard(result.replaced);
            return new Response(null, { status: 204 });
        } finally { await unlink(temporary).catch(() => {}); }
    }
    // Internal consumers never receive a filename from the renderer. Verify the
    // same immutable revision again at EOF before a job can use it.
    async function describe({ store, key }) {
        if (closing || !['image', 'media'].includes(store) || typeof key !== 'string' || !key || key.includes('\0')) throw problem();
        await ready;
        const item = await query('original', { store, key });
        if (!item && store === 'media' && /^video-job:[a-f0-9-]{36}$/.test(key) && savedVideo) {
            const video = await savedVideo(key.slice(10));
            if (video) return { ...video, store, key };
        }
        if (!item) return null;
        if (!item.file) return { deleted: true };
        if (!filename.test(item.file)) throw problem();
        return item;
    }
    async function original(ref, signal) {
        const item = await describe(ref);
        if (!item) return null;
        if (item.deleted || ref.digest !== undefined && ref.digest !== item.digest) throw problem();
        return verifiedStream(item, signal, true);
    }
    async function metadata(ref) {
        const item = await describe(ref);
        if (!item || item.deleted) return null;
        return { size: item.bytes, type: item.mime, digest: item.digest };
    }
    async function importFiles(files, openEntry, signal) {
        if (closing) throw problem();
        await ready;
        const inputs = new Map();
        for (const { storageKey: key, bytes, mimeType: mime } of files) {
            if (!/^(image|video|audio|file|video-reference|audio-reference|video-job):.+/.test(key) || key.includes('\0') ||
                typeof mime !== 'string' || !mime || /[^\x20-\x7e]/.test(mime) || !Number.isSafeInteger(bytes) || bytes < 0) throw problem();
            const store = key.startsWith('image:') ? 'image' : 'media';
            const old = inputs.get(key);
            if (old && (old.mime !== mime || old.bytes !== bytes)) throw problem();
            if (!old) inputs.set(key, { store, key, mime, bytes, previous: (await query('original', { store, key }))?.file });
        }
        const pending = new Map(), staged = [];
        let submitted = false;
        try {
            for (const { storageKey, path } of files) {
                signal.throwIfAborted();
                const entry = await stage(inputs.get(storageKey), { body: await openEntry(path), signal });
                staged.push(entry);
                const other = pending.get(storageKey);
                if (other && other.digest !== entry.digest) throw problem();
                if (!other) pending.set(storageKey, entry);
            }
            for (const { file } of pending.values()) {
                signal.throwIfAborted();
                const dest = join(originals, file);
                await rename(dest + '.part', dest);
            }
            signal.throwIfAborted();
            submitted = true;
            const result = await query('linkPackage', [...pending.values()]);
            if (result.conflict) { submitted = false; throw problem(); }
            for (const item of pending.values()) await discard(item.previous);
        } finally {
            for (const { file } of staged) {
                await unlink(join(originals, file + '.part')).catch(() => {});
                if (!submitted) await discard(file);
            }
        }
    }
    async function verifiedStream(item, signal, requireCurrent = false) {
        signal?.throwIfAborted();
        const path = item.video ?? join(originals, item.file);
        const info = await lstat(path);
        if (!info.isFile() || info.size !== item.bytes) throw problem();
        const digest = createHash('sha256');
        // Hold the last chunk until verified. A transport that turns errors
        // into EOF cannot pass a full but corrupt file to the renderer.
        let tail;
        const stream = new Transform({
            transform(chunk, _, done) {
                digest.update(chunk);
                const previous = tail;
                tail = chunk;
                done(null, previous);
            },
            flush(done) {
                if (digest.digest('hex') !== item.digest) return done(problem());
                if (!requireCurrent) return done(null, tail);
                describe(item).then(
                    current => current?.file === item.file && current.digest === item.digest
                        ? done(null, tail) : done(problem()), () => done(problem()));
            },
        });
        const original = createReadStream(path, { signal });
        original.on('error', () => stream.destroy(problem()));
        stream.on('close', () => original.destroy());
        original.pipe(stream);
        return stream;
    }
    async function request(request) {
        const token = request.url.startsWith(root) ? request.url.slice(root.length) : '';
        const ticket = tickets.get(token);
        if (closing || !ticket || request.method !== ticket.method) return new Response(null, { status: 404 });
        tickets.delete(token);
        const { item } = ticket;
        try {
            if (ticket.image) return await images.request({ ...ticket, token }, request);
            if (ticket.method === 'PUT') {
                const task = save(item, request);
                writing.add(task);
                try { return await task; } finally { writing.delete(task); }
            }
            const stream = await verifiedStream(item);
            return new Response(Readable.toWeb(stream), { headers: {
                'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment',
            } });
        } catch { return new Response(null, { status: 500 }); }
    }
    async function close() {
        closing = true;
        tickets.clear();
        await Promise.allSettled([ready, images.clear(), ...writing]);
        if (!ended) await query('close').catch(() => {});
        await worker.terminate();
    }
    return { call, request, original, metadata, importFiles, close, clearTickets() { tickets.clear(); void images.clear(); } };
}
// The existing debounce may still own edits when the user quits from the tray.
// Wait only for the renderer's local save and avoid triggering a remote sync.
async function flushWorkspace(win) {
    const contents = win?.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed() || !contents.getURL().startsWith('oneyes-canvas://app/')) return;
    const saved = await contents.executeJavaScript(`(async () => {
        const tasks = [];
        window.dispatchEvent(new CustomEvent("canvas-library-flush", { detail: tasks }));
        try { await Promise.all(tasks); return true; } catch { return false; }
    })()`);
    if (!saved) throw Object.assign(problem(), { code: 'LIBRARY_SAVE_FAILED' });
}
module.exports = { createWorkspace, flushWorkspace };
