import * as ort from "onnxruntime-web/wasm";
import wasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import mjs from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import type { UpscaleOptions } from "./creator-ai";
import { guideFitsSource, mergeUpscaleDetail, reflectPixel, restoreLuminance } from "@/lib/image-upscale";

// All inference assets are packaged locally. Terminating this worker cancels inference too.
ort.env.wasm.wasmPaths = { wasm, mjs };
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
const models = {
    cutout: { file: "u2netp.onnx", sha256: "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8" },
    superResolution: { file: "espcn-3x.onnx", sha256: "85f36ff88cc504a24af5e0602148bc56a8aa09a58eca8c0da2756f3e8186035e" },
};
const sessions = new Map<keyof typeof models, Promise<ort.InferenceSession>>();
const progress = (stage: string, value?: number) => self.postMessage({ stage, progress: value });
async function loadModel(operation: keyof typeof models) {
    const current = sessions.get(operation);
    if (current) return current;
    const pending = (async () => {
        progress("正在加载本地 AI 模型");
        const model = models[operation];
        const response = await fetch(new URL(`${import.meta.env.BASE_URL}models/${model.file}`, self.location.origin));
        if (!response.ok) throw new Error("本地 AI 模型缺失，请重新安装最新版");
        const bytes = await response.arrayBuffer();
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), value => value.toString(16).padStart(2, "0")).join("");
        if (digest !== model.sha256) throw new Error("本地 AI 模型校验失败，请重新安装最新版");
        return ort.InferenceSession.create(bytes, { executionProviders: ["wasm"] });
    })();
    sessions.set(operation, pending);
    try { return await pending; } catch (error) { sessions.delete(operation); throw error; }
}
function surface(width: number, height: number) {
    const canvas = new OffscreenCanvas(width, height), ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("当前设备无法创建原尺寸图像，请关闭部分应用释放内存后重试");
    return { canvas, ctx };
}
const clamp = (value: number) => Math.max(0, Math.min(255, Math.round(value)));

async function cutout(bitmap: ImageBitmap, session: ort.InferenceSession) {
    const side = 320, area = side * side;
    const sample = surface(side, side);
    sample.ctx.drawImage(bitmap, 0, 0, side, side);
    const rgb = sample.ctx.getImageData(0, 0, side, side).data;
    let maximum = 0;
    for (let i = 0; i < rgb.length; i += 4) maximum = Math.max(maximum, rgb[i], rgb[i + 1], rgb[i + 2]);
    const tensor = new Float32Array(3 * area), means = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (let i = 0; i < area; i++) for (let c = 0; c < 3; c++) tensor[c * area + i] = (rgb[i * 4 + c] / (maximum || 255) - means[c]) / std[c];
    progress("U²-Netp 正在识别主体");
    const prediction = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", tensor, [1, 3, side, side]) });
    const output = prediction[session.outputNames[0]].data as Float32Array;
    if (output.length !== area) throw new Error("抠图模型输出尺寸异常");
    let low = Infinity, high = -Infinity;
    for (const value of output) { low = Math.min(low, value); high = Math.max(high, value); }
    if (!Number.isFinite(low) || !Number.isFinite(high)) throw new Error("抠图模型返回无效蒙版");
    const mask = sample.ctx.createImageData(side, side);
    for (let i = 0; i < area; i++) {
        const value = clamp((high > low ? (output[i] - low) / (high - low) : output[i]) * 255);
        mask.data.set([value, value, value, 255], i * 4);
    }
    sample.ctx.putImageData(mask, 0, 0);
    const result = surface(bitmap.width, bitmap.height);
    result.ctx.drawImage(sample.canvas, 0, 0, bitmap.width, bitmap.height);
    const alpha = result.ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    result.ctx.clearRect(0, 0, bitmap.width, bitmap.height);
    result.ctx.drawImage(bitmap, 0, 0);
    const pixels = result.ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    for (let i = 0; i < pixels.data.length; i += 4) pixels.data[i + 3] = clamp(pixels.data[i + 3] * alpha[i] / 255);
    result.ctx.putImageData(pixels, 0, 0);
    return result.canvas.convertToBlob({ type: "image/png" });
}

// Both still images and video frames use the same luminance and reflection
// rules. Reuse the fixed-shape input and column mapping across inference tiles.
const inputSide = 224;
function fillTile(bitmap: ImageBitmap, rgb: Uint8ClampedArray, input: Float32Array, columns: Int32Array, left: number, top: number) {
    for (let dx = 0; dx < inputSide; dx++) columns[dx] = reflectPixel(left + dx, bitmap.width);
    for (let dy = 0; dy < inputSide; dy++) {
        const sy = reflectPixel(top + dy, bitmap.height);
        for (let dx = 0; dx < inputSide; dx++) {
            const i = (sy * bitmap.width + columns[dx]) * 4;
            input[dy * inputSide + dx] = (0.299 * rgb[i] + 0.587 * rgb[i + 1] + 0.114 * rgb[i + 2]) / 255;
        }
    }
}

async function superResolution(bitmap: ImageBitmap, session: ort.InferenceSession) {
    const scale = 3;
    const source = surface(bitmap.width, bitmap.height);
    source.ctx.drawImage(bitmap, 0, 0);
    const result = surface(bitmap.width * scale, bitmap.height * scale);
    // ESPCN predicts luminance. Chroma and alpha retain the source content with smooth sampling.
    result.ctx.imageSmoothingEnabled = true;
    result.ctx.imageSmoothingQuality = "high";
    result.ctx.drawImage(bitmap, 0, 0, result.canvas.width, result.canvas.height);
    const rgb = source.ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    // Overlapping tiles bound inference working memory, never the user's input dimensions.
    // The pinned ESPCN has four convolutions (5/3/3/3): discard five source
    // pixels on each tile edge so zero padding never leaks into an internal join.
    // The published ESPCN model has a fixed 224 × 224 input. Pad edge tiles;
    // do not resize the source to the model input or cap the source dimensions.
    const side = inputSide, overlap = 5, tile = side - 2 * overlap;
    const total = Math.ceil(bitmap.width / tile) * Math.ceil(bitmap.height / tile);
    // Reuse the fixed-shape tensor across tiles; inference consumes it before the next fill.
    const input = new Float32Array(side * side);
    const tensor = new ort.Tensor("float32", input, [1, 1, side, side]);
    const columns = new Int32Array(side);
    let completed = 0;
    for (let y = 0; y < bitmap.height; y += tile) for (let x = 0; x < bitmap.width; x += tile) {
        fillTile(bitmap, rgb, input, columns, x - overlap, y - overlap);
        progress(`ESPCN 3× 正在增强细节 · ${completed + 1} / ${total}`, completed / total * 100);
        const prediction = await session.run({ [session.inputNames[0]]: tensor });
        const output = prediction[session.outputNames[0]];
        if (output.dims[2] !== side * scale || output.dims[3] !== side * scale) throw new Error("超分模型输出倍率不一致，已停止处理");
        const w = Math.min(tile, bitmap.width - x) * scale, h = Math.min(tile, bitmap.height - y) * scale;
        const pixels = result.ctx.getImageData(x * scale, y * scale, w, h);
        const values = output.data as Float32Array;
        for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) {
            const index = (dy * w + dx) * 4;
            const luminance = values[(overlap * scale + dy) * side * scale + overlap * scale + dx] * 255;
            const r = pixels.data[index], g = pixels.data[index + 1], b = pixels.data[index + 2];
            restoreLuminance(luminance, r, g, b, pixels.data, index);
        }
        result.ctx.putImageData(pixels, x * scale, y * scale);
        completed++;
    }
    return result.canvas.convertToBlob({ type: "image/png" });
}

// Image-only reconstruction. The video worker keeps the original native 3×
// sampling path. Include the full five-pixel ONNX context plus the resampling
// filter radius, so no sample ever reads another tile's padding.
const nativeSide = inputSide * 3;
function filterWeights(length: number, scale: number, border: number) {
    const factor = Math.min(1, scale / 3);
    const sinc = (x: number) => x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    return Array.from({ length }, (_, p) => {
        const at = border * 3 + (p + 0.5) * 3 / scale - 0.5;
        const taps: { index: number; weight: number }[] = [];
        let sum = 0;
        for (let i = Math.ceil(at - 2 / factor); i <= Math.floor(at + 2 / factor); i++) {
            const d = (at - i) * factor, weight = sinc(d) * sinc(d / 2);
            taps.push({ index: i, weight });
            sum += weight;
        }
        for (const tap of taps) tap.weight /= sum;
        return taps;
    });
}

function sampleTile(bitmap: ImageBitmap, scratch: ReturnType<typeof surface>, width: number, height: number, x: number, y: number, w: number, h: number) {
    const { ctx } = scratch;
    ctx.clearRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    // The same image transform is used for every block, including partial tiles.
    ctx.drawImage(bitmap, -x, -y, width, height);
    return ctx.getImageData(0, 0, w, h);
}

function luminancePlane(rgba: Uint8ClampedArray) {
    const plane = new Float32Array(rgba.length / 4);
    for (let i = 0; i < plane.length; i++) {
        const k = i * 4;
        plane[i] = 0.299 * rgba[k] + 0.587 * rgba[k + 1] + 0.114 * rgba[k + 2];
    }
    return plane;
}

async function enhancePhoto(bitmap: ImageBitmap, session: ort.InferenceSession, options: UpscaleOptions, guide?: ImageBitmap) {
    const { scale, detail } = options;
    if (scale !== 2 && scale !== 3 && scale !== 4) throw new Error("请选择有效的超分倍率");
    const width = bitmap.width * scale, height = bitmap.height * scale;
    const side = inputSide, border = 7, tile = side - 2 * border, halo = scale;
    const source = surface(bitmap.width, bitmap.height);
    source.ctx.drawImage(bitmap, 0, 0);
    const rgb = source.ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    source.canvas.width = 0;
    const result = surface(width, height);
    const scratch = surface((tile + 2) * scale, (tile + 2) * scale);
    const total = Math.ceil(bitmap.width / tile) * Math.ceil(bitmap.height / tile);
    const input = new Float32Array(side * side);
    const tensor = new ort.Tensor("float32", input, [1, 1, side, side]);
    const columns = new Int32Array(side);
    const taps = scale === 3 ? [] : filterWeights(tile * scale, scale, border);
    const rows = new Float32Array(scale === 3 ? 0 : nativeSide * tile * scale);
    let completed = 0;
    try {
        for (let y = 0; y < bitmap.height; y += tile) for (let x = 0; x < bitmap.width; x += tile) {
            const w = Math.min(tile, bitmap.width - x) * scale, h = Math.min(tile, bitmap.height - y) * scale;
            const stage = guide ? "正在融合原图与模型细节" : "ESPCN 正在重建细节";
            progress(stage + " · " + (completed + 1) + " / " + total, completed * 100 / total);
            fillTile(bitmap, rgb, input, columns, x - border, y - border);
            const prediction = await session.run({ [session.inputNames[0]]: tensor });
            const output = prediction[session.outputNames[0]];
            try {
                if (output.dims[2] !== nativeSide || output.dims[3] !== nativeSide) throw new Error("超分模型输出倍率不一致，已停止处理");
                const values = output.data as Float32Array;
                // Separable Lanczos2 integrates the 3× subpixel predictions
                // directly at destination coordinates, with no full-size 3× intermediate.
                if (scale !== 3) for (let sy = taps[0][0].index; sy <= taps[h - 1].at(-1)!.index; sy++) {
                    for (let dx = 0; dx < w; dx++) {
                        let sum = 0;
                        for (const { index, weight } of taps[dx]) sum += values[sy * nativeSide + index] * weight;
                        rows[sy * w + dx] = sum;
                    }
                }
                const left = Math.min(x * scale, halo), top = Math.min(y * scale, halo);
                const ox = x * scale - left, oy = y * scale - top;
                const sw = Math.min(width - ox, left + w + halo), sh = Math.min(height - oy, top + h + halo);
                const pixels = sampleTile(bitmap, scratch, width, height, ox, oy, sw, sh);
                const ref = guide && sampleTile(guide, scratch, width, height, ox, oy, sw, sh);
                const base = luminancePlane(pixels.data), model = ref && luminancePlane(ref.data);
                const radius = Math.ceil(scale / 2);
                for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) {
                    let predicted = 0;
                    if (scale === 3) predicted = values[(dy + border * 3) * nativeSide + dx + border * 3];
                    else for (const { index, weight } of taps[dy]) predicted += rows[index * w + dx] * weight;
                    const px = left + dx, py = top + dy, c = py * sw + px;
                    const l = c - Math.min(radius, px), r = c + Math.min(radius, sw - px - 1);
                    const u = c - Math.min(radius, py) * sw, d = c + Math.min(radius, sh - py - 1) * sw;
                    const range = Math.max(base[l], base[r], base[u], base[d], base[c]) - Math.min(base[l], base[r], base[u], base[d], base[c]);
                    const i = c * 4, data = pixels.data;
                    const target = mergeUpscaleDetail(predicted * 255, base[c], (base[l] + base[r] + base[u] + base[d]) / 4,
                        range, Math.min(data[i+3], data[l*4+3], data[r*4+3], data[u*4+3], data[d*4+3]), detail,
                        model && ref ? { center: model[c], mean: (model[l] + model[r] + model[u] + model[d]) / 4,
                            dx: model[r] - model[l], dy: model[d] - model[u], alpha: ref.data[i+3] } : undefined,
                        base[r] - base[l], base[d] - base[u]);
                    restoreLuminance(target, data[i], data[i + 1], data[i + 2], data, i);
                }
                result.ctx.putImageData(pixels, ox, oy, left, top, w, h);
                completed++;
            } finally { output.dispose(); }
        }
        progress("正在编码无损 PNG", 100);
        return await result.canvas.convertToBlob({ type: "image/png" });
    } finally {
        tensor.dispose();
        scratch.canvas.width = 0;
        result.canvas.width = 0;
    }
}

self.onmessage = async ({ data }: MessageEvent<{ id: number; operation: keyof typeof models; blob: Blob; options?: UpscaleOptions }>) => {
    let bitmap: ImageBitmap | undefined, guide: ImageBitmap | undefined;
    try {
        if (!models[data.operation]) throw new Error("未知的本地图像处理方式");
        const session = await loadModel(data.operation);
        bitmap = await createImageBitmap(data.blob);
        if (data.options?.guide) {
            guide = await createImageBitmap(data.options.guide);
            if (!guideFitsSource(bitmap, guide)) throw new Error("模型返回的画幅与原图不一致，已保留模型原图，不会强行拉伸融合。可使用本地超分。");
        }
        const blob = data.operation === "cutout" ? await cutout(bitmap, session)
            : data.options ? await enhancePhoto(bitmap, session, data.options, guide) : await superResolution(bitmap, session);
        self.postMessage({ id: data.id, blob });
    } catch (error) {
        self.postMessage({ id: data.id, error: error instanceof Error ? error.message : "本地 AI 处理失败，请释放内存后重试" });
    } finally { bitmap?.close(); guide?.close(); }
};
