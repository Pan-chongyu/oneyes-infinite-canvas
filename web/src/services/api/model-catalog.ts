import { queryClient } from "@/lib/query-client";
import { useConfigStore, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { fetchChannelModelEntries } from "./image";
import localforage from 'localforage';
import { isOneYes } from './image-stream';
import { VIDEO_CATALOG_REFRESH_MS } from '../../../../desktop/video-catalog.mjs';

// Credentials stay in memory, never in query keys, results or diagnostics.
const connections = new Map<string, { identity: string; revision: number }>();
let revision = 0;
const verifiedVideoModels = new Map<string, { scope: string; ids: ReadonlySet<string> }>();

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

/** Restore the last successful exact list for this account, group and Key. */
export async function restoreVideoModelIds(channel: ModelChannel) {
    if (channel.apiFormat !== 'openai' || !isOneYes(channel.baseUrl) || currentVideoModelIds(channel)) return false;
    const scope = videoAuthorizationScope(channel);
    try {
        const fingerprint = await videoAuthorizationFingerprint(scope);
        const cached = await localforage.getItem<{ fingerprint: string; ids: string[] }>('oneyes-video-model-ids:' + channel.id);
        const current = useConfigStore.getState().config.channels.find(item => item.id === channel.id);
        if (!cached || cached.fingerprint !== fingerprint || !Array.isArray(cached.ids) ||
            cached.ids.some(id => typeof id !== 'string' || !id.trim()) || !current ||
            videoAuthorizationScope(current) !== scope || currentVideoModelIds(channel)) return false;
        verifiedVideoModels.set(channel.id, { scope, ids: new Set(cached.ids) });
        return true;
    } catch { return false; }
}

export function modelCatalogIdentity(channel: ModelChannel, config: AiConfig) {
    return JSON.stringify([channel.baseUrl, channel.apiKey.trim(), channel.apiFormat, channel.oneYes, config.proxyEnabled, config.proxyMode, config.proxyUrl, config.upstreamProxyUrl, config.upstreamProxyUsername, config.upstreamProxyPassword]);
}
export function fetchModelCatalogEntries(channel: ModelChannel, force = false) {
    const identity = modelCatalogIdentity(channel, useConfigStore.getState().config);
    let connection = connections.get(channel.id);
    if (connection?.identity !== identity) { connection = { identity, revision: ++revision }; connections.set(channel.id, connection); }
    const queryKey = ["oneyes-model-catalog", channel.id, connection.revision];
    const scopedRevision = connection.revision;
    const videoDiscovery = channel.apiFormat === 'openai' && isOneYes(channel.baseUrl);
    const videoGroup = channel.id === 'oneyes-minimax' || channel.oneYes?.platform === 'grok';
    const cached = queryClient.getQueryState(queryKey);
    if (videoGroup && !force && cached?.status === 'error' && cached.fetchStatus === 'idle' && Date.now() - cached.errorUpdatedAt < VIDEO_CATALOG_REFRESH_MS) {
        return Promise.reject(Error('无法更新模型列表，已保留上次结果。'));
    }
    return queryClient.fetchQuery({
        queryKey,
        queryFn: async () => {
            const entries = await fetchChannelModelEntries(channel);
            const unique = [...new Map(entries.map(entry => [entry.id, entry])).values()];
            if (videoDiscovery && connections.get(channel.id)?.revision === scopedRevision) {
                const scope = videoAuthorizationScope(channel), ids = unique.map(entry => entry.id);
                const previous = currentVideoModelIds(channel);
                if (previous?.size !== ids.length || ids.some(id => !previous?.has(id))) {
                    verifiedVideoModels.set(channel.id, { scope, ids: new Set(ids) });
                    await videoAuthorizationFingerprint(scope).then(fingerprint => {
                        if (connections.get(channel.id)?.revision === scopedRevision) return localforage.setItem('oneyes-video-model-ids:' + channel.id, { fingerprint, ids });
                    }).catch(() => {});
                }
            }
            if (!entries.length) throw new Error("模型列表为空，已保留本地配置");
            return unique;
        },
        ...(force ? { staleTime: 0 } : videoGroup ? { staleTime: VIDEO_CATALOG_REFRESH_MS } : {}),
    });
}
export async function fetchModelCatalog(channel: ModelChannel, force = false) { return (await fetchModelCatalogEntries(channel, force)).map(entry => entry.id); }
