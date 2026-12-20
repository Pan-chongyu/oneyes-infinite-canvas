import { Alert, Button, Progress, Spin } from "antd";
import type { TFunction } from "i18next";
import { Database, HardDrive, Layers3, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import { readLocalStorageUsage, type LocalStorageUsage } from "@/services/local-storage-usage";
import { copyExistingOriginals, imageOriginals, mediaOriginals, workspace, type LibraryStats } from "@/services/desktop-library";
import { flushCanvasStorage, readSavedCanvasProjects } from "@/stores/canvas/use-canvas-store";

const storeLabelKeys: Record<string, string> = {
    app_state: "appState",
    image_files: "images",
    image_previews: "imagePreviews",
    media_files: "media",
    image_generation_logs: "imageLogs",
    video_generation_logs: "videoLogs",
    model_call_stats: "modelCalls",
    agent_chat_messages: "agentMessages",
    creation_sessions: "creationSessions",
    prompt_cache: "promptCache",
};

function DesktopLibrary({ active }: { active: boolean }) {
    const { t } = useTranslation();
    const [stats, setStats] = useState<LibraryStats>();
    const [remaining, setRemaining] = useState(0);
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState("");
    const [failed, setFailed] = useState(false);
    const refresh = useCallback(async () => {
        const db = workspace();
        if (!db) return;
        const [usage, images, media] = await Promise.all([db.call("stats"), imageOriginals.unmigrated(), mediaOriginals.unmigrated()]);
        setStats(usage);
        setRemaining(images.length + media.length);
    }, []);
    useEffect(() => {
        if (active) void refresh().catch(() => { setFailed(true); setNotice(t("config.localStorage.libraryError")); });
    }, [active, refresh, t]);
    async function run(action: "copy" | "export") {
        setBusy(true);
        setNotice("");
        setFailed(false);
        try {
            await flushCanvasStorage();
            if (action === "copy") {
                await copyExistingOriginals((done, total) => setNotice(t("config.localStorage.copyProgress", { done, total })));
                setNotice(t("config.localStorage.copied"));
            } else {
                const projects = await readSavedCanvasProjects();
                if (!projects.length) { setNotice(t("config.localStorage.emptyLibrary")); return; }
                const { exportCanvasProjects } = await import("@/lib/canvas/canvas-export");
                if (!await exportCanvasProjects(projects, "OneYes Canvas", true)) return;
                setNotice(t("config.localStorage.exported"));
            }
            await refresh();
        } catch {
            setFailed(true);
            setNotice(t(action === "export" ? "config.localStorage.exportError" : "config.localStorage.libraryError"));
        } finally { setBusy(false); }
    }
    return <section data-desktop-library className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
        <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-semibold"><HardDrive className="size-4" />{t("config.localStorage.library")}</div>
            <div className="flex flex-wrap gap-2">
                <Button onClick={() => void run("export")} disabled={busy}>{t("config.localStorage.exportCopy")}</Button>
                {remaining > 0 && <Button type="primary" onClick={() => void run("copy")} disabled={busy}>{t("config.localStorage.copyOld", { count: remaining })}</Button>}
            </div>
        </div>
        {stats && <div className="mt-3 text-sm tabular-nums">{t("config.localStorage.libraryUsage", { projects: stats.projects, files: stats.files, size: formatStorageBytes(stats.bytes) })}</div>}
        <p className="mb-0 mt-2 text-xs leading-5 text-muted-foreground">{t("config.localStorage.libraryHint")}</p>
        {notice && <p role={failed ? "alert" : "status"} className={`mb-0 mt-2 text-xs ${failed ? "text-red-500" : "text-muted-foreground"}`}>{notice}</p>}
    </section>;
}

export function ConfigLocalStorage({ active }: { active: boolean }) {
    const { t } = useTranslation();
    const [usage, setUsage] = useState<LocalStorageUsage | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");

    const refresh = useCallback(async () => {
        setLoading(true);
        setError("");
        try {
            setUsage(await readLocalStorageUsage());
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : t("config.localStorage.readFailed"));
        } finally {
            setLoading(false);
        }
    }, [t]);

    useEffect(() => {
        if (active && !usage) void refresh();
    }, [active, refresh, usage]);

    const indexedDbBytes = usage?.contentBytes ?? 0;
    const percent = usage?.quota ? Math.min(100, (usage.usage / usage.quota) * 100) : 0;

    return (
        <div className="space-y-3">
            {workspace() && <DesktopLibrary active={active} />}
            <section className="rounded-lg border border-stone-200 p-4 dark:border-stone-800">
                <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                        <div className="flex items-center gap-2 text-sm font-semibold">
                            <Database className="size-4" />
                            {t("config.localStorage.title")}
                        </div>
                        <div className="mt-1 text-xs text-stone-500">{t("config.localStorage.description")}</div>
                    </div>
                    <Button icon={<RefreshCw className="size-4" />} loading={loading} onClick={() => void refresh()}>
                        {t("config.localStorage.refresh")}
                    </Button>
                </div>
                {error ? <Alert className="mt-4" type="error" showIcon message={t("config.localStorage.readFailed")} description={error} /> : null}
                {!usage && loading ? (
                    <div className="flex min-h-48 items-center justify-center"><Spin /></div>
                ) : usage ? (
                    <>
                        <div className="mt-4 grid gap-3 sm:grid-cols-3">
                            <StorageMetric icon={<Database className="size-4" />} label={t("config.localStorage.indexedDbUsage")} value={formatStorageBytes(indexedDbBytes)} hint={t("config.localStorage.contentEstimate")} />
                            <StorageMetric icon={<HardDrive className="size-4" />} label={t("config.localStorage.siteUsage")} value={formatStorageBytes(usage.usage)} hint={t("config.localStorage.siteUsageHint")} />
                            <StorageMetric icon={<Layers3 className="size-4" />} label={t("config.localStorage.quota")} value={formatStorageBytes(usage.quota)} hint={usage.quota ? t("config.localStorage.quotaHint") : t("config.localStorage.quotaUnavailable")} />
                        </div>
                        {usage.quota ? (
                            <div className="mt-4">
                                <div className="mb-1 flex justify-between text-xs text-stone-500">
                                    <span>{t("config.localStorage.quotaProgress")}</span>
                                    <span className="tabular-nums">{percent.toFixed(2)}%</span>
                                </div>
                                <Progress percent={percent} showInfo={false} />
                            </div>
                        ) : null}
                    </>
                ) : null}
            </section>
            {usage?.databases.map((database) => (
                <section key={database.name} className="overflow-hidden rounded-lg border border-stone-200 dark:border-stone-800">
                    <div className="flex items-center justify-between gap-3 border-b border-stone-200 px-4 py-3 dark:border-stone-800">
                        <div className="min-w-0">
                            <div className="truncate text-sm font-semibold">{t("config.localStorage.mainDatabase")}</div>
                            <div className="mt-0.5 truncate font-mono text-[11px] text-stone-500">{database.name} · v{database.version}</div>
                        </div>
                        <div className="shrink-0 text-sm font-medium tabular-nums">{formatStorageBytes(database.bytes)}</div>
                    </div>
                    <div className="divide-y divide-stone-200 dark:divide-stone-800">
                        {database.stores.map((store) => (
                            <div key={store.name} className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-4 px-4 py-3 text-sm">
                                <div className="min-w-0">
                                    <div className="truncate font-medium">{storeLabel(store.name, t)}</div>
                                    <div className="mt-0.5 truncate font-mono text-[11px] text-stone-500">{store.name}</div>
                                </div>
                                <div className="text-right text-xs text-stone-500 tabular-nums">{t("config.localStorage.records", { count: store.records })}</div>
                                <div className="w-20 text-right font-medium tabular-nums">{formatStorageBytes(store.bytes)}</div>
                            </div>
                        ))}
                    </div>
                </section>
            ))}
        </div>
    );
}

function StorageMetric({ icon, label, value, hint }: { icon: ReactNode; label: string; value: string; hint: string }) {
    return (
        <div className="rounded-lg bg-stone-100/70 p-3 dark:bg-stone-900/70">
            <div className="flex items-center gap-2 text-xs text-stone-500">{icon}{label}</div>
            <div className="mt-2 text-xl font-semibold tabular-nums">{value}</div>
            <div className="mt-1 text-[11px] text-stone-500">{hint}</div>
        </div>
    );
}

function storeLabel(name: string, t: TFunction) {
    const key = storeLabelKeys[name];
    return key ? t(`config.localStorage.stores.${key}`) : name;
}

function formatStorageBytes(bytes: number | null) {
    if (bytes === null) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
