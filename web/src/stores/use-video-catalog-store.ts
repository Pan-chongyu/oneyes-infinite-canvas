import { create } from 'zustand';
import localforage from 'localforage';
import { parseVideoCatalog, videoCatalogExpired } from '../../../desktop/video-catalog.mjs';
import { cancelVideoCatalog, fetchVideoCatalog } from '@/services/api/video-catalog';

export type VideoCatalog = ReturnType<typeof parseVideoCatalog>;
const cacheKey = 'oneyes-video-model-metadata-v2';
let restoring: Promise<void> | undefined;
let syncing: { controller: AbortController; result: Promise<void> } | undefined;

function mergeConfirmedCatalog(fresh: VideoCatalog, previous?: VideoCatalog) {
    const retained = new Map(previous?.data.map(model => [model.id, model]));
    const data = fresh.data.flatMap(model => {
        const confirmed = retained.get(model.id);
        retained.delete(model.id);
        if (!model.stale && (model.status !== 'unknown' || model.new_tasks_enabled === false)) {
            return [model.parameters_stale && !model.parameters && confirmed?.parameters ? { ...model, parameters: confirmed.parameters } : model];
        }
        return confirmed ? [{ ...confirmed, stale: true }] : [];
    });
    for (const model of retained.values()) data.push({ ...model, stale: true });
    return data.length ? parseVideoCatalog({ ...fresh, data }) : undefined;
}

export const useVideoCatalogStore = create<{
    catalog?: VideoCatalog; delayed: boolean;
    restore: () => Promise<void>; sync: (force?: boolean) => Promise<void>; cancel: () => void;
}>((set, get) => ({
    delayed: true,
    restore: () => restoring ||= (async () => {
        try {
            const cached = await localforage.getItem(cacheKey);
            const legacy = cached ? undefined : await localforage.getItem('oneyes-video-model-metadata-v1');
            if (!cached && !legacy || get().catalog) return;
            const catalog = parseVideoCatalog(cached ?? legacy);
            const data = cached ? catalog.data : catalog.data.filter(model => !model.stale && model.status !== 'unknown' ||
                model.status === 'retired' || model.status === 'unavailable' || model.new_tasks_enabled === false);
            if (data.length) set({ catalog: { ...catalog, data }, delayed: true });
        } catch { /* A bad display cache never changes model rights. */ }
    })(),
    sync: force => {
        if (syncing) return syncing.result;
        const controller = new AbortController();
        const result = (async () => {
            await get().restore();
            if (controller.signal.aborted) return;
            try {
                if (typeof navigator !== 'undefined' && navigator.onLine === false) { set({ delayed: true }); return; }
                const fresh = await fetchVideoCatalog(force);
                if (controller.signal.aborted) return;
                const previous = get().catalog;
                if (fresh.check.stale || videoCatalogExpired(fresh) || previous && Date.parse(fresh.generated_at) < Date.parse(previous.generated_at)) {
                    set({ delayed: true });
                    return;
                }
                const catalog = mergeConfirmedCatalog(fresh, previous);
                if (!catalog) { set({ delayed: true }); return; }
                if (JSON.stringify(previous) === JSON.stringify(catalog)) { set({ delayed: false }); return; }
                set({ catalog, delayed: false });
                await localforage.setItem(cacheKey, catalog).catch(() => {});
            } catch { if (!controller.signal.aborted) set({ delayed: true }); }
        })().finally(() => { if (syncing?.controller === controller) syncing = undefined; });
        syncing = { controller, result };
        return result;
    },
    cancel: () => {
        syncing?.controller.abort();
        syncing = undefined;
        void cancelVideoCatalog();
    },
}));
