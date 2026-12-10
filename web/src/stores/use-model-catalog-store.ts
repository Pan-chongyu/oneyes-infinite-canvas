import { create } from "zustand";
import { currentAuthorizedModelIds, fetchModelCatalogEntries, modelCatalogIdentity, restoreVideoModelIds } from "@/services/api/model-catalog";
import { AUDIO_CHANNEL_ID, audioText } from "@/lib/oneyes-audio";
import { syncAudioPrices } from "@/services/api/audio-prices";
import { reportError } from "@/services/diagnostics";
import { configureModelDefaults, syncChannelModels, useConfigStore } from "./use-config-store";
import { useOneYesAccountStore } from "./use-oneyes-account-store";
import { useVideoCatalogStore } from './use-video-catalog-store';

let revision = 0;
export const useModelCatalogStore = create<{
    syncing: boolean; updatedAt: number; errors: Record<string, string>; checked: string[]; discoveryVersion: number;
    sync: (force?: boolean) => Promise<void>;
}>((set) => ({
    syncing: false, updatedAt: 0, errors: {}, checked: [], discoveryVersion: 0,
    sync: async (force = false) => {
        const config = useConfigStore.getState().config, account = useOneYesAccountStore.getState();
        const channels = config.channels.filter(channel => channel.apiKey.trim() && (!channel.oneYes || account.ready && !account.busy && channel.oneYes.accountId === account.user?.id));
        const current = ++revision;
        void useVideoCatalogStore.getState().sync(force);
        if (channels.some(channel => channel.id === AUDIO_CHANNEL_ID) && (typeof navigator === "undefined" || navigator.onLine !== false)) void syncAudioPrices(force);
        if (!channels.length) { set({ syncing: false, errors: {}, checked: [], updatedAt: 0 }); return; }
        const restoredRights = Promise.all(channels.map(restoreVideoModelIds)).then(restored => {
            // The read verifies the current credential scope before publishing a grant.
            // Another scheduler event must not suppress the only notification of its restoration.
            if (restored.some(Boolean)) set(state => ({ discoveryVersion: state.discoveryVersion + 1 }));
        });
        if (typeof navigator !== 'undefined' && navigator.onLine === false) { set({ syncing: false }); return; }
        set({ syncing: true });
        const priorIds = channels.map(currentAuthorizedModelIds);
        const [results] = await Promise.all([Promise.allSettled(channels.map(channel => fetchModelCatalogEntries(channel, force))), restoredRights]);
        if (current !== revision) return;
        const store = useConfigStore.getState(), errors: Record<string, string> = {}, checked: string[] = [];
        let updated = false;
        const videoIds = new Set(useVideoCatalogStore.getState().catalog?.data.flatMap(model => model.request_ids));
        const synced = store.config.channels.map(channel => {
            const index = channels.findIndex(snapshot => snapshot.id === channel.id);
            if (index < 0 || modelCatalogIdentity(channel, store.config) !== modelCatalogIdentity(channels[index], config)) return channel;
            const result = results[index];
            if (result.status === "rejected") {
                errors[channel.id] = channel.id === AUDIO_CHANNEL_ID ? audioText("keyHint") : result.reason instanceof Error ? result.reason.message : "模型同步失败，已保留本地配置";
                if (channel.id !== AUDIO_CHANNEL_ID) reportError("models", "sync", result.reason);
                return channel;
            }
            updated = true;
            checked.push(channel.id);
            return syncChannelModels(channel, result.value.map(entry => entry.id), Object.fromEntries(result.value.map(entry => [entry.id, entry.referenceFileMaxBytes])), videoIds);
        });
        if (updated) {
            const next = configureModelDefaults({ ...store.config, channels: synced });
            if (JSON.stringify(next) !== JSON.stringify(store.config)) store.replaceConfig(next);
        }
        const rightsChanged = channels.some((channel, index) => currentAuthorizedModelIds(channel) !== priorIds[index]);
        if (current === revision) set(state => ({ syncing: false, errors, checked, discoveryVersion: rightsChanged ? state.discoveryVersion + 1 : state.discoveryVersion, ...(updated ? { updatedAt: Date.now() } : {}) }));
    },
}));
