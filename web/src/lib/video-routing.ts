import localforage from "localforage";
import { create } from "zustand";
import { modelPickerOptions, getVideoModelInfo, hasExtensionSource, videoModelConfigError, videoModelPromptError } from "./video-model-info";
import { videoModelMetadata } from "./video-model-status";
import type { VideoReferenceSummary } from "./video-capabilities";
import { useVideoCatalogStore } from "@/stores/use-video-catalog-store";
import { isModelUnavailable, normalizeModelOptionValue, resolveModelChannel, selectableModelsByCapability, type AiConfig } from "@/stores/use-config-store";
import { currentVideoModelIds, videoRoutingScope } from "@/services/api/model-catalog";
import { videoMaterialCounts, videoRouteMaterialIssue, videoSourceIssue, type VideoMaterial } from "@/services/api/video-reference-check";
import { videoReferenceFileLimit } from "./video-material-policy";

export type VideoRoute = { mode: "priority" | "balanced"; failover: boolean; backups: string[]; primaryIndex?: number };
export type VideoRouteInput = VideoReferenceSummary & { prompt?: string; materials?: readonly VideoMaterial[] };
export function videoRouteInput(prompt: string, materials: readonly VideoMaterial[], preview?: readonly VideoMaterial[]): VideoRouteInput {
    // Preserve submission order. A replaced or disconnected source cannot donate
    // limits to a new candidate. No blobs are retained in routing preferences.
    const checked = preview?.length ? materials.map(material => {
        const previous = preview.find(old => old.key === material.key && old.url === material.url && old.revision === material.revision &&
            old.source.storageKey === material.source.storageKey && old.fileId === material.fileId && old.source.type === material.source.type);
        return previous?.measured ? { ...material, measured: previous.measured } : material;
    }) : materials;
    return { prompt, materials: checked, ...videoMaterialCounts(checked) };
}
export type VideoChoice = ReturnType<typeof modelPickerOptions>[number];
type SavedRoutes = Record<string, VideoRoute | null>;
export const useVideoRoutes = create<SavedRoutes>(() => ({}));
const loading = new Map<string, Promise<void>>();
const storageName = (scope: string) => "video-routing:v1:" + scope;

export function videoRouteKey(config: AiConfig, value: string) {
    const model = normalizeModelOptionValue(value, config.channels);
    if (!model || !model.includes("::")) return;
    const scope = videoRoutingScope(resolveModelChannel(config, model));
    return scope ? JSON.stringify([scope, model]) : undefined;
}

// Local-only preferences, isolated from project imports, other accounts and shared canvases.
export function readVideoRoute(key: string) {
    if (useVideoRoutes.getState()[key] !== undefined) return Promise.resolve();
    const pending = loading.get(key);
    if (pending) return pending;
    const load = localforage.getItem<VideoRoute>(storageName(key)).then(route => {
        const valid = route && (route.mode === "priority" || route.mode === "balanced") &&
            typeof route.failover === "boolean" && (route.mode === "balanced" || route.failover) &&
            Array.isArray(route.backups) && route.backups.length && route.backups.every(value => typeof value === "string" && value) &&
            (route.primaryIndex === undefined || Number.isInteger(route.primaryIndex) && route.primaryIndex >= 0 && route.primaryIndex <= route.backups.length);
        useVideoRoutes.setState({ [key]: valid ? route : null });
    }).finally(() => loading.delete(key));
    loading.set(key, load);
    return load;
}

export async function saveVideoRoute(key: string, route: VideoRoute | null) {
    await readVideoRoute(key);
    if (route) await localforage.setItem(storageName(key), route);
    else await localforage.removeItem(storageName(key));
    useVideoRoutes.setState({ [key]: route });
}

export function routeChoices(config: AiConfig, selected: string) {
    const model = normalizeModelOptionValue(selected, config.channels);
    if (!model || !videoRouteKey(config, model) || isModelUnavailable(config, model, "video")) return [];
    const catalog = useVideoCatalogStore.getState().catalog;
    const info = getVideoModelInfo(config, model, catalog);
    if (!info || info.parameters?.duration_follows_input) return [];
    const channel = resolveModelChannel(config, model);
    const ids = currentVideoModelIds(channel);
    const options = selectableModelsByCapability({ ...config, channels: [channel] }, "video").filter(option =>
        option.startsWith(channel.id + "::") && ids?.has(option.slice(channel.id.length + 2)) &&
        !channel.models.find(model => option === channel.id + "::" + model.name)?.script?.trim());
    if (!options.includes(model)) return [];
    // The anchored model always keeps its original exact request ID, including a still-valid alias.
    const primary = modelPickerOptions(config, [model], model, catalog)[0];
    if (!primary?.canonical) return [];
    const others = modelPickerOptions(config, options, model, catalog).filter(option => {
        if (!option.canonical || option.canonical === primary.canonical) return false;
        const candidate = getVideoModelInfo(config, option.value, catalog);
        return candidate && !candidate.parameters?.duration_follows_input;
    });
    return [primary, ...others];
}

export function videoRouteIssue(config: AiConfig, value: string, input: VideoRouteInput) {
    const info = getVideoModelInfo(config, value);
    if (!info) return "模型不可用";
    const settings = videoModelConfigError(config, value, input);
    if (settings) return settings;
    const extension = hasExtensionSource(info, config);
    const totals = { video: 0, audio: 0 };
    for (const material of input.materials || []) {
        const sourceIssue = videoSourceIssue(material, info);
        if (sourceIssue) return material.label + " · " + sourceIssue;
        const limit = videoReferenceFileLimit(info, material.kind);
        if (limit === 0) return material.label + " · 此模型不支持该类素材。";
        const bytes = material.measured?.bytes ?? ("bytes" in material.source && material.source.bytes);
        if (!material.fileId && bytes && limit && bytes > limit) return material.label + " · 已超过此模型的文件大小上限。";
        const source = extension && material.kind === "video" && material.index === 0;
        const problem = videoRouteMaterialIssue(info, material, source);
        if (problem) return material.label + " · " + problem;
        if (source || material.kind === "image") continue;
        const total = info.parameters?.[material.kind === "video" ? "reference_video_total_max_seconds" : "reference_audio_total_max_seconds"];
        totals[material.kind] += material.measured?.durationMs || 0;
        if (total && totals[material.kind] > total * 1000) return material.label + " · 合计时长超过 " + total + " 秒";
    }
    if (config.videoMode === "reference" && ["edit", "extend"].includes(config.videoReferenceTask || "") &&
        !info.parameters?.reference_task_types?.includes(config.videoReferenceTask!)) return "不支持当前视频编辑方式";
    if (config.videoMode === "frames" && input.imageCount === 1 && config.videoFrameRole === "last" &&
        !info.parameters?.tail_frame_without_first) return "不支持单独使用尾帧";
    if (config.videoOutputFormat && !(info.parameters?.output_formats || ["mp4"]).includes(config.videoOutputFormat)) return "不支持当前输出格式";
    // "true" is also the global legacy default on models with no audio control.
    const primary = getVideoModelInfo(config, config.model || config.videoModel);
    if (primary?.audio && primary.audio !== "unsupported" && (!info.audio || info.audio === "unsupported")) return "不支持当前音频设置";
    if (primary?.audio === "optional" && config.videoGenerateAudio === "false" && info.audio === "required") return "该模型固定生成音频";
    if (primary?.parameters?.generate_audio && config.videoGenerateAudio === "false" && info.audio === "optional") return "当前模型固定生成音频，请先确认声音设置";
    if (config.videoWatermark === "true" && info.watermark !== "optional") return "不支持当前水印设置";
    if (input.prompt !== undefined) return videoModelPromptError(info, input.prompt, config);
}

/** null is the chosen model, kept distinct from removable alternatives. */
export function videoRouteOrder(route?: VideoRoute | null) {
    const sequence: (string | null)[] = [...new Set(route?.backups)];
    sequence.splice(route?.primaryIndex || 0, 0, null);
    return sequence;
}

export function eligibleVideoChoices(config: AiConfig, selected: string, route: VideoRoute, input: VideoRouteInput) {
    const [primary, ...others] = routeChoices(config, selected);
    if (!primary) return [];
    const choices = new Map(others.map(item => [item.value, item]));
    const current = { ...config, model: primary.value, videoModel: primary.value };
    if (videoRouteIssue(current, primary.value, input)) return [primary];
    return videoRouteOrder(route).flatMap(value => {
        if (value === null) return [primary];
        const option = choices.get(value);
        return option && !videoRouteIssue(current, value, input) ? [option] : [];
    });
}

export function routeIdentity(config: AiConfig, model: string) {
    const current = normalizeModelOptionValue(model, config.channels);
    if (!current) return;
    const scope = videoRoutingScope(resolveModelChannel(config, current));
    const metadata = videoModelMetadata(config, current, useVideoCatalogStore.getState().catalog);
    return scope && metadata ? JSON.stringify([scope, metadata.id]) : undefined;
}
