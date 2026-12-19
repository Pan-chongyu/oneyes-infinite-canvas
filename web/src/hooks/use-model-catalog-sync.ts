import { useEffect, useRef } from "react";
import { modelCatalogIdentity } from "@/services/api/model-catalog";
import { useConfigStore } from "@/stores/use-config-store";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { useOneYesAccountStore } from "@/stores/use-oneyes-account-store";
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { VIDEO_CATALOG_MAX_AGE_MS, VIDEO_CATALOG_REFRESH_MS } from '../../../desktop/video-catalog.mjs';

/** Public metadata and authorized discovery share foreground events and caches. */
export function useModelCatalogSync() {
    const pendingReconnect = useRef(false);
    const catalog = useVideoCatalogStore(state => state.catalog);
    const identity = useConfigStore(state => JSON.stringify(state.config.channels.map(channel => modelCatalogIdentity(channel, state.config))));
    const ready = useOneYesAccountStore(state => state.ready);
    const busy = useOneYesAccountStore(state => state.busy);
    const accountId = useOneYesAccountStore(state => state.user?.id);
    useEffect(() => {
        if (!catalog) return;
        const expires = Date.parse(catalog.generated_at) + VIDEO_CATALOG_MAX_AGE_MS;
        const timer = window.setTimeout(() => useVideoCatalogStore.setState({ delayed: true }), Math.max(0, expires - Date.now() + 1));
        return () => window.clearTimeout(timer);
    }, [catalog]);
    useEffect(() => {
        const sync = (event?: Event) => {
            // Online can arrive while the desktop window is minimized.
            if (event?.type === "online") pendingReconnect.current = true;
            if (event?.type === "offline") pendingReconnect.current = false;
            if (document.visibilityState === "hidden") return;
            const reconnected = pendingReconnect.current;
            pendingReconnect.current = false;
            void useModelCatalogStore.getState().sync(false, reconnected);
        };
        sync();
        const timer = window.setInterval(sync, VIDEO_CATALOG_REFRESH_MS);
        window.addEventListener("focus", sync);
        window.addEventListener("online", sync);
        window.addEventListener("offline", sync);
        document.addEventListener("visibilitychange", sync);
        return () => { window.clearInterval(timer); window.removeEventListener("focus", sync); window.removeEventListener("online", sync); window.removeEventListener("offline", sync); document.removeEventListener("visibilitychange", sync); };
    }, [identity, ready, busy, accountId, catalog]);
    useEffect(() => () => useVideoCatalogStore.getState().cancel(), []);
}
