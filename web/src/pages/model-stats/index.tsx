import { App, Button, Empty, Modal, Segmented, Select, Table, theme } from "antd";
import type { TableColumnsType } from "antd";
import { ArrowUpRight, BarChart3, Clock3, Download, Gauge, Layers3 } from "lucide-react";
import { saveAs } from "file-saver";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { loadModelCalls, modelCallKinds, modelCallStates, useModelCallStore, type ModelCall, type ModelCallState } from "@/services/model-call-stats";
import { useVideoRecoveryStore } from "@/services/video-recovery";
import { callDuration, filterModelCalls, groupModelCalls, modelCallsCsv, modelUsageTotal, nativeVideoModelCall, summarizeModelCalls, type CallFilters } from "./analytics";

type View = "records" | "daily" | "models";
type Group = ReturnType<typeof groupModelCalls>[number];
const periods = ["today", "week", "month", "all"] as const;
const initialFilters: CallFilters = { period: "week", kind: "all", state: "all", model: null };

export default function ModelStatsPage() {
    const { t, i18n } = useTranslation();
    const { message } = App.useApp();
    const { token } = theme.useToken();
    const local = useModelCallStore(state => state.calls);
    const storageError = useModelCallStore(state => state.error);
    const jobs = useVideoRecoveryStore(state => state.jobs);
    const [loading, setLoading] = useState(true);
    const [filters, setFilters] = useState(initialFilters);
    const [view, setView] = useState<View>("records");
    const [page, setPage] = useState(1);
    const [detailId, setDetailId] = useState<string>();

    useEffect(() => {
        let mounted = true;
        void loadModelCalls().finally(() => { if (mounted) setLoading(false); });
        return () => { mounted = false; };
    }, []);

    const calls = useMemo(() => [...Object.values(local), ...jobs.flatMap(job => nativeVideoModelCall(job) ?? [])]
        .sort((a, b) => b.startedAt - a.startedAt), [local, jobs]);
    const models = useMemo(() => [...new Set(calls.map(call => call.model))].sort((a, b) => a.localeCompare(b)), [calls]);
    const current = useMemo(() => filterModelCalls(calls, filters), [calls, filters]);
    const summary = useMemo(() => summarizeModelCalls(current), [current]);
    const grouped = useMemo(() => view === "records" ? [] : groupModelCalls(current, view === "daily" ? "day" : "model"), [current, view]);
    const maxCount = grouped.reduce((max, item) => Math.max(max, item.count), 1);
    const detail = detailId ? calls.find(call => call.id === detailId) : undefined;
    const locale = i18n.resolvedLanguage;
    const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
    const date = new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const count = (value: number | undefined) => value === undefined ? "—" : number.format(value);
    const rate = (value: number | undefined) => value === undefined ? "—" : percent.format(value);
    const duration = (value: number | undefined) => value === undefined ? "—" : value < 1000
        ? t("modelStats.ms", { value: number.format(Math.round(value)) }) : t("modelStats.seconds", { value: number.format(value / 1000) });

    function changeFilter<K extends keyof CallFilters>(key: K, value: CallFilters[K]) {
        setFilters(previous => ({ ...previous, [key]: value }));
        setPage(1);
    }

    function stateLabel(state: ModelCallState) { return t("modelStats.states." + state); }

    function exportCurrent() {
        const headings = ["time", "model", "type", "result", "elapsedMs", "http", "input", "output", "tokens"].map(key => t("modelStats." + key));
        const rows = current.map(call => [
            date.format(call.startedAt), call.model, t("modelStats.kinds." + call.kind), stateLabel(call.state), callDuration(call),
            call.httpStatus, call.usage?.input, call.usage?.output, modelUsageTotal(call.usage),
        ]);
        saveAs(new Blob([modelCallsCsv([headings, ...rows])], { type: "text/csv;charset=utf-8" }), "OneYes-Canvas-model-calls.csv");
        void message.success(t("modelStats.exported", { count: rows.length }));
    }

    const stateColors: Partial<Record<ModelCallState, string>> = {
        success: token.colorSuccessText, failed: token.colorErrorText, unknown: token.colorWarningText, pending: token.colorInfoText,
    };
    const recordColumns: TableColumnsType<ModelCall> = [
        { title: t("modelStats.model"), key: "model", render: (_, call) => (
            <button type="button" className="group flex min-w-0 max-w-full cursor-pointer items-center gap-2 rounded text-left outline-offset-2 focus-visible:outline focus-visible:outline-ring" onClick={() => setDetailId(call.id)}>
                <span className="min-w-0">
                    <span className="block break-words font-medium [overflow-wrap:anywhere]">{call.model || t("modelStats.unnamed")}</span>
                    <span className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
                        <span>{t("modelStats.kinds." + call.kind)}</span>
                        <time className="lg:hidden" dateTime={new Date(call.startedAt).toISOString()}>{date.format(call.startedAt)}</time>
                    </span>
                </span>
                <ArrowUpRight aria-hidden size={13} className="shrink-0 text-muted-foreground transition-colors group-hover:text-foreground motion-reduce:transition-none" />
            </button>
        ) },
        { title: t("modelStats.result"), key: "state", width: 110, render: (_, call) => (
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap" style={{ color: stateColors[call.state] || token.colorTextSecondary }}>
                <span aria-hidden className="size-1.5 rounded-full bg-current" />{stateLabel(call.state)}
            </span>
        ) },
        { title: t("modelStats.elapsed"), key: "elapsed", width: 108, responsive: ["lg"], render: (_, call) => duration(callDuration(call)) },
        { title: t("modelStats.tokens"), key: "token", width: 120, responsive: ["lg"], align: "right", render: (_, call) => count(modelUsageTotal(call.usage)) },
        { title: t("modelStats.time"), key: "time", width: 183, responsive: ["lg"], render: (_, call) => <time dateTime={new Date(call.startedAt).toISOString()}>{date.format(call.startedAt)}</time> },
    ];
    const groupColumns: TableColumnsType<Group> = [
        { title: t(view === "daily" ? "modelStats.date" : "modelStats.model"), dataIndex: "group", render: (value: string) => <span className="font-medium [overflow-wrap:anywhere]">{value || t("modelStats.unnamed")}</span> },
        { title: t("modelStats.calls"), key: "count", width: "26%", render: (_, group) => (
            <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-6 text-right">{count(group.count)}</span>
                <span aria-hidden className="hidden h-1.5 flex-1 overflow-hidden rounded-full bg-border sm:block">
                    <span className="block h-full rounded-full bg-foreground/50" style={{ width: (group.count / maxCount) * 100 + "%" }} />
                </span>
            </div>
        ) },
        { title: t("modelStats.successRate"), key: "rate", width: 98, render: (_, group) => rate(group.rate) },
        { title: t("modelStats.average"), key: "average", width: 102, responsive: ["lg"], render: (_, group) => duration(group.average) },
        { title: t("modelStats.tokens"), key: "tokens", width: 115, responsive: ["lg"], align: "right", render: (_, group) => count(group.tokens) },
    ];
    const empty = <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t(calls.length ? "modelStats.noMatches" : "modelStats.empty")} />;
    const pagination = { current: page, onChange: setPage, pageSize: 15, hideOnSinglePage: true, showSizeChanger: false };
    const details = detail ? [
        ["time", date.format(detail.startedAt)], ["type", t("modelStats.kinds." + detail.kind)], ["result", stateLabel(detail.state)],
        ["elapsed", duration(callDuration(detail))], ["http", count(detail.httpStatus)], ["input", count(detail.usage?.input)],
        ["output", count(detail.usage?.output)], ["tokens", count(modelUsageTotal(detail.usage))],
    ] : [];

    return (
        <main className="h-full overflow-auto bg-background" aria-labelledby="model-stats-heading">
            <div className="mx-auto max-w-[1184px] space-y-5 p-4 pb-16 sm:p-6 sm:pb-16 lg:p-8 lg:pb-16">
                <header className="flex flex-wrap items-end justify-between gap-3">
                    <div>
                        <h1 id="model-stats-heading" className="text-xl font-semibold tracking-tight sm:text-2xl">{t("modelStats.title")}</h1>
                        <p className="mt-1 text-sm text-muted-foreground">{t("modelStats.description")}</p>
                    </div>
                    <Button icon={<Download size={15} />} disabled={!current.length || loading} onClick={exportCurrent}>{t("modelStats.export")}</Button>
                </header>
                <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border lg:grid-cols-4" role="group" aria-label={t("modelStats.summary")}>
                    {([
                        { icon: BarChart3, label: "calls", value: count(summary.count), note: t("modelStats.outcomes", { success: count(summary.success), failed: count(summary.failed), pending: count(summary.pending) }) },
                        { icon: Gauge, label: "successRate", value: rate(summary.rate), note: t("modelStats.successRatio") },
                        { icon: Clock3, label: "average", value: duration(summary.average), note: t("modelStats.p95", { value: duration(summary.p95) }) },
                        { icon: Layers3, label: "tokens", value: count(summary.tokens), note: t("modelStats.reported", { count: summary.tokenRecords }) },
                    ]).map(({ icon: Icon, label, value, note }) => (
                        <section key={label} className="min-w-0 bg-card px-3 py-4 sm:px-4">
                            <h2 className="flex items-center gap-1.5 text-xs text-muted-foreground"><Icon aria-hidden size={14} />{t("modelStats." + label)}</h2>
                            <p className="mt-2 truncate text-[clamp(16px,3vw,26px)] font-semibold leading-tight tabular-nums" title={value}>{loading ? "—" : value}</p>
                            <p className="mt-1 text-xs text-muted-foreground">{loading ? "\u00a0" : note}</p>
                        </section>
                    ))}
                </div>
                <section className="min-w-0 overflow-hidden rounded-xl border border-border bg-card" aria-label={t("modelStats.records")}>
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border p-3">
                        <Segmented<View> aria-label={t("modelStats.view")} value={view} onChange={next => { setView(next); setPage(1); }}
                            options={(["records", "daily", "models"] as const).map(value => ({ value, label: t("modelStats." + value) }))} />
                        <span className="text-xs text-muted-foreground" role="status">{t("modelStats.filteredCount", { count: current.length })}</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 border-b border-border px-3 py-3 sm:flex sm:flex-wrap sm:items-center">
                        <Select aria-label={t("modelStats.period")} className="min-w-0 sm:min-w-[110px]" value={filters.period}
                            options={periods.map(value => ({ value, label: t("modelStats.periods." + value) }))} onChange={value => changeFilter("period", value)} />
                        <Select aria-label={t("modelStats.type")} className="min-w-0 sm:min-w-[110px]" value={filters.kind}
                            options={["all" as const, ...modelCallKinds].map(value => ({ value, label: t("modelStats.kinds." + value) }))} onChange={value => changeFilter("kind", value)} />
                        <Select aria-label={t("modelStats.result")} className="min-w-0 sm:min-w-[112px]" value={filters.state}
                            options={["all" as const, ...modelCallStates].map(value => ({ value, label: t("modelStats.states." + value) }))} onChange={value => changeFilter("state", value)} />
                        <Select aria-label={t("modelStats.model")} showSearch={{ optionFilterProp: "label" }} allowClear className="min-w-0 sm:w-[210px]" value={filters.model ?? undefined}
                            placeholder={t("modelStats.allModels")} options={models.map(value => ({ value, label: value || t("modelStats.unnamed") }))} onChange={value => changeFilter("model", value ?? null)} />
                    </div>
                    {storageError ? <p role="status" className="border-b border-border px-3 py-2 text-sm text-muted-foreground">{t("modelStats.storageError")}</p> : null}
                    <div className="p-1 tabular-nums sm:p-2">
                        {view === "records"
                            ? <Table<ModelCall> size="small" rowKey="id" columns={recordColumns} dataSource={current} loading={loading} pagination={pagination} locale={{ emptyText: empty }} />
                            : <Table<Group> size="small" rowKey="group" columns={groupColumns} dataSource={grouped} loading={loading} pagination={pagination} locale={{ emptyText: empty }} />}
                    </div>
                </section>
            </div>
            <Modal title={detail?.model || t("modelStats.detail")} open={Boolean(detail)} onCancel={() => setDetailId(undefined)}
                footer={<Button onClick={() => setDetailId(undefined)}>{t("modelStats.close")}</Button>} width={490}>
                {detail ? <>
                    <dl className="my-4 grid grid-cols-2 gap-x-4 gap-y-3">
                        {details.map(([label, value]) => <div key={label}><dt className="text-xs text-muted-foreground">{t("modelStats." + label)}</dt><dd className="mt-1 font-medium tabular-nums">{value}</dd></div>)}
                    </dl>
                    {(detail.state === "failed" || detail.state === "unknown") && (
                        <p className="rounded-lg border border-border bg-secondary/50 p-3 text-sm">
                            {t(detail.state === "unknown" ? "modelStats.checkOutcome"
                                : detail.httpStatus === 401 || detail.httpStatus === 403 ? "modelStats.checkAccess"
                                : detail.httpStatus === 429 ? "modelStats.rateLimit" : "modelStats.checkTask")}
                        </p>
                    )}
                </> : null}
            </Modal>
        </main>
    );
}
