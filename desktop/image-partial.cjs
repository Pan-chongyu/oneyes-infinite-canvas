const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { dirname, join } = require('node:path');
const { lstat, readFile, rename, unlink, writeFile } = require('node:fs/promises');

const digest = value => createHash('sha256').update(value).digest('hex');
const discard = file => unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
const strong = value => typeof value === 'string' && /^"[\x21\x23-\x7e]*"$/.test(value);
const positive = n => Number.isSafeInteger(n) && n > 0;
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const info = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });

async function hashPrefix(path, length, signal) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path, { end: length - 1, signal })) hash.update(chunk);
    return hash;
}

// Bind the checkpoint to the original receipt and object, not the expiring
// signing query. Never persist an API key, URL or request headers here.
function imagePartial(path, job, index) {
    const scope = digest(JSON.stringify([job.account, job.credential, job.id, job.remoteId, index]));
    const part = join(dirname(path), scope + '.image.part'), file = part + '.json', temp = file + '.tmp';
    const clear = () => Promise.all([discard(file), discard(temp)]);
    const reset = () => Promise.all([clear(), discard(part)]);
    async function restore(signal, completeOnly = false) {
        await discard(temp);
        const stat = await info(file);
        if (!stat?.isFile() || stat.nlink !== 1) return;
        const text = await readFile(file, 'utf8');
        let record;
        try { record = JSON.parse(text); } catch { return; }
        const entry = record?.entry;
        if (!entry || record.checksum !== digest(scope + JSON.stringify(entry))) return;
        const { bytes, sha256, totalBytes, etag, resource, complete } = entry;
        if (completeOnly && !complete) return;
        if (!positive(bytes) || !validDigest(sha256) || !positive(totalBytes) || bytes > totalBytes ||
            (complete ? bytes !== totalBytes : !strong(etag) || !validDigest(resource) || bytes === totalBytes)) return;
        const pending = await info(part);
        // An atomic rename may have succeeded just before the task journal
        // was interrupted. The full digest still has to match in either place.
        const staged = !pending && complete;
        const actual = staged ? await info(path) : pending;
        if (!actual?.isFile() || actual.nlink !== 1 || actual.size < bytes || complete && actual.size !== bytes) return;
        const hash = await hashPrefix(staged ? path : part, bytes, signal);
        if (hash.copy().digest('hex') !== sha256) return;
        return { ...entry, hash, staged };
    }

    // Coalesce snapshots behind one atomic writer. A crash may leave a longer
    // .part; only the hashed prefix is eligible and any unverified tail is cut.
    let queued, writing, failure;
    function checkpoint(entry) {
        queued = entry;
        if (writing || failure) return;
        writing = (async () => {
            while (queued) {
                const data = queued;
                queued = undefined;
                const checksum = digest(scope + JSON.stringify(data));
                await writeFile(temp, JSON.stringify({ entry: data, checksum }), { flag: 'wx', mode: 0o600, flush: !!data.complete });
                await rename(temp, file);
            }
        })().catch(error => { failure = error; }).finally(() => { writing = undefined; });
    }
    async function flush() {
        await writing;
        if (failure) throw failure;
        // A chunk might have been queued as the previous writer settled.
        if (queued) { checkpoint(queued); await writing; }
        if (failure) throw failure;
    }
    return { part, restore, checkpoint, flush, clear, reset };
}

module.exports = { imagePartial, hashPrefix, digest, discard, strong };
