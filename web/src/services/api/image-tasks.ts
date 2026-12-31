import { imagePollDelay, taskImageSources, terminalImageResult } from "../../../../desktop/image-task-protocol.mjs";
export { taskImageSources };
import { reportError } from "../diagnostics";
import { MEDIA_POLL_INTERVAL_MS } from "./media-request-policy";
import type { ImageTransferProgress, ReferenceImage } from "../../types/image";
import { imageSizeMismatch } from "../../lib/image-request-size";
import { readModelUsage } from "../../../../desktop/model-usage.mjs";
import { startModelCall, updateModelCall } from "../model-call-stats";

export type ImageTaskTarget = { projectId: string; nodeId: string; imageId?: string };
export type TaskImage = { id: string; storageKey: string; width: number; height: number; bytes: number; mimeType: string; resultIndex?: number; resolutionWarning?: string };
export type ImageTask = {
    id: string;
    remoteId?: string;
    credential: string;
    model: string;
    prompt: string;
    config: { model: string; imageModel: string; size: string; quality: string; count: string };
    requestedSize?: string;
    requestedAspectRatio?: string;
    target?: ImageTaskTarget;
    references?: ReferenceImage[];
    logId: string;
    history?: "creation";
    createdAt: number;
    modelCallFinishedAt?: number;
    desktopCleanupPending?: boolean;
    expiresAt?: number;
    pollMs: number;
    status: "submitting" | "processing" | "waiting" | "credentials" | "saving" | "completed" | "failed" | "uncertain" | "paused";
    error?: string;
    expectedImages?: number;
    images: TaskImage[];
};
export type ImageTaskReceipt = { id?: string; task_id?: string; status?: string; expires_at?: number; result?: { data?: Array<{ url?: string; b64_json?: string }> }; image_url?: string; error?: { message?: string; code?: string; type?: string } | string };
export type ImageTaskReply = { value: ImageTaskReceipt; pollMs?: number; httpStatus?: number };
export type DesktopImageState = Pick<ImageTask, "remoteId" | "expectedImages" | "error" | "pollMs" | "expiresAt"> & {
    status: Exclude<ImageTask["status"], "completed"> | "ready";
    transfers?: Record<number, ImageTransferProgress>;
    files: Array<{ index: number; bytes: number; sha256: string; width?: number; height?: number }>;
    httpStatus?: number;
    usage?: ReturnType<typeof readModelUsage>;
    outcome?: "cancelled" | "unknown" | "failed";
};
type DesktopOperation = "state" | "track" | "pause" | "resume" | "imported" | "remove";
export type ImageTaskBridge = {
    call(operation: DesktopOperation, input: { id: string; credential: string; remoteId?: string; pollMs: number; paused: boolean; imported: number[] }): Promise<DesktopImageState | undefined>;
    subscribe(changed: (id: string) => void, progress: (id: string, index: number, value?: ImageTransferProgress) => void): () => void;
};
function receipt(task: ImageTask) {
    return { id: task.id, credential: task.credential, remoteId: task.remoteId, pollMs: task.pollMs, paused: task.status === "paused",
        imported: task.images.map((image, i) => image.resultIndex ?? i) };
}
export type ImageTaskDependencies = {
    desktop?: ImageTaskBridge;
    storage: { list(): Promise<ImageTask[]>; put(task: ImageTask): Promise<unknown>; remove(id: string): Promise<unknown> };
    credentials(task: ImageTask): Promise<string | undefined>;
    submit(path: string, body: Record<string, unknown> | FormData, key: string, jobId?: string): Promise<ImageTaskReply>;
    poll(id: string, key: string): Promise<ImageTaskReply>;
    restoreImage?(id: string): Promise<TaskImage | undefined>;
    saveImage(source: string, id: string, onProgress?: (value: ImageTransferProgress) => void, inbox?: DesktopImageState["files"][number]): Promise<TaskImage>;
    clearProgress?(id: string): void;
    progress?(id: string, index: number, value?: ImageTransferProgress): void;
    completed(task: ImageTask): Promise<void>;
    changed(tasks: ImageTask[]): void;
    online?(): boolean;
    automatic?: boolean;
};

export class ImageTaskHttpError extends Error {
    constructor(public status: number, message: string) { super(message); this.name = "ImageTaskHttpError"; }
}

type ImagePhase = "submit" | "poll" | "download" | "save";
type ImageReason = "invalid-data" | "invalid-image" | "rate-limit" | "authentication" | "permission" | "timeout" | "not-found" | "server";
export function reportImageFailure(phase: ImagePhase, error: unknown, details: { transport?: "http" | "local"; retryable?: boolean; reason?: ImageReason; duration_ms?: number } = {}) {
    const operation = `image-${phase}` as const;
    reportError("image", phase, error, operation, { operation, phase, ...details });
}

export async function imageCredentialFingerprint(key: string) {
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
}

/** Server tasks are durable, but submission is NOT idempotent. Never replay POST. */
export class ImageTaskManager {
    tasks = new Map<string, ImageTask>();
    private busy = new Set<string>();
    private timers = new Map<string, ReturnType<typeof setTimeout>>();
    private listeners = new Map<string, Set<() => void>>();
    private loading?: Promise<void>;
    private paused = new Set<string>();
    private removed = new Set<string>();
    private desktopReads = new Map<string, Promise<void>>();
    private resumes = new Map<string, Promise<void>>();
    private progressRevision = new Map<string, number>();
    private submitting = new Set<string>();
    private unsubscribe?: () => void;
    constructor(private deps: ImageTaskDependencies) {
        this.unsubscribe = deps.desktop?.subscribe(id => {
            if (this.submitting.has(id)) return;
            void this.readDesktop(id).catch(error => reportImageFailure("save", error, { transport: "local" }));
        }, (id, index, value) => {
            if (!this.tasks.has(id) || this.paused.has(id) || this.removed.has(id)) return;
            this.progressRevision.set(id, (this.progressRevision.get(id) || 0) + 1);
            deps.progress?.(id, index, value);
        });
    }

    initialize() {
        if (!this.loading) this.loading = (async () => {
            for (let task of await this.deps.storage.list()) {
                // A crash before the receipt was saved cannot be recovered by resubmitting.
                if (task.status === "submitting" && this.deps.desktop) {
                    const state = await this.deps.desktop.call("state", receipt(task));
                    if (state) {
                        task = { ...task, remoteId: state.remoteId, status: state.status === "ready" ? "saving" : state.status, error: state.error };
                        await this.deps.storage.put(task);
                        this.tasks.set(task.id, task);
                        continue;
                    }
                }
                if (task.status === "submitting") {
                    task = { ...task, status: "uncertain", error: "提交响应未保存，无法确认是否受理。请先检查官网用量，勿直接重复生成。" };
                    await this.deps.storage.put(task);
                    updateModelCall(task.id, "unknown");
                } else if (task.status === "completed" && task.modelCallFinishedAt) {
                    updateModelCall(task.id, "success", { finishedAt: task.modelCallFinishedAt });
                }
                this.tasks.set(task.id, task);
                if (task.status === "paused") this.paused.add(task.id);
            }
            this.emit();
            for (const task of this.tasks.values()) {
                if (this.deps.desktop) {
                    if (task.status === "completed" && task.desktopCleanupPending) {
                        void this.releaseStaged(task).catch(error => reportImageFailure("save", error, { transport: "local" }));
                    } else if (this.recoverable(task) || task.status === "submitting" || task.status === "uncertain" || task.status === "paused") {
                        void this.readDesktop(task.id, task.remoteId ? "track" : "state").catch(error => reportImageFailure("save", error, { transport: "local" }));
                    }
                } else if (this.recoverable(task)) this.schedule(task.id, 0);
            }
        })().catch(error => {
            this.loading = undefined;
            throw error;
        });
        return this.loading;
    }

    private emit(id?: string) {
        this.deps.changed([...this.tasks.values()].sort((a, b) => b.createdAt - a.createdAt));
        if (id) this.listeners.get(id)?.forEach(listener => listener());
    }
    private async put(task: ImageTask) {
        if (this.removed.has(task.id)) return;
        if (this.paused.has(task.id)) task = { ...task, status: "paused", error: "已暂停取图，可继续获取原任务结果" };
        const previous = this.tasks.get(task.id);
        if (previous && Object.keys({ ...previous, ...task }).every(key => previous[key as keyof ImageTask] === task[key as keyof ImageTask])) return;
        await this.deps.storage.put(task);
        if (this.removed.has(task.id)) return;
        this.tasks.set(task.id, task);
        this.emit(task.id);
    }
    private recoverable(task: ImageTask) { return !!task.remoteId && !["completed", "failed", "uncertain", "paused"].includes(task.status); }
    private schedule(id: string, ms: number) {
        if (this.deps.automatic === false || this.deps.desktop) return;
        clearTimeout(this.timers.get(id));
        this.timers.set(id, setTimeout(() => { this.timers.delete(id); void this.refresh(id); }, ms));
    }

    async submit(seed: Omit<ImageTask, "status" | "images" | "pollMs">, path: string, body: Record<string, unknown> | FormData, key: string, options?: { signal?: AbortSignal; onTask?: (id: string) => void | Promise<void> }) {
        try { await this.initialize(); }
        catch (error) { reportImageFailure("save", error, { transport: "local" }); throw error; }
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        let task: ImageTask = { ...seed, status: "submitting", images: [], pollMs: MEDIA_POLL_INTERVAL_MS };
        let finalReply: ImageTaskReply | undefined;
        try { await this.put(task); } // A failed local write must prevent the paid request.
        catch (error) { reportImageFailure("save", error, { transport: "local" }); throw error; }
        try {
            await options?.onTask?.(task.id);
            if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        } catch (error) {
            if (!options?.signal?.aborted) reportImageFailure("save", error, { transport: "local" });
            await this.remove(task.id);
            throw error;
        }
        const started = performance.now();
        try {
            // Do not abort submission on a UI cancellation: retain its receipt first.
            startModelCall("image", task.model, task.id, true);
            this.submitting.add(task.id);
            const reply = await this.deps.submit(path, body, key, this.deps.desktop ? task.id : undefined);
            const { value, pollMs } = reply;
            const remoteId = value.task_id || value.id;
            if (!remoteId || !/^[a-zA-Z0-9_-]+$/.test(remoteId)) throw new SyntaxError("服务端未返回有效任务编号");
            task = { ...task, remoteId, status: "processing", pollMs: pollMs || task.pollMs, ...(value.expires_at ? { expiresAt: value.expires_at * 1000 } : {}) };
            await this.put(task); // Receipt must be durable before the first poll.
            updateModelCall(task.id, "pending", imageCallObservation(reply));
            if (value.status === "completed" || terminalImageResult(value)) finalReply = reply;
        } catch (error) {
            // Losing the bridge response or a renderer storage write cannot
            // invalidate a real receipt already committed by the desktop.
            if (this.deps.desktop && !(error instanceof ImageTaskHttpError && error.status >= 400 && error.status < 500)) {
                const state = await this.deps.desktop.call("state", receipt(task)).catch(() => undefined);
                if (state?.remoteId || task.remoteId) {
                    if (task.remoteId) reportImageFailure("save", error, { transport: "local" });
                    this.submitting.delete(task.id);
                    const recovered: ImageTask = { ...task, remoteId: state?.remoteId || task.remoteId, status: "processing" };
                    try { await this.put(recovered); }
                    catch {
                        this.tasks.set(task.id, { ...recovered, status: "waiting", error: "已受理，请检查本机存储后继续取图。" });
                        this.emit(task.id);
                    }
                    void this.readDesktop(task.id, "track").catch(problem => reportImageFailure("save", problem, { transport: "local" }));
                    return this.waitFor(task.id, options?.signal);
                }
            }
            if (task.remoteId) reportImageFailure("save", error, { transport: "local" });
            else reportImageFailure("submit", error, { transport: "http", duration_ms: Math.round(performance.now() - started), retryable: false,
                ...(error instanceof SyntaxError && { reason: "invalid-data" }) });
            const rejected = error instanceof ImageTaskHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
            updateModelCall(task.id, rejected ? "failed" : "unknown", { httpStatus: error instanceof ImageTaskHttpError ? error.status : undefined });
            await this.put({ ...task, status: rejected ? "failed" : "uncertain", error: rejected ? error.message : "提交响应中断，暂时无法确认是否受理。请先检查官网用量，避免重复扣费；不会自动重发。" });
            throw new Error(this.tasks.get(task.id)!.error);
        } finally {
            this.submitting.delete(task.id);
        }
        if (this.deps.desktop) {
            void this.readDesktop(task.id, "track").catch(error => reportImageFailure("save", error, { transport: "local" }));
            return this.waitFor(task.id, options?.signal);
        }
        // A completed submission already contains the result; do not wait for a
        // timer and another GET before downloading the very same originals.
        if (finalReply) void this.refresh(task.id, finalReply);
        else this.schedule(task.id, task.pollMs);
        return this.waitFor(task.id, options?.signal);
    }

    waitFor(id: string, signal?: AbortSignal): Promise<TaskImage[]> {
        return new Promise((resolve, reject) => {
            const listeners = this.listeners.get(id) || new Set<() => void>();
            this.listeners.set(id, listeners);
            const done = () => { listeners.delete(check); if (!listeners.size) this.listeners.delete(id); signal?.removeEventListener("abort", abort); };
            const check = () => {
                const task = this.tasks.get(id);
                if (task?.status === "completed") { done(); resolve(task.images); }
                else if (!task || ["failed", "uncertain", "paused"].includes(task.status)) { done(); reject(new Error(task?.error || "任务已暂停，可在生图工作台继续取图")); }
            };
            const abort = () => {
                done();
                void this.pause(id);
                reject(new DOMException("已停止等待，服务端任务可稍后继续取图", "AbortError"));
            };
            listeners.add(check);
            signal?.addEventListener("abort", abort, { once: true });
            if (signal?.aborted) abort(); else check();
        });
    }

    // Read one snapshot at a time per task. A completion arriving during a
    // local write must be observed even when no further network events follow.
    private readDesktop(id: string, operation: DesktopOperation = "state"): Promise<void> {
        const previous = this.desktopReads.get(id) ?? Promise.resolve();
        const pending = previous.catch(() => {}).then(() => this.importDesktop(id, operation)).catch(async error => {
            const task = this.tasks.get(id);
            if (task && this.recoverable(task) && !this.removed.has(id) && !this.paused.has(id)) {
                const waiting: ImageTask = { ...task, status: "waiting", error: "本机保存未完成，请检查存储空间后继续取图。" };
                try { await this.put(waiting); }
                catch {
                    if (!this.removed.has(id) && !this.paused.has(id)) {
                        this.tasks.set(id, waiting);
                        this.emit(id);
                    }
                }
            }
            throw error;
        });
        this.desktopReads.set(id, pending);
        const done = () => { if (this.desktopReads.get(id) === pending) this.desktopReads.delete(id); };
        void pending.then(done, done);
        return pending;
    }

    private async releaseStaged(task: ImageTask) {
        if (!this.deps.desktop || this.removed.has(task.id)) return;
        await this.deps.desktop.call("imported", receipt(task));
        if (this.tasks.get(task.id) === task) await this.put({ ...task, desktopCleanupPending: undefined });
    }

    private async importDesktop(id: string, operation: DesktopOperation) {
        const bridge = this.deps.desktop;
        const original = this.tasks.get(id);
        if (!bridge || !original || this.removed.has(id) || this.submitting.has(id) || original.status === "completed") return;
        if (operation === "track" && this.deps.restoreImage && original.remoteId && original.expectedImages &&
            original.images.length < original.expectedImages && !this.paused.has(id)) {
            const native = await bridge.call("state", receipt(original));
            if (!native && original.status !== "failed" && await this.deps.credentials(original)) {
                const present = new Map(original.images.map((image, i) => [image.resultIndex ?? i, image]));
                const restored = await Promise.all(Array.from({ length: original.expectedImages }, async (_, index) => {
                    if (present.has(index)) return present.get(index);
                    const image = await this.deps.restoreImage!(`${id}-${index}`);
                    if (!image) return;
                    const resolutionWarning = imageSizeMismatch(original.requestedSize, image, original.requestedAspectRatio);
                    return { ...image, resultIndex: index, ...(resolutionWarning ? { resolutionWarning } : {}) };
                }));
                const images = restored.filter((item): item is TaskImage => !!item);
                if (images.length > original.images.length && !this.paused.has(id) && !this.removed.has(id)) {
                    await this.put({ ...original, images });
                    if (images.length === original.expectedImages) {
                        const task = { ...original, images };
                        await this.deps.completed(task);
                        const finishedAt = Date.now();
                        await this.put({ ...task, status: "completed", error: undefined, modelCallFinishedAt: finishedAt });
                        updateModelCall(id, "success", { finishedAt });
                        return;
                    }
                }
            }
        }
        const current = this.tasks.get(id);
        if (!current || this.removed.has(id) || (this.paused.has(id) && operation !== "track")) return;
        const revision = this.progressRevision.get(id);
        const state = await bridge.call(operation, receipt(current));
        if (!state || this.removed.has(id) || this.paused.has(id) || this.submitting.has(id)) return;
        const status = state.status === "ready" ? "saving" : state.status;
        const remoteId = state.remoteId || original.remoteId;
        if (original.remoteId && remoteId !== original.remoteId) return;
        // A renderer can be recreated in the middle of a long download. Do
        // not rewind newer live progress with an older IPC snapshot.
        if (state.transfers && revision === this.progressRevision.get(id)) {
            this.deps.clearProgress?.(id);
            for (const [slot, value] of Object.entries(state.transfers)) this.deps.progress?.(id, Number(slot), value);
        }
        if (["failed", "credentials", "paused", "uncertain"].includes(status)) this.deps.clearProgress?.(id);
        let task: ImageTask = { ...current, remoteId, status, error: state.error,
            expectedImages: state.expectedImages ?? original.expectedImages,
            expiresAt: state.expiresAt ?? original.expiresAt, pollMs: state.pollMs || original.pollMs };
        const observation = { httpStatus: state.httpStatus, usage: state.usage };
        if (state.status === "paused") this.paused.add(id);
        await this.put(task);
        if (task.status === "failed" || task.status === "uncertain") {
            updateModelCall(id, state.outcome || (task.status === "failed" ? "failed" : "unknown"), observation);
        } else if (task.status === "paused" || task.status === "credentials" || task.status === "submitting") return;
        else if (remoteId) updateModelCall(id, "pending", observation);

        const saved = new Map(task.images.map((image, index) => [image.resultIndex ?? index, image]));
        let checkpoint = Promise.resolve();
        const imports = await Promise.allSettled(state.files.map(async file => {
            const index = file.index;
            if (saved.has(index) || this.paused.has(id) || this.removed.has(id)) return;
            const localUrl = `oneyes-canvas://app/image-inbox/${encodeURIComponent(id)}/${index}/${file.sha256}`;
            const saving = (value?: ImageTransferProgress) => {
                if (!this.paused.has(id) && !this.removed.has(id)) this.deps.progress?.(id, index, {
                    phase: "saving", receivedBytes: file.bytes, totalBytes: file.bytes, image: value?.image,
                });
            };
            saving();
            const image = await this.deps.saveImage(localUrl, `${id}-${index}`, saving, file).finally(() => this.deps.progress?.(id, index));
            const write = checkpoint.then(async () => {
                if (this.removed.has(id) || this.paused.has(id)) return;
                const resolutionWarning = imageSizeMismatch(task.requestedSize, image, task.requestedAspectRatio);
                saved.set(index, { ...image, resultIndex: index, ...(resolutionWarning ? { resolutionWarning } : {}) });
                task = { ...task, images: [...saved.entries()].sort(([a], [b]) => a - b).map(([, item]) => item) };
                await this.put(task);
            });
            checkpoint = write.catch(() => {});
            await write;
        }));
        if (this.removed.has(id) || this.paused.has(id)) return;
        const failed = imports.find(result => result.status === "rejected");
        if (failed?.status === "rejected") throw failed.reason;
        if (state.status !== "ready") return;
        if (!task.expectedImages || saved.size !== task.expectedImages ||
            [...saved.keys()].some(index => index < 0 || index >= task.expectedImages!)) throw new Error("本机图片尚未全部导入");
        const finishedAt = Date.now();
        const completed: ImageTask = { ...task, status: "completed", error: undefined, modelCallFinishedAt: finishedAt, desktopCleanupPending: true };
        await this.deps.completed(task);
        if (this.removed.has(id) || this.paused.has(id)) return;
        await this.put(completed);
        if (this.removed.has(id) || this.paused.has(id)) return;
        updateModelCall(id, "success", { ...observation, finishedAt });
        this.deps.clearProgress?.(id);
        this.progressRevision.delete(id);
        await this.releaseStaged(completed);
    }

    async refresh(id: string, finalReply?: ImageTaskReply) {
        const original = this.tasks.get(id);
        if (!original?.remoteId || this.busy.has(id) || ["completed", "failed", "uncertain", "paused"].includes(original.status)) return;
        if (this.deps.desktop) return this.readDesktop(id, "resume");
        clearTimeout(this.timers.get(id));
        this.timers.delete(id);
        this.busy.add(id);
        let task = original;
        let phase: ImagePhase | undefined = "save";
        try {
            if (!finalReply && this.deps.online?.() === false) {
                await this.put({ ...task, status: "waiting", error: "网络已断开，联网后自动继续取图" });
                return;
            }
            if (!task.expectedImages || task.images.length < task.expectedImages) {
                let reply = finalReply;
                if (!reply) {
                    const key = await this.deps.credentials(task);
                    if (!key) { await this.put({ ...task, status: "credentials", error: "请恢复提交此任务时使用的 API Key，再继续取图。" }); return; }
                    phase = "poll";
                    reply = await this.deps.poll(task.remoteId!, key);
                } else {
                    phase = "submit";
                }
                const { value, pollMs } = reply;
                if (this.removed.has(id) || this.paused.has(id)) return;
                if (phase === "poll" && (!value || typeof value.status !== "string" || !value.status.trim())) {
                    throw new SyntaxError("任务查询缺少有效状态");
                }
                if ((value.task_id || value.id) && (value.task_id || value.id) !== task.remoteId) throw new SyntaxError("任务编号不一致");
                task = { ...task, pollMs: pollMs || task.pollMs, ...(value.expires_at ? { expiresAt: value.expires_at * 1000 } : {}) };
                const terminal = terminalImageResult(value);
                if (terminal) {
                    updateModelCall(task.id, terminal.reason ? "failed" : "cancelled", imageCallObservation(reply));
                    if (terminal.reason) reportImageFailure(phase, new Error(terminal.message),
                        { transport: "http", retryable: false, reason: terminal.reason as ImageReason });
                    phase = "save";
                    task = { ...task, status: "failed", error: terminal.message };
                    await this.put(task);
                    return;
                }
                if (value.status !== "completed") { phase = "save"; await this.put({ ...task, status: "processing", error: undefined }); return; }
                const sources = taskImageSources(value);
                phase = "save";
                updateModelCall(task.id, "pending", imageCallObservation(reply));
                task = { ...task, status: "saving", expectedImages: sources.length, error: undefined };
                await this.put(task);
                const saved = new Map(task.images.map((image, index) => [image.resultIndex ?? index, image]));
                let checkpoints: Promise<void> = Promise.resolve();
                // Downloads are independent; a slow or broken first image cannot block its siblings.
                // Serialize only local checkpoints so out-of-order completions never overwrite each other.
                const results = await Promise.allSettled(sources.map(async (source, index) => {
                    if (saved.has(index) || this.removed.has(id) || this.paused.has(id)) return;
                    // Each image may be at a different stage. Cached and inline originals stay local.
                    const remote = /^https:\/\//i.test(source);
                    let downloading = false;
                    try {
                        const image = await this.deps.saveImage(source, `${task.id}-${index}`, value => {
                            downloading = remote && value.phase === "download";
                            if (!this.removed.has(id) && !this.paused.has(id)) this.deps.progress?.(id, index, value);
                        });
                        downloading = false;
                        const checkpoint = checkpoints.then(async () => {
                            if (this.removed.has(id)) return;
                            const resolutionWarning = imageSizeMismatch(task.requestedSize, image, task.requestedAspectRatio);
                            saved.set(index, { ...image, resultIndex: index, ...(resolutionWarning ? { resolutionWarning } : {}) });
                            task = { ...task, images: [...saved.entries()].sort(([a], [b]) => a - b).map(([, value]) => value) };
                            await this.put(task);
                        });
                        checkpoints = checkpoint.catch(() => undefined);
                        await checkpoint;
                    } catch (error) {
                        if (!this.removed.has(id) && !this.paused.has(id)) {
                            reportImageFailure(downloading ? "download" : "save", error, { transport: downloading ? "http" : "local" });
                        }
                        throw error;
                    } finally { this.deps.progress?.(id, index); }
                }));
                const failure = results.find(result => result.status === "rejected");
                if (failure?.status === "rejected") { phase = undefined; throw failure.reason; } // Reported per original above.
            }
            if (this.removed.has(id) || this.paused.has(id)) return;
            await this.deps.completed(task);
            const finishedAt = Date.now();
            await this.put({ ...task, status: "completed", error: undefined, modelCallFinishedAt: finishedAt });
            updateModelCall(task.id, "success", { finishedAt });
        } catch (error) {
            if (phase === "poll" && (this.removed.has(id) || this.paused.has(id))) return;
            const terminal = phase === "poll" && error instanceof ImageTaskHttpError && [404, 410].includes(error.status);
            if (phase && !this.removed.has(id) && !this.paused.has(id)) {
                reportImageFailure(phase, error, { transport: phase === "save" ? "local" : "http", ...(phase === "poll" && { retryable: !terminal && !(error instanceof ImageTaskHttpError && [401, 403].includes(error.status)) }),
                    ...(error instanceof SyntaxError && { reason: "invalid-data" }) });
            }
            if (terminal) updateModelCall(task.id, error.status === 404 ? "unknown" : "failed", { httpStatus: error.status });
            const auth = phase === "poll" && error instanceof ImageTaskHttpError && [401, 403].includes(error.status);
            // Keep a known terminal outcome even if its first local checkpoint failed.
            if (task.status !== "failed") task = { ...task, status: terminal ? "failed" : auth ? "credentials" : "waiting", error: terminal ? "任务不存在或已过期，请检查是否仍使用原 API Key。不会自动重新生成。" : auth ? "原 API Key 无效或无权限，请在配置中修复后继续取图。" : "连接或图片保存暂未完成，将自动重试取图，不会重复生成。" };
            try { await this.put(task); }
            catch (writeError) {
                if (this.removed.has(id) || this.paused.has(id)) return;
                if (phase !== "save") reportImageFailure("save", writeError, { transport: "local" });
                if (task.status !== "failed") throw writeError;
                this.tasks.set(id, { ...task, error: task.error + " 本机记录保存失败，请检查存储空间。" });
                this.emit(id);
            }
        } finally {
            this.busy.delete(id);
            const latest = this.tasks.get(id);
            if (latest && this.recoverable(latest) && latest.status !== "credentials" && this.deps.online?.() !== false) this.schedule(id, latest.pollMs);
        }
    }

    resume(id: string): Promise<void> {
        const existing = this.resumes.get(id);
        if (existing) return existing;
        const action = this.continueOriginal(id).finally(() => this.resumes.delete(id));
        this.resumes.set(id, action);
        return action;
    }
    private async continueOriginal(id: string) {
        const task = this.tasks.get(id);
        if (!task?.remoteId || this.busy.has(id) || ["completed", "failed", "uncertain"].includes(task.status)) return;
        this.paused.delete(id);
        if (task.status === "paused") {
            await this.put({ ...task, status: task.expectedImages ? "saving" : "processing", error: undefined });
            updateModelCall(id, "pending");
        }
        if (this.deps.desktop && this.desktopReads.has(id)) {
            // Do not queue a reconnect behind a sibling's local import.
            await this.deps.desktop.call("resume", receipt(task));
            void this.readDesktop(id).catch(error => reportImageFailure("save", error, { transport: "local" }));
            return;
        }
        await this.refresh(id);
    }
    async resumeAll() {
        await this.initialize();
        if (this.deps.desktop) {
            // Focus and initial hydration must not race the desktop's own retry timer.
            await Promise.all([...this.tasks.values()].filter(task => this.recoverable(task) && !this.submitting.has(task.id))
                .map(task => this.readDesktop(task.id, task.status === "credentials" ? "resume" : "track")));
        } else await Promise.all([...this.tasks.values()].filter(task => this.recoverable(task)).map(task => this.resume(task.id)));
    }
    async pause(id: string) {
        clearTimeout(this.timers.get(id));
        const task = this.tasks.get(id);
        if (task && this.recoverable(task)) {
            this.paused.add(id);
            this.deps.clearProgress?.(id);
            await this.deps.desktop?.call("pause", receipt(task));
            await this.put({ ...task, status: "paused", error: "已暂停取图，可继续获取原任务结果" });
            updateModelCall(id, "unknown");
        }
    }
    async remove(id: string) {
        updateModelCall(id, "unknown");
        const existing = this.tasks.get(id);
        if (existing) await this.deps.desktop?.call("remove", receipt(existing));
        this.removed.add(id);
        this.deps.clearProgress?.(id);
        this.progressRevision.delete(id);
        clearTimeout(this.timers.get(id));
        await this.deps.storage.remove(id);
        this.tasks.delete(id);
        this.emit(id);
    }
    close() { this.unsubscribe?.(); this.timers.forEach(clearTimeout); this.timers.clear(); }
}

function imageCallObservation(reply: ImageTaskReply) {
    return { httpStatus: reply.httpStatus, usage: readModelUsage(reply.value.result) ?? readModelUsage(reply.value) };
}

/** Only fixed OneYes paths are used; never follow a poll_url to another host with the Key. */
export async function imageTaskRequest(url: string, key: string, body?: Record<string, unknown> | FormData, jobId?: string): Promise<ImageTaskReply> {
    const multipart = body instanceof FormData;
    const response = await fetch(url, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...(jobId && { "x-oneyes-image-job": jobId }), ...(body && !multipart ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: multipart ? body : JSON.stringify(body) } : {}), redirect: "error", cache: "no-store" });
    let value;
    try { value = await response.json(); } catch (error) {
        if (response.ok) throw error;
        throw new ImageTaskHttpError(response.status, `OneYes 异步生图响应无效（HTTP ${response.status}）`);
    }
    if (!response.ok) throw new ImageTaskHttpError(response.status, value?.error?.message || `OneYes 异步生图失败（HTTP ${response.status}）`);
    const pollMs = imagePollDelay(response.headers.get("retry-after"));
    return { value, httpStatus: response.status, ...(pollMs && { pollMs }) };
}
