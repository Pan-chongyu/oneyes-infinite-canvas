import { test } from "node:test";
import assert from "node:assert/strict";
import { ImageTaskManager, ImageTaskHttpError, imageCredentialFingerprint, imageTaskRequest, taskImageSources, type ImageTask, type ImageTaskDependencies } from "./image-tasks";
import { applyCanvasImageTask, failMissingCanvasImageTasks, markCanvasImageTask } from "../../lib/canvas/canvas-image-task";
import { CanvasNodeType, type CanvasNodeData } from "../../types/canvas";

const image = { id: "local-0", storageKey: "image:blob", width: 1024, height: 768, bytes: 1234, mimeType: "image/png", resultIndex: 0 };
const seed = { id: "local", credential: "key-fingerprint", model: "default::gpt-image-2", prompt: "离线恢复测试", config: { model: "default::gpt-image-2", imageModel: "default::gpt-image-2", quality: "high", size: "4:3", count: "1" }, logId: "log-local", createdAt: Date.now() };
const processing = (): ImageTask => ({ ...structuredClone(seed), remoteId: "imgtask_remote", status: "processing", pollMs: 3000, images: [], expiresAt: Date.now() + 100000 });
const complete = { value: { id: "imgtask_remote", status: "completed", result: { data: [{ url: "https://images.example/1.png" }] } } };

test("resolution checks survive restart and preserve a completed original without another paid POST", async () => {
    const task = { ...processing(), requestedSize: "3840x2160", config: { ...seed.config, size: "4k@16:9" } };
    const f = fixture(new Map([[task.id, task]]));
    await f.manager.resumeAll();
    const saved = f.saved.get(task.id)!;
    assert.equal(saved.status, "completed");
    assert.equal(saved.config.size, "4k@16:9");
    assert.match(saved.images[0].resolutionWarning!, /请求 3840×2160，上游返回 1024×768/);
    assert.equal(saved.images[0].storageKey, image.storageKey);
    assert.equal(saved.images[0].width, 1024);
    const restarted = fixture(f.saved);
    await restarted.manager.resumeAll();
    assert.equal(restarted.calls.submits, 0);
    assert.equal(restarted.calls.polls, 0);
    assert.equal(restarted.saved.get(task.id)?.images[0].resolutionWarning, saved.images[0].resolutionWarning);
});
function fixture(saved = new Map<string, ImageTask>(), overrides: Partial<ImageTaskDependencies> = {}) {
    const calls = { submits: 0, polls: 0, saves: [] as string[], logs: [] as string[] };
    const deps: ImageTaskDependencies = {
        automatic: false,
        storage: { list: async () => [...saved.values()].map(value => structuredClone(value)), put: async task => { saved.set(task.id, structuredClone(task)); }, remove: async id => { saved.delete(id); } },
        credentials: async () => "sk-test-private",
        submit: async () => { calls.submits++; assert.equal(saved.get("local")?.status, "submitting"); return { value: { task_id: "imgtask_remote", status: "processing" }, pollMs: 3000 }; },
        poll: async id => { calls.polls++; assert.equal(id, "imgtask_remote"); return complete; },
        saveImage: async source => { calls.saves.push(source); return image; },
        completed: async task => { calls.logs.push(task.id); }, changed: () => {}, ...overrides,
    };
    return { manager: new ImageTaskManager(deps), calls, saved, deps };
}

function captureImageReports(t: import("node:test").TestContext) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    const events: Parameters<NonNullable<NonNullable<Window["oneYesDesktop"]>["diagnostics"]>["report"]>[0][] = [];
    Object.defineProperty(globalThis, "window", { configurable: true, value: { oneYesDesktop: {
        diagnostics: { report: async (event: typeof events[number]) => { events.push(event); } },
    } } });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, "window", previous);
        else Reflect.deleteProperty(globalThis, "window");
    });
    return events;
}

test("image diagnostics separate rejected POST, receipt persistence, invalid responses and GET authentication", async t => {
    const events = captureImageReports(t);
    const rejected = fixture(new Map(), { submit: async () => { throw new ImageTaskHttpError(422, "PRIVATE https://example.test/sk-secret"); } });
    await assert.rejects(rejected.manager.submit(seed, "/images/generations/async", {}, "sk-test-private"));
    const receipt = fixture();
    const put = receipt.deps.storage.put;
    receipt.deps.storage.put = async task => {
        if (task.status === "processing") throw Object.assign(new Error("PRIVATE"), { code: "ENOSPC" });
        return put(task);
    };
    await assert.rejects(receipt.manager.submit(seed, "/images/generations/async", {}, "sk-test-private"));
    const bad = fixture(new Map(), { submit: async () => ({ value: { status: "processing" } }) });
    await assert.rejects(bad.manager.submit(seed, "/images/generations/async", {}, "sk-test-private"));
    const expired = fixture(new Map([["local", processing()]]), { poll: async () => { throw new ImageTaskHttpError(401, "PRIVATE"); } });
    await expired.manager.resumeAll();
    assert.deepEqual(events.map(e => [e.operation, e.diagnosis?.phase, e.diagnosis?.transport, e.diagnosis?.reason, e.status]), [
        ["image-submit", "submit", "http", "invalid-data", 422],
        ["image-save", "save", "local", "storage", 0],
        ["image-submit", "submit", "http", "invalid-data", 0],
        ["image-poll", "poll", "http", "authentication", 401],
    ]);
    assert.equal(events[0].diagnosis?.retryable, false);
    assert.ok(Number.isInteger(events[0].diagnosis?.duration_ms));
    assert.equal(expired.calls.submits, 0);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE|sk-|https:|imgtask_remote|离线恢复测试|credential|prompt/);
});

test("terminal image receipts distinguish failed, expired, cancelled and actual GET errors without leaking messages", async t => {
    const events = captureImageReports(t);
    const cases = [
        { status: "failed", reason: "server" },
        { status: "failed", error: "PRIVATE: service cancelled job, sk-secret", reason: "server" },
        { status: "failed", error: { code: "rate_limit_exceeded", message: "PRIVATE" }, reason: "rate-limit" },
        { status: "failed", error: { code: "invalid_image", message: "PRIVATE" }, reason: "invalid-image" },
        { status: "failed", error: { code: "PRIVATE", message: "PRIVATE unauthorized" }, reason: "server" },
        { status: "expired", error: { message: "PRIVATE" }, reason: "not-found" },
        { status: "cancelled", error: "PRIVATE" },
        { status: "canceled" },
        { status: "failed", http: 404, reason: "not-found" },
        { status: "failed", http: 410, reason: "not-found" },
    ];
    for (const item of cases) {
        events.length = 0;
        const saved = new Map([["local", { ...processing(), images: [image], expectedImages: 2 }]]);
        let requests = 0;
        const mock = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
            requests++;
            assert.equal(init.method, "GET");
            return Response.json({ id: "imgtask_remote", status: item.status, error: item.error }, { status: item.http ?? 200 });
        });
        const f = fixture(saved, { poll: (id, key) => imageTaskRequest("https://mock.invalid/" + id, key) });
        await f.manager.resumeAll();
        mock.mock.restore();
        const restart = fixture(saved);
        await restart.manager.resumeAll();
        assert.equal(requests, 1);
        assert.equal(f.calls.submits + restart.calls.polls + restart.calls.submits, 0);
        const record = saved.get("local")!;
        assert.equal(record.status, "failed", item.status);
        assert.deepEqual(record.images, [image]);
        assert.equal(record.remoteId, "imgtask_remote");
        assert.doesNotMatch(record.error!, /PRIVATE|sk-secret/);
        assert.deepEqual(events.map(e => [e.operation, e.reason, e.diagnosis?.reason, e.status, e.diagnosis?.retryable]),
            item.reason ? [["image-poll", item.reason, item.reason, item.http ?? 0, false]] : []);
        assert.doesNotMatch(JSON.stringify(events), /PRIVATE|sk-|mock.invalid|imgtask_remote|credential|prompt/);
    }
});

test("a failed terminal write keeps the original outcome and reports the local error separately across restart", async t => {
    const events = captureImageReports(t);
    const f = fixture(new Map([["local", processing()]]), { poll: async () => ({ value: { status: "failed" } }) });
    const put = f.deps.storage.put;
    let interrupt = true;
    f.deps.storage.put = async task => {
        if (interrupt) { interrupt = false; throw Object.assign(new Error("PRIVATE"), { code: "ENOSPC" }); }
        return put(task);
    };
    await f.manager.resumeAll();
    assert.equal(f.saved.get("local")?.status, "failed");
    const restart = fixture(f.saved);
    await restart.manager.resumeAll();
    assert.equal(restart.calls.polls + restart.calls.submits, 0);
    assert.deepEqual(events.map(e => [e.operation, e.reason]), [["image-poll", "server"], ["image-save", "storage"]]);
});

test("unwritable storage never restarts a terminal task in the active session, including concurrent work", async t => {
    const events = captureImageReports(t);
    const saved = new Map(["a", "b"].map(id => [id, { ...processing(), id, remoteId: id }]));
    const polls: string[] = [];
    const f = fixture(saved, {
        poll: async id => { polls.push(id); return { value: { id, status: id === "a" ? "failed" : "expired" } }; },
    });
    f.deps.storage.put = async () => { throw Object.assign(new Error("PRIVATE"), { code: "ENOSPC" }); };
    await Promise.all([f.manager.resumeAll(), f.manager.resumeAll()]);
    await f.manager.resumeAll();
    assert.deepEqual(polls.sort(), ["a", "b"]);
    for (const id of polls) {
        assert.equal(f.manager.tasks.get(id)?.status, "failed");
        await assert.rejects(f.manager.waitFor(id), /存储空间/);
    }
    assert.deepEqual(events.map(e => e.reason).sort(), ["not-found", "server", "storage", "storage"]);
    assert.equal(f.calls.submits, 0);
});

test("an expired download link is not a missing task or an invalid generation Key", async t => {
    const events = captureImageReports(t);
    for (const status of [403, 404, 410]) {
        const f = fixture(new Map([["local", processing()]]), {
            saveImage: async (_src, _id, progress) => {
                progress?.({ phase: "download", receivedBytes: 0 });
                throw new ImageTaskHttpError(status, "PRIVATE");
            },
        });
        await f.manager.resumeAll();
        assert.equal(f.saved.get("local")?.status, "waiting");
        const restart = fixture(f.saved);
        await restart.manager.resumeAll();
        assert.equal(restart.calls.polls, 1);
        assert.equal(f.calls.submits + restart.calls.submits, 0);
        assert.equal(f.saved.get("local")?.status, "completed");
    }
    assert.deepEqual(events.map(e => e.operation), Array(3).fill("image-download"));
});

test("a terminal receipt on submit finishes immediately without a second request", async t => {
    const events = captureImageReports(t);
    for (const status of ["failed", "expired", "cancelled", "canceled"]) {
        let posts = 0;
        const f = fixture(new Map(), { submit: async () => { posts++; return { value: { task_id: "imgtask_remote", status } }; } });
        await assert.rejects(f.manager.submit(seed, "/images/generations/async", {}, "sk-test-private"));
        assert.equal(posts, 1);
        assert.equal(f.saved.get("local")?.status, "failed");
        assert.equal(f.calls.polls + f.calls.saves.length, 0);
    }
    assert.deepEqual(events.map(e => [e.operation, e.reason]), [["image-submit", "server"], ["image-submit", "not-found"]]);
});

test("parallel original failures retain their own phase, skip cancelled work and never replay generation", async t => {
    const events = captureImageReports(t);
    const saved = new Map([["local", processing()]]);
    const failed = fixture(saved, {
        poll: async () => ({ value: { status: "completed", result: { data: [{ url: "https://example.test/PRIVATE" }, { b64_json: "PRIVATE" }] } } }),
        saveImage: async (source, _id, progress) => {
            progress?.({ phase: "download", receivedBytes: 0 });
            if (source.startsWith("https:")) {
                await new Promise(resolve => setImmediate(resolve));
                throw Object.assign(new Error("PRIVATE"), { status: 403 });
            }
            progress?.({ phase: "saving", receivedBytes: 123 });
            throw Object.assign(new Error("PRIVATE"), { code: "ENOSPC" });
        },
    });
    await failed.manager.resumeAll();
    assert.deepEqual(events.map(e => [e.operation, e.diagnosis?.transport, e.reason]), [
        ["image-save", "local", "storage"], ["image-download", "http", "permission"],
    ]);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE|https:|imgtask_remote|base64/);
    const restored = fixture(saved);
    await restored.manager.resumeAll();
    assert.equal(restored.calls.submits, 0);
    assert.equal(saved.get("local")?.status, "completed");
    const cancelled = fixture(new Map([["local", processing()]]), { poll: async () => ({ value: { status: "cancelled" } }) });
    await cancelled.manager.resumeAll();
    assert.equal(events.length, 2);
});

test("generation entry point sends one safe diagnostic per async or streamed HTTP failure, never a second POST", async t => {
    const events = captureImageReports(t);
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const memory = { getItem: () => null, setItem() {}, removeItem() {} };
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: memory });
    Object.assign(window, { localStorage: memory });
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, "localStorage", previous);
        else Reflect.deleteProperty(globalThis, "localStorage");
    });
    const { requestGeneration } = await import("./image");
    const { imageTasks } = await import("../../stores/use-image-task-store");
    const { defaultConfig, useConfigStore } = await import("../../stores/use-config-store");
    const config = { ...defaultConfig, channels: [{ ...defaultConfig.channels[0], apiKey: "sk-private" }] };
    let posts = 0;
    t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
        assert.equal(init.method, "POST");
        return Response.json({ error: { message: "PRIVATE" } }, { status: ++posts === 1 ? 422 : 401 });
    });
    const isolated = fixture(new Map(), { submit: (path, body, key) => imageTaskRequest(path, key, body) });
    t.mock.method(imageTasks, "submit", isolated.manager.submit.bind(isolated.manager));
    const original = useConfigStore.getState().config;
    try {
        for (const asyncImageGeneration of [true, false]) {
            useConfigStore.setState({ config: { ...config, asyncImageGeneration } });
            await assert.rejects(requestGeneration(config, "PRIVATE"));
        }
        assert.equal(posts, 2);
        assert.deepEqual(events.map(e => [e.operation, e.status, e.diagnosis?.reason]), [
            ["image-submit", 422, "invalid-data"], ["image-submit", 401, "authentication"],
        ]);
        assert.doesNotMatch(JSON.stringify(events), /PRIVATE|sk-private|https:|credential|prompt/);
    } finally { useConfigStore.setState({ config: original }); }
});

test("native aspect selection stays with the original receipt during restart", async () => {
    const task = { ...processing(), model: "default::gpt-image-2.6-sunburst", requestedSize: "1024x1024", requestedAspectRatio: "1:1" };
    for (const [width, height] of [[1254, 1254], [941, 1672]]) {
        const f = fixture(new Map([[task.id, task]]), { saveImage: async () => ({ ...image, width, height }) });
        await f.manager.resumeAll();
        const completed = f.saved.get(task.id)!;
        assert.equal(completed.status, "completed");
        assert.equal(completed.images[0].width, width);
        assert.equal(completed.images[0].height, height);
        if (width === height) assert.equal(completed.images[0].resolutionWarning, undefined);
        else assert.match(completed.images[0].resolutionWarning!, /请求 1:1.*941×1672/);
        assert.equal(f.calls.submits, 0);
    }
});
async function until(check: () => boolean) {
    for (let n = 0; n < 100; n++) { if (check()) return; await new Promise(resolve => setImmediate(resolve)); }
    assert.fail("Task did not reach expected state");
}

test('completed submission receipts download immediately after persistence without a timer, credentials lookup or duplicate GET', async () => {
    let release!: () => void;
    const durableReceipt = new Promise<void>(resolve => { release = resolve; });
    const f = fixture(new Map(), {
        submit: async () => complete,
        credentials: async () => { assert.fail('the completed reply already came from the submitted Key'); },
        poll: async () => { assert.fail('do not query the same completed result again'); },
    });
    const put = f.deps.storage.put;
    f.deps.storage.put = async task => { if (task.remoteId && !task.images.length) await durableReceipt; return put(task); };
    const pending = f.manager.submit(seed, '/images/generations/async', {}, 'sk-test-private');
    await until(() => f.saved.get('local')?.status === 'submitting');
    assert.equal(f.calls.saves.length, 0, 'a usable image never outruns its durable receipt');
    release();
    assert.deepEqual(await pending, [image]);
    assert.equal(f.saved.get('local')?.status, 'completed');
    assert.equal(f.calls.saves.length, 1);
});

test('an immediate completed reply with missing or interrupted originals retains the receipt and resumes with GET only', async () => {
    for (const missing of [false, true]) {
        const f = fixture(new Map(), { submit: async () => missing ? { value: { id: 'imgtask_remote', status: 'completed' } } : complete,
            saveImage: async () => { throw new TypeError('interrupted original'); } });
        const pending = f.manager.submit(seed, '/images/generations/async', {}, 'sk-test-private');
        await until(() => f.saved.get('local')?.status === 'waiting');
        assert.equal(f.saved.get('local')?.remoteId, 'imgtask_remote');
        assert.equal(f.calls.polls, 0);
        f.deps.saveImage = async () => image;
        await f.manager.resume('local');
        assert.deepEqual(await pending, [image]);
        assert.equal(f.calls.polls, 1);
    }
});

test('transfer ticks never persist display URLs or complete a task before its original checkpoint, and clear after failure', async () => {
    const ticks: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = fixture(new Map([['local', processing()]]), {
        progress: (id, index, value) => ticks.push({ id, index, value }),
        saveImage: async (_source, _id, progress) => {
            progress?.({ phase: 'download', receivedBytes: 24, totalBytes: 100 });
            progress?.({ phase: 'saving', receivedBytes: 100, image: { url: 'blob:transient', width: 1024, height: 768 } });
            await gate;
            throw new Error('disk full');
        },
    });
    await f.manager.initialize();
    const pending = f.manager.refresh('local');
    await until(() => ticks.length === 2);
    assert.equal(f.saved.get('local')?.status, 'saving');
    assert.equal(f.saved.get('local')?.images.length, 0);
    assert.ok(!JSON.stringify([...f.saved.values()]).includes('blob:transient'));
    release(); await pending;
    assert.equal(f.saved.get('local')?.status, 'waiting');
    assert.deepEqual(ticks.at(-1), { id: 'local', index: 0, value: undefined });
    assert.equal(f.calls.submits, 0);
});

test("receipt is persisted before polling, network recovery only queries the original paid task", async () => {
    let polls = 0;
    const f = fixture(new Map(), { poll: async () => { if (!polls++) throw new TypeError("offline"); return complete; } });
    const pending = f.manager.submit(seed, "/images/generations/async", { prompt: seed.prompt }, "sk-test-private");
    await until(() => f.manager.tasks.get("local")?.status === "processing");
    assert.equal(f.saved.get("local")?.remoteId, "imgtask_remote");
    await f.manager.refresh("local");
    assert.equal(f.saved.get("local")?.status, "waiting");
    await f.manager.resumeAll();
    assert.deepEqual(await pending, [image]);
    assert.equal(f.calls.submits, 1);
    assert.equal(polls, 2);
    assert.ok(!JSON.stringify([...f.saved.values()]).includes("sk-test-private"));
});

test("restart recovers all pending slots and interrupted local downloads without any POST", async () => {
    const saved = new Map([["local", processing()]]);
    let download = 0;
    const first = fixture(saved, { saveImage: async () => { download++; throw new TypeError("download disconnected"); } });
    await first.manager.initialize(); await first.manager.refresh("local"); first.manager.close();
    assert.equal(saved.get("local")?.status, "waiting");
    const restored = fixture(saved);
    await restored.manager.initialize(); await restored.manager.resumeAll();
    assert.equal(restored.manager.tasks.get("local")?.status, "completed");
    assert.equal(restored.calls.submits, 0); assert.equal(download, 1); assert.equal(restored.calls.saves.length, 1);
    await restored.manager.resumeAll(); assert.equal(restored.calls.saves.length, 1);
});

test("a transient task-cache startup failure can retry recovery without resubmitting", async () => {
    const saved = new Map([["local", processing()]]);
    const f = fixture(saved);
    const list = f.deps.storage.list;
    let fail = true;
    f.deps.storage.list = async () => { if (fail) { fail = false; throw new Error("temporary IndexedDB error"); } return list(); };
    await assert.rejects(f.manager.initialize(), /temporary IndexedDB error/);
    await f.manager.resumeAll();
    assert.equal(f.manager.tasks.get("local")?.status, "completed");
    assert.equal(f.calls.submits, 0);
    assert.equal(f.calls.polls, 1);
});

test("a lost submission response, invalid receipt and crash before receipt never trigger a second generation", async () => {
    for (const submit of [async () => { throw new TypeError("receipt lost"); }, async () => ({ value: { status: "processing" } })]) {
        const f = fixture(new Map(), { submit });
        await assert.rejects(f.manager.submit(seed, "/images/generations/async", {}, "private"), /不会自动重发/);
        assert.equal(f.saved.get("local")?.status, "uncertain");
        const restart = fixture(f.saved); await restart.manager.initialize(); await restart.manager.resumeAll();
        await restart.manager.resume("local"); assert.equal(restart.calls.submits + restart.calls.polls, 0);
    }
    const task = { ...processing(), remoteId: undefined, status: "submitting" as const };
    const f = fixture(new Map([["local", task]])); await f.manager.initialize(); await f.manager.resumeAll();
    assert.equal(f.saved.get("local")?.status, "uncertain"); assert.equal(f.calls.submits, 0);
});

test("no paid request is sent if local persistence or canvas association fails", async () => {
    const f = fixture(); f.deps.storage.put = async () => { throw new Error("disk full"); };
    await assert.rejects(f.manager.submit(seed, "/images/edits/async", new FormData(), "private"), /disk full/);
    assert.equal(f.calls.submits, 0);
    const g = fixture();
    await assert.rejects(g.manager.submit(seed, "/images/edits/async", new FormData(), "private", { onTask: async () => { throw new Error("canvas not saved"); } }), /canvas not saved/);
    assert.equal(g.calls.submits, 0); assert.equal(g.saved.size, 0);
});

test("account/Key changes block polling and an invalid/expired/failed task is not regenerated", async () => {
    const f = fixture(new Map([["local", processing()]]), { credentials: async () => undefined });
    await f.manager.initialize(); await f.manager.refresh("local");
    assert.equal(f.saved.get("local")?.status, "credentials"); assert.equal(f.calls.polls, 0);
    f.deps.credentials = async () => "original-key"; await f.manager.resume("local");
    assert.equal(f.saved.get("local")?.status, "completed");
    for (const status of [401, 403, 404, 410, 503]) {
        const g = fixture(new Map([["local", processing()]]), { poll: async () => { throw new ImageTaskHttpError(status, "server failure"); } });
        await g.manager.initialize(); await g.manager.refresh("local");
        assert.equal(g.saved.get("local")?.status, [401, 403].includes(status) ? "credentials" : [404, 410].includes(status) ? "failed" : "waiting"); assert.equal(g.calls.submits, 0);
    }
    const failed = fixture(new Map([["local", processing()]]), { poll: async () => ({ value: { status: "failed", error: { message: "余额不足" } } }) });
    await failed.manager.initialize(); await failed.manager.refresh("local");
    assert.equal(failed.saved.get("local")?.error, "余额不足"); assert.equal(failed.calls.saves.length, 0);
});

test("partially saved multi-image results resume at the next image and survive a history write failure", async () => {
    const task = { ...processing(), status: "waiting" as const, expectedImages: 2, images: [image] };
    let logFailure = true;
    const f = fixture(new Map([["local", task]]), { poll: async () => ({ value: { ...complete.value, result: { data: [{ url: "https://images.example/1.png" }, { b64_json: "second" }] } } }), completed: async () => { if (logFailure) { logFailure = false; throw Error("history unavailable"); } } });
    await f.manager.initialize(); await f.manager.refresh("local");
    assert.deepEqual(f.calls.saves, ["data:image/png;base64,second"]);
    assert.equal(f.saved.get("local")?.status, "waiting");
    f.deps.credentials = async () => undefined;
    await f.manager.resume("local");
    assert.equal(f.saved.get("local")?.status, "completed"); assert.equal(f.calls.saves.length, 1);
});

test("concurrent results checkpoint out of order, preserve every sibling and only recover missing images after restart", async () => {
    const saved = new Map(Array.from({ length: 12 }, (_, index) => {
        const id = `parallel-${index}`;
        return [id, { ...processing(), id, remoteId: id }] as const;
    }));
    const gates = new Map<string, { resolve(): void; reject(error: Error): void }>();
    const poll: ImageTaskDependencies["poll"] = async id => ({ value: { id, status: "completed", result: { data: [0, 1, 2].map(index => ({ url: `https://images.example/${id}-${index}.png` })) } } });
    const first = fixture(saved, { poll, saveImage: async (_source, id) => {
        await new Promise<void>((resolve, reject) => { gates.set(id, { resolve, reject }); });
        return { ...image, id, storageKey: `image:${id}` };
    } });
    const running = first.manager.resumeAll();
    await until(() => gates.size === 36); // No image waits for another image or another task's download.
    for (const task of saved.values()) {
        gates.get(`${task.id}-2`)!.resolve();
        gates.get(`${task.id}-1`)!.resolve();
    }
    await until(() => [...saved.values()].every(task => task.images.length === 2));
    for (const task of saved.values()) assert.deepEqual(task.images.map(image => image.resultIndex), [1, 2]);
    for (const task of saved.values()) {
        const gate = gates.get(`${task.id}-0`)!;
        if (task.id === "parallel-0") gate.reject(new TypeError("first image interrupted")); else gate.resolve();
    }
    await running;
    assert.equal(saved.get("parallel-0")?.status, "waiting");
    for (const task of saved.values()) if (task.id !== "parallel-0") {
        assert.equal(task.status, "completed");
        assert.deepEqual(task.images.map(image => image.id), [0, 1, 2].map(index => `${task.id}-${index}`));
    }
    first.manager.close();
    const restored = fixture(saved, { poll });
    await restored.manager.resumeAll();
    assert.deepEqual(restored.calls.saves, ["https://images.example/parallel-0-0.png"]);
    assert.deepEqual(saved.get("parallel-0")?.images.map(image => image.resultIndex), [0, 1, 2]);
    assert.equal(saved.get("parallel-0")?.status, "completed");
    assert.equal(first.calls.submits + restored.calls.submits, 0);
});

test("a durable primary image displays before slow siblings or history finish while retaining recovery", async () => {
    for (const slotted of [false, true]) {
        const target = { projectId: "project", nodeId: "node", ...(slotted ? { imageId: "slot" } : {}) };
        const task: ImageTask = { ...processing(), target, expectedImages: 2, status: "saving", images: [image] };
        const node: CanvasNodeData = { id: "node", type: CanvasNodeType.Image, title: "test", position: { x: 0, y: 0 }, width: 320, height: 320, metadata: { status: "loading", ...(slotted ? { images: [{ id: "slot", status: "loading", imageTaskId: task.id, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }] } : { imageTaskId: task.id }) } };
        const visible = applyCanvasImageTask(node, task, { ...image, url: "blob:original" });
        assert.equal(visible.metadata?.status, "success");
        assert.equal(visible.metadata?.content, "blob:original");
        assert.equal(slotted ? visible.metadata?.images?.[0].imageTaskId : visible.metadata?.imageTaskId, task.id, "unfinished history retains the original recovery association");
        const waiting = applyCanvasImageTask(visible, { ...task, status: "waiting", error: "history disconnected" }, { ...image, url: "blob:original" });
        assert.equal(waiting.metadata?.status, "success");
        assert.equal(waiting.metadata?.errorDetails, undefined);
        assert.equal(waiting.metadata?.images?.[0]?.errorDetails, undefined);
        const finished = applyCanvasImageTask(waiting, { ...task, status: "completed" }, { ...image, url: "blob:original" });
        assert.equal(slotted ? finished.metadata?.images?.[0].imageTaskId : finished.metadata?.imageTaskId, undefined);
        const newer = markCanvasImageTask([node], target, "newer")[0];
        assert.equal(applyCanvasImageTask(newer, task, { ...image, url: "blob:original" }), newer);
    }
});

test("unchanged processing polls do not rewrite storage, notify every task or replace canvas nodes", async () => {
    let writes = 0, changes = 0;
    const f = fixture(new Map([["local", processing()]]), { poll: async () => ({ value: { id: "imgtask_remote", status: "processing" } }), changed: () => { changes++; } });
    const put = f.deps.storage.put;
    f.deps.storage.put = task => { writes++; return put(task); };
    await f.manager.initialize(); changes = 0;
    for (let index = 0; index < 20; index++) await f.manager.resumeAll();
    assert.equal(writes + changes, 0);
    const target = { projectId: "project", nodeId: "node", imageId: "slot" };
    const task = { ...processing(), target };
    const node: CanvasNodeData = { id: "node", type: CanvasNodeType.Image, title: "test", position: { x: 0, y: 0 }, width: 320, height: 320, metadata: { status: "loading", images: [{ id: "slot", status: "loading", imageTaskId: task.id, content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }] } };
    const applied = applyCanvasImageTask(node, task);
    assert.equal(applyCanvasImageTask(applied, task), applied);
    assert.equal(applyCanvasImageTask(applied, task).metadata?.images, applied.metadata?.images);
});

test("overlapping refreshes are coalesced and pause/removal win over an in-flight response", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const f = fixture(new Map([["local", processing()]]), { poll: async () => { await gate; return complete; } });
    await f.manager.initialize();
    const first = f.manager.refresh("local"); await f.manager.refresh("local");
    await f.manager.pause("local"); release(); await first;
    assert.equal(f.saved.get("local")?.status, "paused");
    await f.manager.resume("local"); assert.equal(f.saved.get("local")?.status, "completed");
    let releaseRemoved!: () => void;
    const removedGate = new Promise<void>(resolve => { releaseRemoved = resolve; });
    const g = fixture(new Map([["local", processing()]]), { poll: async () => { await removedGate; return complete; } });
    await g.manager.initialize(); const running = g.manager.refresh("local");
    await g.manager.remove("local"); releaseRemoved(); await running;
    assert.equal(g.saved.size, 0); assert.equal(g.manager.tasks.size, 0);
});

test("offline recovery and an elapsed receipt expiry still query the server instead of discarding results", async () => {
    const f = fixture(new Map([["local", processing()]]), { online: () => false });
    await f.manager.initialize(); await f.manager.refresh("local"); assert.equal(f.calls.polls, 0);
    assert.equal(f.saved.get("local")?.status, "waiting");
    f.deps.online = () => true; await f.manager.resumeAll(); assert.equal(f.saved.get("local")?.status, "completed");
    const g = fixture(new Map([["local", { ...processing(), expiresAt: Date.now() - 1 }]]));
    await g.manager.initialize(); await g.manager.refresh("local");
    assert.equal(g.saved.get("local")?.status, "completed"); assert.equal(g.calls.polls, 1); assert.equal(g.calls.submits, 0);
    for (const status of ["expired", "cancelled"]) {
        const h = fixture(new Map([["local", processing()]]), { poll: async () => ({ value: { status } }) });
        await h.manager.initialize(); await h.manager.refresh("local");
        assert.equal(h.saved.get("local")?.status, "failed");
        assert.equal(h.calls.submits + h.calls.saves.length, 0);
    }
});

test("old image tasks survive prolonged processing, a restart and a download interruption without another POST", async () => {
    const saved = new Map([["local", { ...processing(), createdAt: 1, expiresAt: 2 }]]);
    const f = fixture(saved, { poll: async () => ({ value: { status: "processing" } }) });
    await f.manager.initialize();
    for (let n = 0; n < 150; n++) await f.manager.refresh("local");
    assert.equal(saved.get("local")?.status, "processing");
    f.manager.close();
    const interrupted = fixture(saved, { saveImage: async () => { throw new TypeError("download disconnected"); } });
    await interrupted.manager.initialize(); await interrupted.manager.refresh("local"); interrupted.manager.close();
    assert.equal(saved.get("local")?.status, "waiting");
    const restored = fixture(saved);
    await restored.manager.initialize(); await restored.manager.resumeAll();
    assert.equal(saved.get("local")?.status, "completed");
    assert.equal(f.calls.submits + interrupted.calls.submits + restored.calls.submits, 0);
});

test("JSON and multipart use the real async protocol and obey server Retry-After without enabling SSE", async () => {
    const original = globalThis.fetch;
    const seen: RequestInit[] = [];
    try {
        globalThis.fetch = async (_url, options) => { seen.push(options!); return Response.json({ task_id: "remote", status: "processing" }, { status: 202, headers: { "Retry-After": "3" } }); };
        assert.equal((await imageTaskRequest("https://oneyes.ai/v1/images/generations/async", "private", { model: "gpt-image-2", prompt: "test", n: 1 })).pollMs, 3000);
        const body = new FormData(); body.set("image", new Blob(["ref"]), "ref.png");
        await imageTaskRequest("https://oneyes.ai/v1/images/edits/async", "private", body);
        assert.equal(JSON.parse(String(seen[0].body)).stream, undefined);
        assert.equal(new Headers(seen[1].headers).has("content-type"), false); assert.ok(seen[1].body instanceof FormData);
        assert.equal(seen[1].redirect, "error"); assert.equal(seen[1].cache, "no-store");
        assert.ok(seen.every(request => !request.signal), "submission and polling must not create a local timeout signal");
        globalThis.fetch = async () => Response.json({ error: { message: "异步接口未开启" } }, { status: 404 });
        await assert.rejects(imageTaskRequest("https://oneyes.ai/v1/images/generations/async", "private", {}), /异步接口未开启/);
    } finally { globalThis.fetch = original; }
    assert.notEqual(await imageCredentialFingerprint("key-A"), await imageCredentialFingerprint("key-B"));
    assert.deepEqual(taskImageSources({ status: "completed", image_url: "https://images.example/fallback.png" }), ["https://images.example/fallback.png"]);
    for (const url of ["file:///secret", "http://insecure/image", "javascript:alert(1)"]) assert.throws(() => taskImageSources({ image_url: url }));
});

test("canvas recovery updates only the original node/slot and preserves successful siblings and newer tasks", () => {
    const target = { projectId: "project", nodeId: "node", imageId: "slot-2" };
    const node: CanvasNodeData = { id: "node", type: CanvasNodeType.Image, title: "test", position: { x: 1, y: 2 }, width: 640, height: 480, metadata: { status: "loading", content: "old", primaryImageId: "slot-1", images: [ { id: "slot-1", status: "success", content: "old", naturalWidth: 1, naturalHeight: 1, bytes: 1, mimeType: "image/png" }, { id: "slot-2", status: "loading", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" } ] } };
    const marked = markCanvasImageTask([node], target, "local")[0];
    const task: ImageTask = { ...processing(), status: "completed", target, images: [image] };
    const saving = applyCanvasImageTask(marked, { ...task, status: "waiting", expectedImages: 1, images: [] });
    assert.match(saving.metadata?.images?.[1].loadingMessage || "", /正在重新连接/);
    const downloading = applyCanvasImageTask(marked, { ...task, status: 'saving', expectedImages: 1, images: [] });
    assert.match(downloading.metadata?.images?.[1].loadingMessage || '', /图片已生成/);
    const applied = applyCanvasImageTask(marked, task, { ...image, url: "blob:restored" });
    assert.equal(applied.metadata?.images?.[1].content, "blob:restored"); assert.equal(applied.metadata?.images?.[0].content, "old");
    assert.equal(applied.metadata?.content, "old"); assert.equal(applied.metadata?.status, "success");
    assert.equal(applied.metadata?.images?.[1].imageTaskId, undefined);
    assert.equal(applyCanvasImageTask(applied, task, { ...image, url: "blob:restored" }), applied);
    const newer = markCanvasImageTask([marked], target, "newer")[0]; assert.equal(applyCanvasImageTask(newer, task, { ...image, url: "blob:restored" }), newer);
});

test("missing durable task receipts clear orphaned canvas spinners without resubmitting", () => {
    const node: CanvasNodeData = { id: "node", type: CanvasNodeType.Image, title: "test", position: { x: 0, y: 0 }, width: 320, height: 320, metadata: { status: "loading", imageTaskId: "missing-task", images: [{ id: "slot", status: "loading", imageTaskId: "missing-task", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }] } };
    const recovered = failMissingCanvasImageTasks(node, new Map(), "project");
    assert.equal(recovered.metadata?.status, "error");
    assert.equal(recovered.metadata?.images?.[0].status, "error");
    assert.match(recovered.metadata?.errorDetails || "", /检查官网用量/);
    assert.equal(node.metadata?.status, "loading", "recovery does not mutate the stored snapshot");
});

test("live canvas generation stays loading before receipt binding, but a restart still settles orphaned slots", () => {
    const node: CanvasNodeData = { id: "node", type: CanvasNodeType.Image, title: "test", position: { x: 0, y: 0 }, width: 320, height: 320, metadata: { status: "loading", loadingMessage: "正在准备生成…", images: [{ id: "slot", status: "loading", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }] } };
    assert.equal(failMissingCanvasImageTasks(node, new Map(), "project", true), node);
    const target = { projectId: "project", nodeId: "node", imageId: "slot" };
    const task = { ...processing(), status: "submitting" as const, target };
    const marked = markCanvasImageTask([node], target, task.id)[0];
    const submitting = applyCanvasImageTask(marked, task);
    assert.equal(submitting.metadata?.images?.[0].status, "loading");
    assert.equal(submitting.metadata?.images?.[0].loadingMessage, "正在提交生成…");
    assert.equal(failMissingCanvasImageTasks(submitting, new Map([[task.id, task]]), "project"), submitting);
    const restored = failMissingCanvasImageTasks(node, new Map(), "project");
    assert.equal(restored.metadata?.status, "error", "a missing receipt after restart must not spin forever");
    assert.match(restored.metadata?.errorDetails || "", /检查官网用量/);
});

test("multi-image recovery settles slots without receipts while preserving active sibling tasks", () => {
    const target = { projectId: "project", nodeId: "node", imageId: "slot-1" };
    const node: CanvasNodeData = { id: "node", type: CanvasNodeType.Image, title: "test", position: { x: 0, y: 0 }, width: 320, height: 320, metadata: { status: "loading", images: [ { id: "slot-1", status: "loading", imageTaskId: "active", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }, { id: "slot-2", status: "loading", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" } ] } };
    const restored = failMissingCanvasImageTasks(node, new Map([["active", { ...processing(), id: "active", target }]]), "project");
    assert.equal(restored.metadata?.images?.[0].status, "loading");
    assert.equal(restored.metadata?.images?.[1].status, "error");
    assert.equal(restored.metadata?.status, "loading", "the active sibling still owns a spinner");
    const completed = applyCanvasImageTask(restored, { ...processing(), id: "active", target, status: "completed", images: [image] }, { ...image, url: "blob:restored" });
    assert.equal(completed.metadata?.images?.[0].status, "success");
    assert.equal(completed.metadata?.images?.[1].status, "error");
    assert.equal(completed.metadata?.status, "success", "an orphaned sibling cannot leave the node spinning");
});

test("recovery rejects receipts associated with another node or image slot", () => {
    const node: CanvasNodeData = { id: "node", type: CanvasNodeType.Image, title: "test", position: { x: 0, y: 0 }, width: 320, height: 320, metadata: { status: "loading", images: [{ id: "slot", status: "loading", imageTaskId: "wrong", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" }] } };
    const wrongTask = { ...processing(), target: { projectId: "project", nodeId: "other-node", imageId: "slot" } };
    assert.equal(failMissingCanvasImageTasks(node, new Map([["wrong", wrongTask]]), "project").metadata?.status, "error");
    const wrongSlotTask = { ...processing(), target: { projectId: "project", nodeId: "node", imageId: "other-slot" } };
    assert.equal(failMissingCanvasImageTasks(node, new Map([["wrong", wrongSlotTask]]), "project").metadata?.images?.[0].status, "error");
});

test('transient GET failures and malformed success bodies remain resumable and distinct from terminal receipts', async t => {
    const events = captureImageReports(t);
    for (const [reply, reason, status] of [
        [() => Response.json({ error: { message: 'PRIVATE cancelled' } }, { status: 503 }), 'server', 503],
        [() => Response.json({ error: { message: 'PRIVATE' } }, { status: 429 }), 'rate-limit', 429],
        [() => new Response('<!doctype html>PRIVATE'), 'invalid-data', 0],
        [() => Response.json(null), 'invalid-data', 0],
        [() => Response.json({ error: { message: 'PRIVATE' } }), 'invalid-data', 0],
        [() => { throw new TypeError('Failed to fetch PRIVATE'); }, 'network', 0],
    ] as const) {
        events.length = 0;
        let gets = 0;
        const mock = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
            assert.equal(init.method, 'GET'); gets++; return reply();
        });
        const f = fixture(new Map([['local', processing()]]), { poll: (id, key) => imageTaskRequest('https://mock.invalid/' + id, key) });
        await Promise.all([f.manager.resumeAll(), f.manager.resumeAll()]);
        mock.mock.restore();
        assert.equal(gets, 1);
        assert.equal(f.saved.get('local')?.status, 'waiting');
        assert.deepEqual(events.map(row => [row.operation, row.reason, row.status, row.diagnosis?.retryable]), [['image-poll', reason, status, true]]);
        assert.doesNotMatch(JSON.stringify(events), /PRIVATE|mock.invalid|imgtask_remote|sk-test/);
        const restarted = fixture(f.saved);
        await restarted.manager.resumeAll();
        assert.equal(restarted.saved.get('local')?.status, 'completed');
        assert.equal(f.calls.submits + restarted.calls.submits, 0);
        assert.equal(restarted.calls.polls, 1);
    }
});

test("paused or removed image tasks ignore late HTTP failures without reporting or scheduling a recovery", async t => {
    const events = captureImageReports(t);
    for (const action of ["pause", "remove"] as const) {
        let enter!: () => void, release!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const blocked = new Promise<void>(resolve => { release = resolve; });
        const f = fixture(new Map([["local", processing()]]), {
            poll: async () => { enter(); await blocked; throw new ImageTaskHttpError(410, "PRIVATE"); },
        });
        await f.manager.initialize();
        const reading = f.manager.refresh("local");
        await entered;
        await f.manager[action]("local");
        release();
        await reading;
        assert.equal(f.saved.get("local")?.status, action === "pause" ? "paused" : undefined);
        const reopened = fixture(f.saved);
        await reopened.manager.resumeAll();
        assert.equal(reopened.calls.polls + reopened.calls.submits + f.calls.submits, 0);
        assert.deepEqual(events, []);
    }
});

const desktopResult = {
    remoteId: "imgtask_remote", status: "ready" as const, expectedImages: 1, pollMs: 2500,
    files: [{ index: 0, bytes: 1234, sha256: "a".repeat(64) }],
};

test("a lost renderer response recovers the native receipt without a second POST or a renderer GET", async () => {
    const events: string[] = [];
    let posts = 0;
    const f = fixture(undefined, {
        submit: async (_path, _body, _key, jobId) => {
            assert.equal(jobId, seed.id);
            posts++;
            throw new TypeError("renderer disconnected after acceptance");
        },
        desktop: { subscribe: () => () => {}, call: async (op, input) => {
            events.push(op);
            if (op === "imported") {
                assert.deepEqual(input.imported, [0]);
                assert.equal(f.saved.get(seed.id)?.status, "completed");
                return;
            }
            return desktopResult;
        } },
    });
    const images = await f.manager.submit(seed, "/images/generations/async", {}, "sk-test-private");
    await f.manager.resumeAll();
    assert.equal(posts, 1);
    assert.equal(f.calls.polls, 0);
    assert.deepEqual(images, [image]);
    assert.ok(f.calls.saves[0].startsWith("oneyes-canvas://app/image-inbox/local/0/"));
    assert.equal(f.saved.get(seed.id)?.remoteId, desktopResult.remoteId);
    assert.deepEqual(events, ["state", "track", "imported"]);
});

test("after an interrupted desktop cleanup a restart only acknowledges the already durable original", async () => {
    const saved = new Map<string, ImageTask>([[seed.id, { ...seed, remoteId: desktopResult.remoteId, status: "completed",
        expectedImages: 1, images: [image], pollMs: 2500, desktopCleanupPending: true }]]);
    const events: string[] = [];
    const f = fixture(saved, { desktop: { subscribe: () => () => {}, call: async (op, input) => {
        events.push(op);
        assert.deepEqual(input.imported, [0]);
        return undefined;
    } } });
    await f.manager.initialize();
    await f.manager.resumeAll();
    assert.deepEqual(events, ["imported"]);
    assert.deepEqual(f.calls, { submits: 0, polls: 0, saves: [], logs: [] });
    assert.equal(saved.get(seed.id)?.desktopCleanupPending, undefined);
});

test("a local history write failure keeps all completed files and can finish offline without another download", async () => {
    let fail = true, acknowledged = false;
    const saved = new Map<string, ImageTask>([[seed.id, { ...seed, remoteId: desktopResult.remoteId,
        status: "processing", images: [], pollMs: 2500 }]]);
    const f = fixture(saved, {
        desktop: { subscribe: () => () => {}, call: async op => {
            if (op === "imported") { acknowledged = true; return; }
            return desktopResult;
        } },
        completed: async () => { if (fail) throw new Error("synthetic write failure"); },
    });
    await f.manager.initialize();
    await f.manager.resumeAll().catch(() => {});
    assert.equal(acknowledged, false);
    assert.equal(saved.get(seed.id)?.status, "waiting");
    assert.equal(saved.get(seed.id)?.images.length, 1);
    fail = false;
    await f.manager.resume(seed.id);
    assert.equal(acknowledged, true);
    assert.equal(saved.get(seed.id)?.status, "completed");
    assert.equal(f.calls.saves.length, 1);
    assert.equal(f.calls.polls + f.calls.submits, 0);
});

test("native snapshots restore live progress, later clicks coalesce without delaying a sibling's import", async () => {
    const task = processing();
    const events: string[] = [], ticks: number[] = [];
    const gate = Promise.withResolvers<void>();
    const partial = { ...desktopResult, expectedImages: 2, status: "saving" as const,
        transfers: { 1: { phase: "download" as const, receivedBytes: 91, totalBytes: 130 } } };
    const f = fixture(new Map([[task.id, task]]), {
        desktop: { subscribe: () => () => {}, call: async (op, input) => {
            assert.equal(input.remoteId, task.remoteId);
            events.push(op);
            return partial;
        } },
        progress: (_id, index, value) => {
            if (index === 0 && value) {
                assert.equal(value.phase, "saving");
                assert.equal(value.receivedBytes, 1234, "import must not rewind an already completed transfer");
            }
            if (index === 1 && value) ticks.push(value.receivedBytes);
        },
        saveImage: async (_, __, progress, original) => {
            assert.equal(original?.sha256, "a".repeat(64));
            progress?.({ phase: "download", receivedBytes: 0 });
            await gate.promise;
            return image;
        },
    });
    await f.manager.initialize();
    await until(() => ticks.length > 0);
    const first = f.manager.resume(task.id);
    assert.equal(f.manager.resume(task.id), first);
    await first;
    assert.equal(events.filter(op => op === "resume").length, 1);
    assert.equal(ticks[0], 91);
    gate.resolve();
    await until(() => f.saved.get(task.id)?.images.length === 1);
    assert.equal(f.calls.submits, 0);
    assert.equal(f.calls.polls, 0);
    f.manager.close();
});

test("a renderer refresh never replaces newer transfer bytes with an older state snapshot", async () => {
    const task = processing();
    const ticks: number[] = [];
    let notify!: () => void;
    const f = fixture(new Map([[task.id, task]]), {
        progress: (_, __, value) => { if (value) ticks.push(value.receivedBytes); },
        desktop: {
            subscribe: (_, progress) => { notify = () => progress(task.id, 0, { phase: "download", receivedBytes: 96 }); return () => {}; },
            call: async () => {
                notify();
                return { ...desktopResult, status: "saving", files: [], transfers: { 0: { phase: "download", receivedBytes: 52 } } };
            },
        },
    });
    await f.manager.initialize();
    await f.manager.resumeAll();
    assert.deepEqual(ticks, [96, 96]);
    assert.equal(JSON.stringify(f.saved.get(task.id)).includes("receivedBytes"), false);
    f.manager.close();
});
