import * as ort from "onnxruntime-web/wasm";
import wasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import mjs from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import type { UpscaleOptions } from "./creator-ai";
import { finish8kDetail, guideDetail8k, guideFitsSource, mergeUpscaleDetail, photoStages, reconstruct8kSample, reflectPixel, restoreLuminance, stageGuide, type Pixels } from "@/lib/image-upscale";

// All inference assets are packaged locally. Terminating this worker cancels inference too.
ort.env.wasm.wasmPaths = { wasm, mjs };
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
const models = {
    photo4x: { file: "realesr-general-wdn-x4v3.onnx", sha256: "5e343d085933bfd29c8ad778221002ddadadbbec59311910c35d13f7404eacdd" },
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
function filterWeights(length: number, scale: number, border: number, start: number, origin: number, nativeScale = 3) {
    const factor = Math.min(1, scale / nativeScale);
    const sinc = (x: number) => x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
    return Array.from({ length }, (_, p) => {
        // Use the global output pixel centre. Rounding each tile's local
        // width instead creates gaps or repeated pixels for fractional scales.
        const at = (border - origin) * nativeScale + (start + p + 0.5) * nativeScale / scale - 0.5;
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

const border = 7, tile = inputSide - 2 * border;
const tileCount = (pixels: Pixels) => Math.ceil(pixels.width / tile) * Math.ceil(pixels.height / tile);

function axisTiles(source: number, target: number, native: boolean) {
    const scale = target / source;
    const shared = !native && Number.isInteger(scale) ? filterWeights(tile * scale, scale, border, 0, 0) : undefined;
    const edge = (position: number) => Math.round(Math.min(source, position) * target / source);
    return Array.from({ length: Math.ceil(source / tile) }, (_, index) => {
        const origin = index * tile, start = edge(origin), size = edge(origin + tile) - start;
        return { origin, start, size, taps: native ? [] : shared ?? filterWeights(size, scale, border, start, origin) };
    });
}

// Every 3x3 convolution needs one more pixel of context. Only the centre
// survives the crop, so even the last partial tile sees the same neighbours
// as a single image-wide inference. The network expects planar RGB.
const photoBorder = 34;
async function photoPrediction(session: ort.InferenceSession, bitmap: Pixels, rgb: Uint8ClampedArray,
    x: number, y: number, w: number, h: number) {
    const width = w + photoBorder * 2, height = h + photoBorder * 2, area = width * height;
    const input = new Float32Array(area * 3);
    for (let j = 0; j < height; j++) {
        const row = reflectPixel(y + j - photoBorder, bitmap.height) * bitmap.width;
        for (let i = 0; i < width; i++) {
            const offset = 4 * (row + reflectPixel(x + i - photoBorder, bitmap.width));
            const p = j * width + i;
            input[p] = rgb[offset] / 255;
            input[p + area] = rgb[offset + 1] / 255;
            input[p + 2 * area] = rgb[offset + 2] / 255;
        }
    }
    const tensor = new ort.Tensor("float32", input, [1, 3, height, width]);
    try {
        const result = await session.run({ [session.inputNames[0]]: tensor });
        return result[session.outputNames[0]];
    } finally { tensor.dispose(); }
}

// Back-project only the difference visible at the original resolution.
// Taps are centred on the same source grid across tile boundaries. Work in
// strips so that a 4x photo never needs a second full-size float buffer.
function anchorPhoto(result: ReturnType<typeof surface>, rgb: Uint8ClampedArray, { width, height }: Pixels) {
    const error = new Float32Array(width * height);
    const taps = filterWeights(1, 1, 0, 0, 0, 4)[0];
    const stride = result.canvas.width;
    const pad = -taps[0].index;
    for (let y = 0; y < height; y += tile) {
        const end = Math.min(height, y + tile);
        const top = Math.max(0, y * 4 - pad), bottom = Math.min(height * 4, end * 4 + pad);
        const block = result.ctx.getImageData(0, top, stride, bottom - top).data;
        const horizontal = new Float32Array((bottom - top) * width);
        for (let j = 0; j < bottom - top; j++) for (let x = 0; x < width; x++) {
            let sum = 0;
            for (const { index, weight } of taps) {
                const p = (j * stride + reflectPixel(x * 4 + index, stride)) * 4;
                // Transparent RGB is undefined. Never turn it into a dark edge
                // when comparing the reconstruction to an opaque neighbour.
                if (block[p + 3] !== 255) { sum = NaN; break; }
                sum += (0.299 * block[p] + 0.587 * block[p + 1] + 0.114 * block[p + 2]) * weight;
            }
            horizontal[j * width + x] = sum;
        }
        for (let j = y; j < end; j++) for (let x = 0; x < width; x++) {
            const i = j * width + x, p = i * 4;
            let integrated = 0;
            for (const { index, weight } of taps)
                integrated += horizontal[(reflectPixel(j * 4 + index, height * 4) - top) * width + x] * weight;
            const residual = 0.299 * rgb[p] + 0.587 * rgb[p + 1] + 0.114 * rgb[p + 2] - integrated;
            error[i] = Number.isFinite(residual) && rgb[p + 3] === 255 ? residual : 0;
        }
    }
    const axis = (length: number) => filterWeights(length * 4, 4, 0, 0, 0, 1)
        .map(row => row.map(({ index, weight }) => ({ index: reflectPixel(index, length), weight })));
    const xs = axis(width), ys = axis(height);
    const line = new Float32Array(width);
    for (let y = 0; y < ys.length; y += tile) {
        const strip = result.ctx.getImageData(0, y, stride, Math.min(tile, ys.length - y));
        const data = strip.data;
        for (let j = 0; j < strip.height; j++) {
            for (let x = 0; x < width; x++) {
                let sum = 0;
                for (const tap of ys[y + j]) sum += error[tap.index * width + x] * tap.weight;
                line[x] = sum;
            }
            for (let x = 0; x < stride; x++) {
                const p = (j * stride + x) * 4;
                let sum = 0;
                for (const tap of xs[x]) sum += line[tap.index] * tap.weight;
                const luma = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
                restoreLuminance(luma + sum * (data[p + 3] / 255), data[p], data[p + 1], data[p + 2], data, p);
            }
        }
        result.ctx.putImageData(strip, 0, y);
    }
}

async function reconstructPhoto(bitmap: ImageBitmap, original: ImageBitmap, session: ort.InferenceSession,
    options: UpscaleOptions, photo: boolean, guide: ImageBitmap | undefined, { width, height }: Pixels, onTile: () => void) {
    const detail = options.detail, fine = options.scale === "8k" && detail !== "graphic";
    const side = inputSide, halo = Math.ceil(Math.max(width / bitmap.width, height / bitmap.height));
    const native = photo || width === bitmap.width * 3 && height === bitmap.height * 3;
    const horizontal = axisTiles(bitmap.width, width, native), vertical = axisTiles(bitmap.height, height, native);
    const source = surface(bitmap.width, bitmap.height);
    source.ctx.drawImage(bitmap, 0, 0);
    const rgb = source.ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
    source.canvas.width = 0;
    const result = surface(width, height);
    const textureGuide = fine && guide && guide.width > original.width && guide.height > original.height;
    const margin = textureGuide ? 3 * halo : halo;
    const scratch = surface(tile * halo + 2 * margin, tile * halo + 2 * margin);
    const input = new Float32Array(side * side);
    const tensor = new ort.Tensor("float32", input, [1, 1, side, side]);
    const columns = new Int32Array(side);
    const rows = new Float32Array(native ? 0 : nativeSide * tile * halo);
    try {
        for (const y of vertical) for (const x of horizontal) {
            const w = x.size, h = y.size;
            onTile();
            if (!photo) fillTile(bitmap, rgb, input, columns, x.origin - border, y.origin - border);
            const output = photo
                ? await photoPrediction(session, bitmap, rgb, x.origin, y.origin, w / 4, h / 4)
                : (await session.run({ [session.inputNames[0]]: tensor }))[session.outputNames[0]];
            try {
                const stride = photo ? w + photoBorder * 8 : nativeSide;
                const rowsOut = photo ? h + photoBorder * 8 : nativeSide;
                if (output.dims[1] !== (photo ? 3 : 1) || output.dims[2] !== rowsOut || output.dims[3] !== stride)
                    throw new Error("超分模型输出倍率不一致，已停止处理");
                const values = output.data as Float32Array;
                // Separable Lanczos2 integrates the 3× subpixel predictions
                // directly at destination coordinates, with no full-size 3× intermediate.
                if (!native) for (let sy = y.taps[0][0].index; sy <= y.taps[h - 1].at(-1)!.index; sy++) {
                    for (let dx = 0; dx < w; dx++) {
                        let sum = 0;
                        for (const { index, weight } of x.taps[dx]) sum += values[sy * nativeSide + index] * weight;
                        rows[sy * w + dx] = sum;
                    }
                }
                const left = Math.min(x.start, margin), top = Math.min(y.start, margin);
                const ox = x.start - left, oy = y.start - top;
                const sw = Math.min(width - ox, left + w + margin), sh = Math.min(height - oy, top + h + margin);
                // Carry detail between stages, but always sample alpha and
                // chroma from the original to avoid accumulating edge drift.
                const pixels = sampleTile(original, scratch, width, height, ox, oy, sw, sh);
                const base = luminancePlane(bitmap === original ? pixels.data : sampleTile(bitmap, scratch, width, height, ox, oy, sw, sh).data);
                const ref = guide && sampleTile(guide, scratch, width, height, ox, oy, sw, sh);
                const model = ref && luminancePlane(ref.data);
                const radius = fine ? halo : Math.ceil(halo / 2);
                for (let dy = 0; dy < h; dy++) for (let dx = 0; dx < w; dx++) {
                    let predicted = 0;
                    if (photo) {
                        const p = (dy + photoBorder * 4) * stride + dx + photoBorder * 4, plane = stride * rowsOut;
                        predicted = 0.299 * values[p] + 0.587 * values[p + plane] + 0.114 * values[p + 2 * plane];
                    } else if (native) predicted = values[(dy + border * 3) * nativeSide + dx + border * 3];
                    else for (const { index, weight } of y.taps[dy]) predicted += rows[index * w + dx] * weight;
                    const px = left + dx, py = top + dy, c = py * sw + px;
                    const l = c - Math.min(radius, px), r = c + Math.min(radius, sw - px - 1);
                    const u = c - Math.min(radius, py) * sw, d = c + Math.min(radius, sh - py - 1) * sw;
                    const high = Math.max(base[l], base[r], base[u], base[d], base[c]), low = Math.min(base[l], base[r], base[u], base[d], base[c]);
                    const mean = (base[l] + base[r] + base[u] + base[d]) / 4;
                    const i = c * 4, data = pixels.data;
                    const alpha = Math.min(data[i+3], data[l*4+3], data[r*4+3], data[u*4+3], data[d*4+3]);
                    const reconstructed = fine ? reconstruct8kSample(predicted * 255, base[c], mean, low, high, alpha, detail, photo) : undefined;
                    let target: number;
                    if (textureGuide && model && ref && reconstructed !== undefined) {
                        const a = c - Math.min(margin, px), b = c + Math.min(margin, sw - px - 1);
                        const t = c - Math.min(margin, py) * sw, v = c + Math.min(margin, sh - py - 1) * sw;
                        const coarse = (base[a] + base[b] + base[t] + base[v] + 4 * mean) / 8;
                        const refMean = (model[a] + model[b] + model[t] + model[v] + model[l] + model[r] + model[u] + model[d]) / 8;
                        const range = Math.max(high, base[a], base[b], base[t], base[v]) - Math.min(low, base[a], base[b], base[t], base[v]);
                        target = guideDetail8k(reconstructed, base[c], coarse, range, model[c], refMean,
                            (model[b] - model[a]) - (base[b] - base[a]), (model[v] - model[t]) - (base[v] - base[t]),
                            Math.min(alpha, ref.data[i+3], ref.data[l*4+3], ref.data[r*4+3], ref.data[u*4+3], ref.data[d*4+3]), detail);
                    } else {
                        target = mergeUpscaleDetail(predicted * 255, base[c], mean, high - low, alpha, detail,
                            model && ref ? { center: model[c], mean: (model[l] + model[r] + model[u] + model[d]) / 4,
                                dx: model[r] - model[l], dy: model[d] - model[u], alpha: ref.data[i+3] } : undefined,
                            base[r] - base[l], base[d] - base[u], reconstructed);
                    }
                    restoreLuminance(target, data[i], data[i + 1], data[i + 2], data, i);
                }
                result.ctx.putImageData(pixels, ox, oy, left, top, w, h);
                if (scratch.ctx.isContextLost() || result.ctx.isContextLost()) throw new Error("无法完成原尺寸重建，请释放内存后重试。");
            } finally { output.dispose(); }
        }
        if (photo) {
            progress("8K 重建 · 正在按原图校正明暗");
            anchorPhoto(result, rgb, original);
            if (result.ctx.isContextLost()) throw new Error("无法完成原尺寸重建，请释放内存后重试。");
        }
        return result.canvas;
    } finally {
        tensor.dispose();
        scratch.canvas.width = 0;
    }
}

const textureGrid = ({ width, height }: Pixels) => ({ width: Math.ceil(width / 4), height: Math.ceil(height / 4) });

// Register the prior to exact groups of four output pixels. An odd short edge
// is extended, never stretched. An immutable proxy prevents tile feedback.
function textureInput(ctx: OffscreenCanvasRenderingContext2D, grid: Pixels) {
    const { width, height } = ctx.canvas;
    const rgba = new Uint8ClampedArray(grid.width * grid.height * 4);
    for (let row = 0; row < grid.height; row += tile) {
        const rows = Math.min(grid.height - row, tile);
        const strip = ctx.getImageData(0, row * 4, width, Math.min(rows * 4, height - row * 4));
        const pixels = strip.data;
        for (let y = 0; y < rows; y++) for (let x = 0; x < grid.width; x++) {
            let r = 0, g = 0, b = 0, a = 0;
            for (let j = 0; j < 4; j++) {
                const start = Math.min(strip.height - 1, y * 4 + j) * width;
                for (let i = 0; i < 4; i++) {
                    const p = (start + Math.min(width - 1, x * 4 + i)) * 4;
                    const opacity = pixels[p + 3];
                    r += pixels[p] * opacity;
                    g += pixels[p + 1] * opacity;
                    b += pixels[p + 2] * opacity;
                    a += opacity;
                }
            }
            const k = ((y + row) * grid.width + x) * 4;
            if (a) { rgba[k] = r / a; rgba[k + 1] = g / a; rgba[k + 2] = b / a; }
        }
    }
    return rgba;
}

// Work on immutable input rows and write only the tile core. Keep the last
// original rows across bands so the next band never sees sharpened neighbours.
async function refineOutput(canvas: OffscreenCanvas, grid: Pixels, detail: UpscaleOptions["detail"], onTile: () => void) {
    const ctx = canvas.getContext("2d")!;
    const { width, height } = canvas;
    const session = await loadModel("photo4x");
    const rgba = textureInput(ctx, grid);
    const radius = 8, step = 4 * tile;
    let carry: Uint8ClampedArray | undefined;
    for (let y = 0; y < height; y += step) {
        const h = Math.min(height - y, step), top = Math.min(y, radius);
        const strip = ctx.getImageData(0, y - top, width, top + Math.min(height - y, h + radius));
        if (carry) strip.data.set(carry);
        if (y + h < height) carry = strip.data.slice((top + h - radius) * width * 4, (top + h) * width * 4);
        const base = luminancePlane(strip.data);
        for (let x = 0; x < width; x += step) {
            onTile();
            const w = Math.min(width - x, step);
            // One additional input pixel protects the output-band filter.
            const cols = Math.ceil(w / 4) + 2, rows = Math.ceil(h / 4) + 2;
            const out = await photoPrediction(session, grid, rgba, x / 4 - 1, y / 4 - 1, cols, rows);
            try {
                const stride = (cols + photoBorder * 2) * 4, lines = (rows + photoBorder * 2) * 4;
                if (out.dims[1] !== 3 || out.dims[2] !== lines || out.dims[3] !== stride)
                    throw new Error("超分模型输出倍率不一致，已停止处理");
                const pad = (photoBorder + 1) * 4, plane = stride * lines;
                const values = out.data as Float32Array;
                const luma = new Float32Array(plane);
                for (let i = 0; i < plane; i++)
                    luma[i] = (values[i] * 0.299 + values[i + plane] * 0.587 + values[i + plane * 2] * 0.114) * 255;
                const pixels = strip.data;
                for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
                    const sx = x + i, sy = top + j, c = sy * width + sx, k = c * 4;
                    const p = (pad + j) * stride + pad + i;
                    const l = Math.min(sx, radius), r = Math.min(width - sx - 1, radius);
                    const u = Math.min(sy, radius), d = Math.min(strip.height - sy - 1, radius);
                    const a = Math.min(l, 3), b = Math.min(r, 3), t = Math.min(u, 3), v = Math.min(d, 3);
                    const near = (base[c-a] + base[c+b] + base[c-t*width] + base[c+v*width]) / 4;
                    const predicted = (luma[p-a] + luma[p+b] + luma[p-t*stride] + luma[p+v*stride]) / 4;
                    const left = c-l, right = c+r, up = c-u*width, down = c+d*width;
                    const broad = (base[left] + base[right] + base[up] + base[down]) / 4;
                    const low = Math.min(base[left], base[right], base[up], base[down], near, base[c]);
                    const high = Math.max(base[left], base[right], base[up], base[down], near, base[c]);
                    const alpha = Math.min(pixels[k+3], pixels[left*4+3], pixels[right*4+3], pixels[up*4+3], pixels[down*4+3]);
                    const value = finish8kDetail(base[c], luma[p], predicted, near, broad, low, high, alpha, detail);
                    if (value !== base[c]) restoreLuminance(value, pixels[k], pixels[k+1], pixels[k+2], pixels, k);
                }
            } finally { out.dispose(); }
        }
        ctx.putImageData(strip, 0, y - top, 0, top, width, h);
        if (ctx.isContextLost()) throw new Error("无法完成原尺寸重建，请释放内存后重试。");
    }
}

async function enhancePhoto(original: ImageBitmap, options: UpscaleOptions, guide?: ImageBitmap) {
    const { stages, photo } = photoStages(original, options.scale, options.detail);
    const grid = options.ultra && options.scale === "8k" && options.detail !== "graphic" ? textureGrid(stages.at(-1)!) : undefined;
    const total = tileCount(original) + stages.slice(0, -1).reduce((sum, stage) => sum + tileCount(stage), 0) + (grid ? tileCount(grid) : 0);
    let bitmap = original, completed = 0;
    try {
        for (const [index, target] of stages.entries()) {
            const reference = stageGuide(guide, bitmap, index, options.detail);
            const action = reference ? "正在融合原图与模型细节" : "ESPCN 正在重建细节";
            const firstPhoto = index === 0 && photo;
            const session = await loadModel(firstPhoto ? "photo4x" : "superResolution");
            const label = options.scale === "8k" ? "8K 重建 " + (index + 1) + "/" + stages.length + (firstPhoto ? " · 恢复细纹" : "") : action;
            const canvas = await reconstructPhoto(bitmap, original, session, options, firstPhoto, reference, target, () => {
                progress(label + " · " + (completed + 1) + " / " + total, completed * 100 / total);
                completed++;
            });
            try {
                if (bitmap !== original) bitmap.close();
                if (index === stages.length - 1) {
                    if (grid) await refineOutput(canvas, grid, options.detail, () => {
                        progress("8K 超精细 · 正在重建纹理 " + (completed + 1) + " / " + total, completed * 100 / total);
                        completed++;
                    });
                    progress("正在编码无损 PNG", 100);
                    return await canvas.convertToBlob({ type: "image/png" });
                }
                bitmap = canvas.transferToImageBitmap();
            } finally { canvas.width = 0; }
        }
        throw new Error("未能生成超分图片");
    } finally { if (bitmap !== original) bitmap.close(); }
}

self.onmessage = async ({ data }: MessageEvent<{ id: number; operation: keyof typeof models; blob: Blob; options?: UpscaleOptions }>) => {
    let bitmap: ImageBitmap | undefined, guide: ImageBitmap | undefined;
    try {
        if (data.operation !== "cutout" && data.operation !== "superResolution") throw new Error("未知的本地图像处理方式");
        bitmap = await createImageBitmap(data.blob);
        if (data.options?.guide) {
            guide = await createImageBitmap(data.options.guide);
            if (!guideFitsSource(bitmap, guide)) throw new Error("模型返回的画幅与原图不一致，已保留模型原图，不会强行拉伸融合。可使用本地超分。");
        }
        const blob = data.operation === "cutout" ? await cutout(bitmap, await loadModel("cutout"))
            : data.options ? await enhancePhoto(bitmap, data.options, guide) : await superResolution(bitmap, await loadModel("superResolution"));
        self.postMessage({ id: data.id, blob });
    } catch (error) {
        self.postMessage({ id: data.id, error: error instanceof Error ? error.message : "本地 AI 处理失败，请释放内存后重试" });
    } finally { bitmap?.close(); guide?.close(); }
};
