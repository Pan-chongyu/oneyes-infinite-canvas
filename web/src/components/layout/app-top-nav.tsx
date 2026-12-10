import { Bot, House, Menu } from "lucide-react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { navigationTools, type NavigationToolSlug } from "@/constant/navigation-tools";
import { AppConfigModal } from "@/components/layout/app-config-modal";
import { DesktopUpdate } from "@/components/layout/desktop-update";
import { MobileNavDrawer } from "@/components/layout/mobile-nav-drawer";
import { UserStatusActions } from "@/components/layout/user-status-actions";
import { cn } from "@/lib/utils";
import { useEffect, useRef, useState } from "react";
import { useAgentStore } from "@/stores/use-agent-store";

export function AppTopNav({ sidebarBrandSlot }: { sidebarBrandSlot?: HTMLDivElement | null }) {
    const { t } = useTranslation();
    const { pathname } = useLocation();
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const autoConnectRef = useRef(false);
    const agentToken = useAgentStore((state) => state.token);
    const agentEnabled = useAgentStore((state) => state.enabled);
    const agentConnected = useAgentStore((state) => state.connected);
    const connectAgent = useAgentStore((state) => state.connectAgent);
    const togglePanel = useAgentStore((state) => state.togglePanel);
    const panelOpen = useAgentStore((state) => state.panelOpen);
    const hideHeader = /^\/canvas\/[^/]+/.test(pathname);
    const windows = window.oneYesDesktop?.windowChrome?.platform === "win32";
    const slug = pathname.split("/").filter(Boolean)[0];
    const activeToolSlug = navigationTools.some((tool) => tool.slug === slug) ? (slug as NavigationToolSlug) : undefined;
    const navigation = [{ slug: "home", icon: House, to: "/" }, ...navigationTools.map((tool) => ({ ...tool, to: `/${tool.slug}` }))];

    useEffect(() => {
        if (autoConnectRef.current || agentEnabled || agentConnected || !agentToken.trim()) return;
        autoConnectRef.current = true;
        connectAgent({ silent: true });
    }, [agentConnected, agentEnabled, agentToken, connectAgent]);

    return (
        <>
            {!hideHeader ? (
                <aside className={cn(
                    "z-20 flex h-14 shrink-0 items-center justify-between border-b border-border bg-sidebar px-4 md:h-full md:w-[208px] md:flex-col md:items-stretch md:justify-start md:border-b-0 md:border-r md:px-3",
                    sidebarBrandSlot && "md:pt-2",
                )}>
                    <WorkspaceBrand className={cn("min-h-14", sidebarBrandSlot && "md:hidden", !windows && "md:min-h-20 md:px-3")} windows={windows} />
                    {sidebarBrandSlot && createPortal(
                        <WorkspaceBrand className="desktop-titlebar-home mx-3 h-8 flex-1 rounded-md hover:bg-sidebar-accent focus-visible:ring-inset" windows />,
                        sidebarBrandSlot,
                    )}

                    <div className="flex items-center gap-1 md:hidden">
                        <UserStatusActions showConfig={false} />
                        <button
                            type="button"
                            className="inline-flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground md:hidden"
                            onClick={() => setMobileNavOpen(true)}
                            aria-label={t("topNav.openMenu")}
                            title={t("topNav.menu")}
                        >
                            <Menu className="size-5" />
                        </button>
                    </div>

                    <nav className="hidden min-h-0 flex-1 flex-col gap-1 overflow-y-auto md:flex" aria-label={t("topNav.navigation")}>
                        {navigation.map((tool) => {
                            const Icon = tool.icon;
                            const active = tool.to === "/" ? pathname === "/" : tool.slug === activeToolSlug;
                            return (
                                <Link
                                    key={tool.slug}
                                    to={tool.to}
                                    aria-current={active ? "page" : undefined}
                                    className={cn(
                                        "flex min-h-10 shrink-0 items-center gap-3 rounded-lg px-3 text-sm transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                        active ? "!bg-sidebar-accent font-medium !text-sidebar-accent-foreground" : "!text-muted-foreground hover:!bg-sidebar-accent/60 hover:!text-foreground",
                                    )}
                                >
                                    <Icon className="size-4 shrink-0" strokeWidth={active ? 2 : 1.7} />
                                    <span className="truncate">{t(`navigation.${tool.slug}`)}</span>
                                </Link>
                            );
                        })}
                    </nav>
                    <footer className="contents md:flex md:shrink-0 md:flex-col md:gap-1 md:border-t md:border-border/80 md:pb-3 md:pt-2">
                        <button
                            type="button"
                            onClick={togglePanel}
                            aria-expanded={panelOpen}
                            className={cn("hidden h-8 w-full cursor-pointer items-center gap-3 rounded-md px-3 text-left text-[13px] leading-5 transition-colors duration-150 hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:flex", panelOpen ? "bg-sidebar-accent text-foreground" : "text-muted-foreground")}
                        >
                            <Bot className="size-4 shrink-0" strokeWidth={1.8} />
                            <span className="min-w-0 flex-1 truncate">{t("topNav.assistant")}</span>
                            {agentConnected ? (
                                <span className="grid size-4 shrink-0 place-items-center" role="status" aria-label={t("agent.status.connected")} title={t("agent.status.connected")}>
                                    <span className="size-1.5 rounded-full bg-emerald-500 ring-2 ring-emerald-500/15" />
                                </span>
                            ) : null}
                        </button>
                        <UserStatusActions showConfig={false} className="hidden h-8 w-full justify-between px-1.5 md:inline-flex" />
                        <DesktopUpdate variant="sidebar" />
                    </footer>
                </aside>
            ) : null}

            <MobileNavDrawer open={mobileNavOpen} activeToolSlug={activeToolSlug} onClose={() => setMobileNavOpen(false)} />
            <AppConfigModal />
        </>
    );
}

function WorkspaceBrand({ className, windows }: { className: string; windows: boolean }) {
    const { t } = useTranslation();
    return (
        <Link to="/" aria-label="OneYes Canvas" className={cn(
            "flex min-w-0 items-center rounded-sm text-sm font-semibold leading-none !text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            windows ? "gap-1 pl-1 pr-2" : "gap-2.5",
            className,
        )}>
            <span
                className={cn("shrink-0 bg-current", windows ? "size-8" : "size-6")}
                style={{
                    mask: "url(/logo.svg) center / contain no-repeat",
                    WebkitMask: "url(/logo.svg) center / contain no-repeat",
                }}
                aria-hidden
            />
            <span className="flex min-w-0 flex-col gap-1.5">
                <span className={cn("truncate", windows ? "text-lg leading-6 tracking-tight" : "text-[15px]")}>OneYes Canvas</span>
                {!windows && <span className="hidden text-xs font-normal text-muted-foreground md:block">{t("meta.title")}</span>}
            </span>
        </Link>
    );
}
