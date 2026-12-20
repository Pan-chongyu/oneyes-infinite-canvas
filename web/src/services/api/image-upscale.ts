import { nativeImageSize } from "../desktop-library";
import { imageUpscalePrompt, upscalePlan, validateUpscaleTarget } from "@/lib/image-upscale";
import { resolveImageRequestSize } from "@/lib/image-request-size";
import { parsePixelSize } from "@/lib/media-size";
import { buildGenerationConfig } from "@/lib/canvas/canvas-generation-helpers";
import { resolveModelChannel, useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { uploadImage } from "@/services/image-storage";
import type { CreatorSettings } from "@/types/creator-tools";

/** Snapshot the exact source before a single reference edit. The paid pass
 * supplies detail, while the final scale is relative to the original pixels. */
export async function prepareModelUpscale(base: AiConfig, settings: CreatorSettings, blob: Blob, signal: AbortSignal) {
    const config = { ...buildGenerationConfig(base, undefined, "image"), count: "1", quality: "high", background: "", systemPrompt: "" };
    if (settings.upscaleModel) config.model = settings.upscaleModel;
    if (!useConfigStore.getState().isAiConfigReady(config, config.model, "image")) throw new Error("请先选择生图模型并配置 API Key。");
    const gemini = resolveModelChannel(config, config.model).apiFormat === "gemini";
    let source = await nativeImageSize(blob, signal);
    if (!source) {
        const bitmap = await createImageBitmap(blob);
        source = { width: bitmap.width, height: bitmap.height };
        bitmap.close();
    }
    const plan = upscalePlan(settings, source, gemini);
    if (plan.hybrid) validateUpscaleTarget(source, plan.scale);
    config.size = plan.size;
    const target = resolveImageRequestSize(plan.size)!;
    const request = gemini && plan.hybrid ? plan.size.split("@")[0].toUpperCase() : parsePixelSize(target) || target;
    signal.throwIfAborted();
    const original = await uploadImage(blob, { signal });
    if (!original.storageKey) throw new Error("无法保存参考原图，已停止提交，请释放本机存储后重试。");
    const recipe = plan.hybrid ? { source, scale: plan.scale, detail: plan.detail, storageKey: original.storageKey,
        ultra: plan.scale === "8k" && plan.detail !== "graphic" && settings.upscaleUltra === true } : undefined;
    const prompt = imageUpscalePrompt(request, settings.upscalePrompt, plan.detail, source);
    return { config, prompt, recipe, references: [{ id: "upscale-original", name: "超分参考原图", type: original.mimeType, dataUrl: original.url, storageKey: original.storageKey }] };
}
