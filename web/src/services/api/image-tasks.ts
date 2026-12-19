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
    expiresAt?: number;
    pollMs: number;
    status: "submitting" | "processing" | "waiting" | "credentials" | "saving" | "completed" | "failed" | "uncertain" | "paused";
    error?: string;
    expectedImages?: number;
    images: TaskImage[];
};
export type ImageTaskReceipt = { id?: string; task_id?: string; status?: string; expires_at?: number; result?: { data?: Array<{ url?: string; b64_json?: string }> }; image_url?: string; error?: { message?: string; code?: string; type?: string } | string };
export type ImageTaskReply = { value: ImageTaskReceipt; pollMs?: number; httpStatus?: number };
export type ImageTaskDependencies = {
    storage: { list(): Promise<ImageTask[]>; put(task: ImageTask): Promise<unknown>; remove(id: string): Promise<unknown> };
    credentials(task: ImageTask): Promise<string | undefined>;
    submit(path: string, body: Record<string, unknown> | FormData, key: string): Promise<ImageTaskReply>;
    poll(id: string, key: string): Promise<ImageTaskReply>;
    saveImage(source: string, id: string, onProgress?: (value: ImageTransferProgress) => void): Promise<TaskImage>;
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

// A successful HTTP query can return a terminal task failure. Only the task
// status can cancel it. Never treat free-form messages as cancellation signals.
function terminalImageResult({ status, error }: ImageTaskReceipt): { reason?: ImageReason; message: string } | undefined {
    if (status === "cancelled" || status === "canceled") return { message: "服务端已取消生图任务，不会自动重新生成。" };
    if (status === "expired") return { reason: "not-found", message: "服务端确认任务已过期，无法继续取图。已保存的图片仍保留在本机。" };
    if (status !== "failed") return;
    const code = typeof error === "object" ? error?.code || error?.type : undefined;
    switch (code) {
        case "rate_limit_exceeded": return { reason: "rate-limit", message: "生图服务已限流，本次任务已结束。请稍后再试。" };
        case "invalid_image": return { reason: "invalid-image", message: "服务端无法处理参考图，请检查原图后再试。" };
        case "invalid_request_error": return { reason: "invalid-data", message: "生图参数未通过校验，请检查生成配置。" };
        case "invalid_api_key": return { reason: "authentication", message: "生图任务认证失败，请检查模型配置。" };
        case "permission_denied": return { reason: "permission", message: "当前账号无权使用该模型，请检查模型配置。" };
        case "timeout": return { reason: "timeout", message: "服务端处理超时，本次生图任务已结束。" };
    }
    const message = typeof error === "string" ? error : error?.message;
    return { reason: "server", message: message === "余额不足" ? "余额不足" : "服务端生图失败，请查看用量后再决定是否重新生成。" };
}

export function taskImageSources(value: ImageTaskReceipt) {
    const data = value.result?.data;
    const sources = Array.isArray(data) && data.length ? data.map(item => item.b64_json ? `data:image/png;base64,${item.b64_json}` : item.url || "") : value.image_url ? [value.image_url] : [];
    if (!sources.length || sources.some(source => !/^https:\/\//i.test(source) && !/^data:image\/[a-z0-9.+-]+;base64,/i.test(source))) throw new SyntaxError("异步任务未返回有效图片，请保留任务并重试取图。");
    return sources;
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
    constructor(private deps: ImageTaskDependencies) {}

    initialize() {
        if (!this.loading) this.loading = (async () => {
            for (let task of await this.deps.storage.list()) {
                // A crash before the receipt was saved cannot be recovered by resubmitting.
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
            for (const task of this.tasks.values()) if (this.recoverable(task)) this.schedule(task.id, 0);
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
        if (this.deps.automatic === false) return;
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
            const reply = await this.deps.submit(path, body, key);
            const { value, pollMs } = reply;
            const remoteId = value.task_id || value.id;
            if (!remoteId || !/^[a-zA-Z0-9_-]+$/.test(remoteId)) throw new SyntaxError("服务端未返回有效任务编号");
            task = { ...task, remoteId, status: "processing", pollMs: pollMs || task.pollMs, ...(value.expires_at ? { expiresAt: value.expires_at * 1000 } : {}) };
            await this.put(task); // Receipt must be durable before the first poll.
            updateModelCall(task.id, "pending", imageCallObservation(reply));
            if (value.status === "completed" || terminalImageResult(value)) finalReply = reply;
        } catch (error) {
            if (task.remoteId) reportImageFailure("save", error, { transport: "local" });
            else reportImageFailure("submit", error, { transport: "http", duration_ms: Math.round(performance.now() - started), retryable: false,
                ...(error instanceof SyntaxError && { reason: "invalid-data" }) });
            const rejected = error instanceof ImageTaskHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
            updateModelCall(task.id, rejected ? "failed" : "unknown", { httpStatus: error instanceof ImageTaskHttpError ? error.status : undefined });
            await this.put({ ...task, status: rejected ? "failed" : "uncertain", error: rejected ? error.message : "提交响应中断，暂时无法确认是否受理。请先检查官网用量，避免重复扣费；不会自动重发。" });
            throw new Error(this.tasks.get(task.id)!.error);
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

    async refresh(id: string, finalReply?: ImageTaskReply) {
        const original = this.tasks.get(id);
        if (!original?.remoteId || this.busy.has(id) || ["completed", "failed", "uncertain", "paused"].includes(original.status)) return;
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
                        { transport: "http", retryable: false, reason: terminal.reason });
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

    async resume(id: string) {
        const task = this.tasks.get(id);
        if (!task?.remoteId || this.busy.has(id) || ["completed", "failed", "uncertain"].includes(task.status)) return;
        this.paused.delete(id);
        if (task.status === "paused") {
            await this.put({ ...task, status: task.expectedImages ? "saving" : "processing", error: undefined });
            updateModelCall(id, "pending");
        }
        await this.refresh(id);
    }
    async resumeAll() {
        await this.initialize();
        await Promise.all([...this.tasks.values()].filter(task => this.recoverable(task)).map(task => this.resume(task.id)));
    }
    async pause(id: string) {
        clearTimeout(this.timers.get(id));
        const task = this.tasks.get(id);
        if (task && this.recoverable(task)) {
            this.paused.add(id);
            await this.put({ ...task, status: "paused", error: "已暂停取图，可继续获取原任务结果" });
            updateModelCall(id, "unknown");
        }
    }
    async remove(id: string) {
        updateModelCall(id, "unknown");
        this.removed.add(id);
        clearTimeout(this.timers.get(id));
        await this.deps.storage.remove(id);
        this.tasks.delete(id);
        this.emit(id);
    }
    close() { this.timers.forEach(clearTimeout); this.timers.clear(); }
}

function imageCallObservation(reply: ImageTaskReply) {
    return { httpStatus: reply.httpStatus, usage: readModelUsage(reply.value.result) ?? readModelUsage(reply.value) };
}

/** Only fixed OneYes paths are used; never follow a poll_url to another host with the Key. */
export async function imageTaskRequest(url: string, key: string, body?: Record<string, unknown> | FormData): Promise<ImageTaskReply> {
    const multipart = body instanceof FormData;
    const response = await fetch(url, { method: body ? "POST" : "GET", headers: { Authorization: `Bearer ${key}`, Accept: "application/json", ...(body && !multipart ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: multipart ? body : JSON.stringify(body) } : {}), redirect: "error", cache: "no-store" });
    let value;
    try { value = await response.json(); } catch (error) {
        if (response.ok) throw error;
        throw new ImageTaskHttpError(response.status, `OneYes 异步生图响应无效（HTTP ${response.status}）`);
    }
    if (!response.ok) throw new ImageTaskHttpError(response.status, value?.error?.message || `OneYes 异步生图失败（HTTP ${response.status}）`);
    const after = response.headers.get("retry-after");
    const delay = after && /^\d+$/.test(after) ? Number(after) * 1000 : after ? Date.parse(after) - Date.now() : 0;
    return { value, httpStatus: response.status, ...(Number.isFinite(delay) && delay > 0 ? { pollMs: delay } : {}) };
}
