// Main-process ZIP transport. Opaque handles only. No archive-supplied name is
// ever used as a filesystem path, even for a temporary file.
const { randomUUID } = require('node:crypto');
const { createReadStream, createWriteStream } = require('node:fs');
const { mkdir, rm, rename, unlink, lstat, readdir } = require('node:fs/promises');
const { join, dirname, extname } = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { once } = require('node:events');
const { crc32 } = require('node:zlib');
const yauzl = require('yauzl');
const yazl = require('yazl');

const invalid = () => Error('文件包不完整、格式无效或原件已变更');
const check = value => { if (!value) throw invalid(); };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const validBytes = n => Number.isSafeInteger(n) && n >= 0;

function validateName(name) {
    check(typeof name === 'string' && !/\\|^[A-Za-z]:|[\0-\x1f\x7f]|%(?:2e|2f|5c)/i.test(name));
    check(name.split('/').every(part => part && part !== '.' && part !== '..'));
}

async function* checkedEntry(job, name) {
    const entry = job.entries.get(name);
    check(entry);
    const stream = await job.zip.openReadStreamPromise(entry);
    let size = 0, checksum = 0;
    for await (const chunk of stream) {
        job.signal.throwIfAborted();
        size += chunk.length;
        check(size <= entry.uncompressedSize);
        checksum = crc32(chunk, checksum);
        yield chunk;
    }
    check(size === entry.uncompressedSize && checksum === entry.crc32);
}

async function inspect(job, manifest) {
    check(['projects.json', 'assets.json'].includes(manifest) && !job.zip && job.uploads.has(0));
    const zip = job.zip = await yauzl.openPromise(job.uploads.get(0).path, { strictFileNames: true, autoClose: false });
    const names = new Set(), entries = job.entries = new Map();
    for await (const entry of zip.eachEntry()) {
        job.signal.throwIfAborted();
        const name = entry.fileName, folder = name.endsWith('/');
        validateName(folder ? name.slice(0, -1) : name);
        check(!names.has(name) && !entry.isEncrypted() && validBytes(entry.uncompressedSize));
        names.add(name);
        if (folder) { check(!entry.uncompressedSize); continue; }
        check((entry.externalFileAttributes >>> 16 & 0xf000) !== 0xa000);
        entries.set(name, entry);
    }
    const chunks = [];
    for await (const chunk of checkedEntry(job, manifest)) chunks.push(chunk);
    job.manifest = manifest;
    return {
        json: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
        entries: [...entries].map(([name, entry]) => [name, entry.uncompressedSize]),
    };
}

async function writeZip(job, workspace, entries, path) {
    const zip = new yazl.ZipFile();
    const output = zip.outputStream;
    const names = new Set();
    let reading;
    zip.on('error', error => output.destroy(error));
    const writing = pipeline(output, createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true }), { signal: job.signal });
    try {
        for (const [index, entry] of entries.entries()) {
            const { name, size, ref } = entry;
            validateName(name);
            check(!names.has(name) && validBytes(size));
            names.add(name);
            const upload = job.uploads.get(index);
            check(ref ? !upload && /^[a-f0-9]{64}$/.test(ref.digest) : upload?.bytes === size);
            zip.addReadStreamLazy(name, { size, compress: false }, callback => {
                const read = async () => {
                    job.signal.throwIfAborted();
                    const stream = ref ? await workspace.original(ref, job.signal) : createReadStream(upload.path, { signal: job.signal });
                    check(stream);
                    stream.on('error', error => output.destroy(error));
                    if (output.destroyed) { stream.destroy(); throw invalid(); }
                    reading = stream;
                    return stream;
                };
                read().then(stream => callback(null, stream), callback);
            });
        }
        zip.end();
        await writing;
    } finally {
        output.destroy();
        reading?.destroy();
        await writing.catch(() => {});
    }
}

function createArchives({ directory, workspace, saveDialog }) {
    const base = join(directory, 'archive-work');
    const jobs = new Map();
    const ready = (async () => {
        await mkdir(base, { recursive: true, mode: 0o700 });
        check((await lstat(base)).isDirectory());
        for (const name of await readdir(base)) if (uuid.test(name)) await rm(join(base, name), { force: true, recursive: true });
    })();
    ready.catch(() => {});
    let closed = false;

    async function run(job, op, data) {
        job.signal.throwIfAborted();
        if (op === 'inspect' && job.mode === 'read') return inspect(job, data.manifest);
        if (op === 'commit' && job.manifest && !job.completed) {
            const names = new Set([job.manifest]);
            for (const file of data.files) {
                check(!names.has(file.path) && job.entries.get(file.path)?.uncompressedSize === file.bytes);
                names.add(file.path);
            }
            check(names.size === job.entries.size);
            job.completed = true;
            await workspace.importFiles(data.files, name => checkedEntry(job, name), job.signal);
            return true;
        }
        if (op === 'save' && job.mode === 'write' && !job.completed) {
            job.completed = true;
            const name = data.filename.replace(/[\\/:*?"<>|\0-\x1f]/g, '_');
            const target = await saveDialog(/\.zip$/i.test(name) ? name : name + '.zip');
            if (!target) return false;
            job.signal.throwIfAborted();
            check(extname(target).toLowerCase() === '.zip');
            const temp = join(dirname(target), '.oneyes-' + job.id + '.part');
            try {
                await writeZip(job, workspace, data.entries, temp);
                job.signal.throwIfAborted();
                await rename(temp, target);
                return true;
            } finally { await unlink(temp).catch(() => {}); }
        }
        throw invalid();
    }

    async function release(id) {
        const job = jobs.get(id);
        if (!job) return;
        if (!job.releasing) {
            job.controller.abort();
            job.releasing = (async () => {
                await Promise.allSettled([job.busy]);
                if (job.zip?.isOpen) {
                    const closing = once(job.zip, 'close');
                    job.zip.close();
                    await closing;
                }
                await rm(job.path, { recursive: true, force: true });
            })().finally(() => jobs.delete(id));
        }
        return job.releasing;
    }
    async function call(op, data = {}) {
        try {
            await ready;
            check(!closed);
            if (op === 'metadata') return await workspace.metadata(data);
            if (op === 'begin') {
                check(['read', 'write'].includes(data.mode));
                const id = randomUUID(), controller = new AbortController(), path = join(base, id);
                const job = { id, controller, signal: controller.signal, path, mode: data.mode, uploads: new Map() };
                jobs.set(id, job);
                try { await (job.busy = mkdir(path, { mode: 0o700 })); job.signal.throwIfAborted(); }
                catch (error) { jobs.delete(id); throw error; }
                job.busy = undefined;
                return id;
            }
            if (op === 'release') return await release(data.id);
            const job = jobs.get(data.id);
            check(job && !job.busy && !job.releasing);
            try { return await (job.busy = run(job, op, data)); }
            finally { job.busy = undefined; }
        } catch { throw invalid(); }
    }
    async function request(request) {
        const match = /^oneyes-canvas:\/\/app\/archives\/([a-f0-9-]+)\/(\d+)$/.exec(request.url);
        const job = match && jobs.get(match[1]), index = Number(match?.[2]);
        if (closed || !job || job.busy || job.releasing || job.completed || job.zip ||
            !validBytes(index) || job.mode === 'read' && index !== 0 || job.uploads.has(index) ||
            request.method !== 'PUT') return new Response(null, { status: 400 });
        const path = join(job.path, randomUUID());
        try {
            job.busy = (async () => {
                const signal = AbortSignal.any([request.signal, job.signal]);
                await pipeline(request.body ? Readable.fromWeb(request.body) : Readable.from([]),
                    createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
                job.uploads.set(index, { path, bytes: (await lstat(path)).size });
            })();
            await job.busy;
            return new Response(null, { status: 204 });
        } catch { return new Response(null, { status: 500 }); }
        finally { job.busy = undefined; }
    }
    async function clear() { await Promise.allSettled([...jobs.keys()].map(release)); }
    return { call, request, clear, async close() { closed = true; await clear(); } };
}
module.exports = { createArchives };
