import { fileTypeFromBlob } from "file-type/core";
import { saveAs } from "file-saver";
import { fetchImageBlob, getImageBlob } from "./image-storage";

export type OriginalImage = { source: Blob | string; storageKey?: string; name: string; extension?: string };
export type ExportPhase = "reading" | "choosing" | "writing";

async function originalBlob({ source, storageKey }: OriginalImage) {
    if (source instanceof Blob) return source;
    // Canvas and studio supply their original, never the thumbnail URL.
    if (/^(blob:|data:image\/)/i.test(source)) {
        try { return await fetchImageBlob(source); }
        catch { if (!storageKey) throw Error("原图已失效"); }
    }
    const stored = storageKey ? await getImageBlob(storageKey) : null;
    if (stored) return stored;
    if (!/^https?:\/\//i.test(source)) throw Error("找不到本机原图");
    return fetchImageBlob(source);
}

function filename(name: string, extension: string) {
    const base = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/\.(png|apng|jpe?g|webp|avif|gif|bmp|tiff?|jxl|heic|heif|ico|svg|image)$/i, "").trim();
    return (base || "画布图片") + "." + extension;
}

const pending = new Map<Blob | string, Promise<"cancelled" | "requested" | "saved">>();
export function exportOriginalImage(input: OriginalImage, phase: (step: ExportPhase) => void) {
    const id = input.storageKey || input.source;
    const current = pending.get(id);
    if (current) return current;
    const action = save(input, phase).finally(() => pending.delete(id));
    pending.set(id, action);
    return action;
}

async function save(input: OriginalImage, phase: (step: ExportPhase) => void) {
    phase("reading");
    const blob = await originalBlob(input);
    if (!blob.size) throw Error("原图为空");
    const detected = input.extension || (await fileTypeFromBlob(blob))?.ext;
    const ext = detected || (blob.type === "image/svg+xml" ? "svg" : blob.type.split("/")[1]);
    if (!/^(png|apng|jpe?g|webp|avif|gif|bmp|tiff?|jxl|heic|heif|ico|svg|image)$/i.test(ext)) throw Error("无法确认原图格式");
    const name = filename(input.name, ext.toLowerCase());
    const bridge = window.oneYesDesktop?.imageExport;
    if (!bridge) {
        // Passing the Blob avoids FileSaver's synchronous cross-origin HEAD.
        saveAs(blob, name);
        return "requested" as const;
    }
    phase("choosing");
    const token = await bridge.select(name, blob.size);
    if (!token) return "cancelled" as const;
    try {
        phase("writing");
        const response = await fetch(`oneyes-canvas://app/image-export/${encodeURIComponent(token)}`, {
            method: "PUT", body: blob, credentials: "omit", redirect: "error",
        });
        if (response.status !== 204) throw Error("未能写入原图");
        return "saved" as const;
    } finally { await bridge.release(token).catch(() => {}); }
}
