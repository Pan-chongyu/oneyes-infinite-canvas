import { defaultConfig, modelCapabilityOf, modelOptionName, resolveModelChannel, resolveModelForCapability, resolveModelScript, selectableModelsByCapability, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import type { CanvasGenerationMode, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";
import { videoModelNodePatch } from "@/lib/video-model-defaults";
import { getGenerationCount } from "@/lib/generation-count";
import { audioLanguage, audioOperation, restrictedAudioModel, speechFormat, speechVoice, transcriptionFormat } from "@/lib/oneyes-audio";
import { normalizeAudioFormatValue, normalizeAudioVoiceValue } from "@/lib/audio-generation";
import type { AudioSettingKey } from "@/components/audio-settings-panel";
export { generationAudioSnapshot } from "./generation-audio";

export function isGenerationAudioAvailable(config: AiConfig, model = config.model) {
    if (!model || (restrictedAudioModel(modelOptionName(model)) && !audioOperation(model))) return false;
    return modelCapabilityOf(config, model) === "audio" && useConfigStore.getState().isAiConfigReady(config, model, "audio") &&
        (resolveModelChannel(config, model).apiFormat !== "gemini" || Boolean(resolveModelScript(config, model)));
}

/** Unlike an ordinary speech node, a generation node can also start with transcription. */
export function defaultGenerationAudioModel(config: AiConfig) {
    if (isGenerationAudioAvailable(config, config.audioModel)) return config.audioModel;
    const choices = selectableModelsByCapability(config, "audio").filter(model => isGenerationAudioAvailable(config, model));
    return choices.find(model => audioOperation(model) === "speech") || choices.find(model => !audioOperation(model)) || choices[0] || "";
}

export function buildGenerationConfig(config: AiConfig, node: CanvasNodeData | undefined, mode: CanvasGenerationMode): AiConfig {
    const metadata = node?.metadata;
    const activeMode = node?.type === "config" ? metadata?.generationMode || "image" : undefined;
    const models = activeMode ? metadata?.generationModels : undefined;
    const previousModel = metadata?.model;
    const legacyModel = previousModel && (!activeMode || activeMode === mode || !models && modelCapabilityOf(config, previousModel) === mode) ? previousModel : undefined;
    // Older nodes could carry the previous tab’s model into a different mode.
    const saved = (models && activeMode === mode ? previousModel : undefined) || models?.[mode];
    const model = mode === "audio" && activeMode
        ? saved || legacyModel || defaultGenerationAudioModel(config)
        : saved || resolveModelForCapability(config, legacyModel, mode);
    const operation = mode === "audio" ? audioOperation(model) : undefined;
    const language = metadata?.audioLanguage ?? (operation === "transcription" ? "" : config.audioLanguage);
    const voice = metadata?.audioVoice || config.audioVoice || defaultConfig.audioVoice;
    const format = metadata?.audioFormat || config.audioFormat || defaultConfig.audioFormat;
    const transcript = metadata?.audioTranscriptFormat ?? config.audioTranscriptFormat;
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
        // Choosing an extension source in Studio must not reinterpret an existing canvas reference.
        videoReferenceTask: node?.metadata?.videoReferenceTask ?? (node && config.videoReferenceTask === "extend_source" ? "" : config.videoReferenceTask),
        videoFrameRole: node?.metadata?.videoFrameRole ?? config.videoFrameRole,
        audioVoice: operation === "speech" ? speechVoice(voice) : voice,
        audioFormat: operation === "speech" ? speechFormat(format) : format,
        audioSpeed: node?.metadata?.audioSpeed || config.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: metadata?.audioInstructions ?? config.audioInstructions ?? defaultConfig.audioInstructions,
        audioLanguage: operation ? audioLanguage(language, operation) : language,
        audioTranscriptFormat: operation === "transcription" ? transcriptionFormat(transcript) : transcript,
        count: String(getGenerationCount(node?.metadata?.count ?? (mode === "image" ? config.canvasImageCount || config.count : config.count))),
    };
}

export function generationModelPatch(config: AiConfig, node: CanvasNodeData, mode: CanvasGenerationMode, model: string): Partial<CanvasNodeMetadata> {
    const settings = mode === "audio" ? switchAudioSettings(config, node, model) :
        mode === "video" && model !== buildGenerationConfig(config, node, mode).model ? initialVideoSettings(config, model) : {};
    return { ...settings, model, generationModels: { ...node.metadata?.generationModels, [mode]: model } };
}

function switchAudioSettings(config: AiConfig, node: CanvasNodeData, model: string): Partial<CanvasNodeMetadata> {
    const current = buildGenerationConfig(config, node, "audio");
    const from = audioOperation(current.model) || "custom";
    const to = audioOperation(model) || "custom";
    if (!current.model || from === to) return {};
    // Flat metadata stays authoritative for existing nodes, agents and older readers.
    const settings = { ...node.metadata?.generationAudioSettings };
    settings[from] = {
        language: current.audioLanguage,
        voice: from === "transcription" ? undefined : current.audioVoice,
        format: from === "transcription" ? current.audioTranscriptFormat : current.audioFormat,
    };
    const saved = settings[to];
    const language = saved?.language ?? (to === "speech" ? config.audioLanguage : "");
    if (to === "transcription") return {
        generationAudioSettings: settings, audioLanguage: audioLanguage(language, to),
        audioTranscriptFormat: transcriptionFormat(saved?.format || current.audioTranscriptFormat),
    };
    const legacy = from === "transcription" && !settings.speech && !settings.custom;
    const format = saved?.format || (legacy ? current.audioFormat : config.audioFormat);
    const voice = saved?.voice || (legacy ? current.audioVoice : config.audioVoice);
    return {
        generationAudioSettings: settings, audioLanguage: to === "speech" ? audioLanguage(language, to) : language,
        audioVoice: to === "speech" ? speechVoice(voice) : normalizeAudioVoiceValue(voice),
        audioFormat: to === "speech" ? speechFormat(format) : normalizeAudioFormatValue(format),
    };
}

export function generationAudioSettingPatch(config: AiConfig, node: CanvasNodeData, key: AudioSettingKey, value: string): Partial<CanvasNodeMetadata> {
    const { model } = buildGenerationConfig(config, node, "audio");
    if (!model) return {};
    return { model, generationModels: { ...node.metadata?.generationModels, audio: model }, [key]: value };
}

export function initialVideoSettings(config: AiConfig, model: string) {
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
    if (previous === "audio" && outgoing.model) generationModels.audio = outgoing.model;
    if (mode === "audio" && !generationModels.audio) generationModels.audio = defaultGenerationAudioModel(config);
    if (mode === "video" && !generationSizes.video) {
        const model = generationModels.video || resolveModelForCapability(config, undefined, "video");
        const video = initialVideoSettings(config, model);
        return { ...video, generationMode: mode, generationSizes, generationModels: { ...generationModels, video: model } };
    }
    const size = mode === "image" || mode === "video" ? generationSizes[mode] || (mode === "video" ? config.videoSize : config.size) : node.metadata?.size;
    return { generationMode: mode, model: generationModels[mode], generationSizes, generationModels, size };
}
