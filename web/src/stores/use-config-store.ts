import { useMemo } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { parseImageSizeSelection } from "@/lib/media-size";
import { videoModelOptionName } from "@/lib/video-model-info";
import { videoDisplayText } from "@/lib/video-display-text";
import { videoModelDefaults, type VideoModelDefaults } from '@/lib/video-model-defaults';
import { referenceFileMaxBytes, type ReferenceFileMaxBytes } from '@/lib/video-material-policy';
import { modelInformationPriority, splitModelInformation } from '@/lib/model-information';
import { useVideoCatalogStore } from './use-video-catalog-store';
import { videoModelMetadata, videoModelState } from '@/lib/video-model-status';
import { AUDIO_CHANNEL_ID, AUDIO_GROUP_ID, catalogAudioModel, publishedAudioModel, restrictedAudioModel, STT_MODEL } from "@/lib/oneyes-audio";
import { currentAuthorizedModelIds } from "@/services/api/model-catalog";

export type ApiCallFormat = "openai" | "gemini";
export type ModelCapability = "image" | "video" | "text" | "audio" | "decision";
export type ReasoningEffort = "auto" | "low" | "medium" | "high" | "xhigh";

export type ChannelModel = {
    name: string;
    capability: ModelCapability;
    script?: string;
    manual?: boolean;
    unavailable?: boolean;
    referenceFileMaxBytes?: ReferenceFileMaxBytes;
};

export type ModelChannel = {
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiCallFormat;
    models: ChannelModel[];
    excludedModels?: string[];
    oneYes?: { platform: "openai" | "deepseek" | "grok" | "minimax" | "typesafe" | "gemini" | "composite"; groupId: number; groupName: string; keyId: number; accountId: number };
};

export type AiConfig = {
    channelMode: "remote" | "local";
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiCallFormat;
    channels: ModelChannel[];
    model: string;
    imageModel: string;
    videoModel: string;
    textModel: string;
    audioModel: string;
    audioVoice: string;
    audioFormat: string;
    audioSpeed: string;
    audioInstructions: string;
    audioLanguage: string;
    audioTranscriptFormat: string;
    videoSize: string;
    videoSeconds: string;
    vquality: string;
    videoGenerateAudio: string;
    videoWatermark: string;
    videoMode: string;
    videoOutputFormat?: string;
    videoReferenceTask?: string;
    videoFrameRole?: string;
    videoModelDefaults: Record<string, VideoModelDefaults>;
    systemPrompt: string;
    reasoningEffort: ReasoningEffort;
    models: string[];
    quality: string;
    size: string;
    background: string;
    count: string;
    canvasImageCount: string;
    proxyEnabled: boolean;
    proxyUrl: string;
    proxyMode: "upstream" | "forwarder";
    upstreamProxyUrl: string;
    upstreamProxyUsername: string;
    upstreamProxyPassword: string;
    nodeRegenerateBehavior: "new-node" | "overwrite";
    autoFocusOnSelect: boolean;
    autoRefreshMentionImages: boolean;
    asyncImageGeneration: boolean;
};

export type WebdavSyncConfig = {
    url: string;
    username: string;
    password: string;
    directory: string;
    lastSyncedAt: string;
};
export type ConfigTabKey = "channels" | "local-proxy" | "preferences" | "prompt-sources" | "webdav" | "local-storage";

export type ChannelCredentialsImportResult = {
    status: "created" | "updated" | "missing-base-url" | "invalid-base-url";
    channelName?: string;
};

export const CONFIG_STORE_KEY = "infinite-canvas:ai_config_store";
const CHANNEL_MODEL_SEPARATOR = "::";
/** Canonical OneYes route. The API hostname remains accepted for old configs. */
export const OPENAI_BASE_URL = "https://oneyes.ai";
const ONEYES_BASE_URLS = ["https://oneyes.ai", "https://api.oneyes.ai"] as const;
// Keep the saved channel ID so existing video model selections remain valid.
export const GROK_VIDEO_CHANNEL_ID = "oneyes-minimax";
export const COMPOSITE_CHANNEL_ID = "oneyes-composite";
export const GEMINI_CHANNEL_ID = "oneyes-gemini";
const fixedChannels = [
    { id: "oneyes-deepseek", name: "OneYes DeepSeek", apiFormat: "openai" },
    { id: GROK_VIDEO_CHANNEL_ID, name: "OneYes Grok", apiFormat: "openai" },
    { id: COMPOSITE_CHANNEL_ID, name: "OneYes 复合模型", apiFormat: "openai" },
    { id: "oneyes-typesafe", name: "OneYes JEV", apiFormat: "openai" },
    { id: GEMINI_CHANNEL_ID, name: "OneYes Gemini", apiFormat: "gemini" },
    { id: AUDIO_CHANNEL_ID, name: "OneYes 音频", apiFormat: "openai" },
] as const;
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
export const LOCAL_PROXY_PACKAGE = "@basketikun/canvas-proxy";
export const DEFAULT_LOCAL_PROXY_URL = "http://127.0.0.1:23210";

export const defaultConfig: AiConfig = {
    channelMode: "local",
    baseUrl: OPENAI_BASE_URL,
    apiKey: "",
    apiFormat: "openai",
    channels: [
        {
            id: "default",
            name: "OneYes",
            baseUrl: OPENAI_BASE_URL,
            apiKey: "",
            apiFormat: "openai",
            models: [
                { name: "gpt-image-2", capability: "image" },
                { name: "grok-imagine-video", capability: "video" },
                { name: "gpt-5.5", capability: "text" },
                { name: "gpt-4o-mini-tts", capability: "audio" },
            ],
        },
    ],
    model: "default::gpt-image-2",
    imageModel: "default::gpt-image-2",
    videoModel: "",
    textModel: "default::gpt-5.5",
    audioModel: "default::gpt-4o-mini-tts",
    audioVoice: "alloy",
    audioFormat: "mp3",
    audioSpeed: "1",
    audioInstructions: "",
    audioLanguage: "",
    audioTranscriptFormat: "json",
    videoSize: "auto",
    videoSeconds: "6",
    vquality: "720",
    videoGenerateAudio: "true",
    videoWatermark: "false",
    videoMode: "frames",
    videoModelDefaults: {},
    systemPrompt: "",
    reasoningEffort: "auto",
    models: ["default::gpt-image-2", "default::grok-imagine-video", "default::gpt-5.5", "default::gpt-4o-mini-tts"],
    quality: "auto",
    size: "1:1",
    background: "",
    count: "1",
    canvasImageCount: "3",
    proxyEnabled: false,
    proxyUrl: DEFAULT_LOCAL_PROXY_URL,
    proxyMode: "upstream",
    upstreamProxyUrl: "",
    upstreamProxyUsername: "",
    upstreamProxyPassword: "",
    nodeRegenerateBehavior: "new-node",
    autoFocusOnSelect: false,
    autoRefreshMentionImages: false,
    asyncImageGeneration: true,
};

export const defaultWebdavSyncConfig: WebdavSyncConfig = {
    url: "",
    username: "",
    password: "",
    directory: "infinite-canvas",
    lastSyncedAt: "",
};

type ConfigStore = {
    config: AiConfig;
    setupStatus: "pending" | "skipped" | "completed";
    setupMode: "beginner" | "expert" | null;
    setSetupMode: (mode: "beginner" | "expert") => void;
    isSetupOpen: boolean;
    openSetup: () => void;
    closeSetup: (status?: "skipped" | "completed") => void;
    webdav: WebdavSyncConfig;
    isConfigOpen: boolean;
    configTab: ConfigTabKey;
    shouldPromptContinue: boolean;
    updateConfig: <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;
    replaceConfig: (config: AiConfig) => void;
    importChannelCredentials: (input: { baseUrl?: string | null; apiKey?: string | null }) => ChannelCredentialsImportResult;
    updateWebdavConfig: <K extends keyof WebdavSyncConfig>(key: K, value: WebdavSyncConfig[K]) => void;
    isAiConfigReady: (config: AiConfig, model: string, capability?: ModelCapability) => boolean;
    openConfigDialog: (shouldPromptContinue?: boolean, tab?: ConfigTabKey) => void;
    setConfigDialogOpen: (isOpen: boolean) => void;
    clearPromptContinue: () => void;
};

const VIDEO_KEYWORDS = ["video", "sora", "veo", "kling", "wan", "hailuo", "seedance", "gemini-omni", "minimax-h"];

export function boolConfig(value: string, fallback: boolean) {
    return value ? value === "true" : fallback;
}
const AUDIO_KEYWORDS = ["audio", "tts", "speech", "voice", "music", "sound"];
const IMAGE_KEYWORDS = ["seedream", "gpt-image", "image", "dall-e", "dalle", "imagen", "flux", "sdxl", "stable-diffusion", "midjourney"];

/** Best-effort default capability for a freshly fetched model name; user can override in the channel editor. */
export function guessCapability(name: string): ModelCapability {
    const value = name.toLowerCase();
    if (catalogAudioModel(modelOptionName(value))) return "audio";
    if (/^jev(?:-|$)/.test(value)) return "decision";
    if (VIDEO_KEYWORDS.some((keyword) => value.includes(keyword)) || /^sd-特价(?:\s*[\[【]|$)/.test(value) || /^sd[\s_-]*\d+(?:\.\d+)?$/.test(value) || /^sd[\s_-]*2(?:\.\d+)?[-_\s[(（]/.test(value)) return "video";
    if (AUDIO_KEYWORDS.some((keyword) => value.includes(keyword))) return "audio";
    if (IMAGE_KEYWORDS.some((keyword) => value.includes(keyword)) || /^(?:gemini-)?nano[-_ ]banana(?:[-_.\s]|$)/.test(value)) return "image";
    return "text";
}

function findChannelModel(config: AiConfig, value: string): { channel: ModelChannel; model: ChannelModel } | null {
    const decoded = decodeChannelModel(value);
    const name = decoded?.model || value;
    const channel = decoded ? config.channels.find((item) => item.id === decoded.channelId) : config.channels.find((item) => item.models.some((model) => model.name === name));
    const model = channel?.models.find((item) => item.name === name);
    return channel && model ? { channel, model } : null;
}

export function modelCapabilityOf(config: AiConfig, value: string): ModelCapability | undefined {
    if (catalogAudioModel(modelOptionName(value))) return "audio";
    const entry = findChannelModel(config, value)?.model;
    return entry && !entry.manual && !entry.script && videoModelMetadata(config, value, useVideoCatalogStore.getState().catalog) ? 'video' : entry?.capability;
}

export function isModelUnavailable(config: AiConfig, value: string, capability?: ModelCapability) {
    const match = findChannelModel(config, value);
    if (restrictedAudioModel(modelOptionName(value))) {
        return !match || !isAuthorizedAudioModel(match.channel, match.model.name);
    }
    const model = match?.model;
    return model?.unavailable === true || Boolean(value) &&
        (capability || modelCapabilityOf(config, value) || guessCapability(modelOptionName(value))) === 'video' &&
        videoModelState(config, value, useVideoCatalogStore.getState().catalog).disabled;
}

export function modelMatchesCapability(config: AiConfig, value: string, capability?: ModelCapability) {
    if (!capability) return true;
    return modelCapabilityOf(config, value) === capability;
}

export function resolveModelForCapability(config: AiConfig, currentModel: string | undefined, capability: ModelCapability) {
    if (capability === "decision") return currentModel || selectableModelsByCapability(config, "decision")[0] || "";
    const defaultModel = capability === "image" ? config.imageModel : capability === "video" ? config.videoModel : capability === "audio" ? config.audioModel : config.textModel;
    const fallbackModel = capability === "image" ? defaultConfig.imageModel : capability === "video" ? defaultConfig.videoModel : capability === "audio" ? defaultConfig.audioModel : defaultConfig.textModel;
    for (const model of [currentModel, defaultModel]) {
        if (!model) continue;
        const configuredCapability = modelCapabilityOf(config, model);
        // Keep saved IDs when discovery does not recognize them.
        if (!configuredCapability || configuredCapability === capability) return model;
    }
    return fallbackModel;
}

export function selectableModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    if (!capability) return config.models.filter(model => !restrictedAudioModel(modelOptionName(model)) ||
        publishedAudioModel(modelOptionName(model)) && !isModelUnavailable(config, model));
    return config.channels.flatMap(channel => channel.models.map(model => encodeChannelModel(channel.id, model.name))
        .filter(value => modelCapabilityOf(config, value) === capability && !isModelUnavailable(config, value, capability) &&
            (!restrictedAudioModel(modelOptionName(value)) || publishedAudioModel(modelOptionName(value)))));
}

/** The user script (if any) attached to a model; empty string means use the system default call. */
export function resolveModelScript(config: AiConfig, value: string) {
    return findChannelModel(config, value)?.model.script?.trim() || "";
}

/** Custom scripts still receive the full image and text options. */
export function usesNativeGemini(config: AiConfig, model: string) {
    return resolveModelChannel(config, model).apiFormat === "gemini" && !resolveModelScript(config, model);
}

function isAiConfigReady(config: AiConfig, model: string, capability?: ModelCapability) {
    if (capability === "image") {
        const decoded = decodeChannelModel(model);
        const channel = decoded ? config.channels.find(item => item.id === decoded.channelId) : resolveModelChannel(config, model);
        return Boolean((decoded ? decoded.model : model).trim() && channel?.baseUrl.trim() && channel.apiKey.trim());
    }
    const match = findChannelModel(config, model);
    return Boolean(match && !isModelUnavailable(config, model) && match.channel.baseUrl.trim() && match.channel.apiKey.trim());
}

export function hasConfiguredModels(config: AiConfig) {
    return config.channels.some(channel => channel.baseUrl.trim() && channel.apiKey.trim() && channel.models.some(model => !model.unavailable));
}

export const useConfigStore = create<ConfigStore>()(
    persist(
        (set, get) => ({
            config: defaultConfig,
            setupStatus: "pending",
            setupMode: null,
            setSetupMode: (setupMode) => set({ setupMode }),
            isSetupOpen: false,
            openSetup: () => set({ isSetupOpen: true }),
            closeSetup: (setupStatus = "skipped") => {
                if (setupStatus === "completed" && !hasConfiguredModels(get().config)) return;
                set({ isSetupOpen: false, setupStatus });
            },
            webdav: defaultWebdavSyncConfig,
            isConfigOpen: false,
            configTab: "channels",
            shouldPromptContinue: false,
            updateConfig: (key, value) =>
                set((state) => ({
                    config: normalizeOneYesConfig({ ...state.config, ...(key === 'videoModel' && value !== state.config.videoModel ? videoPreferences(state.config, String(value)) : {}), [key]: value }, state.config),
                })),
            importChannelCredentials: (input) => {
                // Credentials imported manually do not claim account ownership.
                const currentConfig = get().config;
                const result = upsertChannelCredentials(currentConfig, input);
                if (result.config !== currentConfig) set({ config: result.config });
                return { status: result.status, channelName: result.channelName };
            },
            updateWebdavConfig: (key, value) =>
                set((state) => ({
                    webdav: {
                        ...state.webdav,
                        [key]: value,
                        ...(key !== "lastSyncedAt" ? { lastSyncedAt: "" } : {}),
                    },
                })),
            replaceConfig: (config) => set((state) => ({ config: normalizeOneYesConfig(config, state.config) })),
            isAiConfigReady,
            openConfigDialog: (shouldPromptContinue = false, configTab = "channels") => set({ isConfigOpen: true, shouldPromptContinue, configTab }),
            setConfigDialogOpen: (isConfigOpen) => set({ isConfigOpen }),
            clearPromptContinue: () => set({ shouldPromptContinue: false }),
        }),
        {
            name: CONFIG_STORE_KEY,
            skipHydration: true,
            storage: createJSONStorage(() => window.oneYesDesktop?.storage || localStorage),
            partialize: (state) => ({ config: state.config, webdav: state.webdav, setupStatus: state.setupStatus, setupMode: state.setupMode }),
            merge: (persisted, current) => {
                const persistedState = (persisted || {}) as Partial<ConfigStore>;
                const persistedConfig = (persistedState.config || {}) as Partial<AiConfig>;
                const persistedWebdav = (persistedState.webdav || {}) as Partial<WebdavSyncConfig>;
                const config = normalizeOneYesConfig(persistedConfig);
                return {
                    ...current,
                    setupStatus: persistedState.setupStatus === "completed" || persistedState.setupStatus === "skipped" ? persistedState.setupStatus : "pending",
                    setupMode: persistedState.setupMode === "beginner" || persistedState.setupMode === "expert" ? persistedState.setupMode : null,
                    webdav: { ...defaultWebdavSyncConfig, ...persistedWebdav },
                    config: {
                        ...config,
                        audioVoice: config.audioVoice || defaultConfig.audioVoice,
                        audioFormat: config.audioFormat || defaultConfig.audioFormat,
                        audioSpeed: config.audioSpeed || defaultConfig.audioSpeed,
                        audioInstructions: config.audioInstructions || "",
                        audioLanguage: config.audioLanguage || "",
                        audioTranscriptFormat: config.audioTranscriptFormat || "json",
                        reasoningEffort: config.reasoningEffort || "auto",
                        videoSeconds: config.videoSeconds || "6",
                        vquality: config.vquality || "720",
                        videoGenerateAudio: config.videoGenerateAudio || "true",
                        videoWatermark: config.videoWatermark || "false",
                        videoMode: config.videoMode === "reference" ? "reference" : "frames",
                        canvasImageCount: config.canvasImageCount || "3",
                        proxyEnabled: Boolean(config.proxyEnabled),
                        proxyUrl: config.proxyUrl || DEFAULT_LOCAL_PROXY_URL,
                        proxyMode: persistedConfig.proxyMode || (persistedConfig.proxyEnabled ? "forwarder" : "upstream"),
                        nodeRegenerateBehavior: config.nodeRegenerateBehavior === "overwrite" ? "overwrite" : "new-node",
                        autoFocusOnSelect: Boolean(config.autoFocusOnSelect),
                        autoRefreshMentionImages: config.autoRefreshMentionImages === true,
                        asyncImageGeneration: config.asyncImageGeneration !== false,
                    },
                };
            },
        },
    ),
);

function videoPreferences(config: AiConfig, model: string) {
    const { size, ...settings } = videoModelDefaults(config, model);
    return { ...settings, videoSize: size };
}

export function workbenchConfig(config: AiConfig, mode?: "image" | "video"): AiConfig {
    if (mode === "video") return { ...config, model: config.videoModel, size: config.videoSize || "auto" };
    if (mode === "image") return { ...config, model: config.imageModel || config.model };
    return config;
}

export function useEffectiveConfig(mode?: "image" | "video") {
    const config = useConfigStore((state) => state.config);
    return useMemo(() => ({ ...workbenchConfig(config, mode), channelMode: "local" as const }), [config, mode]);
}

/** Normalize a mixed list of raw model names or model objects into deduped ChannelModel entries. */
export function normalizeChannelModels(models: Array<string | ChannelModel> | undefined): ChannelModel[] {
    const seen = new Set<string>();
    const result: ChannelModel[] = [];
    for (const item of models || []) {
        const name = (typeof item === "string" ? item : item?.name || "").trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const capability = guessCapability(name) === "decision" ? "decision" : typeof item === "string" ? guessCapability(name) : item.capability || guessCapability(name);
        const script = typeof item === "string" ? undefined : item.script?.trim() || undefined;
        const limits = typeof item === 'string' ? undefined : referenceFileMaxBytes(item.referenceFileMaxBytes);
        result.push({ name, capability, script, ...(limits !== undefined ? { referenceFileMaxBytes: limits } : {}), ...(typeof item !== "string" && item.manual ? { manual: true } : {}), ...(typeof item !== "string" && item.unavailable ? { unavailable: true } : {}) });
    }
    return result;
}

export function createModelChannel(channel?: Partial<ModelChannel>): ModelChannel {
    const apiFormat = normalizeApiFormat(channel?.apiFormat);
    return {
        id: channel?.id?.trim() || nanoid(),
        name: channel?.name?.trim() || i18n.t("config.channels.newName"),
        baseUrl: channel?.baseUrl?.trim() || defaultBaseUrlForApiFormat(apiFormat),
        apiKey: channel?.apiKey || "",
        apiFormat,
        models: normalizeChannelModels(channel?.models),
        ...(channel?.excludedModels ? { excludedModels: [...new Set(channel.excludedModels.filter(name => typeof name === "string").map(name => name.trim()).filter(Boolean))] } : {}),
        ...(channel?.oneYes ? { oneYes: channel.oneYes } : {}),
    };
}

export function upsertChannelCredentials(config: AiConfig, input: { baseUrl?: string | null; apiKey?: string | null }): ChannelCredentialsImportResult & { config: AiConfig } {
    const rawBaseUrl = input.baseUrl?.trim() || "";
    if (!rawBaseUrl) return { status: "missing-base-url", config };
    if (normalizedBaseUrlKey(rawBaseUrl) !== OPENAI_BASE_URL) return { status: "invalid-base-url", config };

    const apiKey = input.apiKey?.trim() || "";
    const next = normalizeOneYesConfig(config);
    const channel = next.channels[0];
    return { status: "updated", channelName: "OneYes", config: normalizeOneYesConfig({ ...next, channels: next.channels.map(item => item.id === channel.id ? { ...item, ...(apiKey ? { apiKey, oneYes: undefined } : {}) } : item) }) };
}

function normalizedBaseUrlKey(baseUrl: string) {
    try {
        const normalized = stripTrailingApiVersion(normalizeImportedBaseUrl(baseUrl));
        return ONEYES_BASE_URLS.includes(normalized as typeof ONEYES_BASE_URLS[number]) ? OPENAI_BASE_URL : normalized;
    } catch {
        const normalized = stripTrailingApiVersion(baseUrl.trim().replace(/\/+$/, ""));
        return ONEYES_BASE_URLS.includes(normalized as typeof ONEYES_BASE_URLS[number]) ? OPENAI_BASE_URL : normalized;
    }
}

function normalizeImportedBaseUrl(baseUrl: string) {
    const url = new URL(baseUrl.trim());
    if (url.username || url.password || url.search || url.hash) return "";
    return url.toString().replace(/\/+$/, "");
}

function stripTrailingApiVersion(baseUrl: string) {
    return baseUrl.replace(/\/v1$/i, "");
}

export function encodeChannelModel(channelId: string, model: string) {
    return `${channelId}${CHANNEL_MODEL_SEPARATOR}${model.trim()}`;
}

export function isChannelModelValue(value: string) {
    return value.includes(CHANNEL_MODEL_SEPARATOR);
}

export function decodeChannelModel(value: string) {
    const index = value.indexOf(CHANNEL_MODEL_SEPARATOR);
    if (index < 0) return null;
    return { channelId: value.slice(0, index), model: value.slice(index + CHANNEL_MODEL_SEPARATOR.length) };
}

export function modelOptionName(value: string) {
    return decodeChannelModel(value)?.model || value;
}

export function modelOptionLabel(config: AiConfig, value: string) {
    const raw = modelOptionName(value);
    return (modelCapabilityOf(config, value) || guessCapability(raw)) === 'video' ? videoDisplayText(videoModelOptionName(config, value)) : raw;
}

export function modelOptionsFromChannels(channels: ModelChannel[]) {
    return uniqueModelOptions(channels.flatMap(channel => channel.models
        .filter(model => !model.unavailable && (!restrictedAudioModel(model.name) || channel.id === AUDIO_CHANNEL_ID && publishedAudioModel(model.name)))
        .map(model => encodeChannelModel(channel.id, model.name))));
}

export function isAuthorizedAudioModel(channel: ModelChannel, name: string) {
    return channel.id === AUDIO_CHANNEL_ID && channel.apiFormat === "openai" && catalogAudioModel(name)
        && (!channel.oneYes || channel.oneYes.platform === "grok" && channel.oneYes.groupId === AUDIO_GROUP_ID)
        && channel.models.some(model => model.name === name && !model.unavailable)
        && currentAuthorizedModelIds(channel)?.has(name) === true;
}

/** Update discovery without replacing user classifications, scripts or explicit exclusions. */
export function syncChannelModels(channel: ModelChannel, names: string[], metadata?: Record<string, ReferenceFileMaxBytes | undefined>, videoIds?: ReadonlySet<string>): ModelChannel {
    const audio = channel.id === AUDIO_CHANNEL_ID;
    if (!Array.isArray(names) || (!audio && !names.length) || names.some(name => typeof name !== "string" || !name.trim())) throw new Error("上游未返回有效模型，已保留本地配置");
    if (audio) names = names.filter(catalogAudioModel);
    else names = names.filter(name => !restrictedAudioModel(name));
    const platform = channel.id === GROK_VIDEO_CHANNEL_ID ? "grok" : channel.id === GEMINI_CHANNEL_ID ? "gemini" : channel.oneYes?.platform || (channel.id === "oneyes-deepseek" ? "deepseek" : channel.id === "oneyes-typesafe" ? "typesafe" : "openai");
    const allowed = audio ? ["audio"] : platform === "gemini" ? ["image", "text"] : platform === "openai" || channel.id === COMPOSITE_CHANNEL_ID ? ["image", "text", "video", "audio"] : [platform === "deepseek" ? "text" : platform === "typesafe" ? "decision" : "video"];
    const pricedVideoNames = new Set(platform === 'grok' ? names.filter(name => modelInformationPriority(name) === 2).map(name => splitModelInformation(name).name) : []);
    const remote = normalizeChannelModels(names).map(model => (videoIds?.has(model.name) && ['grok', 'openai', 'composite'].includes(platform)) ||
        platform === 'grok' && pricedVideoNames.has(splitModelInformation(model.name).name) ? { ...model, capability: 'video' as const } : model).filter(model => allowed.includes(model.capability));
    const returned = new Set(names.map(name => name.trim()));
    const excluded = new Set(channel.excludedModels || []);
    const models: ChannelModel[] = channel.models.filter(model => audio ? catalogAudioModel(model.name) : !restrictedAudioModel(model.name)).map(model => {
        if (audio) return { name: model.name, capability: "audio", unavailable: !returned.has(model.name) || undefined };
        const { unavailable: _unavailable, ...saved } = model;
        const current = metadata && returned.has(model.name) ? { ...saved, referenceFileMaxBytes: metadata[model.name] } : saved;
        return !returned.has(model.name) && !model.manual && !model.script ? { ...current, unavailable: true } : current;
    });
    for (const model of remote) if (!excluded.has(model.name) && !models.some(saved => saved.name === model.name)) models.push({ ...model, ...(metadata?.[model.name] !== undefined ? { referenceFileMaxBytes: metadata[model.name] } : {}) });
    return { ...channel, models: normalizeChannelModels(models) };
}

/** Defaults are for new work only. Saved nodes keep their explicit model IDs. */
export function configureModelDefaults(config: AiConfig, previous = config): AiConfig {
    const configured = { ...config, channels: config.channels.filter(channel => channel.apiKey.trim()) };
    const next = { ...config, models: modelOptionsFromChannels(config.channels) };
    for (const [capability, key] of [["image", "imageModel"], ["video", "videoModel"], ["text", "textModel"], ["audio", "audioModel"]] as const) {
        const options = selectableModelsByCapability(configured, capability);
        const current = normalizeModelOptionValue(config[key], config.channels);
        // Preserve video choices across discovery and let the service decide whether a saved image ID is usable.
        const savedVideo = key === 'videoModel' && config.videoModel;
        const savedImage = key === "imageModel" && (current || (!findChannelModel(previous, config.imageModel) ? config.imageModel : ""));
        const keepImage = savedImage && isAiConfigReady(previous, previous.imageModel, "image") && isAiConfigReady(config, savedImage, "image");
        const fallback = key === "audioModel" ? options.find(value => modelOptionName(value) !== STT_MODEL) : options[0];
        next[key] = savedVideo ? current || config.videoModel : keepImage ? savedImage :
            options.includes(current) ? current : options.includes(defaultConfig[key]) ? defaultConfig[key] : fallback || "";
    }
    if (!config.videoModel && next.videoModel) Object.assign(next, videoPreferences(next, next.videoModel));
    return { ...next, model: next.imageModel };
}

export function normalizeModelOptionValue(value: string | undefined, channels: ModelChannel[]) {
    const model = (value || "").trim();
    if (!model) return "";
    const decoded = decodeChannelModel(model);
    if (decoded) {
        const channel = channels.find((item) => item.id === decoded.channelId);
        return channel && channel.models.some((item) => item.name === decoded.model) ? model : "";
    }
    const channel = channels.find((item) => item.models.some((entry) => entry.name === model)) || channels[0];
    return channel && channel.models.some((item) => item.name === model) ? encodeChannelModel(channel.id, model) : model;
}

export function resolveModelChannel(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    const model = decoded?.model || value;
    const matched = decoded ? config.channels.find((channel) => channel.id === decoded.channelId) : config.channels.find((channel) => channel.models.some((item) => item.name === model));
    return (
        matched ||
        config.channels[0] ||
        createModelChannel({
            id: "default",
            name: i18n.t("config.channels.defaultName"),
            baseUrl: config.baseUrl,
            apiKey: config.apiKey,
            apiFormat: config.apiFormat,
            models: config.models.map(modelOptionName).map((name) => ({ name, capability: guessCapability(name) })),
        })
    );
}

export function resolveModelRequestConfig(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    if (decoded && !config.channels.some(channel => channel.id === decoded.channelId)) throw new Error("所选模型的 OneYes 分组配置不存在，请重新配置后选择模型");
    const channel = resolveModelChannel(config, value);
    return {
        ...config,
        model: modelOptionName(value || config.model),
        baseUrl: channel.baseUrl,
        apiKey: channel.apiKey,
        apiFormat: channel.apiFormat,
    };
}

/** Keep the built-in provider fixed across edits, imports, and stored settings. */
export function normalizeOneYesConfig(input: Partial<AiConfig>, fallback: AiConfig = defaultConfig): AiConfig {
    const config = { ...defaultConfig, ...input };
    const legacySize = input.videoModel && typeof input.size === "string" ? input.size : "";
    const incoming = Array.isArray(input.channels) ? input.channels : [];
    const source = incoming.find((channel) => channel && !fixedChannels.some(slot => slot.id === channel.id) && normalizedBaseUrlKey(channel.baseUrl || "") === OPENAI_BASE_URL);
    const channel = createModelChannel({
        ...(source || fallback.channels[0]),
        name: "OneYes",
        baseUrl: OPENAI_BASE_URL,
        apiFormat: "openai",
        models: normalizeChannelModels((source || fallback.channels[0]).models).filter(model => !restrictedAudioModel(model.name)),
        ...(!Array.isArray(input.channels) && normalizedBaseUrlKey(config.baseUrl) === OPENAI_BASE_URL ? { apiKey: config.apiKey } : {}),
    });
    const channels = [channel];
    // Fixed OneYes routing slots, never additional provider endpoints.
    for (const fixed of fixedChannels) {
        const slot = incoming.find(item => item?.id === fixed.id && normalizedBaseUrlKey(item.baseUrl || "") === OPENAI_BASE_URL);
        if (slot) channels.push(createModelChannel({ ...slot, ...fixed, baseUrl: OPENAI_BASE_URL,
            models: normalizeChannelModels(slot.models).filter(model => fixed.id === AUDIO_CHANNEL_ID ? catalogAudioModel(model.name) : !restrictedAudioModel(model.name))
                .map(model => fixed.id === AUDIO_CHANNEL_ID ? { name: model.name, unavailable: model.unavailable, capability: "audio" } : model) }));
    }
    if (channel.oneYes?.platform === "openai") channel.name = "OneYes OpenAI";
    return {
        ...config,
        // Older profiles shared size. Keep their legacy video aspect without replacing the image setting.
        videoSize: input.videoSize || parseImageSizeSelection(legacySize)?.ratio || legacySize || defaultConfig.videoSize,
        asyncImageGeneration: config.asyncImageGeneration !== false,
        channelMode: "local",
        baseUrl: OPENAI_BASE_URL,
        apiKey: channel.apiKey,
        apiFormat: "openai",
        channels,
        models: modelOptionsFromChannels(channels),
        model: normalizeModelOptionValue(config.model, channels) || config.model,
        imageModel: normalizeModelOptionValue(config.imageModel, channels) || config.imageModel,
        videoModel: normalizeModelOptionValue(config.videoModel, channels) || config.videoModel,
        textModel: normalizeModelOptionValue(config.textModel, channels) || config.textModel,
        audioModel: normalizeModelOptionValue(config.audioModel, channels) || config.audioModel,
    };
}

export function defaultBaseUrlForApiFormat(apiFormat: ApiCallFormat) {
    if (apiFormat === "gemini") return GEMINI_BASE_URL;
    return OPENAI_BASE_URL;
}

function normalizeApiFormat(apiFormat: unknown): ApiCallFormat {
    return apiFormat === "gemini" ? apiFormat : "openai";
}

function uniqueModelOptions(models: string[]) {
    return Array.from(new Set((models || []).map((model) => model.trim()).filter(Boolean)));
}

export function buildApiUrl(baseUrl: string, path: string) {
    const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    const apiBaseUrl = lowerBaseUrl.endsWith("/v1") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1`;
    return withLocalProxy(`${apiBaseUrl}${path}`);
}

export function normalizeLocalProxyUrl(value: string) {
    const trimmed = value.trim().replace(/\/+$/, "");
    if (!trimmed) return "";
    return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/** Prefix an outgoing request with the local forwarding proxy so the browser is not blocked by CORS. */
export function withLocalProxy(url: string) {
    if (!/^https?:\/\//i.test(url)) return url;
    const { proxyEnabled, proxyMode, proxyUrl } = useConfigStore.getState().config;
    if (proxyEnabled) {
        if (proxyMode === "upstream" && window.oneYesDesktop) return `oneyes-canvas://app/proxy?url=${encodeURIComponent(url)}`;
        const base = normalizeLocalProxyUrl(proxyUrl);
        if (base && !url.startsWith(`${base}/`)) return `${base}/${url}`;
    }
    if (window.oneYesDesktop && ONEYES_BASE_URLS.includes(new URL(url).origin as typeof ONEYES_BASE_URLS[number])) {
        const target = new URL(url);
        return `oneyes-canvas://app/oneyes-api${target.pathname}${target.search}`;
    }
    return url;
}
