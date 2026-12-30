import { useEffect, useId, useMemo, useState } from "react";
import { Cpu, ListOrdered, Search, Shuffle } from "lucide-react";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { isModelUnavailable, modelOptionLabel, modelOptionName, normalizeModelOptionValue, selectableModelsByCapability, type AiConfig, type ModelCapability } from "@/stores/use-config-store";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { getVideoModelInfo, modelPickerOptions } from "@/lib/video-model-info";
import { videoReferenceFileLimit } from "@/lib/video-material-policy";
import { readVideoRoute, useVideoRoutes, videoRouteKey, type VideoRouteInput } from "@/lib/video-routing";
import { VideoRoutingDialog } from "./video-routing-dialog";
import { splitModelInformation } from '@/lib/model-information';
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { videoModelMetadata } from '@/lib/video-model-status';
import { VideoModelStatus } from './video-model-status';
import { audioOperation, audioText } from "@/lib/oneyes-audio";
import { isGenerationAudioAvailable } from "@/lib/canvas/node-generation-config";
import { audioModelInformation, useAudioPrices } from "@/services/api/audio-prices";

type ModelPickerProps = {
    config: AiConfig;
    value?: string;
    onChange: (model: string) => void;
    capability?: ModelCapability;
    className?: string;
    fullWidth?: boolean;
    layout?: "compact" | "detailed";
    placeholder?: string;
    onMissingConfig?: () => void;
    excludeTranscription?: boolean;
    disabled?: boolean;
    /** Only explicit new-video surfaces offer paid dispatch preferences. */
    videoInput?: VideoRouteInput;
};

type ModelOption = ReturnType<typeof modelPickerOptions>[number];
type ModelFamily = { name: string; pattern: RegExp; icon?: string };

// These are public model families. Labels never come from channels or group metadata.
const modelFamilies: ModelFamily[] = [
    { name: "OpenAI", pattern: /^(?:gpt|chatgpt|openai|codex|dall[-_ ]?e|sora|whisper|o[134])(?:[-_.\s(（]|$)/i, icon: "/icons/openai.svg" },
    { name: "Gemini", pattern: /^(?:gemini|imagen|nano[-_ ]banana)(?:[-_.\s(（]|$)/i, icon: "/icons/gemini.svg" },
    { name: "Claude", pattern: /^(?:claude|anthropic)(?:[-_.\s(（]|$)/i, icon: "/icons/claude.svg" },
    { name: "DeepSeek", pattern: /^deepseek(?:[-_.\s(（]|$)/i, icon: "/icons/deepseek.svg" },
    { name: "Grok", pattern: /^grok(?:[-_.\s(（]|$)/i, icon: "/icons/grok.svg" },
    { name: "GLM", pattern: /^glm(?:[-_.\d]|$)/i, icon: "/icons/glm.svg" },
    { name: "Seedance", pattern: /^(?:doubao-)?seedance(?:[-_.\s]|$)|^sd(?:[-_ ]?2(?:[.\-_ ]|$)|-特价$)/i },
    { name: "Seedream", pattern: /^(?:doubao-)?seedream(?:[-_.\s]|$)/i },
    { name: "Veo", pattern: /^veo(?:[-_.\d]|$)/i },
    { name: "Kling", pattern: /^(?:kling(?:[-_.\d]|$)|可灵)/i },
    { name: "Magi", pattern: /^(?:fast-video-)?magi(?:[-_.\d]|$)/i },
    { name: "Wan", pattern: /^(?:(?:happy)?wan(?:[-_.\d]|$)|通义万相)/i },
    { name: "MiniMax", pattern: /^(?:minimax|hailuo)(?:[-_.\d]|$)/i },
    { name: "Qwen", pattern: /^qwen(?:[-_.\d]|$)/i },
    { name: "FLUX", pattern: /^flux(?:[-_.\d]|$)/i },
    { name: "Stable Diffusion", pattern: /^(?:stable-diffusion|sdxl)(?:[-_.\s]|$)/i },
    { name: "JEV", pattern: /^jev(?:[-_.\s]|$)/i },
];

function modelFamily(name: string) {
    const id = splitModelInformation(name).name.split("/").at(-1)?.trim() || "";
    return modelFamilies.find(family => family.pattern.test(id));
}

const videoFilters = ["all", "image", "frames", "video", "audio", "upscale"] as const;
type VideoFilter = (typeof videoFilters)[number];

function matchesVideoFilter(filter: VideoFilter, info: ReturnType<typeof getVideoModelInfo>) {
    if (filter === "all") return true;
    if (!info) return false;
    if (info.parameters?.duration_follows_input) return filter === "upscale";
    if (filter === "upscale") return false;
    const kind = filter === "frames" ? "image" : filter;
    const max = info.referenceLimits[`${kind}s`];
    if (videoReferenceFileLimit(info, kind) === 0 || !max) return false;
    if (filter === "frames") return info.modes.includes("frames") && max >= 2 && info.parameters?.last_frame_supported !== false;
    return true;
}

export function ModelPicker({ config, value, onChange, capability, className, fullWidth = false, layout = "compact", placeholder, onMissingConfig, excludeTranscription, disabled, videoInput }: ModelPickerProps) {
    const { t, i18n: language } = useTranslation();
    const pickerId = useId();
    const [open, setOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [filter, setFilter] = useState<VideoFilter>("all");
    const [dialogKey, setDialogKey] = useState<string>();
    const [routeError, setRouteError] = useState<string>();
    const catalog = useVideoCatalogStore(state => state.catalog);
    const discoveryVersion = useModelCatalogStore(state => state.discoveryVersion);
    const prices = useAudioPrices(state => capability === "audio" ? state.prices : undefined);
    const options = useMemo(() => {
        const candidates = selectableModelsByCapability(config, capability).filter(model =>
            (capability !== "audio" || isGenerationAudioAvailable(config, model)) &&
            (!excludeTranscription || audioOperation(model) !== "transcription"));
        const choices = config.channelMode === "local" && !capability && value && !candidates.includes(value) ? [value, ...candidates] : candidates;
        return modelPickerOptions(config, choices, value, catalog).map(option => {
            const information = prices && audioModelInformation(option.value, prices, language.language);
            return information ? { ...option, information, label: `${option.name} · ${information}` } : option;
        });
    }, [excludeTranscription, capability, catalog, config, discoveryVersion, language.language, prices, value]);
    const current = value || "";
    const missingImage = capability === "image" && current && !options.some(option => option.value === normalizeModelOptionValue(current, config.channels));
    const unavailable = capability !== "image" && isModelUnavailable(config, current, capability);
    const canChoose = (model: string) => capability === "image" || !isModelUnavailable(config, model, capability);
    const detailed = layout === "detailed";
    const metadata = capability === 'video' ? videoModelMetadata(config, current, catalog) : undefined;
    const matched = options.find(option => option.value === current) || (!unavailable && metadata && options.find(option => option.canonical === metadata.id && option.value.split('::')[0] === current.split('::')[0]));
    const fallbackLabel = matched ? "" : modelOptionLabel(config, current);
    const selected = matched || {
        value: current,
        ...(capability === "video" ? splitModelInformation(fallbackLabel) : { name: fallbackLabel, information: "" }),
        label: fallbackLabel,
    };
    const currentLabel = current ? selected.label + (missingImage ? ` · ${t("settingsPanels.model.imageUnlisted")}` : unavailable ? ' · 暂不可用，请重新选择' : '') : '';
    const pickerPlaceholder = placeholder || t("settingsPanels.model.select");
    const otherLabel = t("settingsPanels.model.otherModels");
    const video = capability === "video";
    const routeKey = video && videoInput && !unavailable && metadata && !metadata.parameters?.duration_follows_input &&
        getVideoModelInfo(config, current, catalog) ? videoRouteKey(config, current) : undefined;
    const route = useVideoRoutes(state => routeKey ? state[routeKey] : undefined);
    useEffect(() => {
        if (dialogKey && (disabled || dialogKey !== routeKey)) setDialogKey(undefined);
    }, [disabled, dialogKey, routeKey]);
    const modeLabel = route ? t("videoRouting.badge", { mode: t("videoRouting." + route.mode), count: route.backups.length + 1 }) : undefined;
    useEffect(() => {
        if (!routeKey) return;
        let active = true;
        void readVideoRoute(routeKey).then(() => { if (active) setRouteError(undefined); }, () => { if (active) setRouteError(routeKey); });
        return () => { active = false; };
    }, [routeKey, open]);
    const byType = useMemo(() => {
        if (!video || !open) return;
        const models = options.map(option => ({ option, info: getVideoModelInfo(config, option.value, catalog) }));
        return new Map(videoFilters.map(id => [id, models.filter(model => matchesVideoFilter(id, model.info)).map(model => model.option)]));
    }, [open, video, config, catalog, options]);
    const activeFilter = byType?.get(filter)?.length ? filter : "all";
    const filtered = byType?.get(activeFilter) || options;
    const groups = useMemo(() => {
        const keyword = query.trim().toLocaleLowerCase();
        const classified = new Map<string, ModelOption[]>();
        const other: ModelOption[] = [];
        for (const option of filtered) {
            const family = modelFamily(option.name) || (option.canonical ? modelFamily(option.canonical) : undefined);
            const audio = audioOperation(option.value);
            const label = audio ? audioText("name") : family?.name ?? otherLabel;
            if (keyword && !option.label.toLocaleLowerCase().includes(keyword) && !label.toLocaleLowerCase().includes(keyword)) continue;
            if (!family && !audio) {
                other.push(option);
                continue;
            }
            const entries = classified.get(label);
            if (entries) entries.push(option);
            else classified.set(label, [option]);
        }
        if (other.length) classified.set(otherLabel, other);
        return [...classified];
    }, [filtered, otherLabel, query, language.language]);
    const hasDetails = Boolean(selected.information || (current && capability === "video"));

    useEffect(() => {
        if (!open) { setQuery(""); setFilter("all"); }
    }, [open]);

    useEffect(() => {
        const closeOtherPicker = (event: Event) => {
            if ((event as CustomEvent<string>).detail !== pickerId) setOpen(false);
        };
        window.addEventListener("model-picker-open", closeOtherPicker);
        return () => window.removeEventListener("model-picker-open", closeOtherPicker);
    }, [pickerId]);

    return (
        <>
        <Select
            open={open}
            disabled={disabled}
            value={selected.value}
            onOpenChange={(nextOpen) => {
                if (nextOpen && !options.length && config.channelMode === "local" && !config.channels.some(channel => channel.apiKey.trim())) onMissingConfig?.();
                if (nextOpen) { void useModelCatalogStore.getState().sync(); window.dispatchEvent(new CustomEvent("model-picker-open", { detail: pickerId })); }
                setOpen(nextOpen);
            }}
            onValueChange={value => { if (canChoose(value)) onChange(value); }}
        >
            <SelectTrigger
                className={cn(
                    "canvas-composer-model-picker h-8 w-fit max-w-full gap-2 rounded-full border border-input bg-transparent px-3 text-sm font-normal shadow-sm transition-colors",
                    fullWidth ? "w-full min-w-0 justify-start" : "min-w-[9rem] justify-start",
                    "data-[state=open]:border-ring data-[state=open]:ring-2 data-[state=open]:ring-ring/20",
                    detailed && "h-auto! min-h-12 gap-2.5 rounded-xl border-border bg-background/45 py-2.5 shadow-none hover:bg-accent/60 motion-reduce:transition-none dark:bg-background/45 dark:hover:bg-accent/60",
                    className,
                )}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                title={currentLabel || pickerPlaceholder}
                aria-label={currentLabel || pickerPlaceholder}
                aria-invalid={unavailable || undefined}
                style={!detailed && hasDetails ? { height: 'auto', minHeight: 44, paddingBlock: 5 } : undefined}
            >
                <ModelIcon model={current} />
                <span className={cn("canvas-model-picker-text min-w-0 flex-1 text-left leading-snug", detailed && "whitespace-normal [overflow-wrap:anywhere]")}>
                    <span data-model-name className={cn("block min-w-0", detailed ? "font-semibold leading-5" : "truncate")}>{current ? selected.name : pickerPlaceholder}</span>
                    {hasDetails && <span className={cn("mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground", detailed && "mt-1 leading-[18px]")}>
                        {selected.information && <span data-model-information className={cn("min-w-0", capability === "audio" ? "whitespace-normal" : !detailed && "truncate")}>{selected.information}</span>}
                        {current && video && <VideoModelStatus config={config} value={current} />}
                        {modeLabel && <span data-route-badge className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] font-medium text-foreground">
                            {route?.mode === "priority" ? <ListOrdered size={12} /> : <Shuffle size={12} />}{modeLabel}
                        </span>}
                    </span>}
                    {unavailable && capability !== 'video' && <span className="block text-xs text-destructive">暂不可用，请重新选择</span>}
                    {missingImage && <span className="block text-xs text-muted-foreground">{t("settingsPanels.model.imageUnlisted")}</span>}
                </span>
            </SelectTrigger>
            <SelectContent
                data-canvas-no-zoom
                scrollbar
                className={cn(
                    "z-[1200] flex max-h-[min(var(--radix-select-content-available-height),24rem)] w-96 max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-border/70 bg-popover p-1.5 shadow-xl motion-reduce:animate-none",
                    video && "w-[26rem] max-h-[min(var(--radix-select-content-available-height),30rem)]",
                    detailed && "w-[clamp(24rem,var(--radix-select-trigger-width),34rem)]",
                )}
                header={video && <div className="mb-1 shrink-0 space-y-1.5 border-b border-border/70 px-1 pb-2 pt-0.5" data-model-search
                    onKeyDown={event => {
                        if (event.key === "Escape") return;
                        event.stopPropagation();
                        if (event.key === "ArrowDown" || event.key === "Tab") {
                            event.preventDefault();
                            const fields = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("input,button:not(:disabled)"));
                            const next = fields.indexOf(event.target as HTMLElement) + (event.shiftKey ? -1 : 1);
                            const listbox = event.currentTarget.closest("[role=listbox]");
                            const first = listbox?.querySelector<HTMLElement>("[role=option]:not([data-disabled])");
                            (event.key === "Tab" && fields[next] || first || fields[0])?.focus();
                        }
                    }}>
                    <div className="flex min-w-0 items-center gap-1.5">
                        <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg bg-muted/60 px-2.5 focus-within:ring-1 focus-within:ring-ring">
                            <Search aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                            <input type="search" aria-label={t("videoRouting.searchLabel")} placeholder={t("videoRouting.search")} value={query}
                                onChange={event => {
                                    setQuery(event.target.value);
                                    event.currentTarget.closest("[role=listbox]")?.querySelector("[data-radix-select-viewport]")?.scrollTo(0, 0);
                                }}
                                className="h-full min-w-0 flex-1 bg-transparent text-[13px]! text-popover-foreground! outline-none placeholder:text-muted-foreground" />
                        </label>
                        {videoInput && <button data-route-configure type="button" disabled={!routeKey || route === undefined || disabled}
                            title={!routeKey ? t("videoRouting.unavailable") : routeError === routeKey ? t("videoRouting.loadError") : t("videoRouting.title")}
                            onClick={() => { if (routeKey) { setOpen(false); setDialogKey(routeKey); } }}
                            className={cn("flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs! font-medium! hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50", route && "bg-accent text-accent-foreground")}>
                            {route?.mode === "priority" ? <ListOrdered size={14} aria-hidden /> : <Shuffle size={14} aria-hidden />}
                            {modeLabel || t("videoRouting.configure")}
                        </button>}
                    </div>
                    {routeKey && routeError === routeKey && <p role="alert" className="m-0 text-xs text-destructive">{t("videoRouting.loadError")}</p>}
                    {byType && byType.size > 1 && <div role="toolbar" aria-label={t("videoRouting.filters")} className="flex flex-wrap items-center gap-0.5"
                        onKeyDown={event => {
                            if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
                            const items = Array.from(event.currentTarget.querySelectorAll("button"));
                            const index = items.indexOf(event.target as HTMLButtonElement);
                            items[(index + (event.key === "ArrowLeft" ? -1 : 1) + items.length) % items.length]?.focus();
                            event.preventDefault();
                        }}>
                        {videoFilters.map(id => !!byType.get(id)?.length && <button key={id} data-model-filter={id} type="button"
                            aria-pressed={activeFilter === id} onClick={event => {
                                setFilter(id);
                                event.currentTarget.closest("[role=listbox]")?.querySelector("[data-radix-select-viewport]")?.scrollTo(0, 0);
                            }}
                            className={cn("shrink-0 rounded-md px-2 py-1 text-xs! leading-4! outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                                activeFilter === id ? "bg-foreground font-medium! text-background!" : "text-muted-foreground! hover:bg-accent hover:text-foreground!")}>{t("videoRouting." + id)}</button>)}
                    </div>}
                </div>}
                onKeyDown={event => {
                    if (video && event.key === "Tab") {
                        event.preventDefault();
                        event.currentTarget.querySelector<HTMLInputElement>("[data-model-search] input")?.focus();
                    }
                }}
                position="popper"
                align="start"
                side="bottom"
                sideOffset={6}
                collisionPadding={12}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onWheel={event => {
                    const viewport = event.currentTarget.querySelector<HTMLElement>('[data-radix-select-viewport]');
                    if (viewport && !viewport.contains(event.target as Node)) viewport.scrollTop += event.deltaY;
                    event.stopPropagation();
                }}
            >
                {groups.length ? (
                    groups.map(([label, entries]) => (
                        <SelectGroup key={label} className="mt-1.5 min-w-0 border-t border-border/60 px-0 pb-0 pt-1 first:mt-0 first:border-t-0 first:pt-0">
                            <div className="flex cursor-default select-none items-baseline gap-1.5 px-2.5 py-1 text-xs text-muted-foreground">
                                <SelectLabel className="p-0 text-xs font-semibold leading-4">{label}</SelectLabel>
                                {video && <span aria-hidden className="text-[11px] tabular-nums">{entries.length}</span>}
                            </div>
                            {entries.map(option => (
                                <SelectItem key={option.value} value={option.value} data-model-id={option.value} textValue={option.label} className={cn("my-0.5 cursor-pointer rounded-lg py-2.5 pl-2.5 pr-8 transition-colors data-[state=checked]:bg-accent/60 motion-reduce:transition-none [&>span:last-child]:min-w-0 [&>span:last-child]:w-full", video && "py-2")} title={option.label}
                                    onPointerUp={() => { if (option.value === selected.value && current !== option.value && canChoose(option.value)) onChange(option.value); }}
                                    onKeyDown={event => { if (['Enter', ' '].includes(event.key) && option.value === selected.value && current !== option.value && canChoose(option.value)) onChange(option.value); }}>
                                    <ModelLabel option={option} config={config} video={capability === 'video'} />
                                </SelectItem>
                            ))}
                        </SelectGroup>
                    ))
                ) : (
                    <SelectItem value="__empty__" disabled>
                        {query ? t("videoRouting.noneFound") : emptyModelLabel(config, capability)}
                    </SelectItem>
                )}
            </SelectContent>
        </Select>
        {dialogKey && videoInput && !disabled && <VideoRoutingDialog config={config} model={current} input={videoInput} routeKey={dialogKey} onClose={() => setDialogKey(undefined)} />}
        </>
    );
}

function emptyModelLabel(config: AiConfig, capability?: ModelCapability) {
    if (capability === "audio") return audioText("keyHint");
    if (capability === 'video' && config.channels.some(channel => channel.apiKey.trim())) return '暂无可用视频模型';
    const label = capability ? i18n.t(`settingsPanels.model.capabilities.${capability}`) : "";
    if (capability && config.models.length) return i18n.t("settingsPanels.model.assign", { capability: label });
    return config.models.length ? i18n.t("settingsPanels.model.noMatch", { capability: label }) : i18n.t("settingsPanels.model.addFirst");
}

function ModelLabel({ option, config, video }: { option: ModelOption; config: AiConfig; video: boolean }) {
    return (
        <span className="grid w-full min-w-0 grid-cols-[20px_minmax(0,1fr)_auto] gap-x-2 whitespace-normal text-left">
            <span className="col-start-1 row-span-2 row-start-1 pt-0.5"><ModelIcon model={option.value} /></span>
            <span data-model-name className={cn("row-start-1 min-w-0 text-[13px] font-medium leading-5 [overflow-wrap:anywhere]", video ? "col-start-2" : "col-span-2 col-start-2")}>{option.name}</span>
            {option.information && <span data-model-information className="col-span-2 col-start-2 row-start-2 mt-0.5 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">{option.information}</span>}
            {video && <VideoModelStatus config={config} value={option.value} menu />}
        </span>
    );
}

function ModelIcon({ model }: { model: string }) {
    const icon = modelFamily(modelOptionName(model))?.icon;
    return icon ? <img src={icon} alt="" className="size-4 shrink-0 dark:invert" /> : <Cpu className="size-4 shrink-0 opacity-70" />;
}
