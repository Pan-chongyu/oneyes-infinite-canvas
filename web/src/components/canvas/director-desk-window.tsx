import { Button, Modal } from "antd";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import studioDocument from "virtual:director-desk";
import { directorDeskSession } from "@/lib/canvas/director-desk-session";
import { useThemeStore } from "@/stores/use-theme-store";
import type { CanvasNodeContext } from "@/types/canvas-plugin";
import type { DeskAction } from "@/vendor/director-desk/src/lib/desk-messages";

const sceneErrors = new Set(["ASSET_MISSING", "SCENE_CHANGED"]);

export default function DirectorDeskWindow({ ctx, onClose }: { ctx: CanvasNodeContext; onClose: () => void }) {
    const [container, setContainer] = useState<HTMLDivElement | null>(null);
    const latest = useRef({ ctx, onClose });
    const port = useRef<MessagePort | null>(null);
    const theme = useThemeStore(state => state.theme);
    const [connected, setConnected] = useState(false);
    const [top] = useState(() => window.oneYesDesktop
        ? document.querySelector('[aria-label="窗口标题栏"]')?.getBoundingClientRect().bottom ?? 0 : 0);
    latest.current = { ctx, onClose };

    useLayoutEffect(() => {
        if (!container) return;
        const frame = document.createElement("iframe");
        frame.title = "3D 导演台";
        frame.setAttribute("sandbox", "allow-scripts");
        frame.className = "block size-full border-0";
        const controller = new AbortController();
        const { signal } = controller;
        const bridge = directorDeskSession(() => latest.current.ctx, signal);
        const channel = new MessageChannel();
        port.current = channel.port1;
        let writes = Promise.resolve();
        function handle(message: DeskAction) {
            switch (message.action) {
                case "load": return bridge.load();
                case "save": {
                    const pending = writes.then(() => bridge.save(message.scene, message.added));
                    writes = pending.catch(() => {});
                    return pending;
                }
                case "background": return bridge.background();
                case "captures":
                case "recording": return bridge.importMedia(message);
                case "close": return writes;
            }
        }
        channel.port1.onmessage = async ({ data }) => {
            if (signal.aborted || !Number.isSafeInteger(data?.id)) return;
            try {
                if (data.action === "load") setConnected(true);
                const value = await handle(data);
                if (signal.aborted) return;
                channel.port1.postMessage({ id: data.id, ok: true, value });
                if (data.action === "close") latest.current.onClose();
            } catch (error) {
                if (signal.aborted) return;
                const code = error instanceof Error && sceneErrors.has(error.message) ? error.message : undefined;
                channel.port1.postMessage({ id: data.id, ok: false, code });
            }
        };
        frame.onload = () => {
            frame.onload = null;
            frame.contentWindow?.postMessage("director-desk:open", "*", [channel.port2]);
            channel.port1.postMessage({ theme: useThemeStore.getState().theme });
            frame.focus();
        };
        frame.srcdoc = studioDocument;
        container.append(frame);
        return () => {
            controller.abort();
            port.current = null;
            channel.port1.close();
            channel.port2.close();
            frame.remove();
        };
    }, [container]);

    useEffect(() => { port.current?.postMessage({ theme }); }, [theme]);

    return <Modal open title={null} aria-label="3D 导演台" footer={null} closable={false} mask={{ closable: false }} width="100%"
        data-canvas-shortcuts-ignore data-canvas-no-zoom
        style={{ top, maxWidth: "none", margin: 0, paddingBottom: 0 }}
        styles={{ container: { padding: 0, borderRadius: 0, background: ctx.theme.canvas.background }, body: { height: `calc(100dvh - ${top}px)` } }}
        onCancel={() => connected ? port.current?.postMessage({ close: true }) : onClose()}>
        {!connected && <Button className="!absolute right-3 top-2 z-10" onClick={onClose}>关闭导演台</Button>}
        <div ref={setContainer} className="size-full" />
    </Modal>;
}
