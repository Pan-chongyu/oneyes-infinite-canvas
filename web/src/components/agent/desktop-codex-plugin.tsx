import { useEffect, useRef } from "react";
import { App } from "antd";
import { useLocation, useNavigate } from "react-router-dom";
import { useAgentStore } from "@/stores/use-agent-store";

export function DesktopCodexPlugin() {
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const { message } = App.useApp();
    const view = useRef({ message, navigate, pathname });
    const mounted = useRef(false);
    useEffect(() => { view.current = { message, navigate, pathname }; }, [message, navigate, pathname]);
    useEffect(() => {
        const { pluginOpen, onPluginOpen } = window.oneYesDesktop?.agent || {};
        if (!pluginOpen || !onPluginOpen) return;
        mounted.current = true;
        const open = async () => {
            const request = await pluginOpen();
            if (!mounted.current || !request) return;
            const { message, navigate, pathname } = view.current;
            if (request.error) {
                void message.error(request.error);
                return;
            }
            const state = useAgentStore.getState();
            if (request.url && request.token && (!state.enabled || state.url !== request.url || state.token !== request.token)) {
                state.setAgentState({ url: request.url, token: request.token });
                state.connectAgent({ silent: true });
            }
            if (request.mode !== "current") navigate(`/canvas?mode=${request.mode}`);
            else if (!/^\/canvas(?:\/|$)/.test(pathname)) navigate("/canvas");
        };
        const handleOpen = () => { void open().catch(() => {}); };
        const stop = onPluginOpen(handleOpen);
        handleOpen();
        return () => { mounted.current = false; stop(); };
    }, []);
    return null;
}
