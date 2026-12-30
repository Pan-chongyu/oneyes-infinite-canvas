import { fileTypeFromBlob } from 'file-type/core';
import { getImageBlob } from '@/services/image-storage';
import { getMediaBlob } from '@/services/file-storage';
import { getVideoModelInfo, hasExtensionSource, videoInputLimits } from '@/lib/video-model-info';
import { videoReferenceFileLimit, videoReferenceFormats as knownFormat, videoReferenceFormatName as formatName } from '@/lib/video-material-policy';
import { resolveModelRequestConfig, resolveModelScript, type AiConfig } from '@/stores/use-config-store';
import type { ReferenceImage } from '@/types/image';
import type { ReferenceAudio, ReferenceVideo } from '@/types/media';
import type { VideoModelInfo } from '@/lib/video-model-catalog';
import { isVideoBridgeFileId, usesVideoBridgeRequest } from './video-bridge-request';
import { mediaRevision } from '@/services/media-revisions';
import { blobSha256 } from '@/services/app-sync-data';
import { prepareReferenceFiles } from './image-references';
import { videoSourceLink } from '@/lib/video-source-link';

export type ReferenceKind = 'image' | 'video' | 'audio';
export type VideoReferenceSet = { referenceImages: ReferenceImage[]; referenceVideos: ReferenceVideo[]; referenceAudios: ReferenceAudio[] };
type ItemSource = ReferenceImage | ReferenceVideo | ReferenceAudio;
export type VideoMaterial = {
    kind: ReferenceKind; source: ItemSource; key: string; index: number;
    label: string; name: string; url: string; fileId?: string;
    revision?: number;
    measured?: Metadata & { bytes: number; mime: string };
};
type Metadata = { width?: number; height?: number; durationMs?: number };
type Issue = { text: string; waiting?: boolean; fromSubmit?: boolean };
export type MaterialCheck = { material: VideoMaterial; issues: Issue[]; file?: File; uploadFile?: File; meta?: Metadata };
export type VideoMaterialCheck = { checks: MaterialCheck[]; pending: boolean; model?: string };
export type VideoMaterialSnapshot = { key: string; config: AiConfig; materials: VideoMaterial[]; info?: VideoModelInfo };

const kinds = ['image', 'video', 'audio'] as const;
const labels = { image: '参考图', video: '参考视频', audio: '参考音频' };
const typeLabels = { image: '图片', video: '视频', audio: '音频' };
const limitKeys = { image: 'images', video: 'videos', audio: 'audios' } as const;
const mediaKind = (mime: string) => mime === 'application/ogg' ? undefined : kinds.find(kind => mime.startsWith(kind + '/'));
const aliases: Record<string, string> = { 'image/jpg': 'image/jpeg', 'audio/x-wav': 'audio/wav', 'audio/vnd.wave': 'audio/wav', 'audio/x-m4a': 'audio/mp4',
    'video/x-m4v': 'video/mp4', 'audio/x-flac': 'audio/flac', 'audio/x-aac': 'audio/aac', 'audio/ogg': 'application/ogg', 'video/ogg': 'application/ogg' };
const normalizedMime = (value = '') => {
    if (typeof value !== 'string') return '';
    const raw = value.split(';')[0].trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(raw)) return '';
    return aliases[raw] || raw;
};
const extension = (value: string) => value.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
const sizeLabel = (bytes: number) => bytes < 1024 * 1024 ? (bytes < 1024 ? bytes + ' B' : (bytes / 1024).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' KiB')
    : (bytes / 1024 / 1024).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' MiB';

export function materialName(value: string, fallback: string) {
    if (typeof value !== 'string' || /(?:https?:|file:|data:|blob:|bearer\s|api[_ -]?key|sk[-_])/i.test(value)) return fallback;
    const name = value.split(/[/\\]/).at(-1)?.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim();
    return name || fallback;
}

export function materialSourceUrl(source: ItemSource) {
    const url = source.url || ('dataUrl' in source ? source.dataUrl : '');
    return typeof url === 'string' ? url : '';
}
export const referenceId = (source: ItemSource) => {
    const url = materialSourceUrl(source);
    return source.fileId || (isVideoBridgeFileId(url) ? url : undefined);
};
export const referenceIdentity = (source: ItemSource) => referenceId(source) || source.storageKey || materialSourceUrl(source) || source.id;

export function materialSnapshot(config: AiConfig, set: VideoReferenceSet, revision = 0): VideoMaterialSnapshot {
    const info = getVideoModelInfo(config);
    const materials = kinds.flatMap((kind, group) => {
        const list = [set.referenceImages, set.referenceVideos, set.referenceAudios][group];
        const seen = new Set<string>();
        const result: VideoMaterial[] = [];
        for (const source of list) {
            const identity = referenceIdentity(source);
            if (info && seen.has(identity)) continue;
            seen.add(identity);
            const index = result.length;
            const label = labels[kind] + ' ' + (index + 1);
            result.push({ kind, source, key: kind + ':' + source.id, index, label, revision: mediaRevision(source.storageKey),
                name: materialName(source.name, label), url: materialSourceUrl(source), fileId: referenceId(source) });
        }
        return result;
    });
    return { config, materials, info, key: JSON.stringify([config.model || config.videoModel, config.videoMode, config.vquality, config.videoSeconds, config.size,
        config.videoGenerateAudio, config.videoWatermark, config.videoOutputFormat, config.videoReferenceTask, config.videoFrameRole,
        config.proxyEnabled, config.proxyMode, info?.id, info?.parameters, info?.referenceLimits,
        info?.referenceFileMaxBytes, revision, materials.map(item => [item.key, item.source.storageKey, item.source.type, item.name, item.url, item.fileId, item.revision])]) };
}
export async function materialVersions(checks: MaterialCheck[]) {
    return Promise.all(checks.map(async ({ material: item, file }) => {
        const { source, url, fileId } = item;
        // Scope messages to the submitted original. Blob handles are transient;
        // a replaced or newly synced original normally has a new storage key.
        const identity = JSON.stringify([item.kind, source.id, fileId, source.storageKey, file ? await blobSha256(file) : url, source.type]);
        const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
        return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
    }));
}
export function requiresPublicReference(info: VideoModelInfo | undefined, kind: ReferenceKind) {
    if (info?.parameters?.reference_input_types?.includes('file_upload')) return false;
    return Boolean(info && info.provider !== 'zhiying' && (kind === 'video' || kind === 'audio' && info.id.startsWith('wan3.0-video')));
}

// The picker and the final preflight must agree on which sources a model can actually consume.
export function videoSourceIssue({ kind, url, fileId }: VideoMaterial, info: VideoModelInfo | undefined) {
    if (fileId) {
        if (!isVideoBridgeFileId(fileId)) return '已上传素材的文件编号无效，请重新选择原件。';
        if (info && info.provider !== 'zhiying') return '此模型需要原始素材或可读取的链接，请重新选择来源。';
    } else if (requiresPublicReference(info, kind) && !/^https:\/\//i.test(url)) {
        return '此模型的参考' + typeLabels[kind] + '需要可直接读取的公开 HTTPS 链接。';
    }
}

class MaterialProblem extends Error {
    constructor(text: string, readonly waiting = false) { super(text); }
}

async function loadMaterial(material: VideoMaterial, limit: number | undefined, configuredProxy: boolean, signal?: AbortSignal, httpAllowed = false) {
    const { source, url, kind } = material;
    if (source.storageKey) {
        const blob = kind === 'image' ? await getImageBlob(source.storageKey) : await getMediaBlob(source.storageKey);
        if (blob) return blob;
        if (!(httpAllowed ? /^https?:\/\//i : /^https:\/\//i).test(url)) throw new MaterialProblem('素材待同步，本机暂未找到原文件。也可以重新导入。', true);
    }
    if (!url) throw new MaterialProblem('素材尚未就绪，请等待生成、同步或重新导入原件。', true);
    let path: string;
    const remote = (httpAllowed ? /^https?:\/\//i : /^https:\/\//i).test(url);
    if (remote) {
        const address = new URL(url);
        if (address.username || address.password) throw new MaterialProblem('链接包含登录凭据，请重新导入原件或更换公开链接。');
        if (!window.oneYesDesktop || configuredProxy) throw new MaterialProblem('当前连接无法安全校验此远程链接，请导入本地原件。');
        path = 'oneyes-canvas://app/' + (address.protocol === 'http:' ? 'video-reference-public-source' : 'video-reference-source') + '?url=' + encodeURIComponent(url);
    } else if (/^(?:blob:|data:)/i.test(url) || /^oneyes-canvas:\/\/app\/video-tasks\/[0-9a-f-]{36}\/content$/.test(url)) path = url;
    else throw new MaterialProblem('无法安全读取此地址，请导入原文件或使用公开 HTTPS 素材链接。');
    let response: Response;
    try { response = await fetch(path, { signal, credentials: 'omit', redirect: 'error', cache: 'no-store' }); }
    catch (error) {
        signal?.throwIfAborted();
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        throw new MaterialProblem(remote ? '远程链接暂时无法读取。请检查连接，或下载并导入原件。' : '本机原件暂时无法读取，请同步或重新导入。', !remote);
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if ([401, 403].includes(response.status)) throw new MaterialProblem('远程链接未授权，请核对访问权限或更新签名链接。');
        if (response.status === 404 && remote) throw new MaterialProblem('远程文件不存在，请更新链接或导入原件。');
        if (response.status === 410 && remote) throw new MaterialProblem('远程链接已过期，请更新链接或导入原件。');
        if (response.status === 400 || response.status === 412) throw new MaterialProblem('远程地址不符合安全读取要求，请导入原件或换成可直接访问的 HTTPS 链接。');
        if (response.status === 415) throw new MaterialProblem('远程链接返回的不是媒体文件，请使用原图、视频或音频链接。');
        throw new MaterialProblem(remote ? '远程文件暂时无法读取，请检查连接或导入原件。' : '素材待同步，本机暂未找到原文件。', !remote);
    }
    const length = Number(response.headers.get('content-length'));
    if (limit && Number.isSafeInteger(length) && length > limit && !response.headers.get('content-encoding')) {
        await response.body?.cancel().catch(() => {});
        throw new MaterialProblem('文件为 ' + sizeLabel(length) + '，超过此模型单文件 ' + sizeLabel(limit) + ' 上限。');
    }
    return response.blob();
}

async function readNativeMedia(kind: 'video' | 'audio', blob: Blob, signal?: AbortSignal): Promise<Metadata & { kind?: string }> {
    const media = window.oneYesDesktop?.media;
    if (media?.inspect) {
        const id = await media.create('inspectReference', 1, { kind });
        const release = () => { void media.release(id).catch(() => {}); };
        signal?.addEventListener('abort', release, { once: true });
        try {
            signal?.throwIfAborted();
            const upload = await fetch('oneyes-canvas://app/media-tools/' + id + '/input/0', { method: 'PUT', body: blob, signal });
            if (!upload.ok) throw new MaterialProblem('本机无法读取该素材进行校验，请重新导入。');
            return await media.inspect(id);
        } finally {
            signal?.removeEventListener('abort', release);
            await media.release(id).catch(() => {});
        }
    }
    return new Promise((resolve, reject) => {
        const element = document.createElement(kind), url = URL.createObjectURL(blob);
        const finish = (error?: unknown) => {
            signal?.removeEventListener('abort', abort);
            element.onloadeddata = element.onerror = null;
            const result = { kind, durationMs: Number.isFinite(element.duration) && element.duration > 0 ? element.duration * 1000 : undefined,
                ...(element instanceof HTMLVideoElement ? { width: element.videoWidth, height: element.videoHeight } : {}) };
            element.removeAttribute('src'); element.load(); URL.revokeObjectURL(url);
            error ? reject(error) : resolve(result);
        };
        const abort = () => finish(signal?.reason || new DOMException('Aborted', 'AbortError'));
        if (signal?.aborted) { abort(); return; }
        signal?.addEventListener('abort', abort, { once: true });
        element.preload = 'auto'; element.muted = true;
        element.onerror = () => finish(new Error('Invalid media'));
        element.onloadeddata = () => finish();
        element.src = url;
    });
}
function referenceRule(info: VideoModelInfo | undefined, kind: ReferenceKind, extensionSource: boolean) {
    const constraints = info?.parameters?.reference_constraints?.[kind];
    return extensionSource ? { ...constraints,
        min_duration_seconds: info?.parameters?.extend_video_min_seconds,
        max_duration_seconds: info?.parameters?.extend_video_max_seconds,
    } : constraints;
}

function matchesContainer(kind: ReferenceKind, actual: string, mime: string) {
    return mime === actual || (kind !== 'image' &&
        ((mime === 'audio/mp4' || mime === 'video/mp4') && (actual === 'audio/mp4' || actual === 'video/mp4')
            || (mime === 'audio/webm' || mime === 'video/webm') && (actual === 'audio/webm' || actual === 'video/webm')));
}

function formatIssue(info: VideoModelInfo | undefined, kind: ReferenceKind, actual: string, ext?: string) {
    const rule = info?.parameters?.reference_constraints?.[kind];
    if (rule?.allowed_mime_types && !rule.allowed_mime_types.some(mime => matchesContainer(kind, actual, normalizedMime(mime)))) {
        return (actual ? '实际格式为 ' + formatName(actual, ext) : '无法确认文件实际格式') +
            '，此模型支持 ' + rule.allowed_mime_types.map(mime => formatName(mime)).join(' / ') + '。请更换原件。';
    }
}

function dimensionIssues(info: VideoModelInfo | undefined, kind: ReferenceKind, meta: Metadata, extensionSource: boolean) {
    const rule = referenceRule(info, kind, extensionSource);
    const issues: string[] = [];
    if (rule) {
        for (const [key, name, value, min, max] of [
            ['width', '宽度', meta.width, rule.min_width, rule.max_width],
            ['height', '高度', meta.height, rule.min_height, rule.max_height],
            ['seconds', '时长', meta.durationMs === undefined ? undefined : meta.durationMs / 1000, rule.min_duration_seconds, rule.max_duration_seconds],
        ] as const) {
            if (min === undefined && max === undefined) continue;
            if (value === undefined || value < (min ?? 0) || value > (max ?? Infinity)) {
                const unit = key === 'seconds' ? ' 秒' : ' 像素';
                const bounds = min !== undefined && max !== undefined ? min + '–' + max : min !== undefined ? '至少 ' + min : '最多 ' + max;
                issues.push((value === undefined ? '无法读取素材' + name : '素材' + name + '为 ' + Number(value.toFixed(2)) + unit) + '，此模型要求' + bounds + unit + '。');
            }
        }
        const { width, height } = meta;
        if (rule.min_aspect_ratio && (!width || !height || width / height < rule.min_aspect_ratio)) {
            issues.push((width && height ? '实际尺寸为 ' + width + ' × ' + height : '无法确认素材画幅') +
                '，此模型要求宽高比至少为 ' + rule.min_aspect_ratio + '。请更换素材。');
        }
        if (rule.aspect_ratios && (!width || !height || !rule.aspect_ratios.some(ratio => {
            const [w, h] = ratio.split(':').map(Number);
            return width * h === height * w;
        }))) issues.push((width && height ? '实际尺寸为 ' + width + ' × ' + height : '无法确认素材画幅') + '，此模型允许 ' + rule.aspect_ratios.join(' / ') + '。');
    }
    return issues;
}

// Preview the same per-model limits with facts already measured in this form.
// Final submission still decodes the current original and checks its revision.
export function videoRouteMaterialIssue(info: VideoModelInfo, material: VideoMaterial, extensionSource: boolean) {
    const { measured, kind } = material;
    if (!measured) return;
    return formatIssue(info, kind, measured.mime) || dimensionIssues(info, kind, measured, extensionSource)[0];
}

async function inspectMaterial(material: VideoMaterial, info: VideoModelInfo | undefined, configuredProxy: boolean, signal?: AbortSignal, extensionSource = false): Promise<MaterialCheck> {
    const { kind, name, source, url, fileId } = material;
    const issues: Issue[] = [];
    const add = (text: string, waiting = false) => { issues.push({ text, waiting }); };
    const limit = info ? videoReferenceFileLimit(info, kind) : undefined;
    if (kind === 'video' && info?.parameters?.duration_follows_input) {
        const link = videoSourceLink(url, info.parameters, true);
        if (!link) add('请使用公开源视频链接，链接路径应以支持的视频扩展名结尾。');
        else if (window.oneYesDesktop && !configuredProxy) {
            const preview = 'oneyes-canvas://app/video-reference-head?url=' + encodeURIComponent(link);
            const header = await fetch(preview, { signal, credentials: 'omit', redirect: 'error' }).catch(() => undefined);
            signal?.throwIfAborted();
            if (header?.status === 401 || header?.status === 403) add('源视频链接需要授权或已失效，请换一个可直接下载的链接。');
            else if (header?.status === 404 || header?.status === 410) add('源视频链接不存在或已失效。');
            else if (header?.status === 400 || header?.status === 412 || header?.status === 415) add('源视频地址不可直接安全读取，请换用公开的视频文件地址。');
            else if (header?.ok && limit && Number(header.headers.get('content-length')) > limit) add('源视频超过此模型的 ' + sizeLabel(limit) + ' 单文件上限。');
            else if (!header?.ok && header?.status !== 405) add('暂时无法读取源视频链接，请检查网络或更换公开直链。');
        } else add('当前连接无法直接校验源视频链接，请在支持直连的桌面客户端提交。');
        return { material, issues, meta: { durationMs: 'durationMs' in source ? source.durationMs : undefined } };
    }
    const sourceIssue = videoSourceIssue(material, info);
    if (sourceIssue) add(sourceIssue);
    if (fileId) return { material, issues };
    let blob: Blob;
    try { blob = await loadMaterial(material, limit, configuredProxy, signal, info?.parameters?.reference_input_types?.includes('http_url')); }
    catch (error) {
        signal?.throwIfAborted();
        const issue = error instanceof MaterialProblem ? error : new MaterialProblem('无法读取原始素材，请重新导入。');
        add(issue.message, issue.waiting);
        return { material, issues };
    }
    if (limit && blob.size > limit) add('文件为 ' + sizeLabel(blob.size) + '，超过此模型单文件 ' + sizeLabel(limit) + ' 上限。');
    if (!blob.size) { add('文件为空，请重新导入原始素材。'); return { material, issues }; }
    signal?.throwIfAborted();
    const type = await fileTypeFromBlob(blob).catch(() => undefined);
    const actual = normalizedMime(type?.mime), guessedKind = mediaKind(actual), declared = normalizedMime(source.type), delivered = normalizedMime(blob.type);
    const ext = extension(name);
    const compatible = (mime: string) => matchesContainer(kind, actual, mime);
    if (actual && ext && knownFormat[ext] && !compatible(knownFormat[ext])) add('扩展名 .' + ext + ' 与实际 ' + formatName(actual, type?.ext) + ' 格式不符。请用正确的扩展名重新导入原件。');
    const mismatch = [...new Set([declared, delivered])].filter(mime => mediaKind(mime) && actual && !compatible(mime));
    if (mismatch.length) add('声明类型 ' + mismatch.join(' / ') + ' 与文件实际格式 ' + formatName(actual, type?.ext) + ' 不符。请重新导入原件。');
    const unsupported = formatIssue(info, kind, actual, type?.ext);
    if (unsupported) add(unsupported);
    if (guessedKind && guessedKind !== kind && (kind === 'image' || guessedKind === 'image')) {
        add('实际内容是' + typeLabels[guessedKind] + '，不能作为' + labels[kind] + '。');
        return { material, issues };
    }
    if (limit && blob.size > limit) return { material, issues };
    let meta: Metadata;
    try {
        if (kind === 'image') {
            const decoded = await createImageBitmap(actual ? new Blob([blob], { type: actual }) : blob);
            meta = { width: decoded.width, height: decoded.height }; decoded.close();
        } else {
            const decoded = await readNativeMedia(kind, blob, signal);
            if (decoded.kind !== kind || kind === 'video' && !decoded.width) {
                add('文件没有可读取的' + (kind === 'video' ? '视频画面' : '音轨') + '。请替换原件。');
                return { material, issues };
            }
            meta = decoded;
        }
    } catch (error) {
        signal?.throwIfAborted();
        add(error instanceof MaterialProblem ? error.message : '文件无法解码，可能损坏或编码不受支持。请重新导入可正常打开的原件。');
        return { material, issues };
    }
    signal?.throwIfAborted();
    for (const issue of dimensionIssues(info, kind, meta, extensionSource)) add(issue);
    // This is the existing audited motion-reference rule, not the duration of the generated video.
    if (kind === 'video' && info?.id === 'kling-3.0-motion-control' && (!meta.durationMs || meta.durationMs < 3000 || meta.durationMs > 30000)) {
        add((meta.durationMs ? '参考视频时长 ' + (meta.durationMs / 1000).toFixed(2) + ' 秒' : '无法确认参考视频时长') + '，此模型要求 3–30 秒。');
    }
    const mime = actual === 'application/ogg' ? kind + '/ogg'
        : kind === 'audio' && (actual === 'video/webm' || actual === 'video/mp4') ? actual.replace('video/', 'audio/')
        : actual || delivered || declared || 'application/octet-stream';
    const fileName = ext || !type?.ext ? name : name + '.' + (kind === 'audio' && mime === 'audio/mp4' ? 'm4a' : type.ext);
    return { material: { ...material, measured: { width: meta.width, height: meta.height, durationMs: meta.durationMs,
        bytes: blob.size, mime: actual } }, issues, meta, file: new File([blob], fileName, { type: mime }) };
}

export function videoMaterialCounts(materials: readonly VideoMaterial[]) {
    const counts = { imageCount: 0, videoCount: 0, audioCount: 0 };
    for (const { kind } of materials) counts[kind === "image" ? "imageCount" : kind === "video" ? "videoCount" : "audioCount"]++;
    return counts;
}

export async function inspectVideoReferences(snapshot: VideoMaterialSnapshot, signal?: AbortSignal): Promise<VideoMaterialCheck> {
    const { config, materials, info } = snapshot;
    const { imageCount, videoCount, audioCount } = videoMaterialCounts(materials);
    const counts = { image: imageCount, video: videoCount, audio: audioCount };
    const model = config.model || config.videoModel;
    const normalizeImages = info && usesVideoBridgeRequest(info) && !info.parameters?.reference_input_types?.includes('file_upload') && !resolveModelScript(config, model) &&
        resolveModelRequestConfig(config, model).apiFormat !== 'gemini';
    const limits = info && videoInputLimits(info, config);
    const extension = hasExtensionSource(info, config);
    const isSource = (material: VideoMaterial) => extension && material.kind === 'video' && material.index === 0;
    const checks: MaterialCheck[] = [];
    // Decode and release one asset at a time so selections with many large videos
    // do not start several native media processes or hold duplicate read buffers.
    for (const [position, material] of materials.entries()) {
        signal?.throwIfAborted();
        const { kind, index } = material;
        const modelLimit = info?.parameters?.reference_file_max_bytes?.[kind] === 0 ? 0 : limits?.[limitKeys[kind]];
        const frameLimit = info?.modes.includes('frames') && config.videoMode !== 'reference' ?
            kind === 'image' ? info.id === 'grok-imagine-video' || info.parameters?.last_frame_supported === false ? 1 : 2 : 0 : undefined;
        const max = frameLimit === undefined ? modelLimit : Math.min(frameLimit, modelLimit ?? Infinity);
        const issues: Issue[] = [];
        if (max !== undefined && index >= max) issues.push({ text: max === 0 ? '当前模型或模式不支持此类参考素材。'
            : '当前模型或模式最多允许 ' + max + (kind === 'image' ? ' 张参考图' : ' 段' + labels[kind]) + '。请调整素材。' });
        if (limits?.total !== undefined && position >= limits.total) issues.push({ text: '超出此模型合计 ' + limits.total + ' 个参考素材的上限。' });
        if (kind === 'audio' && info?.parameters?.audio_requires_image && !counts.image) issues.push({ text: '此模型使用参考音频时还需添加参考图。' });
        if (kind === 'audio' && info?.parameters?.audio_requires_visual && !counts.image && !counts.video) issues.push({ text: '此模型使用参考音频时还需添加参考图片或视频。' });
        const check = await inspectMaterial(material, info, config.proxyEnabled, signal, isSource(material));
        check.issues.unshift(...issues);
        const keepRemote = info?.id.startsWith('grok-') && !material.source.storageKey && /^https:\/\//i.test(material.url);
        if (normalizeImages && kind === 'image' && !keepRemote && check.file && !check.issues.length) {
            const allowed = info?.parameters?.reference_constraints?.image?.allowed_mime_types?.map(normalizedMime);
            const format = info?.id === 'veo-3.1' || allowed && !allowed.includes('image/webp') ? 'png' : undefined;
            try {
                [check.uploadFile] = await prepareReferenceFiles([material.source as ReferenceImage], signal, format, new Map([[material.key, check.file]]));
                if (allowed && !allowed.includes(check.uploadFile.type)) {
                    check.issues.push({ text: '此模型不接受当前可无损上传的格式，请换用支持 PNG 或 WebP 的模型，或使用已上传的合规素材。' });
                }
                const limit = info && videoReferenceFileLimit(info, 'image');
                if (limit && check.uploadFile.size > limit) {
                    check.issues.push({ text: '保持原尺寸转换后为 ' + sizeLabel(check.uploadFile.size) + '，超过此模型单文件 ' + sizeLabel(limit) + ' 上限。请替换原件。' });
                }
            } catch {
                signal?.throwIfAborted();
                check.issues.push({ text: '无法将参考图处理为上传格式，请替换可正常打开的原件。' });
            }
        }
        checks.push(check);
    }
    for (const [kind, maximum] of [['video', info?.parameters?.reference_video_total_max_seconds], ['audio', info?.parameters?.reference_audio_total_max_seconds]] as const) {
        if (!maximum) continue;
        const selected = checks.filter(item => item.material.kind === kind && !isSource(item.material));
        const total = selected.reduce((sum, item) => sum + (item.meta?.durationMs || 0), 0);
        if (total > maximum * 1000) for (const item of selected) item.issues.push({
            text: labels[kind] + '合计 ' + Number((total / 1000).toFixed(2)) + ' 秒，超过此模型的 ' + maximum + ' 秒上限。',
        });
        for (const item of selected) if (!item.meta?.durationMs && !item.issues.length) item.issues.push({ text: '无法确认素材时长，暂不能核对模型的合计时长限制。' });
    }
    const editVideo = info?.parameters?.single_video_edit_duration_must_match && !counts.image && checks.filter(item => item.material.kind === 'video');
    if (editVideo && editVideo.length === 1 && !editVideo[0].issues.length) {
        const seconds = (editVideo[0].meta?.durationMs || 0) / 1000;
        if (!seconds || Math.abs(Number(config.videoSeconds) - seconds) > .05) editVideo[0].issues.push({
            text: seconds ? '源视频为 ' + Number(seconds.toFixed(2)) + ' 秒，编辑时请将生成时长调为源视频时长。' : '无法确认源视频时长，请更换可读取的视频。'
        });
    }
    return { checks, pending: false, model: config.model || config.videoModel };
}
export function referenceCheckBlocks(value: VideoMaterialCheck) {
    return value.pending || value.checks.some(item => item.issues.length);
}

export class VideoReferenceCheckError extends Error {
    constructor(readonly check?: VideoMaterialCheck) {
        super(check ? '参考素材校验未通过，请查看标记并处理后再生成。' : '参考素材或生成设置已改变，请确认后再生成。');
    }
}
