import localforage from "localforage";
import { imageOriginals as store, nativeImagePreview, nativeImageSize, workspace } from "./desktop-library";

import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { withLocalProxy } from "@/stores/use-config-store";
import { createImageThumbnail } from "@/lib/image-thumbnail";
import type { ImageTransferProgress } from "@/types/image";
import { markMediaChanged } from "./media-revisions";
import { creationStorage } from "./creation-storage";

export type UploadedImage = {
    resolutionWarning?: string;
    url: string;
    storageKey?: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

const previewStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_previews" });
const imageLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_logs" });
const videoLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "video_generation_logs" });
const imageTaskStore = localforage.createInstance({ name: "infinite-canvas", storeName: "image_tasks" });
const objectUrls = new Map<string, string>();
const storedImages = new Map<string, UploadedImage>();
const previewUrls = new Map<string, string>();
const previewListeners = new Set<() => void>();
let previewRevision = 0;
let previewQueue: Promise<unknown> = Promise.resolve();
const previewJobs = new Map<string, object>();
const previewNotNeeded = new Set<string>();
const IMAGE_PREVIEW_VERSION = 1;
const IMAGE_RESPONSE_ERROR = "ImageResponseError";

type StoredImagePreview = { version: number; blob?: Blob };

type ImageReadOptions = { inbox?: { bytes: number; width?: number; height?: number }; signal?: AbortSignal; storageKey?: string; onProgress?: (value: ImageTransferProgress) => void; onSaving?: () => void };

export async function uploadImage(input: string | Blob, options?: ImageReadOptions): Promise<UploadedImage> {
    throwIfAborted(options?.signal);
    if (options?.storageKey) {
        const known = storedImages.get(options.storageKey);
        if (known) return known;
        const cached = await getImageBlob(options.storageKey);
        throwIfAborted(options.signal);
        if (cached) {
            const url = objectUrls.get(options.storageKey) || URL.createObjectURL(cached);
            objectUrls.set(options.storageKey, url);
            const meta = await loadImageMeta(url, options, cached);
            if (!meta) throw new Error(i18n.t("common.imageReadFailed"));
            const image = { url, storageKey: options.storageKey, ...meta, bytes: cached.size, mimeType: cached.type.startsWith("image/") ? cached.type : "" };
            storedImages.set(options.storageKey, image);
            queueImagePreview(options.storageKey);
            return image;
        }
    }
    if (typeof input !== "string") return storeImage(input, options);

    let blob: Blob;
    try {
        blob = await fetchImageBlob(input, options);
    } catch (error) {
        if (options?.storageKey || options?.signal?.aborted || isNamedError(error, IMAGE_RESPONSE_ERROR) || !/^https?:\/\//i.test(input)) throw error;
        const meta = await loadImageMeta(input, options);
        if (!meta) throw error;
        return { url: input, width: meta.width, height: meta.height, bytes: 0, mimeType: "" };
    }
    if (options?.inbox && blob.size !== options.inbox.bytes) throw namedError(IMAGE_RESPONSE_ERROR);
    return storeImage(blob, options);
}

async function storeImage(blob: Blob, options?: ImageReadOptions): Promise<UploadedImage> {
    options?.onSaving?.();
    const storageKey = options?.storageKey || `image:${nanoid()}`;
    const url = URL.createObjectURL(blob);
    let stored = false;
    try {
        options?.onProgress?.({ phase: "saving", receivedBytes: blob.size });
        // uploadImage resolves previously saved task keys before reaching here.
        // Decode and write fresh originals concurrently, and settle both before cleanup.
        let writeFailed = false;
        const saving = store.setItem(storageKey, blob).then(() => { stored = true; }).catch(error => { writeFailed = true; throw error; });
        // The inbox already decoded the original and verified the file digest.
        // Avoid a second trip through the native metadata decoder for that Blob.
        const dimensions = options?.inbox;
        const metadata = dimensions?.width && dimensions.height
            ? Promise.resolve({ width: dimensions.width, height: dimensions.height })
            : loadImageMeta(url, options, blob);
        const decoding = metadata.then(meta => {
            // A decoded original may be shown while the write settles, but it
            // is not a durable task result until both operations succeed.
            if (meta && !writeFailed && !options?.signal?.aborted) options?.onProgress?.({ phase: "saving", receivedBytes: blob.size, image: { url, ...meta } });
            return meta;
        });
        const [decoded, written] = await Promise.allSettled([decoding, saving]);
        if (decoded.status === "rejected") throw decoded.reason;
        if (written.status === "rejected") throw written.reason;
        const meta = decoded.value;
        if (!meta) throw new Error(i18n.t("common.imageReadFailed"));
        throwIfAborted(options?.signal);
        objectUrls.set(storageKey, url);
        const image = { url, storageKey, width: meta.width, height: meta.height, bytes: blob.size, mimeType: blob.type.startsWith("image/") ? blob.type : "" };
        storedImages.set(storageKey, image);
        markMediaChanged(storageKey);
        queueImagePreview(storageKey);
        return image;
    } catch (error) {
        URL.revokeObjectURL(url);
        if (stored) await store.removeItem(storageKey).catch(() => undefined);
        throw error;
    }
}

export async function fetchImageBlob(url: string, options?: ImageReadOptions) {
    try {
        if (!options?.inbox) options?.onProgress?.({ phase: "download", receivedBytes: 0 });
        const task = options?.storageKey?.startsWith("image:task-") || options?.onSaving;
        const target = window.oneYesDesktop && /^https:\/\//i.test(url)
            ? `oneyes-canvas://app/image-download?url=${encodeURIComponent(url)}${task ? "&task=1" : ""}`
            : withLocalProxy(url);
        const response = await fetch(target, { signal: options?.signal, credentials: "omit" });
        if (!response.ok) throw Object.assign(namedError(IMAGE_RESPONSE_ERROR), { status: response.status });
        if (!options?.inbox && options?.onProgress && response.body) {
            const length = response.headers.get("content-length");
            const total = length && /^\d+$/.test(length) && !response.headers.get("content-encoding") ? Number(length) : 0;
            const totalBytes = Number.isSafeInteger(total) && total > 0 ? total : undefined;
            const started = performance.now();
            let receivedBytes = 0;
            const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
                receivedBytes += chunk.byteLength;
                const elapsed = performance.now() - started;
                options.onProgress!({ phase: "download", receivedBytes, bytesPerSecond: elapsed > 0 ? receivedBytes * 1000 / elapsed : undefined, totalBytes: totalBytes && receivedBytes <= totalBytes ? totalBytes : undefined });
                controller.enqueue(chunk);
            } }));
            return await new Response(stream, { headers: response.headers }).blob();
        }
        return await response.blob();
    } catch (error) {
        if (options?.signal?.aborted) throw abortReason(options.signal);
        throw error;
    }
}

async function loadImageMeta(url: string, options?: ImageReadOptions, original?: Blob) {
    if (original && workspace()) {
        const native = await nativeImageSize(original, options?.signal);
        if (native) return native;
    }
    return new Promise<{ width: number; height: number } | null>((resolve, reject) => {
        if (options?.signal?.aborted) return reject(abortReason(options.signal));
        const image = new Image();
        let settled = false;
        const finish = (value: { width: number; height: number } | null) => {
            if (settled) return;
            settled = true;
            options?.signal?.removeEventListener("abort", abort);
            image.onload = null;
            image.onerror = null;
            resolve(value);
        };
        const abort = () => {
            if (settled) return;
            settled = true;
            options?.signal?.removeEventListener("abort", abort);
            image.onload = null;
            image.onerror = null;
            reject(abortReason(options!.signal!));
        };
        options?.signal?.addEventListener("abort", abort, { once: true });
        image.onload = () => finish(image.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : null);
        image.onerror = () => finish(null);
        image.src = url;
    });
}

function namedError(name: string) {
    const error = new Error(i18n.t("common.imageReadFailed"));
    error.name = name;
    return error;
}

function isNamedError(error: unknown, name: string) {
    return error instanceof Error && error.name === name;
}

function abortReason(signal: AbortSignal) {
    return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw abortReason(signal);
}

export async function resolveImageUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    const cached = objectUrls.get(storageKey);
    if (cached) return cached;
    const blob = await store.getItem(storageKey);
    if (!blob) return fallback;
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function getImageBlob(storageKey: string) {
    return store.getItem(storageKey);
}

// 缩略图按图片的 storageKey 另存一份 WebP，只放在本地 IndexedDB 里，不写进节点数据，也不参与导出和 WebDAV 同步。
export function previewUrlFor(storageKey?: string) {
    return storageKey ? previewUrls.get(storageKey) : undefined;
}

// 缩略图在后台补，生成完成后再让用到它的界面重渲染一次。
export function subscribeImagePreviews(listener: () => void) {
    previewListeners.add(listener);
    return () => {
        previewListeners.delete(listener);
    };
}

export function getImagePreviewRevision() {
    return previewRevision;
}

export async function ensureImagePreview(storageKey?: string) {
    if (!storageKey) return undefined;
    const cached = previewUrls.get(storageKey);
    if (cached) return cached;
    if (workspace()) {
        queueImagePreview(storageKey);
        return;
    }
    const stored = await previewStore.getItem<StoredImagePreview>(storageKey).catch(() => null);
    if (stored?.version === IMAGE_PREVIEW_VERSION) return stored.blob ? cacheImagePreview(storageKey, stored.blob) : undefined;
    queueImagePreview(storageKey);
    return undefined;
}

// 缩略图生成排成一队，避免一次打开大量图片时同时解码。
function queueImagePreview(storageKey: string) {
    if (previewNotNeeded.has(storageKey) || previewJobs.has(storageKey) || previewUrls.has(storageKey)) return;
    const job = {};
    previewJobs.set(storageKey, job);
    previewQueue = previewQueue
        .then(async () => {
            if (previewJobs.get(storageKey) !== job) return;
            if (workspace()) {
                const native = await nativeImagePreview(storageKey);
                if (previewJobs.get(storageKey) !== job) return;
                if (native !== undefined) {
                    if (native) cacheImagePreview(storageKey, native);
                    else previewNotNeeded.add(storageKey);
                    return;
                }
            }
            const original = await getImageBlob(storageKey);
            if (original) await storeImagePreview(storageKey, original, () => previewJobs.get(storageKey) === job);
        })
        .catch(() => undefined)
        .finally(() => { if (previewJobs.get(storageKey) === job) previewJobs.delete(storageKey); });
}

async function storeImagePreview(storageKey: string, original: Blob, current = () => true) {
    if (!current()) return;
    const stored = await previewStore.getItem<StoredImagePreview>(storageKey).catch(() => null);
    if (!current()) return;
    if (stored?.version === IMAGE_PREVIEW_VERSION) return stored.blob ? cacheImagePreview(storageKey, stored.blob) : undefined;
    const preview = await createImageThumbnail(original).catch(() => undefined);
    if (!current()) return;
    await previewStore.setItem<StoredImagePreview>(storageKey, { version: IMAGE_PREVIEW_VERSION, blob: preview }).catch(() => undefined);
    if (!current()) return;
    return preview ? cacheImagePreview(storageKey, preview) : undefined;
}

function cacheImagePreview(storageKey: string, preview: Blob) {
    const url = URL.createObjectURL(preview);
    previewUrls.set(storageKey, url);
    previewRevision += 1;
    previewListeners.forEach((listener) => listener());
    return url;
}

async function deleteImagePreview(storageKey: string) {
    previewJobs.delete(storageKey);
    previewNotNeeded.delete(storageKey);
    const url = previewUrls.get(storageKey);
    if (url) URL.revokeObjectURL(url);
    previewUrls.delete(storageKey);
    await previewStore.removeItem(storageKey).catch(() => undefined);
}

export async function invalidateImportedImage(storageKey: string) {
    objectUrls.delete(storageKey);
    storedImages.delete(storageKey);
    markMediaChanged(storageKey);
    await deleteImagePreview(storageKey);
}

export async function setImageBlob(storageKey: string, blob: Blob) {
    await store.setItem(storageKey, blob);
    storedImages.delete(storageKey);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    markMediaChanged(storageKey);
    await deleteImagePreview(storageKey);
    queueImagePreview(storageKey);
    return url;
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions) {
    const url = image.dataUrl || (await resolveImageUrl(image.storageKey, image.url || ""));
    if (!url || url.startsWith("data:")) return url;
    return blobToDataUrl(await fetchImageBlob(url, options));
}

export async function deleteStoredImages(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            storedImages.delete(key);
            await deleteImagePreview(key);
            await store.removeItem(key);
            markMediaChanged(key);
        }),
    );
}

export async function cleanupUnusedImages(usedData: unknown) {
    const usedKeys = collectImageStorageKeys(usedData);
    await Promise.all([
        creationStorage.collectFiles(usedKeys),
        imageLogStore.iterate((value) => {
            collectImageStorageKeys(value, usedKeys);
        }),
        videoLogStore.iterate((value) => {
            collectImageStorageKeys(value, usedKeys);
        }),
        imageTaskStore.iterate((value) => {
            collectImageStorageKeys(value, usedKeys);
        }),
    ]);
    const unused: string[] = [];
    for (const key of await store.keys()) if (!usedKeys.has(key)) unused.push(key);
    const orphanPreviews: string[] = [];
    await previewStore.iterate((_value, key) => {
        if (!usedKeys.has(key)) orphanPreviews.push(key);
    });
    await Promise.all([deleteStoredImages(unused), ...orphanPreviews.map(deleteImagePreview)]);
}

export function collectImageStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.startsWith("image:")) keys.add(value.storageKey);
    if ("references" in value && Array.isArray(value.references)) for (const key of value.references) if (typeof key === "string" && key.startsWith("image:")) keys.add(key);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectImageStorageKeys(child, keys)) : collectImageStorageKeys(item, keys)));
    return keys;
}

function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(i18n.t("common.imageReadFailed")));
        reader.readAsDataURL(blob);
    });
}
