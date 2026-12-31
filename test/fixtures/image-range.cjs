// Run each half in a separate OS process, sharing only the encrypted inbox
// journal and the partially written synthetic original.
const assert = require('node:assert/strict');
const { readFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { crc32, deflateSync, inflateSync } = require('node:zlib');
const { createImageTasks } = require('../../desktop/image-tasks.cjs');
const { digest } = require('../../desktop/image-files.cjs');

const length = 9441653, cut = 4849664;
const uint = n => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(n); return bytes; };
function chunk(name, data) {
    const block = Buffer.concat([Buffer.from(name), data]);
    return Buffer.concat([uint(data.length), block, uint(crc32(block))]);
}
function synthetic() {
    const pixels = Buffer.alloc(1536 * (2048 * 3 + 1));
    for (let y = 0; y < 1536; y++) pixels.fill(y & 255, y * 6145 + 1, (y + 1) * 6145);
    const head = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
        chunk('IHDR', Buffer.concat([uint(2048), uint(1536), Buffer.from([8, 2, 0, 0, 0])])),
        chunk('IDAT', deflateSync(pixels, { level: 0 }))]);
    const note = Buffer.alloc(length - head.length - 24, 65);
    note.write('Comment\0');
    return Buffer.concat([head, chunk('tEXt', note), chunk('IEND', Buffer.alloc(0))]);
}
module.exports = { synthetic, length, cut };

async function main() {
    const [, , directory, mode] = process.argv;
    const first = mode === 'start', bytes = synthetic(), ready = Promise.withResolvers();
    const target = { id: 'range_local', remoteId: 'original_receipt', credential: digest('synthetic') };
    const url = 'https://object.example.test/picture?signature=' + mode;
    const etag = '"original-v1"';
    let queries = 0, downloads = 0, transferred = 0;
    const queue = createImageTasks({
        directory,
        credentials: async () => [{ apiKey: 'synthetic', oneYes: { accountId: 7 } }],
        verify: async path => {
            const original = await readFile(path);
            assert.equal(digest(original), digest(bytes));
            assert.equal(inflateSync(original.subarray(41, 41 + original.readUInt32BE(33))).length, 1536 * 6145);
            return { width: 2048, height: 1536 };
        },
        fetcher: async (path, options) => {
            assert.equal(options.method, 'GET');
            if (path === 'https://oneyes.ai/v1/images/tasks/original_receipt') {
                queries++;
                return Response.json({ task_id: target.remoteId, status: 'completed', result: { data: [{ url }] } });
            }
            assert.equal(path, url);
            assert.equal(options.credentials, 'omit');
            assert.equal(options.redirect, 'error');
            assert.deepEqual(options.headers, { Accept: 'image/*', ...(!first && { Range: 'bytes=' + cut + '-', 'If-Range': etag }) });
            downloads++;
            const sent = first ? bytes.subarray(0, cut) : bytes.subarray(cut);
            transferred += sent.length;
            const headers = { 'Content-Type': 'image/png', ETag: etag,
                'Content-Length': String(first ? length : sent.length),
                ...(!first && { 'Content-Range': 'bytes ' + cut + '-' + (length - 1) + '/' + length }) };
            if (!first) return new Response(sent, { status: 206, headers });
            let sentFirst = false;
            return new Response(new ReadableStream({ pull(controller) {
                if (sentFirst) controller.error(Error('connection dropped'));
                else { sentFirst = true; controller.enqueue(sent); }
            } }, { highWaterMark: 0 }), { headers });
        },
        changed: () => queue.call('state', target).then(state => {
            if (state?.status === (first ? 'waiting' : 'ready')) ready.resolve(state);
            else if (!first && state?.status === 'waiting') ready.reject(Error('resumption failed'));
        }, ready.reject),
        report: ({ error }) => { if (!first || error.message !== 'connection dropped') ready.reject(error); },
    });
    try {
        await queue.restored;
        if (first) await queue.call('track', target);
        const state = await ready.promise;
        assert.equal(queries, 1);
        assert.equal(downloads, 1);
        const folder = join(directory, 'image-inbox');
        if (first) {
            const file = (await readdir(folder)).find(name => name.endsWith('.part.json'));
            const raw = await readFile(join(folder, file), 'utf8');
            assert.equal(JSON.parse(raw).entry.bytes, cut);
            assert.doesNotMatch(raw, /signature|original_receipt|synthetic|https:/);
        } else {
            assert.equal(state.files[0].bytes, length);
            const result = await queue.request(new Request('oneyes-canvas://app/image-inbox/range_local/0/' + digest(bytes)));
            assert.equal(result.status, 200);
            assert.equal(result.headers.get('content-length'), String(length));
            assert.deepEqual(Buffer.from(await result.arrayBuffer()), bytes);
            await queue.call('imported', { ...target, imported: [0] });
            assert.deepEqual(await readdir(folder), []);
            assert.equal(await queue.call('state', target), undefined);
        }
        process.stdout.write(JSON.stringify({ transferred, queries, downloads }));
    } finally { await queue.close(); }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
