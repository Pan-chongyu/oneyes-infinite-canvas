// A watchdog covers one pending network read, never the lifetime of a task.
// Neither submitting a generation nor verifying/writing a local file uses it.
const MANUAL_IDLE_MS = 5_000;
const RESPONSE_IDLE_MS = 15_000;
const DOWNLOAD_IDLE_MS = 20_000;
const RETRY_MS = [2_500, 5_000, 10_000, 20_000, 30_000];

function imageRetryDelay(failures, retryAfter = 0) {
    return Math.max(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)], retryAfter);
}

function imageTransfer(parent, progress) {
    const controller = new AbortController();
    const signal = AbortSignal.any([parent, controller.signal]);
    async function wait(start, state) {
        signal.throwIfAborted();
        let rejectRead, pendingRead = true;
        const interrupted = new Promise((_, reject) => { rejectRead = reject; });
        const abort = () => rejectRead(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        const reconnect = manual => {
            if (signal.aborted || !pendingRead) return;
            const reason = Object.assign(Error('原图连接暂时没有进展'), { code: manual ? 'IMAGE_RECONNECT' : 'ETIMEDOUT' });
            controller.abort(reason);
        };
        const manual = setTimeout(() => progress({ ...state, stalled: true, bytesPerSecond: undefined }, () => reconnect(true)), MANUAL_IDLE_MS);
        const automatic = setTimeout(() => reconnect(false), state.phase === 'download' ? DOWNLOAD_IDLE_MS : RESPONSE_IDLE_MS);
        try {
            // Some transports do not reject promptly on abort. Ignore late
            // results, and never let a superseded stream have a file handle.
            const pending = start();
            return await Promise.race([interrupted, pending]);
        } finally {
            pendingRead = false;
            clearTimeout(manual);
            clearTimeout(automatic);
            signal.removeEventListener('abort', abort);
        }
    }
    async function* chunks(body, current) {
        const reader = body.getReader();
        let complete = false;
        try {
            while (true) {
                const { done, value } = await wait(async () => {
                    // Empty chunks do not reset the no-progress clock.
                    for (;;) {
                        signal.throwIfAborted();
                        const next = await reader.read();
                        if (next.done || next.value?.byteLength) return next;
                    }
                }, current());
                if (done) { complete = true; return; }
                yield value;
            }
        } finally {
            if (!complete) void reader.cancel().catch(() => {});
            reader.releaseLock();
        }
    }
    return { signal, wait, chunks };
}

module.exports = { imageTransfer, imageRetryDelay, MANUAL_IDLE_MS };
