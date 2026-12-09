import { lazy, Suspense, useEffect, useState } from "react";
import { Button, Modal } from "antd";
import { Clapperboard } from "lucide-react";
import type { CanvasNodeContext, CanvasPlugin } from "@/types/canvas-plugin";

const Studio = lazy(() => import("./director-desk-window"));
const Legacy = lazy(() => import("./director-legacy-node").then(module => ({ default: module.LegacyDirectorContent })));

function DirectorContent({ ctx }: { ctx: CanvasNodeContext }) {
    const [open, setOpen] = useState(false);
    const [legacy, setLegacy] = useState(false);
    const id = ctx.node.id;
    useEffect(() => ctx.on("director:open", payload => {
        if (payload === id) { setLegacy(false); setOpen(true); }
    }), [ctx.on, id]);
    const metadata = ctx.node.metadata;
    const scene = metadata?.directorDesk?.scene?.project;
    const hasLegacy = Boolean(metadata?.directorScene || metadata?.directorAssistant);

    return <>
        {legacy ? <div className="flex h-full w-full min-h-0 flex-col overflow-hidden" data-director-node>
            <Button type="text" size="small" className="!mt-4 !shrink-0" data-canvas-no-zoom onMouseDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onClick={() => setLegacy(false)}>返回 3D 导演台</Button>
            <div className="min-h-0 flex-1"><Suspense fallback={<p role="status" className="p-3 text-sm">正在读取旧版场景…</p>}><Legacy ctx={ctx} /></Suspense></div>
        </div> : <div className="flex h-full w-full flex-col items-center justify-center gap-3 px-3 pt-3 text-center" data-director-node style={{ color: ctx.theme.node.text }}>
            <Clapperboard aria-hidden size={30} style={{ color: ctx.theme.node.muted }} />
            <span className="text-sm">{scene ? `${scene.objects?.length ?? 0} 个物体 · ${scene.cameras?.length ?? 0} 个机位` : "搭建 3D 场景，拍照或录制视频"}</span>
            <Button onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onClick={() => setOpen(true)}>打开导演台</Button>
            {hasLegacy && <Button type="text" size="small" onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()} onClick={() => setLegacy(true)}>旧版布景与预演</Button>}
        </div>}
        {open && <Suspense fallback={<Modal title="3D 导演台" open footer={null} onCancel={() => setOpen(false)} data-canvas-shortcuts-ignore data-canvas-no-zoom><p role="status">正在准备导演台…</p></Modal>}>
            <Studio ctx={ctx} onClose={() => setOpen(false)} />
        </Suspense>}
    </>;
}

export const directorPlugin: CanvasPlugin = {
    id: "director", name: "3D 导演台", version: "2.0.0", description: "布置角色、场景和机位，绘制运动轨迹，截图或录制后发回画布。",
    nodes: [{ type: "director:stage", title: "3D 导演台", icon: <Clapperboard size={18} />, description: "布景、规划机位、绘制轨迹和录制预演", defaultSize: { width: 350, height: 220 }, hidePanel: true, renderOwnStatus: true,
        Content: ({ ctx }) => <DirectorContent key={`${ctx.projectId}:${ctx.node.id}`} ctx={ctx} />,
        toolbar: ctx => [{ id: "director-open", title: "打开 3D 导演台", label: "导演台", icon: <Clapperboard size={14} />, onClick: () => ctx.emit("director:open", ctx.node.id) }],
        onDoubleClick: ctx => { ctx.emit("director:open", ctx.node.id); return true; },
    }],
};
