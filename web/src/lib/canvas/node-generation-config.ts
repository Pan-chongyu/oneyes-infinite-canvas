import { defaultConfig, modelCapabilityOf, resolveModelForCapability, type AiConfig } from "@/stores/use-config-store";
import type { CanvasGenerationMode, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";
import { videoModelNodePatch } from "@/lib/video-model-defaults";

export function buildGenerationConfig(config: AiConfig, node: CanvasNodeData | undefined, mode: CanvasGenerationMode): AiConfig {
    const metadata = node?.metadata;
    const activeMode = node?.type === "config" ? metadata?.generationMode || "image" : undefined;
    const models = activeMode ? metadata?.generationModels : undefined;
    const previousModel = metadata?.model;
    const legacyModel = previousModel && (!activeMode || activeMode === mode || !models && modelCapabilityOf(config, previousModel) === mode) ? previousModel : undefined;
    // Older nodes could carry the previous tab’s model into a different mode.
    const model = (models && activeMode === mode ? previousModel : undefined) || models?.[mode] || resolveModelForCapability(config, legacyModel, mode);
    return {
        ...config,
        model,
        reasoningEffort: node?.metadata?.reasoningEffort || config.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node?.metadata?.quality || config.quality || defaultConfig.quality,
        size: (activeMode && mode !== activeMode && (mode === "image" || mode === "video")
            ? metadata?.generationSizes?.[mode]
            : node?.metadata?.size) || (mode === "video" ? config.videoSize || defaultConfig.videoSize : config.size || defaultConfig.size),
        background: node?.metadata?.background ?? config.background ?? defaultConfig.background,
        videoSeconds: node?.metadata?.seconds || config.videoSeconds || defaultConfig.videoSeconds,
        vquality: node?.metadata?.vquality || config.vquality || defaultConfig.vquality,
        videoGenerateAudio: node?.metadata?.generateAudio || config.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node?.metadata?.watermark || config.videoWatermark || defaultConfig.videoWatermark,
        videoMode: node?.metadata?.videoMode || config.videoMode || defaultConfig.videoMode,
        videoOutputFormat: node?.metadata?.videoOutputFormat ?? config.videoOutputFormat,
        videoReferenceTask: node?.metadata?.videoReferenceTask ?? config.videoReferenceTask,
        videoFrameRole: node?.metadata?.videoFrameRole ?? config.videoFrameRole,
        audioVoice: node?.metadata?.audioVoice || config.audioVoice || defaultConfig.audioVoice,
        audioFormat: node?.metadata?.audioFormat || config.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node?.metadata?.audioSpeed || config.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node?.metadata?.audioInstructions || config.audioInstructions || defaultConfig.audioInstructions,
        audioLanguage: node?.metadata?.audioLanguage ?? config.audioLanguage,
        audioTranscriptFormat: node?.metadata?.audioTranscriptFormat ?? config.audioTranscriptFormat,
        count: String(node?.metadata?.count || (mode === "image" ? config.canvasImageCount || config.count : config.count) || defaultConfig.count),
    };
}

export function generationModelPatch(config: AiConfig, node: CanvasNodeData, mode: CanvasGenerationMode, model: string): Partial<CanvasNodeMetadata> {
    const video = mode === "video" && model !== buildGenerationConfig(config, node, mode).model ? initialVideoSettings(config, model) : {};
    return { ...video, model, generationModels: { ...node.metadata?.generationModels, [mode]: model } };
}

function initialVideoSettings(config: AiConfig, model: string) {
    return { videoOutputFormat: "", videoReferenceTask: "", videoFrameRole: "", ...videoModelNodePatch(config, model) };
}

/** Model and size on the node remain the active values for older readers and agents. */
export function generationModePatch(config: AiConfig, node: CanvasNodeData, mode: CanvasGenerationMode): Partial<CanvasNodeMetadata> {
    const previous = node.metadata?.generationMode || "image";
    if (previous === mode) return {};
    const generationSizes = { ...node.metadata?.generationSizes };
    const generationModels = { ...node.metadata?.generationModels };
    const outgoing = buildGenerationConfig(config, node, previous);
    if (previous === "image" || previous === "video") generationSizes[previous] = outgoing.size;
    const previousModel = node.metadata?.model;
    if (previousModel) {
        const owner = outgoing.model === previousModel ? previous : modelCapabilityOf(config, previousModel);
        if (owner && owner !== "decision") generationModels[owner] = previousModel;
    }
    if (mode === "video" && !generationSizes.video) {
        const model = generationModels.video || resolveModelForCapability(config, undefined, "video");
        const video = initialVideoSettings(config, model);
        return { ...video, generationMode: mode, generationSizes, generationModels: { ...generationModels, video: model } };
    }
    const size = mode === "image" || mode === "video" ? generationSizes[mode] || (mode === "video" ? config.videoSize : config.size) : node.metadata?.size;
    return { generationMode: mode, model: generationModels[mode], generationSizes, generationModels, size };
}
