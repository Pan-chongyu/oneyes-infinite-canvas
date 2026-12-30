import { reportError } from "../diagnostics";
import axios, { type AxiosResponse } from "axios";
import { MEDIA_POLL_INTERVAL_MS } from "./media-request-policy";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { dataUrlToFile, readFileAsDataUrl } from "@/lib/image-utils";
import { clampVideoSeconds, computeVideoSize, inferVideoRatio } from "@/lib/media-size";
import { isGrokVideoModel, isUnsupportedGrokVideoResolution, isUnsupportedMiniMaxVideoResolution, normalizeVideoResolutionForModel } from "@/lib/video-capabilities";
import { getVideoModelInfo, hasExtensionSource, videoModelConfigError, videoModelPromptError } from "@/lib/video-model-info";
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { videoModelState } from '@/lib/video-model-status';
import type { VideoModelInfo } from "@/lib/video-model-catalog";
import { videoErrorText, videoUserError } from "@/lib/video-display-text";
import { videoSiteRequestId, videoErrorCode, videoErrorRetryable, confirmedVideoGenerationFailure } from '../../../../desktop/video-errors.mjs';
import { videoRetryAt } from '../../../../desktop/video-retry-after.mjs';
import { readVideoModelUsage } from '../../../../desktop/model-usage.mjs';
import { modelCallErrorStatus, startModelCall, updateModelCall, type ModelCallState } from '../model-call-stats';
import { isVideoMaterialCode, safeVideoDiagnostics, videoRequestDiagnostic, type VideoMaterialFeedback } from '../../../../desktop/video-diagnostics.mjs';
import { getMediaBlob, resolveMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { imageToDataUrl } from "@/services/image-storage";
import { boolConfig, buildApiUrl, GROK_VIDEO_CHANNEL_ID, modelOptionName, resolveModelChannel, resolveModelRequestConfig, resolveModelScript, withLocalProxy, type AiConfig } from "@/stores/use-config-store";
import { runModelPlugin } from "./model-plugin";
import { prepareReferenceFiles } from "./image-references";
import { buildVideoBridgeRequest, encodeVideoBridgeRequest, isVideoBridgeFileId, usesVideoBridgeRequest, videoBridgeMediaUrl } from "./video-bridge-request";
import { videoSourceLink } from "@/lib/video-source-link";
import { submitVideoBridge } from './video-bridge-submit';
import { fetchModelCatalogEntries } from './model-catalog';
import { isOneYes } from './image-stream';
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { adoptVideoTask, videoRecoveryInput, type VideoRecoveryJob } from '../video-recovery';
import { inspectVideoReferences, materialSnapshot, materialVersions, referenceCheckBlocks, referenceIdentity, referenceId, VideoReferenceCheckError, type MaterialCheck } from './video-reference-check';

type VideoResponse = { id?: string; request_id?: string; status?: string; error?: { message?: string } | string; url?: string; result_url?: string; video_url?: string; content?: { video_url?: string; url?: string } | null; video?: { url?: string; respect_moderation?: boolean } | null };
type ApiVideoResponse = VideoResponse | { code?: number | string; data?: VideoResponse | null; msg?: string; message?: string; error?: { message?: string } };
type ApiEnvelope<T> = T | { code?: number | string; data?: T | null; msg?: string; message?: string; error?: { message?: string } };
type RequestOptions = { signal?: AbortSignal; onPending?: (reason?: string, code?: string) => void; onDiagnostic?: (diagnostics: ReturnType<typeof safeVideoDiagnostics>) => void | Promise<void> };
type VideoMediaOptions = RequestOptions & {
    videos?: ReferenceVideo[]; audios?: ReferenceAudio[]; target?: VideoRecoveryJob['target']; onPrepared?: (key: string) => Promise<void>; nativeJobKey?: string;
    singleAttempt?: boolean;
    validateReferences?: boolean; assertCurrent?: () => void; inspected?: Map<string, File>; materialChecks?: MaterialCheck[];
    onReferenceFeedback?: (feedback: VideoMaterialFeedback) => void;
};
const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

export type VideoGenerationResult = { blob?: Blob; url?: string; mimeType?: string; saved?: UploadedFile };
export type VideoGenerationTask = { id: string; provider: "openai" | "gemini" | "plugin"; model: string; nativeJobKey?: string; modelCallId?: string };
type GeminiInlineData = { bytesBase64Encoded: string; mimeType: string };
type GeminiVideoOperation = {
    name?: string;
    done?: boolean;
    error?: { message?: string };
    response?: { generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string } }> } };
};
export type VideoGenerationTaskState = { status: "pending"; retryAt?: number; reason?: string; code?: string } | { status: "completed"; result: VideoGenerationResult } | { status: "failed"; error: string };

/** Results for scripted (plugin) video models, which run their own create+poll in one shot at task creation. */
const pluginVideoResults = new Map<string, VideoGenerationResult>();

// Evidence is scoped to the live attempt. Restored errors, display strings and generic
// HTTP failures must never grant permission to create another paid video.
const definitiveFailures = new WeakSet<object>();
export function isDefinitiveVideoFailure(error: unknown) {
    const seen = new Set<Error>();
    while (error instanceof Error && !seen.has(error)) {
        if (definitiveFailures.has(error)) return true;
        seen.add(error);
        error = error.cause;
    }
    return false;
}

function confirmedRejection(status: number, body: unknown) {
    if (!body || typeof body !== "object") return false;
    const data = body as Record<string, unknown>;
    const parts = [data, data.error, data.data, data.result].filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
    // A conflicting receipt or an ambiguous acceptance flag takes precedence over a rejection code.
    if (parts.some(item => item.id || item.name || item.request_id || item.task_id || item.taskId || item.task ||
        item.video || item.video_url || item.output || item.result_url ||
        item.submitted !== undefined && item.submitted !== false || item.accepted !== undefined && item.accepted !== false ||
        typeof item.status === "string" && !["failed", "error", "rejected", "not_submitted"].includes(item.status) ||
        item.type === "creation_outcome_unknown" || item.code === "creation_outcome_unknown")) return false;
    const code = videoErrorCode(data);
    if (status === 429) return code === "large_material_busy";
    return [400, 404, 422].includes(status) && (["video_model_unavailable", "model_unavailable", "model_paused", "model_retired"].includes(code) ||
        parts.some(item => item.submitted === false) && ["video_service_busy", "service_unavailable"].includes(code));
}

async function recordVideoDiagnostic(response: unknown, phase: 'submit' | 'poll' | 'download', options?: RequestOptions) {
    // Native requests already persist diagnostics before returning to the page.
    if (!options?.onDiagnostic || options.signal?.aborted || window.oneYesDesktop?.videoTasks) return;
    const error = response instanceof Error && response.cause ? response.cause : response;
    const source = (axios.isAxiosError(error) ? error.response : error) as { data?: unknown; headers?: unknown; status?: number; config?: { url?: string } } | undefined;
    if (!source?.config?.url || !source.status) return;
    const data = source.data instanceof Blob ? /json|text\//i.test(source.data.type) ? await source.data.text() : undefined : source.data;
    if (options.signal?.aborted) return;
    try { await options.onDiagnostic({ [phase]: videoRequestDiagnostic(source.config.url, data, source.headers, source.status) }); }
    catch (error) { reportError('video', 'save', error, 'video-diagnostics'); }
}

function aiApiUrl(config: AiConfig, path: string) {
    return buildApiUrl(config.baseUrl, path);
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

export async function requestVideoGeneration(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationResult> {
    return waitForVideoGenerationTask(config, await createVideoGenerationTask(config, prompt, references, options), options);
}

export async function waitForVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationResult> {
    try { return await waitForVideoTask(config, task, options); }
    catch (error) {
        // A closed viewer or a failed query leaves the result open for recovery.
        if (task.modelCallId) updateModelCall(task.modelCallId, "unknown");
        throw videoUserError(error, { stage: 'poll' });
    }
}

async function waitForVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationResult> {
    let previousReason: string | undefined | null = null;
    const pending = (reason?: string, code?: string) => { if (reason !== previousReason) { previousReason = reason; options?.onPending?.(reason, code); } };
    const api = window.oneYesDesktop?.videoTasks;
    if (api && task.provider !== 'plugin') {
        const key = task.nativeJobKey || await adoptVideoTask(config, task);
        for (;;) {
            options?.signal?.throwIfAborted();
            const job = (await api.call('list')).find(item => item.key === key);
            if (!job) throw Error('原视频恢复记录不存在，请检查本机数据目录；不会重新生成');
            if (job.state === 'saved' && job.result) return { saved: job.result };
            if (['failed', 'cancelled', 'expired', 'missing', 'unknown', 'not_submitted', 'confirmation', 'credentials', 'save_error'].includes(job.state)) {
                const error = Error(videoErrorText(job.reason, { state: job.state }));
                if (job.state === 'failed' && job.taskId === task.id && job.model === task.model && job.modelCall?.httpStatus === 200 &&
                    job.confirmedGenerationFailure === true && (job.serverStatus === "failed" || job.serverStatus === "error")) definitiveFailures.add(error);
                throw error;
            }
            pending(job.reason ? videoErrorText(job.reason, { state: job.state }) : undefined, job.errorCode);
            await delay(MEDIA_POLL_INTERVAL_MS, options?.signal);
        }
    }
    for (;;) {
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        let retryAt: number | undefined;
        try {
            const state = await pollVideoGenerationTask(config, task, options);
            if (state.status === "completed") return state.result;
            if (state.status === "failed") {
                const error = videoTaskFailed(state.error);
                if (definitiveFailures.has(state)) definitiveFailures.add(error);
                throw error;
            }
            if (state.status === 'pending') { retryAt = state.retryAt; pending(state.reason, state.code); }
        } catch (error) {
            // Retry only queries/downloads for this receipt, never the paid POST.
            const cause = error instanceof Error && error.cause ? error.cause : error;
            const retryable = axios.isAxiosError(cause) && (cause.response ? cause.response.status === 408 || cause.response.status === 429 || cause.response.status >= 500 : ["ERR_NETWORK", "ECONNABORTED", "ETIMEDOUT", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"].includes(cause.code || ""));
            if (options?.signal?.aborted || !retryable) throw error;
            pending(videoErrorText(error, { stage: 'poll' }));
            retryAt = videoRetryAt(cause.response?.headers['retry-after']);
        }
        await delay(Math.max(MEDIA_POLL_INTERVAL_MS, (retryAt ?? 0) - Date.now()), options?.signal);
    }
}

export function isVideoTaskFailed(error: unknown) {
    return error instanceof Error && error.name === "VideoTaskFailed";
}

function videoTaskFailed(message: string) {
    const error = new Error(message);
    error.name = "VideoTaskFailed";
    return error;
}

export async function createVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    try { return await prepareVideoGenerationTask(config, prompt, references, options); }
    catch (error) {
        if (error instanceof VideoReferenceCheckError) throw error;
        await recordVideoDiagnostic(error, 'submit', options);
        throw videoUserError(error);
    }
}

function assertVideoModelActive(config: AiConfig, selectedModel: string) {
    if (!isOneYes(resolveModelChannel(config, selectedModel).baseUrl) || resolveModelScript(config, selectedModel)) return;
    const state = videoModelState(config, selectedModel, useVideoCatalogStore.getState().catalog);
    if (state.code) throw Object.assign(Error('当前视频模型暂不可用'), { code: state.code });
}

async function prepareVideoGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const selectedModel = config.model || config.videoModel;
    const channel = resolveModelChannel(config, selectedModel);
    if (selectedModel.includes('::') && !config.channels.some(item => item.id === selectedModel.split('::')[0])) {
        throw Object.assign(Error('当前视频模型暂不可用'), { code: 'model_unavailable' });
    }
    if (channel.apiFormat !== 'gemini' && isOneYes(channel.baseUrl) && !resolveModelScript(config, selectedModel)) {
        void useVideoCatalogStore.getState().sync();
        await useVideoCatalogStore.getState().restore();
        options?.signal?.throwIfAborted();
        if (useVideoCatalogStore.getState().catalog) assertVideoModelActive(config, selectedModel);
        const entries = await fetchModelCatalogEntries(channel, true);
        options?.signal?.throwIfAborted();
        const entry = entries.find(item => item.id === modelOptionName(selectedModel));
        if (!entry) throw Error('当前 API Key 的可用模型列表不包含所选模型。请刷新模型列表并检查官网分组权限；原模型与设置已保留，不会自动换 Key、分组或付费模型。');
        // Use this key's current limits without changing saved selections.
        config = { ...config, channels: config.channels.map(item => item.id === channel.id ? { ...item, models: [...item.models.filter(model => model.name !== entry.id), { ...item.models.find(model => model.name === entry.id), name: entry.id, capability: 'video', referenceFileMaxBytes: entry.referenceFileMaxBytes }] } : item) };
    }
    assertVideoModelActive(config, selectedModel);
    const info = getVideoModelInfo(config, selectedModel);
    if (info) {
        references = uniqueVideoReferences(references, referenceIdentity);
        options = { ...options, videos: uniqueVideoReferences(options?.videos || [], referenceIdentity), audios: uniqueVideoReferences(options?.audios || [], referenceIdentity) };
    }
    const set = { referenceImages: references, referenceVideos: options?.videos || [], referenceAudios: options?.audios || [] };
    if ((options?.validateReferences || window.oneYesDesktop?.media?.inspect) && (references.length || set.referenceVideos.length || set.referenceAudios.length)) {
        const plan = materialSnapshot(config, set);
        const check = await inspectVideoReferences(plan, options?.signal);
        if (materialSnapshot(config, set).key !== plan.key) throw new VideoReferenceCheckError();
        options?.assertCurrent?.();
        if (referenceCheckBlocks(check)) {
            throw new VideoReferenceCheckError(check);
        }
        const inspected = new Map(check.checks.flatMap(item => item.file ? [[item.material.key, item.file] as const] : []));
        options = { ...options, inspected, materialChecks: check.checks };
    }
    options?.assertCurrent?.();
    const parameterError = videoModelConfigError(config, selectedModel, { imageCount: references.length, videoCount: set.referenceVideos.length, audioCount: set.referenceAudios.length }) || videoModelPromptError(info, prompt, config);
    if (parameterError) throw Error(parameterError);
    const api = window.oneYesDesktop?.videoTasks;
    if (!api || resolveModelScript(config, config.model || config.videoModel)) return createVideoTask(config, prompt, references, options);
    const selected = { ...config, model: config.model || config.videoModel };
    const key = await api.call('prepare', { ...videoRecoveryInput(selected, prompt, options?.target), retryLargeMaterial: Boolean(getVideoModelInfo(selected)), references: (['image', 'video', 'audio'] as const).flatMap((kind, group) =>
        [references, set.referenceVideos, set.referenceAudios][group].map(item => ({ kind, id: item.id, storageKey: item.storageKey }))) });
    try {
        await options?.onPrepared?.(key);
        const task = await createVideoTask(config, prompt, references, { ...options, nativeJobKey: key });
        return { ...task, nativeJobKey: key };
    } catch (error) {
        await api.call('submissionError', { key, reason: videoErrorText(error) });
        if (isDefinitiveVideoFailure(error)) {
            const recorded = (await api.call("list")).find(job => job.key === key);
            if (!recorded || recorded.taskId || recorded.model !== selectedModel || !["failed", "not_submitted"].includes(recorded.state))
                throw Error(videoErrorText({ code: "creation_outcome_unknown" }));
        }
        throw error;
    }
}

function submissionHeaders(options?: VideoMediaOptions): Record<string, string> {
    options?.assertCurrent?.();
    return options?.nativeJobKey ? { 'x-oneyes-video-job': options.nativeJobKey, 'Idempotency-Key': options.nativeJobKey } : {};
}

async function submitVideoModel<T>(model: string, provider: "openai" | "gemini", options: VideoMediaOptions | undefined, send: (begin: () => void) => Promise<AxiosResponse<T>>, readId: (data: T) => string | undefined): Promise<VideoGenerationTask> {
    // Native submissions are recorded in the same journal that owns their receipts.
    let modelCallId: string | undefined;
    let posted = false;
    const begin = () => {
        posted = true;
        if (!options?.nativeJobKey && !options?.signal?.aborted) modelCallId ||= startModelCall("video", model);
    };
    let response: AxiosResponse<T> | undefined;
    try {
        response = await send(begin);
        if (provider === "openai") await recordVideoDiagnostic(response, 'submit', options);
        const id = readId(response.data);
        if (!id) throw new Error(apiText("noVideoTaskId"));
        if (modelCallId) updateModelCall(modelCallId, "pending", { httpStatus: response.status, usage: readVideoModelUsage(response.data) });
        return { id, provider, model, ...(modelCallId && { modelCallId }) };
    } catch (error) {
        if (options?.singleAttempt && posted && !response && !options.signal?.aborted && !axios.isCancel(error) &&
            axios.isAxiosError(error) && error.response && confirmedRejection(error.response.status, error.response.data)) {
            definitiveFailures.add(error);
        }
        if (modelCallId) {
            const httpStatus = modelCallErrorStatus(error) ?? response?.status;
            const code = axios.isAxiosError(error) ? videoErrorCode(error.response?.data) : undefined;
            const rejected = httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500
                && httpStatus !== 408 && httpStatus !== 409 && code !== 'creation_outcome_unknown';
            updateModelCall(modelCallId, rejected ? "failed" : "unknown", { httpStatus });
        }
        throw error;
    }
}

function openAIVideoTaskId(data: ApiVideoResponse) {
    const task = unwrapVideoResponse(data);
    return task.request_id || task.id;
}

function observeWebVideo(task: VideoGenerationTask, state: ModelCallState, response: AxiosResponse) {
    if (task.modelCallId) updateModelCall(task.modelCallId, state, { httpStatus: response.status, usage: readVideoModelUsage(response.data) });
}

function imageInput(image: ReferenceImage, options?: VideoMediaOptions) {
    const inspected = options?.inspected?.get('image:' + image.id);
    return inspected ? readFileAsDataUrl(inspected) : imageToDataUrl(image, { signal: options?.signal });
}
function preparedImages(references: ReferenceImage[], options?: VideoMediaOptions, format?: 'png') {
    const uploads = options?.materialChecks?.filter(item => item.material.kind === 'image' && item.uploadFile);
    const checked = references.map(reference => uploads?.find(item => item.material.source.id === reference.id)?.uploadFile);
    if (checked.every((file): file is File => Boolean(file))) {
        return Promise.resolve(checked.map((file, index) => new File([file], 'reference-' + (index + 1) + (file.type === 'image/webp' ? '.webp' : '.png'), { type: file.type })));
    }
    return prepareReferenceFiles(references, options?.signal, format, options?.inspected);
}

async function createVideoTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const selectedModel = (config.model || config.videoModel).trim();
    const info = getVideoModelInfo(config, selectedModel);
    if (!info && isUnsupportedGrokVideoResolution({ ...config, model: selectedModel }, { imageCount: references.length, audioCount: options?.audios?.length || 0, videoCount: options?.videos?.length || 0 })) throw new Error(apiText("grokVideoReferenceResolution"));
    if (!info && isUnsupportedMiniMaxVideoResolution({ ...config, model: selectedModel })) throw new Error(apiText("miniMaxVideoResolution"));
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    const script = resolveModelScript(config, selectedModel);
    if (script) return createPluginVideoTask(requestConfig, selectedModel, script, prompt, references, options);
    assertVideoConfig(requestConfig, requestConfig.model);
    if (requestConfig.apiFormat === "gemini") return createGeminiVideoTask(requestConfig, selectedModel, prompt, references, options);
    if (info && usesVideoBridgeRequest(info)) return createBridgeVideoTask(requestConfig, selectedModel, prompt, references, info, options);
    const channel = resolveModelChannel(config, selectedModel);
    // Seedance served by OneYes' Grok group speaks Grok JSON too. Do not infer
    // the protocol from a display name or apply xAI-only model limits to it.
    if (isGrokVideoModel(selectedModel) || info?.id.startsWith("grok-imagine-video") || (/^(?:doubao-)?seedance(?:-|$)/i.test(modelOptionName(selectedModel)) && (channel.oneYes?.platform === "grok" || channel.id === GROK_VIDEO_CHANNEL_ID))) {
        return createGrokVideoTask(requestConfig, selectedModel, prompt, references, options);
    }
    return createOpenAIVideoTask(requestConfig, selectedModel, prompt, references, options);
}

function uniqueVideoReferences<T extends { id: string }>(items: T[], identity: (item: T) => string) {
    const seen = new Map<string, string>(), sources = new Set<string>();
    return items.filter(item => {
        const source = identity(item);
        if (seen.has(item.id) && seen.get(item.id) !== source) throw Error("同一参考素材 ID 指向不同文件，请重新选择素材；未提交生成。");
        seen.set(item.id, source);
        if (sources.has(source)) return false;
        sources.add(source); return true;
    });
}

export async function pollVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try { return await queryVideoGenerationTask(config, task, options); }
    catch (error) { throw videoUserError(error, { stage: 'poll' }); }
}

async function queryVideoGenerationTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    if (task.provider === "plugin") {
        const result = pluginVideoResults.get(task.id);
        return result ? { status: "completed", result } : { status: "failed", error: apiText("pluginVideoExpired") };
    }
    const requestConfig = resolveModelRequestConfig(config, task.model);
    assertVideoConfig(requestConfig, requestConfig.model);
    if (task.provider === "gemini") return pollGeminiVideoTask(requestConfig, task, options);
    return pollOpenAIVideoTask(requestConfig, task, options);
}

async function createPluginVideoTask(config: AiConfig, model: string, script: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
    const refs = await Promise.all(references.map(image => imageInput(image, options)));
    const videos = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    options?.assertCurrent?.();
    const result = await runModelPlugin({
        capability: "video",
        script,
        config,
        prompt,
        images: refs,
        videos,
        audios,
        params: {
            seconds: normalizeVideoSeconds(config.videoSeconds),
            size: normalizeVideoSize(config.size, config.vquality),
            resolution: normalizeVideoResolution(config.vquality, model),
            ratio: videoAspectRatio(config.size),
            generateAudio: boolConfig(config.videoGenerateAudio, true),
            watermark: boolConfig(config.videoWatermark, false),
            mode: resolveVideoMode(config.videoMode, refs.length),
        },
        signal: options?.signal,
    }, videoPluginResult);
    const id = nanoid();
    pluginVideoResults.set(id, result);
    return { id, provider: "plugin", model };
}

function videoPluginResult(result: unknown): VideoGenerationResult {
    if (result instanceof Blob) return { blob: result };
    if (typeof result === "string") return { url: result, mimeType: "video/mp4" };
    if (result && typeof result === "object") {
        const record = result as Record<string, unknown>;
        if (record.blob instanceof Blob) return { blob: record.blob };
        const url = [record.url, record.video_url, record.result_url].find((value) => typeof value === "string" && value) as string | undefined;
        if (url) return { url, mimeType: "video/mp4" };
    }
    throw new Error(apiText("scriptNoVideo"));
}

export async function storeGeneratedVideo(result: VideoGenerationResult): Promise<UploadedFile> {
    if (result.saved) return result.saved;
    if (result.blob) return uploadMediaFile(result.blob, "video");
    if (result.url) {
        return uploadMediaFile(result.url, "video");
    }
    throw new Error(apiText("noPlayableVideo"));
}

async function createOpenAIVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const images = await Promise.all(references.map(async image => options?.inspected?.get('image:' + image.id) ||
        dataUrlToFile({ ...image, dataUrl: await imageInput(image, options) })));
    const videos = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const ratio = inferVideoRatio(config.size || "16:9");
    const body = new FormData();
    body.append("model", modelOptionName(model));
    body.append("prompt", prompt);
    body.append("seconds", getVideoModelInfo(config, model) ? config.videoSeconds : normalizeVideoSeconds(config.videoSeconds));
    body.append("size", normalizeVideoSize(config.size, config.vquality) || "1280x720");
    if (ratio && ratio !== "auto") {
        body.append("ratio", ratio);
    }
    body.append("resolution_name", normalizeVideoResolution(config.vquality, model));
    body.append("generate_audio", String(boolConfig(config.videoGenerateAudio, true)));
    body.append("watermark", String(boolConfig(config.videoWatermark, false)));
    body.append("mode", mode);
    if (mode === "frames") {
        if (images[0]) {
            body.append("first_frame", images[0]);
        }
        if (images[1]) {
            body.append("last_frame", images[1]);
        }
    } else {
        images.forEach((file) => {
            body.append("image[]", file);
        });
    }
    videos.forEach((file) => body.append("video[]", file));
    audios.forEach((file) => body.append("audio[]", file));
    try {
        const headers = { ...aiHeaders(config), ...submissionHeaders(options) };
        return await submitVideoModel(model, "openai", options, begin => {
            begin();
            return axios.post<ApiVideoResponse>(aiApiUrl(config, "/videos"), body, { headers, signal: options?.signal, timeout: 0 });
        }, openAIVideoTaskId);
    } catch (error) {
        if (error instanceof VideoReferenceCheckError) throw error;
        reportError("video", "submit", error, "video-openai");
        throw await readAxiosError(error, apiText("videoTaskCreateFailed"));
    }
}

async function createBridgeVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], info: VideoModelInfo, options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const videos = options?.videos || [], audios = options?.audios || [];
    const expanded = info.parameters?.reference_input_types?.includes('https_url') ? info.parameters : undefined;
    const expandedVideo = expanded && await Promise.all(videos.map(video => expanded.duration_follows_input
        ? videoSourceLink(video.url, expanded, true) || ""
        : referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const expandedAudio = expanded && await Promise.all(audios.map(audio => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    // Keep public-only inputs as URLs. In particular, do not download a video
    // and disguise it as inline media when the upstream requires a prior upload.
    const videoInputs = expandedVideo || (info.provider === "zhiying"
        ? await Promise.all(videos.map(video => videoReferenceFileId(video) || referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)))
        : videos.map(video => videoBridgeMediaUrl(video.url, "视频")));
    const audioFiles = expandedAudio || (info.provider === 'zhiying' || info.id.startsWith('wan3.0-video') ? undefined : await Promise.all(audios.map(audio => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options))));
    const audioInputs = expandedAudio || (info.provider === "zhiying"
        ? await Promise.all(audios.map(audio => videoReferenceFileId(audio) || referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)))
        : info.id.startsWith("wan3.0-video")
            ? audios.map(audio => videoBridgeMediaUrl(audio.url, "音频"))
            : await Promise.all(audioFiles!.map(readFileAsDataUrl)));
    const grok = info.id.startsWith("grok-");
    const bridgeImageIds = info.provider === 'zhiying' ? references.map(videoReferenceFileId) : undefined;
    const bridgeImageFiles = bridgeImageIds && await preparedImages(references.filter((_, index) => !bridgeImageIds[index]), options);
    const availableImages = bridgeImageFiles && bridgeImageFiles.values();
    const bridgeImages = bridgeImageIds?.map(id => id || availableImages!.next().value!);
    const images = expanded ? await Promise.all(references.map(async image => options?.inspected?.get('image:' + image.id) ||
        dataUrlToFile({ ...image, dataUrl: await imageInput(image, options) }))) :
        grok || bridgeImages ? [] : await preparedImages(references, options, info.id === "veo-3.1" ? "png" : undefined);
    const grokImages: string[] = [];
    if (grok) for (const image of references) {
        const source = image.url || image.dataUrl;
        if (!image.storageKey && /^https:\/\//i.test(source)) grokImages.push(videoBridgeMediaUrl(source, '图片'));
        else {
            const [file] = await preparedImages([image], options);
            images.push(file);
            grokImages.push(await readFileAsDataUrl(file));
        }
    }
    const measuredDurations = options?.materialChecks?.filter(item => item.material.kind === 'video').map(item => item.meta?.durationMs ?? ('durationMs' in item.material.source ? item.material.source.durationMs : undefined)) ||
        videos.map(video => video.durationMs);
    const referenceVideoDurationTotal = measuredDurations.every(duration => Number.isFinite(duration) && duration! > 0)
        ? measuredDurations.reduce<number>((total, duration) => total + duration! / 1000, 0)
        : undefined;
    const request = await encodeVideoBridgeRequest(buildVideoBridgeRequest(info, config, modelOptionName(model), prompt, {
        images, bridgeImages,
        imageDataUrls: grok ? grokImages : expanded || info.provider === "zhiying" || info.id.startsWith('wan3.0-video') || /^(veo-|gemini-omni-)/.test(info.id) ? [] : await Promise.all(images.map(readFileAsDataUrl)),
        videos: videoInputs,
        audios: audioInputs,
        audioFiles,
        referenceVideoDurationTotal,
    }), info);
    options?.signal?.throwIfAborted();
    try {
        const headers = { ...aiHeaders(config, request.contentType), 'Idempotency-Key': options?.nativeJobKey || crypto.randomUUID(), ...submissionHeaders(options) };
        return await submitVideoModel(model, "openai", options, begin => submitVideoBridge<ApiVideoResponse>(aiApiUrl(config, '/videos'), request.body, headers, options?.signal, () => {
            options?.assertCurrent?.();
            assertVideoModelActive(config, model);
            const latest = getVideoModelInfo(config, model);
            if (JSON.stringify(latest?.parameters) !== JSON.stringify(info.parameters)) throw Object.assign(Error('视频参数已更新'), { code: 'model_parameters_changed' });
            begin();
        }, options?.singleAttempt), openAIVideoTaskId);
    } catch (error) {
        if (error instanceof VideoReferenceCheckError) throw error;
        const response = axios.isAxiosError(error) ? error.response : undefined;
        const reason = response?.status === 400 ? bridgeRejectionReason(videoErrorCode(response.data)) : undefined;
        reportError("video", "submit", error, "video-bridge", {
            phase: "submit", retryable: false,
            ...(axios.isAxiosError(error) && { transport: "http" }),
            ...(reason && { reason }),
        });
        if (response && response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status) && options?.onReferenceFeedback && !options.signal?.aborted) {
            const diagnostic = videoRequestDiagnostic(response.config.url || '', response.data, response.headers, response.status, { readReferencePrefix: true,
                extensionSource: hasExtensionSource(info, config) });
            if (isVideoMaterialCode(diagnostic.errorCode)) {
                const checks = options.materialChecks || [];
                const versions = await materialVersions(checks).catch(() => []);
                if (options.signal?.aborted) throw error;
                const positions = checks.flatMap(({ material }, index) => versions[index] ? [{
                    kind: material.kind, index: material.index, id: material.source.id, version: versions[index],
                }] : []);
                const bindings = (diagnostic.referenceIssues || []).flatMap(issue => {
                    const source = positions.find(item => item.kind === issue.kind && item.index === issue.index);
                    return source ? [{ ...source, code: issue.code }] : [];
                });
                const referenceIssues = bindings.map(({ kind, index, code }) => ({ kind, index, code }));
                options.onReferenceFeedback({
                    model, bindings, ...(bindings.length ? {} : { candidates: positions }),
                    diagnostic: { ...diagnostic, bridgeRequestId: undefined, referenceIssues: referenceIssues.length ? referenceIssues : undefined },
                });
            }
        }
        throw await readAxiosError(error, apiText("videoTaskCreateFailed"));
    }
}

// Only interpret documented codes. A generic HTTP 400 cannot identify a
// particular model parameter or attachment and must not trigger a second POST.
function bridgeRejectionReason(code: string) {
    switch (code) {
        case "model_not_allowed": return "permission";
        case "model_paused": case "model_retired": case "model_unavailable": case "video_model_unavailable":
        case "model_parameters_changed": case "model_parameters_pending": return "configuration";
        case "video_service_busy": case "service_unavailable": case "creation_outcome_unknown": return "server";
        default: return "invalid-data";
    }
}

function videoReferenceFileId(item: { fileId?: string; url?: string; dataUrl?: string }) {
    if (item.fileId !== undefined) {
        if (!isVideoBridgeFileId(item.fileId)) throw Error('参考素材无法读取，请重新选择已经上传的素材。');
        return item.fileId;
    }
    return referenceId(item as ReferenceImage);
}

// Grok's native API accepts JSON, not the generic OpenAI multipart fields.
async function createGrokVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const videos = options?.videos || [], audios = options?.audios || [];
    const info = getVideoModelInfo(config, model);
    const grokModel = isGrokVideoModel(model) || Boolean(info?.id.startsWith("grok-imagine-video"));
    if (videos.length && (videos.length !== 1 || references.length || audios.length)) throw new Error(apiText("grokVideoEditReferences"));
    if ((info?.id || modelOptionName(model)) === "grok-imagine-video-1.5" && !references.length && !videos.length) throw new Error(apiText("grokVideoImageRequired"));
    const body: Record<string, unknown> = { model: modelOptionName(model), prompt };
    if (videos.length) {
        body.video = { url: await readFileAsDataUrl(await referenceMediaToFile(videos[0], "ref.mp4", "invalidReferenceVideo", options)) };
    } else {
        body.duration = Number(info ? config.videoSeconds : normalizeVideoSeconds(config.videoSeconds));
        body.aspect_ratio = videoAspectRatio(config.size);
        body.resolution = normalizeVideoResolution(config.vquality, model);
        if (!grokModel) {
            body.watermark = boolConfig(config.videoWatermark, false);
            body.generate_audio = boolConfig(config.videoGenerateAudio, true);
        }
        const images = await Promise.all((await preparedImages(references, options)).map(readFileAsDataUrl));
        if (resolveVideoMode(config.videoMode, images.length) === "reference" || audios.length) {
            if (images.length) body.reference_images = images.map(url => ({ url }));
        } else {
            if (images[0]) body.image = { url: images[0] };
            if (images[1]) body.last_frame = { url: images[1] };
        }
        if (audios.length) body.reference_audios = await Promise.all(audios.map(async audio => ({ url: await readFileAsDataUrl(await referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)) })));
    }
    options?.signal?.throwIfAborted();
    try {
        const headers = { ...aiHeaders(config, "application/json"), ...submissionHeaders(options) };
        return await submitVideoModel(model, "openai", options, begin => {
            begin();
            return axios.post<ApiVideoResponse>(aiApiUrl(config, videos.length ? "/videos/edits" : "/videos/generations"), body, { headers, signal: options?.signal, timeout: 0 });
        }, openAIVideoTaskId);
    } catch (error) {

        reportError("video", "submit", error, "video-grok");
        throw await readAxiosError(error, apiText("videoTaskCreateFailed"));
    }
}

async function pollOpenAIVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    let stage: "poll" | "download" = "poll";
    try {
        const taskPath = `/videos/${encodeURIComponent(task.id)}`;
        const response = await axios.get<ApiVideoResponse>(aiApiUrl(config, taskPath), { headers: aiHeaders(config), signal: options?.signal, timeout: 0 });
        await recordVideoDiagnostic(response, 'poll', options);
        const retryAt = videoRetryAt(response.headers['retry-after']);
        if (response.status === 202 && !response.data) return { status: "pending", retryAt };
        const video = unwrapVideoResponse(response.data);
        if (["failed", "error", "cancelled", "canceled", "expired"].includes(video.status || "")) {
            observeWebVideo(task, /^cancell?ed$/.test(video.status || "") ? "cancelled" : "failed", response);
            const failure = { status: "failed" as const, error: videoErrorText(video, { state: video.status, requestId: videoSiteRequestId(aiApiUrl(config, taskPath), response.headers) }) };
            if (confirmedVideoGenerationFailure(video, task.id, response.status)) definitiveFailures.add(failure);
            return failure;
        }
        if (['queued', 'processing', 'pending', 'in_progress'].includes(video.status || '')) {
            observeWebVideo(task, "pending", response);
            return { status: 'pending', retryAt };
        }
        if (video.status !== 'completed' && video.video?.respect_moderation === false) {
            observeWebVideo(task, "failed", response);
            return { status: "failed", error: videoErrorText(video.error ? video : { code: 'content_policy' }, { requestId: videoSiteRequestId(aiApiUrl(config, taskPath), response.headers) }) };
        }
        const url = videoResultUrl(video);
        // Sub2API returns an authenticated relay URL. Rebuild it from the fixed
        // account endpoint; never attach the API key to an upstream media URL.
        const contentPath = `${taskPath}/content`;
        if (url && !isVideoContentRelay(url, config.baseUrl, contentPath)) {
            stage = 'download';
            const result = await videoResultFromUrl(url, options);
            observeWebVideo(task, "success", response);
            return { status: "completed", result };
        }
        if (url || video.status === "completed") {
            stage = "download";
            const content = await axios.get<Blob>(aiApiUrl(config, contentPath), { headers: aiHeaders(config), responseType: "blob", signal: options?.signal, timeout: 0 });
            await recordVideoDiagnostic(content, 'download', options);
            await assertVideoBlob(content.data, videoRetryAt(content.headers['retry-after']));
            observeWebVideo(task, "success", response);
            return { status: "completed", result: { blob: content.data } };
        }
        if (video.status === "done") {
            observeWebVideo(task, "failed", response);
            return { status: "failed", error: apiText("noPlayableVideo") };
        }
        return { status: "pending", retryAt };
    } catch (error) {

        await recordVideoDiagnostic(error, stage, options);
        reportError("video", stage, error, stage === "download" ? "video-content" : "video-openai");
        const safe = await readAxiosError(error, apiText("videoTaskQueryFailed"), stage);
        if (safe.videoRetryable) return { status: 'pending', reason: safe.message, code: safe.videoCode, retryAt: safe.retryAt };
        throw safe;
    }
}

async function videoResultFromUrl(url: string, options?: RequestOptions): Promise<VideoGenerationResult> {
    try {
        const response = await axios.get<Blob>(withLocalProxy(url), { responseType: "blob", signal: options?.signal, timeout: 0 });
        await assertVideoBlob(response.data, videoRetryAt(response.headers['retry-after']));
        return { blob: response.data };
    } catch (error) {

        reportError("video", "download", error, "video-content");
        if (axios.isCancel(error) || options?.signal?.aborted) throw error;
        throw error;
    }
}

async function createGeminiVideoTask(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], options?: VideoMediaOptions): Promise<VideoGenerationTask> {
    const images = await Promise.all(references.map(image => imageInput(image, options)));
    const videos = await Promise.all((options?.videos || []).map((video) => referenceMediaToFile(video, "ref.mp4", "invalidReferenceVideo", options)));
    const audios = await Promise.all((options?.audios || []).map((audio) => referenceMediaToFile(audio, "ref.mp3", "invalidReferenceAudio", options)));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const instance: Record<string, unknown> = { prompt };
    if (mode === "frames") {
        if (images[0]) instance.image = parseDataUrlInline(images[0]);
        if (images[1]) instance.lastFrame = parseDataUrlInline(images[1]);
    } else {
        instance.referenceImages = images.map((dataUrl) => ({ image: parseDataUrlInline(dataUrl), referenceType: "asset" }));
    }
    if (videos[0]) instance.video = await fileToGeminiInline(videos[0]);
    if (audios[0]) instance.audio = await fileToGeminiInline(audios[0]);
    try {
        const body = {
            instances: [instance],
            parameters: {
                aspectRatio: videoAspectRatio(config.size),
                durationSeconds: Number(normalizeVideoSeconds(config.videoSeconds)) || 8,
                resolution: normalizeVideoResolution(config.vquality, model),
                generateAudio: boolConfig(config.videoGenerateAudio, true),
                addWatermark: boolConfig(config.videoWatermark, false),
            },
        };
        const headers = { ...geminiVideoHeaders(config), ...submissionHeaders(options) };
        return await submitVideoModel(model, "gemini", options, begin => {
            begin();
            return axios.post<ApiEnvelope<GeminiVideoOperation>>(geminiVideoUrl(config, model, "predictLongRunning"), body, { headers, signal: options?.signal, timeout: 0 });
        }, data => unwrapEnvelope(data, apiText("noVideoTask")).name);
    } catch (error) {

        reportError("video", "submit", error, "video-gemini");
        throw await readAxiosError(error, apiText("videoTaskCreateFailed"));
    }
}

async function pollGeminiVideoTask(config: AiConfig, task: VideoGenerationTask, options?: RequestOptions): Promise<VideoGenerationTaskState> {
    try {
        const url = geminiOperationUrl(config, task.id);
        const response = await axios.get<ApiEnvelope<GeminiVideoOperation>>(url, { headers: geminiVideoHeaders(config), signal: options?.signal, timeout: 0 });
        const state = unwrapEnvelope(response.data, apiText("videoTaskQueryFailed"));
        if (state.error) {
            observeWebVideo(task, "failed", response);
            return { status: "failed", error: videoErrorText(state, { requestId: videoSiteRequestId(url, response.headers) }) };
        }
        if (!state.done) {
            observeWebVideo(task, "pending", response);
            return { status: "pending", retryAt: videoRetryAt(response.headers['retry-after']) };
        }
        const uri = state.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri;
        if (!uri) {
            observeWebVideo(task, "failed", response);
            return { status: "failed", error: apiText("noPlayableVideo") };
        }
        const mediaUrl = uri.includes("key=") ? uri : `${uri}${uri.includes("?") ? "&" : "?"}key=${config.apiKey}`;
        const result = await videoResultFromUrl(mediaUrl, options);
        observeWebVideo(task, "success", response);
        return { status: "completed", result };
    } catch (error) {

        reportError("video", "poll", error, "video-gemini");
        throw await readAxiosError(error, apiText("videoTaskQueryFailed"), 'poll');
    }
}

function assertVideoConfig(config: AiConfig, model: string) {
    if (!model) throw new Error(apiText("videoModelRequired"));
    if (!config.baseUrl.trim()) throw new Error(apiText("baseUrlRequired"));
    if (!config.apiKey.trim()) throw new Error(apiText("apiKeyRequired"));
}

function geminiVideoBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}

function geminiVideoUrl(config: Pick<AiConfig, "baseUrl">, model: string, action: string) {
    return withLocalProxy(`${geminiVideoBaseUrl(config)}/models/${encodeURIComponent(modelOptionName(model).replace(/^models\//, ""))}:${action}`);
}

function geminiOperationUrl(config: Pick<AiConfig, "baseUrl">, name: string) {
    return withLocalProxy(`${geminiVideoBaseUrl(config)}/${name.replace(/^\//, "")}`);
}

function geminiVideoHeaders(config: Pick<AiConfig, "apiKey">) {
    return { "x-goog-api-key": config.apiKey, "Content-Type": "application/json" };
}

function videoAspectRatio(size: string) {
    const ratio = inferVideoRatio(size);
    return ratio === "auto" ? "16:9" : ratio;
}

function parseDataUrlInline(dataUrl: string, fallbackType = "image/png"): GeminiInlineData {
    const match = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
    return { bytesBase64Encoded: match?.[2] || "", mimeType: match?.[1] || fallbackType };
}

async function fileToGeminiInline(file: File): Promise<GeminiInlineData> {
    return parseDataUrlInline(await readFileAsDataUrl(file), file.type || "application/octet-stream");
}

async function referenceMediaToFile(item: { id: string; name: string; type?: string; url?: string; storageKey?: string }, fallbackName: string, errorKey: "invalidReferenceVideo" | "invalidReferenceAudio", options?: VideoMediaOptions) {
    const checked = options?.inspected?.get((errorKey === 'invalidReferenceVideo' ? 'video:' : 'audio:') + item.id);
    if (checked) return checked;
    let blob = item.storageKey ? await getMediaBlob(item.storageKey) : null;
    if (!blob) {
        const url = item.storageKey ? await resolveMediaUrl(item.storageKey, item.url || "") : item.url || "";
        if (!url) throw new Error(apiText(errorKey));
        try {
            blob = await (await fetch(url, { signal: options?.signal })).blob();
        } catch (error) {

            reportError("video", "load", error, "video-reference");
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            throw new Error(apiText(errorKey));
        }
    }
    if (!blob.size) throw new Error(apiText(errorKey));
    return new File([blob], item.name || fallbackName, { type: item.type || blob.type || "application/octet-stream" });
}

function normalizeVideoSeconds(value: string) {
    return clampVideoSeconds(value);
}

function resolveVideoMode(mode: string | undefined, imageCount: number) {
    if (mode === "reference" || imageCount > 2) return "reference";
    return "frames";
}

function normalizeVideoSize(value: string, resolution?: string) {
    if (value === "auto") return null;
    if (/^\d+x\d+$/.test(value || "")) return value;
    const ratio = inferVideoRatio(value || "16:9");
    if (ratio === "auto") return null;
    return computeVideoSize(resolution || "720", ratio);
}

function normalizeVideoResolution(value: string, model?: string) {
    return normalizeVideoResolutionForModel(value, model);
}

function unwrapVideoResponse(payload: ApiVideoResponse) {
    return unwrapEnvelope(payload, apiText("noVideoTask"));
}

function unwrapEnvelope<T>(payload: ApiEnvelope<T>, emptyMessage: string): T {
    if (!payload) throw new Error(emptyMessage);
    if (typeof payload === "object" && "code" in payload && payload.code !== undefined) {
        if (payload.code !== 0 && payload.code !== "0") throw new Error(readApiErrorMessage(payload) || apiText("requestFailed"));
        if (!payload.data) throw new Error(emptyMessage);
        return payload.data;
    }
    return payload as T;
}

function videoResultUrl(payload: VideoResponse) {
    return [payload.video?.url, payload.video_url, payload.result_url, payload.url, payload.content?.video_url, payload.content?.url].find((url) => typeof url === "string" && (isPublicMediaUrl(url) || url.startsWith("/v1/videos/")));
}

function isVideoContentRelay(value: string, baseUrl: string, path: string) {
    try {
        const url = new URL(value, baseUrl);
        return ["https://oneyes.ai", "https://api.oneyes.ai", new URL(baseUrl).origin].includes(url.origin) && url.pathname === `/v1${path}`;
    } catch { return false; }
}

function readApiErrorMessage(value: unknown): string {
    return videoErrorText(value);
}

async function readAxiosError(error: unknown, _fallback: string, stage?: string) {
    if (axios.isCancel(error) || error instanceof Error && ['AbortError', 'CanceledError'].includes(error.name)) return Object.assign(videoUserError(error), { videoRetryable: false, retryAt: undefined as number | undefined, videoCode: '' });
    const response = axios.isAxiosError(error) ? error.response : undefined;
    let data = response?.data;
    if (data instanceof Blob && /json|text\/|html/i.test(data.type)) data = await data.text();
    const safe = new Error(videoErrorText(response ? { response: { ...response, data } } : error, { stage, requestId: response ? videoSiteRequestId(response.config.url || '', response.headers) : undefined }), { cause: error });
    if (error instanceof Error) safe.name = error.name;
    if (stage && ['video_task_expired', 'video_task_canceled'].includes(videoErrorCode(data))) safe.name = 'VideoTaskFailed';
    const previous = error as { videoRetryable?: boolean; retryAt?: number; videoCode?: string };
    return Object.assign(safe, {
        videoRetryable: Boolean(stage && (previous?.videoRetryable || response && ![401, 403, 404, 410].includes(response.status) && videoErrorRetryable(data))),
        retryAt: response ? videoRetryAt(response.headers['retry-after']) : previous?.retryAt,
        videoCode: videoErrorCode(data) || previous?.videoCode || '',
    });
}

async function assertVideoBlob(blob: Blob, retryAt?: number) {
    if (!/json|text\/|html/i.test(blob.type)) return;
    let payload: unknown;
    try {
        payload = JSON.parse(await blob.text());
    } catch {
        throw Error(videoErrorText(undefined, { stage: 'download' }));
    }
    throw Object.assign(Error(videoErrorText(payload, { stage: 'download' })), { videoRetryable: videoErrorRetryable(payload), videoCode: videoErrorCode(payload), retryAt });
}

function isPublicMediaUrl(value: string) {
    return /^https?:\/\//i.test(value || "");
}

function delay(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        const abort = () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
        signal?.addEventListener("abort", abort, { once: true });
    });
}
