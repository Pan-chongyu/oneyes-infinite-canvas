import { guideFitsSource, upscaleTarget, validateUpscaleTarget } from "@/lib/image-upscale";
import type { CreatorProgress } from "@/types/creator-tools";
import type { UpscaleOptions } from "./creator-ai";
import { nativeImageSize } from "./desktop-library";

// Receives only local files. The compatibility path cannot reach model submission.
export async function desktopPhoto(blob: Blob, options: UpscaleOptions, signal: AbortSignal, progress: (value: CreatorProgress) => void) {
    const media = typeof window !== "undefined" && window.oneYesDesktop?.media;
    if (!media) return;
    const { scale, detail, guide, ultra } = options;
    const source = await nativeImageSize(blob, signal);
    if (!source) return;
    validateUpscaleTarget(source, scale);
    if (guide) {
        const reference = await nativeImageSize(guide, signal);
        if (!reference) return;
        if (!guideFitsSource(source, reference)) {
            throw Error("模型返回的画幅与原图不一致，已保留模型原图，不会强行拉伸融合。可使用本地超分。");
        }
    }
    const target = upscaleTarget(source, scale);
    const inputs = guide ? [blob, guide] : [blob];
    let id: string | undefined;
    let unsubscribe: (() => void) | undefined;
    let released: Promise<void> | undefined;
    const stop = () => { if (id) released ??= media.release(id).catch(() => {}); };
    try {
        signal.throwIfAborted();
        id = await media.create("imageSuperResolution", inputs.length, { scale, detail, ultra });
        signal.throwIfAborted();
        signal.addEventListener("abort", stop, { once: true });
        unsubscribe = media.subscribe(state => { if (state.id === id && !signal.aborted) progress(state); });
        const root = "oneyes-canvas://app/media-tools/" + id;
        for (const [index, input] of inputs.entries()) {
            const response = await fetch(root + "/input/" + index, { method: "PUT", body: input, signal });
            if (!response.ok) return;
        }
        const result = await media.start(id);
        signal.throwIfAborted();
        const file = result.data?.[0];
        if (!file || file.name !== "result.png" || file.kind !== "image" ||
            file.width !== target.width || file.height !== target.height) return;
        const response = await fetch(root + "/output/result.png", { signal });
        if (!response.ok || response.headers.get("content-type") !== "image/png") return;
        const output = await response.blob();
        if (output.size === file.bytes && output.size > 0) return output;
    } catch {
        signal.throwIfAborted();
    } finally {
        signal.removeEventListener("abort", stop);
        unsubscribe?.();
        stop();
        await released;
        signal.throwIfAborted();
    }
}
