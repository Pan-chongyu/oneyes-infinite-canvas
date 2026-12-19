const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { mkdir, open, rename, unlink, lstat } = require('node:fs/promises');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { downloadImage } = require('./image-download.cjs');

const validId = id => typeof id === 'string' && /^[\w-]+$/.test(id);
const digest = value => createHash('sha256').update(value).digest('hex');
const discard = path => unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });

// Decode the first still frame in a separate process. Only local image demuxers
// are allowed. The original bytes, including color profiles, are never re-encoded.
function verifyImage(binary) {
    return async (path, signal) => {
        const { stdout } = await promisify(execFile)(binary, ['-nostdin', '-v', 'error', '-xerror',
            '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,gif,gif_pipe,tiff_pipe,avif,mov,apng,jpegxl_pipe',
            '-i', path, '-map', '0:v:0', '-frames:v', '1', '-f', 'framehash', 'pipe:1'], { windowsHide: true, signal });
        const dimensions = /^#dimensions 0:\s*(\d+)x(\d+)/m.exec(stdout);
        if (!/^0,\s*\d+,/m.test(stdout) || !dimensions || !Number(dimensions[1]) || !Number(dimensions[2])) throw Error('原图无法完整解码');
        return { width: Number(dimensions[1]), height: Number(dimensions[2]) };
    };
}

function imageFiles(directory, fetcher, verify) {
    const root = join(directory, 'image-inbox');
    function pathFor(job, index) {
        if (!validId(job.id) || !Number.isSafeInteger(index) || index < 0) throw Error('图片编号无效');
        return join(root, digest(JSON.stringify([job.id, job.credential, job.remoteId, index])) + '.image');
    }
    async function valid(job, item) {
        const path = pathFor(job, item.index);
        try {
            const stat = await lstat(path);
            if (!stat.isFile() || !stat.size || stat.size !== item.bytes) return false;
            const hash = createHash('sha256');
            for await (const chunk of createReadStream(path)) hash.update(chunk);
            return hash.digest('hex') === item.sha256;
        } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
    async function save(job, index, source, signal, progress) {
        const path = pathFor(job, index), temporary = path + '.part';
        await mkdir(root, { recursive: true, mode: 0o700 });
        await discard(temporary);
        let response;
        if (/^https:\/\//i.test(source)) {
            const remote = new URL(source);
            if (remote.username || remote.password || remote.protocol !== 'https:') throw Error('原图地址无效');
            progress({ phase: 'download', receivedBytes: 0 });
            response = await downloadImage({ method: 'GET', signal }, remote.href, fetcher);
            if (response.status !== 200 || !response.body) {
                await response.body?.cancel();
                throw Object.assign(Error('原图下载中断'), { status: response.status });
            }
        } else {
            const match = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(source);
            if (!match) throw Error('原图数据无效');
            const encoded = source.slice(match[0].length).replace(/\s/g, '');
            if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1 ||
                (encoded.includes('=') && encoded.length % 4 !== 0)) throw Error('原图编码无效');
            response = new Response(Buffer.from(encoded, 'base64'), { headers: { 'Content-Type': match[1] } });
        }
        const hash = createHash('sha256');
        const totalBytes = Number(response.headers.get('content-length')) || undefined;
        const mime = response.headers.get('content-type')?.split(';')[0].toLowerCase();
        const mimeType = /^image\/(png|jpe?g|webp|avif|gif|bmp|tiff|apng|jxl)$/.test(mime) ? mime : 'application/octet-stream';
        let bytes = 0;
        try {
            const file = await open(temporary, 'wx', 0o600);
            try {
                for await (const chunk of response.body) {
                    signal.throwIfAborted();
                    await file.writeFile(chunk);
                    hash.update(chunk);
                    bytes += chunk.byteLength;
                    progress({ phase: 'download', receivedBytes: bytes, totalBytes });
                }
                progress({ phase: 'saving', receivedBytes: bytes });
                if (!bytes || totalBytes && bytes !== totalBytes) throw Error('图片未完整下载');
                await file.sync();
            } finally { await file.close(); }
            const dimensions = await verify(temporary, signal);
            signal.throwIfAborted();
            await rename(temporary, path);
            if (process.platform !== 'win32') {
                const folder = await open(root, 'r');
                try { await folder.sync(); } finally { await folder.close(); }
            }
            return { index, mimeType, bytes, sha256: hash.digest('hex'), ...dimensions };
        } catch (error) {
            if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
            await discard(temporary);
            throw error;
        }
    }
    async function read(job, item) {
        if (!await valid(job, item)) return;
        return new Response(Readable.toWeb(createReadStream(pathFor(job, item.index))), { headers: {
            'Content-Length': String(item.bytes), 'Content-Type': item.mimeType, 'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment',
        } });
    }
    async function clear(job) {
        for (let i = 0; i < (job.expectedImages || 0); i++) {
            const path = pathFor(job, i);
            await discard(path);
            await discard(path + '.part');
        }
    }
    return { save, valid, read, clear };
}
module.exports = { imageFiles, verifyImage, validId, digest };
