import { DEFAULT_QUERY_STALE_MS, queryClient } from "@/lib/query-client";
import { useConfigStore, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { fetchChannelModelEntries } from "./image";
import { reportError } from "../diagnostics";
import localforage from 'localforage';
import { isOneYes } from './image-stream';
import { VIDEO_CATALOG_REFRESH_MS } from '../../../../desktop/video-catalog.mjs';
import { AUDIO_CHANNEL_ID, AUDIO_GROUP_ID, audioText, catalogAudioModel } from "@/lib/oneyes-audio";

// Credentials stay in memory, never in query keys, results or diagnostics.
const connections = new Map<string, { identity: string; revision: number }>();
let revision = 0;
const verifiedVideoModels = new Map<string, { scope: string; ids: ReadonlySet<string>; fingerprint?: string }>();
let verifiedAudioModels: { scope: string; ids: ReadonlySet<string> } | undefined;

function videoAuthorizationScope(channel: ModelChannel) {
    return JSON.stringify([channel.baseUrl, channel.apiKey.trim(), channel.apiFormat, channel.oneYes?.accountId, channel.oneYes?.groupId, channel.oneYes?.keyId]);
}

async function videoAuthorizationFingerprint(scope: string) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(scope));
    return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function currentVideoModelIds(channel: ModelChannel | undefined) {
    if (!channel?.apiKey.trim()) return;
    const verified = verifiedVideoModels.get(channel.id);
    return verified?.scope === videoAuthorizationScope(channel) ? verified.ids : undefined;
}

/** Opaque identity of this exact site/account/group/key. Routing is local and never stores credentials. */
export function videoRoutingScope(channel: ModelChannel) {
    const verified = verifiedVideoModels.get(channel.id);
    return verified?.fingerprint && verified.scope === videoAuthorizationScope(channel) && verified.ids.size
        ? channel.id + ":" + verified.fingerprint : undefined;
}

export function currentAuthorizedModelIds(channel: ModelChannel) {
    if (channel.id === AUDIO_CHANNEL_ID) {
        return channel.apiKey.trim() && verifiedAudioModels?.scope === videoAuthorizationScope(channel) ? verifiedAudioModels.ids : undefined;
    }
    return currentVideoModelIds(channel);
}

/** Restore the last successful exact list for this account, group and Key. */
export async function restoreVideoModelIds(channel: ModelChannel) {
    // Audio publishes only after this credential supplies a successful list in
    // the current session. Never restore permissions on ambiguous HTTP errors.
    if (channel.id === AUDIO_CHANNEL_ID) return false;
    if (channel.apiFormat !== 'openai' || !isOneYes(channel.baseUrl) || currentVideoModelIds(channel)) return false;
    const scope = videoAuthorizationScope(channel);
    try {
        const fingerprint = await videoAuthorizationFingerprint(scope);
        const cached = await localforage.getItem<{ fingerprint: string; ids: string[] }>('oneyes-video-model-ids:' + channel.id);
        const current = useConfigStore.getState().config.channels.find(item => item.id === channel.id);
        if (!cached || cached.fingerprint !== fingerprint || !Array.isArray(cached.ids) ||
            cached.ids.some(id => typeof id !== 'string' || !id.trim()) || !current ||
            videoAuthorizationScope(current) !== scope || currentVideoModelIds(channel)) return false;
        verifiedVideoModels.set(channel.id, { scope, ids: new Set(cached.ids), fingerprint });
        return true;
    } catch { return false; }
}

export function modelCatalogIdentity(channel: ModelChannel, config: AiConfig) {
    return JSON.stringify([channel.baseUrl, channel.apiKey.trim(), channel.apiFormat, channel.oneYes, config.proxyEnabled, config.proxyMode, config.proxyUrl, config.upstreamProxyUrl, config.upstreamProxyUsername, config.upstreamProxyPassword]);
}
export function fetchModelCatalogEntries(channel: ModelChannel, force = false, reconnected = false) {
    const audio = channel.id === AUDIO_CHANNEL_ID;
    if (audio && (!isOneYes(channel.baseUrl) || channel.apiFormat !== "openai" ||
        channel.oneYes && (channel.oneYes.platform !== "grok" || channel.oneYes.groupId !== AUDIO_GROUP_ID))) {
        return Promise.reject(Error(audioText("error.key")));
    }
    const identity = modelCatalogIdentity(channel, useConfigStore.getState().config);
    let connection = connections.get(channel.id);
    if (connection?.identity !== identity) { connection = { identity, revision: ++revision }; connections.set(channel.id, connection); }
    const queryKey = ["oneyes-model-catalog", channel.id, connection.revision];
    const scopedRevision = connection.revision;
    const videoDiscovery = !audio && channel.apiFormat === 'openai' && isOneYes(channel.baseUrl);
    const videoGroup = ['oneyes-minimax', 'oneyes-composite'].includes(channel.id) || channel.oneYes?.platform === 'grok';
    const cached = queryClient.getQueryState(queryKey);
    // Failed queries are immediately stale in React Query. Reuse the same
    // freshness window as successful reads for passive foreground events.
    const staleTime = audio || videoGroup ? VIDEO_CATALOG_REFRESH_MS : DEFAULT_QUERY_STALE_MS;
    const failure = cached?.error as { disconnected?: boolean; status?: number } | null;
    // An online event can recover a failed connection or a temporarily unavailable service.
    // Never invalidate an authentication failure or a rate limit on focus/reconnect.
    const resume = reconnected && (failure?.status === 503 || (!failure?.status && failure?.disconnected === true));
    if (!force && !resume && cached?.status === 'error' && cached.fetchStatus === 'idle' && Date.now() - cached.errorUpdatedAt < staleTime) {
        return Promise.reject(cached.error ?? Error('无法更新模型列表，已保留上次结果。'));
    }
    return queryClient.fetchQuery({
        queryKey,
        queryFn: async () => {
            const entries = await fetchChannelModelEntries(channel, audio || videoDiscovery).catch(async (error: unknown) => {
                const status = (error as { status?: number })?.status;
                // Report at the shared query, never on cached rejections or once per subscriber.
                if ((error as { diagnosticForwarded?: boolean })?.diagnosticForwarded !== true) {
                    reportError("models", "request", error, "models-fetch", { phase: "request" });
                }
                if (audio && (status === 401 || status === 403) && connections.get(channel.id)?.revision === scopedRevision) {
                    verifiedAudioModels = { scope: videoAuthorizationScope(channel), ids: new Set() };
                }
                if (videoDiscovery && (status === 401 || status === 403) && connections.get(channel.id)?.revision === scopedRevision) {
                    const scope = videoAuthorizationScope(channel);
                    verifiedVideoModels.set(channel.id, { scope, ids: new Set() });
                    await videoAuthorizationFingerprint(scope).then(fingerprint => {
                        if (connections.get(channel.id)?.revision === scopedRevision) return localforage.setItem('oneyes-video-model-ids:' + channel.id, { fingerprint, ids: [] });
                    }).catch(() => {});
                }
                throw error;
            });
            const unique = [...new Map(entries.filter(entry => !audio || catalogAudioModel(entry.id)).map(entry => [entry.id, entry])).values()];
            if (audio && connections.get(channel.id)?.revision === scopedRevision) {
                const scope = videoAuthorizationScope(channel), prior = currentAuthorizedModelIds(channel);
                const ids = new Set(unique.map(entry => entry.id));
                if (prior?.size !== ids.size || [...ids].some(id => !prior?.has(id))) verifiedAudioModels = { scope, ids };
            }
            if (videoDiscovery && connections.get(channel.id)?.revision === scopedRevision) {
                const scope = videoAuthorizationScope(channel), ids = unique.map(entry => entry.id);
                const previous = currentVideoModelIds(channel);
                if (previous?.size !== ids.length || ids.some(id => !previous?.has(id))) {
                    const verified = { scope, ids: new Set(ids), fingerprint: undefined as string | undefined };
                    verifiedVideoModels.set(channel.id, verified);
                    await videoAuthorizationFingerprint(scope).then(fingerprint => {
                        verified.fingerprint = fingerprint;
                        if (connections.get(channel.id)?.revision === scopedRevision) return localforage.setItem('oneyes-video-model-ids:' + channel.id, { fingerprint, ids });
                    }).catch(() => {});
                }
            }
            if (!entries.length && !audio) {
                const error = new Error("模型列表为空，已保留本地配置");
                reportError("models", "sync", error, "models-sync", { phase: "sync", transport: "local", reason: "invalid-data" });
                throw error;
            }
            return unique;
        },
        staleTime: force || resume ? 0 : staleTime,
    });
}
export async function fetchModelCatalog(channel: ModelChannel, force = false) { return (await fetchModelCatalogEntries(channel, force)).map(entry => entry.id); }
