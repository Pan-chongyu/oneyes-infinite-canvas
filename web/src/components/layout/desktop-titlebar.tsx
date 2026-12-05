import { createContext, useEffect, useState, type Ref } from "react";
import { motion } from "motion/react";

import { canvasThemes } from "@/lib/canvas-theme";
import { cn } from "@/lib/utils";
import { CANVAS_AGENT_PANEL_MOTION_MS, useAgentStore } from "@/stores/use-agent-store";
import { useThemeStore } from "@/stores/use-theme-store";
import "./desktop-titlebar.css";

export const CanvasTitlebarSlot = createContext<HTMLDivElement | null>(null);

export function DesktopTitlebar({ canvas, canvasControlsRef, sidebarBrandRef }: {
    canvas: boolean;
    canvasControlsRef: Ref<HTMLDivElement>;
    sidebarBrandRef?: Ref<HTMLDivElement>;
}) {
    const api = window.oneYesDesktop?.windowChrome;
    const theme = useThemeStore((state) => state.theme);
    const agentWidth = useAgentStore((state) => state.width);
    const agentOpen = useAgentStore((state) => state.panelOpen);
    const agentMounted = useAgentStore((state) => state.panelMounted);
    const colors = canvasThemes[theme];
    const [fullscreen, setFullscreen] = useState(false);

    useEffect(() => {
        if (!api) return;
        let active = true;
        const stop = api.subscribe((value) => { if (active) setFullscreen(value); });
        void api.fullscreen().then((value) => { if (active) setFullscreen(value); }).catch(() => {});
        return () => { active = false; stop(); };
    }, [api]);

    useEffect(() => { if (api) void api.theme(theme).catch(() => {}); }, [api, theme]);

    const native = Boolean(api && !fullscreen);
    if (canvas) return <header className={native ? 'desktop-titlebar relative shrink-0' : 'relative h-9 shrink-0'}
        aria-label="窗口标题栏" data-platform={native ? api?.platform : undefined} style={{ background: colors.canvas.background, color: colors.node.text }}>
        <div ref={canvasControlsRef} className="desktop-titlebar-controls h-full min-w-0" />
    </header>;
    if (!native || !api) return null;
    const brandRef = api.platform === "win32" ? sidebarBrandRef : undefined;
    return (
        <header
            className={cn("desktop-titlebar relative flex shrink-0 bg-background", brandRef && "md:[--desktop-titlebar-height:48px]")}
            aria-label="窗口标题栏"
            data-platform={api.platform}
        >
            <div ref={brandRef} aria-hidden={brandRef ? undefined : true} className="hidden h-full w-[208px] shrink-0 items-center border-r border-border bg-sidebar md:flex" />
            {agentMounted ? <motion.div aria-hidden="true" className="absolute inset-y-0 right-0 origin-right border-l" style={{ width: agentWidth + 1, background: colors.node.panel, borderColor: colors.node.stroke }} initial={{ scaleX: 0, opacity: 0 }} animate={{ scaleX: agentOpen ? 1 : 0, opacity: agentOpen ? 1 : 0 }} transition={{ duration: CANVAS_AGENT_PANEL_MOTION_MS / 1000, ease: [0.22, 1, 0.36, 1] }} /> : null}
        </header>
    );
}
