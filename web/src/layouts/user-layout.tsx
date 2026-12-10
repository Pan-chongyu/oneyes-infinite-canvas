import { useState, type ReactNode } from "react";
import { useLocation } from "react-router-dom";

import { AgentPanel } from "@/components/agent/agent-panel";
import { DesktopCodexPlugin } from "@/components/agent/desktop-codex-plugin";
import { AppTopNav } from "@/components/layout/app-top-nav";
import { OneYesSetupDialog } from "@/components/layout/oneyes-setup-dialog";
import { DesktopUpdate } from "@/components/layout/desktop-update";
import { CanvasTitlebarSlot, DesktopTitlebar } from "@/components/layout/desktop-titlebar";
import { VideoRecovery } from '@/components/layout/video-recovery';

export default function UserLayout({ children }: { children: ReactNode }) {
    const { pathname } = useLocation();
    const canvas = /^\/canvas\/[^/]+/.test(pathname);
    const [titlebarSlot, setTitlebarSlot] = useState<HTMLDivElement | null>(null);
    const [sidebarBrandSlot, setSidebarBrandSlot] = useState<HTMLDivElement | null>(null);
    return (
        <div className="flex h-dvh flex-col overflow-hidden bg-background text-foreground">
            <DesktopTitlebar canvas={canvas} canvasControlsRef={setTitlebarSlot} sidebarBrandRef={setSidebarBrandSlot} />
            <div className="relative flex min-h-0 flex-1 overflow-hidden">
                <div className="flex min-w-0 flex-1 flex-col overflow-hidden md:flex-row">
                    <AppTopNav sidebarBrandSlot={sidebarBrandSlot} />
                    <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                        <CanvasTitlebarSlot.Provider value={canvas ? titlebarSlot : null}>{children}</CanvasTitlebarSlot.Provider>
                    </div>
                </div>
                <AgentPanel />
            </div>
            <OneYesSetupDialog />
            <DesktopCodexPlugin />
            {!canvas ? <DesktopUpdate /> : null}
            <VideoRecovery />
        </div>
    );
}
