import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import axios, { AxiosError, type InternalAxiosRequestConfig } from "axios";
import localforage from "localforage";
import expanded from "../../../../test/fixtures/video-catalog-expanded.json";
import { fixedVideoRows, videoFeed } from "../../../../test/fixtures/video-catalog-fixture.mjs";
import { parseVideoCatalog } from "../../../../desktop/video-catalog.mjs";
import type { AiConfig } from "@/stores/use-config-store";
import type { VideoRoute } from "@/lib/video-routing";
import type { VideoAttempt } from "./video-routing";

const storage = new Map<string, string>();
globalThis.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => { storage.set(k, v); }, removeItem: k => { storage.delete(k); }, clear: () => storage.clear(), key: i => [...storage.keys()][i] ?? null, get length() { return storage.size; } };
globalThis.window = { localStorage } as unknown as Window & typeof globalThis;
const { defaultConfig, useConfigStore } = await import("@/stores/use-config-store");
const { useVideoCatalogStore } = await import("@/stores/use-video-catalog-store");
const { useVideoRecoveryStore } = await import("@/services/video-recovery");
const { queryClient } = await import("@/lib/query-client");
const { fetchModelCatalogEntries } = await import("./model-catalog");
const { videoRouteInput, videoRouteIssue, videoRouteKey, eligibleVideoChoices, routeChoices, useVideoRoutes, saveVideoRoute, readVideoRoute } = await import("@/lib/video-routing");
const { runVideoModels } = await import("./video-routing");
const { createVideoGenerationTask, waitForVideoGenerationTask, isDefinitiveVideoFailure } = await import("./video");
const { materialSnapshot, VideoReferenceCheckError } = await import("./video-reference-check");

const prefix = "oneyes-minimax::";
const models = expanded.data.filter(row => row.id.startsWith("doubao-seedance-"));
const [a, b, c] = models.map(row => prefix + row.recommended_request_id);
const ids = expanded.data.flatMap(row => row.request_ids);
const input = { prompt: "A synthetic camera test, no user content", imageCount: 0, videoCount: 0, audioCount: 0 };
const initial: AiConfig = {
    ...defaultConfig,
    channels: [{ ...defaultConfig.channels[0], id: "oneyes-minimax", apiKey: "synthetic-routing-key",
        models: ids.map(name => ({ name, capability: "video" as const })) }],
    model: a, videoModel: a, size: "16:9", videoMode: "reference", vquality: "720", videoSeconds: "5",
};
const oldAdapter = axios.defaults.adapter;
const interceptor = axios.interceptors.request.use(request => {
    request.url = request.url?.replace("oneyes-canvas://app/oneyes-api", "https://oneyes.ai");
    return request;
});
const primary: VideoRoute = { mode: "priority", failover: true, backups: [c, b] };
const setPlan = (plan: VideoRoute | null = primary, config = initial) => {
    const scope = videoRouteKey(config, config.model);
    assert.ok(scope);
    useVideoRoutes.setState({ [scope]: plan });
    return scope;
};
let generation: string[] = [];
let nonces: string[] = [];
let gets: string[] = [];
function respond(post: (request: InternalAxiosRequestConfig) => unknown, get?: (request: InternalAxiosRequestConfig) => unknown) {
    axios.defaults.adapter = async request => {
        let data;
        if (request.method === "post") {
            assert.equal(request.url, "https://oneyes.ai/v1/videos");
            const fields = JSON.parse(await (request.data as Blob).text());
            assert.equal(fields.prompt, input.prompt);
            assert.equal(fields.resolution, "720p");
            assert.equal(fields.duration, 5);
            assert.equal(fields.ratio, "16:9");
            generation.push(prefix + fields.model);
            nonces.push(String(request.headers.get("Idempotency-Key")));
            data = await post(request);
        } else {
            assert.equal(request.method, "get");
            gets.push(request.url!.split("/").at(-1)!);
            assert.ok(get, "unexpected GET");
            data = await get(request);
        }
        return { data, headers: {}, statusText: "OK", status: 200, config: request };
    };
}
function reject(request: InternalAxiosRequestConfig, status: number, code: string, extra: object = {}) {
    throw new AxiosError("isolated error", "ERR_BAD_REQUEST", request, undefined, {
        data: { error: { code, message: "private-field" }, ...extra }, headers: {}, statusText: "Rejected", status, config: request,
    });
}
const submit = (attempt: VideoAttempt) => createVideoGenerationTask(attempt.config, input.prompt, [], {
    singleAttempt: attempt.singleAttempt, assertCurrent: attempt.assertCurrent,
});
beforeEach(async () => {
    queryClient.clear();
    generation = []; gets = []; nonces = [];
    const feed = videoFeed(expanded.data);
    window.oneYesDesktop = { models: { list: async () => ({ data: ids }), videoCatalog: async () => ({ data: feed }) } } as unknown as NonNullable<Window["oneYesDesktop"]>;
    useVideoCatalogStore.setState({ catalog: parseVideoCatalog(feed), delayed: false, restore: async () => {}, sync: async () => {} });
    useConfigStore.setState({ config: structuredClone(initial) });
    useVideoRoutes.setState({}, true);
    axios.defaults.adapter = async () => { throw Error("unmocked HTTP"); };
    await fetchModelCatalogEntries(initial.channels[0], true);
});
after(() => { axios.defaults.adapter = oldAdapter; axios.interceptors.request.eject(interceptor); queryClient.clear(); });

test("a saved plan survives reload only on its exact credential and primary, outside the project and key data", async () => {
    const scope = videoRouteKey(initial, a)!;
    const store = new Map<string, unknown>();
    const { setItem, getItem, removeItem } = localforage;
    try {
        localforage.setItem = async (key, value) => { store.set(key, structuredClone(value)); return value; };
        localforage.getItem = (async key => store.get(key) ?? null) as typeof getItem;
        localforage.removeItem = async key => { store.delete(key); };
        await saveVideoRoute(scope, primary);
        assert.doesNotMatch(JSON.stringify([...store]), /synthetic-routing-key|synthetic camera/);
        useVideoRoutes.setState({}, true);
        await Promise.all([readVideoRoute(scope), readVideoRoute(scope)]);
        assert.deepEqual(useVideoRoutes.getState()[scope], primary);
        const different = { ...initial, channels: [{ ...initial.channels[0], apiKey: "another-credential" }] };
        assert.equal(videoRouteKey(different, a), undefined);
        assert.notEqual(videoRouteKey(initial, b), scope);
        await saveVideoRoute(scope, null);
        assert.equal(store.size, 0);
    } finally { Object.assign(localforage, { setItem, getItem, removeItem }); }
});

test("one canonical option per authorized model, no cross-key, aliases, scripts, upscale or unsupported settings", async () => {
    const config = structuredClone(initial);
    const alternate = { ...config.channels[0], id: "alternative", apiKey: "unrelated" };
    config.channels.push(alternate);
    const old = prefix + models[0].id;
    const choices = routeChoices(config, old);
    assert.equal(choices[0]?.value, old);
    assert.equal(choices.filter(choice => choice.canonical === models[0].id).length, 1);
    assert.ok(choices.every(choice => choice.value.startsWith(prefix) && choice.information.includes("¥") && choice.canonical !== "video-upscale"));
    const plan = { ...primary, backups: [c, a, old, b, c, "alternative::" + models[2].id, "unknown"] };
    assert.deepEqual(eligibleVideoChoices(config, old, plan, input).map(item => item.value), [old, c, b]);
    const longer = { ...config, model: c, videoSeconds: "30" };
    assert.deepEqual(eligibleVideoChoices(longer, c, { ...primary, backups: [a, b] }, input).map(item => item.value), [c]);
    assert.equal(eligibleVideoChoices(config, old, plan, { ...input, imageCount: 100 }).length, 1);
    config.channels[0].models.find(item => prefix + item.name === b)!.script = "custom script";
    assert.ok(!routeChoices(config, old).some(item => item.value === b));
    window.oneYesDesktop!.models.list = async () => ({ data: [models[0].id] });
    await fetchModelCatalogEntries(config.channels[0], true);
    assert.deepEqual(routeChoices(config, old).map(item => item.value), [old]);
});

test("routing shares source, duplicate and file-limit checks with the original material preflight", () => {
    const config = structuredClone(initial);
    const item = { id: "clip", name: "test.mp4", type: "video/mp4", url: "blob:local", bytes: 42 };
    const inputFor = (source: typeof item & { fileId?: string }) => videoRouteInput(input.prompt, materialSnapshot(config, {
        referenceImages: [], referenceVideos: [source, source], referenceAudios: [],
    }).materials);
    const clip = inputFor(item);
    assert.equal(clip.videoCount, 1);
    assert.equal(videoRouteIssue(config, b, clip), undefined);
    config.channels[0].models.find(m => prefix + m.name === b)!.referenceFileMaxBytes = { video: 41 };
    assert.match(videoRouteIssue(config, b, clip) || "", /参考视频 1.*大小/);
    assert.deepEqual(eligibleVideoChoices(config, a, primary, clip).map(item => item.value), [a, c]);
    const uploaded = inputFor({ ...item, fileId: "file_0123456789abcdefghij" });
    assert.match(videoRouteIssue(config, a, uploaded) || "", /参考视频 1.*原始素材/);
    assert.equal(generation.length, 0);
});

test("candidate checks use measured format, geometry and duration, excluding the dedicated extension source", () => {
    useVideoCatalogStore.setState({ catalog: parseVideoCatalog(videoFeed(fixedVideoRows())) });
    const model = prefix + "fixture-fixed-extension";
    const config = { ...initial, model, videoModel: model, vquality: "1080", videoGenerateAudio: "true" };
    const media = materialSnapshot(config, {
        referenceImages: [{ id: "img", type: "image/png", dataUrl: "blob:image", name: "scene.png" }],
        referenceVideos: ["first", "second"].map(id => ({ id, type: "video/mp4", url: "blob:" + id, name: id + ".mp4" })),
        referenceAudios: [],
    }).materials;
    const request = videoRouteInput(input.prompt, media);
    const [image, first, second] = media;
    image.measured = { width: 300, height: 800, bytes: 1000, mime: "image/png" };
    assert.match(videoRouteIssue(config, model, request) || "", /宽高比/);
    const newSource = { ...image, measured: undefined };
    assert.equal(videoRouteInput(input.prompt, [newSource], media).materials?.[0].measured?.height, 800);
    for (const replaced of [{ ...newSource, revision: 1 }, { ...newSource, url: "blob:replacement" }]) {
        assert.equal(videoRouteInput(input.prompt, [replaced], media).materials?.[0].measured, undefined);
    }
    image.measured.height = 750;
    first.measured = { durationMs: 21000, bytes: 10000, mime: "video/webm" };
    assert.match(videoRouteIssue(config, model, request) || "", /WEBM/);
    first.measured.mime = "video/mp4";
    second.measured = { durationMs: 21000, bytes: 10000, mime: "video/mp4" };
    assert.match(videoRouteIssue(config, model, request) || "", /合计时长/);
    assert.equal(videoRouteIssue({ ...config, videoReferenceTask: "extend_source" }, model, request), undefined);
    first.measured.durationMs = 600001;
    assert.match(videoRouteIssue({ ...config, videoReferenceTask: "extend_source" }, model, request) || "", /600/);
    assert.equal(generation.length, 0);
});

test("no automatic second paid attempt without a plan, for a single-model caller or for balanced-only mode", async () => {
    respond(req => reject(req, 400, "video_model_unavailable"));
    await assert.rejects(runVideoModels(initial, input, submit));
    setPlan();
    await assert.rejects(runVideoModels(initial, input, submit, { singleModel: true }));
    setPlan({ ...primary, mode: "balanced", failover: false });
    respond(req => reject(req, 429, "large_material_busy"));
    await assert.rejects(runVideoModels(initial, input, submit));
    assert.equal(generation.length, 3);
});

test("explicit rejection traverses the exact priority list once with unchanged parameters and independent idempotency keys", async () => {
    setPlan({ ...primary, backups: [a, c, c, b] });
    respond(req => generation.length === 3 ? { id: "last" } : reject(req, 400, "video_model_unavailable"));
    const task = await runVideoModels(initial, input, submit);
    assert.deepEqual(generation, [a, c, b]);
    assert.equal(task.model, b);
    assert.ok(nonces.every(value => value && value !== "undefined"));
    assert.equal(new Set(nonces).size, 3);
    generation = [];
    respond(req => reject(req, 429, "large_material_busy"));
    await assert.rejects(runVideoModels(initial, input, submit));
    assert.deepEqual(generation, [a, c, b]);
});

test("local load reservation spreads simultaneous starts and releases on failure; equally free models rotate", async () => {
    setPlan({ ...primary, mode: "balanced" });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const selected: string[] = [];
    const task = ({ config }: VideoAttempt) => { selected.push(config.model); return pending; };
    const batch = [runVideoModels(initial, input, task), runVideoModels(initial, input, task), runVideoModels(initial, input, task)];
    assert.deepEqual(new Set(selected), new Set([a, b, c]));
    release();
    await Promise.all(batch);
    const next = await runVideoModels(initial, input, async attempt => attempt.config.model);
    assert.equal(next, selected[0]);
    await assert.rejects(runVideoModels(initial, input, async () => { throw Error("network"); }));
    const last = await runVideoModels(initial, input, async attempt => attempt.config.model);
    assert.equal(last, selected[2]);
});

test("balanced dispatch counts other native tasks only in the current account and ignores completed jobs", async () => {
    setPlan({ ...primary, mode: "balanced", failover: false });
    const channel = initial.channels[0];
    const job = (model: string, key: string) => ({
        model, key, taskId: key, provider: "openai" as const, site: channel.baseUrl, channelId: channel.id,
        accountId: channel.oneYes?.accountId, state: "pending", parameters: {}, createdAt: Date.now(),
    });
    const jobs = [job(a, "active"), { ...job(c, "other-window"), state: "querying" },
        { ...job(b, "completed"), state: "saved" }, { ...job(b, "unrelated"), accountId: (channel.oneYes?.accountId || 0) + 1 },
        { ...job(b, "different-site"), site: "https://example.invalid" }];
    useVideoRecoveryStore.setState({ jobs });
    try {
        const selected = await runVideoModels(initial, input, async attempt => {
            assert.equal(attempt.singleAttempt, true);
            assert.equal(attempt.canSwitch, false);
            return attempt.config.model;
        });
        assert.equal(selected, b);
        assert.deepEqual(useVideoRecoveryStore.getState().jobs, jobs);
        assert.equal(gets.length + generation.length, 0);
    } finally {
        useVideoRecoveryStore.setState({ jobs: [] });
    }
});

test("users can move the first choice below a backup, even in a two-model set", async () => {
    setPlan({ ...primary, backups: [b], primaryIndex: 1 });
    respond(request => generation.length === 1 ? reject(request, 400, "video_model_unavailable") : { id: "success" });
    const task = await runVideoModels(initial, input, submit);
    assert.equal(task.id, "success");
    assert.deepEqual(generation, [b, a]);
    assert.equal(initial.model, a);
});

test("HTTP 200 terminal original generation failure switches once, while restoring the original only performs GET", async () => {
    setPlan();
    respond(() => ({ request_id: "task-" + generation.length }), req => req.url!.endsWith("/task-1") ?
        { id: "task-1", status: "failed", error: { code: "video_generation_failed" } } :
        req.url!.endsWith("/content") ? new Blob(["original"], { type: "video/mp4" }) : { status: "completed" });
    await runVideoModels(initial, input, async attempt => waitForVideoGenerationTask(attempt.config, await submit(attempt)));
    assert.deepEqual(generation, [a, c]);
    assert.deepEqual(gets, ["task-1", "task-2", "content"]);
    await assert.rejects(waitForVideoGenerationTask(initial, { provider: "openai", id: "task-1", model: a }));
    assert.deepEqual(generation, [a, c]);
});

test("distinguish rejected fields from a missing receipt and from a real failed task, even after sanitization", async () => {
    const { videoTaskStatus, videoTaskIssue } = await import("@/components/layout/video-task-status");
    const { videoRequestDiagnostic, safeVideoDiagnostics } = await import("../../../../desktop/video-diagnostics.mjs");
    const site = "https://oneyes.ai";
    const id = "10000000-0000-4000-8000-000000000001";
    const submit = videoRequestDiagnostic(site + "/v1/videos",
        { error: { code: "unsupported_field", message: "private-provider private.invalid" } },
        { "x-request-id": id }, 400);
    const rejected = {
        key: "record", provider: "openai" as const, state: "failed", site, channelId: "fixture", model: "magi-2-1080p",
        parameters: {}, createdAt: 1, modelCall: { startedAt: 1, httpStatus: 400 }, diagnostics: safeVideoDiagnostics({ submit }),
    };
    assert.equal(rejected.diagnostics.submit?.gatewayRequestId, id);
    assert.equal(rejected.diagnostics.submit?.errorCode, "unsupported_field");
    assert.equal(videoTaskStatus(rejected, false, true).label, "提交被拒");
    assert.equal(videoTaskStatus(rejected, false, true).recoveryAction, undefined);
    const issue = videoTaskIssue(rejected);
    assert.match(issue!.next, /参数/);
    assert.doesNotMatch(JSON.stringify([issue, rejected.diagnostics]), /（422）|private|https:/);
    const missing = { ...rejected, modelCall: undefined, diagnostics: undefined };
    assert.equal(videoTaskStatus(missing, false, true).label, "未取得任务号");
    assert.match(videoTaskIssue(missing)!.next, /勿重复生成/);
    const original = { ...missing, taskId: "real-task" };
    assert.equal(videoTaskStatus(original, false, true).label, "生成失败");
    assert.equal(videoTaskStatus(original, false, true).recoveryAction, "查询原任务");
    assert.match(videoTaskIssue(original)!.title, /生成未完成/);
});

test("unconfirmed outcomes, safety limits, transport failure, cancellation, receipt mismatches and download errors never fail over", async () => {
    setPlan();
    const posts: Array<(request: InternalAxiosRequestConfig) => unknown> = [
        req => reject(req, 409, "creation_outcome_unknown"), req => reject(req, 401, "model_unavailable"),
        req => reject(req, 403, "access_denied"), req => reject(req, 429, "rate_limit_exceeded"),
        req => reject(req, 400, "invalid_reference_format"), req => reject(req, 400, "content_policy_rejected"),
        req => reject(req, 400, "unsupported_field"), req => reject(req, 400, "conflicting_media_modes"),
        req => reject(req, 422, "model_unavailable", { task_id: "already-accepted" }),
        req => reject(req, 400, "model_unavailable", { accepted: "unknown" }),
        req => reject(req, 400, "model_unavailable", { result: { id: "original" } }),
        req => reject(req, 429, "large_material_busy", { status: "pending" }),
        req => reject(req, 500, "model_unavailable"), req => reject(req, 408, "timeout"),
        () => { throw new AxiosError("network", "ERR_NETWORK"); }, () => { throw new axios.CanceledError(); },
        () => ({ status: "failed" }),
    ];
    for (const handler of posts) {
        generation = []; respond(handler);
        await assert.rejects(runVideoModels(initial, input, submit), error => !isDefinitiveVideoFailure(error));
        assert.deepEqual(generation, [a]);
    }
    const queries: typeof posts = [
        () => ({ status: "expired" }), () => ({ status: "cancelled" }),
        () => ({ status: "failed", id: "different-task" }), () => ({ status: "failed", error: { code: "video_generation_timeout" } }),
        () => ({ status: "failed", error: { code: "content_policy_rejected" } }),
        () => ({ status: "failed", error_code: "video_generation_timeout" }),
        () => ({ status: "failed", result: { id: "existing-output" } }),
        req => reject(req, 422, "video_generation_failed"),
        req => req.url!.endsWith("/content") ? reject(req, 400, "video_model_unavailable") : { status: "completed" },
    ];
    for (const get of queries) {
        generation = []; respond(() => ({ id: "current-task" }), get);
        await assert.rejects(runVideoModels(initial, input, async attempt => waitForVideoGenerationTask(attempt.config, await submit(attempt))));
        assert.deepEqual(generation, [a]);
    }
    assert.equal(isDefinitiveVideoFailure(Error("video_generation_failed")), false);
});

test("abort, changing Key or prompt, and disabling routing invalidate the rest of an in-flight plan", async () => {
    for (const reason of ["abort", "account", "draft", "disable"]) {
        generation = [];
        useConfigStore.setState({ config: initial });
        setPlan();
        const controller = new AbortController();
        let changed = false;
        respond(req => {
            if (reason === "account") useConfigStore.setState({ config: { ...initial, channels: [] } });
            if (reason === "disable") setPlan(null);
            if (reason === "abort") controller.abort();
            changed = true;
            return reject(req, 400, "video_model_unavailable");
        });
        await assert.rejects(runVideoModels(initial, input, submit, {
            signal: controller.signal,
            assertCurrent: () => { if (reason === "draft" && changed) throw new VideoReferenceCheckError(); },
        }));
        assert.deepEqual(generation, [a]);
    }
});

test("desktop only consumes live, matching journal evidence, never confirmation, loss of a receipt or a stale caption", async () => {
    setPlan();
    for (const [state, confirmed, switchable] of [
        ["failed", true, true], ["failed", false, false], ["not_submitted", false, false],
        ["unknown", false, false], ["expired", false, false], ["cancelled", false, false],
        ["confirmation", false, false], ["save_error", false, false], ["credentials", false, false],
    ] as const) {
        generation = [];
        const journal: Record<string, unknown>[] = [];
        window.oneYesDesktop!.videoTasks = {
            async call(op: string, args?: { model: string }) {
                if (op === "list") return journal;
                assert.equal(op, "prepare");
                const key = "job-" + journal.length;
                journal.push({ model: args?.model, key, state: "prepared" });
                return key;
            },
        } as unknown as NonNullable<Window["oneYesDesktop"]>["videoTasks"];
        respond(() => {
            const id = "receipt-" + journal.length;
            Object.assign(journal.at(-1)!, { state, taskId: id, serverStatus: "failed", confirmedGenerationFailure: confirmed,
                modelCall: { httpStatus: 200 }, errorCode: "video_generation_failed" });
            return { id };
        });
        const operation = runVideoModels(initial, input, async attempt => {
            const task = await submit(attempt);
            if (attempt.number === 1) await waitForVideoGenerationTask(attempt.config, task);
            return task;
        });
        if (switchable) assert.equal((await operation).model, c);
        else await assert.rejects(operation);
        assert.deepEqual(generation, switchable ? [a, c] : [a]);
        assert.equal(journal[0].taskId, "receipt-1");
    }
});

test("desktop rejection cannot start another model if it conflicts with the durable original receipt", async () => {
    setPlan();
    for (const outcome of ["unknown", "accepted", "failed", "not_submitted"]) {
        generation = [];
        let job: Record<string, unknown> = {};
        window.oneYesDesktop!.videoTasks = {
            async call(op: string, data: { model: string }) {
                if (op === "list") return [job];
                if (op === "prepare") {
                    job = { key: "native-" + generation.length, model: data.model, state: "prepared" };
                    return job.key;
                }
                assert.equal(op, "submissionError");
                Object.assign(job, outcome === "accepted" ? { taskId: "receipt", state: "pending" } : { state: outcome });
            },
        } as unknown as NonNullable<Window["oneYesDesktop"]>["videoTasks"];
        respond(request => reject(request, 400, "model_unavailable"));
        await assert.rejects(runVideoModels(initial, input, submit));
        assert.deepEqual(generation, ["failed", "not_submitted"].includes(outcome) ? [a, c, b] : [a]);
    }
});
