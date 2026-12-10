import { computeMediaSize, imageSizePresets, parseAspectRatio, parseImageSizeSelection, parsePixelSize } from "./media-size";

/** Encode known presets and pass other values through for the endpoint to validate. */
export function resolveImageRequestSize(size: string): string | undefined {
    const value = String(size || "").trim();
    if (!value || value.toLowerCase() === "auto") return;
    const selection = parseImageSizeSelection(value);
    if (selection?.ratio === "auto") return selection.scale === "auto" ? undefined : selection.scale.toUpperCase();
    const selected = selection ? computeMediaSize(selection.scale, selection.ratio) ?? value : value;
    if (parsePixelSize(selected)) return selected.toLowerCase();
    const ratio = parseAspectRatio(selected);
    if (!ratio) return selected;
    const preset = imageSizePresets["1k"][selected];
    if (preset) return preset;
    const longSide = Math.round(1024 * Math.max(ratio.width, ratio.height) / Math.min(ratio.width, ratio.height) / 16) * 16;
    if (!Number.isSafeInteger(longSide)) return selected;
    return ratio.width >= ratio.height ? `${longSide}x1024` : `1024x${longSide}`;
}

export function nativeImageAspectRatio(size: string) {
    const selection = parseImageSizeSelection(size);
    return selection?.scale === "auto" && selection.ratio !== "auto" ? selection.ratio : undefined;
}

/** Use Gemini's own fields; never infer a nearby tier for a custom pixel size. */
export function resolveGeminiImageConfig(config: { size: string }) {
    const value = String(config.size || "").trim();
    if (!value || value.toLowerCase() === "auto") return {};
    const selection = parseImageSizeSelection(value);
    if (selection) {
        const { ratio, scale } = selection;
        return scale === "auto" && ratio === "auto" ? {} : { imageConfig: {
            ...(ratio !== "auto" ? { aspectRatio: ratio } : {}),
            ...(scale !== "auto" ? { imageSize: scale.toUpperCase() } : {}),
        } };
    }
    if (parsePixelSize(value)) {
        const pixels = value.toLowerCase();
        for (const [scale, presets] of Object.entries(imageSizePresets)) {
            const match = Object.entries(presets).find(([, preset]) => preset === pixels);
            if (match) return { imageConfig: { imageSize: scale.toUpperCase(), aspectRatio: match[0] } };
        }
    }
    return { imageConfig: value.includes(":") ? { aspectRatio: value } : { imageSize: /^\d+k$/i.test(value) ? value.toUpperCase() : value } };
}

export function imageSizeMismatch(expected: string | undefined, image: { width: number; height: number }, expectedAspectRatio?: string) {
    if (!(image.width > 0 && image.height > 0)) return;
    const ratio = expectedAspectRatio && parseAspectRatio(expectedAspectRatio);
    if (ratio) {
        // A native output can round either edge to the nearest whole pixel.
        const { width, height } = image;
        if (Math.round(height * ratio.width / ratio.height) === width || Math.round(width * ratio.height / ratio.width) === height) return;
        return `请求 ${expectedAspectRatio}，上游返回 ${width}×${height}，画幅比例不符。已保留原图。`;
    }
    const pixels = expected && parsePixelSize(expected);
    return pixels && (pixels.width !== image.width || pixels.height !== image.height)
        ? `请求 ${pixels.width}×${pixels.height}，上游返回 ${image.width}×${image.height}。已保留原图，未缩放或重新生成。` : undefined;
}
