import { after, test } from "node:test";
import assert from "node:assert/strict";
import { availableVideo, videoFeed } from '../../../../test/fixtures/video-catalog-fixture.mjs';
import { parseVideoCatalog } from '../../../../desktop/video-catalog.mjs';
const values = new Map<string, string>();
globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }, removeItem: key => { values.delete(key); }, clear: () => values.clear(), key: i => [...values.keys()][i] ?? null, get length() { return values.size; } };
globalThis.window = { localStorage } as unknown as Window & typeof globalThis;
const { queryClient } = await import("@/lib/query-client");
const { currentVideoModelIds, fetchModelCatalog, fetchModelCatalogEntries } = await import("./model-catalog");
const { configureModelDefaults, defaultConfig, GROK_VIDEO_CHANNEL_ID, normalizeOneYesConfig, resolveModelRequestConfig, selectableModelsByCapability, syncChannelModels, useConfigStore } = await import("@/stores/use-config-store");
const { useModelCatalogStore } = await import("@/stores/use-model-catalog-store");
const { useOneYesAccountStore } = await import("@/stores/use-oneyes-account-store");
const { useVideoCatalogStore } = await import('@/stores/use-video-catalog-store');
const restoreVideoCatalog = useVideoCatalogStore.getState().restore;
type ModelChannel = typeof defaultConfig.channels[number];
const channel = (apiKey = "fixture-secret-a"): ModelChannel => ({ ...defaultConfig.channels[0], apiKey, models: [] });
function bridge(list: (key: string) => Promise<{ data?: string[]; error?: string }>) {
    useVideoCatalogStore.setState({ catalog: undefined, delayed: true, restore: async () => {} });
    window.oneYesDesktop = { models: { list } } as NonNullable<Window["oneYesDesktop"]>;
    queryClient.clear();
    useConfigStore.getState().replaceConfig({ ...defaultConfig, channels: [channel()] });
    useModelCatalogStore.setState({ syncing: false, errors: {}, checked: [], updatedAt: 0 });
    useOneYesAccountStore.setState({ ready: true, busy: false, user: null });
}
after(() => queryClient.clear());

test("discovery adds and classifies upstream models while keeping exclusions, custom scripts and capabilities", () => {
    const saved: ModelChannel = { ...channel(), excludedModels: ["hidden-text"], models: [
        { name: "old-image", capability: "image" }, { name: "custom-name", capability: "video" },
        { name: "manual-only", capability: "audio", manual: true }, { name: "script-only", capability: "image", script: "return result" },
    ] };
    const synced = syncChannelModels(saved, ["custom-name", "hidden-text", "new-image", "seedance-2.5", "new-tts", "deepseek-chat"]);
    assert.equal(synced.models.find(model => model.name === "custom-name")?.capability, "video");
    assert.equal(synced.models.find(model => model.name === "old-image")?.unavailable, true);
    assert.ok(!synced.models.some(model => model.name === "hidden-text"));
    assert.ok(!synced.models.find(model => model.name === "manual-only")?.unavailable);
    assert.equal(synced.models.find(model => model.name === "script-only")?.script, "return result");
    const config = configureModelDefaults(normalizeOneYesConfig({ ...defaultConfig, imageModel: "", channels: [synced] }));
    assert.ok(config.imageModel.endsWith("script-only"));
    assert.equal(config.videoModel, "");
    assert.equal(config.textModel, "default::deepseek-chat");
    assert.equal(config.audioModel, "default::manual-only");
    assert.ok(!config.models.includes("default::old-image"));
    assert.equal(useConfigStore.getState().isAiConfigReady(config, "default::old-image"), false);
    assert.equal(selectableModelsByCapability(config, "video").length, 0, 'a local list alone does not verify access');
    const restored = normalizeOneYesConfig(JSON.parse(JSON.stringify(config)));
    assert.deepEqual(restored, config);
    const returned = syncChannelModels(restored.channels[0], ["old-image", "custom-name"]);
    assert.equal(returned.models.find(model => model.name === "old-image")?.unavailable, undefined);
    assert.equal(config.videoSeconds, defaultConfig.videoSeconds);
    assert.equal(config.vquality, defaultConfig.vquality);
});

test("SD video variants enter their own group with exact upstream IDs and preserve saved preferences", () => {
    const names = ["sd-2.5-fullblood", "sd-2.5-fullblood-line2", "sd-2.5-fullblood [720p 5-30s ¥6.028/条]", "sd-2.5-fullblood-line2 [720p 5-30s ¥4.378/条]"];
    const saved: ModelChannel = { ...channel("fixture-video-key"), id: GROK_VIDEO_CHANNEL_ID, oneYes: { platform: "grok", accountId: 7, keyId: 3, groupId: 4, groupName: "Video" }, models: [] };
    const synced = syncChannelModels(saved, [...names, "grok-imagine-video", "sdxl-1.0", "gpt-5.5"]);
    const selected = `${saved.id}::${names[3]}`;
    const config = configureModelDefaults(normalizeOneYesConfig({ ...defaultConfig, channels: [channel(), synced], videoModel: selected }));
    assert.deepEqual(synced.models.map(model => model.name), [...names, "grok-imagine-video"]);
    assert.deepEqual(selectableModelsByCapability(config, "video"), [], 'an unsynced list does not grant access');
    assert.equal(config.videoModel, selected);
    assert.equal(config.videoSeconds, defaultConfig.videoSeconds);
    assert.equal(config.vquality, defaultConfig.vquality);
    for (const name of names) {
        const request = resolveModelRequestConfig(config, `${saved.id}::${name}`);
        assert.equal(request.model, name);
        assert.equal(request.apiKey, saved.apiKey);
        assert.equal(request.baseUrl, saved.baseUrl);
    }
    assert.deepEqual(normalizeOneYesConfig(JSON.parse(JSON.stringify(config))), config);
    const edited = syncChannelModels({ ...saved, excludedModels: [names[1]], models: [
        { name: names[0], capability: "text", manual: true },
        { name: names[2], capability: "video", script: "return result" },
    ] }, names);
    assert.equal(edited.models.find(model => model.name === names[0])?.capability, "text");
    assert.equal(edited.models.find(model => model.name === names[0])?.manual, true);
    assert.equal(edited.models.find(model => model.name === names[2])?.script, "return result");
    assert.ok(!edited.models.some(model => model.name === names[1]));
});

test('Video discovers future Chinese priced models and their returned bare ID without a model whitelist', () => {
    const canonical = '未来中文-v9', alias = canonical + '【1080p 5–15秒 ￥0/条】';
    const video = { ...channel(), id: GROK_VIDEO_CHANNEL_ID };
    const synced = syncChannelModels(video, [canonical, alias, 'gpt-5.5', 'gpt-image-2', '价格待定【720p 5s】']);
    assert.deepEqual(synced.models.map(model => [model.name, model.capability]), [[canonical, 'video'], [alias, 'video']]);
    const other = syncChannelModels(channel(), [canonical, alias, 'gpt-5.5', 'gpt-image-2']);
    assert.equal(other.models.find(model => model.name === canonical)?.capability, 'text', 'Video-specific inference cannot change other groups');
    const configured = configureModelDefaults({ ...defaultConfig, channels: [synced], videoModel: GROK_VIDEO_CHANNEL_ID + '::' + canonical });
    assert.equal(resolveModelRequestConfig(configured, GROK_VIDEO_CHANNEL_ID + '::' + alias).model, alias);
    assert.equal(configured.videoModel, GROK_VIDEO_CHANNEL_ID + '::' + canonical);
});

test("cached and simultaneous reads share one native request, explicit refresh is fresh and credentials stay out of cache keys", async () => {
    let calls = 0;
    bridge(async () => { calls++; return { data: ["gpt-image-2", "gpt-5.5", "gpt-4o-mini-tts"] }; });
    const snapshot = useConfigStore.getState().config.channels[0];
    await Promise.all([fetchModelCatalog(snapshot), fetchModelCatalog(snapshot)]);
    await fetchModelCatalog(snapshot);
    assert.equal(calls, 1);
    await fetchModelCatalog(snapshot, true);
    assert.equal(calls, 2);
    await fetchModelCatalog({ ...snapshot, apiKey: "fixture-secret-b" });
    assert.equal(calls, 3);
    useConfigStore.getState().updateConfig("upstreamProxyUrl", "socks5://fixture.test:1080");
    await fetchModelCatalog(snapshot);
    assert.equal(calls, 4);
    assert.doesNotMatch(JSON.stringify(queryClient.getQueryCache().getAll().map(item => [item.queryKey, item.state.data])), /fixture-secret|socks5|1080/);
});

test("automatic setup keeps valid defaults, fills all media defaults and never needs account mutations", async () => {
    bridge(async () => ({ data: ["gpt-image-2", "gpt-5.5", "gpt-4o-mini-tts", "grok-imagine-video"] }));
    await useModelCatalogStore.getState().sync();
    const config = useConfigStore.getState().config;
    for (const key of ["imageModel", "textModel", "audioModel"] as const) assert.equal(config[key], defaultConfig[key]);
    assert.equal(config.videoModel, "default::grok-imagine-video");
    assert.equal(useModelCatalogStore.getState().syncing, false);
    assert.ok(useModelCatalogStore.getState().updatedAt);
    await useConfigStore.persist.rehydrate();
    assert.deepEqual(useConfigStore.getState().config, config);
});

test('successful manual refresh clears video discovery error backoff and is shared with foreground reads', async () => {
    let online = false, calls = 0;
    bridge(async () => { calls++; return online ? { data: ['fast-video-magi2'] } : { error: 'fixture outage' }; });
    const selected = { ...useConfigStore.getState().config.channels[0], id: GROK_VIDEO_CHANNEL_ID };
    await assert.rejects(fetchModelCatalog(selected));
    await assert.rejects(fetchModelCatalog(selected));
    assert.equal(calls, 1);
    online = true;
    const refreshed = await Promise.all([fetchModelCatalog(selected, true), fetchModelCatalog(selected)]);
    assert.deepEqual(refreshed, [['fast-video-magi2'], ['fast-video-magi2']]);
    assert.deepEqual(await fetchModelCatalog(selected), ['fast-video-magi2']);
    assert.equal(calls, 2);
});

test('refresh retires exact Seedance IDs without switching to a different pricing ID or mutating pending jobs', async () => {
    const legacy = ['seedance-2.0', 'doubao-seedance-2.0-fast', 'seedance-2.0-mini', 'seedance-2.0 [720p ¥1/秒]'];
    const remote = ['doubao-seedance-2.0', 'doubao-seedance-2.5', 'doubao-seedance-2.0 [Token计价]'];
    bridge(async () => ({ data: remote }));
    useVideoCatalogStore.setState({ catalog: parseVideoCatalog(videoFeed([
        availableVideo(remote[0], { request_ids: [remote[0], remote[2]] }), availableVideo(remote[1]),
    ])) });
    const { useVideoRecoveryStore } = await import('@/services/video-recovery');
    const { videoModelDefaultsKey } = await import('@/lib/video-model-defaults');
    for (const name of legacy) {
        const selected = 'default::' + name;
        const config = { ...defaultConfig, channels: [{ ...channel(), models: legacy.map(name => ({ name, capability: 'video' as const })) }], videoModel: selected, vquality: '1080', size: '1920x1080', videoSeconds: '12' };
        useConfigStore.getState().replaceConfig(config);
        const jobs = [{ key: 'original-unknown', state: 'unknown', model: selected, site: config.baseUrl, channelId: 'default', provider: 'openai' as const, createdAt: 1, parameters: { vquality: '1080', videoSeconds: '12' } }];
        useVideoRecoveryStore.setState({ jobs });
        await useModelCatalogStore.getState().sync(true);
        const next = useConfigStore.getState().config;
        assert.equal(next.videoModel, selected, 'refresh may not silently select another paid video model');
        assert.equal(next.channels[0].models.find(model => model.name === name)?.unavailable, true);
        assert.equal(useConfigStore.getState().isAiConfigReady(next, selected), false);
        assert.deepEqual(selectableModelsByCapability(next, 'video').sort(), remote.map(name => 'default::' + name).sort());
        assert.equal(resolveModelRequestConfig(next, selected).model, name);
        assert.notEqual(videoModelDefaultsKey(next, selected), videoModelDefaultsKey(next, 'default::doubao-seedance-2.0'));
        assert.equal(next.vquality, '1080'); assert.equal(next.videoSeconds, '12'); assert.equal(next.size, '1920x1080');
        assert.deepEqual(useVideoRecoveryStore.getState().jobs, jobs, 'catalog refresh cannot recreate or adopt an unknown task');
        await useConfigStore.persist.rehydrate();
        assert.equal(useConfigStore.getState().config.videoModel, selected);
    }
    useVideoRecoveryStore.setState({ jobs: [] });
});

test('live file limits are sanitized, refreshed, persisted and isolated to the owning key', async () => {
    bridge(async () => ({ data: ['seedance-2.0-official'] }));
    let limit: unknown = { image: 12, video: 20, audio: 22, private: 'discard' };
    window.oneYesDesktop!.models.list = async key => ({ data: [{ id: 'seedance-2.0-official', reference_file_max_bytes: key === 'fixture-secret-a' ? limit : 99 }] });
    const first = useConfigStore.getState().config.channels[0];
    assert.deepEqual(await fetchModelCatalogEntries(first), [{ id: 'seedance-2.0-official', referenceFileMaxBytes: { image: 12, video: 20, audio: 22 } }]);
    await useModelCatalogStore.getState().sync(true);
    const synced = useConfigStore.getState().config;
    assert.deepEqual(synced.channels[0].models[0].referenceFileMaxBytes, { image: 12, video: 20, audio: 22 });
    assert.deepEqual(normalizeOneYesConfig(JSON.parse(JSON.stringify(synced))), synced);
    assert.equal((await fetchModelCatalogEntries({ ...first, apiKey: 'fixture-other-key' }))[0].referenceFileMaxBytes, 99);
    limit = { image: -1, video: 3.5, audio: '64', private: 100 };
    await useModelCatalogStore.getState().sync(true);
    assert.equal(useConfigStore.getState().config.channels[0].models[0].referenceFileMaxBytes, undefined);
    limit = { image: 7 };
    await useModelCatalogStore.getState().sync(true);
    assert.deepEqual(useConfigStore.getState().config.channels[0].models[0].referenceFileMaxBytes, { image: 7 });
});

test("partial failure and empty or invalid catalogs retain existing configuration without automatic retries", async () => {
    let calls = 0;
    bridge(async key => { calls++; return key === "deepseek-fixture" ? { data: ["deepseek-new"] } : { error: "读取 OneYes 模型失败（HTTP 401），请检查 Key" }; });
    const saved = { ...channel(), models: [{ name: "saved-image", capability: "image" as const, script: "return image" }] };
    useConfigStore.getState().replaceConfig({ ...defaultConfig, channels: [saved, { ...channel("deepseek-fixture"), id: "oneyes-deepseek" }] });
    await useModelCatalogStore.getState().sync(true);
    assert.equal(calls, 2);
    assert.deepEqual(useConfigStore.getState().config.channels[0].models, normalizeOneYesConfig({ channels: [saved] }).channels[0].models);
    assert.ok(useConfigStore.getState().config.models.includes("oneyes-deepseek::deepseek-new"));
    assert.ok(useModelCatalogStore.getState().errors.default.includes("401"));
    for (const data of [[], [""], [null], { private: true }]) {
        window.oneYesDesktop!.models.list = async () => ({ data }) as never;
        const before = useConfigStore.getState().config;
        await useModelCatalogStore.getState().sync(true);
        assert.deepEqual(useConfigStore.getState().config, before);
    }
});

test("obsolete key responses cannot change the new key; edits made during discovery remain authoritative", async () => {
    let release!: (value: { data: string[] }) => void;
    bridge(async () => new Promise(resolve => { release = resolve; }));
    const old = useModelCatalogStore.getState().sync(true);
    useConfigStore.getState().replaceConfig({ ...defaultConfig, channels: [channel("fixture-new-key")] });
    release({ data: ["obsolete-image"] }); await old;
    assert.ok(!useConfigStore.getState().config.models.includes("default::obsolete-image"));
    const pending = useModelCatalogStore.getState().sync(true);
    const config = useConfigStore.getState().config;
    useConfigStore.getState().replaceConfig({ ...config, channels: [{ ...config.channels[0], excludedModels: ["hidden-image"], models: [{ name: "new-text", capability: "video", script: "custom-call" }] }] });
    release({ data: ["hidden-image", "new-text"] }); await pending;
    assert.ok(!useConfigStore.getState().config.models.includes("default::hidden-image"));
    assert.equal(useConfigStore.getState().config.channels[0].models[0].capability, "video");
    assert.equal(useConfigStore.getState().config.channels[0].models[0].script, "custom-call");
});

test("managed keys wait for the owning account and each platform keeps only appropriate newly discovered models", async () => {
    let calls = 0;
    bridge(async () => { calls++; return { data: ["gpt-image-2", "deepseek-chat", "grok-imagine-video", "jev-latest", "gpt-4o-mini-tts"] }; });
    const managed = { ...channel(), oneYes: { platform: "openai" as const, accountId: 7, keyId: 1, groupId: 2, groupName: "SVIP" } };
    useConfigStore.getState().replaceConfig({ ...defaultConfig, channels: [managed] });
    await useModelCatalogStore.getState().sync(); assert.equal(calls, 0);
    useOneYesAccountStore.setState({ user: { id: 7, email: "fixture@example.test" } });
    await useModelCatalogStore.getState().sync(); assert.equal(calls, 1);
    const names = ["gpt-image-2", "deepseek-chat", "grok-imagine-video", "jev-latest", "gpt-4o-mini-tts"];
    for (const [id, capability] of [["oneyes-deepseek", "text"], ["oneyes-minimax", "video"], ["oneyes-typesafe", "decision"]]) {
        const result = syncChannelModels({ ...channel(), id }, names);
        assert.ok(result.models.length && result.models.every(model => model.capability === capability));
    }
});

test('public feed caches coalesced reads, retains last good state/price on failures and expiry, and never grants key rights', async t => {
    const { default: storage } = await import('localforage');
    const { fetchVideoCatalog } = await import('./video-catalog');
    const { parseVideoCatalog } = await import('../../../../desktop/video-catalog.mjs');
    const disk = new Map<string, unknown>();
    let calls = 0;
    t.mock.method(storage, 'setItem', async (key: string, value: unknown) => { disk.set(key, value); return value; });
    t.mock.method(storage, 'getItem', async (key: string) => disk.get(key) ?? null);
    const fixture = () => videoFeed([availableVideo('grok-imagine-video', { model_info: '480p 5s ¥1/条' })]);
    let feed: unknown = fixture(), error = '';
    bridge(async () => ({ data: ['grok-imagine-video'] }));
    window.oneYesDesktop!.models.videoCatalog = async () => { calls++; return error ? { error } : { data: feed }; };
    const before = structuredClone(useConfigStore.getState().config);
    try {
        const [a, b] = await Promise.all([fetchVideoCatalog(), fetchVideoCatalog()]);
        assert.deepEqual(a, b); assert.equal(calls, 1);
        await useVideoCatalogStore.getState().sync(); assert.equal(calls, 1);
        const good = useVideoCatalogStore.getState().catalog;
        assert.deepEqual(disk.get('oneyes-video-model-metadata-v2'), good); assert.equal(useVideoCatalogStore.getState().delayed, false);
        for (const bad of [undefined, {}, { ...fixture(), data: [] }, { ...fixture(), generated_at: 'bad' }, { ...fixture(), generated_at: new Date(Date.now() + 61_000).toISOString() }, { ...fixture(), generated_at: new Date(Date.now() - 661_000).toISOString() }]) {
            feed = bad; await useVideoCatalogStore.getState().sync(true);
            assert.deepEqual(useVideoCatalogStore.getState().catalog, good); assert.equal(useVideoCatalogStore.getState().delayed, true);
        }
        error = 'private auth/body'; await useVideoCatalogStore.getState().sync(true);
        assert.deepEqual(useVideoCatalogStore.getState().catalog, good);
        const failed = calls;
        await useVideoCatalogStore.getState().sync();
        assert.equal(calls, failed, 'opening again within five minutes shares the last failed attempt');
        error = '';
        const unknown = availableVideo('grok-imagine-video', { status: 'unknown', model_info: '未核验 ¥999/条', price_stale: true, parameters_stale: true });
        const newRow = availableVideo('future-video', { stale: true });
        for (const partial of [videoFeed([unknown, newRow]), videoFeed([{ ...unknown, status: 'active', stale: true }, newRow])]) {
            feed = partial; await useVideoCatalogStore.getState().sync(true);
            assert.deepEqual(useVideoCatalogStore.getState().catalog!.data, [{ ...good!.data[0], stale: true }]);
        }
        feed = { ...videoFeed([newRow, unknown]), check: { stale: true } };
        const beforeOutage = useVideoCatalogStore.getState().catalog;
        await useVideoCatalogStore.getState().sync(true);
        assert.deepEqual(useVideoCatalogStore.getState().catalog, beforeOutage);
        const changed = availableVideo('grok-imagine-video', { model_info: '480p 5s ¥2/条', prices: [{ amount_cny: '2', unit: 'per_generation' }], parameters_stale: true });
        feed = videoFeed([changed]); await useVideoCatalogStore.getState().sync(true);
        assert.equal(useVideoCatalogStore.getState().catalog!.data[0].model_info, '480p 5s ¥2/条');
        assert.equal(useVideoCatalogStore.getState().catalog!.data[0].parameters_stale, true);
        feed = videoFeed([unknown]); await useVideoCatalogStore.getState().sync(true);
        assert.equal(useVideoCatalogStore.getState().catalog!.data[0].parameters_stale, true, 'unknown cannot revive an item already blocked');
        feed = fixture(); await useVideoCatalogStore.getState().sync(true);
        assert.equal(useVideoCatalogStore.getState().catalog!.data[0].parameters_stale, false, 'a later confirmed row restores eligibility');
        const recovered = calls;
        await useVideoCatalogStore.getState().sync();
        assert.equal(calls, recovered, 'foreground refresh reuses the latest verified success');
        assert.equal(useVideoCatalogStore.getState().delayed, false);
        useVideoCatalogStore.setState({ catalog: undefined, restore: restoreVideoCatalog });
        await useVideoCatalogStore.getState().restore();
        assert.equal(useVideoCatalogStore.getState().catalog!.data[0].status, 'active'); assert.equal(useVideoCatalogStore.getState().delayed, true);
        assert.deepEqual(useConfigStore.getState().config, before, 'public display metadata cannot mutate config, parameters or key permissions');
    } finally { queryClient.clear(); useVideoCatalogStore.setState({ catalog: undefined, delayed: true, restore: async () => {} }); }
});

test('unmount cancels a coalesced native catalog request and an ignored late reply cannot replace the cache', async () => {
    const catalog = parseVideoCatalog(videoFeed([availableVideo('grok-imagine-video')]));
    bridge(async () => ({ data: ['grok-imagine-video'] }));
    useVideoCatalogStore.setState({ catalog });
    let start!: (id: string) => void, finish!: (result: { data: unknown }) => void;
    const invoked = new Promise<string>(resolve => { start = resolve; });
    const cancelled: string[] = [];
    window.oneYesDesktop!.models.videoCatalog = id => { start(id); return new Promise(resolve => { finish = resolve; }); };
    window.oneYesDesktop!.models.cancelVideoCatalog = async id => { cancelled.push(id); };
    const a = useVideoCatalogStore.getState().sync(), b = useVideoCatalogStore.getState().sync();
    assert.equal(a, b);
    const id = await invoked;
    useVideoCatalogStore.getState().cancel();
    finish({ data: videoFeed([availableVideo('future-video')]) });
    await a;
    assert.deepEqual(cancelled, [id]);
    assert.equal(useVideoCatalogStore.getState().catalog, catalog);
});

test('a successful exact allowlist is durable when sync resolves, and concurrent offline reopen notifies the picker', async t => {
    const { default: storage } = await import('localforage');
    const stored = new Map<string, unknown>();
    let startWrite!: () => void, finishWrite!: () => void;
    const writing = new Promise<void>(resolve => { startWrite = resolve; });
    const allowWrite = new Promise<void>(resolve => { finishWrite = resolve; });
    t.mock.method(storage, 'setItem', async (key: string, value: unknown) => {
        startWrite();
        await allowWrite;
        stored.set(key, value);
        return value;
    });
    const id = 'fast-video-magi2';
    bridge(async () => ({ data: [id] }));
    const old = { ...channel('fixture-cache-original'), id: 'cache-original' };
    let finished = false;
    const fetching = fetchModelCatalogEntries(old, true).then(() => { finished = true; });
    await writing;
    assert.equal(finished, false);
    finishWrite();
    await fetching;
    assert.equal(currentVideoModelIds(old)?.has(id), true);
    const cached = stored.get('oneyes-video-model-ids:cache-original');
    assert.ok(cached);

    bridge(async () => ({ error: 'fixture offline' }));
    // A new renderer has no verified in-memory entry; the fixture uses another local ID with the same credential scope.
    const reopened = { ...old, id: 'cache-reopened' };
    useConfigStore.getState().replaceConfig({ ...defaultConfig, channels: [reopened] });
    const reads: ((value: unknown) => void)[] = [];
    let startReads!: () => void;
    const readsPending = new Promise<void>(resolve => { startReads = resolve; });
    t.mock.method(storage, 'getItem', async (key: string) => {
        assert.equal(key, 'oneyes-video-model-ids:cache-reopened');
        return new Promise(resolve => { reads.push(resolve); if (reads.length === 2) startReads(); });
    });
    const version = useModelCatalogStore.getState().discoveryVersion;
    let restoreNotified!: () => void;
    const notified = new Promise<void>(resolve => { restoreNotified = resolve; });
    const unsubscribe = useModelCatalogStore.subscribe(state => { if (state.discoveryVersion > version) restoreNotified(); });
    try {
        const first = useModelCatalogStore.getState().sync(true);
        const second = useModelCatalogStore.getState().sync(true);
        await readsPending;
        reads[0](cached);
        await notified;
        assert.deepEqual([...currentVideoModelIds(reopened)!], [id]);
        reads[1](cached);
        await Promise.all([first, second]);
        assert.equal(useModelCatalogStore.getState().syncing, false);
        assert.equal(currentVideoModelIds({ ...reopened, apiKey: 'different-key' }), undefined);
    } finally {
        unsubscribe();
    }
});

test("native 401 is reported only once across subscribers, cached failures and catalog synchronization", async () => {
    const events: unknown[] = [];
    let calls = 0;
    const videos = { ...channel(), id: GROK_VIDEO_CHANNEL_ID };
    bridge(async () => { calls++; return { error: "PRIVATE", status: 401, diagnosticForwarded: true }; });
    window.oneYesDesktop!.diagnostics = { report: async value => { events.push(value); }, recover: async () => {} };
    // Keep this test scoped to the video query. Profile migration may also
    // provision the default channel when a profile contains only video.
    useConfigStore.setState({ config: { ...defaultConfig, channels: [videos] } });
    const sync = useModelCatalogStore.getState().sync;
    await Promise.all([sync(), sync()]);
    await sync();
    assert.equal(calls, 1);
    assert.deepEqual(events, []);
    assert.ok(useModelCatalogStore.getState().errors[videos.id]);
    assert.deepEqual([...currentVideoModelIds(videos)!], []);
    await sync(false, true);
    assert.equal(calls, 1);
    await sync(true);
    assert.equal(calls, 2);
    assert.deepEqual(events, []);
});

test("unreported model failures and invalid empty catalogs are classified at the shared query before IPC", async () => {
    const events: Array<{ operation?: string; status?: number; reason?: string }> = [];
    let empty = false;
    bridge(async () => empty ? { data: [] } : { error: "PRIVATE prompt https://PRIVATE", status: 401 });
    window.oneYesDesktop!.diagnostics = { report: async value => { events.push(value); }, recover: async () => {} };
    const sync = useModelCatalogStore.getState().sync;
    await Promise.all([sync(), sync()]);
    assert.equal(events.length, 1);
    assert.equal(events[0].operation, "models-fetch");
    assert.equal(events[0].reason, "authentication");
    assert.equal(events[0].status, 401);
    assert.doesNotMatch(JSON.stringify(events), /PRIVATE|prompt|fixture-secret|https:|message|Authorization/);
    empty = true;
    await sync(true);
    assert.equal(events.length, 2);
    assert.equal(events[1].operation, "models-sync");
    assert.equal(events[1].reason, "invalid-data");
});

test('a failed foreground refresh keeps the last model list and shares the normal cache window until forced or reconnected', async () => {
    let requests = 0, offline = false;
    const events: Array<{ operation?: string }> = [];
    bridge(async () => {
        requests++;
        return offline ? { error: 'network fixture', disconnected: true } : { data: ['gpt-image-2'] };
    });
    window.oneYesDesktop!.diagnostics = { report: async e => { events.push(e); }, recover: async () => {} };
    const sync = useModelCatalogStore.getState().sync;
    await sync();
    const saved = useConfigStore.getState().config;
    offline = true;
    await Promise.all([sync(true), sync(true)]);
    await sync();
    await sync();
    assert.equal(requests, 2);
    assert.deepEqual(events.map(item => item.operation), ['models-fetch']);
    assert.deepEqual(useConfigStore.getState().config, saved);
    assert.match(useModelCatalogStore.getState().errors.default, /network fixture/);
    offline = false;
    await Promise.all([sync(false, true), sync()]);
    assert.equal(requests, 3);
    assert.deepEqual(useModelCatalogStore.getState().errors, {});
    await sync();
    assert.equal(requests, 3);
});

test('only a disconnected or temporarily unavailable catalog refreshes on reconnect, even across overlapping passive events', async () => {
    const sync = useModelCatalogStore.getState().sync;
    for (const status of [401, 403, 429, 503]) {
        let calls = 0;
        bridge(async () => ++calls === 1 ? { error: 'service fixture', status, diagnosticForwarded: true } : { data: ['gpt-image-2'] });
        await sync();
        await Promise.all([sync(), sync()]);
        assert.equal(calls, 1);
        await Promise.all([sync(false, true), sync(false, true)]);
        assert.equal(calls, status === 503 ? 2 : 1);
        if (status !== 503) {
            assert.ok(useModelCatalogStore.getState().errors.default);
            await sync(true);
        }
        assert.deepEqual(useModelCatalogStore.getState().errors, {});
        assert.equal(calls, 2);
    }
});
