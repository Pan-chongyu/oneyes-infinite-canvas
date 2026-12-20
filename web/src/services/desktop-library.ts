import localforage from "localforage";

export type ProjectSnapshot = { revision: string; documents: string[]; deleted: string };
export type LibraryStats = { projects: number; files: number; bytes: number };
type Store = "image" | "media";
type Ref = { store: Store; key: string };
type Original = { token: string; mime: string; bytes: number; digest: string };
export type WorkspaceBridge = {
    call(op: "load"): Promise<ProjectSnapshot | null>;
    call(op: "commit", data: { revision: string | null; documents: string[]; order?: string[]; deleted?: string }): Promise<{ revision: string; changed: number }>;
    call(op: "stats"): Promise<LibraryStats>;
    call(op: "read", ref: Ref): Promise<Original | { deleted: true } | null>;
    call(op: "inspectImage"): Promise<string>;
    call(op: "editImage", args: { store: "image"; key?: string; edit: ImageEdit }): Promise<string | null>;
    call(op: "previewImage", ref: { store: "image"; key: string }): Promise<string | null>;
    call(op: "write", input: Ref & { bytes: number; mime: string; adopt: boolean }): Promise<string>;
    call(op: "keys", input: { store: Store }): Promise<{ key: string; present: number }[]>;
    call(op: "remove", ref: Ref): Promise<void>;
    call(op: "release", args: { token: string }): Promise<void>;
};

export const workspace = () => typeof window !== "undefined" ? window.oneYesDesktop?.workspace : undefined;
const endpoint = "oneyes-canvas://app/workspace/";
const unavailable = () => Error("本机素材无法读取，请检查原文件和磁盘空间。");
const transfer = async (db: WorkspaceBridge, token: string, blob?: Blob, signal?: AbortSignal) => {
    try {
        return await fetch(endpoint + token, {
            method: blob ? "PUT" : "GET", body: blob, signal, credentials: "omit", redirect: "error", cache: "no-store",
        });
    } catch {
        await db.call("release", { token }).catch(() => {});
        throw unavailable();
    }
};

type ImageSize = { width: number; height: number };
const dimensions = new WeakMap<Blob, ImageSize>();

export type ImageEdit =
    | { kind: "reference"; format: "png" | "webp" }
    | ({ kind: "crop" } & import("@/lib/canvas/canvas-image-data").ImageCropRect)
    | ({ kind: "split" } & import("@/lib/canvas/canvas-image-data").ImageSplitParams);

// Keep the encoded tiles as Blob slices. Reading only the length and IHDR
// avoids copying all pixels back into JS or re-decoding every tile on save.
async function splitPngFrames(blob: Blob, count: number, signal?: AbortSignal) {
    const images: Blob[] = [];
    let offset = 0;
    while (offset < blob.size && images.length < count) {
        signal?.throwIfAborted();
        const head = new DataView(await blob.slice(offset, offset + 32).arrayBuffer());
        if (head.byteLength < 32 || head.getUint32(8) !== 0x89504e47 || head.getUint32(12) !== 0x0d0a1a0a || head.getUint32(20) !== 0x49484452) return;
        const length = Number(head.getBigUint64(0));
        const width = head.getUint32(24), height = head.getUint32(28);
        offset += 8;
        if (!width || !height || !Number.isSafeInteger(length) || length < 24 || length > blob.size - offset) return;
        const piece = blob.slice(offset, offset + length, "image/png");
        dimensions.set(piece, { width, height });
        images.push(piece);
        offset += length;
    }
    if (offset === blob.size && images.length === count) return images;
}

// A key reads a verified original in the desktop process. A previously
// inspected file always wins over a key, including on video uploads.
export async function nativeImageEdit(source: Blob | string, edit: ImageEdit, signal?: AbortSignal): Promise<Blob[] | undefined> {
    signal?.throwIfAborted();
    const db = workspace();
    if (!db) return;
    const key = typeof source === "string" ? source : undefined;
    const apply = async () => {
        signal?.throwIfAborted();
        let token: string | null = null;
        const cancel = () => { if (token) void db.call("release", { token }).catch(() => {}); };
        let conflict = false;
        try {
            token = await db.call("editImage", { store: "image", key, edit });
            if (!token) return;
            if (signal?.aborted) { cancel(); signal.throwIfAborted(); }
            signal?.addEventListener("abort", cancel, { once: true });
            const response = await transfer(db, token, typeof source === "string" ? undefined : source, signal);
            conflict = response.status === 409;
            if (conflict) throw unavailable();
            if (!response.ok) return;
            const blob = await response.blob();
            if (!blob.size) return;
            if (edit.kind === "reference") {
                if (blob.type === "image/png" || (edit.format === "webp" && blob.type === "image/webp")) return [blob];
            } else if (blob.type === "application/octet-stream") {
                return await splitPngFrames(blob, edit.kind === "crop" ? 1 : edit.rows * edit.columns, signal);
            }
        } catch (error) {
            if (conflict) throw error;
            // The existing colour-managed decoder handles unsupported sources and older desktops.
        } finally {
            signal?.removeEventListener("abort", cancel);
            signal?.throwIfAborted();
        }
    };
    return key ? imageOriginals.ordered(key, apply) : apply();
}

export async function nativeImageSize(blob: Blob, signal?: AbortSignal): Promise<ImageSize | undefined> {
    signal?.throwIfAborted();
    const db = workspace();
    if (!db) return;
    const known = dimensions.get(blob);
    if (known) return known;
    try {
        const token = await db.call("inspectImage");
        const response = await transfer(db, token, blob, signal);
        if (!response.ok) return;
        const { width, height } = await response.json();
        if (Number.isSafeInteger(width) && Number.isSafeInteger(height) && width > 0 && height > 0) {
            const size = { width, height };
            dimensions.set(blob, size);
            return size;
        }
    } catch { /* Unsupported colour profiles and legacy builds use browser decoding. */ }
    finally { signal?.throwIfAborted(); }
}

// null means that the original already fits. undefined requests the existing
// compatibility path for old libraries, unavailable engines or unsupported media.
export async function nativeImagePreview(key: string): Promise<Blob | null | undefined> {
    const db = workspace();
    if (!db) return;
    try {
        const token = await db.call("previewImage", { store: "image", key });
        if (!token) return;
        const response = await transfer(db, token);
        if (response.status === 204) return null;
        if (response.ok && response.headers.get("content-type") === "image/webp") {
            const blob = await response.blob();
            if (blob.size) return blob;
        }
    } catch { /* An optional preview never prevents loading the original. */ }
}

async function put(db: WorkspaceBridge, ref: Ref, blob: Blob, adopt: boolean) {
    const token = await db.call("write", { ...ref, bytes: blob.size, mime: blob.type, adopt });
    const response = await transfer(db, token, blob);
    if (response.status === 409 && adopt) return false;
    if (!response.ok) throw unavailable();
    return true;
}

function blobStore(store: Store, storeName: string) {
    const legacy = localforage.createInstance({ name: "infinite-canvas", storeName });
    const pending = new Map<string, Promise<unknown>>();
    function ordered<T>(key: string, work: () => Promise<T>) {
        // IndexedDB serializes its own transactions. Once a transaction commits,
        // readers must not wait for the renderer's separate success callback.
        if (!workspace()) return work();
        const job = (pending.get(key) ?? Promise.resolve()).then(work);
        const finished = job.catch(() => {}).finally(() => { if (pending.get(key) === finished) pending.delete(key); });
        pending.set(key, finished);
        return job;
    }
    async function read(key: string): Promise<Blob | null> {
        const db = workspace();
        if (!db) return legacy.getItem<Blob>(key);
        const ref = { store, key };
        const entry = await db.call("read", ref);
        if (!entry) {
            // Existing originals are copied on demand. Never remove the legacy copy.
            const old = await legacy.getItem<Blob>(key);
            if (!old) return null;
            // A failed copy leaves the legacy original readable. If the adoption
            // lost a race, respect the newer native replacement or tombstone.
            try {
                if (!await put(db, ref, old, true)) return read(key);
            } catch { return old; }
            return old;
        }
        if ("deleted" in entry) return null;
        try {
            const response = await transfer(db, entry.token);
            if (!response.ok) throw unavailable();
            const data = await response.blob();
            if (data.size !== entry.bytes) throw unavailable();
            return data.slice(0, data.size, entry.mime);
        } catch {
            // A replacement may reuse the storage key. Only identical backup bytes are safe.
            const backup = await legacy.getItem<Blob>(key);
            if (backup && backup.size === entry.bytes) {
                const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", await backup.arrayBuffer()));
                if (Array.from(hash, x => x.toString(16).padStart(2, "0")).join("") === entry.digest) {
                    return backup.slice(0, backup.size, entry.mime);
                }
            }
            throw unavailable();
        }
    }
    return {
        ordered,
        getItem: (key: string) => ordered(key, () => read(key)),
        setItem: (key: string, value: Blob) => ordered(key, async () => {
            const db = workspace();
            if (!db) return legacy.setItem(key, value);
            await put(db, { store, key }, value, false);
            return value;
        }),
        removeItem: (key: string) => ordered(key, async () => {
            const db = workspace();
            if (!db) return legacy.removeItem(key);
            await db.call("remove", { store, key });
        }),
        async keys() {
            const db = workspace();
            const keys = new Set(await legacy.keys());
            if (db) for (const entry of await db.call("keys", { store })) {
                if (entry.present) keys.add(entry.key);
                else keys.delete(entry.key);
            }
            return Array.from(keys);
        },
        async unmigrated() {
            const db = workspace();
            if (!db) return [];
            const known = new Set((await db.call("keys", { store })).map(row => row.key));
            return (await legacy.keys()).filter(key => !known.has(key));
        },
        copy: (key: string) => ordered(key, async () => {
            const db = workspace();
            if (!db) throw unavailable();
            const blob = await legacy.getItem<Blob>(key);
            if (!blob) throw unavailable();
            return put(db, { store, key }, blob, true);
        }),
    };
}
export const imageOriginals = blobStore("image", "image_files");
export const mediaOriginals = blobStore("media", "media_files");

export async function copyExistingOriginals(progress: (done: number, total: number) => void) {
    const images = await imageOriginals.unmigrated();
    const media = await mediaOriginals.unmigrated();
    const total = images.length + media.length;
    let done = 0;
    progress(done, total);
    for (const [store, keys] of [[imageOriginals, images], [mediaOriginals, media]] as const) {
        for (const key of keys) {
            await store.copy(key);
            progress(++done, total);
        }
    }
}
