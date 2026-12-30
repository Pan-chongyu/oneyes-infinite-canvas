const { randomUUID, createHash } = require('node:crypto');
const { join } = require('node:path');
const { lstat, mkdir, open, rename, stat, unlink } = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { Readable } = require('node:stream');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { videoErrorText, videoSiteRequestId, videoErrorCode, videoErrorRetryable, confirmedVideoGenerationFailure } = require('./video-errors.mjs');
const { createSaveReceipts, mp4, validator } = require('./video-save-receipt.cjs');
const { videoRetryAt } = require('./video-retry-after.mjs');
const { videoRequestDiagnostic, safeVideoDiagnostics } = require('./video-diagnostics.mjs');
const { readVideoModelUsage } = require('./model-usage.mjs');

const fingerprint = value => createHash('sha256').update(value).digest('hex');
const site = value => {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw Error('视频站点地址无效');
    return url.href.replace(/\/+$/, '');
};
const sameSite = (a, b) => site(a) === site(b) || /^https:\/\/(?:api\.)?oneyes\.ai(?:\/v1)?$/.test(site(a)) && /^https:\/\/(?:api\.)?oneyes\.ai(?:\/v1)?$/.test(site(b));
const api = base => /\/v1$/.test(base) ? base : base + '/v1';
const terminal = new Set(['failed', 'cancelled', 'missing', 'expired', 'unknown', 'not_submitted', 'confirmation']);
const message = value => videoErrorText(value);
function unwrap(value) {
    if (value?.code !== undefined) {
        if (![0, '0'].includes(value.code)) throw Error(message(value) || '站点返回视频错误');
        return value.data;
    }
    return value;
}
async function hashFile(path) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest('hex');
}
async function syncDirectory(directory) {
    // Windows does not expose directory fsync; file FlushFileBuffers still runs.
    if (process.platform === 'win32') return;
    const handle = await open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
}
function probeVideo(binary) {
    return async path => {
        const { stdout } = await promisify(execFile)(binary, ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-show_format', '-of', 'json', path], { windowsHide: true });
        const data = JSON.parse(stdout), video = data.streams?.find(stream => stream.codec_type === 'video');
        if (!video?.width || !video.height || !(Number(data.format?.duration) > 0)) throw Error('视频文件无法完整读取，已保留任务，请重试取回');
        const mimeType = data.format.tags?.major_brand?.trim() === 'qt' ? 'video/quicktime' :
            /webm/.test(data.format.format_name) ? 'video/webm' : 'video/mp4';
        return { width: video.width, height: video.height, durationMs: Number(data.format.duration) * 1000, mimeType };
    };
}

// The journal contains receipts and an irreversible credential identity, never
// API keys or expiring download URLs. Recovery only GETs the original task.
function createVideoTasks({ directory, vault, credentials, fetcher, receiptFetcher = fetcher, receiptCredentials = credentials, receiptNow, probe, changed = () => {}, report = () => {}, interval = 2500 }) {
    let jobs = [], queue = Promise.resolve(), closed = false;
    const active = new Map(), transientCredentials = new Map(), localChecks = new Map(), verifiedFiles = new Map();
    const serial = action => { const next = queue.then(action); queue = next.catch(() => {}); return next; };
    const files = join(directory, 'video-results');
    const resultPath = (job, temporary = false) => join(files, job.key + (temporary ? '.part' : '.video'));
    const ready = (async () => {
        const stored = await vault.read();
        if (stored) {
            const data = JSON.parse(stored);
            if (data.version !== 1 || !Array.isArray(data.jobs) || data.jobs.some(job => !/^[a-f0-9-]{36}$/.test(job.key))) throw Error('视频任务清单损坏，已保留原文件');
            jobs = data.jobs;
            // Public local record IDs are independent of private idempotency keys.
            if (jobs.some(job => !job.diagnosticId)) {
                for (const job of jobs) job.diagnosticId ||= randomUUID();
                await vault.write(JSON.stringify({ version: 1, jobs }));
            }
            for (const job of jobs) if (!job.taskId && (job.errorCode || job.error?.code) === 'creation_outcome_unknown') { job.state = 'unknown'; job.reason = videoErrorText({ code: 'creation_outcome_unknown' }); }
            for (const job of jobs) if (job.taskId && job.state === 'failed' && videoErrorRetryable({ code: job.errorCode || job.error?.code }) && !['failed', 'error', 'expired', 'cancelled', 'canceled'].includes(job.serverStatus)) {
                job.state = 'waiting'; job.reason = videoErrorText({ code: job.errorCode || job.error.code });
            }
            for (const job of jobs) if (!job.taskId && ['prepared', 'submitting'].includes(job.state)) { job.state = 'unknown'; job.reason = '上次提交未取得可靠回执，请先核对官网任务和用量；不会自动重新生成'; }
            for (const job of jobs) if (!job.taskId && job.state === 'throttled') { job.state = 'not_submitted'; job.reason = '上次请求因大素材繁忙未提交上游，等待已被退出中断。原幂等键与参数已保留；不会自动重建或重新生成'; }
        }
        await mkdir(files, { recursive: true, mode: 0o700 });
        let revised = false;
        for (const job of jobs) {
            if (closed) break;
            if (job.state !== 'saved') continue;
            // Freeze the old record's original save date before local recovery
            // rewrites updatedAt. A repair must not start another receipt window.
            if (job.resultSavedAt == null) {
                const originalSaveTime = job.saveReceipt?.savedAt ?? job.updatedAt ?? job.createdAt;
                if (Number.isFinite(originalSaveTime)) {
                    job.resultSavedAt = originalSaveTime;
                    revised = true;
                }
            }
            const issue = await localIssue(job);
            if (issue) { Object.assign(job, lostResult(job, issue)); revised = true; }
        }
        if (revised) await vault.write(JSON.stringify({ version: 1, jobs }));
    })();
    ready.catch(error => report('load', error));
    const view = () => jobs.map(({ saveReceipt, resultSavedAt, ...job }) => ({ ...job,
        diagnostics: safeVideoDiagnostics(job.diagnostics, job.state === 'failed' && !job.taskId ? job.references : undefined),
        reason: job.reason ? videoErrorText(job.reason, { state: job.state }) : undefined, parameters: { ...job.parameters } }));
    async function save() { await vault.write(JSON.stringify({ version: 1, jobs })); changed(view()); }
    const get = key => { const job = jobs.find(item => item.key === key); if (!job) throw Error('视频任务不存在'); return job; };
    async function persistPatch(job, values, notify = true) {
        const next = { ...job, ...values };
        if (next.reason) next.reason = videoErrorText(next.reason, { state: next.state });
        await vault.write(JSON.stringify({ version: 1, jobs: jobs.map(item => item === job ? next : item) }));
        Object.assign(job, next);
        if (notify) changed(view());
    }
    const receipts = createSaveReceipts({
        credentials: receiptCredentials, fetcher: receiptFetcher, now: receiptNow,
        allJobs: () => jobs,
        validFile: async job => !await localIssue(job) && await mp4(resultPath(job)),
        persist: (job, previous, next) => serial(async () => {
            if (closed || job.saveReceipt !== previous || validator(job) !== next.tag) return false;
            await persistPatch(job, { saveReceipt: next }, false);
            return true;
        }),
    });
    const patch = (job, values) => serial(() => persistPatch(job, { ...values, updatedAt: Date.now() }));
    function callObservation(job, data, status) {
        if (!job.modelCall) return {};
        const usage = readVideoModelUsage(data);
        return { modelCall: { ...job.modelCall, ...(usage && { usage: { ...job.modelCall.usage, ...usage } }), ...(status && { httpStatus: status }) } };
    }
    async function diagnostic(job, phase, url, data, response) {
        await patch(job, { diagnostics: { ...safeVideoDiagnostics(job.diagnostics), [phase]: videoRequestDiagnostic(url, data, response.headers, response.status) }, ...(phase === 'poll' ? callObservation(job, data, response.status) : {}) });
    }
    async function credential(job) {
        const available = await credentials();
        return available.find(item => item.id === job.channelId && sameSite(item.baseUrl, job.site) && fingerprint(item.apiKey || '') === job.credential && (!job.accountId || item.oneYes?.accountId === job.accountId))
            || transientCredentials.get(job.key);
    }
    async function readJson(job, url, headers, signal) {
        const response = await fetcher(url, { method: 'GET', headers, signal, redirect: 'manual', credentials: 'omit' });
        const retryAt = videoRetryAt(response.headers.get('retry-after'));
        if (!response.ok) {
            const text = await response.text(); await diagnostic(job, 'poll', url, text, response);
            throw responseError(text, response, url, 'query');
        }
        let data;
        try { data = response.status === 202 ? await response.json().catch(() => ({})) : await response.json(); }
        catch (error) { await diagnostic(job, 'poll', url, undefined, response); throw error; }
        await diagnostic(job, 'poll', url, data, response);
        return { data: unwrap(data), httpStatus: response.status, retryAt, requestId: videoSiteRequestId(url, response.headers) };
    }
    function responseError(data, response, url, phase) {
        const code = videoErrorCode(data);
        return Object.assign(Error(videoErrorText(data, { status: response.status, stage: phase === 'query' ? 'poll' : 'download', requestId: videoSiteRequestId(url, response.headers) })), {
            status: response.status, phase, retryAt: videoRetryAt(response.headers.get('retry-after')),
            retryable: ![401, 403, 404, 410].includes(response.status) && videoErrorRetryable(data),
            errorCode: code,
            terminalState: code === 'video_task_expired' ? 'expired' : code === 'video_task_canceled' ? 'cancelled' : undefined,
        });
    }
    async function resultSource(job, current, signal) {
        const base = job.site;
        if (job.provider === 'gemini') {
            const root = /\/v1(?:beta)?$/.test(base) ? base : base + '/v1beta';
            // Operation names are paths below this exact site, never full URLs.
            if (!/^(?:[A-Za-z0-9._~-]+\/)*operations\/[A-Za-z0-9._~-]+$/.test(job.taskId) || job.taskId.split('/').some(part => part === '.' || part === '..')) throw Error('Gemini 任务回执路径无效');
            const { data, requestId, retryAt } = await readJson(job, root + '/' + job.taskId, { 'x-goog-api-key': current.apiKey }, signal);
            if (data.error) return { error: videoErrorText(data, { requestId }), state: 'failed' };
            if (!data.done) return { retryAt };
            const uri = data.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
            if (!uri) throw Error('原任务已结束，但上游尚未提供视频下载入口，请重试查询');
            const url = new URL(uri);
            // Native Gemini media endpoints use the same Google API host. Never
            // forward the key to a third-party URI supplied in a response.
            const trusted = url.origin === new URL(base).origin && url.pathname.startsWith('/v1');
            url.searchParams.delete('key');
            return { url: url.href, headers: trusted ? { 'x-goog-api-key': current.apiKey } : {} };
        }
        const path = '/videos/' + encodeURIComponent(job.taskId), headers = { Authorization: 'Bearer ' + current.apiKey };
        const { data, requestId, retryAt, httpStatus } = await readJson(job, api(base) + path, headers, signal);
        if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(data.status)) {
            const state = data.status === 'canceled' ? 'cancelled' : data.status === 'error' ? 'failed' : data.status;
            return { error: videoErrorText(data, { state, requestId }), state, errorCode: videoErrorCode(data), serverStatus: data.status,
                confirmedGenerationFailure: confirmedVideoGenerationFailure(data, job.taskId, httpStatus) };
        }
        if (['queued', 'processing', 'pending', 'in_progress'].includes(data.status)) return { retryAt };
        if (data.status !== 'completed' && data.video?.respect_moderation === false) return { error: videoErrorText(data.error ? data : { code: 'content_policy' }, { requestId }), state: 'failed' };
        const source = [data.video?.url, data.video_url, data.result_url, data.url, data.content?.video_url, data.content?.url].find(value => typeof value === 'string' && /^(?:https?:\/\/|\/v1\/videos\/)/.test(value));
        if (!source && !['completed', 'done', 'succeeded', 'success'].includes(data.status)) return { retryAt };
        const relay = api(base) + path + '/content';
        if (!source) return { url: relay, headers };
        const url = new URL(source, base), original = new URL(base);
        const isRelay = (url.origin === original.origin || /^https:\/\/(?:api\.)?oneyes\.ai$/.test(url.origin) && /^https:\/\/(?:api\.)?oneyes\.ai$/.test(original.origin)) && url.pathname === new URL(relay).pathname;
        return isRelay ? { url: relay, headers } : { url: url.href, headers: {} };
    }
    function fileIdentity(file, digest) {
        return [file.size, file.ino, file.mtimeMs, file.ctimeMs, digest].join(':');
    }

    async function localIssue(job, temporary = false) {
        try {
            const path = resultPath(job, temporary), file = await lstat(path), digest = job.result?.sha256;
            if (!file.isFile() || !file.size || file.size !== job.result?.bytes || !/^[a-f0-9]{64}$/.test(digest)) return 'damaged';
            const identity = fileIdentity(file, digest);
            if (!temporary && verifiedFiles.get(job.key) === identity) return;
            if (await hashFile(path) !== digest || fileIdentity(await lstat(path), digest) !== identity) return 'damaged';
            if (!temporary) verifiedFiles.set(job.key, identity);
        } catch (error) {
            return error.code === 'ENOENT' ? 'missing' : 'unreadable';
        }
    }

    function lostResult(job, localFileIssue) {
        verifiedFiles.delete(job.key);
        const code = 'local_video_' + localFileIssue;
        return { state: job.taskId ? 'download_error' : 'missing', localFileIssue, errorCode: code,
            reason: videoErrorText({ code }), result: undefined, canvasAttachment: undefined, retryAt: undefined, updatedAt: Date.now() };
    }

    async function checkLocalResult(job) {
        if (closed) return false;
        if (localChecks.has(job.key)) return localChecks.get(job.key);
        const check = (async () => {
            if (job.state !== 'saved') return false;
            const issue = await localIssue(job);
            if (closed) return false;
            if (!issue) return true;
            await patch(job, lostResult(job, issue));
            void run(job);
            return false;
        })().finally(() => localChecks.delete(job.key));
        localChecks.set(job.key, check);
        return check;
    }

    async function preservePreviousResult(job) {
        const path = resultPath(job);
        try { await lstat(path); }
        catch (error) { if (error.code === 'ENOENT') return; throw error; }
        await rename(path, join(files, job.key + '.' + randomUUID() + '.previous-video'));
        await syncDirectory(files);
    }

    async function verified(job, path) {
        const metadata = await lstat(path);
        if (!metadata.isFile() || !metadata.size) throw Error('视频文件不可读');
        const data = await probe(path);
        return { ...data, bytes: metadata.size, sha256: await hashFile(path), storageKey: 'video-job:' + job.key, url: 'oneyes-canvas://app/video-tasks/' + job.key + '/content' };
    }
    async function download(job, source, signal) {
        const url = new URL(source.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error('视频下载地址无效');
        let offset = 0;
        try { offset = (await stat(resultPath(job, true))).size; } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (!job.etag || job.etag.startsWith('W/')) offset = 0;
        const response = await fetcher(url.href, { method: 'GET', redirect: Object.keys(source.headers).length ? 'manual' : 'follow', credentials: 'omit', headers: { ...source.headers, ...(offset ? { Range: `bytes=${offset}-`, 'If-Range': job.etag } : {}) }, signal });
        if (offset && response.status === 416) {
            const data = await response.text();
            await diagnostic(job, 'download', url.href, data, response);
            await patch(job, { etag: undefined });
            throw responseError(data, response, url.href, 'download');
        }
        if (!response.ok || !response.body || /json|text\/|html/i.test(response.headers.get('content-type') || '')) {
            const text = await response.text(); await diagnostic(job, 'download', url.href, text, response);
            throw responseError(text, response, url.href, 'download');
        }
        await diagnostic(job, 'download', url.href, undefined, response);
        const range = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/), etag = response.headers.get('etag');
        if (response.status === 206 && (!offset || !range || Number(range[1]) !== offset || Number(range[2]) < offset || Number(range[2]) >= Number(range[3]) || etag !== job.etag)) {
            await response.body.cancel(); await unlink(resultPath(job, true)).catch(error => { if (error.code !== 'ENOENT') throw error; });
            throw Error('续传校验不一致，已保留原任务，下次重新下载同一结果');
        }
        const append = offset > 0 && response.status === 206;
        const expected = range ? Number(range[3]) : Number(response.headers.get('content-length')) || undefined;
        await patch(job, { state: 'downloading', reason: undefined, etag: etag || undefined });
        const handle = await open(resultPath(job, true), append ? 'a' : 'w', 0o600);
        try {
            for await (const chunk of response.body) { signal.throwIfAborted(); await handle.writeFile(chunk); }
            await handle.sync();
        } finally { await handle.close(); }
        if (expected && (await stat(resultPath(job, true))).size !== expected) throw Error('视频下载不完整，已保留原任务等待恢复');
        await patch(job, { state: 'saving' });
        const result = await verified(job, resultPath(job, true));
        signal.throwIfAborted();
        await saveResult(job, result, true);
    }

    async function saveResult(job, result, move = false) {
        // Record the expected hash before publishing the renamed file.
        if (job.state !== 'saving' || job.result?.sha256 !== result.sha256) await patch(job, { state: 'saving', result });
        if (move) {
            await preservePreviousResult(job);
            await rename(resultPath(job, true), resultPath(job));
        }
        await syncDirectory(files);
        if (await localIssue(job)) throw Error(videoErrorText({ code: 'local_video_damaged' }));
        await patch(job, { state: 'saved', result, resultSavedAt: job.resultSavedAt ?? Date.now(), reason: undefined, errorCode: undefined, localFileIssue: undefined, etag: undefined });
    }
    async function run(job) {
        if (closed || active.has(job.key) || !job.taskId || job.state === 'saved' || terminal.has(job.state) || job.retryAt > Date.now()) return;
        const controller = new AbortController(); let finish;
        controller.done = new Promise(resolve => { finish = resolve; }); active.set(job.key, controller);
        try {
            // Finish a verified write interrupted before or after the file was renamed.
            if (job.result) {
                const finalIssue = await localIssue(job);
                if (!finalIssue || !await localIssue(job, true)) {
                    await saveResult(job, job.result, Boolean(finalIssue));
                    return;
                }
            } else if (job.state === 'saving' && !job.localFileIssue) {
                // Older versions only renamed the file after probing it.
                const legacy = await verified(job, resultPath(job)).catch(() => undefined);
                if (legacy) {
                    await saveResult(job, legacy);
                    return;
                }
            }
            const current = await credential(job);
            if (!current) { if (job.state !== 'credentials') await patch(job, { state: 'credentials', reason: '请恢复提交时的站点、账号和 API Key；不会切换账号查询此任务' }); return; }
            if (job.authRejected) return;
            await patch(job, { state: 'querying', retryAt: undefined, confirmedGenerationFailure: undefined });
            const source = await resultSource(job, current, controller.signal);
            if (source.error) { await patch(job, { state: source.state, reason: source.error, errorCode: source.errorCode,
                serverStatus: source.serverStatus, confirmedGenerationFailure: source.confirmedGenerationFailure }); return; }
            if (!source.url) { await patch(job, { state: 'pending', reason: undefined, errorCode: undefined, retryAt: source.retryAt }); return; }
            try { await download(job, source, controller.signal); }
            catch (error) { error.phase ||= 'download'; throw error; }
        } catch (error) {
            if (closed || controller.signal.aborted && error.name === 'AbortError') return;
            const state = error.terminalState || (error.retryable ? (error.phase === 'download' ? 'download_error' : 'waiting')
                : error.phase === 'query' && [404, 410].includes(error.status) ? (error.status === 404 ? 'missing' : 'expired')
                : [401, 403].includes(error.status) && error.phase === 'query' ? 'credentials'
                : error.phase === 'query' && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status) ? 'failed'
                : ['ENOSPC', 'EACCES', 'EPERM', 'EIO', 'EROFS'].includes(error.code) ? 'save_error'
                : error.phase === 'download' ? 'download_error' : 'waiting');
            const reason = videoErrorText(error, { state, stage: error.phase === 'download' ? 'download' : 'poll' });
            report(state, error);
            await patch(job, { state, reason, errorCode: error.errorCode, retryAt: Number.isFinite(error.retryAt) ? error.retryAt : undefined, ...(state === 'credentials' ? { authRejected: true } : {}) }).catch(error => { changed(view()); report('save', error); });
        } finally {
            active.delete(job.key);
            finish();
            // A wake can race the tail of a cancelled GET. Its tick skips active
            // jobs, so re-check this original task once the old writer is gone.
            if (!closed && controller.signal.aborted) void run(job);
        }
    }
    const tick = async () => {
        await ready;
        if (closed) return;
        for (const job of jobs) void run(job);
        receipts.tick();
    };
    const timer = setInterval(() => { void tick().catch(error => report('load', error)); }, interval); timer.unref?.();
    void tick().catch(() => {});
    return {
        async list() { await ready; return view(); },
        async prepare(input) {
            await ready;
            const base = site(input.site);
            if (!input.apiKey || !input.channelId || !['openai', 'gemini'].includes(input.provider) || typeof input.model !== 'string') throw Error('视频恢复信息无效');
            const key = randomUUID();
            const job = { key, diagnosticId: randomUUID(), idempotencyKey: key, retryLargeMaterial: input.retryLargeMaterial === true, model: input.model, site: base, channelId: input.channelId, accountId: input.accountId, credential: fingerprint(input.apiKey), provider: input.provider,
                parameters: Object.fromEntries(['prompt', 'size', 'vquality', 'videoSeconds', 'videoMode', 'videoGenerateAudio', 'videoWatermark',
                    'videoOutputFormat', 'videoReferenceTask', 'videoFrameRole'].map(key => [key, String(input.parameters?.[key] ?? '')])),
                references: (input.references || []).map(item => ({ id: item.id, ...(['image', 'video', 'audio'].includes(item.kind) && { kind: item.kind }), storageKey: item.storageKey })),
                target: input.target && { projectId: String(input.target.projectId), nodeId: String(input.target.nodeId) }, createdAt: Date.now(), state: 'prepared' };
            // Transient credentials support a just-entered manual key. A cold
            // start still requires the user's existing secure config vault.
            transientCredentials.set(job.key, { apiKey: input.apiKey });
            await serial(async () => { jobs.push(job); await save(); }); return job.key;
        },
        async beforeSubmit(key, url, headers, body) {
            await ready; const job = get(key), parsed = new URL(url);
            if (!['prepared', 'throttled'].includes(job.state) || !sameSite(parsed.origin + new URL(job.site).pathname.replace(/\/$/, ''), job.site)
                || fingerprint(headers.Authorization?.replace(/^Bearer /, '') || headers.authorization?.replace(/^Bearer /, '') || headers['x-goog-api-key'] || '') !== job.credential) throw Error('视频提交关联校验失败，已停止重复提交');
            const idempotency = headers['Idempotency-Key'] || headers['idempotency-key'];
            const contentType = headers['Content-Type'] || headers['content-type'];
            if (idempotency && idempotency !== job.idempotencyKey) throw Error('原视频幂等键不一致，已停止提交');
            const root = new URL(job.site).pathname.replace(/\/$/, '');
            if (!parsed.pathname.startsWith(root + '/') || !/(?:\/videos(?:\/generations|\/edits)?|:predictLongRunning)$/.test(parsed.pathname)) throw Error('视频提交路径无效');
            let sent;
            if (body) {
                const request = new Response(body, { headers });
                const data = /multipart\/form-data/i.test(request.headers.get('content-type') || '') ? Object.fromEntries(await request.formData()) : await request.json();
                sent = Object.fromEntries(['model', 'duration', 'seconds', 'resolution', 'size', 'aspect_ratio', 'ratio', 'parameters'].filter(key => data[key] !== undefined).map(key => [key, data[key]]));
            }
            await serial(async () => {
                const hash = body ? fingerprint(Buffer.from(body)) : undefined;
                if (job.state !== 'prepared' && !(job.state === 'throttled' && job.retryLargeMaterial && idempotency === job.idempotencyKey && job.requestHash === hash && job.requestUrl === parsed.href && job.requestContentType === contentType && job.retryAt <= Date.now())) throw Error('此视频已提交、原请求发生变化或尚未到重试时间，已停止重复提交');
                const now = Date.now();
                Object.assign(job, { state: 'submitting', submittedAt: now, updatedAt: now, sentParameters: sent, requestHash: hash, requestUrl: parsed.href, requestContentType: contentType, modelCall: job.modelCall || { startedAt: now } });
                await save();
            });
        },
        async receipt(key, response) {
            const job = get(key);
            let data;
            try { data = await response.clone().json(); } catch { /* Preserve uncertain submission, never replay. */ }
            const previous = safeVideoDiagnostics(job.diagnostics);
            const latest = videoRequestDiagnostic(job.requestUrl || job.site, data, response.headers, response.status, {
                extensionSource: job.parameters.videoMode === 'reference' && job.parameters.videoReferenceTask === 'extend_source',
            });
            // Only the references actually sent can validate a public zero-based position.
            if (latest.referenceIssues && job.references?.every(item => item.kind)) {
                const checked = latest.referenceIssues.filter(issue =>
                    issue.index < job.references.filter(item => item.kind === issue.kind).length);
                latest.referenceIssues = checked.length ? checked : undefined;
            }
            // Correlate the original bridge attempt while keeping the actual outcome of this response.
            const diagnostics = { ...previous, submit: { ...latest, bridgeRequestId: previous.submit?.bridgeRequestId || latest.bridgeRequestId } };
            const observation = callObservation(job, data, response.status);
            if (job.retryLargeMaterial && response.status === 429 && (data?.error?.code || data?.code) === 'large_material_busy') {
                await patch(job, { ...observation, diagnostics, state: 'throttled', retryAt: videoRetryAt(response.headers.get('retry-after')) ?? Date.now() + 5000, reason: '大素材通道繁忙，尚未提交上游；按服务器要求等待，随后使用同一幂等键提交原请求' }); return;
            }
            try { data = unwrap(data); } catch { /* Retain uncertain response without replaying it. */ }
            const id = data?.request_id || data?.id || data?.name;
            if (response.ok && typeof id === 'string' && id) {
                await patch(job, { ...observation, diagnostics, taskId: id, state: 'pending' }); void run(job); return;
            }
            const uncertain = String(data?.error?.code ?? data?.code ?? data?.error?.type ?? '').toLowerCase() === 'creation_outcome_unknown' || response.status === 409 && !videoErrorCode(data);
            const state = !uncertain && response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status) ? 'failed' : 'unknown';
            const errorCode = latest.errorCode || videoErrorCode(data);
            const reason = videoErrorText(latest.referenceIssues ? { code: errorCode } : data,
                { state, status: response.status, requestId: videoSiteRequestId(job.site, response.headers) });
            await patch(job, { ...observation, diagnostics, state, errorCode, reason });
        },
        async submissionError(key, reason) {
            await ready; const job = get(key);
            if (job.taskId || terminal.has(job.state)) return;
            if (job.state === 'throttled') { await patch(job, { state: 'not_submitted', reason: '大素材繁忙等待已中断，尚未提交上游；原幂等键与参数保留，不会自动重新生成' }); return; }
            await patch(job, { state: job.state === 'prepared' ? 'failed' : 'unknown', reason: job.state === 'prepared' ? reason : '提交结果不确定，请先核对官网任务与用量；不会自动重新生成' });
        },
        async adopt(input) {
            await ready;
            if (!input.taskId) throw Error('缺少历史任务 ID，无法安全恢复');
            const existing = jobs.find(job => job.taskId === input.taskId && job.provider === input.provider && job.credential === fingerprint(input.apiKey) && sameSite(job.site, input.site));
            if (existing) {
                if (!existing.target && input.target) await patch(existing, { target: input.target }); return existing.key;
            }
            const key = await this.prepare(input), job = get(key);
            await patch(job, { taskId: String(input.taskId), state: 'confirmation', legacy: true, reason: '历史任务未记录原账号身份。请先确认当前渠道属于原提交账号，再点击“确认原账号并恢复”；不会重新生成' }); return key;
        },
        async attachResult(input) {
            await ready;
            const job = jobs.find(item => item.key === input?.key);
            if (closed || !job?.target || !job.taskId || !job.result || job.target.projectId !== input.projectId || job.target.nodeId !== input.nodeId ||
                job.taskId !== input.taskId || job.result.sha256 !== input.sha256 || !await checkLocalResult(job)) return false;
            const attached = await serial(async () => {
                if (closed || job.state !== 'saved' || job.result?.sha256 !== input.sha256) return false;
                if (job.canvasAttachment !== input.sha256) {
                    try { await persistPatch(job, { canvasAttachment: input.sha256 }); }
                    catch { throw Error('无法确认视频已保存到画布'); }
                }
                return true;
            });
            if (attached) receipts.attach(job);
            return attached;
        },
        async retry(key) {
            await ready; const job = get(key);
            if (closed) return view();
            if ((job.state === 'saved' && await checkLocalResult(job)) || closed) return view();
            if (!job.taskId) throw Error('没有任务 ID，不能自动重建付费任务；请先核对官网任务与用量');
            if (job.state !== 'saved' && !active.has(key)) await patch(job, { state: 'pending', reason: undefined, authRejected: undefined });
            void run(job); return view();
        },
        // Main process only. Editing and export are read-only, and cannot
        // trigger recovery, submission, or a saved-file acknowledgement.
        async savedOriginal(key) {
            await ready;
            const job = !closed && jobs.find(item => item.key === key);
            if (!job || job.state !== 'saved' || !job.result || !/^[a-f0-9-]{36}$/.test(key)) return null;
            const { bytes, mimeType, sha256 } = job.result;
            return { video: resultPath(job), file: key, bytes, mime: mimeType, digest: sha256 };
        },
        async request(request) {
            await ready;
            if (closed) return new Response(null, { status: 503 });
            const match = new URL(request.url).pathname.match(/^\/video-tasks\/([a-f0-9-]{36})\/content$/);
            if (!match || !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 });
            const job = jobs.find(item => item.key === match[1]);
            if (!job) return new Response(null, { status: 404 });
            if (!await checkLocalResult(job) || job.state !== 'saved') return new Response(null, { status: 409 });
            const path = resultPath(job), size = job.result.bytes;
            const range = request.headers.get('range')?.match(/^bytes=(\d+)-(\d*)$/), start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
            if (start > end || start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
            return new Response(request.method === 'HEAD' ? null : Readable.toWeb(createReadStream(path, { start, end })), { status: range ? 206 : 200,
                headers: { 'Content-Type': job.result.mimeType, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes', ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) } });
        },
        wakeReceipts() { receipts.wake(); receipts.tick(); },
        async wake() {
            receipts.wake(); transientCredentials.clear(); await ready;
            for (const controller of active.values()) controller.abort();
            await serial(async () => { for (const job of jobs) delete job.authRejected; });
            return tick();
        },
        async close() {
            closed = true; clearInterval(timer);
            const workers = [...active.values()]; for (const controller of workers) controller.abort();
            // A retiring worker must release all journal access before the next instance opens it.
            await Promise.allSettled([ready, receipts.close(), ...localChecks.values(), ...workers.map(controller => controller.done)]);
            await queue;
        },
    };
}
module.exports = { createVideoTasks, probeVideo };
