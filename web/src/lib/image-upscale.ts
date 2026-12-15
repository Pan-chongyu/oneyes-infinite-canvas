import { resolveImageRequestSize } from "./image-request-size";
import { imageSizePresets, inferMediaRatio, parsePixelSize, selectImageSize } from "./media-size";
import type { CreatorSettings, UpscaleDetail, UpscaleScale } from "../types/creator-tools";

export type Pixels = { width: number; height: number };
export const detailModes = {
    natural: { title: "自然保真", instruction: "保留天然明暗和微小瑕疵，轻度恢复真实纹理，避免把噪点变成颗粒。" },
    texture: { title: "丰富纹理", instruction: "沿已有走向细化发丝、织物纤维、木纹、建筑和远景，保持纹理尺度与透视，不复制花纹或增加新结构。" },
    portrait: { title: "人像", instruction: "锁定面部比例、眼神、皮肤纹路、发际线和神态。保留自然毛孔、睫毛与细发，不美颜磨皮、不改变年龄。" },
    graphic: { title: "图文线稿", instruction: "逐字保留文字、标点、标识、数字和排版，保持线宽、字形和纯色块。只修复边缘锯齿，不补画笔画，不添加纹理。" },
} as const;

export const ultraHdEdge = 7680;

export function upscaleLabel(scale: UpscaleScale) {
    return scale === "8k" ? "8K" : scale + "×";
}

export function upscaleTarget(source: Pixels, scale: UpscaleScale): Pixels {
    if (scale !== "8k") return { width: source.width * scale, height: source.height * scale };
    const edge = Math.max(source.width, source.height);
    return {
        width: Math.round(source.width * ultraHdEdge / edge),
        height: Math.round(source.height * ultraHdEdge / edge),
    };
}

export function validateUpscaleTarget(source: Pixels, scale: UpscaleScale) {
    if (![source.width, source.height].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("原图像素尺寸无效，请更换图片。");
    if (scale !== 2 && scale !== 3 && scale !== 4 && scale !== "8k") throw new Error("请选择有效的超分尺寸");
    if (scale === "8k" && Math.max(source.width, source.height) >= ultraHdEdge)
        throw new Error("原图长边已达到 8K，无需放大。如需更大尺寸，请改选倍率。");
}

// Work back from the exact deliverable. The last pass usually sees only
// 2560 pixels on the long side, even when the input was a tiny thumbnail.
export function upscaleStages(source: Pixels, scale: UpscaleScale) {
    validateUpscaleTarget(source, scale);
    const stages = [upscaleTarget(source, scale)];
    if (scale === "8k") {
        while (stages[0].width > source.width * 3 || stages[0].height > source.height * 3) {
            stages.unshift({
                width: Math.max(source.width, Math.ceil(stages[0].width / 3)),
                height: Math.max(source.height, Math.ceil(stages[0].height / 3)),
            });
        }
    }
    return stages;
}

// The base reconstruction runs the photo prior once on the decoded source.
// Optional output-space texture refinement never replaces the whole picture.
export function photoStages(source: Pixels, scale: UpscaleScale, detail: UpscaleDetail) {
    const exact = upscaleStages(source, scale);
    const edge4 = Math.max(source.width, source.height) * 4;
    if (scale !== "8k" || detail === "graphic" || edge4 > ultraHdEdge) return { stages: exact, photo: false };
    const first = upscaleTarget(source, 4);
    const rest = edge4 === ultraHdEdge ? [] : upscaleStages(first, scale);
    return { stages: [first, ...rest], photo: true };
}

// Once the working image contains the guide's native pixels, resampling the
// same guide again would replace sharper reconstructed bands with soft ones.
export function stageGuide<T extends Pixels>(guide: T | undefined, input: Pixels, stageIndex: number, detail: UpscaleDetail) {
    // Even a same-size model edit can contain new information. The first
    // pass always considers it, including the single-pass 2x/3x/4x paths.
    if (!guide || stageIndex === 0 || detail === "graphic") return guide;
    return guide.width > input.width && guide.height > input.height ? guide : undefined;
}

export function upscalePlan(settings: CreatorSettings, source: Pixels, gemini = false) {
    // An existing explicit request stays model-only. New recipes size the final
    // image from the decoded original independently of the paid detail pass.
    const model = settings.upscaleMethod === "model";
    const detail: UpscaleDetail = settings.upscaleDetail && Object.hasOwn(detailModes, settings.upscaleDetail) ? settings.upscaleDetail : "natural";
    const scale: UpscaleScale = settings.upscaleScale ?? 3;
    const final = upscaleTarget(source, scale);
    if (!model) return { final, scale, detail, size: "", hybrid: false };
    if (settings.upscaleSize) return { final: validateUpscaleSize(settings.upscaleSize, source), scale, detail, size: settings.upscaleSize, hybrid: false };
    const ratio = inferMediaRatio(source.width + "x" + source.height);
    // Custom aspect strings are not native Gemini aspect enums. Preserve the
    // requested tier and supply composition through the original reference.
    const native = gemini && !Object.hasOwn(imageSizePresets["4k"], ratio) ? "auto" : ratio;
    return { final, scale, detail, size: selectImageSize(settings.upscaleTier === "2k" ? "2k" : "4k", native), hybrid: true };
}

export function guideFitsSource(source: Pixels, guide: Pixels) {
    // Match the same 16-pixel grid used when encoding non-native image sizes.
    // Keep native ratios with slightly different output rounding, never stretch
    // a materially different crop into the final picture.
    const name = (image: Pixels) => inferMediaRatio(image.width + "x" + image.height);
    if (name(source) === name(guide)) return true;
    if (Math.round(source.width * guide.height / source.height) === guide.width || Math.round(source.height * guide.width / source.width) === guide.height) return true;
    if (guide.width % 16 || guide.height % 16) return false;
    const fit = Math.sqrt(guide.width * guide.height / (source.width * source.height));
    return Math.round(source.width * fit / 16) === Math.round(guide.width / 16)
        && Math.round(source.height * fit / 16) === Math.round(guide.height / 16)
        && Math.sign(source.width - source.height) === Math.sign(guide.width - guide.height);
}

export function upscaleSizeLabel(pixels: Pixels) {
    return pixels.width + " × " + pixels.height;
}

export function validateUpscaleSize(size: string, source: { width: number; height: number }) {
    const pixels = resolveImageRequestSize(size);
    const dimensions = pixels && parsePixelSize(pixels);
    if (!dimensions) throw new Error("请先选择明确的输出分辨率与比例，或填写目标宽高；超分不使用自动尺寸。");
    if (dimensions.width < source.width || dimensions.height < source.height) throw new Error(`目标尺寸小于原图 ${source.width}×${source.height}，请选择更大的分辨率；不会自动缩小原图。`);
    return dimensions;
}

export function imageUpscalePrompt(size: Pixels | string, extra = "", detail: UpscaleDetail = "natural", source?: Pixels) {
    const target = typeof size === "string" ? size : size.width + "×" + size.height + " 像素";
    const frame = source ? "原图为 " + source.width + "×" + source.height + "，保留四边及主体相对位置，像素细节与原图对齐。" : "";
    return [
        "以唯一的参考原图为准，进行高保真超分辨率修复，仅输出一张完整的 " + target + " 图片。" + frame,
        "保持原有构图、镜头、身份、五官、文字、物体数量、光影与色彩。不裁剪、不扩图、不拉伸、不换背景或增删元素。",
        detailModes[detail].instruction,
        "保留细密、方向连续的真实纹理和低反差细节。区分纹理与压缩噪声，避免大面积降噪、磨皮、油画涂抹、假颗粒及重复纹样。",
        "去除压缩块、色噪和锯齿。保留局部反差，不加锐化白边、光晕、水印或对比边框。无法辨认的部分不要猜测。",
        extra.trim() ? "用户的细节要求：" + extra.trim() : "",
    ].filter(Boolean).join("\n");
}

/** Blend only the detail band of a registered guide. Disagreement in local
 * structure, flat areas and translucent edges suppress transferred texture.
 * The model never supplies absolute colour, opacity, or low-frequency shapes. */
export function mergeUpscaleDetail(predicted: number, original: number, mean: number, range: number,
    opacity: number, detail: UpscaleDetail, guide?: { center: number; mean: number; dx: number; dy: number; alpha: number },
    dx = 0, dy = 0, reconstructed?: number) {
    const coverage = opacity / 255;
    const activity = range / (range + 12);
    const protection = detail === "graphic" ? 0.16 : detail === "portrait" ? 0.33 : detail === "texture" ? 0.78 : 0.5;
    // The ESPCN residual is bounded by the local edge contrast. In flat or
    // transparent regions use the sampled source, not predicted dark borders.
    const limit = range * 0.48;
    const local = reconstructed ?? original + Math.max(-limit, Math.min(limit, predicted - original)) * coverage * activity;
    if (!guide || !range || !opacity || !guide.alpha) return local;
    const difference = Math.abs(guide.mean - mean) + Math.abs(guide.dx - dx) + Math.abs(guide.dy - dy);
    const agreement = 1 / (1 + (difference / (12 + range * 0.22)) ** 2);
    const residual = guide.center - guide.mean - (local - mean);
    const bound = Math.min(24, range * 0.4);
    const amount = protection * (reconstructed === undefined ? activity : Math.sqrt(activity)) * agreement * coverage * (guide.alpha / 255);
    return local + Math.max(-bound, Math.min(bound, residual)) * amount;
}

// Preserve subpixel contrasts in successive 8K passes. A limit derived from
// the neighbourhood (rather than a global sharpness gain) protects flat areas
// and dark/light edges. Opacity always comes from the original.
export function reconstruct8kSample(prediction: number, center: number, mean: number, low: number, high: number,
    alpha: number, detail: UpscaleDetail, photo: boolean) {
    if (!Number.isFinite(prediction)) throw new Error("超分模型返回无效像素，已停止处理");
    const span = high - low;
    if (!span || !alpha) return center;
    const coverage = alpha / 255;
    const confidence = span / (span + (photo ? 3 : 6));
    const influence = detail === "portrait" ? 0.78 : detail === "texture" ? 1 : 0.94;
    const headroom = Math.min(4, span * 0.06);
    const estimate = Math.max(low - headroom, Math.min(high + headroom, prediction));
    const reconstructed = center + (estimate - center) * confidence * influence;
    // Keep subtle features that the next pass would otherwise smooth out.
    // Do not steepen monotone gradients or overshoot isolated extrema.
    const band = center - mean;
    const gain = detail === "texture" ? 0.55 : detail === "portrait" ? 0.18 : 0.35;
    const correction = !photo && (estimate - center) * band <= 0 ? band * gain * confidence : 0;
    const bounded = Math.max(low - headroom, Math.min(high + headroom, reconstructed + correction));
    return center + (bounded - center) * coverage;
}

// Measure alignment at a coarser scale than the texture being recovered.
// Fine, alternating lines need not already exist in the low-resolution input.
export function guideDetail8k(local: number, center: number, mean: number, range: number,
    ref: number, refMean: number, dxError: number, dyError: number, alpha: number, detail: UpscaleDetail) {
    if (!range || !alpha || detail === "graphic") return local;
    const mismatch = Math.abs(mean - refMean) + (Math.abs(dxError) + Math.abs(dyError)) * 0.5;
    const trust = 1 / (1 + (mismatch / (18 + 0.28 * range)) ** 2);
    const weight = detail === "texture" ? 0.94 : detail === "portrait" ? 0.48 : 0.78;
    const difference = (ref - refMean) - (center - mean);
    const bound = Math.min(28, range);
    const transfer = Math.max(-bound, Math.min(bound, difference));
    return local + transfer * trust * weight * (alpha / 255) * range / (range + 4);
}

// The last 4x inference contributes only the band missing at output scale.
// Reject shifted edges, opposite slopes and strong DC changes. Texture is
// bounded by the local range, so blank areas never acquire synthetic grit.
export function finish8kDetail(base: number, prediction: number, predictedMean: number, fineMean: number,
    broadMean: number, low: number, high: number, alpha: number, detail: UpscaleDetail) {
    if (!Number.isFinite(prediction + predictedMean)) throw new Error("超分模型返回无效像素，已停止处理");
    const range = high - low;
    if (range <= 0 || !alpha || detail === "graphic") return base;
    const band = prediction - predictedMean, existing = base - fineMean;
    const trust = 1 / (1 + ((predictedMean - fineMean) / (4 + range * 0.13)) ** 2);
    const shared = existing * band >= 0 ? Math.sign(band) * Math.min(Math.abs(existing), Math.abs(band)) : 0;
    const extra = existing * band < 0 ? band / (1 + Math.abs(existing) * 2) : band - shared;
    const strength = detail === "texture" ? 1 : detail === "portrait" ? 0.42 : 0.74;
    const gain = strength * (alpha / 255) * range / (range + 4);
    const rolloff = 1 / (1 + range / 32);
    const localContrast = (base - broadMean) * 0.72 * rolloff;
    const delta = (extra * trust * 1.55 + localContrast) * gain;
    const limit = Math.min(10, range * 0.36);
    const corrected = base + Math.max(-limit, Math.min(limit, delta));
    return Math.max(Math.min(base, low), Math.min(Math.max(base, high), corrected));
}

/** Reflection excludes a duplicate boundary pixel (reflect-101), including 1px images. */
export function reflectPixel(index: number, length: number) {
    if (length <= 1) return 0;
    const period = 2 * (length - 1), value = ((index % period) + period) % period;
    return value < length ? value : period - value;
}

/** Fit chroma to the predicted Y gamut without independently clipping RGB hues. */
export function restoreLuminance(y: number, r: number, g: number, b: number, pixels: Uint8ClampedArray, index: number) {
    if (!Number.isFinite(y)) throw new Error("超分模型返回无效像素，已停止处理");
    const luminance = Math.max(0, Math.min(255, y));
    const baseline = 0.299 * r + 0.587 * g + 0.114 * b;
    const cr = r - baseline, cg = g - baseline, cb = b - baseline;
    let saturation = 1;
    if (cr > 0) saturation = Math.min(saturation, (255 - luminance) / cr);
    if (cg > 0) saturation = Math.min(saturation, (255 - luminance) / cg);
    if (cb > 0) saturation = Math.min(saturation, (255 - luminance) / cb);
    if (cr < 0) saturation = Math.min(saturation, -luminance / cr);
    if (cg < 0) saturation = Math.min(saturation, -luminance / cg);
    if (cb < 0) saturation = Math.min(saturation, -luminance / cb);
    pixels[index] = Math.round(luminance + cr * saturation);
    pixels[index + 1] = Math.round(luminance + cg * saturation);
    pixels[index + 2] = Math.round(luminance + cb * saturation);
}
