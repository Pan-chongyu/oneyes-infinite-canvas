import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough, Writable } from "node:stream";

import { CodexAppClient, canRecoverWindowsMcp, codexRequestError } from "./codex-client.js";
import { diagnosticError, forwardDiagnostic } from "../utils/diagnostic-error.js";
import { assertDraftHasNoSensitiveValues, canvasSkillSource, isRecoverableThreadError } from "./codex.js";

type TestClient = {
    currentThreadId: string;
    currentTurnId: string;
    skillDraftActive: boolean;
    completedTurns: Map<string, Error | null>;
    plansByTurn: Map<string, unknown>;
    lastUsage: unknown;
    answerServerRequest(message: Record<string, unknown>): void;
    failAll(message: string): void;
    handle(message: Record<string, unknown>): void;
    handleNotification(method: string, params: Record<string, unknown>): void;
};

const emptyEventHistory = { record: () => Promise.resolve(), recordTurn: () => Promise.resolve() };

test('RPC errors preserve method classification and upstream status without retaining RPC data', async () => {
    const error = codexRequestError({ code: -32602, message: 'Invalid params', data: { prompt: 'PRIVATE', token: 'SECRET' } }, 'model/list');
    assert.equal(error.code, 'ERR_AGENT_RPC_PARAMS'); assert.equal(error.status, 400); assert.equal(error.diagnosticOperation, 'agent-models');
    assert.deepEqual(diagnosticError(error).diagnosis, { phase: 'rpc', reason: 'rpc-params', transport: 'stdio' });
    assert.doesNotMatch(JSON.stringify(error), /PRIVATE|SECRET/);
    assert.equal(codexRequestError({ code: -32000, data: { httpStatusCode: 429 } }, 'turn/start').status, 429);
    const writes: Array<Record<string, unknown>> = [];
    const client = Reflect.construct(CodexAppClient, [{ stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } }, () => {}, emptyEventHistory]) as CodexAppClient;
    const result = client.listModels();
    (client as unknown as TestClient).handle({ id: writes[0].id, error: { code: -32601, message: 'method unavailable' } });
    await assert.rejects(result, (value: Error) => 'code' in value && value.code === 'ERR_AGENT_RPC_METHOD' && 'diagnosticOperation' in value && value.diagnosticOperation === 'agent-models');
});

test("diagnostic IPC retains only stable error fields and forwards the same failure once", () => {
    const error = Object.assign(codexRequestError({ code: -32602, message: "PRIVATE raw prompt SECRET", data: { context: "PRIVATE" } }, 'thread/start'), {
        stack: "SECRET\n at run (C:/PRIVATE/codex-client.js:17:12)\n at https://private.invalid/PRIVATE.ts:1:2",
        diagnosis: { context: "SECRET", reason: "PRIVATE", exit_code: 9999 },
    });
    const safe = diagnosticError(error);
    assert.deepEqual(safe.diagnosis, { phase: 'rpc', reason: 'rpc-params', transport: 'stdio' });
    assert.equal(safe.diagnosticOperation, 'agent-thread');
    assert.match(safe.stack!, /codex-client.js:17:12/);
    assert.doesNotMatch(JSON.stringify(safe), /PRIVATE|SECRET|prompt|context|message|private.invalid|9999/);
    for (const exit_code of [null, -2147483649, 4294967296, 1.5, "1"]) {
        assert.equal(diagnosticError(Object.assign(new Error(), { code: "ERR_AGENT_EXIT", diagnosis: { exit_code } })).diagnosis.exit_code, undefined);
    }
    for (const exit_code of [-2147483648, 0, 4294967295]) {
        assert.equal(diagnosticError(Object.assign(new Error(), { code: "ERR_AGENT_EXIT", diagnosis: { exit_code } })).diagnosis.exit_code, exit_code);
    }
    assert.equal(diagnosticError(Object.assign(new Error(), { diagnosticOperation: "PRIVATE", code: "SECRET" })).diagnosticOperation, 'agent-request');
    const oldEnv = process.env.ONEYES_DESKTOP_AGENT;
    const descriptors = Object.getOwnPropertyDescriptors(process);
    const sent: unknown[] = [];
    try {
        process.env.ONEYES_DESKTOP_AGENT = '1';
        Object.defineProperty(process, 'connected', { configurable: true, value: true });
        Object.defineProperty(process, 'send', { configurable: true, value: (value: unknown) => sent.push(value) });
        assert.equal(forwardDiagnostic(error), true);
        assert.equal(forwardDiagnostic(error, 'agent-initialize', 400), true);
        assert.deepEqual(sent, [{ type: 'diagnostic', error: safe }]);
    } finally {
        for (const key of ['connected', 'send'] as const) {
            if (descriptors[key]) Object.defineProperty(process, key, descriptors[key]!);
            else Reflect.deleteProperty(process, key);
        }
        if (oldEnv === undefined) delete process.env.ONEYES_DESKTOP_AGENT; else process.env.ONEYES_DESKTOP_AGENT = oldEnv;
    }
});

test('unreadable Codex history provides a recovery hint and preserves the existing thread', () => {
    const message = 'failed to deserialize stored thread item private-item: unknown variant `future`';
    for (const method of ['thread/resume', 'thread/read', 'thread/turns/list']) {
        const error = codexRequestError({ code: -32603, message }, method);
        assert.equal(error.code, 'ERR_AGENT_THREAD_HISTORY_FORMAT');
        assert.equal(error.diagnosticOperation, 'agent-thread');
        assert.match(error.message, /更新 OneYes Canvas 后重试初始化/);
        assert.doesNotMatch(error.message, /private-item|future/);
        assert.equal(isRecoverableThreadError(error), false);
    }
    assert.equal(codexRequestError({ code: -32603, message }, 'turn/start').message, message);
});

test("model discovery follows every cursor and rejects incomplete repeated-cursor results", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const native = client as unknown as TestClient;
    const listing = client.listModels();
    native.handle({ id: writes.at(-1)!.id, result: { data: [{ model: "first" }], nextCursor: "page-2" } });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(writes.at(-1)!.params, { cursor: "page-2", limit: 100, includeHidden: false });
    native.handle({ id: writes.at(-1)!.id, result: { data: [{ model: "second" }], nextCursor: null } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes.at(-1)!.method, "config/read");
    native.handle({ id: writes.at(-1)!.id, result: { config: {} } });
    assert.deepEqual((await listing).data.map((item) => item.model), ["first", "second"]);
    const repeated = client.listModels();
    native.handle({ id: writes.at(-1)!.id, result: { data: [], nextCursor: "same" } });
    await new Promise(resolve => setImmediate(resolve));
    native.handle({ id: writes.at(-1)!.id, result: { data: [], nextCursor: "same" } });
    await assert.rejects(repeated, /分页异常/);
    assert.equal(writes.some((item) => item.method === "turn/start"), false);
});

test("paginated history restores full turns in order while preserving legacy and unrelated errors", async () => {
    const writes: Array<{ id: number; method: string; params: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => {}, emptyEventHistory]) as CodexAppClient;
    const native = client as unknown as TestClient;
    const respond = (result: unknown) => native.handle({ id: writes.at(-1)!.id, result });
    const fail = (message: string) => native.handle({ id: writes.at(-1)!.id, error: { code: -32600, message } });
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const legacyRejected = "paginated threads do not support thread/read(includeTurns=true)";

    const paginated = client.readThread("page-thread");
    fail(legacyRejected);
    await tick();
    assert.equal(writes.at(-1)!.method, "thread/turns/list");
    assert.deepEqual(writes.at(-1)!.params, { threadId: "page-thread", sortDirection: "asc", itemsView: "full" });
    const first = { id: "first", items: [{ id: "question", type: "userMessage", content: [{ type: "text", text: "第一条消息" }] }] };
    const second = { id: "second", items: [{ id: "answer", type: "agentMessage", text: "第二条消息" }] };
    respond({ data: [first], nextCursor: "cursor-2" });
    await tick();
    assert.deepEqual(writes.at(-1)!.params, { threadId: "page-thread", cursor: "cursor-2", sortDirection: "asc", itemsView: "full" });
    respond({ data: [second], nextCursor: null });
    await tick();
    assert.deepEqual(writes.at(-1)!.params, { threadId: "page-thread", includeTurns: false });
    const summary = { id: "page-thread", cwd: "/workspace", turns: [], historyMode: "paginated" };
    respond({ thread: summary });
    assert.deepEqual(await paginated, { thread: { ...summary, turns: [first, second] } });

    const legacy = client.readThread("legacy-thread");
    const legacyThread = { id: "legacy-thread", cwd: "/workspace", turns: [first] };
    assert.deepEqual(writes.at(-1)!.params, { threadId: "legacy-thread", includeTurns: true });
    respond({ thread: legacyThread });
    assert.deepEqual(await legacy, { thread: legacyThread });

    const failed = client.readThread("other-thread");
    const requestsBeforeFailure = writes.length;
    fail("permission denied");
    await assert.rejects(failed, /permission denied/);
    assert.equal(writes.length, requestsBeforeFailure);

    const repeated = client.readThread("page-thread");
    fail(legacyRejected);
    await tick();
    respond({ data: [first], nextCursor: "stalled" });
    await tick();
    respond({ data: [], nextCursor: "stalled" });
    await assert.rejects(repeated, /分页异常/);
    assert.ok(writes.every(({ method }) => method === "thread/read" || method === "thread/turns/list"));
});

test("effective workspace model is offered without inventing capabilities or exposing config secrets", async () => {
    for (const configured of ["custom-oneyes-model", "advertised-model", null]) {
        const writes: Array<Record<string, unknown>> = [];
        const client = Reflect.construct(CodexAppClient, [{ stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } }, () => {}, emptyEventHistory]) as CodexAppClient;
        const native = client as unknown as TestClient;
        const listing = client.listModels("/workspace");
        native.handle({ id: writes[0].id, result: { data: [{ id: "advertised", model: "advertised-model", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], nextCursor: null } });
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(writes[1].params, { includeLayers: false, cwd: "/workspace" });
        native.handle({ id: writes[1].id, result: { config: { model: configured, model_reasoning_effort: "high", model_providers: { oneyes: { experimental_bearer_token: "PRIVATE_CONFIG_SECRET" } } } } });
        const result = await listing;
        assert.equal(result.data.filter(item => item.isDefault).length, 1);
        assert.equal(result.data.find(item => item.isDefault)?.model, configured || "advertised-model");
        if (configured === "custom-oneyes-model") assert.deepEqual(result.data[0].supportedReasoningEfforts, [{ reasoningEffort: "high" }]);
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CONFIG_SECRET|model_providers/);
        assert.equal(writes.some(item => item.method === "turn/start" || item.method === "config/value/write"), false);
    }
});

test("bidirectional RPC preserves string/zero approval IDs and cannot confuse a server request with a client response", async () => {
    const writes: Array<Record<string, unknown>> = [], events: Array<{ type: string; payload: unknown }> = [];
    const client = Reflect.construct(CodexAppClient, [{ stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } }, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const native = client as unknown as TestClient;
    const listing = client.listModels();
    for (const id of [1, "1", "approval-中文", 0]) {
        native.handle({ id, method: "item/commandExecution/requestApproval", params: { threadId: "t", turnId: "turn" } });
        assert.equal(client.resolveApproval(String(id), "accept"), true);
        assert.deepEqual(writes.at(-1), { id, result: { decision: "accept" } });
        native.handleNotification("serverRequest/resolved", { requestId: id });
        assert.equal(client.resolveApproval(String(id), "accept"), false);
    }
    native.handle({ id: 1, result: { data: [], nextCursor: null } });
    await new Promise(resolve => setImmediate(resolve));
    native.handle({ id: writes.at(-1)!.id, result: { config: {} } });
    assert.deepEqual((await listing).data, []);
    assert.equal(events.filter(item => item.type === "codex_approval_resolved").length, 4);
});

test("RPC registers before writing and removes requests after synchronous write failure", async () => {
    let native: TestClient;
    const child = { stdin: { write: (line: string) => {
        const request = JSON.parse(line);
        native.handle({ id: request.id, result: request.method === "model/list" ? { data: [], nextCursor: null } : { config: {} } });
        return true;
    } } };
    const client = Reflect.construct(CodexAppClient, [child, () => {}, emptyEventHistory]) as CodexAppClient;
    native = client as unknown as TestClient;
    assert.deepEqual((await client.listModels()).data, []);
    child.stdin.write = () => { throw new Error("write failed"); };
    await assert.rejects(client.listModels(), /write failed/);
    assert.equal((client as unknown as { pending: Map<number, unknown> }).pending.size, 0);
    Object.assign(child.stdin, { destroyed: true });
    await assert.rejects(client.listModels(), /连接已断开/);
});

test("native stdio decodes split Chinese/emoji; initialization and pipe failures clean up and permit a fresh start", async context => {
    const children: Array<EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: Writable; kill: () => boolean }> = [];
    const writes: Array<Record<string, unknown>> = [];
    context.mock.method(childProcess, "spawn", () => {
        const child = Object.assign(new EventEmitter(), {
            stdout: new PassThrough(), stderr: new PassThrough(),
            stdin: new Writable({ write(chunk, _encoding, callback) { writes.push(JSON.parse(chunk.toString())); callback(); } }),
            kill: () => { child.emit("close", 1); return true; },
        });
        children.push(child);
        return child;
    });
    syncBuiltinESMExports();
    const events: Array<{ type: string; payload: unknown }> = [];
    let exits = 0;
    try {
        const failedStart = CodexAppClient.start((type, payload) => events.push({ type, payload }), () => exits++);
        children[0].stdout.write(JSON.stringify({ id: writes[0].id, error: { code: -32602, message: "配置错误" } }) + "\n");
        await assert.rejects(failedStart, /配置错误/);
        assert.equal(exits, 1);
        const starting = CodexAppClient.start((type, payload) => events.push({ type, payload }), () => exits++);
        const child = children[1];
        child.stdout.write(JSON.stringify({ id: writes.at(-1)!.id, result: {} }) + "\n");
        const client = await starting;
        const listing = client.listModels();
        const text = "中文模型🎬";
        const bytes = Buffer.from(JSON.stringify({ id: writes.at(-1)!.id, result: { data: [{ model: text }], nextCursor: null } }) + "\r\n");
        for (const byte of bytes) child.stdout.write(Buffer.from([byte]));
        await new Promise(resolve => setImmediate(resolve));
        child.stdout.write(JSON.stringify({ id: writes.at(-1)!.id, result: { config: {} } }) + "\n");
        assert.equal((await listing).data[0].model, text);
        const stderr = Buffer.from("中文日志🎬 token=private-fixture\n");
        for (const byte of stderr) child.stderr.write(Buffer.from([byte]));
        assert.ok(events.some(item => item.type === "agent_log" && (item.payload as { text: string }).text === "中文日志🎬 token=[REDACTED]\n"));
        const interrupted = client.listModels();
        child.stdin.emit("error", Object.assign(new Error("pipe closed"), { code: "EPIPE" }));
        await assert.rejects(interrupted, /pipe closed/);
        assert.equal(exits, 2);
        child.stdout.write('{"method":"skills/changed","params":{}}\n');
        assert.equal(events.some(item => item.type === "skills_changed"), false);
        const brokenConfig = CodexAppClient.start((type, payload) => events.push({ type, payload }), () => exits++);
        children[2].stderr.write("Error: config.toml 无效 token=private-fixture\n");
        children[2].emit("close", 1);
        await assert.rejects(brokenConfig, (error: Error) => {
            const safe = diagnosticError(error);
            assert.deepEqual(safe.diagnosis, { phase: 'exit', reason: 'process-exit', transport: 'stdio', exit_code: 1 });
            assert.equal(safe.diagnosticOperation, 'agent-initialize');
            assert.doesNotMatch(JSON.stringify(safe), /config.toml|private-fixture/);
            return /初始化失败.*config.toml 无效/.test(String(error)) && !String(error).includes("private-fixture");
        });
        assert.equal(exits, 3);
        assert.doesNotMatch(JSON.stringify(events), /private-fixture|�/);
    } finally { context.mock.restoreAll(); syncBuiltinESMExports(); }
});

test("only transient Windows-MCP errors qualify for automatic reconnect", () => {
    const failure = { name: "windows-mcp", status: "failed" as const, threadId: "t", error: "handshaking failed: connection closed: initialize response", failureReason: null };
    assert.equal(canRecoverWindowsMcp(failure, "win32"), true);
    for (const platform of ["darwin", "linux"] as const) assert.equal(canRecoverWindowsMcp(failure, platform), false);
    for (const error of ["handshake: ENOENT", "handshake: ModuleNotFoundError", "handshake: 401 Unauthorized", "permission denied", "command not found"]) assert.equal(canRecoverWindowsMcp({ ...failure, error }, "win32"), false);
    assert.equal(canRecoverWindowsMcp({ ...failure, name: "other" }, "win32"), false);
    assert.equal(canRecoverWindowsMcp({ ...failure, status: "cancelled" }, "win32"), false);
    assert.equal(canRecoverWindowsMcp({ ...failure, failureReason: "reauthenticationRequired" }, "win32"), false);
});

for (const outcome of ["ready", "failed", "rpc-error"] as const) test(`Windows-MCP preheat recovers once, preserving thread and never replaying a turn (${outcome})`, { skip: process.platform !== "win32" }, async () => {
    const writes: Array<Record<string, unknown>> = [], events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const native = client as unknown as TestClient;
    const tick = () => new Promise(resolve => setImmediate(resolve));
    const starting = client.startThread("D:\\canvas", "request", true);
    const failure = { threadId: "thread-repair", name: "windows-mcp", status: "failed", error: "connection closed: initialize response", failureReason: null };
    native.handleNotification("mcpServer/startupStatus/updated", failure);
    native.handle({ id: writes[0].id, result: { thread: { id: "thread-repair" } } });
    await tick();
    const inventory = () => ({ data: [{ name: "infinite-canvas", authStatus: "unsupported" }], nextCursor: null });
    native.handle({ id: writes.at(-1)!.id, result: inventory() });
    await tick();
    const reload = writes.at(-1)!;
    assert.equal(reload.method, "config/mcpServer/reload");
    assert.equal(reload.params, null);
    if (outcome === "rpc-error") native.handle({ id: reload.id, error: { message: "refresh unavailable" } });
    else {
        native.handleNotification("mcpServer/startupStatus/updated", { ...failure, status: outcome, error: outcome === "ready" ? null : failure.error });
        native.handle({ id: reload.id, result: {} });
        await tick();
        assert.equal(writes.at(-1)!.method, "mcpServerStatus/list");
        native.handle({ id: writes.at(-1)!.id, result: inventory() });
    }
    assert.equal((await starting).id, "thread-repair");
    assert.equal(writes.filter(item => item.method === "config/mcpServer/reload").length, 1);
    assert.equal(writes.filter(item => item.method === "thread/start").length, 1);
    assert.equal(writes.some(item => item.method === "turn/start" || item.method === "config/value/write"), false);
    const repair = events.filter(item => item.type === "agent_bootstrap" && (item.payload as Record<string, unknown>).recovery).map(item => item.payload as Record<string, unknown>);
    assert.equal(repair[0].recovery, "retrying");
    assert.equal(repair.at(-1)!.recovery, outcome === "ready" ? "recovered" : "failed");
});

test("审批只在 app-server 确认 resolved 后清除", () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.answerServerRequest({ id: 17, method: "item/commandExecution/requestApproval", params: { threadId: "thread-1", turnId: "turn-1" } });
    assert.equal(events.filter((item) => item.type === "codex_approval").length, 1);

    assert.equal(client.resolveApproval("17", "accept"), true);
    assert.equal(writes.length, 1);
    assert.equal(events.some((item) => item.type === "codex_approval_resolved"), false);
    assert.equal(client.resolveApproval("17", "accept"), true);
    assert.equal(writes.length, 1);

    testClient.handleNotification("serverRequest/resolved", { requestId: "17" });
    const resolved = events.find((item) => item.type === "codex_approval_resolved");
    assert.deepEqual(resolved?.payload, { threadId: "thread-1", turnId: "turn-1", requestId: "17", decision: "accept" });
    assert.equal(client.resolveApproval("17", "accept"), false);
});

test("中断请求只作用于当前运行线程", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    testClient.currentThreadId = "thread-1";
    testClient.currentTurnId = "turn-1";

    assert.equal(await client.interruptCurrentTurn("thread-2"), false);
    assert.equal(writes.length, 0);

    const interrupt = client.interruptCurrentTurn("thread-1");
    const request = writes.find((item) => item.method === "turn/interrupt");
    assert.ok(request);
    testClient.handle({ id: request.id, result: {} });
    assert.equal(await interrupt, true);

    testClient.currentThreadId = "draft-thread";
    testClient.currentTurnId = "draft-turn";
    const draftInterrupt = client.interruptCurrentTurn();
    const draftRequest = writes.at(-1);
    assert.deepEqual(draftRequest?.params, { threadId: "draft-thread", turnId: "draft-turn" });
    testClient.handle({ id: draftRequest?.id, result: {} });
    assert.equal(await draftInterrupt, true);
});

test("turn/start 尚未返回时停止会排队并在拿到 turn id 后立即中断", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const running = client.startTurn("thread-pending-stop", "fixture", []);
    assert.equal(await client.interruptCurrentTurn("thread-pending-stop"), true);
    const start = writes.find((item) => item.method === "turn/start");
    assert.ok(start);
    client.handle({ id: start.id, result: { turn: { id: "turn-pending-stop" } } });
    await new Promise((resolve) => setImmediate(resolve));
    const interrupt = writes.find((item) => item.method === "turn/interrupt");
    assert.ok(interrupt);
    client.handle({ id: interrupt.id, result: {} });
    client.handleNotification("turn/completed", { threadId: "thread-pending-stop", turn: { id: "turn-pending-stop", error: null } });
    await running;
});

test("Skill 列表与启用配置使用 app-server 原生协议", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const listing = client.listSkills("D:\\site", true);
    const listRequest = writes.at(-1);
    assert.deepEqual(listRequest, { id: 1, method: "skills/list", params: { cwds: ["D:\\site"], forceReload: true } });
    testClient.handle({ id: listRequest?.id, result: { data: [{ cwd: "D:\\site", skills: [], errors: [] }] } });
    assert.equal((await listing).data[0]?.cwd, "D:\\site");

    const configuring = client.setSkillEnabled("D:\\site\\.agents\\skills\\demo\\SKILL.md", false);
    const configRequest = writes.at(-1);
    assert.deepEqual(configRequest, { id: 2, method: "skills/config/write", params: { path: "D:\\site\\.agents\\skills\\demo\\SKILL.md", enabled: false } });
    testClient.handle({ id: configRequest?.id, result: { effectiveEnabled: false } });
    assert.equal((await configuring).effectiveEnabled, false);
});

test("并发强制刷新同一工作空间时只扫描一次 Skill", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const first = client.listSkills("D:\\site", true);
    const second = client.listSkills("D:\\site", true);
    assert.equal(writes.length, 1);
    testClient.handle({ id: writes[0].id, result: { data: [{ cwd: "D:\\site", skills: [], errors: [] }] } });
    assert.deepEqual(await Promise.all([first, second]), [
        { data: [{ cwd: "D:\\site", skills: [], errors: [] }] },
        { data: [{ cwd: "D:\\site", skills: [], errors: [] }] },
    ]);

    const next = client.listSkills("D:\\site", true);
    assert.equal(writes.length, 2);
    testClient.handle({ id: writes[1].id, result: { data: [] } });
    await next;
});

test("显式 Skill 同时使用文本标记和结构化输入传给 turn/start", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const skill = { name: "demo-skill", path: "D:\\site\\.agents\\skills\\demo-skill\\SKILL.md" };

    const running = client.startTurn("thread-1", "执行任务", [], "request", undefined, undefined, undefined, skill);
    const request = writes.find((item) => item.method === "turn/start");
    assert.deepEqual((request?.params as { input?: unknown[] })?.input, [
        { type: "text", text: "$demo-skill 执行任务", text_elements: [] },
        { type: "skill", ...skill },
    ]);
    testClient.handle({ id: request?.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;
});

test("显式 Skill 不重复已有的文本标记", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const skill = { name: "demo-skill", path: "D:\\site\\.agents\\skills\\demo-skill\\SKILL.md" };

    const running = client.startTurn("thread-1", "Use $demo-skill: 执行任务", [], "request", undefined, undefined, undefined, skill);
    const request = writes.find((item) => item.method === "turn/start");
    assert.equal(((request?.params as { input?: Array<{ text?: string }> })?.input || [])[0]?.text, "Use $demo-skill: 执行任务");
    testClient.handle({ id: request?.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;
});

test("skills/changed 作为站点级事件单独广播", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: () => true } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    (client as unknown as TestClient).handleNotification("skills/changed", {});
    assert.deepEqual(events, [{ type: "skills_changed", payload: {} }]);
});

test("MCP 启动状态区分空对话预热与正常 turn 运行", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startThread("D:\\site", "request", true);
    const request = writes.find((item) => item.method === "thread/start");
    assert.ok(request);
    testClient.handleNotification("mcpServer/startupStatus/updated", { threadId: "thread-1", name: "notion", status: "starting" });
    testClient.handle({ id: request.id, result: { thread: { id: "thread-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    const statusRequest = writes.find((item) => item.method === "mcpServerStatus/list");
    assert.ok(statusRequest);
    testClient.handleNotification("mcpServer/startupStatus/updated", { threadId: "thread-1", name: "notion", status: "failed" });
    testClient.handle({ id: statusRequest.id, result: { data: [{ name: "notion", authStatus: "notLoggedIn", tools: [], resources: [], resourceTemplates: [] }], nextCursor: null } });
    await starting;

    const running = client.startTurn("thread-1", "test", [], "request");
    const turnRequest = writes.find((item) => item.method === "turn/start");
    assert.ok(turnRequest);
    testClient.handleNotification("mcpServer/startupStatus/updated", { threadId: "thread-1", name: "notion", status: "ready" });
    testClient.handle({ id: turnRequest.id, result: { turn: { id: "turn-1" } } });
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;

    assert.deepEqual(events.filter((event) => event.type === "agent_bootstrap"), [
        { type: "agent_bootstrap", payload: { type: "mcp.startup", phase: "preheat", threadId: "thread-1", name: "notion", status: "starting", error: undefined, failureReason: undefined } },
        { type: "agent_bootstrap", payload: { type: "mcp.startup", phase: "preheat", threadId: "thread-1", name: "notion", status: "failed", error: undefined, failureReason: undefined } },
        { type: "agent_bootstrap", payload: { type: "mcp.complete", phase: "preheat", threadId: "thread-1", services: [{ name: "notion", authStatus: "notLoggedIn" }] } },
        { type: "agent_bootstrap", payload: { type: "mcp.startup", phase: "runtime", threadId: "thread-1", name: "notion", status: "ready", error: undefined, failureReason: undefined } },
    ]);
});

test("静默 Skill 草稿 turn 只返回结构化结果，不广播也不写历史", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const persistedItems: unknown[] = [];
    const persistedTurns: unknown[] = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const history = {
        record: (entry: unknown) => (persistedItems.push(entry), Promise.resolve()),
        recordTurn: (entry: unknown) => (persistedTurns.push(entry), Promise.resolve()),
    };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const threadRequest = writes.find((item) => item.method === "thread/start");
    assert.ok(threadRequest);
    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    testClient.handle({ id: threadRequest.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;

    const schema = { type: "object", properties: { name: { type: "string" } } };
    const output = JSON.stringify({ name: "product-image-flow" });
    const generating = client.generateSkillDraft("draft-thread", "提炼流程", schema);
    const turnRequest = writes.find((item) => item.method === "turn/start");
    assert.deepEqual(turnRequest?.params, {
        threadId: "draft-thread",
        input: [{ type: "text", text: "提炼流程", text_elements: [] }],
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        outputSchema: schema,
    });
    testClient.handle({ id: turnRequest?.id, result: { turn: { id: "draft-turn" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/started", { threadId: "draft-thread", turn: { id: "draft-turn", status: "inProgress" } });
    testClient.handleNotification("item/reasoning/summaryTextDelta", { threadId: "draft-thread", turnId: "draft-turn", itemId: "reasoning-1", delta: "正在提炼" });
    testClient.handleNotification("item/completed", { threadId: "draft-thread", turnId: "draft-turn", item: { id: "reasoning-1", type: "reasoning", summary: ["正在提炼"] } });
    testClient.handleNotification("item/agentMessage/delta", { threadId: "draft-thread", turnId: "draft-turn", itemId: "assistant-1", delta: output });
    testClient.handleNotification("item/completed", { threadId: "draft-thread", turnId: "draft-turn", item: { id: "assistant-1", type: "agentMessage", text: "" } });
    testClient.handleNotification("turn/completed", { threadId: "draft-thread", turn: { id: "draft-turn", status: "completed" } });

    assert.equal(await generating, output);
    assert.deepEqual(events, []);
    assert.deepEqual(persistedItems, []);
    assert.deepEqual(persistedTurns, []);

    assert.equal(testClient.skillDraftActive, true);
    const closing = client.closeSkillDraftThread("draft-thread");
    const unsubscribe = writes.find((item) => item.method === "thread/unsubscribe");
    assert.ok(unsubscribe);
    testClient.handle({ id: unsubscribe.id, result: { status: "unsubscribed" } });
    await closing;
    assert.equal(testClient.skillDraftActive, false);
});

test("静默线程创建期间只隐藏响应返回的线程", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const request = writes.find((item) => item.method === "thread/start");
    assert.ok(request);

    testClient.handleNotification("thread/started", { thread: { id: "normal-thread" } });
    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    assert.deepEqual(events, []);

    testClient.handle({ id: request.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;

    assert.deepEqual(events, [{
        type: "agent_event",
        payload: { agent: "codex", type: "thread.started", thread_id: "normal-thread" },
    }]);

    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    assert.equal(events.length, 1);
});

test("静默 Skill 草稿不吞掉全局 Skill 变更通知", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const request = writes.find((item) => item.method === "thread/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;

    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    testClient.handleNotification("skills/changed", {});

    assert.deepEqual(events, [{ type: "skills_changed", payload: {} }]);
});

test("静默 Skill 草稿自动拒绝未携带线程 ID 的权限请求", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const request = writes.find((item) => item.method === "thread/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;
    testClient.handleNotification("turn/started", { threadId: "draft-thread", turn: { id: "draft-turn", status: "inProgress" } });

    testClient.answerServerRequest({ id: 17, method: "item/permissions/requestApproval", params: { turnId: "draft-turn", permissions: { network: true } } });

    assert.deepEqual(writes.at(-1), { id: 17, result: { permissions: {}, scope: "turn" } });
    assert.deepEqual(events, []);
});

test("app-server 退出时清理尚未确认的静默线程", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    testClient.handleNotification("thread/started", { thread: { id: "draft-thread", ephemeral: true } });
    assert.equal(testClient.skillDraftActive, true);

    testClient.failAll("Codex app-server exited: 1");

    assert.equal(testClient.skillDraftActive, false);
    assert.deepEqual(events, []);
    await assert.rejects(starting, /Codex app-server exited/);
});

test("app-server 在草稿运行中退出后不再等待线程取消订阅", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const starting = client.startSkillDraftThread("D:\\site");
    const threadRequest = writes.find((item) => item.method === "thread/start");
    assert.ok(threadRequest);
    testClient.handle({ id: threadRequest.id, result: { thread: { id: "draft-thread", ephemeral: true } } });
    await starting;

    const generating = client.generateSkillDraft("draft-thread", "提炼流程", { type: "object" });
    const turnRequest = writes.find((item) => item.method === "turn/start");
    assert.ok(turnRequest);
    testClient.handle({ id: turnRequest.id, result: { turn: { id: "draft-turn" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.failAll("Codex app-server exited: 1");

    await assert.rejects(generating, /Codex app-server exited/);
    const writeCount = writes.length;
    await client.closeSkillDraftThread("draft-thread");
    assert.equal(writes.length, writeCount);
    await assert.rejects(client.listModels(), /Codex app-server exited/);
    assert.equal(writes.length, writeCount);
});

test("画布 Skill 草稿源保留流程信息并移除媒体、本地路径、凭据和临时任务字段", () => {
    const source = canvasSkillSource({
        projectId: "private-project",
        clientId: "private-client",
        title: "商品图流程",
        viewport: { x: 100, y: 200, k: 1.5 },
        nodes: [{
            id: "prompt-node",
            type: "text",
            title: "提示词",
            position: { x: 20, y: 30 },
            width: 480,
            height: 240,
            metadata: {
                content: "保留这段可复用流程；API Key=secret-api-key；Bearer abcdefghijklmnop",
                sourceUrl: "https://example.com/reference.png",
                extensionlessMediaUrl: "https://cdn.example.com/private-media/abc123",
                sensitiveUrl: "https://example.com/reference.png?token=secret-value",
                signedUrl: "https://example.com/reference.png?X-Amz-Signature=secret-value",
                basicAuthUrl: "https://user:password@example.com/reference.png",
                dataUrl: "data:image/png;base64,c2VjcmV0",
                blobUrl: "blob:http://localhost/private-image",
                reference: "D:\\private\\reference.png",
                referenceNote: "本地文件 D:\\private\\reference.png 参考图 https://example.com/reference.png",
                unixReference: "/var/lib/private/reference.png",
                unixReferenceNote: "文件 /root/private.png 与 file:///opt/private.png",
                batchRootId: "output-node",
                batchChildIds: ["output-node", "missing-node"],
                primaryImageId: "output-node",
                groupId: "prompt-node",
                storageKey: "canvas-private-key",
                apiKey: "secret-api-key",
                credentials: { token: "secret-token" },
                status: "running",
                progress: 75,
                errorDetails: "temporary failure",
                taskId: "task-private",
                createdAt: "2026-08-03",
                nested: { keep: "保留", password: "secret-password", preview: "blob:http://localhost/nested" },
            },
        }, {
            id: "output-node",
            type: "image",
            title: "结果图片",
            position: { x: 600, y: 30 },
            width: 480,
            height: 480,
            metadata: { content: "data:image/png;base64,c2VjcmV0" },
        }],
        connections: [{ id: "connection-1", fromNodeId: "prompt-node", toNodeId: "output-node" }],
        selectedNodeIds: ["prompt-node"],
    });

    assert.deepEqual(source, {
        title: "商品图流程",
        nodes: [{
            ref: "node-1",
            type: "text",
            title: "提示词",
            metadata: {
                content: "保留这段可复用流程；[敏感凭证已移除]；[敏感凭证已移除]",
                referenceNote: "本地文件 [本地路径已移除] 参考图 [外部地址已移除]",
                unixReferenceNote: "文件 [本地路径已移除] 与 [本地路径已移除]",
                batchRootRef: "node-2",
                batchChildRefs: ["node-2"],
                primaryImageRef: "node-2",
                groupRef: "node-1",
                nested: { keep: "保留" },
            },
        }, {
            ref: "node-2",
            type: "image",
            title: "结果图片",
        }],
        connections: [{ from: "node-1", to: "node-2" }],
        selectedNodeRefs: ["node-1"],
    });
    assert.doesNotMatch(JSON.stringify(source), /prompt-node|output-node|connection-1|secret-value|secret-api-key|abcdefghijklmnop|D:\\\\private|\/var\/|\/root\/|\/opt\/|file:|https?:\/\//);
});

test("画布 Skill 草稿源保留普通中文斜杠文本和斜杠命令", () => {
    const source = canvasSkillSource({
        nodes: [{
            id: "prompt-node",
            type: "text",
            title: "提示词",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: {
                content: "故事概念/剧本圣经 → 配音/音效/音乐",
                prompt: "/imagine 商品图",
            },
        }],
        connections: [],
    });

    assert.deepEqual(source, {
        nodes: [{
            ref: "node-1",
            type: "text",
            title: "提示词",
            metadata: {
                content: "故事概念/剧本圣经 → 配音/音效/音乐",
                prompt: "/imagine 商品图",
            },
        }],
        connections: [],
    });
});

test("画布 Skill 草稿源匿名化任意字符串中的已知节点 ID", () => {
    const imageNodeId = "8f36ab15-30f1-4c73-b169-f12c36584ddb";
    const source = canvasSkillSource({
        nodes: [{
            id: "prompt-node",
            type: "text",
            title: "提示词",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: { composerContent: `参考 @[node:${imageNodeId}] 生成商品图` },
        }, {
            id: imageNodeId,
            type: "image",
            title: "参考图",
            position: { x: 400, y: 0 },
            width: 320,
            height: 320,
            metadata: {},
        }],
        connections: [],
    });

    assert.equal(
        ((source.nodes as Array<Record<string, unknown>>)[0]?.metadata as Record<string, unknown>).composerContent,
        "参考 @[node:node-2] 生成商品图",
    );
    assert.doesNotMatch(JSON.stringify(source), new RegExp(imageNodeId));
});

test("画布 Skill 草稿源匿名化 metadata 对象键中的已知节点 ID", () => {
    const imageNodeId = "8f36ab15-30f1-4c73-b169-f12c36584ddb";
    const source = canvasSkillSource({
        nodes: [{
            id: "prompt-node",
            type: "text",
            title: "提示词",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            metadata: { pluginState: { [`node:${imageNodeId}`]: { label: "参考图" } } },
        }, {
            id: imageNodeId,
            type: "image",
            title: "参考图",
            position: { x: 400, y: 0 },
            width: 320,
            height: 320,
            metadata: {},
        }],
        connections: [],
    });
    const metadata = (source.nodes as Array<Record<string, unknown>>)[0]?.metadata as Record<string, unknown>;

    assert.deepEqual(metadata.pluginState, { "node:node-2": { label: "参考图" } });
    assert.doesNotMatch(JSON.stringify(source), new RegExp(imageNodeId));
});

test("画布 Skill 草稿源为截断节点保留完整快照范围内的安全引用", () => {
    const targetNodeId = "target-node-id";
    const nodes = Array.from({ length: 301 }, (_, index) => ({
        id: index === 300 ? targetNodeId : `filler-node-${index + 1}`,
        type: "text" as const,
        title: index === 0 ? "提示词" : `节点 ${index + 1}`,
        position: { x: index * 10, y: 0 },
        width: 320,
        height: 180,
        metadata: index === 0 ? { composerContent: `参考 @[node:${targetNodeId}]` } : {},
    }));
    const source = canvasSkillSource({ nodes, connections: [] });
    const firstMetadata = (source.nodes as Array<Record<string, unknown>>)[0]?.metadata as Record<string, unknown>;

    assert.equal(firstMetadata.composerContent, "参考 @[node:node-301]");
    assert.equal(source.truncated, true);
    assert.doesNotMatch(JSON.stringify(source), new RegExp(targetNodeId));
});

test("画布 Skill 草稿源限制总长度并优先保留选中流程", () => {
    const nodes = Array.from({ length: 320 }, (_, index) => ({
        id: `node-${index + 1}`,
        type: "text" as const,
        title: index === 318 ? "关联节点" : index === 319 ? "选中节点" : `普通节点 ${index + 1}`,
        position: { x: index * 10, y: 0 },
        width: 320,
        height: 180,
        metadata: { content: "流程说明".repeat(2_000) },
    }));
    const source = canvasSkillSource({
        nodes,
        connections: [{ id: "private-connection", fromNodeId: "node-319", toNodeId: "node-320" }],
        selectedNodeIds: ["node-320"],
    });
    const sourceNodes = source.nodes as Array<Record<string, unknown>>;

    assert.ok(JSON.stringify(source).length <= 120_000);
    assert.equal(sourceNodes[0]?.title, "选中节点");
    assert.equal(sourceNodes[1]?.title, "关联节点");
    assert.deepEqual(source.connections, [{ from: "node-2", to: "node-1" }]);
    assert.deepEqual(source.selectedNodeRefs, ["node-1"]);
    assert.equal(source.truncated, true);
});

test("Skill 草稿拒绝普通外部 URL，避免对话内容泄露媒体地址", () => {
    const draft = {
        name: "product-image-flow",
        displayName: "Product image flow",
        description: "Reusable image generation workflow",
        instructions: "参考图地址：https://example.com/reference.png",
        shortDescription: "Generate product images from a reusable workflow",
        defaultPrompt: "$product-image-flow",
    };

    assert.throws(() => assertDraftHasNoSensitiveValues(draft, []), /外部地址/);
});

test("Skill 草稿允许普通动作名称，但拒绝任意本地绝对路径", () => {
    const draft = {
        name: "request-review",
        displayName: "Review request",
        description: "Use node-workflow-builder to review a reusable flow",
        instructions: "Run generation-status-check, then use job-application-helper.",
        shortDescription: "Review a reusable workflow",
        defaultPrompt: "$request-review",
    };

    assert.doesNotThrow(() => assertDraftHasNoSensitiveValues(draft, []));
    assert.throws(() => assertDraftHasNoSensitiveValues({ ...draft, instructions: "读取 /var/lib/private.png" }, []), /本地路径/);
    assert.throws(() => assertDraftHasNoSensitiveValues({ ...draft, instructions: "读取 file:///root/private.png" }, []), /本地路径/);
});

test("turn/started 早于 turn/start 响应时保持完整事件归属", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const turnIds: string[] = [];
    const running = client.startTurn("thread-1", "测试", [], "request", "selected-model", "future-effort", (turnId) => turnIds.push(turnId));
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    assert.equal((request.params as Record<string, unknown>).model, "selected-model");
    assert.equal((request.params as Record<string, unknown>).effort, "future-effort");

    testClient.handleNotification("turn/started", { turn: { id: "turn-1", status: "inProgress" } });
    assert.deepEqual(turnIds, ["turn-1"]);
    testClient.handleNotification("item/started", { item: { id: "reasoning-1", type: "reasoning" } });
    testClient.handleNotification("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await running;

    assert.deepEqual(turnIds, ["turn-1"]);
    const scopedEvents = events.filter((item) => item.type === "agent_event");
    assert.deepEqual(scopedEvents.map((item) => eventScope(item.payload)), [
        { threadId: "thread-1", turnId: "turn-1" },
        { threadId: "thread-1", turnId: "turn-1" },
        { threadId: "thread-1", turnId: "turn-1" },
    ]);
    assert.deepEqual(eventScope(events.find((item) => item.type === "agent_done")?.payload), { threadId: "thread-1", turnId: "turn-1" });
});

test("turn/start 响应早于通知时 onTurn 仍只调用一次", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const turnIds: string[] = [];

    const running = client.startTurn("thread-1", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(turnId));
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(turnIds, ["turn-1"]);

    testClient.handleNotification("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;

    assert.deepEqual(turnIds, ["turn-1"]);
    assert.equal(events.filter((item) => item.type === "agent_event" && eventType(item.payload) === "turn.started").length, 1);
});

test("turn/started 通知缺失时使用 turn/start 响应回调", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const turnIds: string[] = [];

    const running = client.startTurn("thread-1", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(turnId));
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(turnIds, ["turn-1"]);
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await running;
    assert.deepEqual(turnIds, ["turn-1"]);
});

test("onTurn 按 threadId 和 turnId 去重", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    const turnIds: string[] = [];

    const first = client.startTurn("thread-1", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(`thread-1:${turnId}`));
    const firstRequest = writes.find((item) => item.method === "turn/start");
    assert.ok(firstRequest);
    testClient.handle({ id: firstRequest.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    await first;

    const second = client.startTurn("thread-2", "测试", [], "request", undefined, undefined, (turnId) => turnIds.push(`thread-2:${turnId}`));
    const secondRequest = writes.filter((item) => item.method === "turn/start").at(-1);
    assert.ok(secondRequest);
    testClient.handle({ id: secondRequest.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/started", { threadId: "thread-2", turn: { id: "turn-1", status: "inProgress" } });
    testClient.handleNotification("turn/completed", { threadId: "thread-2", turn: { id: "turn-1", status: "completed" } });
    await second;

    assert.deepEqual(turnIds, ["thread-1:turn-1", "thread-2:turn-1"]);
});

test("稀疏的命令完成通知会保留开始通知中的命令内容", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/started", { threadId: "thread-1", turnId: "turn-1", item: { id: "command-1", type: "commandExecution", command: "Get-Location", cwd: "D:\\infinite-canvas" } });
    testClient.handleNotification("item/commandExecution/outputDelta", { threadId: "thread-1", turnId: "turn-1", itemId: "command-1", delta: "D:\\infinite-canvas" });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "command-1", type: "commandExecution", status: "completed", exitCode: 0 } });

    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed");
    const item = (completed?.payload as { item?: Record<string, unknown> })?.item;
    assert.equal(item?.command, "Get-Location");
    assert.equal(item?.cwd, "D:\\infinite-canvas");
    assert.equal(item?.status, "completed");
    assert.equal(item?.aggregatedOutput, "D:\\infinite-canvas");
    assert.deepEqual(persisted, [{
        threadId: "thread-1",
        turnId: "turn-1",
        itemId: "command-1",
        sequence: 1,
        item,
    }]);
});

test("稀疏的 plan 完成通知会保留流式正文", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()), recordTurn: () => Promise.resolve() };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/plan/delta", { threadId: "thread-1", turnId: "turn-1", itemId: "plan-1", delta: "第一步\n第二步" });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "plan-1", type: "plan", status: "completed" } });

    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed");
    assert.equal((completed?.payload as { item?: { text?: string } })?.item?.text, "第一步\n第二步");
    assert.equal(((persisted[0] as { item?: { text?: string } })?.item?.text), "第一步\n第二步");
});

test("reasoning 完成通知缺少 summary 时保留流式摘要", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()), recordTurn: () => Promise.resolve() };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/reasoning/summaryTextDelta", { threadId: "thread-1", turnId: "turn-1", itemId: "reasoning-1", summaryIndex: 0, delta: "分析结果" });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "reasoning-1", type: "reasoning", status: "completed" } });

    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed");
    assert.equal((completed?.payload as { item?: { summary?: string } })?.item?.summary, "分析结果");
    assert.equal(((persisted[0] as { item?: { summary?: string } })?.item?.summary), "分析结果");
});

test("流式更新只发送当前增量而不重复传输累计正文", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const child = { stdin: { write: () => true } };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/agentMessage/delta", { threadId: "thread-1", turnId: "turn-1", itemId: "assistant-1", delta: "第一段" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    testClient.handleNotification("item/agentMessage/delta", { threadId: "thread-1", turnId: "turn-1", itemId: "assistant-1", delta: "第二段" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const updates = events.filter((event) => event.type === "agent_event" && eventType(event.payload) === "item.updated");
    assert.deepEqual(updates.map((event) => (event.payload as { item: { delta?: string; text?: string } }).item), [
        { id: "assistant-1", type: "agent_message", delta: "第一段" },
        { id: "assistant-1", type: "agent_message", delta: "第二段" },
    ]);
});

test("新版协作工具完成通知会归一化并写入补充历史", () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()), recordTurn: () => Promise.resolve() };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "collab-1", type: "collabAgentToolCall", status: "completed" } });

    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "item.completed");
    assert.equal((completed?.payload as { item?: { type?: string } })?.item?.type, "collab_tool_call");
    assert.equal(((persisted[0] as { item?: { type?: string } })?.item?.type), "collab_tool_call");
});

test("并行条目按开始顺序保存而不是完成顺序", () => {
    const persisted: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: (entry: unknown) => (persisted.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("item/started", { threadId: "thread-1", turnId: "turn-1", item: { id: "first", type: "commandExecution", command: "first" } });
    testClient.handleNotification("item/started", { threadId: "thread-1", turnId: "turn-1", item: { id: "second", type: "commandExecution", command: "second" } });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "second", type: "commandExecution", status: "completed" } });
    testClient.handleNotification("item/completed", { threadId: "thread-1", turnId: "turn-1", item: { id: "first", type: "commandExecution", status: "completed" } });

    assert.deepEqual(persisted.map((entry) => ({ itemId: (entry as { itemId: string }).itemId, sequence: (entry as { sequence: number }).sequence })), [
        { itemId: "second", sequence: 2 },
        { itemId: "first", sequence: 1 },
    ]);
});

test("turn 完成通知会保存本轮输入与终态 turn", async () => {
    const persistedTurns: unknown[] = [];
    const writes: Array<Record<string, unknown>> = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const history = { record: () => Promise.resolve(), recordTurn: (entry: unknown) => (persistedTurns.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const running = client.startTurn("thread-1", "$command-runner 执行 Get-Location", [], "request", undefined, undefined, undefined, undefined, "执行 Get-Location");
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed", durationMs: 120 } });
    await running;

    assert.deepEqual(persistedTurns, [{ threadId: "thread-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", durationMs: 120, input: "$command-runner 执行 Get-Location", messageText: "执行 Get-Location" } }]);
});

test("turn 完成状态会等待补充历史落盘后再广播", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    let release!: () => void;
    const persisted = new Promise<void>((resolve) => { release = resolve; });
    const child = { stdin: { write: () => true } };
    const history = { record: () => Promise.resolve(), recordTurn: () => persisted };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    testClient.handleNotification("turn/completed", { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } });
    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), false);
    assert.equal(events.some((event) => event.type === "agent_done"), false);

    release();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), true);
    assert.equal(events.some((event) => event.type === "agent_done"), true);
});

test("app-server 失效时清除不能跨进程复用的 turn 状态", () => {
    const child = { stdin: { write: () => true } };
    const client = Reflect.construct(CodexAppClient, [child, () => undefined, emptyEventHistory]) as CodexAppClient;
    const testClient = client as unknown as TestClient;
    testClient.completedTurns.set("thread-1\0turn-1", null);
    testClient.plansByTurn.set("thread-1\0turn-1", { threadId: "thread-1" });
    testClient.lastUsage = { inputTokens: 1 };

    testClient.failAll("app-server stopped");

    assert.equal(testClient.completedTurns.size, 0);
    assert.equal(testClient.plansByTurn.size, 0);
    assert.equal(testClient.lastUsage, null);
});

test("app-server 在 turn 完成通知前退出时保存失败终态", async () => {
    const events: Array<{ type: string; payload: unknown }> = [];
    const persistedTurns: unknown[] = [];
    const child = { stdin: { write: () => true } };
    const history = { record: () => Promise.resolve(), recordTurn: (entry: unknown) => (persistedTurns.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const running = client.startTurn("thread-1", "$failure-check 执行失败任务", [], "request", undefined, undefined, undefined, undefined, "执行失败任务");
    testClient.handle({ id: 1, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    testClient.failAll("Codex app-server exited: 1");
    await assert.rejects(running, /Codex app-server exited/);

    assert.deepEqual(persistedTurns, [{
        threadId: "thread-1",
        turnId: "turn-1",
        turn: { id: "turn-1", status: "failed", error: { message: "Codex app-server exited: 1" }, input: "$failure-check 执行失败任务", messageText: "执行失败任务" },
    }]);
    const completed = events.find((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed");
    assert.equal((completed?.payload as { status?: string })?.status, "failed");
});

test("turn/started 已到达但 turn/start 尚未响应时退出仍保存失败终态", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    const persistedTurns: unknown[] = [];
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const history = { record: () => Promise.resolve(), recordTurn: (entry: unknown) => (persistedTurns.push(entry), Promise.resolve()) };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const running = client.startTurn("thread-1", "响应前退出", [], "request");
    assert.ok(writes.some((item) => item.method === "turn/start"));
    testClient.handleNotification("turn/started", { threadId: "thread-1", turn: { id: "turn-1", status: "inProgress" } });
    testClient.failAll("Codex app-server exited: 1");
    await assert.rejects(running, /Codex app-server exited/);

    assert.deepEqual(persistedTurns, [{
        threadId: "thread-1",
        turnId: "turn-1",
        turn: { id: "turn-1", status: "failed", error: { message: "Codex app-server exited: 1" }, input: "响应前退出" },
    }]);
    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), true);
    assert.equal(events.some((event) => event.type === "agent_done"), true);
});

test("app-server 退出时等待失败历史落盘后再结束 turn", async () => {
    const writes: Array<Record<string, unknown>> = [];
    const events: Array<{ type: string; payload: unknown }> = [];
    let release!: () => void;
    const persisted = new Promise<void>((resolve) => { release = resolve; });
    const child = { stdin: { write: (line: string) => (writes.push(JSON.parse(line)), true) } };
    const history = { record: () => Promise.resolve(), recordTurn: () => persisted };
    const client = Reflect.construct(CodexAppClient, [child, (type: string, payload: unknown) => events.push({ type, payload }), history]) as CodexAppClient;
    const testClient = client as unknown as TestClient;

    const running = client.startTurn("thread-1", "等待落盘", [], "request");
    const request = writes.find((item) => item.method === "turn/start");
    assert.ok(request);
    testClient.handle({ id: request.id, result: { turn: { id: "turn-1" } } });
    await new Promise((resolve) => setImmediate(resolve));
    let settled = false;
    const outcome = running.then(() => { settled = true; }, () => { settled = true; });

    testClient.failAll("Codex app-server exited: 1");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), false);
    assert.equal(events.some((event) => event.type === "agent_done"), false);

    release();
    await outcome;
    assert.equal(settled, true);
    assert.equal(events.some((event) => event.type === "agent_event" && eventType(event.payload) === "turn.completed"), true);
    assert.equal(events.some((event) => event.type === "agent_done"), true);
});

function eventScope(payload: unknown) {
    const value = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    return { threadId: value.thread_id, turnId: value.turn_id };
}

function eventType(payload: unknown) {
    return payload && typeof payload === "object" ? (payload as Record<string, unknown>).type : undefined;
}
