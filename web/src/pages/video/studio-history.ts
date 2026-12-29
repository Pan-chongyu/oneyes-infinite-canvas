import { nanoid } from "nanoid";
import { normalizeVideoResolutionValue } from "@/components/video-settings-panel";
import { videoAdvancedOptions, type VideoAdvancedOptions } from "@/lib/video-model-defaults";
import { videoErrorMessages, videoErrorText, videoDisplayText } from "@/lib/video-display-text";
import { splitModelInformation } from "@/lib/model-information";
import { resolveMediaUrl, videoLogStore as logStore } from "@/services/file-storage";
import { resolveImageUrl, ensureImagePreview } from "@/services/image-storage";
import type { VideoGenerationTask } from "@/services/api/video";
import type { VideoMaterialFeedback } from "../../../../desktop/video-diagnostics.mjs";
import type { AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import i18n from "@/i18n";

export type GeneratedVideo = {
    id: string;
    url: string;
    storageKey: string;
    durationMs?: number;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

export type GenerationLog = {
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    videos?: ReferenceVideo[];
    audios?: ReferenceAudio[];
    sourceVideoUrl?: string;
    onlyMentioned?: boolean;
    durationMs: number;
    size: string;
    resolution: string;
    seconds: string;
    status: "pending" | "success" | "failed";
    task?: VideoGenerationTask;
    video?: GeneratedVideo;
    error?: string;
    feedback?: VideoMaterialFeedback;
};

type GenerationLogConfig = Pick<AiConfig, "model" | "videoModel" | "size" | "vquality" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark" | "videoMode"> & VideoAdvancedOptions;

export { logStore };

export function historyModel(model: string) {
    const raw = splitModelInformation(model.slice(model.indexOf("::") < 0 ? 0 : model.indexOf("::") + 2)).name;
    return /(?:https?:|file:|data:|bearer\s|sk[-_])/i.test(raw) ? i18n.t("workbench.model") : videoDisplayText(raw);
}

export function unconfirmedVideo(log: GenerationLog) {
    return !log.task?.id && log.status === "failed" && (log.error === i18n.t("videoWorkbench.noReceipt") ||
        log.error?.split("\n")[0] === videoErrorMessages.creation_outcome_unknown);
}

export function reuseVideoConfig(current: AiConfig, log: GenerationLog): AiConfig {
    const saved = log.config;
    return {
        ...current,
        videoModel: saved.videoModel || log.model || current.videoModel,
        videoSize: saved.size || current.videoSize,
        vquality: saved.vquality || current.vquality,
        videoSeconds: saved.videoSeconds || current.videoSeconds,
        videoGenerateAudio: saved.videoGenerateAudio,
        videoWatermark: saved.videoWatermark,
        videoMode: saved.videoMode,
        videoOutputFormat: saved.videoOutputFormat,
        videoFrameRole: saved.videoFrameRole,
        videoReferenceTask: saved.videoReferenceTask,
    };
}

// Reopen local originals only on reuse. A missing file must not hide the other entries.
export async function restoreReferences(log: GenerationLog) {
    const references = await Promise.all(log.references.map(async item => {
        void ensureImagePreview(item.storageKey).catch(() => undefined);
        return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl).catch(() => "") };
    }));
    const local = async <T extends ReferenceVideo | ReferenceAudio>(item: T) =>
        ({ ...item, url: await resolveMediaUrl(item.storageKey, item.url).catch(() => "") });
    const videos = await Promise.all((log.sourceVideoUrl ? [] : log.videos || []).map(local));
    const audios = await Promise.all((log.audios || []).map(local));
    return { references, videos, audios };
}

export async function readStoredLogs() {
    if (typeof window === "undefined") return [];
    const logs: GenerationLog[] = [];
    await logStore.iterate<GenerationLog, void>(value => { logs.push(value); });
    return logs.map(normalizeLog).sort((a, b) => b.createdAt - a.createdAt);
}

function normalizeLog(log: Partial<GenerationLog>): GenerationLog {
    const video = log.video?.storageKey ? { ...log.video, url: "" } : log.video;
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || historyModel(log.model || "") || i18n.t("workbench.untitled"),
        prompt: log.prompt || "",
        time: log.time || new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model: log.model || config.videoModel || "",
        config,
        references: log.references || [],
        videos: log.videos,
        audios: log.audios,
        sourceVideoUrl: log.sourceVideoUrl,
        onlyMentioned: log.onlyMentioned === true,
        durationMs: log.durationMs || 0,
        size: log.size || config.size || "",
        resolution: normalizeVideoResolutionValue(log.resolution || config.vquality || ""),
        seconds: log.seconds || config.videoSeconds || "",
        status: log.status === "pending" && !log.task?.id ? "failed" : log.status || "success",
        task: log.task,
        video,
        error: log.status === "pending" && !log.task?.id ? i18n.t("videoWorkbench.noReceipt") : log.error ? videoErrorText(log.error) : undefined,
        feedback: log.feedback,
    };
}

export function serializeLog(log: GenerationLog): GenerationLog {
    return {
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        videos: log.videos?.map(item => ({ ...item, url: item.storageKey ? "" : item.url })),
        audios: log.audios?.map(item => ({ ...item, url: item.storageKey ? "" : item.url })),
        video: log.video?.storageKey ? { ...log.video, url: "" } : log.video,
    };
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        videoModel: log.config?.videoModel || log.model || "",
        size: log.config?.size || log.size || "",
        vquality: normalizeVideoResolutionValue(log.config?.vquality || log.resolution || ""),
        videoSeconds: log.config?.videoSeconds || log.seconds || "",
        videoGenerateAudio: log.config?.videoGenerateAudio || "true",
        videoWatermark: log.config?.videoWatermark || "false",
        videoMode: log.config?.videoMode === "reference" ? "reference" : "frames",
        ...videoAdvancedOptions(log.config || {}),
    };
}

export function buildLog({ prompt, model, config, references, videos, audios, sourceVideoUrl, onlyMentioned, durationMs, status, task, video, error }: {
    prompt: string; model: string; config: AiConfig; references: ReferenceImage[]; videos?: ReferenceVideo[]; audios?: ReferenceAudio[];
    sourceVideoUrl?: string; onlyMentioned?: boolean; durationMs: number; status: GenerationLog["status"]; task?: VideoGenerationTask; video?: GeneratedVideo; error?: string;
}): GenerationLog {
    const logConfig = {
        model: config.model,
        videoModel: config.videoModel,
        size: config.size,
        vquality: normalizeVideoResolutionValue(config.vquality),
        videoSeconds: config.videoSeconds,
        videoGenerateAudio: config.videoGenerateAudio,
        videoWatermark: config.videoWatermark,
        videoMode: config.videoMode === "reference" ? "reference" : "frames",
        ...videoAdvancedOptions(config),
    };
    return {
        id: nanoid(),
        createdAt: Date.now(),
        title: Array.from(prompt).slice(0, 12).join('') || i18n.t("workbench.untitled"),
        prompt,
        time: new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model,
        config: logConfig,
        references,
        videos: sourceVideoUrl ? undefined : videos,
        audios,
        sourceVideoUrl,
        onlyMentioned,
        durationMs,
        size: logConfig.size,
        resolution: logConfig.vquality,
        seconds: logConfig.videoSeconds,
        status,
        task,
        video,
        error,
    };
}
