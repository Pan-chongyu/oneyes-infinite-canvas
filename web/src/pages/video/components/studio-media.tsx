import { Button, Image } from "antd";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, AtSign, ChevronLeft, ChevronRight, CircleAlert, Image as ImageIcon, Music2, VideoIcon, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { VideoMaterialCheck } from "@/services/api/video-reference-check";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { formatBytes, formatDuration } from "@/lib/image-utils";
import { localPreviewUrl } from "../studio-references";

export type StudioItem = VideoMaterialCheck["checks"][number] & { mention: CanvasResourceReference; role?: string; included: boolean };
type Props = { items: StudioItem[]; selected?: StudioItem; onSelect: (item: StudioItem) => void; onInsert: (label: string) => void };

export function ReferenceStrip({ items, selected, onSelect, onInsert, onChange }: Props & {
    onChange: (item: StudioItem, offset: -1 | 0 | 1) => void;
}) {
    const { t } = useTranslation();
    const activeCard = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const card = activeCard.current, strip = card?.parentElement;
        if (!card || !strip) return;
        const { left, right } = card.getBoundingClientRect(), bounds = strip.getBoundingClientRect();
        if (left < bounds.left) strip.scrollLeft -= bounds.left - left;
        else if (right > bounds.right) strip.scrollLeft += right - bounds.right;
    }, [selected?.material.key]);
    return <>
        {items.map(item => {
            const { mention, issues, role, material, included } = item;
            const last = items.filter(entry => entry.material.kind === material.kind).length - 1;
            const active = selected?.material.key === material.key;
            const Icon = material.kind === "video" ? VideoIcon : material.kind === "audio" ? Music2 : ImageIcon;
            const label = mention.label;
            return <div ref={active ? activeCard : undefined} key={mention.id} data-studio-material={material.source.id} data-included={included} className="group w-[86px] shrink-0">
                <div className={"relative overflow-hidden rounded-lg border " + (issues.length ? "border-destructive" : active ? "border-foreground" : "border-border")}>
                    <button type="button" aria-pressed={active} aria-label={t("videoWorkbench.preview", { label })} title={mention.title}
                        className="grid h-[68px] w-full cursor-pointer place-items-center overflow-hidden bg-muted/65 focus-visible:-outline-offset-2" data-preview-material onClick={() => onSelect(item)}>
                        {mention.previewUrl && material.kind === "image" ? <img src={mention.previewUrl} alt="" className="size-full object-cover" draggable={false} /> :
                            mention.previewUrl && material.kind === "video" ? <video src={mention.previewUrl + "#t=0.1"} preload="metadata" muted playsInline className="pointer-events-none size-full object-cover" /> :
                            <Icon className="size-6 text-muted-foreground" strokeWidth={1.5} />}
                    </button>
                    {(!included || issues.length > 0 || role) && <span className="pointer-events-none absolute top-1 left-1 flex items-center gap-1 rounded bg-black/75 px-1.5 py-1 text-[10px] font-medium text-white">
                        {issues.length > 0 ? <CircleAlert size={13} aria-label={issues[0].text} /> : !included ? t("videoWorkbench.unused") : role}
                    </span>}
                    <button type="button" aria-label={t("videoWorkbench.remove", { label })} title={t("videoWorkbench.remove", { label })}
                        className="absolute top-1 right-1 grid size-5 cursor-pointer place-items-center rounded-full bg-black/65 text-white hover:bg-black/85" data-remove-material onClick={() => onChange(item, 0)}>
                        <X size={13} strokeWidth={2.5} />
                    </button>
                    {last > 0 && <div className="pointer-events-none absolute inset-x-1 bottom-1 flex justify-between opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 motion-safe:transition-opacity [@media(hover:none)]:opacity-100">
                        {([-1, 1] as const).map(direction => {
                            const Arrow = direction === -1 ? ArrowLeft : ArrowRight;
                            const text = t(direction === -1 ? "videoWorkbench.moveBack" : "videoWorkbench.moveNext", { label });
                            return <button key={direction} type="button" className="pointer-events-auto grid size-6 cursor-pointer place-items-center rounded-full bg-black/65 text-white disabled:invisible"
                                data-move-material={direction} aria-label={text} title={text} disabled={material.index + direction < 0 || material.index + direction > last} onClick={() => onChange(item, direction)}>
                                <Arrow size={13} />
                            </button>;
                        })}
                    </div>}
                </div>
                <button type="button" className={"mt-0.5 w-full cursor-pointer truncate rounded py-0.5 text-xs font-medium hover:bg-muted " + (issues.length ? "text-destructive" : "text-foreground")}
                    data-insert-material aria-label={t("videoWorkbench.mentionInsert", { label })} title={t("videoWorkbench.mentionInsert", { label })} onClick={() => onInsert(label)}>{label}</button>
            </div>;
        })}
    </>;
}

export function ReferencePreview({ items, selected, onSelect, onInsert }: Props & { selected: StudioItem }) {
    const { t } = useTranslation();
    const { mention, material, meta, issues } = selected;
    const [broken, setBroken] = useState(false);
    const index = items.indexOf(selected);
    const move = (offset: number) => onSelect(items[(index + offset + items.length) % items.length]);
    const src = localPreviewUrl(material.url) || mention.previewUrl;
    const source = material.source;
    const details = [
        meta?.width && meta.height && `${meta.width} × ${meta.height}`,
        meta?.durationMs && t("videoWorkbench.duration", { time: formatDuration(meta.durationMs) }),
        "bytes" in source && source.bytes && formatBytes(source.bytes),
    ].filter(Boolean);
    return <div className="flex min-h-0 flex-1 flex-col gap-4" data-studio-media-preview>
        <div className="studio-screen">
            {!src || broken ? <span className="text-sm text-muted-foreground">{t("videoWorkbench.mediaMissing")}</span> :
                material.kind === "image" ? <Image src={src} alt={material.name} onError={() => setBroken(true)}
                    className="size-full! object-contain" styles={{ root: { width: "100%", height: "100%" } }} /> :
                material.kind === "video" ? <video src={src} onError={() => setBroken(true)} playsInline controls preload="metadata" className="size-full object-contain" /> :
                <div className="flex w-full max-w-md flex-col items-center gap-5 px-4">
                    <Music2 className="size-10 text-muted-foreground" strokeWidth={1.35} />
                    <audio src={src} onError={() => setBroken(true)} controls preload="metadata" className="max-w-full" />
                </div>}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            <div className="min-w-28 flex-1">
                <div className="flex min-w-0 items-center gap-2 text-sm"><strong className="shrink-0 font-medium">{mention.label}</strong>
                    <span className="truncate text-muted-foreground" title={material.name}>{material.name}</span></div>
                {!!details.length && <div className="mt-1 text-xs text-muted-foreground">{details.join(" · ")}</div>}
            </div>
            {items.length > 1 && <div className="flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
                <Button type="text" size="small" aria-label={t("videoWorkbench.previous")} icon={<ChevronLeft size={15} />} onClick={() => move(-1)} />
                {index + 1} / {items.length}
                <Button type="text" size="small" aria-label={t("videoWorkbench.next")} icon={<ChevronRight size={15} />} onClick={() => move(1)} />
            </div>}
            <Button size="small" icon={<AtSign size={13} />} onClick={() => onInsert(mention.label)}>{t("videoWorkbench.insert")}</Button>
        </div>
        {issues.length > 0 && <div className="space-y-1 text-xs text-destructive">{issues.map((issue, i) => <div key={i}>{issue.text}</div>)}</div>}
    </div>;
}
