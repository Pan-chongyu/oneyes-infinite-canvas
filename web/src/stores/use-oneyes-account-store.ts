import { create } from "zustand";
import { accountCall, automaticGroups, channelIdForPlatform, groupSetupFailure, configureOneYes, diagnoseOneYes, type Diagnosis, type OneYesSession, type AutomaticGroup } from "@/services/api/oneyes-account";
import { AUDIO_CHANNEL_ID } from "@/lib/oneyes-audio";
import { configureModelDefaults, hasConfiguredModels, useConfigStore } from "./use-config-store";
import { fetchModelCatalog } from "@/services/api/model-catalog";

type State = OneYesSession & {
    ready: boolean; busy: boolean; error: string; report: Diagnosis[];
    configuring: readonly AutomaticGroup[];
    restore: (reconnect?: boolean) => Promise<void>;
    connect: (operation: "reuse" | "login" | "login_2fa", args?: Record<string, unknown>) => Promise<void>;
    logout: () => Promise<void>;
    ensureGroups: (requested?: AutomaticGroup) => Promise<void>;
    configure: (scope?: readonly AutomaticGroup[]) => Promise<void>;
    diagnose: () => Promise<void>;
};
let restoring: Promise<void> | undefined;
const attemptedGroups = new Map<number, Set<AutomaticGroup>>();
function disconnectManagedKeys(accountId?: number) {
    const store = useConfigStore.getState();
    const channels = store.config.channels.map(channel => channel.apiKey && channel.oneYes && channel.oneYes.accountId !== accountId ? { ...channel, apiKey: "" } : channel);
    if (channels.some((channel, index) => channel !== store.config.channels[index])) store.replaceConfig({ ...store.config, channels });
}
export const useOneYesAccountStore = create<State>((set, get) => ({
    user: null, ready: false, busy: false, error: "", report: [], configuring: [],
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
        await get().ensureGroups();
    },
    logout: async () => {
        const { user, busy } = get();
        if (busy) return;
        set({ busy: true, error: "" });
        try {
            await accountCall("logout");
            if (user) attemptedGroups.delete(user.id);
            disconnectManagedKeys();
            set({ user: null, source: undefined, requires_2fa: false, report: [] });
        }
        catch (error) { set({ error: String(error instanceof Error ? error.message : error) }); }
        finally { set({ busy: false }); }
    },
    ensureGroups: async (requested) => {
        const { user, ready, busy, requires_2fa } = get();
        const { config, setupMode, setupStatus, isSetupOpen } = useConfigStore.getState();
        if (!window.oneYesDesktop?.account || !user || !ready || busy || requires_2fa) return;
        // The guide owns first-run setup. Expert mode only provisions on an explicit request.
        if (!requested && (setupMode === "expert" || isSetupOpen || setupMode === "beginner" && setupStatus === "pending"
            || setupStatus !== "completed" && !hasConfiguredModels(config) || (typeof navigator !== "undefined" && navigator.onLine === false))) return;
        const missing = requested ? [requested] : automaticGroups.filter(platform => {
            if (attemptedGroups.get(user.id)?.has(platform)) return false;
            const channel = config.channels.find(item => item.id === channelIdForPlatform(platform));
            return !channel?.apiKey.trim() || Boolean(channel.oneYes && channel.oneYes.accountId !== user.id);
        });
        if (missing.length) await get().configure(missing);
    },
    configure: async (scope) => {
        const user = get().user;
        if (!user || get().busy || get().requires_2fa) return;
        const snapshot = useConfigStore.getState().config;
        const attempts = attemptedGroups.get(user.id) || new Set<AutomaticGroup>();
        for (const platform of scope || automaticGroups) attempts.add(platform);
        attemptedGroups.set(user.id, attempts);
        set({ busy: true, error: "", configuring: scope || [], ...(!scope ? { report: [] } : {}) });

        // Merge only the requested slots, and never overwrite a key edited while discovery was pending.
        const applyGroups = (groups: readonly AutomaticGroup[], result?: Awaited<ReturnType<typeof configureOneYes>>, failure?: string) => {
            if (get().user?.id !== user.id) return;
            const { config, replaceConfig } = useConfigStore.getState();
            const report: Diagnosis[] = [];
            const channels = [...config.channels];
            let updated = false, audio = false;
            for (const platform of groups) {
                const id = channelIdForPlatform(platform);
                const index = channels.findIndex(item => item.id === id);
                const original = snapshot.channels.find(item => item.id === id);
                const current = channels[index];
                if (current?.apiKey !== original?.apiKey || current?.oneYes?.keyId !== original?.oneYes?.keyId
                    || current?.oneYes?.accountId !== original?.oneYes?.accountId || current?.oneYes?.groupId !== original?.oneYes?.groupId) continue;
                const issue = result?.issues.find(item => item.id === id);
                const channel = !issue && result?.config.channels.find(item => item.id === id);
                if (!channel) {
                    report.push(issue || { id, name: platform, status: "error", code: "setupFailed", detail: groupSetupFailure(platform, failure) });
                    continue;
                }
                if (index < 0) channels.push(channel);
                else channels[index] = channel;
                updated = true;
                if (id === AUDIO_CHANNEL_ID) audio = true;
                report.push({ id, name: platform, status: "ok", code: "ok" });
            }
            if (updated) {
                const audioModel = audio ? configureModelDefaults({ ...config, channels }, config).audioModel : config.audioModel;
                replaceConfig({ ...config, channels, audioModel });
            }
            set(state => ({ report: [...state.report.filter(item => !report.some(next => next.id === item.id)), ...report] }));
        };

        try {
            const result = await configureOneYes(snapshot, user, undefined, undefined, scope);
            if (get().user?.id !== user.id) return;
            if (scope) applyGroups(scope, result);
            else {
                if (result.configured) useConfigStore.getState().replaceConfig(result.config);
                const report = await diagnoseOneYes(useConfigStore.getState().config, user, undefined, fetchModelCatalog);
                if (get().user?.id === user.id) set({ report: [...report.filter(item => !result.issues.some(issue => issue.id === item.id)), ...result.issues] });
            }
        } catch (error) {
            const detail = error instanceof Error ? error.message : "";
            if (scope) applyGroups(scope, undefined, detail);
            else set({ error: detail || "配置失败" });
        }
        finally { set({ busy: false, configuring: [] }); }
    },
    diagnose: async () => {
        if (get().busy) return;
        set({ busy: true, error: "" });
        try {
            const { config } = useConfigStore.getState();
            const report = await diagnoseOneYes(config, get().user);
            // A missing slot has no key to diagnose. Retain the actionable setup error.
            const missing = get().report.filter(item => item.code === "setupFailed"
                && !config.channels.some(channel => channel.id === item.id && channel.apiKey.trim()));
            set({ report: [...report.filter(item => !missing.some(issue => issue.id === item.id)), ...missing] });
        }
        catch (error) { set({ error: error instanceof Error ? error.message : "诊断失败" }); }
        finally { set({ busy: false }); }
    },
}));
