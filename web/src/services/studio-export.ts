import { zip } from "fflate";
import { creatorSourceBlob, originalSource } from "./creator-media";
import { packageOriginal, savePackage, type PackageFile } from "./desktop-archives";
import { exportName } from "@/lib/canvas/studio";
import type { CanvasNodeData } from "@/types/canvas";

export function exportStudioSources(sources: CanvasNodeData[], signal: AbortSignal): Promise<Blob>;
export function exportStudioSources(sources: CanvasNodeData[], signal: AbortSignal, filename: string): Promise<Blob | undefined>;
export async function exportStudioSources(sources: CanvasNodeData[], signal: AbortSignal, filename?: string) {
    if (!sources.length) throw Error("请先选择要导出的素材");
    const native = filename && window.oneYesDesktop?.archives;
    const entries: PackageFile[] = [];
    const files: Record<string, Uint8Array> = {},
        manifest = [];
    for (const [index, node] of sources.entries()) {
        signal.throwIfAborted();
        const prefix = `${String(index + 1).padStart(3, "0")}-${exportName(node.title)}`;
        if (["image", "video", "audio"].includes(node.type)) {
            const key = originalSource(node)?.storageKey;
            const blob = (native && key ? await packageOriginal(key) : undefined) ?? await creatorSourceBlob(node, signal);
            const extension =
                (
                    {
                        "image/png": "png",
                        "image/jpeg": "jpg",
                        "image/webp": "webp",
                        "image/gif": "gif",
                        "video/mp4": "mp4",
                        "video/webm": "webm",
                        "audio/mpeg": "mp3",
                        "audio/wav": "wav",
                        "audio/x-wav": "wav",
                        "audio/ogg": "ogg",
                        "audio/flac": "flac",
                    } as Record<string, string>
                )[blob.type] || "bin";
            const name = `${prefix}.${extension}`;
            if (native) entries.push({ name, data: blob });
            else if (blob instanceof Blob) files[name] = new Uint8Array(await blob.arrayBuffer());
        } else {
            const text = node.metadata?.content || node.metadata?.prompt || "";
            if (native) entries.push({ name: `${prefix}.txt`, data: text });
            else files[`${prefix}.txt`] = new TextEncoder().encode(text);
        }
        const metadata = node.metadata || {};
        // Explicit export fields only. Never serialize arbitrary node config or keys.
        manifest.push({ name: node.title, type: node.type, prompt: metadata.prompt, model: metadata.model, size: metadata.size, quality: metadata.quality, width: metadata.naturalWidth, height: metadata.naturalHeight });
    }
    const json = JSON.stringify(manifest, null, 2);
    if (native && filename) {
        await savePackage(filename, [...entries, { name: "素材参数.json", data: json }], signal);
        return;
    }
    files["素材参数.json"] = new TextEncoder().encode(json);
    signal.throwIfAborted();
    return new Promise<Blob>((resolve, reject) => {
        const cancel = zip(files, { level: 0 }, (error, data) => {
            signal.removeEventListener("abort", abort);
            error ? reject(error) : resolve(new Blob([data as Uint8Array<ArrayBuffer>], { type: "application/zip" }));
        });
        const abort = () => {
            cancel();
            reject(new DOMException("已取消导出", "AbortError"));
        };
        signal.addEventListener("abort", abort, { once: true });
    });
}
