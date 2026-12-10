import { lazy, Suspense, useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import { motion, useReducedMotion } from "motion/react";
import { PanelRightClose, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useMatch } from "react-router-dom";

import { LocalAgentPanel } from "./local-agent-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { CANVAS_AGENT_PANEL_MOTION_MS, useAgentStore } from "@/stores/use-agent-store";
import { useThemeStore } from "@/stores/use-theme-store";

const PANEL_MOTION_SECONDS = CANVAS_AGENT_PANEL_MOTION_MS / 1000;
const BuiltinAgentPanel = lazy(async () => ({ default: (await import("./builtin-agent-panel")).BuiltinAgentPanel }));

export function AgentPanel() {
    const { t } = useTranslation();
    const projectId = useMatch("/canvas/:id")?.params.id;
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const width = useAgentStore((state) => state.width);
    const reducedMotion = useReducedMotion();
    const [resizing, setResizing] = useState(false);
    const panelMounted = useAgentStore((state) => state.panelMounted);
    const panelOpen = useAgentStore((state) => state.panelOpen);
    const panelClosing = useAgentStore((state) => state.panelClosing);
    const canvasMode = useAgentStore(state => state.canvasPanelMode);
    const openPanel = useAgentStore(state => state.openPanel);
    const closePanel = useAgentStore(state => state.closePanel);
    const builtin = Boolean(projectId && canvasMode === "builtin");
    const [builtinProject, setBuiltinProject] = useState<string>();
    useEffect(() => {
        if (projectId && builtin && panelOpen) setBuiltinProject(projectId);
    }, [builtin, panelOpen, projectId]);
    const setAgentState = useAgentStore((state) => state.setAgentState);
    const startResize = (event: ReactPointerEvent<HTMLButtonElement>) => {
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = width;
        let nextWidth = startWidth;
        const onMove = (moveEvent: PointerEvent) => {
            nextWidth = Math.min(760, Math.max(360, startWidth + startX - moveEvent.clientX));
            setAgentState({ width: nextWidth });
        };
        const onUp = () => {
            localStorage.setItem("canvas-agent-panel-width", String(nextWidth));
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            setResizing(false);
        };
        setResizing(true);
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
    };

    if (!panelMounted) return null;

    return (
        <motion.div
            className="absolute inset-y-0 right-0 z-[70] flex h-full max-w-full shrink-0 sm:relative"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: panelOpen ? width + 1 : 0, opacity: panelOpen ? 1 : 0 }}
            transition={{ duration: resizing || reducedMotion ? 0 : PANEL_MOTION_SECONDS, ease: [0.22, 1, 0.36, 1] }}
            style={{ overflow: "clip", pointerEvents: panelOpen && !panelClosing ? undefined : "none" }}
        >
            <motion.aside
                className="relative flex h-full max-w-[100vw] shrink-0 flex-col border-l"
                data-canvas-shortcuts-ignore
                inert={!panelOpen || panelClosing}
                initial={{ x: 48 }}
                animate={{ x: panelClosing ? 28 : 0 }}
                transition={{ duration: resizing || reducedMotion ? 0 : PANEL_MOTION_SECONDS, ease: [0.22, 1, 0.36, 1] }}
                style={{ width, background: theme.node.panel, borderColor: theme.node.stroke, color: theme.node.text }}
            >
                <button type="button" className="absolute inset-y-0 left-0 z-40 w-4 -translate-x-1/2 cursor-col-resize" onPointerDown={startResize} aria-label={t("agent.panel.resize")} />
                {projectId && (
                    <div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b px-3" style={{ borderColor: theme.node.stroke }}>
                        <div className="flex gap-1 rounded-lg p-1" role="group" aria-label={t("agent.builtin.mode")} style={{ background: theme.node.fill }}>
                            {(["builtin", "codex"] as const).map(mode => {
                                const active = canvasMode === mode;
                                return <button key={mode} type="button" aria-pressed={active}
                                    className="inline-flex min-h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors hover:bg-black/5 focus-visible:outline-2 dark:hover:bg-white/10"
                                    style={{ background: active ? theme.node.panel : undefined, color: active ? theme.node.text : theme.node.muted }}
                                    onClick={() => {
                                        localStorage.setItem("canvas-agent-panel-mode", mode);
                                        openPanel(mode);
                                    }}>
                                    {mode === "builtin" && <Sparkles className="size-3.5" />}{mode === "builtin" ? t("agent.builtin.name") : "Codex"}
                                </button>;
                            })}
                        </div>
                        <button type="button" className="grid size-8 place-items-center rounded-md hover:bg-black/5 focus-visible:outline-2 dark:hover:bg-white/10"
                            aria-label={t("agent.panel.collapseLabel")} title={t("agent.panel.collapse")} onClick={closePanel}>
                            <PanelRightClose className="size-4" />
                        </button>
                    </div>
                )}
                <div className={builtin ? "hidden" : "flex min-h-0 flex-1 flex-col"}>
                    <LocalAgentPanel embedded showClose={!projectId} />
                </div>
                {projectId && (builtinProject === projectId || (builtin && panelOpen)) && (
                    <div className={builtin ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
                        <Suspense fallback={<p className="px-4 py-3 text-xs" role="status">{t("agent.builtin.loading")}</p>}>
                            <BuiltinAgentPanel key={projectId} projectId={projectId} />
                        </Suspense>
                    </div>
                )}
            </motion.aside>
        </motion.div>
    );
}
