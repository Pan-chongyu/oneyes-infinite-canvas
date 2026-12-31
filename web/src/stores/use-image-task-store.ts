import localforage from "localforage";
import { create } from "zustand";
import { nanoid } from "nanoid";
import { buildApiUrl, useConfigStore, type AiConfig } from "./use-config-store";
import { ImageTaskManager, imageCredentialFingerprint, imageTaskRequest, reportImageFailure, type ImageTask, type ImageTaskTarget, type TaskImage } from "@/services/api/image-tasks";
import { getImageBlob, resolveImageUrl, uploadImage, type UploadedImage } from "@/services/image-storage";
import type { ImageTransferProgress, ReferenceImage } from "@/types/image";
import { imageSizeMismatch } from "@/lib/image-request-size";

const storage = localforage.createInstance({ name: "infinite-canvas", storeName: "image_tasks" });
const logs = localforage.createInstance({ name: "infinite-canvas", storeName: "image_generation_logs" });
export const useImageTaskStore = create<{ tasks: ImageTask[]; error?: string }>(() => ({ tasks: [] }));
// Transfer ticks stay in memory and repaint at most once per animation frame.
// They never rewrite task receipts, canvas history or collaboration snapshots.
export const useImageTransferStore = create<{ transfers: Record<string, Record<number, ImageTransferProgress>> }>(() => ({ transfers: {} }));
const transfers = new Map<string, Record<number, ImageTransferProgress>>();
let transferFrame: number | undefined;
function renderProgress() {
    if (transferFrame === undefined) transferFrame = requestAnimationFrame(() => {
        transferFrame = undefined;
        useImageTransferStore.setState({ transfers: Object.fromEntries(transfers) });
    });
}
function transferProgress(id: string, index: number, value?: ImageTransferProgress) {
    const next = { ...transfers.get(id) };
    if (value) next[index] = value; else delete next[index];
    if (Object.keys(next).length) transfers.set(id, next); else transfers.delete(id);
    renderProgress();
}
const logWrites = new Map<string, Promise<unknown>>();
let credentialKeys: string[] = [];
let credentialEntries: Promise<Array<{ key: string; fingerprint: string }>> = Promise.resolve([]);

export const imageTasks: ImageTaskManager = new ImageTaskManager({
    desktop: typeof window === "undefined" ? undefined : window.oneYesDesktop?.imageTasks,
    storage: {
        list: async () => { const tasks: ImageTask[] = []; await storage.iterate<ImageTask, void>(task => { tasks.push(task); }); return tasks; },
        put: task => storage.setItem(task.id, task),
        remove: id => storage.removeItem(id),
    },
    credentials: async task => {
        // Bind recovery to the original Key, even if the selected channel/account changes.
        const keys = [...new Set(useConfigStore.getState().config.channels.map(channel => channel.apiKey).filter(Boolean))];
        if (keys.length !== credentialKeys.length || keys.some((key, index) => key !== credentialKeys[index])) {
            credentialKeys = keys;
            credentialEntries = Promise.all(keys.map(async key => ({ key, fingerprint: await imageCredentialFingerprint(key) })));
        }
        return (await credentialEntries).find(entry => entry.fingerprint === task.credential)?.key;
    },
    submit: (path, body, key, jobId) => imageTaskRequest(jobId ? `oneyes-canvas://app/oneyes-api/v1${path}` : buildApiUrl("https://oneyes.ai", path), key, body, jobId),
    poll: (id, key) => imageTaskRequest(buildApiUrl("https://oneyes.ai", `/images/tasks/${encodeURIComponent(id)}`), key),
    restoreImage: async id => {
        const storageKey = `image:task-${id}`;
        const blob = await getImageBlob(storageKey);
        if (!blob) return;
        const image = await uploadImage(blob, { storageKey });
        return { id, storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType };
    },
    saveImage: async (source, id, onProgress, inbox) => {
        const image = await uploadImage(source, { storageKey: `image:task-${id}`, onProgress, inbox });
        // Remote-only fallbacks are not durable. Retry until the Blob is saved locally.
        if (!image.storageKey) throw new Error("图片尚未保存到本机");
        return { id, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType };
    },
    progress: transferProgress,
    clearProgress: id => { if (transfers.delete(id)) renderProgress(); },
    completed: task => {
        if (task.history === "creation") return Promise.resolve();
        const write = (logWrites.get(task.logId) || Promise.resolve()).then(async () => {
            const group = [...imageTasks.tasks.values()].filter(item => item.logId === task.logId);
            const images = group.flatMap(item => item.images.map(image => ({ ...image, dataUrl: "", durationMs: Date.now() - item.createdAt })));
            await logs.setItem(task.logId, {
                id: task.logId, createdAt: Math.min(...group.map(item => item.createdAt)), title: task.prompt.slice(0, 32), prompt: task.prompt,
                time: new Date(task.createdAt).toLocaleString(), model: task.model, config: { ...task.config, count: String(group.reduce((count, item) => count + Number(item.config.count || 1), 0)) }, references: task.references || [],
                durationMs: Date.now() - task.createdAt, successCount: images.length, failCount: group.filter(item => item.status === "failed").length,
                imageCount: images.length, size: task.config.size, quality: task.config.quality, status: "success", images,
            });
        });
        const settled = write.catch(() => undefined);
        logWrites.set(task.logId, settled);
        void settled.then(() => { if (logWrites.get(task.logId) === settled) logWrites.delete(task.logId); });
        return write;
    },
    changed: tasks => useImageTaskStore.setState({ tasks }),
    online: () => navigator.onLine,
});

export type AsyncImageOptions = {
    signal?: AbortSignal;
    onTask?: (id: string) => void | Promise<void>;
    taskTarget?: ImageTaskTarget;
    taskLogId?: string;
    taskHistory?: ImageTask["history"];
};
export type GeneratedImageResult = { id: string; dataUrl: string; taskId?: string; stored?: UploadedImage; requestedSize?: string; requestedAspectRatio?: string };

async function storeOriginal(source: string, signal?: AbortSignal) {
    let downloading = /^https?:\/\//i.test(source);
    try {
        return await uploadImage(source, { signal, onSaving: () => { downloading = false; } });
    } catch (error) {
        if (!signal?.aborted) reportImageFailure(downloading ? "download" : "save", error, { transport: downloading ? "http" : "local" });
        throw error;
    }
}

export async function requestDurableImage(config: AiConfig, prompt: string, path: string, body: Record<string, unknown> | FormData, options?: AsyncImageOptions & Pick<ImageTask, "requestedAspectRatio">, references?: ReferenceImage[]): Promise<GeneratedImageResult[]> {
    const id = nanoid();
    const savedReferences = await Promise.all((references || []).map(async reference => {
        const storageKey = reference.storageKey || (await storeOriginal(reference.dataUrl)).storageKey;
        if (!storageKey) throw new Error("参考图尚未保存到本机，请检查网络后重试");
        return { ...reference, storageKey, dataUrl: "", url: undefined };
    }));
    const saved = await imageTasks.submit({
        id, credential: await imageCredentialFingerprint(config.apiKey), model: config.model, prompt,
        requestedSize: body instanceof FormData ? String(body.get("size") || "") : typeof body.size === "string" ? body.size : undefined,
        ...(options?.requestedAspectRatio ? { requestedAspectRatio: options.requestedAspectRatio } : {}),
        config: { model: config.model, imageModel: config.imageModel, quality: config.quality, size: config.size, count: config.count },
        ...(options?.taskTarget ? { target: options.taskTarget } : {}), logId: options?.taskLogId || `async-${id}`,
        ...(options?.taskHistory ? { history: options.taskHistory } : {}), createdAt: Date.now(),
        ...(savedReferences.length ? { references: savedReferences } : {}),
    }, path, body, config.apiKey, options);
    return Promise.all(saved.map(async image => {
        const stored = await storedTaskImage(image).catch(error => {
            reportImageFailure("save", error, { transport: "local" });
            throw error;
        });
        return { id: image.id, taskId: id, dataUrl: stored.url, stored };
    }));
}

export async function storedTaskImage(image: TaskImage): Promise<UploadedImage> {
    const url = await resolveImageUrl(image.storageKey, "");
    if (!url) throw new Error("原图暂不可读，请保留任务后继续取图");
    return { ...image, url };
}

export async function storeGeneratedImage(image: GeneratedImageResult, options?: { signal?: AbortSignal }) {
    const stored = image.stored || await storeOriginal(image.dataUrl, options?.signal);
    return { ...stored, resolutionWarning: stored.resolutionWarning || imageSizeMismatch(image.requestedSize, stored, image.requestedAspectRatio) };
}

let started = false;
export function initializeImageTasks() {
    if (started) return;
    started = true;
    const recover = () => { void imageTasks.resumeAll().then(() => useImageTaskStore.setState({ error: undefined })).catch(() => useImageTaskStore.setState({ error: "生图任务缓存暂不可读，请重启后再试。" })); };
    recover();
    window.addEventListener("online", recover);
    window.addEventListener("focus", recover);
    useConfigStore.subscribe((state, previous) => { if (state.config.channels !== previous.config.channels) recover(); });
}
