import type { ReactNode } from "react";
import { useEffect, useRef } from "react";
import { App } from "antd";
import { useTranslation } from "react-i18next";

import { useConfigStore } from "@/stores/use-config-store";
import { useCanvasStore, flushCanvasStorage } from "@/stores/canvas/use-canvas-store";
import { useOneYesAccountStore } from "@/stores/use-oneyes-account-store";
import { usePromptSourceScheduler } from "@/hooks/use-prompt-source-scheduler";
import { useModelCatalogSync } from "@/hooks/use-model-catalog-sync";

export function useOneYesAccountSync() {
    useEffect(() => {
        if (!window.oneYesDesktop?.account) return;
        const account = useOneYesAccountStore.getState();
        const sync = async (reconnect = false) => {
            await account.restore(reconnect);
            await account.ensureGroups();
        };
        const reconnect = () => { if (navigator.onLine !== false) void sync(true); };
        void sync();
        window.addEventListener("online", reconnect);
        window.addEventListener("focus", reconnect);
        return () => {
            window.removeEventListener("online", reconnect);
            window.removeEventListener("focus", reconnect);
        };
    }, []);
}

export function ClientRootInit({ children }: { children: ReactNode }) {
    const loadError = useCanvasStore(state => state.loadError);
    const { message } = App.useApp();
    const { t } = useTranslation();
    const handledConfigParams = useRef(false);
    const importChannelCredentials = useConfigStore((state) => state.importChannelCredentials);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);

    usePromptSourceScheduler();
    useModelCatalogSync();
    useOneYesAccountSync();

    useEffect(() => {
        if (handledConfigParams.current) return;
        const searchParams = new URLSearchParams(window.location.search);
        const baseUrl = searchParams.get("baseUrl") || searchParams.get("baseurl");
        const apiKey = searchParams.get("apiKey") || searchParams.get("apikey");
        if (!baseUrl && !apiKey) return;
        handledConfigParams.current = true;
        searchParams.delete("baseUrl");
        searchParams.delete("baseurl");
        searchParams.delete("apiKey");
        searchParams.delete("apikey");
        window.history.replaceState(null, "", `${window.location.pathname}${searchParams.size ? `?${searchParams}` : ""}${window.location.hash}`);
        const result = importChannelCredentials({ baseUrl, apiKey });
        openConfigDialog(false, "channels");
        if (result.status === "created") message.success(t("config.importedChannelCreated", { name: result.channelName }));
        else if (result.status === "updated") message.success(t("config.importedChannelUpdated", { name: result.channelName }));
        else if (result.status === "missing-base-url") message.error(t("config.importedChannelBaseUrlRequired"));
        else message.error(t("config.importedChannelBaseUrlInvalid"));
    }, [importChannelCredentials, message, openConfigDialog, t]);

    useEffect(() => {
        const failed = () => message.error(t("config.localStorage.saveFailed"));
        const flush = () => {
            if (document.visibilityState === "hidden" && useCanvasStore.getState().hydrated)
                void flushCanvasStorage().catch(failed);
        };
        window.addEventListener("canvas-library-save-error", failed);
        document.addEventListener("visibilitychange", flush);
        return () => {
            window.removeEventListener("canvas-library-save-error", failed);
            document.removeEventListener("visibilitychange", flush);
        };
    }, [message, t]);
    if (loadError) return <main className="grid min-h-dvh place-content-center gap-4 px-8 text-center">
        <p role="alert" className="max-w-md text-sm">{t("config.localStorage.loadFailed")}</p>
        <button type="button" className="mx-auto rounded-md border border-border px-4 py-2" onClick={() => void useCanvasStore.persist.rehydrate()}>{t("config.localStorage.retry")}</button>
    </main>;
    return <>{children}</>;
}
