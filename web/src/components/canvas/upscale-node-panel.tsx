import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { autoUpdate, computePosition, flip, hide, offset, shift } from "@floating-ui/dom";

/** Keep controls in screen pixels, independent of the node's transform and
 * stacking context. The canvas and both fixed toolbars stay in place. */
export function UpscaleNodePanel({ anchor, nodeId, children }: {
    anchor: RefObject<HTMLDivElement | null>; nodeId: string; children: ReactNode;
}) {
    const [surface, setSurface] = useState<HTMLElement | null>(null);
    const panel = useRef<HTMLDivElement>(null);
    // The parent node ref is assigned after its children mount.
    useEffect(() => {
        setSurface(anchor.current?.closest<HTMLElement>("[data-canvas-surface]") ?? null);
    }, [anchor]);
    useLayoutEffect(() => {
        const node = anchor.current, element = panel.current, workspace = surface?.parentElement;
        if (!node || !element || !workspace || !surface) return;
        const dock = workspace.querySelector("[data-canvas-bottom-toolbar]");
        const top = workspace.querySelector("[data-canvas-top-bar]");
        let revision = 0;
        const update = () => {
            const current = ++revision;
            const box = surface.getBoundingClientRect();
            const padding = {
                top: Math.max(0, (top?.getBoundingClientRect().bottom ?? box.top) - box.top) + 12,
                bottom: Math.max(0, box.bottom - (dock?.getBoundingClientRect().top ?? box.bottom)) + 12,
                left: 12, right: 12,
            };
            element.style.width = Math.min(600, Math.max(0, box.width - 24)) + "px";
            element.style.setProperty("--upscale-height", Math.max(0, box.height - padding.top - padding.bottom) + "px");
            const bounds = { boundary: surface, padding };
            void computePosition(node, element, { placement: "bottom", middleware: [
                offset(12),
                flip({ ...bounds, fallbackPlacements: ["top", "right", "left"] }),
                shift({ ...bounds, crossAxis: true }),
                hide({ boundary: surface }),
            ] }).then(({ x, y, middlewareData }) => {
                if (revision !== current) return;
                element.style.transform = "translate(" + x + "px," + y + "px)";
                element.style.visibility = middlewareData.hide?.referenceHidden ? "hidden" : "visible";
            });
        };
        const observer = new ResizeObserver(update);
        observer.observe(surface);
        const stop = autoUpdate(node, element, update, { animationFrame: true });
        return () => { revision++; observer.disconnect(); stop(); };
    }, [anchor, surface]);
    if (!surface?.parentElement) return null;
    return createPortal(
        <div ref={panel} className="invisible absolute left-0 top-0 z-[75]" data-node-panel={nodeId} data-canvas-no-zoom
            onDoubleClick={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}>{children}</div>,
        surface.parentElement,
    );
}
