import localforage from "localforage";
import { mediaOriginals as store } from "./desktop-library";
import { nanoid } from "nanoid";

import { withLocalProxy } from "@/stores/use-config-store";
import { markMediaChanged } from "./media-revisions";
import { creationStorage } from "./creation-storage";
import { isRawSpeech } from "@/lib/oneyes-audio";

export type UploadedFile = { url: string; storageKey: string; bytes: number; mimeType: string; width?: number; height?: number; durationMs?: number };

const objectUrls = new Map<string, string>();
export const videoLogStore = localforage.createInstance({ name: "infinite-canvas", storeName: "video_generation_logs" });

export async function uploadMediaFile(input: string | Blob, prefix = "file"): Promise<UploadedFile> {
    const blob = typeof input === "string" ? await (await fetch(withLocalProxy(input))).blob() : input;
    const storageKey = `${prefix}:${nanoid()}`;
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    markMediaChanged(storageKey);
    const meta = blob.type.startsWith("video/") ? await readVideoMeta(url) : blob.type.startsWith("audio/") && !isRawSpeech(blob.type) ? await readAudioMeta(url) : {};
    return { url, storageKey, bytes: blob.size, mimeType: blob.type || "application/octet-stream", ...meta };
}

export async function resolveMediaUrl(storageKey?: string, fallback = "") {
    if (!storageKey) return fallback;
    const cached = objectUrls.get(storageKey);
    if (cached) return cached;
    const blob = await store.getItem(storageKey);
    if (!blob) return /^video-job:[a-f0-9-]{36}$/.test(storageKey) && window.oneYesDesktop?.videoTasks ? `oneyes-canvas://app/video-tasks/${storageKey.slice(10)}/content` : fallback;
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    return url;
}

export async function getMediaBlob(storageKey: string) {
    const stored = await store.getItem(storageKey);
    if (stored) return stored;
    if (/^video-job:[a-f0-9-]{36}$/.test(storageKey) && window.oneYesDesktop?.videoTasks) {
        const response = await fetch(await resolveMediaUrl(storageKey));
        if (!response.ok) throw Error('本地视频未保存完成，请从视频任务中继续取回');
        return response.blob();
    }
    return null;
}

export function invalidateImportedMedia(storageKey: string) {
    objectUrls.delete(storageKey);
    markMediaChanged(storageKey);
}

export async function setMediaBlob(storageKey: string, blob: Blob) {
    await store.setItem(storageKey, blob);
    const url = URL.createObjectURL(blob);
    objectUrls.set(storageKey, url);
    markMediaChanged(storageKey);
    return url;
}

export async function deleteStoredMedia(keys: Iterable<string>) {
    await Promise.all(
        Array.from(new Set(keys)).map(async (key) => {
            const url = objectUrls.get(key);
            if (url) URL.revokeObjectURL(url);
            objectUrls.delete(key);
            await store.removeItem(key);
            markMediaChanged(key);
        }),
    );
}

export async function cleanupUnusedMedia(usedData: unknown) {
    const usedKeys = collectMediaStorageKeys(usedData);
    // The workbench can be the only remaining owner of a result or reference.
    await Promise.all([
        creationStorage.collectFiles(usedKeys),
        videoLogStore.iterate(value => { collectMediaStorageKeys(value, usedKeys); }),
    ]);
    const unused: string[] = [];
    for (const key of await store.keys()) if (!usedKeys.has(key)) unused.push(key);
    await deleteStoredMedia(unused);
}

export function collectMediaStorageKeys(value: unknown, keys = new Set<string>()) {
    if (!value || typeof value !== "object") return keys;
    if ("storageKey" in value && typeof value.storageKey === "string" && value.storageKey.includes(":")) keys.add(value.storageKey);
    if ("references" in value && Array.isArray(value.references)) for (const key of value.references) if (typeof key === "string" && /^(video|audio|file|video-reference|audio-reference):.+/.test(key)) keys.add(key);
    Object.values(value).forEach((item) => (Array.isArray(item) ? item.forEach((child) => collectMediaStorageKeys(child, keys)) : collectMediaStorageKeys(item, keys)));
    return keys;
}

function readVideoMeta(url: string) {
    return new Promise<{ width: number; height: number; durationMs?: number }>((resolve) => {
        const video = document.createElement("video");
        const done = () => resolve({ width: video.videoWidth || 1280, height: video.videoHeight || 720, durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined });
        video.onloadedmetadata = done;
        video.onerror = done;
        video.src = url;
    });
}

function readAudioMeta(url: string) {
    return new Promise<{ durationMs?: number }>((resolve) => {
        const audio = document.createElement("audio");
        const done = () => resolve({ durationMs: Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : undefined });
        audio.onloadedmetadata = done;
        audio.onerror = done;
        audio.src = url;
    });
}
