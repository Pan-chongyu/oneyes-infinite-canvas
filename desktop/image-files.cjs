const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { mkdir, open, rename, lstat } = require('node:fs/promises');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { fetchOriginal, isImageResponse } = require('./image-download.cjs');
const { imagePollDelay } = require('./image-task-protocol.mjs');
const { imagePartial, hashPrefix, digest, discard, strong } = require('./image-partial.cjs');
const { imageTransfer } = require('./image-transfer.cjs');

const validId = id => typeof id === 'string' && /^[\w-]+$/.test(id);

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
            if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size !== item.bytes) return false;
            return (await hashPrefix(path, item.bytes)).digest('hex') === item.sha256;
        } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
    const partialFor = (job, index) => imagePartial(pathFor(job, index), job, index);

    async function finalize(job, index, partial, entry, signal, progress) {
        const path = pathFor(job, index);
        const source = entry.staged ? path : partial.part;
        const { bytes, mimeType, sha256 } = entry;
        const size = { receivedBytes: bytes, totalBytes: bytes };
        progress({ ...size, phase: 'verifying' });
        let dimensions;
        try {
            const stat = await lstat(source);
            if (!stat.isFile() || stat.nlink !== 1 || stat.size !== bytes) throw Error('原图长度不一致');
            if (!entry.hash && (await hashPrefix(source, bytes, signal)).digest('hex') !== sha256) throw Error('原图校验未通过');
            dimensions = await verify(source, signal);
        } catch (error) {
            if (!signal.aborted) await partial.reset();
            throw error;
        }
        signal.throwIfAborted();
        progress({ ...size, phase: 'saving' });
        if (!entry.staged) await rename(source, path);
        if (process.platform !== 'win32') {
            const folder = await open(root, 'r');
            try { await folder.sync(); } finally { await folder.close(); }
        }
        return { index, mimeType, bytes, sha256, ...dimensions };
    }

    async function recover(job, index, signal, progress) {
        const partial = partialFor(job, index);
        // Skip reading a large prefix twice on cold start.
        const entry = await partial.restore(signal, true);
        if (entry?.complete) return finalize(job, index, partial, entry, signal, progress);
    }

    async function save(job, index, source, signal, progress) {
        await mkdir(root, { recursive: true, mode: 0o700 });
        if (!(await lstat(root)).isDirectory()) throw Error('原图目录不可用');
        const partial = partialFor(job, index);
        let prefix = await partial.restore(signal);
        if (prefix?.complete) return finalize(job, index, partial, prefix, signal, progress);
        const network = /^https:\/\//i.test(source);
        const transfer = imageTransfer(signal, progress);
        let response, resource;
        if (network) {
            const remote = new URL(source);
            if (remote.username || remote.password || remote.protocol !== 'https:') throw Error('原图地址无效');
            resource = digest(remote.origin + remote.pathname);
            if (prefix?.resource !== resource) prefix = undefined;
            const connecting = { phase: 'connecting', receivedBytes: prefix?.bytes || 0, totalBytes: prefix?.totalBytes };
            progress(connecting);
            response = await transfer.wait(() => fetchOriginal(fetcher, remote.href, transfer.signal, prefix), connecting);
        } else {
            prefix = undefined;
            const match = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(source);
            if (!match) throw Error('原图数据无效');
            const encoded = source.slice(match[0].length).replace(/\s/g, '');
            if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 === 1 ||
                (encoded.includes('=') && encoded.length % 4 !== 0)) throw Error('原图编码无效');
            response = new Response(Buffer.from(encoded, 'base64'), { headers: { 'Content-Type': match[1] } });
        }
        const { status, headers, body } = response;
        const identity = !headers.has('content-encoding') || headers.get('content-encoding')?.toLowerCase() === 'identity';
        const etag = identity && headers.get('etag');
        const length = identity && headers.get('content-length');
        const size = length && /^\d+$/.test(length) && Number.isSafeInteger(Number(length)) ? Number(length) : undefined;
        const fail = async reset => {
            void body?.cancel().catch(() => {});
            if (reset) await partial.reset();
            throw Object.assign(Error('原图暂未完整取回'), { status, delay: imagePollDelay(headers.get('retry-after')) });
        };
        if (!body || ![200, 206].includes(status) || !isImageResponse(response)) return fail(status === 416 || status === 412 || status === 206);
        if (status === 206) {
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(headers.get('content-range') || '');
            if (!prefix || etag !== prefix.etag || !range || Number(range[1]) !== prefix.bytes ||
                Number(range[2]) !== prefix.totalBytes - 1 || Number(range[3]) !== prefix.totalBytes ||
                headers.has('content-length') && size !== prefix.totalBytes - prefix.bytes) return fail(true);
        } else {
            // If-Range can legitimately return 200 for a changed object. This
            // response replaces the partial; it must never be appended to it.
            if (headers.has('content-range') || identity && headers.has('content-length') && !size) return fail(true);
            prefix = undefined;
        }
        const type = headers.get('content-type')?.split(';')[0].toLowerCase();
        const mimeType = /^image\/(png|jpe?g|webp|avif|gif|bmp|tiff|apng|jxl)$/.test(type) ? type : prefix?.mimeType || 'application/octet-stream';
        const totalBytes = prefix?.totalBytes ?? size;
        const resumable = network && strong(etag) && totalBytes;
        const hash = prefix?.hash || createHash('sha256');
        const start = prefix?.bytes || 0;
        let bytes = start, completed;
        const startedAt = performance.now();
        const state = () => {
            const elapsed = performance.now() - startedAt;
            return { phase: 'download', receivedBytes: bytes, totalBytes,
                bytesPerSecond: elapsed > 0 && bytes > start ? (bytes - start) * 1000 / elapsed : undefined };
        };
        try {
            transfer.signal.throwIfAborted();
            if (!prefix) await partial.reset();
            const file = await open(partial.part, prefix ? 'r+' : 'wx', 0o600);
            try {
                if (prefix) await file.truncate(start);
                progress(state());
                for await (const chunk of transfer.chunks(body, state)) {
                    transfer.signal.throwIfAborted();
                    if (totalBytes && bytes + chunk.byteLength > totalBytes) throw Error('原图字节数异常');
                    for (let offset = 0; offset < chunk.byteLength;) {
                        const { bytesWritten } = await file.write(chunk, offset, chunk.byteLength - offset, bytes + offset);
                        if (!bytesWritten) throw Error('无法写入本机文件');
                        offset += bytesWritten;
                    }
                    hash.update(chunk);
                    bytes += chunk.byteLength;
                    if (resumable && bytes < totalBytes) partial.checkpoint({ etag, resource, mimeType, totalBytes, bytes, sha256: hash.copy().digest('hex') });
                    progress(state());
                }
                if (!bytes || totalBytes && bytes !== totalBytes || (await file.stat()).size !== bytes) throw Error('原图未完整下载');
                await file.sync();
                completed = { complete: true, totalBytes: bytes, bytes, mimeType, sha256: hash.digest('hex') };
                partial.checkpoint(completed);
            } finally { await file.close(); }
        } finally {
            if (!response.bodyUsed) void body.cancel().catch(() => {});
            await partial.flush();
            if (!completed && !resumable) await partial.reset();
        }
        return finalize(job, index, partial, completed, signal, progress);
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
            await discard(path + '.part'); // unverified staging files from pre-resume builds
            await partialFor(job, i).reset();
        }
    }
    return { save, recover, valid, read, clear, committed: (job, index) => partialFor(job, index).clear() };
}
module.exports = { imageFiles, verifyImage, validId, digest };
