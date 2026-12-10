import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createVideoCatalog, parseVideoCatalog, parseVideoParameters, registerVideoCatalog, videoCatalogExpired } from '../desktop/video-catalog.mjs';

const fixture = () => ({ schema_version: 1, generated_at: new Date().toISOString(), refresh_after_seconds: 300, check: { checked_at: '2026-11-18T00:00:00Z', stale: false }, data: [
    { id: '中文视频-v2', request_ids: ['中文视频-v2', '中文视频-v2【1080p 4秒 ￥0/条】'], recommended_request_id: '中文视频-v2【1080p 4秒 ￥0/条】', model_name: '中文视频-v2', model_info: '1080p 4秒 ￥0/条', status: 'active', stale: false, price_stale: false, parameters_stale: false, new_tasks_enabled: true },
] });

test('reviewed dynamic constraints survive native/renderer validation; arbitrary data cannot become capabilities', () => {
    const source = JSON.parse(readFileSync(new URL('./fixtures/video-catalog-dynamic.json', import.meta.url), 'utf8'));
    const model = source.data.find(model => model.id === 'SP-特价');
    const parameters = parseVideoParameters({ ...model.parameters, endpoint: 'private-endpoint', apiKey: 'private-key', modes: ['frames'] });
    assert.deepEqual(parameters, model.parameters);
    assert.equal(parameters.default_duration, 30);
    assert.equal(parameters.reference_limits.videos, 0);
    assert.deepEqual(parseVideoParameters(parameters), parameters);
    for (const patch of [{ resolutions: {} }, { resolutions: { '1080p': { durations: [5, 5] } } }, { default_duration: 31 }, { aspect_ratios: ['url'] }, { prompt_max: -1 }, { reference_limits: { images: 9 } }, { reference_file_max_bytes: { image: -1 } }, { reference_modes: ['frames'] }, { cancel_supported: 'true' }]) assert.throws(() => parseVideoParameters({ ...model.parameters, ...patch }), /更新延迟/);
    const output = parseVideoCatalog(source, Date.parse(source.generated_at));
    assert.deepEqual(parseVideoCatalog(output, Date.parse(source.generated_at)), output);
});

test('the sanitized live public snapshot retains 26 active and two explicitly retired historic models', () => {
    const source = JSON.parse(readFileSync(new URL('./fixtures/video-catalog-public.json', import.meta.url), 'utf8'));
    const catalog = parseVideoCatalog(source, Date.parse(source.generated_at));
    assert.equal(catalog.data.filter(model => model.status === 'active').length, 26);
    assert.deepEqual(catalog.data.filter(model => model.status === 'retired').map(model => model.id), ['sd-2.5-fullblood-line2', 'sd-2.5-fullblood-line3']);
    assert.ok(catalog.data.filter(model => model.status === 'retired').every(model => model.new_tasks_enabled === false));
    assert.equal(JSON.stringify(catalog).includes('Authorization'), false);
});

test('December expansion keeps all eleven typed rows, bounded source links and format policies', () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/video-catalog-expanded.json', import.meta.url), 'utf8'));
    const now = Date.parse(fixture.generated_at);
    const catalog = parseVideoCatalog(fixture, now);
    const row = id => catalog.data.find(model => model.id === id);
    assert.equal(catalog.data.filter(model => model.status === 'active' && model.new_tasks_enabled && model.prices.length).length, 11);
    assert.deepEqual(parseVideoCatalog(catalog, now), catalog);
    assert.equal(row('video-upscale').parameters.reference_file_max_bytes.video, 5000000000);
    assert.deepEqual(row('video-upscale').parameters.resolutions['4k'], { duration_min: 1, duration_max: 86400 });
    assert.deepEqual(row('minimax-h3-evo').parameters.reference_constraints.audio.allowed_mime_types, ['audio/mpeg', 'audio/wav']);
    assert.equal(row('gemini-omni-flash-1.2').parameters.single_video_edit_duration_must_match, true);
    assert.equal(row('happywan').parameters.tail_frame_without_first, true);
    assert.equal(row('doubao-seedance-2.5-flash').parameters.default_duration, -1);
    assert.throws(() => parseVideoParameters({ ...row('video-upscale').parameters, reference_input_types: ['https_url', 'file_upload'] }), /更新延迟/);
});

test('feed natural expiry and clock grace ignore a false stale flag without inventing retirement', () => {
    const now = Date.parse('2026-11-18T00:00:00Z');
    for (const [offset, expired] of [[-660_000, false], [-660_001, true], [60_000, false], [60_001, true]]) {
        const input = { ...fixture(), generated_at: new Date(now + offset).toISOString() };
        assert.equal(videoCatalogExpired(input, now), expired);
        if (offset > 60_000) assert.throws(() => parseVideoCatalog(input, now), /更新延迟/);
        else assert.equal(parseVideoCatalog(input, now).data[0].status, 'active');
    }
    assert.equal(videoCatalogExpired({ ...fixture(), generated_at: 'invalid' }, now), true);
});

test('public video status catalog keeps exact IDs and safe display fields, never service labels or private metadata', () => {
    const input = fixture();
    Object.assign(input.data[0], { status_label: 'private-service-label', upstream: 'private', balance: '999', prices: [{ secret: 'private' }] });
    const output = parseVideoCatalog(input);
    assert.equal(output.data[0].status, 'active');
    assert.deepEqual(output.data[0].request_ids, input.data[0].request_ids);
    assert.equal(output.data[0].recommended_request_id, input.data[0].recommended_request_id);
    assert.doesNotMatch(JSON.stringify(output), /private|balance|999|status_label/);
    assert.deepEqual(parseVideoCatalog(output), output, 'native sanitization survives renderer validation');
    for (const status of ['retired', 'unavailable', 'unknown', '__proto__', 'mystery']) {
        input.data[0].status = status;
        assert.equal(parseVideoCatalog(input).data[0].status, ['retired', 'unavailable', 'unknown'].includes(status) ? status : 'unknown');
    }
});

test('bad/empty/conflicting feeds cannot replace a successful catalog or invent a recommended request ID', () => {
    for (const input of [{}, { ...fixture(), schema_version: 2 }, { ...fixture(), data: [] }, { ...fixture(), generated_at: 'invalid' }, { ...fixture(), data: [fixture().data[0], fixture().data[0]] }]) assert.throws(() => parseVideoCatalog(input), /更新延迟/);
    const input = fixture(); input.data[0].recommended_request_id = 'not-returned';
    assert.equal(parseVideoCatalog(input).data[0].recommended_request_id, undefined);
    input.check.stale = true;
    assert.equal(parseVideoCatalog(input).data[0].stale, true);
});

test('native feed GET uses a fixed direct address without credentials and never accepts redirects/error bodies', async () => {
    let calls = 0;
    const read = createVideoCatalog(async (url, init) => {
        calls++; assert.equal(url, 'https://oneyes.ai/video-models/catalog.json');
        assert.equal(init.method, 'GET'); assert.equal(init.credentials, 'omit'); assert.equal(init.redirect, 'error');
        assert.deepEqual(init.headers, { Accept: 'application/json' });
        return Response.json(fixture());
    });
    assert.equal((await read()).data[0].status, 'active'); assert.equal(calls, 1);
    for (const status of [302, 401, 403, 429, 500, 504]) await assert.rejects(createVideoCatalog(async () => new Response('private', { status }))(), /更新延迟/);
});

test('real availability snapshot retains the extended schema-1 constraints and a bad row does not undo other statuses', () => {
    const source = JSON.parse(readFileSync(new URL('./fixtures/video-catalog-auto-sync.json', import.meta.url), 'utf8'));
    const time = Date.parse(source.generated_at);
    const magi = source.data.find(item => item.id === 'fast-video-magi2');
    const output = parseVideoCatalog(source, time);
    const enabled = output.data.filter(row => row.status === 'active' && row.new_tasks_enabled && row.has_price && row.prices.length && !row.price_stale && !row.parameters_stale);
    assert.equal(enabled.length, 17);
    const parameters = enabled.find(row => row.id === magi.id).parameters;
    assert.deepEqual(parameters.reference_input_types, ['file_id']);
    assert.deepEqual(parameters.reference_file_max_bytes, { video: 104857600, image: 20971520, audio: 15000000 });
    assert.equal(parameters.prompt_min, 10);
    const extraRules = { image: { allowed_mime_types: ['image/png', 'image/webp'], min_width: 512, aspect_ratios: ['1:1', '16:9'] }, video: { max_duration_seconds: 12.5 } };
    assert.deepEqual(parseVideoParameters({ ...magi.parameters, reference_constraints: extraRules }).reference_constraints, extraRules);
    assert.equal(parseVideoParameters(magi.parameters).reference_constraints, undefined);
    for (const reference_constraints of [{ image: { allowed_mime_types: ['https://example.test'] } }, { video: { min_duration_seconds: 5, max_duration_seconds: 3 } }]) {
        assert.throws(() => parseVideoParameters({ ...magi.parameters, reference_constraints }), /信息更新延迟/);
    }
    for (const patch of [{ prompt_min: 0 }, { prompt_min: 15001 }, { audio_requires_image: 'true' }, { reference_input_types: ['https_url'] },
        { reference_input_types: ['file_id', 'https_url'] }, { reference_image_input_types: ['https_url'] }]) {
        assert.throws(() => parseVideoParameters({ ...magi.parameters, ...patch }), /信息更新延迟/);
    }
    magi.parameters.reference_input_types = ['url'];
    const mixed = parseVideoCatalog(source, time);
    assert.equal(mixed.data.find(row => row.id === magi.id).parameters_stale, true);
    assert.equal(mixed.data.find(row => row.id === 'gemini-omni-flash-1.1').status, 'retired');
});

test('unloading a native renderer aborts its in-flight anonymous request', async () => {
    let handler, networkSignal;
    const sender = new EventEmitter(); sender.id = 1;
    const messageId = '4851f46f-9526-41c3-9f12-b0fbd43582fe';
    let ready;
    const started = new Promise(resolve => { ready = resolve; });
    registerVideoCatalog({ handle(_name, callback) { handler = callback; } }, event => assert.equal(event.sender, sender), async (_, init) => {
        networkSignal = init.signal;
        ready();
        return new Promise((_, reject) => networkSignal.addEventListener('abort', () => reject(networkSignal.reason), { once: true }));
    });
    const pending = handler({ sender }, messageId);
    await started;
    sender.emit('destroyed');
    assert.equal(networkSignal.aborted, true);
    assert.deepEqual(await pending, { error: '模型状态信息更新延迟' });
    assert.equal(sender.listenerCount('destroyed'), 0);
});
