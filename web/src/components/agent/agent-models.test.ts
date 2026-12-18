import assert from "node:assert/strict";
import test from "node:test";
import type { AgentModel } from "@/stores/use-agent-store";
import { agentModelEffort, availableAgentModels } from "./agent-models";

test("Agent transport reports old errors once, skips forwarded RPCs and requires model data for recovery", async t => {
    const events: Array<{ operation: string; status: number; diagnosis: { phase: string; reason: string; transport: string } }> = [];
    const recovered: unknown[] = [];
    const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    t.after(() => {
        if (oldStorage) Object.defineProperty(globalThis, 'localStorage', oldStorage); else Reflect.deleteProperty(globalThis, 'localStorage');
        if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow); else Reflect.deleteProperty(globalThis, 'window');
    });
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { oneYesDesktop: { diagnostics: {
        report: async (event: typeof events[number]) => events.push(event), recover: async (event: unknown) => recovered.push(event),
    } } } });
    const { fetchAgentJson } = await import('@/services/api/canvas-agent');
    const error = { code: 'ERR_AGENT_RPC_PARAMS', diagnosticOperation: 'agent-thread', error: 'PRIVATE prompt', context: 'SECRET' };
    const responses = [Response.json({ ...error, diagnosticForwarded: true }, { status: 400 }), Response.json(error, { status: 400 }),
        Response.json({ diagnosticOperation: 'SECRET', error: 'PRIVATE' }, { status: 413 }), Response.json({ ok: false }), Response.json({ ok: true, data: [] })];
    t.mock.method(globalThis, 'fetch', async () => responses.shift()!);
    const call = (path: string) => fetchAgentJson('https://fixture.invalid', 'SECRET', '/agent/codex/' + path);
    await assert.rejects(call('initialize'));
    assert.equal(events.length, 0);
    await assert.rejects(call('initialize'));
    assert.equal(events[0].operation, 'agent-thread');
    assert.equal(events[0].diagnosis.reason, 'rpc-params');
    assert.equal(events[0].diagnosis.transport, 'stdio');
    await assert.rejects(call('turn?clientId=PRIVATE'));
    assert.equal(events[1].operation, 'agent-turn');
    assert.equal(events[1].status, 413);
    assert.equal(events[1].diagnosis.reason, 'invalid-data');
    assert.equal(events[1].diagnosis.transport, 'http');
    assert.equal(events.length, 2);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE|SECRET|fixture.invalid|prompt|context/);
    await call('models');
    assert.deepEqual(recovered, []);
    await call('models');
    assert.deepEqual(recovered, [{ component: 'agent', stage: 'request', operation: 'agent-models' }]);
});

const model = (id: string, efforts = ["none", "high", "future-effort"]): AgentModel => ({ id, model: id, displayName: "Same name", defaultReasoningEffort: "high", supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })) });

test("distinct model IDs survive duplicate names; hidden and review-only entries stay hidden", () => {
    const data = availableAgentModels([model("first"), model("second"), model("first"), model("no-reasoning", []), { ...model("hidden"), hidden: true }, model("codex-auto-review")]);
    assert.deepEqual(data.map((item) => item.model), ["first", "second", "no-reasoning"]);
    assert.deepEqual(data[0].supportedReasoningEfforts.map((item) => item.reasoningEffort), ["none", "high", "future-effort"]);
    assert.equal(data[2].defaultReasoningEffort, "");
});

test("model switching preserves supported effort and only falls back to advertised defaults", () => {
    assert.equal(agentModelEffort(model("first"), "future-effort"), "future-effort");
    assert.equal(agentModelEffort(model("first"), "missing"), "high");
    assert.equal(agentModelEffort(model("second", ["none"]), "high"), "none");
    assert.equal(agentModelEffort(model("no-reasoning", []), "high"), "");
    assert.deepEqual(availableAgentModels([model("duplicates", ["high", "high", "", " "])])[0].supportedReasoningEfforts, [{ reasoningEffort: "high" }]);
});
