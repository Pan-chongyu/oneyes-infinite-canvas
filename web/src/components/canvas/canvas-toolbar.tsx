import { useRef, useState, type ReactNode } from "react";
import { Button, Dropdown, Popover, Segmented, Switch, Tooltip, type MenuProps } from "antd";
import { CircleDot, Eraser, Grid2x2, Group, Hand, Image as ImageIcon, LayoutDashboard, ListChecks, LocateFixed, Moon, MousePointer2, Music2, Palette, Plus, Redo2, Settings2, Square, Sun, Trash2, Type, Undo2, Ungroup, Upload, Video } from "lucide-react";
import { useTranslation } from "react-i18next";

import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { AnimatedThemeToggler } from "@/components/ui/animated-theme-toggler";
import { CanvasNodeType } from "@/types/canvas";
import { NodeLibrary } from "./node-library";

export type CanvasToolbarProps = {
    selectedCount: number;
    canvasTool: "select" | "pan";
    canUndo: boolean;
    canRedo: boolean;
    canArrange: boolean;
    canGroup: boolean;
    canUngroup: boolean;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
    onAddNode: (type: string) => void;
    onAddTemplate: (id: string) => void;
    onUndo: () => void;
    onRedo: () => void;
    onUpload: () => void;
    onDelete: () => void;
    onClear: () => void;
    onGroup: () => void;
    onUngroup: () => void;
    onArrange: () => void;
    onFocusSelected: () => void;
    onCanvasToolChange: (tool: "select" | "pan") => void;
    onBackgroundModeChange: (mode: CanvasBackgroundMode) => void;
    onShowImageInfoChange: (show: boolean) => void;
};

const quickNodes = [
    { type: CanvasNodeType.Text, icon: Type },
    { type: CanvasNodeType.Image, icon: ImageIcon },
    { type: CanvasNodeType.Video, icon: Video },
    { type: CanvasNodeType.Audio, icon: Music2 },
    { type: CanvasNodeType.Config, icon: Settings2 },
    { type: CanvasNodeType.Group, icon: Group },
];

export function CanvasToolbar({
    selectedCount, canvasTool, canUndo, canRedo, canArrange, canGroup, canUngroup,
    backgroundMode, showImageInfo, onAddNode, onAddTemplate, onUndo, onRedo, onUpload, onDelete, onClear, onGroup, onUngroup,
    onArrange, onFocusSelected, onCanvasToolChange, onBackgroundModeChange, onShowImageInfoChange, compact, wide, minimal,
}: CanvasToolbarProps & { compact: boolean; wide: boolean; minimal: boolean }) {
    const { t } = useTranslation();
    const colorTheme = useThemeStore(state => state.theme);
    const setTheme = useThemeStore(state => state.setTheme);
    const theme = canvasThemes[colorTheme];
    const [libraryOpen, setLibraryOpen] = useState(false);
    const libraryButton = useRef<HTMLButtonElement>(null);
    const [appearanceOpen, setAppearanceOpen] = useState(false);
    const appearanceButton = useRef<HTMLButtonElement>(null);
    const pan = canvasTool === "pan";
    const toggleTool = () => onCanvasToolChange(pan ? "select" : "pan");
    const undoLabel = t("canvas.undo"), redoLabel = t("canvas.redo"), arrangeLabel = t("canvas.toolbar.arrange");
    const uploadLabel = t("canvas.toolbar.upload"), modeLabel = t(`canvas.toolbar.${canvasTool}`);
    const closeLibrary = () => { setLibraryOpen(false); libraryButton.current?.focus(); };
    const editItems: MenuProps["items"] = [
        ...(compact ? [
            { key: "mode", icon: pan ? <MousePointer2 size={15} /> : <Hand size={15} />, label: t(`canvas.toolbar.${pan ? "select" : "pan"}`), onClick: toggleTool },
            { key: "undo", label: undoLabel, icon: <Undo2 size={15} />, onClick: onUndo, disabled: !canUndo },
            { key: "redo", label: redoLabel, icon: <Redo2 size={15} />, onClick: onRedo, disabled: !canRedo },
            { key: "arrange", label: arrangeLabel, icon: <LayoutDashboard size={15} />, onClick: onArrange, disabled: !canArrange },
            { key: "upload", label: uploadLabel, icon: <Upload size={15} />, onClick: onUpload },
        ] : []),
        { key: "focus", label: t("canvas.toolbar.focus"), icon: <LocateFixed size={15} />, onClick: onFocusSelected, disabled: !selectedCount },
        { key: "group", label: t("canvas.nodeToolbar.group"), icon: <Group size={15} />, onClick: onGroup, disabled: !canGroup },
        { key: "ungroup", label: t("canvas.nodeToolbar.ungroup"), icon: <Ungroup size={15} />, onClick: onUngroup, disabled: !canUngroup },
        { type: "divider" },
        { key: "delete", label: t("canvas.deleteSelected"), icon: <Trash2 size={15} />, onClick: onDelete, disabled: !selectedCount, danger: true },
        { key: "clear", label: t("canvas.toolbar.clear"), icon: <Eraser size={15} />, onClick: onClear, danger: true },
    ];

    return (
        <div className="canvas-titlebar-interactive flex shrink-0 items-center gap-0.5" aria-label={t("canvas.toolbar.edit")}>
            {!compact && <>
                <ToolbarButton label={modeLabel} active={pan} onClick={toggleTool}>{pan ? <Hand size={16} /> : <MousePointer2 size={16} />}</ToolbarButton>
                <ToolbarButton label={undoLabel} disabled={!canUndo} onClick={onUndo}><Undo2 size={16} /></ToolbarButton>
                <ToolbarButton label={redoLabel} disabled={!canRedo} onClick={onRedo}><Redo2 size={16} /></ToolbarButton>
                <ToolbarButton label={arrangeLabel} disabled={!canArrange} onClick={onArrange}><LayoutDashboard size={16} /></ToolbarButton>
            </>}
            <Dropdown menu={{ items: editItems }} trigger={["click"]} placement="bottomLeft" autoFocus>
                <Button type="text" className="canvas-titlebar-icon" aria-label={t("canvas.toolbar.edit")} title={t("canvas.toolbar.edit")} icon={<ListChecks size={16} />} />
            </Dropdown>
            {!compact && <span className="mx-1 h-3.5 w-px" aria-hidden style={{ background: theme.toolbar.border }} />}
            <Popover
                open={libraryOpen}
                onOpenChange={setLibraryOpen}
                trigger="click"
                placement="bottomLeft"
                arrow={false}
                destroyOnHidden
                content={<div role="dialog" aria-label={t("canvas.toolbar.addNode")} className="w-[min(310px,calc(100vw-48px))]" data-canvas-shortcuts-ignore>
                    <NodeLibrary onCreate={onAddNode} onTemplate={onAddTemplate} onClose={closeLibrary} />
                </div>}
            >
                <Button ref={libraryButton} type="text" className={minimal ? "canvas-titlebar-icon" : "canvas-titlebar-button"}
                    icon={<Plus size={16} />} aria-label={t("canvas.toolbar.addNode")} aria-expanded={libraryOpen}
                    title={minimal ? t("canvas.toolbar.addNode") : undefined} aria-haspopup="dialog">
                    {!minimal && t("canvas.toolbar.addNode")}
                </Button>
            </Popover>
            {wide && quickNodes.map(({ type, icon: Icon }) => (
                <ToolbarButton key={type} label={t(`canvas.toolbar.${type}`)} onClick={() => onAddNode(type)}><Icon size={16} /></ToolbarButton>
            ))}
            {!compact && <ToolbarButton label={uploadLabel} onClick={onUpload}><Upload size={16} /></ToolbarButton>}
            <Popover open={appearanceOpen} onOpenChange={setAppearanceOpen} trigger="click" placement="bottomLeft" arrow={false} destroyOnHidden
                content={<div role="dialog" aria-label={t("canvas.toolbar.appearance")} className="w-[min(224px,calc(100vw-48px))] space-y-3" data-canvas-shortcuts-ignore onKeyDown={event => {
                    if (event.key !== "Escape") return;
                    event.stopPropagation();
                    setAppearanceOpen(false);
                    appearanceButton.current?.focus();
                }}>
                    <div>
                        <p className="mb-1.5 mt-0 text-xs text-muted-foreground">{t("canvas.toolbar.themeMode")}</p>
                        <div className="grid grid-cols-2 gap-1 rounded-lg p-1" style={{ background: theme.toolbar.itemHover }}>
                            {(["light", "dark"] as const).map(value => <AnimatedThemeToggler key={value} theme={colorTheme} targetTheme={value} onThemeChange={setTheme}
                                autoFocus={value === colorTheme} aria-pressed={value === colorTheme} aria-label={t(`canvas.toolbar.${value}`)}
                                className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md text-xs"
                                style={{ background: value === colorTheme ? theme.node.panel : undefined, color: theme.node.text }}>
                                {value === "light" ? <Sun size={15} /> : <Moon size={15} />}
                                {t(`canvas.toolbar.${value}`)}
                            </AnimatedThemeToggler>)}
                        </div>
                    </div>
                    <div>
                        <p className="mb-1.5 mt-0 text-xs text-muted-foreground">{t("canvas.toolbar.gridStyle")}</p>
                        <Segmented block size="small" value={backgroundMode} onChange={value => onBackgroundModeChange(value as CanvasBackgroundMode)}
                            options={[{ value: "dots", icon: <CircleDot size={14} /> }, { value: "lines", icon: <Grid2x2 size={14} /> }, { value: "blank", icon: <Square size={14} /> }]
                                .map(option => ({ ...option, label: t(`canvas.toolbar.${option.value}`) }))} />
                    </div>
                    <div className="flex items-center justify-between gap-2 text-xs">
                        <label htmlFor="canvas-title-image-info">{t("canvas.toolbar.imageInfo")}</label>
                        <Switch id="canvas-title-image-info" size="small" checked={showImageInfo} onChange={onShowImageInfoChange} />
                    </div>
                </div>}>
                <Button ref={appearanceButton} type="text" className="canvas-titlebar-icon" icon={<Palette size={16} />}
                    title={t("canvas.toolbar.appearance")} aria-label={t("canvas.toolbar.appearance")} aria-expanded={appearanceOpen} aria-haspopup="dialog" />
            </Popover>
        </div>
    );
}

function ToolbarButton({ label, children, onClick, disabled, active }: {
    label: string; children: ReactNode; onClick: () => void; disabled?: boolean; active?: boolean;
}) {
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    return <Tooltip title={label} placement="bottom" mouseEnterDelay={0.25}>
        <Button type="text" className="canvas-titlebar-icon" aria-label={label} aria-pressed={active} disabled={disabled}
            style={active ? { background: theme.toolbar.activeBg, color: theme.toolbar.activeText } : undefined} icon={children} onClick={onClick} />
    </Tooltip>;
}
