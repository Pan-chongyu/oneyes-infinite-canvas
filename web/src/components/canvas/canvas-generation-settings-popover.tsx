import { autoUpdate } from "@floating-ui/dom";
import { Button } from "antd";
import { ImageIcon, Settings2, Type, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";

export type GenerationSettingsTrigger = {
    buttonClassName?: string;
    disabled?: boolean;
    onOpenChange?: (open: boolean) => void;
};

/** The node is scaled by the canvas transform, the settings and toolbars are in screen pixels. */
function followTrigger(trigger: HTMLElement, panel: HTMLElement) {
    const surface = trigger.closest("[data-canvas-surface]");
    const workspace = surface?.parentElement;
    const topBar = workspace?.querySelector("[data-canvas-top-bar]");
    const dock = workspace?.querySelector("[data-canvas-bottom-toolbar]");
    const anchor = trigger.closest("[data-node-panel], [data-node-id]") ?? trigger;
    const gap = 10;
    const position = () => {
        const box = surface?.getBoundingClientRect();
        const left = Math.max(0, box?.left ?? 0) + gap;
        const right = Math.min(innerWidth, box?.right ?? innerWidth) - gap;
        const top = Math.max(0, box?.top ?? 0, topBar?.getBoundingClientRect().bottom ?? 0) + gap;
        const bottom = Math.min(innerHeight, box?.bottom ?? innerHeight, dock?.getBoundingClientRect().top ?? innerHeight) - gap;
        const button = trigger.getBoundingClientRect();
        const node = anchor.getBoundingClientRect();
        if (!button.width || right <= left || bottom <= top || button.bottom <= top - gap || button.top >= bottom + gap ||
            button.right <= left - gap || button.left >= right + gap) {
            panel.style.visibility = "hidden";
            return;
        }
        const roomRight = right - node.right - gap, roomLeft = node.left - left - gap;
        const beside = Math.max(roomRight, roomLeft) >= 280;
        const width = Math.min(356, right - left, beside ? Math.max(roomRight, roomLeft) : Infinity);
        let x = button.left + (button.width - width) / 2;
        let upper = top, lower = bottom;
        if (beside) {
            x = roomRight >= width ? node.right + gap : node.left - gap - width;
        } else {
            // In a narrow workspace, keep the settings trigger and the generate/stop button accessible.
            const above = button.top - gap - top;
            const below = bottom - node.bottom - gap;
            if (below > above) upper = Math.min(node.bottom + gap, bottom - 160);
            else lower = Math.max(button.top - gap, top + 160);
        }
        upper = Math.max(top, upper);
        lower = Math.min(bottom, lower);
        panel.style.width = width + "px";
        panel.style.maxHeight = lower - upper + "px";
        const y = beside ? button.top + (button.height - panel.offsetHeight) / 2
            : upper > top ? upper : lower - panel.offsetHeight;
        panel.style.left = Math.round(Math.max(left, Math.min(right - width, x))) + "px";
        panel.style.top = Math.round(Math.max(upper, Math.min(lower - panel.offsetHeight, y))) + "px";
        panel.style.visibility = "visible";
    };
    const observer = new ResizeObserver(position);
    for (const target of [surface, anchor, topBar, dock]) if (target) observer.observe(target);
    const stop = autoUpdate(trigger, panel, position, { animationFrame: true });
    return () => { observer.disconnect(); stop(); };
}

export function CanvasGenerationSettingsPopover({ kind, summary, disabled, buttonClassName, onOpenChange, children }: GenerationSettingsTrigger & {
    kind: "image" | "text"; summary: string; children: ReactNode;
}) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const id = useId();
    const button = useRef<HTMLSpanElement>(null);
    const panel = useRef<HTMLDivElement>(null);
    const restoreFocus = useRef(false);
    const [open, setOpen] = useState(false);
    const title = t(kind === "image" ? "settingsPanels.image.title" : "settingsPanels.text.title");
    const Icon = kind === "image" ? ImageIcon : Type;

    useLayoutEffect(() => {
        if (!open) {
            if (restoreFocus.current) button.current?.querySelector("button")?.focus({ preventScroll: true });
            restoreFocus.current = false;
            return;
        }
        if (disabled) {
            setOpen(false);
            onOpenChange?.(false);
            return;
        }
        const trigger = button.current!, element = panel.current!;
        const stop = followTrigger(trigger, element);
        if (trigger.contains(document.activeElement)) element.focus({ preventScroll: true });
        const outside = (event: PointerEvent) => {
            if (!(event.target instanceof Node) || element.contains(event.target) || trigger.contains(event.target)) return;
            // Commit the focused field before a pointerdown on Generate unmounts the portal.
            if (document.activeElement instanceof HTMLElement && element.contains(document.activeElement)) document.activeElement.blur();
            setOpen(false);
            onOpenChange?.(false);
        };
        const escape = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            restoreFocus.current = true;
            setOpen(false);
            onOpenChange?.(false);
        };
        window.addEventListener("pointerdown", outside, true);
        window.addEventListener("keydown", escape, true);
        return () => {
            stop();
            window.removeEventListener("pointerdown", outside, true);
            window.removeEventListener("keydown", escape, true);
        };
    }, [open, disabled, onOpenChange]);

    return (
        <>
            <span ref={button} className="inline-flex min-w-0">
                <Button size="small" type="text" disabled={disabled} aria-haspopup="dialog" aria-expanded={open}
                    aria-controls={open ? id : undefined} title={title + " · " + summary}
                    className={buttonClassName || "!h-8 !max-w-[170px] !justify-start !rounded-full !px-2.5"}
                    style={{ background: theme.node.fill, color: theme.node.text, opacity: disabled ? 0.55 : 1 }}
                    icon={<Settings2 className="size-3.5" />}
                    onClick={() => { setOpen(!open); onOpenChange?.(!open); }}>
                    <span className="truncate">{summary}</span>
                </Button>
            </span>
            {open && !disabled && createPortal(
                <div ref={panel} id={id} role="dialog" tabIndex={-1} aria-label={title} data-generation-settings={kind} data-canvas-no-zoom data-canvas-shortcuts-ignore
                    className="invisible fixed left-0 top-0 flex flex-col overflow-hidden rounded-2xl border shadow-xl outline-none"
                    style={{ zIndex: 1200, background: theme.node.panel, color: theme.node.text, borderColor: theme.node.stroke }}
                    onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
                    onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
                    onWheel={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}>
                    <div className="flex shrink-0 items-center gap-2 border-b py-2 pl-4 pr-2 text-sm font-semibold" style={{ borderColor: theme.node.stroke }}>
                        <Icon className="size-4" /><span className="flex-1">{title}</span>
                        <button type="button" aria-label={t("settingsPanels.common.close")} className="grid size-7 cursor-pointer place-items-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                            onClick={() => { restoreFocus.current = true; setOpen(false); onOpenChange?.(false); }}>
                            <X className="size-4" />
                        </button>
                    </div>
                    <div className="thin-scrollbar @container min-h-0 overflow-y-auto overscroll-contain px-3 py-3">{children}</div>
                </div>, document.body)}
        </>
    );
}
