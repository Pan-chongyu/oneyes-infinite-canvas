import type { CreatorArtifact, CreatorProgress, UpscaleDetail, UpscaleScale } from "@/types/creator-tools";
import { desktopPhoto } from "./desktop-photo";

export type UpscaleOptions = { scale: UpscaleScale; detail: UpscaleDetail; guide?: Blob; ultra?: boolean };

export async function processLocalAi(operation: "cutout" | "superResolution", blob: Blob, signal: AbortSignal, progress: (value: CreatorProgress) => void, options?: UpscaleOptions): Promise<CreatorArtifact[]> {
    signal.throwIfAborted();
    const name = operation === "cutout" ? "智能抠图.png" : options?.scale === "8k" ? "AI超分-8K.png" : "AI超分-" + (options?.scale ?? 3) + "x.png";
    if (operation === "superResolution" && options) {
        const result = await desktopPhoto(blob, options, signal, progress);
        signal.throwIfAborted();
        if (result) return [{ kind: "image", name, blob: result }];
    }
    const ai = createCreatorAiWorker(signal, progress);
    try {
        return [{ kind: "image", name, blob: await ai.run(operation, blob, options) }];
    } finally { ai.close(); }
}

export function createCreatorAiWorker(signal: AbortSignal, progress: (value: CreatorProgress) => void) {
    const worker = new Worker(new URL("./creator-ai.worker.ts", import.meta.url), { type: "module" });
    let sequence = 0;
    const pending = new Map<number, { resolve(blob: Blob): void; reject(error: Error): void }>();
    const close = () => { worker.terminate(); signal.removeEventListener("abort", abort); pending.forEach(item => item.reject(new DOMException("已取消本地处理", "AbortError"))); pending.clear(); };
    const abort = () => close();
    signal.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }) => {
        if (data.stage) return progress(data);
        const item = pending.get(data.id);
        if (!item) return;
        pending.delete(data.id);
        if (data.blob instanceof Blob) item.resolve(data.blob); else item.reject(new Error(data.error || "本地 AI 处理未完成"));
    };
    worker.onerror = () => { pending.forEach(item => item.reject(new Error("本地 AI 组件无法启动，请重新安装最新版"))); pending.clear(); };
    return {
        run(operation: "cutout" | "superResolution", blob: Blob, options?: UpscaleOptions) {
            signal.throwIfAborted();
            const id = ++sequence;
            return new Promise<Blob>((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ id, operation, blob, options }); });
        },
        close,
    };
}
