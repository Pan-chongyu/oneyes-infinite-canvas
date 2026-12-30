import type { AiConfig } from "@/stores/use-config-store";
import { inferVideoRatio, parseVideoResolution, parsePixelSize, parseAspectRatio } from "./media-size";
import { videoModelCatalog, type VideoModelInfo } from "./video-model-catalog";
import { modelInformationPriority, splitModelInformation } from './model-information';
import { videoDisplayText } from './video-display-text';
import { isManagedVideoModel, supportsNativeVideoRequest, videoModelMetadata, videoModelState } from './video-model-status';
import { useVideoCatalogStore, type VideoCatalog } from '@/stores/use-video-catalog-store';
import { publicVideoText } from '../../../desktop/video-catalog.mjs';
import type { VideoAdvancedOptions } from './video-model-defaults';
const priceUnits = { per_second: '秒', per_generation: '条', per_million_tokens: '百万 Token' };

function priceLabel(variant = '') {
    return variant === 'base' ? '基础档' : variant.replace(/_without_video$/, ' 无参考视频').replace(/_with_video$/, ' 有参考视频');
}

/** The audited OneYes bridge prices must not label another provider or a script. */
export function getVideoModelInfo(config: AiConfig, value = config.model || config.videoModel, catalog = useVideoCatalogStore.getState().catalog): VideoModelInfo | undefined {
    const separator = value.indexOf("::");
    const model = separator < 0 ? value : value.slice(separator + 2);
    const channel = separator < 0
        ? config.channels.find((entry) => entry.models.some((item) => item.name === model))
        : config.channels.find((entry) => entry.id === value.slice(0, separator));
    if (separator >= 0 && !channel) return undefined;
    if (channel?.models.find((entry) => entry.name === model)?.script?.trim()) return undefined;
    try {
        const url = new URL(channel?.baseUrl || config.baseUrl);
        if (!["https:", "http:"].includes(url.protocol) || !["api.oneyes.ai", "oneyes.ai"].includes(url.hostname)) return undefined;
    } catch { return undefined; }
    // Only OneYes' explicit Video channel uses the unified bridge for bare
    // Grok IDs. Other native accounts and third-party endpoints stay native.
    const unifiedVideo = channel?.id === "oneyes-minimax" || channel?.oneYes?.platform === "grok";
    let info = videoModelCatalog.find((entry) => entry.aliases.includes(model) || model === entry.id && (!entry.id.startsWith("grok-") || unifiedVideo));
    const metadata = videoModelMetadata(config, value, catalog);
    if (!info && metadata && (!metadata.id.startsWith('grok-') || unifiedVideo)) info = videoModelCatalog.find(entry => entry.id === metadata.id);
    const parameters = metadata?.parameters;
    if (parameters && metadata) {
        const durations = Object.values(parameters.resolutions).flatMap(entry => entry.durations || [entry.duration_min!, entry.duration_max!]);
        const expanded = parameters.reference_input_types?.includes('https_url');
        const modes = parameters.reference_modes?.flatMap<"frames" | "reference">(mode =>
            mode === "frames" ? ["frames"] : mode === "multi_reference" ? ["reference"] : []) || [];
        info = { id: metadata.id, provider: expanded ? '88api' : info?.provider || 'zhiying', aliases: metadata.request_ids, summary: metadata.model_info, parameters,
            resolutions: Object.keys(parameters.resolutions).map(value => value.replace(/p$/, '')),
            duration: { min: Math.min(...durations), max: Math.max(...durations) },
            defaultResolution: parameters.default_resolution.replace(/p$/, ''), defaultSeconds: parameters.default_duration,
            ratios: [...new Set(parameters.aspect_ratios.map(value => value === 'adaptive' ? 'auto' : value))], modes: modes.length ? modes : ["reference"],
            promptMin: parameters.prompt_min, promptMax: parameters.prompt_max,
            audio: parameters.audio_toggle_supported ? "optional" : parameters.generate_audio ? "required" : undefined,
            referenceLimits: parameters.reference_limits, referenceFileMaxBytes: parameters.reference_file_max_bytes,
            priceLines: [], notes: [] };
    }
    if (!info) return;
    if (metadata) {
        const tiers = metadata.prices.map(price => (price.resolution || price.variant)?.match(/^((?:\d+p|\d+k))(?:_with(?:out)?_video)?$/i)?.[1].toLowerCase().replace(/p$/, ''));
        const resolutions = info.resolutions.filter(tier => tiers.includes(tier));
        info = { ...info,
            // Older adapters do not publish structured parameters. A priced tier
            // may narrow the audited controls but cannot add an unsupported one.
            resolutions: !parameters && tiers.every(Boolean) && resolutions.length ? resolutions : info.resolutions,
            summary: metadata.price_stale ? '' : metadata.model_info,
            capabilities: metadata.capabilities,
            priceDescription: metadata.price_stale ? '' : metadata.price_description.split(/[；;\n]/).map(part => part.trim()).filter(part => part && !/[¥￥]|加价|预扣/.test(part)).join('。'),
            priceLines: metadata.price_stale ? [] : metadata.prices.map(price => `${priceLabel(price.resolution || price.variant)} ¥${price.amount_cny}/${priceUnits[price.unit as keyof typeof priceUnits]}`.trim()),
            notes: metadata.capabilities ? [] : info.notes.filter(note => !/[¥￥]|(?:预扣|成本|余额|上游)/.test(note)).map(videoDisplayText),
        };
    } else if (isManagedVideoModel(config, value, catalog)) {
        // A local adapter describes the protocol, but its old prices are not a quote.
        info = { ...info, summary: '', priceLines: [], notes: [] };
    }
    const limits = channel?.models.find(entry => entry.name === model)?.referenceFileMaxBytes;
    // Keep both independent constraints; the request uses their minimum.
    if (limits === undefined) return info;
    return { ...info, referenceFileMaxBytes: Object.fromEntries((['image', 'video', 'audio'] as const).map(kind => {
        const fromCatalog = typeof info.referenceFileMaxBytes === 'number' ? info.referenceFileMaxBytes : info.referenceFileMaxBytes?.[kind];
        const fromKey = typeof limits === 'number' ? limits : limits[kind];
        return [kind, fromCatalog === undefined ? fromKey : fromKey === undefined ? fromCatalog : Math.min(fromCatalog, fromKey)];
    }).filter(([, limit]) => limit !== undefined)) };
}

export function videoModelOptionName(config: AiConfig, value: string, catalog = useVideoCatalogStore.getState().catalog) {
    const name = value.includes('::') ? value.slice(value.indexOf('::') + 2) : value;
    const metadata = videoModelMetadata(config, value, catalog);
    if (metadata) return videoDisplayText(metadata.model_info && !metadata.price_stale ? `${metadata.model_name} [${metadata.model_info}]` : metadata.model_name);
    if (isManagedVideoModel(config, value, catalog)) return publicVideoText(splitModelInformation(name).name) || (name ? '视频模型' : '');
    const info = getVideoModelInfo(config, value, catalog);
    if (splitModelInformation(name).information) return info?.id === 'wan3.0' ? name.replace(/\b5[-–]30(?=\s*(?:s|秒))/g, '10-30') : name;
    if (!info) return name;
    return `${info.id} [${info.summary}]`;
}

/** Display one entry per channel/model while preserving the exact selected ID. */
export function videoModelOptions(config: AiConfig, options: string[], current?: string) {
    return modelPickerOptions(config, options, current).map(option => option.value);
}

export function modelPickerOptions(config: AiConfig, options: string[], current?: string, catalog = useVideoCatalogStore.getState().catalog) {
    const groups = new Map<string, { values: string[]; video: boolean; metadata?: VideoCatalog['data'][number] }>();
    const raw = (value: string) => value.includes('::') ? value.slice(value.indexOf('::') + 2) : value;
    for (const value of options) {
        const channel = value.includes('::') ? value.slice(0, value.indexOf('::') + 2) : '';
        const model = config.channels.find(entry => channel === entry.id + '::')?.models.find(entry => entry.name === raw(value));
        const metadata = videoModelMetadata(config, value, catalog);
        const video = Boolean(metadata) || model?.capability === 'video';
        if (video && videoModelState(config, value, catalog).disabled) continue;
        const key = metadata ? 'public-video:' + metadata.id : video ? channel + splitModelInformation(raw(value)).name : value;
        const group = groups.get(key);
        if (group) group.values.push(value);
        else groups.set(key, { values: [value], video, metadata });
    }
    return [...groups.values()].map(({ values: candidates, video, metadata }) => {
        if (!video) {
            const label = raw(candidates[0]);
            return { value: candidates[0], label, name: label, information: '', canonical: undefined };
        }
        const currentChannel = current?.includes('::') ? current.slice(0, current.indexOf('::') + 2) : '';
        const localChoices = candidates.filter(candidate => currentChannel && candidate.startsWith(currentChannel));
        const choices = localChoices.length ? localChoices : candidates;
        const value = choices.find(candidate => raw(candidate) === metadata?.recommended_request_id) ||
            candidates.find(candidate => raw(candidate) === metadata?.recommended_request_id) ||
            choices.find(candidate => candidate === current) ||
            (metadata ? choices[0] : choices.reduce((best, candidate) => modelInformationPriority(raw(candidate)) > modelInformationPriority(raw(best)) ? candidate : best));
        const label = metadata ? videoModelOptionName(config, value, catalog) : publicVideoText(videoModelOptionName(config, value, catalog)) || '视频模型';
        return metadata ? { value, label, name: metadata.model_name, information: metadata.model_info, canonical: metadata.id } :
            { value, label, ...splitModelInformation(label), canonical: undefined };
    });
}

/** Reject unsupported selections before a paid POST; never mutate saved choices. */
export function videoModelConfigError(config: AiConfig, value = config.model || config.videoModel, inputs?: { imageCount: number; videoCount: number; audioCount: number }) {
    const info = getVideoModelInfo(config, value);
    if (!info) {
        const index = value.indexOf('::');
        const name = index < 0 ? value : value.slice(index + 2);
        const channel = config.channels.find(item => index < 0 ? item.models.some(model => model.name === name) : item.id === value.slice(0, index));
        let site = false;
        try { site = ['oneyes.ai', 'api.oneyes.ai'].includes(new URL(channel?.baseUrl || config.baseUrl).hostname); } catch { /* A custom endpoint keeps its existing protocol. */ }
        const native = supportsNativeVideoRequest(name);
        if (site && !native && !channel?.models.find(item => item.name === name)?.script?.trim()) return '该模型参数尚未完成适配，请刷新模型列表或选择其他模型；已有任务仍可取回。';
        return;
    }
    return videoModelParametersError(info, config, inputs);
}

type VideoModeOptions = Pick<AiConfig, 'videoMode' | 'videoReferenceTask'>;

// A dedicated extension source is not an ordinary reference video, nor the
// older "extend" task selector. Keep an explicit choice in saved preferences.
export function videoReferenceTasks(info?: VideoModelInfo) {
    return info?.parameters?.extend_video_supported ? ['reference', 'extend_source'] : info?.parameters?.reference_task_types;
}

export function hasExtensionSource(info?: VideoModelInfo, config?: VideoModeOptions) {
    return Boolean(info?.parameters?.extend_video_supported && config?.videoMode === 'reference' && config.videoReferenceTask === 'extend_source');
}

export function videoInputLimits(info: VideoModelInfo, config: VideoModeOptions) {
    const limits = info.referenceLimits;
    if (!hasExtensionSource(info, config)) return limits;
    return { ...limits, videos: (limits.videos ?? 0) + 1, total: limits.total === undefined ? undefined : limits.total + 1 };
}

// In this catalog contract both audio and container describe the result.
// Pre-upgrade snapshots kept the toggle and format but dropped generate_audio.
// Legacy encoders with a selectable audio track still need output_format.
export function hasFixedVideoOutput(params: VideoModelInfo['parameters']) {
    return Boolean(params?.reference_input_types?.includes('file_upload') &&
        params.audio_toggle_supported === false && params.output_formats?.length === 1 && params.output_formats[0] === 'mp4');
}

export function videoModelPromptError(info: VideoModelInfo | undefined, prompt: string, config?: VideoModeOptions) {
    if (!info) return;
    const length = Array.from(prompt.trim()).length;
    const params = info.parameters;
    if (!length && (params?.prompt_required ?? (hasFixedVideoOutput(params) && !hasExtensionSource(info, config)))) return '该模型需要提示词，请描述要生成的内容。';
    if (info.promptMin !== undefined && length < info.promptMin) return `该模型的提示词至少需要 ${info.promptMin} 个字符，还差 ${info.promptMin - length} 个。`;
    if (info.promptMax !== undefined && length > info.promptMax) return `该模型的提示词最多支持 ${info.promptMax} 个字符，请删减 ${length - info.promptMax} 个。`;
}

export function videoModelParametersError(info: VideoModelInfo, config: Pick<AiConfig, 'vquality' | 'videoSeconds' | 'size' | 'videoMode' | 'videoGenerateAudio'> & VideoAdvancedOptions, inputs?: { imageCount: number; videoCount: number; audioCount: number }) {
    const resolution = config.vquality.trim().toLowerCase().replace(/p$/, '');
    if (!/^(?:\d+|[1-9]\d*k)$/.test(resolution) || !info.resolutions.includes(resolution)) return `该模型支持 ${info.resolutions.map(tierLabel).join(" / ")}，请主动选择支持的分辨率；已保留原设置。`;
    if (info.parameters?.duration_follows_input) {
        if (inputs && (inputs.videoCount !== 1 || inputs.imageCount || inputs.audioCount)) return '请添加一个可公开读取的源视频链接。';
        return;
    }
    const seconds = Number(config.videoSeconds), duration = videoModelDuration(info, resolution);
    const automatic = seconds === -1 && info.parameters?.duration_automatic;
    if (!automatic && (!Number.isInteger(seconds) || seconds < duration.min || seconds > duration.max || duration.values && !duration.values.includes(seconds))) {
        const { min, max, values } = duration;
        const allowed = values && values.length !== max - min + 1 ? values.join(" / ") : min === max ? String(min) : `${min}–${max}`;
        return `该分辨率支持 ${allowed} 秒，请选择支持的时长。`;
    }
    const ratio = inferVideoRatio(config.size || "auto");
    const pixels = parsePixelSize(config.size), aspect = parseAspectRatio(ratio);
    if (pixels && aspect && pixels.width * aspect.height !== pixels.height * aspect.width) return '当前像素尺寸不能准确对应该模型的画幅比例，请主动选择比例；已保留原设置，不会自动裁切或缩放。';
    if (!info.ratios.includes(ratio)) return `该模型支持 ${info.ratios.map(item => item === "auto" ? "自动比例" : item).join(" / ")}，请调整画幅比例。`;
    const mode = config.videoMode === "reference" ? "reference" : "frames";
    if (!info.modes.includes(mode)) return info.modes.includes('frames')
        ? "该模型支持文字或首尾帧生成，请在参数面板中切换为首尾帧。"
        : "该模型仅支持参考模式，请在参数面板中主动切换。";
    if (info.audio === "required" && !info.parameters?.generate_audio && config.videoGenerateAudio === "false") return "该模型固定生成音频，请在参数面板中开启生成音频。";
    if (!inputs) return undefined;
    if (mode === 'reference' && config.videoReferenceTask === 'extend_source') {
        if (!info.parameters?.extend_video_supported) return '此模型不支持视频续写，请重新选择参考视频用法或模型。';
        if (!inputs.videoCount) return '续写需要原片，请添加视频，第一段视频将作为续写原片。';
    }
    const task = info.parameters?.reference_task_types?.find(value => value === config.videoReferenceTask);
    if (mode === 'reference' && (task === 'edit' || task === 'extend')) {
        if (!inputs.videoCount) return '此模式需要参考视频，请先添加源片。';
        if (task === 'extend' && info.id === 'happywan' && (inputs.imageCount || inputs.audioCount)) return '延长视频时只使用参考视频，请调整素材。';
        if (info.parameters?.duration_automatic && info.parameters.aspect_ratios.includes('adaptive') && (ratio !== 'auto' || task === 'edit' && !automatic)) {
            return task === 'edit' ? '视频编辑使用自动比例与智能时长，请在参数中调整。' : '视频延长使用自动比例，请在参数中调整。';
        }
    }
    if (info.id.startsWith('grok-imagine-video') && (inputs.videoCount || inputs.audioCount)) return '该模型仅支持文字和参考图片生成，不支持参考视频、视频编辑或上传参考音频；请移除不支持的素材。';
    if (info.id === 'grok-imagine-video-1.5' && !inputs.imageCount) return 'Grok 1.5 需要至少一张参考图片，请先添加图片。';
    if (mode === "frames" && !info.modes.includes("reference") && (inputs.imageCount > 2 || inputs.videoCount || inputs.audioCount))
        return "此模型仅支持文字或首尾帧，最多两张图片。请移除多余素材或选择支持多素材参考的模型。";
    if (mode === "frames" && inputs.imageCount > 2) return "首尾帧最多两张图片；请主动选择参考素材模式，不会自动丢弃图片。";
    if (mode === "frames" && inputs.imageCount > 1 && info.parameters?.last_frame_supported === false) return '该模型只支持一张首帧，请移除尾帧或主动切换参考模式。';
    if (mode === "frames" && (inputs.videoCount || inputs.audioCount)) return "首尾帧不能混用参考视频或音频，请主动切换参考素材模式。";
    const limits = videoInputLimits(info, config);
    for (const [kind, count, label] of [["image", inputs.imageCount, "图片"], ["video", inputs.videoCount, "视频"], ["audio", inputs.audioCount, "音频"]] as const) {
        const limit = info.parameters?.reference_file_max_bytes?.[kind] === 0 ? 0 : limits[`${kind}s`];
        if (limit !== undefined && count > limit) return `该模型最多支持 ${limit} 个参考${label}，请调整参考素材。`;
    }
    if (limits.total !== undefined && inputs.imageCount + inputs.videoCount + inputs.audioCount > limits.total) return `该模型参考素材合计最多 ${limits.total} 个。`;
    if (info.parameters?.audio_requires_image && inputs.audioCount && !inputs.imageCount) return '该模型使用参考音频时需要同时添加一张参考图片。';
    if (info.parameters?.audio_requires_visual && inputs.audioCount && !inputs.imageCount && !inputs.videoCount) return '该模型使用参考音频时，还需添加参考图片或视频。';
    if (info.parameters?.adaptive_requires_image && ratio === 'auto' && !inputs.imageCount) return '该模型只有在带图片时才支持自动比例，请添加图片或选择明确比例。';
    if (info.parameters?.aspect_ratios.includes('adaptive') && info.parameters.duration_automatic && mode === 'frames' &&
        inputs.imageCount && info.id === 'doubao-seedance-2.5-flash' && ratio !== 'auto') return '首帧或首尾帧的比例跟随首帧，请在参数中选择自动比例。';
    if (info.id === "minimax-h3" && resolution !== "768") {
        if (inputs.imageCount > 6) return "MiniMax 1080p / 2K 最多支持 6 张参考图片，请调整素材。";
        if (!["16:9", "9:16"].includes(ratio)) return "MiniMax 1080p / 2K 仅支持 16:9 或 9:16，请调整比例。";
        if (mode === "frames" && inputs.imageCount > 0) return "MiniMax 首尾帧仅支持 768p，请主动选择分辨率或参考模式。";
    }
    if (info.id === "grok-imagine-video" && mode === "reference" && inputs.imageCount && seconds > 10) return "Grok 参考图片模式最多支持 10 秒，请调整时长。";
    if (info.id === "grok-imagine-video" && mode === "frames" && inputs.imageCount > 1) return "该 Grok 模型不支持尾帧，请选择参考模式或移除尾帧。";
    if (info.id === "grok-imagine-video-1.5" && mode === "frames" && inputs.imageCount > 1 && resolution === "1080") return "Grok 1.5 尾帧仅支持 480p / 720p，请主动调整。";
    if (info.id.startsWith('veo-3.1') && mode === "reference" && inputs.imageCount && seconds !== 8) return "Veo 参考图片模式固定 8 秒，请主动调整时长。";
    if (info.id === "kling-3.0-motion-control" && (inputs.imageCount !== 1 || inputs.videoCount !== 1)) return "动作控制需要一张人物图片与一段 3–30 秒动作视频；成片时长跟随动作视频。";
    if (info.id === "kling-3.0-omni" && inputs.videoCount && config.videoGenerateAudio !== "false") return "Kling 参考视频模式仅支持无声，请主动关闭生成音频。";
    if (info.id === "grok-imagine-video-1.5" && (mode === "reference" && inputs.imageCount || inputs.audioCount || inputs.imageCount > 2) && resolution === "1080") return "Grok 1.5 多参考素材仅支持 480p / 720p，请主动调整分辨率。";
    if (info.id === "doubao-seedance-2.5" && mode === "frames" && inputs.imageCount && ratio !== "auto") return "Seedance 2.5 首尾帧仅支持自动比例，请主动选择自动比例。";
    return undefined;
}

export function tierLabel(value: string) {
    return /k$/i.test(value) ? value.toUpperCase() : `${value}p`;
}

export function videoModelDuration(info: VideoModelInfo, resolution: string): VideoModelInfo['duration'] {
    const entry = info.parameters?.resolutions[/k$/i.test(resolution) ? resolution.toLowerCase() : `${parseVideoResolution(resolution)}p`];
    if (entry?.duration_min !== undefined && entry.duration_max !== undefined) return { min: entry.duration_min, max: entry.duration_max };
    const values = entry?.durations;
    return values?.length ? { min: Math.min(...values), max: Math.max(...values), values } : info.duration;
}
