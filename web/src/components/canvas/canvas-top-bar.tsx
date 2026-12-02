import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BookOpen, Bot, Download, FolderOpen, Home, Images, Layers3, Menu, PanelLeft, PanelLeftClose, PanelLeftOpen, Plus, Trash2 } from "lucide-react";
import { Button, Dropdown, Modal, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { UserStatusActions } from "@/components/layout/user-status-actions";
import { DesktopUpdate } from "@/components/layout/desktop-update";
import { canvasThemes } from "@/lib/canvas-theme";
import { useCanvasSidePanelStore } from "@/stores/use-canvas-side-panel-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasCollaborationButton } from "@/components/canvas/canvas-collaboration-button";
import { CanvasTitlebarSlot } from "@/components/layout/desktop-titlebar";
import { CanvasToolbar, type CanvasToolbarProps } from "./canvas-toolbar";
import { CanvasZoomControls, type CanvasZoomControlsProps } from "./canvas-zoom-controls";
import "./canvas-top-bar.css";

export function CanvasTopBar({
    title,
    titleDraft,
    isTitleEditing,
    onTitleDraftChange,
    onStartTitleEditing,
    onFinishTitleEditing,
    onCancelTitleEditing,
    onHome,
    onProjects,
    onCreateProject,
    onDeleteProject,
    onExportProject,
    onOpenPlugins,
    agentOpen,
    compactAgentStatus,
    onToggleAgent,
    tools,
    view,
    onFinishReferenceSelection,
}: {
    title: string;
    titleDraft: string;
    isTitleEditing: boolean;
    onTitleDraftChange: (value: string) => void;
    onStartTitleEditing: () => void;
    onFinishTitleEditing: () => void;
    onCancelTitleEditing: () => void;
    onHome: () => void;
    onProjects: () => void;
    onCreateProject: () => void;
    onDeleteProject: () => void;
    onExportProject: () => void;
    onOpenPlugins: () => void;
    agentOpen: boolean;
    compactAgentStatus: { connected: boolean; enabled: boolean; activity: string };
    onToggleAgent: () => void;
    tools?: CanvasToolbarProps;
    view?: CanvasZoomControlsProps;
    onFinishReferenceSelection?: () => void;
}) {
    const colorTheme = useThemeStore((state) => state.theme);
    const { t } = useTranslation();
    const theme = canvasThemes[colorTheme];
    const slot = useContext(CanvasTitlebarSlot);
    const barRef = useRef<HTMLDivElement>(null);
    const titleRef = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(() => window.innerWidth);
    const [shortcutsOpen, setShortcutsOpen] = useState(false);
    const sidePanelOpen = useCanvasSidePanelStore((state) => state.panelOpen);
    const toggleSidePanel = useCanvasSidePanelStore((state) => state.togglePanel);
    const activeTab = useCanvasSidePanelStore((state) => state.tab);
    const openSidePanel = useCanvasSidePanelStore((state) => state.openPanel);
    const compact = width < 680;
    const detailed = width >= 940;
    const minimal = width < 420;
    const agentStatus = compactAgentStatus.connected ? t("canvas.agentConnected") : compactAgentStatus.enabled
        ? t("canvas.agentConnecting", { activity: compactAgentStatus.activity || t("canvas.connecting") }) : t("canvas.agentDisconnected");

    useLayoutEffect(() => {
        const bar = barRef.current;
        if (!bar) return;
        const update = () => setWidth(bar.clientWidth);
        update();
        const observer = new ResizeObserver(update);
        observer.observe(bar);
        return () => observer.disconnect();
    }, [slot]);

    useEffect(() => {
        if (!isTitleEditing) return;
        const close = (event: PointerEvent) => {
            if (!titleRef.current?.contains(event.target as Node)) onFinishTitleEditing();
        };
        document.addEventListener("pointerdown", close, true);
        return () => document.removeEventListener("pointerdown", close, true);
    }, [isTitleEditing, onFinishTitleEditing]);

    const bar = (
        <div ref={barRef} data-canvas-top-bar data-compact={compact || undefined} data-minimal={minimal || undefined}
            className="canvas-top-bar relative z-50 flex h-9 shrink-0 items-center" role="toolbar" aria-label={t("canvas.toolbar.workspace")}
            style={{ background: theme.canvas.background, color: theme.node.text }}>
            <div className="flex shrink-0 items-center gap-0.5 canvas-titlebar-interactive">
                <Tooltip placement="bottom" title={sidePanelOpen ? t("canvas.collapsePanel") : t("canvas.expandPanel")}>
                    <button
                        type="button"
                        onClick={toggleSidePanel}
                        aria-label={sidePanelOpen ? t("canvas.collapsePanel") : t("canvas.expandPanel")}
                        className="canvas-titlebar-icon grid place-items-center"
                        style={{ color: theme.node.text }}
                    >
                        {sidePanelOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
                    </button>
                </Tooltip>
                <Dropdown
                    trigger={["click"]}
                    placement="bottomLeft"
                    autoFocus
                    menu={{
                        selectedKeys: sidePanelOpen ? [activeTab] : [],
                        items: [
                            { key: "home", icon: <Home className="size-4" />, label: t("canvas.home"), onClick: onHome },
                            { key: "projects", icon: <Images className="size-4" />, label: t("canvas.projects"), onClick: onProjects },
                            { key: "sidebar", icon: <PanelLeft size={16} />, label: t("canvas.toolbar.sidebar"),
                                children: ([{ tab: "canvas", icon: Layers3 }, { tab: "assets", icon: FolderOpen }, { tab: "prompts", icon: BookOpen }] as const).map(
                                    ({ tab, icon: Icon }) => ({ key: tab, icon: <Icon size={15} />, label: t(`canvas.sidePanel.${tab}`), onClick: () => openSidePanel(tab) }),
                                ) },
                            { type: "divider" },
                            { key: "new", icon: <Plus className="size-4" />, label: t("canvas.create"), onClick: onCreateProject },
                            { key: "delete", danger: true, icon: <Trash2 className="size-4" />, label: t("canvas.deleteCurrent"), onClick: onDeleteProject },
                            { type: "divider" },
                            { key: "export", icon: <Download className="size-4" />, label: t("canvas.exportCurrent"), onClick: onExportProject },
                        ],
                    }}
                >
                    <button type="button" className="canvas-titlebar-icon grid place-items-center" style={{ color: theme.node.text }} aria-label={t("canvas.openMenu")} title={t("canvas.openMenu")}>
                        <Menu className="size-4" />
                    </button>
                </Dropdown>
            </div>

            <div ref={titleRef} className="canvas-titlebar-interactive flex min-w-0 max-w-56 flex-[0_1_auto] items-center">
                {isTitleEditing ? (
                    <input
                        autoFocus
                        value={titleDraft}
                        onChange={(event) => onTitleDraftChange(event.target.value)}
                        onBlur={onFinishTitleEditing}
                        onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing) return;
                            if (event.key === "Enter") onFinishTitleEditing();
                            if (event.key === "Escape") onCancelTitleEditing();
                        }}
                        aria-label={t("canvas.project.rename")}
                        className="h-7 min-w-0 w-56 rounded-md border bg-transparent px-1.5 text-left text-[13px] font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        style={{ color: theme.node.text }}
                    />
                ) : (
                    <button
                        type="button"
                        className="min-w-0 max-w-full truncate rounded-md px-1 py-0.5 text-left text-[13px] font-semibold hover:bg-accent focus-visible:outline-1 focus-visible:outline-ring"
                        data-canvas-title
                        onDoubleClick={onStartTitleEditing}
                        onKeyDown={event => {
                            if (event.key !== "Enter" && event.key !== " ") return;
                            event.preventDefault();
                            onStartTitleEditing();
                        }}
                        title={title + " · " + t("canvas.renameHint")}
                    >
                        <span className="block truncate">{title}</span>
                    </button>
                )}
            </div>

            {onFinishReferenceSelection ? <button type="button" className="canvas-titlebar-button canvas-titlebar-interactive min-w-0 truncate text-xs font-medium text-primary"
                title={t("canvas.references.selectingHint")} onClick={onFinishReferenceSelection}>
                {t("canvas.references.selectingHint")}
            </button> : tools ? <CanvasToolbar {...tools} compact={compact} minimal={minimal} wide={width >= 1220} /> : null}

            <span className="canvas-titlebar-drag flex-1" aria-hidden />
            <div className="canvas-titlebar-interactive flex shrink-0 items-center gap-0.5" data-canvas-window-actions>
                {view && <CanvasZoomControls {...view} />}
                <CanvasCollaborationButton compact={!detailed} showMembers={width >= 1020} />
                <DesktopUpdate variant="canvas" compact={!detailed} />
                <UserStatusActions variant="canvas" onOpenShortcuts={() => setShortcutsOpen(true)} onOpenPlugins={onOpenPlugins} />
                {!compact && <span className="mx-1 h-3.5 w-px" aria-hidden style={{ background: theme.toolbar.border }} />}
                <Button
                    type="text"
                    className={detailed ? "canvas-titlebar-button" : "canvas-titlebar-icon"}
                    style={agentOpen ? { background: theme.toolbar.activeBg, color: theme.node.text } : undefined}
                    icon={<span className="relative inline-flex"><Bot size={16} />
                        {(compactAgentStatus.enabled || compactAgentStatus.connected) && <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full"
                            style={{ background: theme.collaboration[compactAgentStatus.connected ? 2 : 3] }} />}
                    </span>}
                    aria-label="Agent"
                    aria-expanded={agentOpen}
                    title={agentStatus}
                    onClick={onToggleAgent}
                >
                    {detailed && "Agent"}
                </Button>
            </div>
        </div>
    );
    return (
        <>
            {slot ? createPortal(bar, slot) : bar}
            <Modal title={t("canvas.shortcuts")} open={shortcutsOpen} onCancel={() => setShortcutsOpen(false)} footer={null} centered>
                <div className="space-y-2 border-t pt-4 text-sm" style={{ borderColor: theme.node.stroke }}>
                    <Shortcut keys={["Ctrl / Space", t("canvas.shortcut.drag")]} value={t("canvas.shortcut.toggleTool")} />
                    <Shortcut keys={[t("canvas.shortcut.wheel")]} value={t("canvas.shortcut.zoom")} />
                    <Shortcut keys={[t("canvas.shortcut.zoomSlider")]} value={t("canvas.shortcut.preciseZoom")} />
                    <Shortcut keys={[t("canvas.shortcut.drag")]} value={t("canvas.shortcut.boxSelect")} />
                    <Shortcut keys={["Shift / Cmd", t("canvas.shortcut.click")]} value={t("canvas.shortcut.addSelection")} />
                    <Shortcut keys={["Ctrl / Cmd", "A"]} value={t("canvas.shortcut.selectAll")} />
                    <Shortcut keys={["Ctrl / Cmd", "C / V"]} value={t("canvas.shortcut.copyPaste")} />
                    <Shortcut keys={["Ctrl / Cmd", "G"]} value={t("canvas.shortcut.group")} />
                    <Shortcut keys={["Ctrl / Cmd", "Shift", "G"]} value={t("canvas.shortcut.ungroup")} />
                    <Shortcut keys={["Ctrl / Cmd", "Z"]} value={t("canvas.undo")} />
                    <Shortcut keys={["Ctrl / Cmd", "Shift", "Z"]} value={t("canvas.redo")} />
                    <Shortcut keys={["Ctrl / Cmd", "Y"]} value={t("canvas.redo")} />
                    <Shortcut keys={["Delete / Backspace"]} value={t("canvas.shortcut.delete")} />
                    <Shortcut keys={["Esc"]} value={t("canvas.shortcut.escape")} />
                    <Shortcut keys={[t("canvas.shortcut.dropMedia")]} value={t("canvas.shortcut.upload")} />
                </div>
            </Modal>
        </>
    );
}

function Shortcut({ keys, value }: { keys: string[]; value: string }) {
    return (
        <div className="grid grid-cols-[minmax(0,1fr)_120px] items-center gap-6 rounded-lg px-1 py-1.5">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                {keys.map((key, index) => (
                    <span key={`${key}-${index}`} className="flex items-center gap-1.5">
                        {index ? <span className="text-xs opacity-35">+</span> : null}
                        <kbd
                            className="min-w-9 rounded-md border px-2.5 py-1.5 text-center text-xs font-medium leading-none shadow-[inset_0_-1px_0_rgba(0,0,0,.08),0_1px_2px_rgba(0,0,0,.06)]"
                            style={{ borderColor: "rgba(120,113,108,.28)", background: "linear-gradient(#fff, rgba(245,245,244,.92))", color: "rgb(68,64,60)" }}
                        >
                            {key}
                        </kbd>
                    </span>
                ))}
            </span>
            <span className="text-right text-sm opacity-55">{value}</span>
        </div>
    );
}
