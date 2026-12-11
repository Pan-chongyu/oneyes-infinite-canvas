import { create } from "zustand";
import { accountCall, audioSetupFailure, configureOneYes, diagnoseOneYes, type Diagnosis, type OneYesSession, type Platform } from "@/services/api/oneyes-account";
import { AUDIO_CHANNEL_ID } from "@/lib/oneyes-audio";
import { configureModelDefaults, hasConfiguredModels, useConfigStore } from "./use-config-store";
import { fetchModelCatalog } from "@/services/api/model-catalog";

type State = OneYesSession & {
    ready: boolean; busy: boolean; error: string; report: Diagnosis[];
    audioConfiguring: boolean;
    restore: (reconnect?: boolean) => Promise<void>;
    connect: (operation: "reuse" | "login" | "login_2fa", args?: Record<string, unknown>) => Promise<void>;
    logout: () => Promise<void>;
    ensureAudio: (requested?: boolean) => Promise<void>;
    configure: (scope?: readonly Platform[]) => Promise<void>;
    diagnose: () => Promise<void>;
};
let restoring: Promise<void> | undefined;
const attemptedAudioAccounts = new Set<number>();
function disconnectManagedKeys(accountId?: number) {
    const store = useConfigStore.getState();
    const channels = store.config.channels.map(channel => channel.apiKey && channel.oneYes && channel.oneYes.accountId !== accountId ? { ...channel, apiKey: "" } : channel);
    if (channels.some((channel, index) => channel !== store.config.channels[index])) store.replaceConfig({ ...store.config, channels });
}
export const useOneYesAccountStore = create<State>((set, get) => ({
    user: null, ready: false, busy: false, error: "", report: [], audioConfiguring: false,
    restore: async (reconnect = false) => {
        if (restoring) return restoring;
        const { ready, user, busy, requires_2fa } = get();
        if (busy || requires_2fa || (ready && (!reconnect || user))) return;
        restoring = (async () => {
            try {
                const result = await accountCall<OneYesSession>("restore");
                if (result.user) disconnectManagedKeys(result.user.id);
                set({ ...result, error: "" });
            }
            catch (error) { set({ error: error instanceof Error ? error.message : "连接 OneYes 失败" }); }
            finally { set({ ready: true }); }
        })();
        try { await restoring; } finally { restoring = undefined; }
    },
    connect: async (operation, args) => {
        if (get().busy) return;
        set({ busy: true, error: "" });
        try {
            const result = await accountCall<OneYesSession>(operation, args);
            if (result.user) disconnectManagedKeys(result.user.id);
            set(result.requires_2fa ? { requires_2fa: true } : { ...result, requires_2fa: false, report: [], ready: true });
        } catch (error) { set({ error: error instanceof Error ? error.message : "登录失败" }); }
        finally { set({ busy: false }); }
        await get().ensureAudio();
    },
    logout: async () => {
        const { user, busy } = get();
        if (busy) return;
        set({ busy: true, error: "" });
        try {
            await accountCall("logout");
            if (user) attemptedAudioAccounts.delete(user.id);
            disconnectManagedKeys();
            set({ user: null, source: undefined, requires_2fa: false, report: [] });
        }
        catch (error) { set({ error: String(error instanceof Error ? error.message : error) }); }
        finally { set({ busy: false }); }
    },
    ensureAudio: async (requested = false) => {
        const { user, ready, busy, requires_2fa } = get();
        const { config, setupMode, setupStatus, isSetupOpen } = useConfigStore.getState();
        if (!window.oneYesDesktop?.account || !user || !ready || busy || requires_2fa) return;
        const audio = config.channels.find(channel => channel.id === AUDIO_CHANNEL_ID);
        const configured = audio?.apiKey.trim() && (!audio.oneYes || audio.oneYes.accountId === user.id);
        // A first-run guide owns setup until a mode is chosen. Expert mode remains explicit.
        if (!requested && (configured || setupMode === "expert" || isSetupOpen || setupStatus !== "completed" && !hasConfiguredModels(config)
            || attemptedAudioAccounts.has(user.id) || (typeof navigator !== "undefined" && navigator.onLine === false))) return;
        attemptedAudioAccounts.add(user.id);
        await get().configure(["audio"]);
    },
    configure: async (scope) => {
        const user = get().user;
        if (!user || get().busy) return;
        const audioOnly = scope?.length === 1 && scope[0] === "audio";
        const snapshot = useConfigStore.getState().config;
        set({ busy: true, error: "", audioConfiguring: audioOnly, ...(!audioOnly ? { report: [] } : {}) });
        try {
            const result = await configureOneYes(snapshot, user, undefined, undefined, scope);
            if (audioOnly) {
                const { config, replaceConfig } = useConfigStore.getState();
                const current = config.channels.find(channel => channel.id === AUDIO_CHANNEL_ID);
                const original = snapshot.channels.find(channel => channel.id === AUDIO_CHANNEL_ID);
                if (get().user?.id !== user.id || current?.apiKey !== original?.apiKey || current?.oneYes?.keyId !== original?.oneYes?.keyId) return;
                const channel = result.configured ? result.config.channels.find(item => item.id === AUDIO_CHANNEL_ID) : undefined;
                if (channel) {
                    const channels = current ? config.channels.map(item => item === current ? channel : item) : [...config.channels, channel];
                    const next = configureModelDefaults({ ...config, channels }, config);
                    replaceConfig({ ...config, channels, audioModel: next.audioModel });
                }
                const status: Diagnosis = result.issues[0] || { id: AUDIO_CHANNEL_ID, name: "audio", status: "ok", code: "ok" };
                set(state => ({ report: [...state.report.filter(item => item.id !== AUDIO_CHANNEL_ID), status] }));
            } else {
                if (result.configured) useConfigStore.getState().replaceConfig(result.config);
                const report = await diagnoseOneYes(useConfigStore.getState().config, user, undefined, fetchModelCatalog);
                set({ report: [...report.filter(item => !result.issues.some(issue => issue.id === item.id)), ...result.issues] });
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : "";
            if (audioOnly) set(state => ({ report: [...state.report.filter(item => item.id !== AUDIO_CHANNEL_ID), { id: AUDIO_CHANNEL_ID, name: "audio", status: "error", code: "setupFailed", detail: audioSetupFailure(detail) }] }));
            else set({ error: detail || "配置失败" });
        }
        finally { set({ busy: false, audioConfiguring: false }); }
    },
    diagnose: async () => {
        if (get().busy) return;
        set({ busy: true, error: "" });
        try { set({ report: await diagnoseOneYes(useConfigStore.getState().config, get().user) }); }
        catch (error) { set({ error: error instanceof Error ? error.message : "诊断失败" }); }
        finally { set({ busy: false }); }
    },
}));
