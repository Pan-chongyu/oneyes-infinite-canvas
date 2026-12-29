import { useState } from "react";
import { App, Button, Checkbox, Input } from "antd";
import { CheckSquare, CircleAlert, History, LoaderCircle, Plus, Search, Trash2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { VideoTaskThumbnail } from "@/components/video-task-thumbnail";
import { videoResolutionLabel, videoSecondsLabel } from "@/components/video-settings-panel";
import { historyModel, unconfirmedVideo, type GenerationLog } from "../studio-history";
import { localPreviewUrl } from "../studio-references";

const filters = ["all", "pending", "success", "failed"] as const;
type Filter = typeof filters[number];

export function HistoryPanel({ logs, activeId, onNew, onPreview, onDelete, onClose, busy }: {
    logs: GenerationLog[];
    activeId?: string;
    onNew: () => void;
    onPreview: (id: string) => void;
    onDelete: (ids: string[]) => Promise<void>;
    busy: boolean;
    onClose?: () => void;
}) {
    const { t, i18n } = useTranslation();
    const { modal } = App.useApp();
    const [search, setSearch] = useState("");
    const [filter, setFilter] = useState<Filter>("all");
    const [managing, setManaging] = useState(false);
    const [selected, setSelected] = useState<string[]>([]);
    const query = search.trim().toLowerCase();
    const matching = logs.filter(log => !query || [log.prompt, log.title, historyModel(log.model)].some(text => text?.toLowerCase().includes(query)));
    const visible = matching.filter(log => filter === "all" || log.status === filter);
    const selectable = visible.filter(log => log.status !== "pending").map(log => log.id);
    const checked = selectable.filter(id => selected.includes(id));
    const allSelected = checked.length > 0 && checked.length === selectable.length;
    const label = (value: Filter) => t(`videoWorkbench.${value === "success" ? "saved" : value === "failed" ? "attention" : value}`);
    const toggle = (id: string) => setSelected(ids => ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id]);
    const remove = () => modal.confirm({
        title: t("workbench.deleteLogsConfirm", { count: checked.length }),
        content: t("videoWorkbench.keepFiles"), okText: t("common.delete"), cancelText: t("common.cancel"),
        okButtonProps: { danger: true },
        onOk: async () => { await onDelete(checked); setSelected([]); setManaging(false); },
    });

    return <div className="flex h-full min-w-0 flex-col" data-studio-history>
        <div className="flex items-center gap-1.5">
            <h2 className="m-0! flex-1 truncate text-base font-semibold">{t("workbench.logs")}
                {logs.length > 0 && <span className="ml-1.5 text-xs font-normal tabular-nums text-muted-foreground">{logs.length}</span>}
            </h2>
            {logs.length > 0 && <Button type="text" data-manage-history size="small" disabled={busy} onClick={() => { setManaging(!managing); setSelected([]); }}>
                {t(managing ? "videoWorkbench.done" : "videoWorkbench.manage")}
            </Button>}
            <Button size="small" icon={<Plus size={14} />} disabled={busy} onClick={onNew}>{t("workbench.new")}</Button>
            {onClose && <Button type="text" size="small" icon={<X size={16} />} aria-label={t("videoWorkbench.closeHistory")} onClick={onClose} />}
        </div>
        {!logs.length ? <div className="mt-10 px-3 text-center text-muted-foreground">
            <History className="mx-auto mb-3 size-7" strokeWidth={1.5} />
            <div className="text-sm text-foreground">{t("workbench.noLogs")}</div>
            <p className="mt-2! text-xs leading-5">{t("videoWorkbench.historyHint")}</p>
        </div> : <>
            <Input className="mt-4" size="middle" allowClear prefix={<Search className="mr-1 size-3.5 text-muted-foreground" />}
                aria-label={t("videoWorkbench.search")} placeholder={t("videoWorkbench.search")} value={search}
                onChange={event => { setSearch(event.target.value); setSelected([]); }} />
            <div className="mt-2 flex shrink-0 items-center justify-between gap-1 border-b">
                {filters.map(value => <button key={value} type="button" data-history-filter={value}
                    className="cursor-pointer border-b-2 border-transparent px-1 py-2 text-xs whitespace-nowrap text-muted-foreground hover:text-foreground aria-pressed:border-primary aria-pressed:font-semibold aria-pressed:text-foreground"
                    aria-pressed={filter === value} onClick={() => { setFilter(value); setSelected([]); }}>{label(value)}</button>)}
            </div>
            {managing && <div className="flex items-center justify-between gap-2 border-b py-2">
                <Button type="text" size="small" icon={<CheckSquare size={14} />} disabled={!selectable.length} onClick={() => setSelected(allSelected ? [] : selectable)}>
                    {t(allSelected ? "common.cancel" : "workbench.selectAll")}
                </Button>
                <Button size="small" data-delete-history danger icon={<Trash2 size={13}/>} disabled={!checked.length} onClick={remove}>{t("common.delete")} {checked.length || ""}</Button>
            </div>}
            <div className="thin-scrollbar -mx-1 min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain py-2">
                {!visible.length && <div className="pt-8 text-center text-sm text-muted-foreground">
                    <div>{t("videoWorkbench.noMatches")}</div>
                    <Button type="link" size="small" onClick={() => { setFilter("all"); setSearch(""); setSelected([]); }}>{t("videoWorkbench.clearSearch")}</Button>
                </div>}
                {visible.map(log => {
                    const active = activeId === log.id;
                    const title = log.prompt.trim() || historyModel(log.model) || t("workbench.untitled");
                    const source = localPreviewUrl(log.video?.url);
                    const pending = log.status === "pending";
                    const date = new Date(log.createdAt).toLocaleString(i18n.resolvedLanguage, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
                    return <div key={log.id} data-history-id={log.id} className={"flex min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 motion-safe:transition-colors " + (active ? "bg-muted" : "hover:bg-muted/55")}>
                        {managing ? <Checkbox aria-label={t("videoWorkbench.selectEntry", { title })} disabled={pending}
                            checked={checked.includes(log.id)} onChange={() => toggle(log.id)} /> :
                            (source || log.video?.storageKey) && <VideoTaskThumbnail key={log.video?.storageKey || source} source={source} storageKey={log.video?.storageKey} saved compact name={title} onPreview={() => onPreview(log.id)} />}
                        <button type="button" data-history-preview aria-current={active} aria-label={t("videoWorkbench.previewEntry", { title })}
                            className="min-w-0 flex-1 cursor-pointer rounded-md py-1 text-left" onClick={() => onPreview(log.id)}>
                            <span className="block truncate text-sm font-medium" title={title}>{title}</span>
                            <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
                                <span className="tabular-nums">{date}</span>
                                {log.status === "success" ? <span>{videoResolutionLabel(log.resolution)}{!log.sourceVideoUrl && " · " + videoSecondsLabel(log.seconds)}</span>
                                    : <span className={"flex items-center gap-1 " + (pending ? "" : "text-destructive")}>
                                        {pending ? <LoaderCircle className="size-3 motion-safe:animate-spin" /> : <CircleAlert size={12} />}{t(pending ? "videoWorkbench.pending" : unconfirmedVideo(log) ? "videoWorkbench.unknown" : "videoWorkbench.failed")}
                                    </span>}
                            </span>
                        </button>
                    </div>;
                })}
            </div>
        </>}
    </div>;
}
