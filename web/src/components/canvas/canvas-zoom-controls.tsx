import { useRef, useState, type ReactNode } from "react";
import { Compass, Focus, Scan } from "lucide-react";
import { Button, Popover } from "antd";
import { useTranslation } from "react-i18next";

import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";

export type CanvasZoomControlsProps = {
    scale: number;
    onScaleChange: (scale: number) => void;
    onReset: () => void;
    minimap: ReactNode;
};

export function CanvasZoomControls({ scale, onScaleChange, onReset, minimap }: CanvasZoomControlsProps) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const [open, setOpen] = useState(false);
    const [showMap, setShowMap] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const label = t("canvas.zoom");
    const percentage = Math.round(scale * 100);
    const mapLabel = t(showMap ? "canvas.miniMapClose" : "canvas.miniMapOpen");

    return <Popover open={open} onOpenChange={setOpen} trigger="click" placement="bottomRight" arrow={false} destroyOnHidden
        content={<div role="dialog" aria-label={label} className="w-[min(240px,calc(100vw-48px))] space-y-2" data-canvas-shortcuts-ignore onKeyDown={event => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setOpen(false);
            trigger.current?.focus();
        }}>
            <label className="flex items-center justify-between gap-2 text-xs" htmlFor="canvas-title-zoom-slider">
                <span>{label}</span><span className="tabular-nums text-muted-foreground">{percentage}%</span>
            </label>
            <input id="canvas-title-zoom-slider" type="range" min="5" max="500" step="1" value={percentage} autoFocus
                className="block w-full" style={{ accentColor: theme.node.activeStroke }}
                onChange={event => onScaleChange(Number(event.target.value) / 100)} />
            <div className="flex flex-wrap items-center justify-between gap-1">
                <Button type="text" size="small" icon={<Focus size={15} />} onClick={onReset}>{t("canvas.resetView")}</Button>
                <Button type="text" size="small" icon={<Compass size={15} />} onClick={() => setShowMap(value => !value)} aria-expanded={showMap}>{mapLabel}</Button>
            </div>
            {showMap ? minimap : null}
        </div>}>
        <Button ref={trigger} type="text" className="canvas-titlebar-button tabular-nums" aria-label={label} aria-expanded={open}
            aria-haspopup="dialog" title={label} icon={<Scan size={14} className="canvas-zoom-icon" />}>{percentage}%</Button>
    </Popover>;
}
