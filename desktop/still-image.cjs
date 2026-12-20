const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { pipeline } = require('node:stream/promises');

const unavailable = () => new Response(null, { status: 422 });
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };

// The workspace chooses the binary, original and output. Renderer requests
// contain an opaque single-use ticket only. No filename enters the command.
async function run(binaries, args, source, signal) {
    signal.throwIfAborted();
    const child = spawn(join(binaries, process.platform === 'win32' ? 'oneyes-upscale.exe' : 'oneyes-upscale'), args,
        { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const exited = new Promise(resolve => {
        child.once('error', () => resolve(false));
        child.once('close', code => resolve(code === 0));
    });
    const stop = () => child.kill();
    signal.addEventListener('abort', stop, { once: true });
    try {
        const chunks = [];
        const input = pipeline(source, child.stdin, { signal });
        const output = (async () => { for await (const chunk of child.stdout) chunks.push(chunk); })();
        const [, , ok] = await Promise.all([input, output, exited]);
        if (!ok) throw Error('image');
        signal.throwIfAborted();
        return Buffer.concat(chunks);
    } finally {
        signal.removeEventListener('abort', stop);
        if (child.exitCode === null) stop();
        await exited;
    }
}

function previewResponse(bytes) {
    if (!bytes.length) return new Response(null, { status: 204, headers });
    if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP' ||
        bytes.readUInt32LE(4) + 8 !== bytes.length) return unavailable();
    return new Response(bytes, { headers: { ...headers, 'Content-Type': 'image/webp' } });
}

// Only typed geometry reaches the subprocess. The grid follows the canvas editor.
function editArguments(edit) {
    const fraction = n => Number.isFinite(n) && n >= 0 && n <= 1;
    const axis = (count, lines) => {
        if (!Number.isInteger(count) || count < 1 || count > 12) throw Error('grid');
        if (lines === undefined || (Array.isArray(lines) && !lines.length)) return 'n' + count;
        if (!Array.isArray(lines) || lines.length !== count - 1 || !lines.every(fraction)) throw Error('guides');
        return lines.join(',');
    };
    if (edit?.kind === 'reference' && (edit.format === 'webp' || edit.format === 'png')) return ['edit', edit.format];
    if (edit?.kind === 'crop') {
        const values = [edit.x, edit.y, edit.width, edit.height];
        if (values.every(fraction) && edit.width > 0 && edit.height > 0)
            return ['edit', 'crop', ...values.map(String)];
    }
    if (edit?.kind === 'split') return ['edit', 'split', axis(edit.columns, edit.verticalLines), axis(edit.rows, edit.horizontalLines)];
    throw Error('invalid image operation');
}

function editResponse(args, bytes) {
    if (args[1] === 'webp' && bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF') return previewResponse(bytes);
    const parts = args[1] === 'split' || args[1] === 'crop';
    if (!bytes.length || (!parts && !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))) return unavailable();
    return new Response(bytes, { headers: { ...headers, 'Content-Type': parts ? 'application/octet-stream' : 'image/png' } });
}

function createStillImages({ directory, binaries, current }) {
    const cache = join(directory, 'previews');
    const operations = new Map();
    const cachePath = file => join(cache, file + '.webp');
    async function cacheReady() {
        await mkdir(cache, { recursive: true, mode: 0o700 });
        if (!(await lstat(cache)).isDirectory()) throw Error('preview cache');
    }
    async function cleanup(validId) {
        // Prune only interrupted writes from our own cache, never user files.
        try {
            if (!(await lstat(cache)).isDirectory()) return;
            for (const name of await readdir(cache)) {
                if (name.endsWith('.part') && validId.test(name.slice(0, -5)))
                    await unlink(join(cache, name)).catch(() => {});
            }
        } catch { /* An absent or unavailable cache cannot prevent startup. */ }
    }
    async function discard(file) {
        try {
            if ((await lstat(cache)).isDirectory()) await unlink(cachePath(file));
        } catch { /* Optional preview was never created or already cleared. */ }
    }
    async function processImage(ticket, request, signal) {
        if (ticket.edit && !ticket.item) {
            if (!request.body) return unavailable();
            return editResponse(ticket.edit, await run(binaries, ticket.edit, request.body, signal));
        }
        if (ticket.image === 'inspect') {
            if (!request.body) return unavailable();
            const result = await run(binaries, ['inspect'], request.body, signal);
            const match = /^(\d+) (\d+)\s*$/.exec(result.toString('ascii'));
            if (!match || !Number(match[1]) || !Number(match[2])) return unavailable();
            return Response.json({ width: Number(match[1]), height: Number(match[2]) }, { headers });
        }
        const { item } = ticket;
        const file = item.file;
        const valid = async () => !signal.aborted && (await current(item))?.file === file;
        const path = join(directory, 'originals', file);
        const hash = createHash('sha256');
        const info = await lstat(path).catch(() => null);
        if (!info?.isFile() || info.size !== item.bytes || !await valid())
            return ticket.edit ? new Response(null, { status: 409 }) : unavailable();
        if (ticket.edit) {
            const output = await run(binaries, ticket.edit, original(), signal);
            if (hash.digest('hex') !== item.digest || !await valid()) return new Response(null, { status: 409 });
            return editResponse(ticket.edit, output);
        }
        const cached = cachePath(file);
        try {
            await cacheReady();
            const meta = await lstat(cached);
            if (meta.isFile() && meta.mtimeMs >= info.mtimeMs) {
                const value = previewResponse(await readFile(cached));
                if (value.ok && await valid()) return value;
            }
        } catch { /* Generate from the verified original below. */ }
        async function* original() {
            for await (const chunk of createReadStream(path, { signal })) {
                hash.update(chunk);
                yield chunk;
            }
        }
        const data = await run(binaries, ['preview', '768'], original(), signal);
        if (hash.digest('hex') !== item.digest || !await valid()) return unavailable();
        const value = previewResponse(data);
        if (!value.ok) return value;
        // A zero-byte marker records a small original that needs no preview.
        const temp = join(cache, ticket.token + '.part');
        try {
            await cacheReady();
            await writeFile(temp, data, { flag: 'wx', mode: 0o600 });
            await rename(temp, cached);
        } catch { /* Losing a disposable cache write cannot fail an import. */ }
        finally { await unlink(temp).catch(() => {}); }
        if (!await valid()) { await discard(file); return unavailable(); }
        return value;
    }
    return {
        discard, cleanup,
        cancel(token) { operations.get(token)?.controller.abort(); },
        async request(ticket, request) {
            const controller = new AbortController();
            const signal = AbortSignal.any([request.signal, controller.signal]);
            const work = processImage(ticket, request, signal).catch(unavailable);
            operations.set(ticket.token, { controller, work });
            try { return await work; } finally { operations.delete(ticket.token); }
        },
        async clear() {
            const running = [...operations.values()];
            for (const { controller } of running) controller.abort();
            await Promise.allSettled(running.map(({ work }) => work));
        },
    };
}
module.exports = { createStillImages, editArguments };
