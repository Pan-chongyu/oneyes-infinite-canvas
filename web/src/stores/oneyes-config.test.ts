import { test } from "node:test";
import assert from "node:assert/strict";

const values = new Map<string, string>();
globalThis.localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
        values.set(key, value);
    },
    removeItem: (key: string) => {
        values.delete(key);
    },
    clear: () => values.clear(),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
        return values.size;
    },
};
globalThis.window = { localStorage } as unknown as Window & typeof globalThis;

const { CONFIG_STORE_KEY, configureModelDefaults, defaultConfig, GEMINI_CHANNEL_ID, guessCapability, GROK_VIDEO_CHANNEL_ID, normalizeOneYesConfig, resolveModelRequestConfig, upsertChannelCredentials, useConfigStore, withLocalProxy, workbenchConfig } = await import("./use-config-store");
const { normalizeProxySettings, proxySettings, testProxyConnection } = await import("@/services/api/local-proxy");
const { shouldOpenSetup, getVerifiedSetupIds } = await import("./oneyes-setup");

test('async images default on, retain an explicit opt-out and survive configuration hydration', async () => {
    const original = useConfigStore.getState().config;
    try {
        assert.equal(defaultConfig.asyncImageGeneration, true);
        assert.equal(normalizeOneYesConfig({}).asyncImageGeneration, true);
        assert.equal(normalizeOneYesConfig({ asyncImageGeneration: undefined }).asyncImageGeneration, true);
        useConfigStore.getState().updateConfig('asyncImageGeneration', false);
        await useConfigStore.persist.rehydrate();
        assert.equal(useConfigStore.getState().config.asyncImageGeneration, false);
        useConfigStore.getState().updateConfig('asyncImageGeneration', true);
        await useConfigStore.persist.rehydrate();
        assert.equal(useConfigStore.getState().config.asyncImageGeneration, true);
    } finally { useConfigStore.getState().replaceConfig(original); }
});

test('explicit video selection applies its defaults while edits, reselect and restoration preserve parameters', async () => {
    const original = useConfigStore.getState().config;
    try {
        useConfigStore.getState().replaceConfig({ ...defaultConfig, size: '4k@16:9', imageModel: 'gemini::gemini-3-pro-image', vquality: '1080', videoSeconds: '20' });
        useConfigStore.getState().updateConfig('videoModel', 'default::wan3.0-video');
        assert.equal(useConfigStore.getState().config.vquality, '480');
        assert.equal(useConfigStore.getState().config.videoSeconds, '2');
        const custom = { vquality: '720', videoSeconds: '9', size: '9:16', videoMode: 'reference', videoGenerateAudio: 'true', videoWatermark: 'true' };
        useConfigStore.getState().updateConfig('videoModelDefaults', { 'default::wan3.0-video': custom });
        assert.equal(useConfigStore.getState().config.vquality, '480', 'saving preferences cannot alter an existing selection');
        useConfigStore.getState().updateConfig('videoModel', 'default::veo-3.1');
        assert.equal(useConfigStore.getState().config.videoSeconds, '4');
        useConfigStore.getState().updateConfig('videoModel', 'default::wan3.0-video');
        for (const [key, value] of Object.entries(custom)) assert.equal(workbenchConfig(useConfigStore.getState().config, "video")[key as keyof typeof custom], value);
        useConfigStore.getState().updateConfig('vquality', '1080');
        useConfigStore.getState().updateConfig('videoModel', 'default::wan3.0-video');
        assert.equal(useConfigStore.getState().config.vquality, '1080');
        await useConfigStore.persist.rehydrate();
        assert.equal(useConfigStore.getState().config.vquality, '1080');
        const restored = useConfigStore.getState().config;
        assert.equal(workbenchConfig(restored, "image").size, "4k@16:9");
        assert.equal(workbenchConfig(restored, "image").model, restored.imageModel);
        assert.equal(workbenchConfig(restored, "video").size, "9:16");
        assert.equal(restored.size, "4k@16:9");
        assert.deepEqual(useConfigStore.getState().config.videoModelDefaults['default::wan3.0-video'], custom);
    } finally { useConfigStore.getState().replaceConfig(original); }
});

test("legacy video aspect migrates once and catalog defaults never override the image tier", () => {
    const old = normalizeOneYesConfig({ videoModel: "default::wan3.0-video", size: "9:16" });
    assert.equal(old.videoSize, "9:16");
    const tier = normalizeOneYesConfig({ videoModel: old.videoModel, size: "4k@16:9" });
    assert.equal(tier.size, "4k@16:9");
    assert.equal(tier.videoSize, "16:9");
    assert.equal(normalizeOneYesConfig({ ...old, size: "4k@16:9" }).videoSize, "9:16");
    const channel = { ...defaultConfig.channels[0], apiKey: "fixture", baseUrl: "https://fixture.invalid", models: [{ name: "wan3.0-video", capability: "video" as const }] };
    const config = configureModelDefaults({ ...defaultConfig, channels: [channel], size: "4k@16:9", videoModel: "" });
    assert.ok(config.videoModel);
    assert.equal(config.size, "4k@16:9");
});

test("image submission keeps the selected model and credential despite missing or stale catalog entries", () => {
    const id = `${GEMINI_CHANNEL_ID}::image-preview`, unavailable = { name: "image-preview", capability: "image" as const, unavailable: true };
    const openai = { ...defaultConfig.channels[0], apiKey: "fixture-openai" };
    const gemini = { ...openai, id: GEMINI_CHANNEL_ID, apiFormat: "gemini" as const, apiKey: "fixture-gemini", models: [unavailable] };
    const config = { ...defaultConfig, channels: [openai, gemini], imageModel: id };
    const { isAiConfigReady } = useConfigStore.getState();
    for (const models of [[unavailable], []]) {
        const next = configureModelDefaults({ ...config, channels: [openai, { ...gemini, models }] });
        assert.equal(next.imageModel, id);
        assert.equal(isAiConfigReady(next, id, "image"), true);
        assert.equal(isAiConfigReady(next, id), false);
        assert.equal(isAiConfigReady(next, id, "video"), false);
        const { model, apiKey, apiFormat } = resolveModelRequestConfig(next, id);
        assert.deepEqual({ model, apiKey, apiFormat }, { model: "image-preview", apiKey: "fixture-gemini", apiFormat: "gemini" });
    }
    assert.equal(isAiConfigReady({ ...config, channels: [openai] }, id, "image"), false, "never reuse another group's credential");
    assert.equal(isAiConfigReady({ ...config, channels: [openai, { ...gemini, apiKey: "" }] }, id, "image"), false);
    assert.equal(isAiConfigReady(config, `${GEMINI_CHANNEL_ID}::`, "image"), false);
    const learned = configureModelDefaults({ ...defaultConfig, channels: [{ ...openai, models: [{ name: "new-image", capability: "image" }] }] }, defaultConfig);
    assert.equal(learned.imageModel, "default::new-image", "first setup still chooses a discovered default");
});

test("proxy settings validate protocols and separate URL credentials before saving", () => {
    const settings = proxySettings(defaultConfig);
    const normalized = normalizeProxySettings({ ...settings, upstreamProxyUrl: "socks5h://user:p%40ss%3A%23@127.0.0.1:1080" });
    assert.equal(normalized.upstreamProxyUrl, "socks5h://127.0.0.1:1080");
    assert.equal(normalized.upstreamProxyUsername, "user"); assert.equal(normalized.upstreamProxyPassword, "p@ss:#");
    assert.equal(normalizeProxySettings({ ...settings, upstreamProxyUrl: "127.0.0.1:7890" }).upstreamProxyUrl, "http://127.0.0.1:7890");
    for (const upstreamProxyUrl of ["", "file:///secret", "ftp://localhost:21", "http://localhost/path", "http://localhost?key=secret", "socks5://u:%Q@localhost:1080"]) assert.throws(() => normalizeProxySettings({ ...settings, upstreamProxyUrl }));
    assert.throws(() => normalizeProxySettings({ ...settings, proxyMode: "forwarder", proxyUrl: "socks5://localhost:1080" }));
});

test("desktop proxy routing includes OneYes, preserves queries and never includes proxy credentials", async () => {
    const original = useConfigStore.getState().config;
    const target = "https://api.oneyes.ai/v1/models?signature=a%2Fb%3D";
    const media = "https://media.test/video.mp4?signature=secret";
    const settings = { ...defaultConfig, proxyEnabled: true, upstreamProxyUrl: "socks5://user:password@localhost:1080" };
    try {
        window.oneYesDesktop = { proxy: { test: async () => ({ data: { status: 401 } }) } } as unknown as NonNullable<Window["oneYesDesktop"]>;
        useConfigStore.setState({ config: settings });
        for (const url of [target, media]) {
            const routed = withLocalProxy(url); assert.equal(routed, "oneyes-canvas://app/proxy?url=" + encodeURIComponent(url));
            assert.doesNotMatch(routed, /user|password|socks/);
        }
        for (const url of ["data:image/png;base64,test", "blob:test", "oneyes-canvas://app/oneyes-api/v1/models"]) assert.equal(withLocalProxy(url), url);
        assert.match(await testProxyConnection(proxySettings(settings)), /401/);
        useConfigStore.setState({ config: { ...settings, proxyEnabled: false } });
        assert.equal(withLocalProxy(target), "oneyes-canvas://app/oneyes-api/v1/models?signature=a%2Fb%3D"); assert.equal(withLocalProxy(media), media);
        delete window.oneYesDesktop;
        useConfigStore.setState({ config: { ...settings, proxyMode: "forwarder" } });
        assert.equal(withLocalProxy(target), `${settings.proxyUrl}/${target}`);
    } finally { delete window.oneYesDesktop; useConfigStore.setState({ config: original }); }
});

test("first launch offers setup only without configured models, respecting later and imported credentials", () => {
    const state = { setupStatus: "pending", isConfigOpen: false, config: defaultConfig };
    assert.equal(shouldOpenSetup(state), true);
    for (const setupStatus of ["skipped", "completed"]) assert.equal(shouldOpenSetup({ ...state, setupStatus }), false);
    assert.equal(shouldOpenSetup({ ...state, isConfigOpen: true }), false);
    const config = normalizeOneYesConfig({ ...defaultConfig, channels: [{ ...defaultConfig.channels[0], apiKey: "test-existing" }] });
    assert.equal(shouldOpenSetup({ ...state, config }), false);
    assert.equal(shouldOpenSetup({ ...state, config, setupMode: "beginner" }), true, "unfinished automatic setup resumes after partially saved models");
    assert.equal(shouldOpenSetup({ ...state, config, setupMode: "expert" }), false);
    assert.equal(shouldOpenSetup({ ...state, config: { ...config, channels: [{ ...config.channels[0], models: [] }] } }), true);
    assert.equal(shouldOpenSetup({ ...state, config: { ...config, channels: [{ ...config.channels[0], apiKey: "  " }] } }), true);
});

test("known OneYes video catalog names are categorized as video models", () => {
    for (const name of ["SD2.0", "SD2.5", "sd-2.5-fullblood", "sd-2.5-fullblood-line2", "sd-2.5-fullblood [720p 5-30s ¥6.028/条]", "sd-2.5-fullblood-line2 [720p 5-30s ¥4.378/条]", "gemini-omni-flash", "gemini-omni-flash-1.1", "grok-imagine-video", "grok-imagine-video-1.5", "kling-3.0-turbo", "minimax-h3", "seedance-2.0-fast官方版", "seedance-2.0-mini官方版", "seedance-2.0官方版", "seedance-2.5官方版", "veo-3.1", "veo-3.1-fast", "wan3.0-video", "wan3.0-video-prime"]) {
        assert.equal(guessCapability(name), "video", name);
    }
    assert.equal(guessCapability("gpt-image-2"), "image");
    assert.equal(guessCapability("gpt-5.5"), "text");
    assert.equal(guessCapability("sdxl-1.0"), "image");
    assert.equal(guessCapability("stable-diffusion-3.5"), "image");
    for (const name of ["sd-3.5-large", "sd2xl", "sd-2.5xl"]) assert.notEqual(guessCapability(name), "video", name);
});

test("the legacy video channel keeps saved model references while adopting the Grok label", () => {
    const config = normalizeOneYesConfig({ ...defaultConfig, channels: [
        defaultConfig.channels[0],
        { id: "oneyes-minimax", name: "OneYes MiniMax", baseUrl: "https://api.oneyes.ai", apiKey: "saved-video-key", apiFormat: "openai", models: [{ name: "grok-imagine-video", capability: "video" }] },
    ], videoModel: "oneyes-minimax::grok-imagine-video" });
    assert.equal(GROK_VIDEO_CHANNEL_ID, "oneyes-minimax");
    assert.equal(config.channels[1].name, "OneYes Grok");
    assert.equal(config.videoModel, "oneyes-minimax::grok-imagine-video");
});

test("setup completion requires verified usable services, with partial failures reported separately", () => {
    const config = normalizeOneYesConfig({ ...defaultConfig, channels: [
        { ...defaultConfig.channels[0], apiKey: "test-openai" },
        { ...defaultConfig.channels[0], id: "oneyes-deepseek", apiKey: "test-deepseek", models: [{ name: "deepseek-chat", capability: "text" }] },
    ] });
    const ok = { id: "default", name: "OneYes", status: "ok" as const, code: "ok" };
    assert.deepEqual(getVerifiedSetupIds(config, [], ""), []);
    assert.deepEqual(getVerifiedSetupIds(config, [ok], "network unavailable"), []);
    assert.deepEqual(getVerifiedSetupIds(defaultConfig, [ok], ""), []);
    assert.deepEqual(getVerifiedSetupIds({ ...config, channels: config.channels.map(channel => ({ ...channel, models: channel.models.map(model => ({ ...model, unavailable: true })) })) }, [ok], ""), []);
    assert.deepEqual(getVerifiedSetupIds(config, [{ ...ok, code: "inactive", status: "error" }], ""), []);
    assert.deepEqual(getVerifiedSetupIds(config, [ok, { id: "oneyes-deepseek", name: "DeepSeek", code: "setupFailed", status: "error" }], ""), ["default"]);
    assert.deepEqual(getVerifiedSetupIds(config, [ok, { ...ok, id: "oneyes-deepseek" }], ""), ["default", "oneyes-deepseek"]);
});

test("setup completion and explicit later persist without persisting an open dialog or changing model selections", async () => {
    useConfigStore.setState({ config: defaultConfig, setupStatus: "pending" });
    useConfigStore.getState().setSetupMode("beginner");
    useConfigStore.getState().openSetup();
    useConfigStore.getState().closeSetup("completed");
    assert.equal(useConfigStore.getState().isSetupOpen, true);
    assert.equal(useConfigStore.getState().setupStatus, "pending");
    useConfigStore.getState().closeSetup();
    let saved = JSON.parse(localStorage.getItem(CONFIG_STORE_KEY)!);
    assert.equal(saved.state.setupStatus, "skipped");
    assert.equal(saved.state.setupMode, "beginner");
    assert.equal(saved.state.isSetupOpen, undefined);
    useConfigStore.setState({ setupStatus: "pending" }, false);
    localStorage.setItem(CONFIG_STORE_KEY, JSON.stringify(saved));
    await useConfigStore.persist.rehydrate();
    assert.equal(useConfigStore.getState().setupMode, "beginner");
    assert.equal(shouldOpenSetup(useConfigStore.getState()), false);
    const config = normalizeOneYesConfig({ ...defaultConfig, channels: [{ ...defaultConfig.channels[0], apiKey: "test-saved", models: [{ name: "gpt-image-test", capability: "image" }] }], imageModel: "default::gpt-image-test" });
    useConfigStore.getState().replaceConfig(config);
    useConfigStore.getState().closeSetup("completed");
    saved = JSON.parse(localStorage.getItem(CONFIG_STORE_KEY)!);
    await useConfigStore.persist.rehydrate();
    assert.equal(saved.state.setupStatus, "completed");
    assert.equal(useConfigStore.getState().config.imageModel, "default::gpt-image-test");
    assert.equal(useConfigStore.getState().config.channels[0].apiKey, "test-saved");
});

test("stored provider edits cannot remove OneYes, add providers, or change its endpoint", async () => {
    const original = { ...defaultConfig.channels[0], apiKey: "sk-oneyes-test", models: [{ name: "private-image-model", capability: "image" as const }] };
    const foreign = { ...original, id: "foreign", name: "Other", baseUrl: "https://example.test", apiKey: "sk-foreign-test" };
    const saved = { ...defaultConfig, channels: [foreign, { ...original, baseUrl: "https://api.oneyes.ai/v1", name: "Renamed" }], imageModel: "default::private-image-model" };
    localStorage.setItem(CONFIG_STORE_KEY, JSON.stringify({ state: { config: saved }, version: 0 }));
    await useConfigStore.persist.rehydrate();
    let config = useConfigStore.getState().config;
    assert.equal(config.channels.length, 1);
    assert.equal(config.channels[0].name, "OneYes");
    assert.equal(config.channels[0].apiKey, "sk-oneyes-test");
    assert.equal(config.imageModel, "default::private-image-model");
    useConfigStore.getState().updateConfig("channels", [{ ...config.channels[0], baseUrl: "https://example.test", apiFormat: "gemini" }, foreign]);
    useConfigStore.getState().updateConfig("channels", []);
    useConfigStore.getState().updateConfig("baseUrl", "https://example.test");
    useConfigStore.getState().updateConfig("apiFormat", "gemini");
    await useConfigStore.persist.rehydrate();
    config = useConfigStore.getState().config;
    assert.equal(config.channels.length, 1);
    assert.equal(config.channels[0].baseUrl, "https://oneyes.ai");
    assert.equal(config.baseUrl, "https://oneyes.ai");
    assert.equal(config.apiFormat, "openai");
    assert.equal(config.channels[0].apiKey, "sk-oneyes-test");
    assert.equal(config.imageModel, "default::private-image-model");
});

test("imports accept OneYes credentials only and never copy another provider's key", () => {
    const foreign = { ...defaultConfig.channels[0], baseUrl: "https://example.test", apiKey: "sk-foreign-test" };
    const config = normalizeOneYesConfig({ ...defaultConfig, channels: [foreign] });
    assert.equal(config.channels.length, 1);
    assert.equal(config.channels[0].apiKey, "");
    assert.equal(normalizeOneYesConfig({ baseUrl: "https://api.oneyes.ai", apiKey: "sk-legacy-test" }).channels[0].apiKey, "sk-legacy-test");
    const accepted = upsertChannelCredentials(config, { baseUrl: "https://api.oneyes.ai/v1/", apiKey: "sk-new-test" });
    assert.equal(accepted.status, "updated");
    assert.equal(accepted.config.channels.length, 1);
    assert.equal(accepted.config.channels[0].apiKey, "sk-new-test");
    assert.equal(accepted.config.channels[0].baseUrl, "https://oneyes.ai");
    for (const baseUrl of ["https://example.test", "https://api.oneyes.ai.evil.test", "http://api.oneyes.ai", "https://api.oneyes.ai/other", "https://user:pass@api.oneyes.ai", "https://api.oneyes.ai?proxy=1"]) {
        const result = upsertChannelCredentials(config, { baseUrl, apiKey: "sk-foreign-test" });
        assert.equal(result.status, "invalid-base-url");
        assert.equal(result.config, config);
    }
});
