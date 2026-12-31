const { randomUUID } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { lstat, rename, unlink } = require('node:fs/promises');
const { dirname, extname, isAbsolute, join } = require('node:path');
const { pipeline } = require('node:stream/promises');

const root = 'oneyes-canvas://app/image-export/';
const invalid = () => Error('原图保存未完成，请检查文件名和保存位置。');

// Only the main frame can ask for a new OS dialog. A single-use PUT ticket
// conveys no path to the renderer. No files are opened for a cancelled dialog.
function createImageExport(showSaveDialog) {
    const tickets = new Map(), writes = new Set();
    let revision = 0;
    async function select(name, bytes) {
        const version = revision;
        if (typeof name !== 'string' || /[<>:"/\\|?*\x00-\x1f]/.test(name) ||
            !Number.isSafeInteger(bytes) || bytes <= 0) throw invalid();
        const extension = extname(name).slice(1).toLowerCase();
        if (!/^(png|apng|jpe?g|webp|avif|gif|bmp|tiff?|jxl|heic|heif|ico|svg|image)$/.test(extension)) throw invalid();
        const selected = await showSaveDialog({
            title: '保存原图', defaultPath: name,
            filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
            properties: ['showOverwriteConfirmation', 'createDirectory'],
        });
        if (version !== revision || selected.canceled) return;
        const path = selected.filePath;
        if (!path || !isAbsolute(path) || extname(path).slice(1).toLowerCase() !== extension) throw invalid();
        const token = randomUUID();
        tickets.set(token, { path, bytes });
        return token;
    }
    async function write({ path, bytes }, request) {
        const staging = join(dirname(path), '.oneyes-' + randomUUID() + '.part');
        let received = 0;
        const output = createWriteStream(staging, { flags: 'wx', mode: 0o600, flush: true });
        const closed = new Promise(resolve => output.once('close', resolve));
        try {
            await pipeline(request.body, async function* (source) {
                for await (const chunk of source) {
                    received += chunk.byteLength;
                    if (received > bytes) throw invalid();
                    yield chunk;
                }
            }, output, { signal: request.signal });
            await closed;
            if (received !== bytes || (await lstat(staging)).size !== bytes) throw invalid();
            request.signal.throwIfAborted();
            await rename(staging, path);
            return new Response(null, { status: 204 });
        } catch {
            // Abort can reject before the asynchronous open has even resolved.
            output.destroy();
            await closed;
            await unlink(staging).catch(() => {});
            return new Response(null, { status: 500 });
        }
    }
    async function request(req) {
        const token = req.url.startsWith(root) && req.url.slice(root.length);
        const target = token && tickets.get(token);
        if (!target || req.method !== 'PUT' || !req.body) return new Response(null, { status: 404 });
        tickets.delete(token);
        const job = write(target, req);
        writes.add(job);
        try { return await job; } finally { writes.delete(job); }
    }
    function clear() { revision++; tickets.clear(); }
    return { select, request, clear, release: token => tickets.delete(token),
        async close() { clear(); await Promise.allSettled(writes); } };
}
module.exports = { createImageExport };
