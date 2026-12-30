import { useState } from "react";
import { App, Modal, Switch } from "antd";
import { ArrowDown, ArrowUp, Check, CircleAlert, ListOrdered, Plus, Search, Shuffle, Video, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { routeChoices, saveVideoRoute, useVideoRoutes, videoRouteIssue, videoRouteKey, videoRouteOrder, type VideoRoute, type VideoRouteInput } from "@/lib/video-routing";
import type { AiConfig } from "@/stores/use-config-store";

type Mode = "off" | VideoRoute["mode"];
const modes = [["off", Video], ["priority", ListOrdered], ["balanced", Shuffle]] as const;
const iconButton = "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-25";

type Props = {
    config: AiConfig;
    model: string;
    input: VideoRouteInput;
    routeKey: string;
    onClose: () => void;
};

export function VideoRoutingDialog({ config, model, input, routeKey, onClose }: Props) {
    const { t } = useTranslation();
    const { message } = App.useApp();
    const [original] = useState(() => useVideoRoutes.getState()[routeKey]);
    const [mode, setMode] = useState<Mode>(original?.mode || "off");
    const [order, setOrder] = useState(() => videoRouteOrder(original));
    const backup = order.filter((value): value is string => value !== null);
    const [failover, setFailover] = useState(original?.failover ?? false);
    const [query, setQuery] = useState("");
    const [saving, setSaving] = useState(false);
    const [primary, ...options] = routeChoices(config, model);
    const changed = !primary || routeKey !== videoRouteKey(config, model) || useVideoRoutes.getState()[routeKey] !== original;
    const active = mode !== "off";
    const auto = mode === "priority" || mode === "balanced" && failover;
    const keyword = query.trim().toLocaleLowerCase();
    const current = { ...config, model, videoModel: model };
    // Let people set the order before they write a prompt. Submission still validates the full text.
    const preview = input.prompt?.trim() ? input : { ...input, prompt: undefined };
    const primaryIssue = primary && videoRouteIssue(current, primary.value, preview);
    const available = options.map(option => ({ ...option, issue: videoRouteIssue(current, option.value, preview) }));
    const candidates = available.filter(option => !backup.includes(option.value) && (!keyword || option.label.toLocaleLowerCase().includes(keyword)))
        .sort((a, b) => Number(Boolean(a.issue)) - Number(Boolean(b.issue)));
    const selected = available.filter(item => backup.includes(item.value));
    const valid = selected.filter(item => !item.issue).length;
    const disabled = saving || changed || active && !selected.length;
    const move = (index: number, direction: -1 | 1) => {
        const next = [...order];
        [next[index], next[index + direction]] = [next[index + direction], next[index]];
        setOrder(next);
    };
    const save = async () => {
        if (disabled) return;
        setSaving(true);
        try {
            await saveVideoRoute(routeKey, mode === "off" ? null : { mode, backups: backup, primaryIndex: order.indexOf(null), failover: auto });
            onClose();
        } catch {
            setSaving(false);
            message.error(t("videoRouting.saveFailed"));
        }
    };
    return (
        <Modal open zIndex={1300} width={568} centered title={t("videoRouting.title")}
            onCancel={() => { if (!saving) onClose(); }} onOk={save} confirmLoading={saving}
            okText={t(!active && original ? "videoRouting.disable" : "videoRouting.save")}
            okButtonProps={{ disabled, className: "video-routing-save" }}
            cancelText={t("videoRouting.cancel")} cancelButtonProps={{ disabled: saving }}
            modalRender={content => (
                <div data-canvas-no-zoom data-video-routing onWheel={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}
                    onPointerDown={e => e.stopPropagation()} onClick={e => e.stopPropagation()}
                    onKeyDown={e => { if (e.key !== "Escape" && e.key !== "Tab") e.stopPropagation(); }}>{content}</div>
            )}>
            <div className="max-h-[calc(100dvh-168px)] space-y-3 overflow-y-auto overscroll-contain pr-1 text-foreground">
                <p className="m-0 text-xs leading-5 text-muted-foreground">{t("videoRouting.scope")}</p>
                <div role="group" aria-label={t("videoRouting.title")} className="grid grid-cols-3 gap-1 rounded-lg border border-border p-1">
                    {modes.map(([id, Icon]) => <button key={id} type="button" data-route-mode={id} disabled={saving}
                        aria-pressed={mode === id} onClick={() => setMode(id)}
                        className={cn("flex min-w-0 items-center justify-center gap-1.5 rounded-md px-1 py-1.5 text-[13px]! leading-5! transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                            mode === id ? "bg-accent font-semibold! text-accent-foreground!" : "text-muted-foreground! hover:text-foreground!")}>
                        <Icon aria-hidden size={15} className="shrink-0 max-[430px]:hidden" />{t("videoRouting." + id)}
                    </button>)}
                </div>
                <p className="m-0 text-xs leading-5 text-muted-foreground">{t("videoRouting." + mode + "Hint")}</p>
                {mode === "balanced" && <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <label htmlFor="video-auto-failover" className="cursor-pointer text-[13px] font-medium">{t("videoRouting.auto")}</label>
                    <Switch id="video-auto-failover" data-route-auto size="small" checked={failover} onChange={setFailover} disabled={saving} />
                    {failover && <span className="text-xs text-muted-foreground">{t("videoRouting.autoHint")}</span>}
                </div>}
                {active && <div data-route-cost role="note" className={cn("flex items-start gap-2 rounded-lg px-3 py-2 text-xs leading-5",
                    auto ? "bg-amber-500/10 text-amber-800 dark:text-amber-200" : "bg-muted/60 text-muted-foreground")}>
                    <CircleAlert size={14} aria-hidden className="mt-[3px] shrink-0" />
                    <span>{t(auto ? "videoRouting.risk" : "videoRouting.price")}</span>
                </div>}
                {changed && <p role="alert" className="m-0 text-xs text-destructive">{t("videoRouting.changed")}</p>}
                {primary && <section data-route-order>
                    {active && <div title={t("videoRouting.priorityTip")} className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">{t("videoRouting.order")}</span>
                        <span>{!backup.length ? t("videoRouting.required") : primaryIssue ? t("videoRouting.checkPrimary") : t("videoRouting.ready", { count: valid + 1 })}</span>
                    </div>}
                    <div className="divide-y divide-border/70 rounded-lg border border-border">
                        {(active ? order : [null]).map((value, index) => {
                            const item = value === null ? primary : selected.find(choice => choice.value === value);
                            const name = item?.name || t("videoRouting.removed");
                            const issue = value === null ? primaryIssue : selected.find(choice => choice.value === value)?.issue;
                            return <div data-route-order-item key={value || primary.value} className="flex items-center gap-2 px-2 py-2">
                                {active && <span className="w-5 shrink-0 text-center text-xs tabular-nums text-muted-foreground">{index + 1}</span>}
                                <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-baseline gap-x-2 text-[13px] font-medium leading-5 [overflow-wrap:anywhere]">
                                        {name}
                                        {value === null && <span className="inline-flex items-center gap-1 text-xs font-normal text-muted-foreground"><Check size={12} aria-hidden />{t("videoRouting.primary")}</span>}
                                    </div>
                                    {item?.information && <div className="text-xs leading-[18px] text-muted-foreground [overflow-wrap:anywhere]">{item.information}</div>}
                                    {issue && <div className="mt-0.5 text-xs leading-[18px] text-amber-800 dark:text-amber-200">{value === null ? issue : t("videoRouting.skip") + " · " + issue}</div>}
                                </div>
                                {active && <div className="flex shrink-0">
                                        <button type="button" data-route-up aria-label={t("videoRouting.up", { name })} disabled={saving || index === 0} onClick={() => move(index, -1)} className={iconButton}><ArrowUp size={15} /></button>
                                        <button type="button" data-route-down aria-label={t("videoRouting.down", { name })} disabled={saving || index === order.length - 1} onClick={() => move(index, 1)} className={iconButton}><ArrowDown size={15} /></button>
                                        {value !== null ? <button type="button" data-route-remove aria-label={t("videoRouting.remove", { name })} disabled={saving}
                                            onClick={() => setOrder(list => list.filter(id => id !== value))} className={iconButton}><X size={15} /></button>
                                            : <span aria-hidden className="size-7" />}
                                    </div>}
                            </div>;
                        })}
                    </div>
                    {active && !!backup.length && !primaryIssue && !valid && <p className="m-0 mt-1.5 text-xs leading-5 text-muted-foreground">{t("videoRouting.noCompatible")}</p>}
                </section>}
                {active && <section>
                    <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-medium">{t("videoRouting.choose")}</span>
                        <label className="flex min-w-0 items-center gap-1.5 rounded-md border border-border px-2 focus-within:border-ring">
                            <Search size={13} className="shrink-0 text-muted-foreground" aria-hidden />
                            <input type="search" data-route-search className="h-7 w-36 min-w-0 bg-transparent text-xs! outline-none" placeholder={t("videoRouting.find")} aria-label={t("videoRouting.find")} value={query} onChange={e => setQuery(e.target.value)} />
                        </label>
                    </div>
                    <div className="max-h-[clamp(122px,calc(100dvh-625px),228px)] divide-y divide-border/60 overflow-y-auto overscroll-contain rounded-lg border border-border">
                        {candidates.map(item => <button key={item.value} type="button" data-route-add aria-label={t("videoRouting.add", { name: item.name })} disabled={saving}
                            onClick={() => setOrder(list => list.includes(item.value) ? list : [...list, item.value])}
                            className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                                <span className="block text-[13px] font-medium leading-5">{item.name}</span>
                                <span className="block text-xs leading-[18px] text-muted-foreground">{item.information}</span>
                                {item.issue && <span data-route-skip className="block text-xs leading-[18px] text-amber-800 dark:text-amber-200">{t("videoRouting.skip")} · {item.issue}</span>}
                            </span>
                            <Plus size={16} aria-hidden className="mr-1 shrink-0" />
                        </button>)}
                        {!candidates.length && <div className="py-5 text-center text-xs text-muted-foreground">{t(keyword ? "videoRouting.noneFound" : "videoRouting.empty")}</div>}
                    </div>
                </section>}
            </div>
        </Modal>
    );
}
