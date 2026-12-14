const { open } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { videoRetryAt } = require('./video-retry-after.mjs');

const delays = [5, 30, 120].map(minutes => minutes * 60_000);
const lifetime = 24 * 60 * 60_000;
const official = /^https:\/\/(?:api\.)?oneyes\.ai(?:\/v1)?$/;

function destination(job) {
    if (job.legacy || job.provider !== 'openai' || !official.test(job.site) || typeof job.taskId !== 'string' || !/^bv_[a-f0-9]{32}$/.test(job.taskId) ||
        !Number.isSafeInteger(job.accountId) || job.accountId <= 0 || !job.target?.projectId || !job.target.nodeId ||
        !job.channelId || !job.credential || !job.requestUrl) return;
    const root = new URL(job.site).origin + '/v1/videos';
    // A failover alias is not the site to which this POST was submitted.
    if (![root, root + '/generations', root + '/edits'].includes(job.requestUrl)) return;
    return root + '/' + job.taskId + '/content';
}

function validator(job) {
    const result = job.result;
    if (job.state !== 'saved' || result?.mimeType !== 'video/mp4' || !Number.isSafeInteger(result.bytes) || result.bytes <= 0 ||
        !/^[a-f0-9]{64}$/.test(result.sha256) || job.canvasAttachment !== result.sha256) return;
    return '"oneyes-canvas-saved-v1-' + result.bytes + '-' + result.sha256 + '"';
}

// ffprobe's mov demuxer also recognizes other containers. Match the bridge's MP4 check.
async function mp4(path) {
    const handle = await open(path, 'r');
    try {
        const header = Buffer.alloc(12);
        const { bytesRead } = await handle.read(header, 0, header.length, 0);
        return bytesRead === header.length && header.toString('latin1', 4, 8) === 'ftyp' && header.toString('latin1', 8, 12) !== 'qt  ';
    } finally { await handle.close(); }
}

function currentKey(job, channels) {
    return channels.find(item => item.id === job.channelId && item.oneYes?.accountId === job.accountId &&
        typeof item.baseUrl === 'string' && official.test(item.baseUrl.replace(/\/+$/, '')) &&
        new URL(item.baseUrl).origin === new URL(job.site).origin && item.apiKey &&
        createHash('sha256').update(item.apiKey).digest('hex') === job.credential)?.apiKey;
}

// Only an attachResult verified by the renderer in this process arms a receipt.
// The journal holds counters and the file identity, never headers, keys or URLs.
function createSaveReceipts({ credentials, fetcher, validFile, persist, now = Date.now }) {
    const pending = new Map(), workers = new Map(), waitingForKey = new Set();
    let closed = false;

    async function send(job, tag, signal) {
        const previous = job.saveReceipt;
        const savedAt = previous?.savedAt ?? job.resultSavedAt ?? job.updatedAt;
        const attempts = (previous?.attempts ?? 0) + 1;
        const url = destination(job);
        const valid = () => !closed && !signal.aborted && pending.get(job.key) === job &&
            validator(job) === tag && destination(job) === url && now() < savedAt + lifetime;
        if (!valid()) return;
        const authorized = Boolean(currentKey(job, await credentials()));
        if (!valid()) return;
        if (!authorized) { waitingForKey.add(job.key); return; }
        const intact = await validFile(job);
        if (!valid()) return;
        if (!intact) { pending.delete(job.key); return; }

        // Reserve the attempt before network I/O, so a crash cannot reset its budget.
        const delay = delays[attempts - 1];
        const reserved = { tag, savedAt, attempts, state: delay ? 'pending' : 'exhausted', nextAt: delay ? now() + delay : undefined };
        if (!await persist(job, previous, reserved) || !valid() || !await validFile(job)) return;
        const key = currentKey(job, await credentials());
        if (!key || !valid()) return;
        let response;
        try {
            response = await fetcher(url, { method: 'HEAD', redirect: 'manual', credentials: 'omit', cache: 'no-store', signal,
                headers: { Authorization: 'Bearer ' + key, 'If-None-Match': tag } });
        } catch { /* A failed report never changes the local video or its recovery state. */ }
        if (!valid()) return;
        const exact = response && !response.redirected && (!response.url || response.url === url);
        const received = exact && response.status === 304 && response.headers.get('etag') === tag;
        const temporary = !response || exact && ([408, 429].includes(response.status) ||
            response.status >= 500 && ![501, 505].includes(response.status));
        const nextAt = temporary && delay ? Math.max(now() + delay, videoRetryAt(response?.headers.get('retry-after'), now()) ?? 0) : undefined;
        const state = received ? 'confirmed' : !temporary ? 'unsupported' : nextAt < savedAt + lifetime ? 'pending' : 'exhausted';
        if (state !== 'pending') pending.delete(job.key);
        await persist(job, reserved, { tag, savedAt, attempts, state, ...(state === 'pending' && { nextAt }) });
    }

    function check(job) {
        if (closed || workers.has(job.key)) return;
        const tag = validator(job), record = job.saveReceipt;
        const savedAt = record?.savedAt ?? job.resultSavedAt ?? job.updatedAt;
        if (!tag || !destination(job) || !Number.isFinite(savedAt) || now() >= savedAt + lifetime ||
            record && (record.tag !== tag || record.state !== 'pending' || !Number.isInteger(record.attempts) ||
                record.attempts < 1 || record.attempts > delays.length || !Number.isFinite(record.nextAt))) {
            pending.delete(job.key);
            return;
        }
        if (waitingForKey.has(job.key) || record?.nextAt > now()) return;
        const controller = new AbortController();
        workers.set(job.key, controller);
        controller.done = send(job, tag, controller.signal).catch(() => {
            // Storage / file failures must never cause a tight network loop.
            pending.delete(job.key);
        }).finally(() => workers.delete(job.key));
    }

    return {
        attach(job) {
            if (closed) return;
            pending.set(job.key, job);
            check(job);
        },
        tick() { for (const job of pending.values()) check(job); },
        wake() {
            waitingForKey.clear();
            for (const controller of workers.values()) controller.abort();
        },
        async close() {
            closed = true;
            pending.clear();
            for (const controller of workers.values()) controller.abort();
            await Promise.allSettled([...workers.values()].map(worker => worker.done));
        },
    };
}

module.exports = { createSaveReceipts, mp4, validator };
