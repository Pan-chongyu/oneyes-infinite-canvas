import i18n from "@/i18n";
import { fetchChannelModels } from "./image";
import { fetchModelCatalog } from "./model-catalog";
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { COMPOSITE_CHANNEL_ID, configureModelDefaults, GROK_VIDEO_CHANNEL_ID, normalizeOneYesConfig, OPENAI_BASE_URL, syncChannelModels, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { AUDIO_CHANNEL_ID, AUDIO_GROUP_ID, audioText, catalogAudioModel } from "@/lib/oneyes-audio";

export type OneYesUser = { id: number; email: string; username?: string; balance?: number; avatar_url?: string | null };
export type OneYesSession = { user: OneYesUser | null; source?: "desktop" | "login"; requires_2fa?: boolean };
export type Group = { id: number; name: string; platform: string };
type Key = { id: number; name: string; key?: string; status: string; group_id: number; group?: Group; expires_at?: string; quota?: number; quota_used?: number };
export type Diagnosis = { id: string; name: string; status: "ok" | "error" | "warning"; code: string; detail?: string };
type AccountCall = <T>(operation: string, args?: Record<string, unknown>) => Promise<T>;
export const CANVAS_KEY_NAME = "Canvas_无限画布";
export const automaticGroups = ["audio", "composite"] as const;
export type AutomaticGroup = typeof automaticGroups[number];
export const platforms = ["openai", "deepseek", "grok", "typesafe", "gemini", ...automaticGroups] as const;
const compositeText = (key: string) => i18n.t(`config.account.composite.${key}`);
const platformNames = { openai: "OpenAI", deepseek: "DeepSeek", grok: "Grok", typesafe: "JEV", gemini: "Gemini", audio: "音频", composite: "复合模型" };
const groupNames = { openai: ["svip", "vip"], deepseek: ["deepseek"], grok: ["video"], typesafe: ["jev"], gemini: ["gemini"], audio: ["音频"], composite: ["复合模型平台", "复合模型"] };
export type Platform = typeof platforms[number];
export function channelIdForPlatform(platform: Platform, openAiChannelId = "default") {
    if (platform === "openai") return openAiChannelId;
    if (platform === "audio") return AUDIO_CHANNEL_ID;
    if (platform === "composite") return COMPOSITE_CHANNEL_ID;
    return platform === "grok" ? GROK_VIDEO_CHANNEL_ID : `oneyes-${platform}`;
}
export async function accountCall<T>(operation: string, args?: Record<string, unknown>): Promise<T> {
    if (!window.oneYesDesktop?.account) throw new Error("请在 OneYes Canvas 桌面版使用账户登录；浏览器预览可手动填写 Key");
    const result = await window.oneYesDesktop.account.call(operation, args);
    if (result.error) throw new Error(result.error);
    return result.data as T;
}
export function selectGroup(groups: Group[], platform: Platform) {
    const provider = platform === "audio" ? "grok" : platform;
    const names = groupNames[platform];
    for (const name of names) {
        const matches = groups.filter(group => group.platform?.trim().toLowerCase() === provider && group.name?.trim().toLowerCase() === name
            && (platform !== "audio" || group.id === AUDIO_GROUP_ID) && (platform !== "composite" || group.id === 24));
        if (matches.length > 1) throw new Error(`${platform} / ${name} 存在多个同名分组，请在官网确认`);
        if (matches.length === 1) return matches[0];
    }
    if (platform === "composite") throw new Error(compositeText("groupUnavailable"));
    throw new Error(platform === "audio" ? audioText("groupUnavailable") : `${platform} / ${names.join("、")} 分组不可用，请检查官网分组权限`);
}
async function listKeys(user: OneYesUser, call: AccountCall) {
    const items: Key[] = [], ids = new Set<number>();
    for (let page = 1; ; page++) {
        const data = await call<{ items: Key[]; total: number }>("keys", { account_id: user.id, page });
        if (!Array.isArray(data.items) || !Number.isSafeInteger(data.total) || data.total < 0) throw new Error("Key 列表格式无效，请刷新后重试");
        for (const key of data.items) {
            if (ids.has(key.id)) throw new Error("Key 列表已变化，请重新操作");
            ids.add(key.id); items.push(key);
        }
        if (items.length >= data.total) return items;
        if (!data.items.length) throw new Error("Key 列表未读取完整，请重新操作");
    }
}
function usable(key: Key) {
    return key.status === "active" && !(key.expires_at && Date.parse(key.expires_at) <= Date.now()) && !(Number(key.quota) > 0 && Number(key.quota_used) >= Number(key.quota));
}
export function groupSetupFailure(platform: AutomaticGroup, detail = "") {
    if (platform === "composite") {
        if (detail.startsWith("只能为 Canvas 创建指定平台") || detail === "当前应用不支持此分组，请刷新分组列表") return compositeText("updateDesktop");
        return ["groupUnavailable", "noAuthorizedModels", "keyInactive"].map(compositeText).find(message => message === detail) || compositeText("setupFailed");
    }
    if (detail.startsWith("只能为 Canvas 创建指定平台") && !detail.includes("音频")) return audioText("updateDesktop");
    return ["groupUnavailable", "noAuthorizedModels", "keyInactive"].map(key => audioText(key)).find(message => message === detail) || audioText("setupFailed");
}
const refreshModels: typeof fetchChannelModels = channel => fetchModelCatalog(channel, true);
export async function configureManual(config: AiConfig, credentials: Partial<Record<Platform, string>>, fetchModels = refreshModels) {
    const channels: ModelChannel[] = [];
    for (const platform of platforms) {
        const id = channelIdForPlatform(platform, config.channels[0].id);
        const old = config.channels.find(channel => channel.id === id);
        const apiKey = credentials[platform] === undefined ? old?.apiKey || "" : credentials[platform]?.trim() || "";
        if (!apiKey && !old) continue;
        let channel: ModelChannel = { ...old, id, name: platform === "openai" ? "OneYes" : `OneYes ${platformNames[platform]}`, apiKey, baseUrl: OPENAI_BASE_URL, apiFormat: platform === "gemini" ? "gemini" : "openai", models: old?.models.filter(model => old.apiKey.trim() || model.manual || model.script) || [], oneYes: apiKey === old?.apiKey ? old?.oneYes : undefined };
        if (apiKey && (apiKey !== old?.apiKey || platform === "audio" && credentials.audio !== undefined)) {
            try {
                channel = syncChannelModels(channel, await fetchModels(channel), undefined, knownVideoIds());
                if (!channel.models.some(model => !model.unavailable)) throw new Error(`${channel.name} 未返回匹配的模型，请检查 Key 分组或在下方编辑模型`);
            } catch (error) {
                if (platform === "audio") throw Error(audioText("keyHint"));
                if (platform === "composite") throw Error(compositeText("keyHint"));
                throw error;
            }
        }
        channels.push(channel);
    }
    return configureModelDefaults(normalizeOneYesConfig({ ...config, channels }), config);
}
export async function configureOneYes(config: AiConfig, user: OneYesUser, call: AccountCall = accountCall, fetchModels = refreshModels, scope: readonly Platform[] = platforms) {
    const groups = await call<Group[]>("groups", { account_id: user.id });
    if (!Array.isArray(groups)) throw new Error("分组列表格式无效");
    const keys = await listKeys(user, call), channels: ModelChannel[] = [], issues: Diagnosis[] = [];
    for (const platform of scope) {
        const id = channelIdForPlatform(platform, config.channels[0].id);
        const old = config.channels.find(channel => channel.id === id);
        try {
            let group = selectGroup(groups, platform);
            const extra = platform === "audio" || platform === "composite";
            const groupText = platform === "audio" ? audioText : compositeText;
            if (extra && old?.apiKey.trim() && !old.oneYes) {
                const names = await fetchModels(old);
                const manual = syncChannelModels(old, names, undefined, knownVideoIds());
                if (!manual.models.some(model => !model.unavailable && names.includes(model.name))) throw new Error(groupText("noAuthorizedModels"));
                channels.push(manual);
                continue;
            }
            // Reuse an existing eligible VIP key before creating an SVIP key.
            if (platform === "openai" && group.name.trim().toLowerCase() === "svip" && !keys.some(key => key.name === CANVAS_KEY_NAME && key.group_id === group.id)) {
                const vip = groups.filter(item => item.platform?.trim().toLowerCase() === "openai" && item.name.trim().toLowerCase() === "vip");
                if (vip.length === 1 && keys.some(key => key.name === CANVAS_KEY_NAME && key.group_id === vip[0].id)) group = vip[0];
            }
            const matches = keys.filter(key => key.name === CANVAS_KEY_NAME && key.group_id === group.id).sort((a, b) => a.id - b.id);
            // An inactive/quota-exhausted key must not be bypassed by creating a new one.
            const linked = extra && old?.oneYes?.accountId === user.id && old.oneYes.groupId === group.id
                ? matches.find(key => key.id === old.oneYes?.keyId && usable(key)) : undefined;
            const existing = linked || matches.find(usable) || matches[0];
            if (existing && !usable(existing)) throw new Error(extra ? groupText("keyInactive") : `${CANVAS_KEY_NAME} 已停用、过期或额度耗尽，请先在官网处理`);
            const key = existing
                ? await call<Key>("key", { account_id: user.id, id: existing.id })
                : await call<Key>("create_key", { account_id: user.id, group_id: group.id });
            const provider = platform === "audio" ? "grok" : platform;
            if (!Number.isSafeInteger(key.id) || key.id <= 0 || (existing && existing.id !== key.id) || key.name !== CANVAS_KEY_NAME || !usable(key) || key.group_id !== group.id || !key.key || (key.group?.platform && key.group.platform.trim().toLowerCase() !== provider)) throw new Error("Key 的状态或所属分组已变化，请重新操作");
            let channel: ModelChannel = { ...old, id, name: `OneYes ${platformNames[platform]}`, baseUrl: OPENAI_BASE_URL, apiFormat: platform === "gemini" ? "gemini" : "openai", apiKey: key.key,
                models: old?.models.filter(model => old.apiKey.trim() || model.manual || model.script) || [], oneYes: { platform: provider, groupId: group.id, groupName: group.name, keyId: key.id, accountId: user.id } };
            const available = await fetchModels(channel);
            channel = syncChannelModels(channel, available, undefined, knownVideoIds());
            if (!channel.models.some(model => !model.unavailable && (!extra || available.includes(model.name)))) throw new Error(extra ? groupText("noAuthorizedModels") : "该分组未返回匹配的可用模型，请检查分组或手动配置模型");
            channels.push(channel);
        } catch (error) {
            const message = error instanceof Error ? error.message : "配置失败";
            const detail = platform === "audio" || platform === "composite" ? groupSetupFailure(platform, message)
                : platform === "gemini" && message.startsWith("只能为 Canvas 创建指定平台")
                ? "请先更新 OneYes 主客户端，再重新配置 Gemini，也可以在 Canvas 独立登录或填写 Gemini Key"
                : message;
            issues.push({ id, name: platform, status: "error", code: "setupFailed", detail });
        }
    }
    const merged = config.channels.map(old => channels.find(channel => channel.id === old.id) || old);
    channels.forEach(channel => { if (!merged.some(old => old.id === channel.id)) merged.push(channel); });
    const next = configureModelDefaults(normalizeOneYesConfig({ ...config, channels: merged }), config);
    return { config: next, issues, configured: channels.length };
}

function knownVideoIds() {
    return new Set(useVideoCatalogStore.getState().catalog?.data.flatMap(model => model.request_ids));
}
export async function diagnoseOneYes(config: AiConfig, user: OneYesUser | null, call: AccountCall = accountCall, fetchModels = refreshModels): Promise<Diagnosis[]> {
    let keys: Key[] | undefined, accountError = "";
    if (user && config.channels.some(channel => channel.oneYes)) {
        try { keys = await listKeys(user, call); } catch (error) { accountError = error instanceof Error ? error.message : "账户检查失败"; }
    }
    const report: Diagnosis[] = [];
    for (const channel of config.channels) {
        const base = { id: channel.id, name: channel.name };
        const audio = channel.id === AUDIO_CHANNEL_ID;
        const meta = channel.oneYes;
        if (!channel.apiKey.trim()) { report.push({ ...base, status: "warning", code: "unconfigured" }); continue; }
        if (meta) {
            if (!user || user.id !== meta.accountId) { report.push({ ...base, status: "warning", code: "account" }); continue; }
            if (accountError) { report.push({ ...base, status: "warning", code: "accountUnavailable", detail: accountError }); continue; }
            const remote = keys?.find(key => key.id === meta.keyId);
            if (!remote) { report.push({ ...base, status: "error", code: "deleted" }); continue; }
            if (!usable(remote)) { report.push({ ...base, status: "error", code: "inactive", ...(audio ? { detail: audioText("keyHint") } : {}) }); continue; }
            if (remote.group_id !== meta.groupId || (remote.group?.platform && remote.group.platform.trim().toLowerCase() !== meta.platform)) { report.push({ ...base, status: "error", code: "groupChanged" }); continue; }
            if (meta.platform === "minimax") { report.push({ ...base, status: "warning", code: "legacyPlatform", detail: "此 Key 仍属于旧 MiniMax 分组，请重新配置以接入 Grok 视频分组" }); continue; }
        }
        try {
            const names = await fetchModels(channel);
            if (audio && !names.some(catalogAudioModel)) {
                report.push({ ...base, status: "error", code: "unavailable", detail: audioText("keyHint") });
                continue;
            }
            const missing = channel.models.filter(model => !model.unavailable && !model.manual && !model.script && !names.includes(model.name));
            report.push({ ...base, status: missing.length ? "warning" : "ok", code: missing.length ? "modelsChanged" : "ok", detail: missing.map(model => model.name).join(", ") || undefined });
        } catch (error) {
            report.push({ ...base, status: "error", code: "unavailable", detail: audio ? audioText("keyHint") : channel.id === COMPOSITE_CHANNEL_ID ? compositeText("keyHint") : error instanceof Error ? error.message : undefined });
        }
    }
    return report;
}
