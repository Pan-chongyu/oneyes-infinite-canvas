import { videoErrorCode, videoErrorMessages, videoErrorText, videoSiteRequestId } from './video-errors.mjs';

const phases = ['submit', 'poll', 'download'];
/** @typedef {{kind: 'image'|'video'|'audio', index: number, code: string}} VideoReferenceIssue */
/** @typedef {{id: string, kind: VideoReferenceIssue['kind'], index: number, version: string}} VideoReferencePosition */
/** @typedef {ReturnType<typeof videoRequestDiagnostic> & {referenceCandidates?: Pick<VideoReferenceIssue, 'kind'|'index'>[]}} VideoDiagnostic */
/** @typedef {{model: string, diagnostic: VideoDiagnostic, candidates?: VideoReferencePosition[], bindings: {id: string, kind: VideoReferenceIssue['kind'], index?: number, version: string, code: string}[]}} VideoMaterialFeedback */
const bridgeId = value => typeof value === 'string' && /^br_[a-f0-9]{32}$/.test(value) ? value : undefined;
const gatewayId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : undefined;
const publicCode = value => typeof value === 'string' && Object.hasOwn(videoErrorMessages, value) ? value : undefined;
const materialCodes = new Set(['invalid_reference', 'invalid_reference_format', 'unsupported_media', 'unsupported_reference_media',
    'invalid_reference_dimensions', 'reference_unavailable', 'reference_required', 'reference_upload_required', 'reference_upload_failed',
    'too_many_references', 'material_count', 'material_conflict', 'media_too_large', 'reference_person_policy_rejected']);
const fields = { reference_images: 'image', images: 'image', reference_videos: 'video', videos: 'video', reference_audios: 'audio', audios: 'audio' };
const videoSubmitUrl = /^(?:https:\/\/(?:api\.)?oneyes\.ai|oneyes-canvas:\/\/app\/oneyes-api)\/v1\/videos(?:\/(?:generations|edits))?\/?(?:\?[^#]*)?$/i;
const messageKinds = { 图片: 'image', 视频: 'video', 音频: 'audio' };
export const isVideoMaterialCode = value => typeof value === 'string' && materialCodes.has(value);
function referenceIssues(error, code, extensionSource = false) {
    if (!error || typeof error !== 'object') return;
    const input = Array.isArray(error.reference_errors) ? [...error.reference_errors, error] : [error];
    /** @type {VideoReferenceIssue[]} */
    const issues = [];
    for (const item of input) {
        // A valid list describes the affected files. Use the single field when no valid list entry exists.
        if (item === error && issues.length) break;
        // The typed list is authoritative. Never substitute a prose or field
        // position for a contradictory or malformed typed index.
        const typed = item !== error && (item?.kind != null || item?.index != null);
        const field = !typed && typeof item?.param === 'string' && /^(?:body\.)?([a-z_]+)(?:\[(\d+)\]|\.(\d+))$/.exec(item.param);
        const single = !typed && ['first_frame', 'last_frame', 'image'].includes(item?.param);
        // Only field-relative indexes exclude the dedicated source. Typed indexes and
        // previously normalized issues are already in submission order.
        const source = extensionSource && !typed && ['extend_video', 'extend_video_url'].includes(item?.param);
        const kind = source ? 'video' : single ? 'image' : field ? Object.hasOwn(fields, field[1]) && fields[field[1]] : item?.kind;
        const index = source ? 0 : single ? Number(item.param === 'last_frame') :
            field ? Number(field[2] ?? field[3]) + Number(extensionSource && kind === 'video') : item?.index;
        if (!['image', 'video', 'audio'].includes(kind) || !Number.isSafeInteger(index) || index < 0 || index >= Number.MAX_SAFE_INTEGER) continue;
        const raw = item === error ? code : item?.code ?? code;
        const reason = isVideoMaterialCode(raw) ? raw : 'invalid_reference';
        if (!issues.some(issue => issue.kind === kind && issue.index === index && issue.code === reason)) issues.push({ kind, index, code: reason });
    }
    return issues.length ? issues : undefined;
}

/** Sub2API can strip the structured fields. Extract only the bridge's fixed heading.
 * @returns {VideoReferenceIssue[] | undefined} */
function referenceIssueFromMessage(url, status, error, code) {
    if (!isVideoMaterialCode(code) || !(status >= 400 && status < 600) || !videoSubmitUrl.test(url) || typeof error?.message !== 'string') return;
    // An invalid explicit location must not be replaced by a different target from prose.
    if (error.param || error.kind != null || error.index != null ||
        (error.reference_errors != null && (!Array.isArray(error.reference_errors) || error.reference_errors.length))) return;
    const match = /^参考(图片|视频|音频) ([1-9]\d?|100)，/.exec(error.message);
    if (match) return [{ kind: messageKinds[match[1]], index: Number(match[2]) - 1, code }];
}
const privateIdentifier = value => /\b(?:sk[-_]|Bearer\s|api[-_ ]?key|access[_-]?token)/i.test(value);
const time = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
const localTime = value => time(value) && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : undefined;
function json(value) { if (typeof value !== 'string') return value; try { return JSON.parse(value); } catch { return undefined; } }

/** Keep only the latest response per phase; never retain request/response bodies.
 * Read the message prefix only when the caller can validate the positions against the submitted files.
 * @param {string} url @param {any} data @param {any} headers @param {number} status
 * @param {{readReferencePrefix?: boolean, extensionSource?: boolean}} [options] */
export function videoRequestDiagnostic(url, data, headers, status, options) {
    data = json(data);
    const trusted = /^https:\/\/(?:api\.)?oneyes\.ai(?:\/|$)|^oneyes-canvas:\/\/app\/oneyes-api(?:\/|$)/i.test(url);
    const header = headers?.get?.('x-request-id') ?? headers?.['x-request-id'] ?? headers?.['X-Request-Id'];
    const failed = status >= 400 || ['failed', 'error', 'expired', 'cancelled', 'canceled'].includes(data?.status || data?.data?.status);
    const outer = failed ? publicCode(videoErrorCode(data)) : undefined;
    const stage = data?.error?.stage;
    // Only definite rejections may become attachment errors. An uncertain
    // submission must keep its recovery state even if the response has fields.
    const rejected = trusted && status >= 400 && status < 500 && ![408, 429].includes(status) &&
        outer !== 'creation_outcome_unknown' && !(status === 409 && !videoErrorCode(data));
    const issues = rejected && (isVideoMaterialCode(outer) || videoSubmitUrl.test(url))
        ? referenceIssues(data?.error, outer, options?.extensionSource) ?? (options?.readReferencePrefix ? referenceIssueFromMessage(url, status, data?.error, outer) : undefined)
        : undefined;
    const code = issues && !isVideoMaterialCode(outer) ? 'invalid_reference' : outer;
    return {
        at: Date.now(),
        bridgeRequestId: trusted ? bridgeId(data?.bridge_request_id) || bridgeId(header) : undefined,
        gatewayRequestId: trusted ? videoSiteRequestId(url, headers || {}) : undefined,
        errorCode: code,
        referenceIssues: issues,
        uploadCompleted: trusted && stage === 'submit' && data?.error?.upload_completed === true && isVideoMaterialCode(code) ? true : undefined,
        message: failed ? videoErrorText(issues ? { code } : data, { status }) : undefined,
    };
}

// A crash can interrupt the renderer before it stores feedback on the node.
// Use only the original submission order. Older untyped lists are ambiguous.
function candidatePositions(references) {
    if (!Array.isArray(references) || !references.length) return;
    const counts = { image: 0, video: 0, audio: 0 };
    const positions = [];
    for (const item of references) {
        const kind = item?.kind;
        if (typeof kind !== 'string' || !Object.hasOwn(counts, kind)) return;
        positions.push({ kind, index: counts[kind]++ });
    }
    return positions;
}

/** Revalidate persisted/IPC data before copying it into a project or clipboard.
 * @param {any} value @param {any[]} [references] */
export function safeVideoDiagnostics(value, references) {
    /** @type {Record<string, VideoDiagnostic>} */
    const output = {};
    for (const phase of phases) {
        const item = value?.[phase];
        if (!time(item?.at)) continue;
        const material = isVideoMaterialCode(item.errorCode);
        const issues = material ? referenceIssues({ reference_errors: item.referenceIssues }, item.errorCode) : undefined;
        output[phase] = { at: item.at, bridgeRequestId: bridgeId(item.bridgeRequestId), gatewayRequestId: gatewayId(item.gatewayRequestId),
            errorCode: publicCode(item.errorCode), message: item.message ? videoErrorText(item.message) : undefined,
            referenceIssues: issues,
            referenceCandidates: phase === 'submit' && material && !issues ? candidatePositions(references ?? item.referenceCandidates) : undefined,
            uploadCompleted: item.uploadCompleted === true && material ? true : undefined };
    }
    return output;
}

/** A deliberately separate whitelist from ordinary node/project JSON. @param {any} job */
export function videoDiagnosticReport(job) {
    const model = typeof job.model === 'string' ? job.model.split('::').at(-1) : '';
    const modelId = !privateIdentifier(model) && /^[\p{L}\p{N}_. -]+(?: [\[【][\p{L}\p{N} ._:¥￥$\/;；×–—-]+[\]】])?$/u.test(model) ? model : undefined;
    return JSON.stringify({
        jobId: typeof job.diagnosticId === 'string' && /^[a-f0-9-]{36}$/.test(job.diagnosticId) && job.diagnosticId !== job.key && job.diagnosticId !== job.idempotencyKey ? job.diagnosticId : undefined,
        taskId: typeof job.taskId === 'string' && !privateIdentifier(job.taskId) && /^[A-Za-z0-9_-]+$/.test(job.taskId) ? job.taskId : undefined,
        modelId, createdAt: time(job.createdAt), updatedAt: time(job.updatedAt), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        errorCode: publicCode(job.errorCode), message: job.reason ? videoErrorText(job.reason, { state: job.state }) : undefined,
        requests: Object.fromEntries(Object.entries(safeVideoDiagnostics(job.diagnostics)).map(([stage, item]) => [stage, { ...item, stage, localTime: localTime(item.at) }])),
    }, null, 2);
}
