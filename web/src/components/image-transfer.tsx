import { useState, type ReactNode } from "react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { formatBytes } from "@/lib/image-utils";
import { useImageRecovery } from "@/hooks/use-image-recovery";
import { useImageTaskStore, useImageTransferStore } from "@/stores/use-image-task-store";
import type { ImageTransferProgress } from "@/types/image";

const phases = {
    query: "正在查询原任务", connecting: "正在连接原图", download: "正在下载原图",
    reconnecting: "正在重新连接", verifying: "正在校验原图", saving: "正在保存到本机",
};

function TransferLine({ value, index, multiple }: { value: ImageTransferProgress; index: number; multiple: boolean }) {
    const { receivedBytes, totalBytes, bytesPerSecond, phase, retryAt, stalled } = value;
    const percent = phase === "download" && totalBytes && receivedBytes <= totalBytes
        ? Math.floor(receivedBytes / totalBytes * 100) : undefined;
    const time = retryAt && retryAt > Date.now() ? new Date(retryAt).toTimeString().slice(0, 8) : undefined;
    const detail = [
        receivedBytes > 0 && formatBytes(receivedBytes) + (totalBytes && totalBytes >= receivedBytes ? " / " + formatBytes(totalBytes) : ""),
        percent !== undefined && percent + "%",
        !stalled && bytesPerSecond && bytesPerSecond > 0 && formatBytes(bytesPerSecond) + "/s",
    ].filter(Boolean).join(" · ");
    return <div className="min-w-0 space-y-1" data-image-phase={phase}>
        <div className="leading-4">{multiple && index >= 0 && `第 ${index + 1} 张 · `}{time ? `${time} 自动重连` : phases[phase]}{stalled && !time && " · 暂无进展"}</div>
        {detail && <div className="text-[11px] leading-4 tabular-nums opacity-75" aria-live="off">{detail}</div>}
        {percent !== undefined && <div role="progressbar" aria-label="原图下载进度" aria-valuemin={0} aria-valuemax={100}
            aria-valuenow={percent} aria-live="off" className="h-1 overflow-hidden rounded-full bg-current/10">
            <div className="h-full origin-left rounded-full bg-current motion-safe:transition-transform" style={{ transform: `scaleX(${percent / 100})` }} />
        </div>}
    </div>;
}

// Query (-1) is per task. Downloads and saves have independent image slots.
export function ImageTransfer({ taskId, fallback, list = false }: { taskId?: string; fallback?: ReactNode; list?: boolean }) {
    const task = useImageTaskStore(state => taskId ? state.tasks.find(item => item.id === taskId) : undefined);
    const slots = useImageTransferStore(state => taskId ? state.transfers[taskId] : undefined);
    const [working, setWorking] = useState(false);
    const continueImage = useImageRecovery();
    const entries = Object.entries(slots || {}).map(([index, value]) => ({ index: Number(index), value }));
    const stalled = entries.some(({ value }) => value.stalled);
    const pending = task?.remoteId && !["completed", "failed", "uncertain", "submitting"].includes(task.status);
    const manual = pending && (stalled || ["paused", "credentials"].includes(task.status) ||
        (!entries.length && (task.status === "waiting" || list && task.status === "processing")));
    const visible = list ? entries : [entries.find(item => item.value.stalled) ?? entries.find(item => item.value.phase !== "reconnecting") ?? entries[0]].filter(Boolean);
    async function resume() {
        if (!task || !manual || working) return;
        setWorking(true);
        try { await continueImage(task.id); }
        finally { setWorking(false); }
    }
    return <div className="min-w-0 space-y-1.5 text-xs" role="status">
        {entries.length ? visible.map(({ index, value }) => <TransferLine key={index} index={index} value={value} multiple={(task?.expectedImages || 0) > 1} />) : fallback}
        {(manual || working) && <button type="button" disabled={working} className="inline-flex items-center gap-1 rounded px-1.5 py-1 font-medium hover:bg-current/10"
            title="只查询原任务或继续下载，不会重新生成" onPointerDown={e => e.stopPropagation()} onMouseDown={e => e.stopPropagation()}
            onClick={e => { e.stopPropagation(); void resume(); }}>
            {working ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" /> : <RefreshCw className="size-3.5" />}
            {working ? "正在连接…" : stalled ? "重新连接" : "继续取图"}
        </button>}
    </div>;
}
