import { after, test } from "node:test";
import assert from "node:assert/strict";
import { videoFeed } from '../../../../test/fixtures/video-catalog-fixture.mjs';
import { parseVideoCatalog } from '../../../../desktop/video-catalog.mjs';
const values = new Map<string, string>();
globalThis.localStorage = { getItem: k => values.get(k) ?? null, setItem: (k, v) => { values.set(k, v); }, removeItem: k => { values.delete(k); }, clear: () => values.clear(), key: i => [...values.keys()][i] ?? null, get length() { return values.size; } };
globalThis.window = { localStorage } as unknown as Window & typeof globalThis;
const { configureOneYes, configureManual, diagnoseOneYes, selectGroup } = await import("./oneyes-account");
const { defaultConfig, GEMINI_CHANNEL_ID, normalizeOneYesConfig, resolveModelRequestConfig, selectableModelsByCapability, upsertChannelCredentials } = await import("@/stores/use-config-store");
const { fetchModelCatalog } = await import('./model-catalog');
const { useVideoCatalogStore } = await import('@/stores/use-video-catalog-store');
const { queryClient } = await import('@/lib/query-client');
after(() => queryClient.clear());
const user = { id: 7, email: "test@example.test" };
const groups = [{ id: 1, name: "VIP", platform: "openai" }, { id: 2, name: "SVIP", platform: "openai" }, { id: 3, name: "DeepSeek", platform: "deepseek" }, { id: 4, name: "Video", platform: "grok" }, { id: 5, name: "SVIP", platform: "anthropic" }, { id: 6, name: "Video", platform: "minimax" }, { id: 18, name: "JEV", platform: "typesafe" }, { id: 21, name: "Gemini", platform: "gemini" }, { id: 25, name: "音频", platform: "grok" }, { id: 24, name: "复合模型平台", platform: "composite" }];
type TestKey = { id: number; group_id: number; name: string; key: string; status: string };
function fixture(initial: TestKey[] = []) {
    const keys = [...initial], writes: number[] = [];
    let nextId = 10;
    const call = async <T>(operation: string, args?: Record<string, unknown>): Promise<T> => {
        assert.equal(args?.account_id, 7);
        let result: unknown;
        if (operation === "groups") result = groups;
        else if (operation === "keys") result = { items: keys, total: keys.length };
        else if (operation === "key") result = keys.find(key => key.id === args?.id);
        else if (operation === "create_key") { const group_id = args?.group_id as number; writes.push(group_id); const key = { id: nextId++, name: "Canvas_无限画布", group_id, key: `test-${group_id}`, status: "active" }; keys.push(key); result = key; }
        else throw new Error("unexpected account mutation");
        return result as T;
    };
    return { call, keys, writes };
}
const models = async (channel: { apiKey: string }) => {
    switch (channel.apiKey) {
        case "test-2": return ["gpt-image-2", "gpt-5.5", "gpt-4o-mini-tts"];
        case "test-3": return ["deepseek-chat", "deepseek-reasoner"];
        case "test-18": return ["jev-latest", "unrelated-text"];
        case "test-21": return ["gemini-3.1-flash-image", "gemini-nano-banana-2.1", "gemini-3-flash-preview", "veo-3.1", "gemini-2.5-flash-preview-tts"];
        case "test-24": return ["magi-2", "grok-imagine-video", "grok-tts"];
        case "test-25": return ["grok-tts", "grok-stt", "grok-voice-latest"];
        default: return ["grok-imagine-video", "unrelated-text"];
    }
};
const authenticatedModels: typeof fetchModelCatalog = (channel, force) => channel.apiFormat === 'gemini' ? models(channel) : fetchModelCatalog(channel, force);
window.oneYesDesktop = { models: { list: async (apiKey: string) => ({ data: await models({ apiKey }) }) } } as unknown as NonNullable<Window['oneYesDesktop']>;
useVideoCatalogStore.setState({ catalog: parseVideoCatalog(videoFeed()) });
test("platform group matching is exact, prefers SVIP, and never borrows another platform", () => {
    assert.equal(selectGroup(groups, "typesafe").id, 18);
    assert.throws(() => selectGroup([{ id: 19, name: "JEV", platform: "openai" }, { id: 20, name: "JEV-test", platform: "typesafe" }], "typesafe"));
    assert.equal(selectGroup(groups, "openai").id, 2);
    assert.equal(selectGroup(groups, "grok").id, 4);
    assert.equal(selectGroup(groups, "audio").id, 25);
    assert.equal(selectGroup(groups, "composite").id, 24);
    assert.equal(selectGroup([{ id: 24, name: " 复合模型 ", platform: " Composite " }], "composite").id, 24);
    assert.throws(() => selectGroup([{ id: 4, name: "复合模型", platform: "composite" }, { id: 24, name: "复合模型", platform: "grok" }], "composite"));
    assert.throws(() => selectGroup([{ id: 24, name: "音频", platform: "grok" }, { id: 25, name: "音频", platform: "openai" }], "audio"));
    assert.equal(selectGroup(groups, "gemini").id, 21);
    assert.throws(() => selectGroup([{ id: 22, name: "Gemini", platform: "openai" }, { id: 23, name: "Gemini-test", platform: "gemini" }], "gemini"));
    assert.throws(() => selectGroup([...groups, { id: 24, name: "Gemini", platform: "gemini" }], "gemini"));
    assert.throws(() => selectGroup(groups.filter(g => g.id !== 4), "grok"));
    assert.equal(selectGroup(groups.filter(g => g.id !== 2), "openai").id, 1);
    assert.throws(() => selectGroup(groups.filter(g => g.platform !== "openai"), "openai"));
    assert.throws(() => selectGroup([...groups, { ...groups[1], id: 6 }], "openai"));
});
test("setup reuses same-name keys per group across retries and routes models to their own keys", async () => {
    const f = fixture();
    const first = await configureOneYes(defaultConfig, user, f.call, authenticatedModels);
    assert.equal(first.configured, 7); assert.equal(first.issues.length, 0); assert.deepEqual(f.writes, [2, 3, 4, 18, 21, 25, 24]);
    assert.equal(first.config.channels[2].oneYes?.platform, "grok");
    assert.equal(first.config.channels[2].name, "OneYes Grok");
    const again = await configureOneYes(first.config, user, f.call, authenticatedModels);
    assert.equal(again.configured, 7); assert.equal(f.writes.length, 7);
    const config = normalizeOneYesConfig(again.config);
    assert.equal(config.channels.length, 7);
    assert.equal(resolveModelRequestConfig(config, "oneyes-composite::grok-imagine-video").apiKey, "test-24");
    assert.ok(!config.channels.find(item => item.id === "oneyes-composite")?.models.some(item => item.name === "grok-tts"));
    assert.equal(resolveModelRequestConfig(config, config.imageModel).apiKey, "test-2");
    assert.equal(resolveModelRequestConfig(config, "oneyes-deepseek::deepseek-chat").apiKey, "test-3");
    assert.equal(resolveModelRequestConfig(config, config.videoModel).apiKey, "test-4");
    assert.equal(resolveModelRequestConfig(config, "oneyes-typesafe::jev-latest").apiKey, "test-18");
    assert.deepEqual(config.channels.find(channel => channel.id === "oneyes-typesafe")?.models, [{ name: "jev-latest", capability: "decision", script: undefined }]);
    assert.ok(config.channels[0].models.every(model => ["image", "text", "audio"].includes(model.capability)));
    assert.equal(config.audioModel, "default::gpt-4o-mini-tts");
    assert.deepEqual(selectableModelsByCapability(config, "audio").filter(value => value.startsWith("oneyes-audio::")), ["oneyes-audio::grok-stt", "oneyes-audio::grok-tts"]);
    assert.equal(resolveModelRequestConfig(config, "oneyes-audio::grok-stt").apiKey, "test-25");
    assert.ok(config.channels[1].models.every(model => model.capability === "text"));
    assert.ok(config.channels[2].models.every(model => model.capability === "video"));
    assert.throws(() => resolveModelRequestConfig(config, "missing-group::deepseek-chat"), /分组配置不存在/);
    assert.equal(upsertChannelCredentials(config, { baseUrl: "https://api.oneyes.ai", apiKey: "manual-test" }).config.channels.length, 7);
});

test("Gemini imports native image and text models with its dedicated key and preserves OpenAI defaults", async () => {
    const f = fixture();
    const { config } = await configureOneYes(defaultConfig, user, f.call, models);
    const saved = normalizeOneYesConfig(JSON.parse(JSON.stringify(config)));
    const images = ["gemini-3.1-flash-image", "gemini-nano-banana-2.1"].map(model => `${GEMINI_CHANNEL_ID}::${model}`);
    const text = `${GEMINI_CHANNEL_ID}::gemini-3-flash-preview`;
    const channel = saved.channels.find(item => item.id === GEMINI_CHANNEL_ID)!;
    assert.deepEqual(channel.models.map(item => item.capability), ["image", "image", "text"]);
    assert.equal(channel.oneYes?.groupId, 21);
    assert.ok(images.every(model => selectableModelsByCapability(saved, "image").includes(model)));
    assert.ok(selectableModelsByCapability(saved, "text").includes(text));
    for (const selection of [...images, text]) {
        const request = resolveModelRequestConfig(saved, selection);
        assert.equal(request.apiKey, "test-21");
        assert.equal(request.apiFormat, "gemini");
        assert.equal(request.baseUrl, "https://oneyes.ai");
    }
    assert.equal(saved.imageModel, defaultConfig.imageModel);
    assert.equal(saved.textModel, defaultConfig.textModel);
    const manual = await configureManual(defaultConfig, { gemini: "test-21" }, models);
    assert.equal(manual.imageModel, images[0]);
    assert.equal(manual.textModel, text);
    assert.equal(manual.channels.find(item => item.id === GEMINI_CHANNEL_ID)?.oneYes, undefined);
    f.keys.find(item => item.group_id === 21)!.status = "disabled";
    const disabled = await configureOneYes(saved, user, f.call, models);
    assert.deepEqual(disabled.config.channels, saved.channels);
    assert.ok(disabled.issues.some(item => item.id === GEMINI_CHANNEL_ID));
    assert.equal(f.writes.filter(id => id === 21).length, 1);
});

test("audio provisioning keeps an existing manual or linked group key and leaves inactive keys in place", async () => {
    const manualKey = await configureManual(defaultConfig, { audio: "test-25" }, authenticatedModels);
    const f = fixture();
    const manual = await configureOneYes(manualKey, user, f.call, authenticatedModels, ["audio"]);
    assert.equal(manual.configured, 1);
    assert.equal(manual.config.channels.find(channel => channel.id === "oneyes-audio")?.apiKey, "test-25");
    assert.deepEqual(f.writes, []);

    const keys = fixture([
        { id: 4, group_id: 25, name: "Canvas_无限画布", key: "older-key", status: "active" },
        { id: 7, group_id: 25, name: "Canvas_无限画布", key: "test-25", status: "active" },
    ]);
    const config = normalizeOneYesConfig({ ...manual.config, channels: manual.config.channels.map(channel => channel.id === "oneyes-audio"
        ? { ...channel, oneYes: { keyId: 7, accountId: user.id, groupId: 25, groupName: "音频", platform: "grok" } } : channel) });
    const result = await configureOneYes(config, user, keys.call, authenticatedModels, ["audio"]);
    assert.equal(result.configured, 1);
    assert.equal(result.config.channels.find(channel => channel.id === "oneyes-audio")?.oneYes?.keyId, 7);
    keys.keys.forEach(key => { key.status = "disabled"; });
    const disabled = await configureOneYes(config, user, keys.call, authenticatedModels, ["audio"]);
    assert.equal(disabled.configured, 0);
    assert.match(disabled.issues[0].detail || "", /已停用/);
    assert.deepEqual(disabled.config.channels, config.channels);
    assert.deepEqual(keys.writes, []);
});

test("composite prefers the linked key, preserves manual keys and never creates around a restriction", async () => {
    const f = fixture([
        { id: 31, group_id: 24, name: "Canvas_无限画布", key: "other", status: "active" },
        { id: 41, group_id: 24, name: "Canvas_无限画布", key: "test-24", status: "active" },
    ]);
    const manual = await configureManual(defaultConfig, { composite: "test-24" }, authenticatedModels);
    const configured = await configureOneYes(manual, user, f.call, authenticatedModels, ["composite"]);
    const slot = configured.config.channels.find(item => item.id === "oneyes-composite")!;
    assert.equal(slot.apiKey, "test-24");
    assert.equal(slot.oneYes, undefined);
    const saved = normalizeOneYesConfig({ ...manual, channels: manual.channels.map(item => item === manual.channels[0] ? item :
        { ...item, oneYes: { keyId: 41, accountId: 7, groupId: 24, groupName: "复合模型", platform: "composite" } }) });
    const reused = await configureOneYes(saved, user, f.call, authenticatedModels, ["composite"]);
    assert.equal(reused.config.channels.find(item => item.id === slot.id)?.oneYes?.keyId, 41);
    f.keys.forEach(item => { item.status = "disabled"; });
    const blocked = await configureOneYes(saved, user, f.call, models, ["composite"]);
    assert.match(blocked.issues[0].detail || "", /已停用/);
    assert.equal(blocked.configured, 0);
    assert.deepEqual(blocked.config.channels, saved.channels);
    assert.deepEqual(f.writes, []);
});
test("missing composite permission or failed discovery cannot create duplicate keys or block Audio", async () => {
    const f = fixture();
    const withoutComposite = async <T>(op: string, args?: Record<string, unknown>) => op === "groups"
        ? groups.filter(item => item.id !== 24) as T : f.call<T>(op, args);
    const partial = await configureOneYes(defaultConfig, user, withoutComposite, authenticatedModels, ["audio", "composite"]);
    assert.equal(partial.configured, 1);
    assert.equal(partial.issues[0].id, "oneyes-composite");
    assert.match(partial.issues[0].detail || "", /权限/);
    assert.deepEqual(f.writes, [25]);
    const failed = await configureOneYes(partial.config, user, f.call, async () => { throw Error("fixture-credential"); }, ["composite"]);
    assert.doesNotMatch(failed.issues[0].detail || "", /fixture-credential/);
    assert.equal(failed.configured, 0);
    const restored = await configureOneYes(partial.config, user, f.call, authenticatedModels, ["composite"]);
    assert.equal(restored.configured, 1);
    assert.deepEqual(f.writes, [25, 24]);
});
test("late composite discovery cannot replace a manual change or cross accounts", async () => {
    const { useOneYesAccountStore: account } = await import("@/stores/use-oneyes-account-store");
    const { useConfigStore: store } = await import("@/stores/use-config-store");
    const previousDesktop = window.oneYesDesktop, previousConfig = store.getState(), previousAccount = account.getState();
    try {
        for (const edit of ["switch-account", "manual"]) {
            const f = fixture();
            const started = Promise.withResolvers<void>();
            const pending = Promise.withResolvers<{ data: string[] }>();
            window.oneYesDesktop = {
                account: { call: async (op: string, args: Record<string, unknown>) => ({ data: await f.call(op, args) }) },
                models: { list: async () => { started.resolve(); return pending.promise; } },
            } as unknown as NonNullable<Window["oneYesDesktop"]>;
            account.setState({ ready: true, busy: false, user, report: [] });
            store.setState({ config: defaultConfig, setupMode: "beginner", setupStatus: "completed" });
            const loading = account.getState().ensureGroups("composite");
            await started.promise;
            if (edit === "manual") store.getState().replaceConfig(await configureManual(defaultConfig, { composite: "my-choice" }, models));
            else account.setState({ user: { ...user, id: 8 } });
            const saved = store.getState().config;
            pending.resolve({ data: ["grok-imagine-video"] });
            await loading;
            assert.deepEqual(store.getState().config, saved);
            assert.deepEqual(account.getState().report, []);
            assert.deepEqual(f.writes, [24]);
        }
    } finally {
        window.oneYesDesktop = previousDesktop;
        account.setState(previousAccount, true);
        store.setState(previousConfig, true);
    }
});
test("JEV setup reuses only the dedicated key and diagnoses deleted or moved keys", async () => {
    const f = fixture([{ id: 306, group_id: 18, name: "量化交易", key: "unrelated-user-key", status: "active" }]);
    const result = await configureOneYes(defaultConfig, user, f.call, models);
    assert.ok(f.writes.includes(18));
    const slot = result.config.channels.find(channel => channel.id === "oneyes-typesafe")!;
    assert.notEqual(slot.oneYes?.keyId, 306);
    const saved = normalizeOneYesConfig(JSON.parse(JSON.stringify(result.config)));
    assert.equal(resolveModelRequestConfig(saved, "oneyes-typesafe::jev-latest").apiKey, "test-18");
    const key = f.keys.find(key => key.id === slot.oneYes?.keyId)!;
    key.group_id = 4;
    assert.equal((await diagnoseOneYes(saved, user, f.call, models)).find(item => item.id === slot.id)?.code, "groupChanged");
    f.keys.splice(f.keys.indexOf(key), 1);
    assert.equal((await diagnoseOneYes(saved, user, f.call, models)).find(item => item.id === slot.id)?.code, "deleted");
    const manual = await configureManual(defaultConfig, { typesafe: "test-18" }, models);
    assert.equal(resolveModelRequestConfig(manual, "oneyes-typesafe::jev-latest").apiKey, "test-18");
    assert.ok(!manual.textModel.includes("jev"));
    assert.equal(f.keys.find(key => key.id === 306)?.key, "unrelated-user-key");
});
test("diagnostics identify deletion; explicit repair creates only the missing key, not disabled keys", async () => {
    const f = fixture();
    const { config } = await configureOneYes(defaultConfig, user, f.call, models);
    f.keys.splice(f.keys.findIndex(key => key.group_id === 3), 1);
    const report = await diagnoseOneYes(config, user, f.call, models);
    assert.equal(report.find(item => item.id === "oneyes-deepseek")?.code, "deleted");
    assert.equal(f.writes.length, 7);
    const repaired = await configureOneYes(config, user, f.call, models);
    assert.equal(repaired.configured, 7); assert.deepEqual(f.writes, [2, 3, 4, 18, 21, 25, 24, 3]);
    f.keys.find(key => key.group_id === 2)!.status = "quota_exhausted";
    const blocked = await configureOneYes(repaired.config, user, f.call, models);
    assert.equal(blocked.configured, 6); assert.equal(blocked.issues[0].code, "setupFailed"); assert.equal(f.writes.length, 8);
    const accountReport = await diagnoseOneYes(config, { ...user, id: 8 }, async () => ({ items: [], total: 0 }) as never, models);
    assert.ok(accountReport.every(item => item.code === "account"));
});
test("failed key-list reads never create keys; manual configuration requires no account", async () => {
    let creates = 0;
    await assert.rejects(configureOneYes(defaultConfig, user, async <T>(operation: string) => {
        if (operation === "groups") return groups as T;
        if (operation === "create_key") creates++;
        throw new Error("network unavailable");
    }, models));
    assert.equal(creates, 0);
    const manual = await configureManual(defaultConfig, { openai: "test-2", deepseek: "test-3", grok: "test-4" }, authenticatedModels);
    assert.equal(manual.channels.length, 3); assert.ok(manual.channels.every(channel => !channel.oneYes));
    assert.equal(resolveModelRequestConfig(manual, manual.videoModel).apiKey, "test-4");
});
test("video models from the OpenAI-compatible group stay available as video models", async () => {
    const names = ["SD2.0", "SD2.5", "gemini-omni-flash", "gemini-omni-flash-1.1", "grok-imagine-video", "grok-imagine-video-1.5", "kling-3.0-turbo", "minimax-h3", "seedance-2.0-fast官方版", "seedance-2.0-mini官方版", "seedance-2.0官方版", "seedance-2.5官方版", "veo-3.1", "veo-3.1-fast", "wan3.0-video", "wan3.0-video-prime"];
    const config = await configureManual(defaultConfig, { openai: "video-key", deepseek: "", grok: "" }, async () => names);
    const models = config.channels[0].models;
    assert.deepEqual(models.map(model => model.name), names);
    assert.ok(models.every(model => model.capability === "video"));
    assert.equal(config.videoModel, "", "an unverified local selection is not a default");
});
test("an existing eligible OpenAI VIP key is reused before creating an SVIP key", async () => {
    const f = fixture([{ id: 9, group_id: 1, name: "Canvas_无限画布", key: "test-2", status: "active" }]);
    const result = await configureOneYes(defaultConfig, user, f.call, models);
    assert.equal(result.config.channels[0].oneYes?.groupId, 1);
    assert.deepEqual(f.writes, [3, 4, 18, 21, 25, 24]);
});
test("legacy MiniMax-managed video keys are diagnosed and never treated as Grok setup", async () => {
    const config = normalizeOneYesConfig({ ...defaultConfig, channels: [
        defaultConfig.channels[0],
        { id: "oneyes-minimax", name: "OneYes MiniMax", baseUrl: "https://api.oneyes.ai", apiKey: "old-video-key", apiFormat: "openai", models: [{ name: "grok-imagine-video", capability: "video" }], oneYes: { platform: "minimax", groupId: 4, groupName: "Video", keyId: 9, accountId: user.id } },
    ] });
    assert.equal(config.channels[1].name, "OneYes Grok");
    const report = await diagnoseOneYes(config, user, async <T>(operation: string) => {
        if (operation === "keys") return { items: [{ id: 9, group_id: 4, name: "Canvas_无限画布", key: "old-video-key", status: "active" }], total: 1 } as T;
        throw new Error("unexpected operation");
    }, async () => ["grok-imagine-video"]);
    assert.equal(report.find(item => item.id === "oneyes-minimax")?.code, "legacyPlatform");
});
test("desktop Axios transport forwards the custom scheme through Fetch", async () => {
    const { initializeDesktopTransport } = await import("./desktop-transport");
    const axios = (await import("axios")).default, oldFetch = globalThis.fetch, oldAdapter = axios.defaults.adapter;
    const originalDesktop = window.oneYesDesktop;
    try {
        window.oneYesDesktop = {} as NonNullable<Window["oneYesDesktop"]>;
        initializeDesktopTransport();
        globalThis.fetch = async input => { assert.equal((input as Request).url, "oneyes-canvas://app/oneyes-api/v1/models"); return Response.json({ data: [{ id: "gpt-image-test" }] }); };
        const response = await axios.get("oneyes-canvas://app/oneyes-api/v1/models");
        assert.equal(response.data.data[0].id, "gpt-image-test");
    } finally { globalThis.fetch = oldFetch; axios.defaults.adapter = oldAdapter; window.oneYesDesktop = originalDesktop; }
});

test("desktop setup reads OpenAI-compatible groups through the native model bridge and preserves failed channels", async () => {
    const { fetchChannelModels } = await import("./image");
    const originalDesktop = window.oneYesDesktop, originalFetch = globalThis.fetch;
    const seen: string[] = [];
    try {
        globalThis.fetch = async () => { throw new Error("model setup must not use renderer fetch"); };
        window.oneYesDesktop = { models: { list: async (key: string) => { seen.push(key); return { data: await models({ apiKey: key }) }; } } } as NonNullable<Window["oneYesDesktop"]>;
        const f = fixture();
        const openAiCatalog = async (channel: Parameters<typeof fetchChannelModels>[0]) => channel.apiFormat === "gemini" ? models(channel) : fetchChannelModels(channel);
        const result = await configureOneYes(defaultConfig, user, f.call, openAiCatalog);
        assert.equal(result.configured, 7); assert.deepEqual(seen, ["test-2", "test-3", "test-4", "test-18", "test-25", "test-24"]);
        window.oneYesDesktop.models.list = async () => ({ error: "代理认证失败，请检查用户名和密码" });
        const failed = await configureOneYes(result.config, user, f.call, openAiCatalog);
        assert.equal(failed.configured, 1);
        assert.equal(failed.issues.length, 6);
        assert.ok(failed.issues.filter(issue => !["oneyes-audio", "oneyes-composite"].includes(issue.id)).every(issue => issue.detail?.includes("代理认证失败")));
        assert.doesNotMatch(failed.issues.find(issue => issue.id === "oneyes-audio")?.detail || "", /代理认证失败/);
        assert.doesNotMatch(failed.issues.find(issue => issue.id === "oneyes-composite")?.detail || "", /代理认证失败/);
        assert.deepEqual(failed.config.channels, result.config.channels); assert.equal(f.writes.length, 7);
    } finally { window.oneYesDesktop = originalDesktop; globalThis.fetch = originalFetch; }
});
