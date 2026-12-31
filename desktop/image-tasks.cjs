const { join } = require('node:path');
const { imageFiles, verifyImage, validId, digest } = require('./image-files.cjs');
const { imagePollDelay, MEDIA_POLL_INTERVAL_MS, taskImageSources, terminalImageResult } = require('./image-task-protocol.mjs');
const { readModelUsage } = require('./model-usage.mjs');
const { createVault } = require('./vault.cjs');
const { imageTransfer, imageRetryDelay, MANUAL_IDLE_MS } = require('./image-transfer.cjs');

const awaiting = '提交结果待核实，请先核对用量，不会自动重新生成。';
const needsKey = '请恢复提交任务时的账号和 API Key，再继续取图。';
const retrying = '取图暂未完成，将继续查询原任务。';
const ended = new Set(['paused', 'uncertain', 'failed', 'submitting', 'ready']);
const identity = channel => channel?.oneYes?.accountId != null ? digest(String(channel.oneYes.accountId)) : undefined;
const validHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const isSubmission = url => /^https:\/\/oneyes\.ai\/v1\/images\/(?:edits|generations)\/async$/.test(url);
const hasAllOriginals = job => job.expectedImages && job.files.length + (job.imported?.length || 0) === job.expectedImages;
const failure = status => Object.assign(Error('生图任务响应异常'), { status });

// The renderer owns project data and model-call history. This encrypted inbox
// owns only credentials' fingerprints, remote receipts and unimported originals.
function createImageTasks({ directory, binaries, fetcher, credentials, changed = () => {}, progress = () => {},
    report = () => {}, vault = createVault(directory, 'image-tasks'), verify = verifyImage(join(binaries, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')) }) {
    const files = imageFiles(directory, fetcher, verify);
    const jobs = new Map(), timers = new Map(), active = new Map();
    let tail = Promise.resolve(), closed = false;
    function serial(work) {
        const result = tail.then(work);
        tail = result.catch(() => {});
        return result;
    }
    function diagnose(phase, error, reason, retryable = false) {
        const operation = 'image-' + phase;
        report({ component: 'image', stage: phase, operation, error,
            diagnosis: { operation, phase, transport: phase === 'save' ? 'local' : 'http', reason, retryable } });
    }
    function commit(job, change, notify = true) {
        return serial(async () => {
            const current = jobs.get(job.id);
            const inserting = change === job;
            if (inserting ? current || closed : current !== job) return false;
            const patch = typeof change === 'function' ? change(job) : change;
            if (!patch) return false;
            const next = { ...job, ...patch };
            if (current && JSON.stringify(next) === JSON.stringify(job)) return true;
            const rows = Array.from(jobs.values(), item => item === job ? next : item);
            if (!current) rows.push(next);
            await vault.write(JSON.stringify({ version: 1, jobs: rows }));
            Object.assign(job, patch);
            jobs.set(job.id, job);
            if (notify && !closed) changed(job.id);
            return true;
        });
    }
    async function channelFor(job) {
        const channels = await credentials();
        return channels.find(item => item.apiKey && digest(item.apiKey) === job.credential &&
            (!job.account || identity(item) === job.account));
    }
    function stop(id) {
        clearTimeout(timers.get(id));
        clearTimeout(active.get(id)?.manualTimer);
        timers.delete(id);
    }
    function schedule(job, delay) {
        stop(job.id);
        if (closed || jobs.get(job.id) !== job || !job.remoteId || ended.has(job.status) || job.status === 'credentials') return;
        timers.set(job.id, setTimeout(() => { void run(job); }, Math.min(delay, 2 ** 31 - 1)));
    }
    function backoff(job, work) {
        const retryAt = Math.max(work.notBefore, work.retryAt);
        const manualAt = Math.max(work.manualAt || 0, work.notBefore);
        const state = { phase: 'reconnecting', receivedBytes: 0, retryAt };
        update(job, work, -1, state);
        schedule(job, Math.max(0, retryAt - Date.now()));
        if (manualAt < retryAt) {
            work.manualTimer = setTimeout(() => {
                if (!work.controller.signal.aborted && !work.done && active.get(job.id) === work) {
                    update(job, work, -1, { ...state, stalled: true });
                }
            }, Math.max(0, manualAt - Date.now()));
        }
    }
    const ready = (async () => {
        const stored = await vault.read();
        if (!stored) return;
        const state = JSON.parse(stored);
        if (state.version !== 1 || !Array.isArray(state.jobs)) throw Error('无法识别生图记录，已保留原文件');
        for (const job of state.jobs) {
            if (!validId(job.id) || jobs.has(job.id) || !validHash(job.credential) ||
                (job.remoteId !== undefined && !validId(job.remoteId)) || !Array.isArray(job.files)) throw Error('本地任务记录无效');
            if (!job.remoteId && job.status === 'submitting') Object.assign(job, { status: 'uncertain', error: awaiting });
            jobs.set(job.id, job);
        }
    })();
    ready.catch(error => diagnose('save', error));

    function update(job, work, index, value, reconnect) {
        if (value) work.transfers.set(index, { value, reconnect });
        else if (!work.transfers.delete(index)) return;
        if (!closed) progress(job.id, index, value);
    }
    function clearProgress(job, work) {
        for (const index of work.transfers.keys()) update(job, work, index);
    }
    async function poll(job, key, work) {
        const path = '/v1/images/tasks/' + job.remoteId;
        const query = (value, reconnect) => update(job, work, -1, value, reconnect);
        const transfer = imageTransfer(work.controller.signal, query);
        const { signal } = transfer;
        const state = { phase: 'query', receivedBytes: 0 };
        query(state);
        let response;
        const origins = ['https://oneyes.ai', 'https://api.oneyes.ai'];
        if (work.useAlternate) origins.reverse();
        for (const origin of origins) {
            work.useAlternate = origin === 'https://oneyes.ai';
            signal.throwIfAborted();
            try {
                response = await transfer.wait(() => fetcher(origin + path, { method: 'GET',
                    headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
                    signal, credentials: 'omit', cache: 'no-store', redirect: 'error' }), state);
            } catch (error) {
                if (origin === origins[0] && !signal.aborted) continue;
                throw error;
            }
            if (origin === origins[0] && (response.status === 408 || response.status >= 500) &&
                !imagePollDelay(response.headers.get('retry-after'))) {
                void response.body?.cancel().catch(() => {});
                continue;
            }
            break;
        }
        const delay = imagePollDelay(response.headers.get('retry-after'));
        if (!response.ok || !response.body) {
            void response.body?.cancel().catch(() => {});
            throw Object.assign(failure(response.status), { delay });
        }
        const chunks = [];
        query(state);
        for await (const chunk of transfer.chunks(response.body, () => state)) {
            chunks.push(chunk);
            if (work.transfers.get(-1)?.value.stalled) query(state);
        }
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
        if (!value || typeof value.status !== 'string' || !value.status.trim() ||
            (value.task_id || value.id) && (value.task_id || value.id) !== job.remoteId) throw new SyntaxError('任务回执不匹配');
        work.useAlternate = false;
        return { value, status: response.status, delay };
    }

    function download(job, work, source, index) {
        if (work.downloads.has(index)) return work.downloads.get(index);
        const { signal } = work.controller;
        if (signal.aborted || job.imported?.includes(index) || job.files.some(file => file.index === index)) return;
        let stage = /^https:/i.test(source) ? 'download' : 'save';
        const task = files.save(job, index, source, signal, (value, reconnect) => {
            if (value.phase === 'saving' || value.phase === 'verifying') stage = 'save';
            if (!signal.aborted) update(job, work, index, value, reconnect);
        }).then(async item => {
            const committed = await commit(job, current => signal.aborted ? undefined : { files: [...current.files, item] });
            if (committed) await files.committed(job, index);
            update(job, work, index);
        }).catch(error => {
            if (!signal.aborted) {
                if (error.code !== 'IMAGE_RECONNECT') diagnose(stage, error, undefined, true);
                if (error.delay) work.notBefore = Math.max(work.notBefore, Date.now() + error.delay);
                const last = work.transfers.get(index)?.value;
                update(job, work, index, { phase: 'reconnecting', receivedBytes: last?.receivedBytes || 0, totalBytes: last?.totalBytes });
            }
            throw error;
        }).finally(() => work.downloads.delete(index));
        work.downloads.set(index, task);
        return task;
    }

    async function processResult(job, immediate, work) {
        const { signal } = work.controller;
        let phase = 'save';
        const patch = change => commit(job, current => !signal.aborted && current.status !== 'paused' ? change : undefined);
        try {
            const channel = await channelFor(job);
            if (!channel) { await patch({ status: 'credentials', error: needsKey }); return; }
            if (!job.account && identity(channel)) await patch({ account: identity(channel) });
            if (hasAllOriginals(job)) {
                await patch({ status: 'ready', error: undefined, retryAfter: undefined });
                return;
            }
            phase = immediate ? 'submit' : 'poll';
            const { value, status, delay } = immediate || await poll(job, channel.apiKey, work);
            update(job, work, -1);
            if (signal.aborted) return;
            // Retry-After limits the next task lookup, never this receipt's available originals.
            if (delay) work.notBefore = Math.max(work.notBefore, Date.now() + delay);
            const common = { pollMs: delay || MEDIA_POLL_INTERVAL_MS, httpStatus: status,
                retryAfter: work.notBefore > Date.now() ? work.notBefore : undefined,
                usage: readModelUsage(value.result) ?? readModelUsage(value) ?? job.usage,
                expiresAt: value.expires_at ? value.expires_at * 1000 : job.expiresAt };
            const terminal = terminalImageResult(value);
            if (terminal) {
                if (terminal.reason) diagnose(phase, Error(terminal.message), terminal.reason);
                phase = 'save';
                const failed = { ...common, status: 'failed', error: terminal.message, outcome: terminal.reason ? 'failed' : 'cancelled' };
                try { await patch(failed); }
                catch (error) {
                    // Do not re-query a terminal receipt after a local write failure.
                    if (!signal.aborted) { Object.assign(job, failed); changed(job.id); }
                    throw error;
                }
                return;
            }
            if (value.status !== 'completed') {
                phase = 'save';
                await patch({ ...common, status: 'processing', error: undefined });
                return;
            }
            const sources = taskImageSources(value);
            if (job.expectedImages && job.expectedImages !== sources.length) throw new SyntaxError('任务图片数量不一致');
            phase = 'save';
            if (!await patch({ ...common, status: 'saving', expectedImages: sources.length, error: undefined })) return;
            // Fail fast so a broken leg can reconnect while slow, healthy
            // siblings keep streaming. Each index owns at most one writer.
            phase = 'download';
            await Promise.all(sources.map((source, index) => download(job, work, source, index)));
            phase = 'save';
            await patch({ status: 'ready', error: undefined, retryAfter: undefined });
        } catch (error) {
            if (signal.aborted) return;
            const auth = phase === 'poll' && [401, 403].includes(error.status);
            const gone = phase === 'poll' && [404, 410].includes(error.status);
            const manual = error.code === 'IMAGE_RECONNECT';
            if (!manual && error.code !== 'ETIMEDOUT') work.useAlternate = false;
            if (!manual && phase !== 'download') diagnose(phase, error, error instanceof SyntaxError ? 'invalid-data' : undefined, !auth && !gone && job.status !== 'failed');
            if (!auth && !gone && job.status !== 'failed') {
                const now = Date.now();
                if (error.delay) work.notBefore = Math.max(work.notBefore, now + error.delay);
                work.manualAt = now + MANUAL_IDLE_MS;
                work.retryAt = now + (manual ? 0 : imageRetryDelay(work.failures++, error.delay));
            }
            if (job.status === 'failed') return;
            const update = { status: gone ? 'failed' : auth ? 'credentials' : 'waiting', retryAfter: work.notBefore > Date.now() ? work.notBefore : undefined,
                error: gone ? '任务不存在或已过期，请核对原 API Key。已保存的原图会保留。' : auth ? needsKey : phase === 'download' ? '正在继续取回缺少的原图。' : retrying,
                ...(gone && { outcome: error.status === 404 ? 'unknown' : 'failed', httpStatus: error.status }) };
            try { await patch(update); }
            catch (writeError) {
                if (!signal.aborted) {
                    Object.assign(job, update);
                    changed(job.id);
                    if (phase !== 'save') diagnose('save', writeError);
                }
            }
        }
    }
    async function stopWork(job) {
        stop(job.id);
        const work = active.get(job.id);
        if (!work) return;
        work.controller.abort();
        await Promise.allSettled([work.done, ...work.downloads.values()]);
        clearProgress(job, work);
        if (active.get(job.id) === work) active.delete(job.id);
    }
    function wakeJob(job) {
        const work = active.get(job.id);
        if (!work?.done) {
            if (job.status === 'credentials' || (job.status === 'waiting' && !timers.has(job.id))) void run(job);
            return;
        }
        // A restored session can arrive while the previous credential lookup
        // is still being committed. Recheck only if that lookup suspended work.
        if (work.recheck) return;
        work.recheck = true;
        void work.done.then(() => {
            if (job.status === 'credentials') void run(job);
        }).catch(error => diagnose('save', error));
    }
    function run(job, immediate) {
        if (closed || jobs.get(job.id) !== job || !job.remoteId || ended.has(job.status)) return;
        let work = active.get(job.id);
        if (!work) {
            work = { controller: new AbortController(), transfers: new Map(), downloads: new Map(), failures: 0,
                notBefore: job.retryAfter || 0, retryAt: 0 };
            active.set(job.id, work);
        }
        if (work.done || work.controller.signal.aborted) return work.done;
        stop(job.id);
        const remaining = Math.max(work.notBefore, work.retryAt) - Date.now();
        if (!immediate && remaining > 0 && !hasAllOriginals(job)) {
            backoff(job, work);
            return;
        }
        work.recheck = false;
        work.retryAt = 0;
        work.done = processResult(job, immediate, work).finally(() => {
            work.done = undefined;
            if (work.controller.signal.aborted) return;
            if (ended.has(job.status) || job.status === 'credentials') {
                clearProgress(job, work);
                // Settle any siblings before allowing removal of their files.
                if (!work.downloads.size) active.delete(job.id);
                return;
            }
            if (work.retryAt) {
                backoff(job, work);
            } else {
                work.failures = 0;
                schedule(job, job.pollMs);
            }
        });
        return work.done;
    }
    function resume(job) {
        const work = active.get(job.id);
        if (!work) return void run(job);
        for (const [index, { value, reconnect }] of work.transfers) {
            if (!reconnect) continue;
            update(job, work, index, { phase: 'reconnecting', receivedBytes: value.receivedBytes, totalBytes: value.totalBytes });
            reconnect();
        }
        if (work.done) wakeJob(job);
        else if (!work.retryAt || Date.now() >= work.manualAt) {
            work.retryAt = 0;
            void run(job);
        }
    }
    async function checkFiles(job) {
        if (!job.files.length) return;
        const bad = new Set();
        for (const file of job.files) if (!await files.valid(job, file)) bad.add(file);
        if (bad.size) await commit(job, current => ({ files: current.files.filter(file => !bad.has(file)),
            ...(current.status === 'ready' && { status: 'waiting', error: retrying }) }));
    }
    const restored = ready.then(async () => {
        await Promise.all([...jobs.values()].map(async job => {
            try {
                await checkFiles(job);
                if (job.expectedImages && !ended.has(job.status) && await channelFor(job)) {
                    const signal = new AbortController().signal;
                    for (let i = 0; i < job.expectedImages; i++) {
                        if (job.files.some(item => item.index === i)) { await files.committed(job, i); continue; }
                        if (job.imported?.includes(i)) continue;
                        try {
                            const item = await files.recover(job, i, signal, () => {});
                            if (item && await commit(job, { files: [...job.files, item] })) await files.committed(job, i);
                        } catch (error) { diagnose('save', error, undefined, true); }
                    }
                }
                if (job.status !== 'credentials') void run(job);
            } catch (error) { diagnose('save', error); }
        }));
    });
    restored.catch(() => {});

    // Only this explicit user action can perform a POST. The body is never
    // journalled. Once accepted, navigation cannot abort or replay the request.
    async function submit(id, url, headers, body) {
        await restored;
        if (!validId(id) || !isSubmission(url) || closed) throw Error('无效生图请求');
        const key = /^Bearer (.+)$/i.exec(headers.authorization)?.[1];
        if (!key) throw Error('缺少凭据');
        const job = { id, credential: digest(key), status: 'submitting', files: [], pollMs: MEDIA_POLL_INTERVAL_MS };
        job.account = identity(await channelFor(job));
        if (!await commit(job, job, false)) throw Error('不能重复提交生图任务');
        let value, response;
        try {
            response = await fetcher(url, { method: 'POST', headers: { Authorization: headers.authorization, Accept: 'application/json',
                'Content-Type': headers['content-type'] }, body, credentials: 'omit', redirect: 'error' });
            if (!response.ok) {
                await response.body?.cancel();
                throw failure(response.status);
            }
            value = await response.json();
            if (!validId(value?.task_id || value?.id)) throw new SyntaxError('缺少生图回执');
        } catch (error) {
            const rejected = error.status >= 400 && error.status < 500 && error.status !== 408;
            const message = rejected ? '服务未接受生图请求，请检查生成配置（HTTP ' + error.status + '）。' : awaiting;
            await commit(job, { status: rejected ? 'failed' : 'uncertain', error: message, httpStatus: error.status });
            return Response.json({ error: { message } }, { status: rejected ? error.status : 502 });
        }
        const delay = imagePollDelay(response.headers.get('retry-after'));
        const receipt = { remoteId: value.task_id || value.id, status: 'processing', pollMs: delay || job.pollMs,
            retryAfter: delay && Date.now() + delay, httpStatus: response.status, usage: readModelUsage(value.result) ?? readModelUsage(value),
            expiresAt: value.expires_at ? value.expires_at * 1000 : undefined };
        try { await commit(job, receipt, false); }
        catch (error) {
            // Pass the real receipt to the secondary durable store even on a disk error.
            Object.assign(job, receipt);
            diagnose('save', error);
        }
        if (value.status === 'completed' || terminalImageResult(value)) void run(job, { value, status: response.status, delay });
        else schedule(job, job.pollMs);
        changed(id);
        return Response.json({ task_id: job.remoteId, status: 'processing', expires_at: value.expires_at },
            { status: response.status, headers: delay ? { 'Retry-After': response.headers.get('retry-after') } : {} });
    }

    async function call(operation, input) {
        await restored;
        if (!validId(input?.id) || !validHash(input.credential)) throw Error('任务身份无效');
        const { id, remoteId, credential } = input;
        let job = jobs.get(id);
        if (!job && operation === 'track' && validId(remoteId)) {
            // Old renderer-only receipts are adopted without reconstructing a POST.
            const candidate = { id, remoteId, credential, files: [], status: input.paused ? 'paused' : 'processing',
                pollMs: Number.isFinite(input.pollMs) && input.pollMs > 0 ? input.pollMs : MEDIA_POLL_INTERVAL_MS };
            candidate.imported = [...new Set((Array.isArray(input.imported) ? input.imported : []).filter(i => Number.isSafeInteger(i) && i >= 0))];
            candidate.account = identity(await channelFor(candidate));
            if (await commit(candidate, candidate, false)) void run(candidate);
            job = jobs.get(id);
        }
        if (!job || job.credential !== credential) return;
        // If the renderer persisted a real receipt but the main vault still has the
        // pre-submit record, repair that record without creating a second task.
        if (operation === 'track' && job.status === 'uncertain' && !job.remoteId && validId(remoteId)) {
            if (!await channelFor(job)) return;
            await commit(job, { remoteId, status: input.paused ? 'paused' : 'processing', error: undefined }, false);
            void run(job);
        }
        if (remoteId && remoteId !== job.remoteId) return;
        if (operation === 'remove' || operation === 'imported') {
            if (operation === 'imported' && (job.status !== 'ready' || !Array.isArray(input.imported) ||
                job.remoteId !== remoteId || !job.expectedImages || new Set(input.imported).size !== job.expectedImages ||
                !job.files.every(file => input.imported.includes(file.index)) ||
                !input.imported.every(index => Number.isSafeInteger(index) && index >= 0 && index < job.expectedImages))) return;
            if (operation === 'remove' && (!ended.has(job.status) || job.status === 'submitting')) return;
            await stopWork(job);
            await serial(async () => {
                if (jobs.get(id) !== job) return;
                await files.clear(job);
                await vault.write(JSON.stringify({ version: 1, jobs: [...jobs.values()].filter(item => item !== job) }));
                jobs.delete(id);
            });
            return;
        }
        if (operation === 'pause' && job.remoteId && (!ended.has(job.status) || job.status === 'ready')) {
            await stopWork(job);
            await commit(job, { status: 'paused', error: '已暂停取图，可继续获取原任务结果' });
        }
        if (operation === 'resume' && job.remoteId) {
            if (job.status === 'paused') {
                await active.get(id)?.done;
                await commit(job, { status: 'processing', error: undefined });
            }
            resume(job);
        }
        if (!['track', 'state', 'resume', 'pause'].includes(operation)) throw Error('未知生图操作');
        if (job.remoteId && !['paused', 'failed', 'uncertain'].includes(job.status) && !await channelFor(job)) {
            return { remoteId: job.remoteId, status: 'credentials', error: needsKey, pollMs: job.pollMs, files: [] };
        }
        const { status, error, files: originals, expectedImages, pollMs, expiresAt, usage, httpStatus, outcome } = job;
        const transfers = Object.fromEntries(Array.from(active.get(id)?.transfers || [], ([index, record]) => [index, record.value]));
        return { status, error, transfers, files: originals, expectedImages, pollMs, expiresAt, usage, httpStatus, outcome, remoteId: job.remoteId };
    }

    async function request(request) {
        await restored;
        const match = /^\/image-inbox\/([\w-]+)\/(\d+)\/([a-f0-9]{64})$/.exec(new URL(request.url).pathname);
        if (request.method !== 'GET' || !match) return new Response(null, { status: 404 });
        const job = jobs.get(match[1]);
        const item = job?.files.find(file => file.index === Number(match[2]) && file.sha256 === match[3]);
        if (!item) return new Response(null, { status: 404 });
        if (!await channelFor(job)) return new Response(null, { status: 403 });
        const result = await files.read(job, item);
        if (result) return result;
        await checkFiles(job);
        void run(job);
        return new Response(null, { status: 404 });
    }

    return {
        submit, call, request, restored,
        async wake() {
            await restored;
            for (const job of jobs.values()) wakeJob(job);
        },
        async close() {
            closed = true;
            timers.forEach(clearTimeout);
            await Promise.allSettled([...jobs.values()].map(stopWork));
            await tail;
        },
    };
}
module.exports = { createImageTasks };
