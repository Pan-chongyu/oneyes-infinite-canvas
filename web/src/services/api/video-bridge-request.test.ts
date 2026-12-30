import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { videoModelCatalog } from "@/lib/video-model-catalog";
import type { VideoBridgeMedia } from "./video-bridge-request";
import { fixedVideoRows, videoFeed } from '../../../../test/fixtures/video-catalog-fixture.mjs';
import { parseVideoCatalog, parseVideoParameters } from '../../../../desktop/video-catalog.mjs';
import expandedFixture from '../../../../test/fixtures/video-catalog-expanded.json';
globalThis.localStorage ||= { getItem: () => null } as unknown as Storage;
const { buildVideoBridgeRequest, encodeVideoBridgeRequest, usesVideoBridgeRequest, videoBridgeMediaUrl } = await import('./video-bridge-request');

const empty = (): VideoBridgeMedia => ({ images: [], imageDataUrls: [], videos: [], audios: [] });
const info = (id: string) => videoModelCatalog.find(model => model.id === id)!;
const config = (id: string) => {
    const model = info(id);
    return { videoSeconds: String(model.defaultSeconds), vquality: model.defaultResolution, size: model.ratios.includes("16:9") ? "16:9" : model.ratios[0], videoMode: model.modes[0], videoGenerateAudio: "true", videoWatermark: "false" };
};
const image = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "reference.png", { type: "image/png" });
const imageUrl = "data:image/png;base64,iVBORw0KGgo=";
const video = new File([new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109])], "reference.mp4", { type: "video/mp4" });

test('expanded video models use catalog settings for frames, formats, edit rules and source-only upscale', async () => {
    const { getVideoModelInfo } = await import('@/lib/video-model-info');
    const { minimumVideoModelDefaults } = await import('@/lib/video-model-defaults');
    const { defaultConfig } = await import('@/stores/use-config-store');
    const { useVideoCatalogStore } = await import('@/stores/use-video-catalog-store');
    const catalog = parseVideoCatalog({ ...expandedFixture, generated_at: new Date().toISOString() });
    useVideoCatalogStore.setState({ catalog });
    const configuration = (id: string) => {
        const model = getVideoModelInfo(defaultConfig, id, catalog)!;
        return { model, defaults: minimumVideoModelDefaults(defaultConfig, id) };
    };
    try {
        const upscale = configuration('video-upscale');
        const url = 'http://cdn.example.test/source.mov?signature=temporary';
        const source = { ...empty(), videos: [url] };
        assert.deepEqual(buildVideoBridgeRequest(upscale.model, { ...upscale.defaults, vquality: '4k', videoMode: 'frames' }, upscale.model.id, '', source).body,
            { model: 'video-upscale', video_url: url, resolution: '4k' });
        assert.deepEqual(buildVideoBridgeRequest(upscale.model, upscale.defaults, upscale.model.id, '', { ...source, referenceVideoDurationTotal: 4.2 }).body,
            { model: 'video-upscale', video_url: url, resolution: '1080p', seconds: 5 });
        for (const source of [video, 'file:///clip.mp4', 'https://127.0.0.1/a.mp4', 'https://cdn.example.test/no-file', 'https://cdn.example.test/a.mov?x=' + 'y'.repeat(1024)]) {
            assert.throws(() => buildVideoBridgeRequest(upscale.model, upscale.defaults, upscale.model.id, '', { ...empty(), videos: [source] }), /源视频链接/);
        }
        const legacy = configuration('doubao-seedance-2.0-fast');
        const mp4 = buildVideoBridgeRequest(legacy.model, legacy.defaults, legacy.model.id, 'test', empty());
        assert.equal((mp4.body as Record<string, unknown>).output_format, 'mp4');
        const flash = configuration('doubao-seedance-2.5-flash');
        const frames = buildVideoBridgeRequest(flash.model, { ...flash.defaults, videoOutputFormat: 'mov' },
            flash.model.id, '', { ...empty(), images: [image] }).body as FormData;
        assert.equal(frames.get('ratio'), 'adaptive');
        assert.equal(frames.get('duration'), '-1');
        assert.equal(frames.get('output_format'), 'mov');
        assert.deepEqual(await (frames.get('first_frame') as File).arrayBuffer(), await image.arrayBuffer());
        const edit = buildVideoBridgeRequest(flash.model, { ...flash.defaults, videoMode: 'reference', videoReferenceTask: 'edit' },
            flash.model.id, '', { ...empty(), videos: [video] }).body as FormData;
        assert.equal(edit.get('omni_reference_task_type'), 'edit');
        assert.equal(edit.get('resolution'), '720p');
        assert.throws(() => buildVideoBridgeRequest(flash.model, { ...flash.defaults, videoMode: 'reference', videoReferenceTask: 'edit', videoSeconds: '5' },
            flash.model.id, '', { ...empty(), videos: [video] }), /智能时长/);
        const happywan = configuration('happywan');
        const lastFrame = buildVideoBridgeRequest(happywan.model, { ...happywan.defaults, videoFrameRole: 'last' },
            happywan.model.id, '', { ...empty(), images: [image] }).body as FormData;
        assert.equal(lastFrame.get('first_frame'), null);
        assert.ok(lastFrame.get('last_frame') instanceof File);
        const omni = configuration('gemini-omni-flash-1.2');
        const omniSettings = { ...omni.defaults, videoMode: 'reference', videoSeconds: '5', vquality: '4k' };
        const omniMedia = { ...empty(), videos: [video], referenceVideoDurationTotal: 5 };
        assert.doesNotThrow(() => buildVideoBridgeRequest(omni.model, omniSettings, omni.model.id, '编辑', omniMedia));
        assert.throws(() => buildVideoBridgeRequest(omni.model, omniSettings, omni.model.id, '编辑', { ...omniMedia, referenceVideoDurationTotal: 6 }), /源视频一致/);
        assert.doesNotThrow(() => buildVideoBridgeRequest(omni.model, omniSettings, omni.model.id, '参考生成', { ...omniMedia, images: [image], referenceVideoDurationTotal: 6 }));
        const magi = configuration('magi-2');
        assert.throws(() => buildVideoBridgeRequest(magi.model, magi.defaults, magi.model.id, ' ', empty()), /需要提示词/);
        assert.doesNotThrow(() => buildVideoBridgeRequest(magi.model, magi.defaults, magi.model.id, '视频', empty()));
    } finally { useVideoCatalogStore.setState({ catalog: undefined }); }
});

test('fixed MP4 models keep exact IDs and valid roles without unsupported output or audio fields', async () => {
    const { getVideoModelInfo, videoInputLimits } = await import('@/lib/video-model-info');
    const { videoModelDefaults } = await import('@/lib/video-model-defaults');
    const { defaultConfig } = await import('@/stores/use-config-store');
    const { useVideoCatalogStore } = await import('@/stores/use-video-catalog-store');
    const catalog = parseVideoCatalog(videoFeed(fixedVideoRows()));
    const saved = useVideoCatalogStore.getState().catalog;
    useVideoCatalogStore.setState({ catalog });
    try {
        const [fixed, frames, extension] = catalog.data.map(row => getVideoModelInfo(defaultConfig, row.id, catalog)!);
        assert.deepEqual(fixed.modes, ['reference']);
        assert.deepEqual(frames.modes, ['frames']);
        assert.deepEqual(extension.modes, ['reference', 'frames']);
        const previous = { ...defaultConfig, videoReferenceTask: 'extend_source', videoOutputFormat: 'mov', videoFrameRole: 'last' };
        const settings = { ...videoModelDefaults(previous, fixed.id), videoSeconds: '21', videoGenerateAudio: 'false' };
        assert.equal(settings.videoReferenceTask, undefined);
        assert.equal(settings.videoFrameRole, undefined);
        assert.equal(settings.videoOutputFormat, 'mp4');
        assert.equal(settings.size, '16:9');
        assert.equal(settings.vquality, '1080');
        assert.equal(fixed.audio, 'required');
        assert.equal(fixed.summary, '1080p 4-30s ¥4.84/条');
        const images = ['left', 'right', 'scene'].map(name => new File([image], name + '.png', { type: 'image/png' }));
        const mixed = { ...empty(), images, videos: [video], referenceVideoDurationTotal: 21 };
        for (const id of fixed.aliases) {
            const body = buildVideoBridgeRequest(fixed, settings, id, 'sample', mixed).body as FormData;
            assert.deepEqual([...body.keys()], ['model', 'prompt', 'duration', 'resolution', 'ratio',
                'reference_images', 'reference_images', 'reference_images', 'reference_videos']);
            assert.deepEqual((body.getAll('reference_images') as File[]).map(item => item.name), images.map(item => item.name));
            assert.equal(body.get('model'), id);
            assert.equal(body.get('duration'), '21');
            assert.equal(body.get('resolution'), '1080p');
            assert.equal(body.get('ratio'), '16:9');
        }
        const oldCatalog = structuredClone(catalog);
        const prior = oldCatalog.data.find(row => row.id === fixed.id)!.parameters!;
        delete prior.generate_audio;
        delete prior.reference_constraints;
        const cached = getVideoModelInfo(defaultConfig, fixed.id, oldCatalog)!;
        assert.equal((buildVideoBridgeRequest(cached, settings, fixed.id, 'test', mixed).body as FormData).has('output_format'), false);
        assert.throws(() => buildVideoBridgeRequest(fixed, settings, fixed.id, ' ', mixed), /提示词/);
        assert.throws(() => buildVideoBridgeRequest(frames, settings, frames.id, 'test', mixed), /首尾帧/);
        const frameConfig = videoModelDefaults(defaultConfig, frames.id);
        assert.equal(frameConfig.videoMode, 'frames');
        assert.throws(() => buildVideoBridgeRequest(frames, frameConfig, frames.id, 'test', mixed), /仅支持.*首尾帧/);
        const framed = buildVideoBridgeRequest(frames, frameConfig, frames.id, 'test', { ...empty(), images: images.slice(0, 2) }).body as FormData;
        assert.deepEqual([...framed.keys()].slice(-2), ['first_frame', 'last_frame']);
        const ref = videoModelDefaults(previous, extension.id);
        assert.equal(ref.videoMode, 'reference');
        assert.equal(ref.videoReferenceTask, 'reference');
        const extend = { ...ref, videoReferenceTask: 'extend_source' };
        assert.equal(videoInputLimits(extension, extend).videos, extension.referenceLimits.videos! + 1);
        assert.throws(() => buildVideoBridgeRequest(extension, extend, extension.id, '', empty()), /续写需要原片/);
        const clip = 'https://example.test/clip.mp4';
        const urlOnly = buildVideoBridgeRequest(extension, extend, extension.id, '', { ...empty(), videos: [clip] });
        assert.deepEqual(urlOnly.body, { model: extension.id, prompt: '', duration: 5, resolution: '1080p', ratio: '16:9', extend_video_url: clip });
        const files = buildVideoBridgeRequest(extension, extend, extension.id, '', { ...mixed, videos: [video, video] }).body as FormData;
        assert.equal(files.getAll('extend_video_url').length, 1);
        assert.equal(files.getAll('reference_videos').length, 1);
        assert.equal(files.getAll('reference_images').length, 3);
        assert.equal(files.has('omni_reference_task_type'), false);
        assert.equal(files.has('output_format'), false);
        assert.equal(files.has('generate_audio'), false);
        const normal = buildVideoBridgeRequest(extension, ref, extension.id, 'test', mixed).body as FormData;
        assert.equal(normal.has('extend_video_url'), false);
        assert.equal(normal.has('omni_reference_task_type'), false);
    } finally { useVideoCatalogStore.setState({ catalog: saved }); }
});

test('flat per-kind limits survive a cached reparse, intersect nested rules and reject contradictory metadata', () => {
    const feed = videoFeed(fixedVideoRows());
    const parsed = parseVideoCatalog(feed);
    const params = parsed.data[0].parameters!;
    assert.deepEqual(parseVideoCatalog(parsed).data[0].parameters, params);
    assert.deepEqual(params.reference_constraints?.image, { allowed_mime_types: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
        min_width: 300, min_height: 300, min_aspect_ratio: 0.4 });
    assert.deepEqual(params.reference_constraints?.video, { allowed_mime_types: ['video/mp4', 'video/quicktime'], min_duration_seconds: 2 });
    assert.deepEqual(params.reference_constraints?.audio?.allowed_mime_types, ['audio/mpeg', 'audio/wav', 'audio/mp4', 'audio/aac']);
    const narrower = parseVideoParameters({ ...params, reference_image_min_width: 250, reference_image_formats: ['png'] });
    assert.equal(narrower?.reference_constraints?.image?.min_width, 300);
    assert.deepEqual(narrower?.reference_constraints?.image?.allowed_mime_types, ['image/png']);
    for (const patch of [
        { reference_video_formats: ['webm'] }, { reference_image_min_aspect_ratio: 0 },
        { reference_image_min_width: 1.3 }, { reference_audio_min_seconds: -1 },
        { extend_video_min_seconds: 10, extend_video_max_seconds: 5 }, { generate_audio: 'true' },
        { reference_constraints: { image: { max_height: 240 } }, reference_image_min_height: 300 },
    ]) assert.throws(() => parseVideoParameters({ ...params, ...patch }), /模型参数/);
});

test("all 28 audited bridge models use provider-specific requests", () => {
    assert.equal(videoModelCatalog.filter(usesVideoBridgeRequest).length, 28);
    for (const model of videoModelCatalog.filter(model => /^(?:grok-|kling-)/.test(model.id))) assert.equal(usesVideoBridgeRequest(model), true, model.id);
});

test("Zhiying uses supported field names and sends each image once without frame or generic toggle fields", () => {
    const model = info("sd-2.5-fullblood");
    const request = buildVideoBridgeRequest(model, { ...config(model.id), videoMode: "reference" }, model.id, "offline fixture", { ...empty(), images: [image] });
    assert.ok(request.body instanceof FormData);
    assert.deepEqual(Array.from(request.body.keys()), ["model", "prompt", "resolution", "duration", "aspect_ratio", "reference_images"]);
    assert.equal(request.body.getAll("reference_images").length, 1);
    assert.equal(request.body.get("resolution"), "720p");
    assert.equal(request.contentType, undefined, "the transport must generate its multipart boundary");
});

test('discount requests preserve exact priced aliases and upload reference bytes only as multipart files', async () => {
    for (const model of videoModelCatalog.filter(model => model.id.includes('-discount'))) {
        for (const id of [model.id, ...model.aliases]) {
            const request = buildVideoBridgeRequest(model, { ...config(model.id), videoSeconds: '4' }, id, 'fixture', { ...empty(), images: [image, image] });
            assert.ok(request.body instanceof FormData);
            assert.deepEqual([...request.body.keys()], ['model', 'prompt', 'resolution', 'duration', 'aspect_ratio', 'reference_images', 'reference_images']);
            assert.equal(request.body.get('model'), id);
            assert.equal(request.body.get('resolution'), '720p'); assert.equal(request.body.get('duration'), '4');
            for (const part of request.body.getAll('reference_images') as File[]) {
                assert.equal(part.type, image.type); assert.equal(part.name, image.name);
                assert.deepEqual(await part.arrayBuffer(), await image.arrayBuffer());
            }
        }
        for (const seconds of ['3', String(model.duration.max + 1)]) assert.throws(() => buildVideoBridgeRequest(model, { ...config(model.id), videoSeconds: seconds }, model.id, 'fixture', empty()), /支持.*秒/);
        assert.throws(() => buildVideoBridgeRequest(model, config(model.id), model.id, 'fixture', { ...empty(), audios: ['https://fixture.invalid/ref.mp3'] }), /最多支持 0.*音频/);
    }
});

test("Zhiying older video models require actual reference duration; the four probed models do not invent it", () => {
    const old = info("sd-2.5-fullblood");
    assert.throws(() => buildVideoBridgeRequest(old, config(old.id), old.id, "fixture", { ...empty(), videos: [video] }), /实际总时长/);
    const request = buildVideoBridgeRequest(old, config(old.id), old.id, "fixture", { ...empty(), videos: [video], referenceVideoDurationTotal: 2.75 });
    assert.equal((request.body as FormData).get("reference_video_duration_total"), "2.75");
    for (const id of ["sd-2.5-fullblood-line3", "seedance-2.0-official", "seedance-2.0-fast-official", "seedance-2.5-official"]) {
        const body = buildVideoBridgeRequest(info(id), config(id), id, "fixture", { ...empty(), videos: [video] }).body as FormData;
        assert.equal(body.get("reference_video_duration_total"), null, id);
    }
});

test("Wan and Seedance keep media roles separate and preserve selected duration and resolution", () => {
    const wan = info("wan3.0-video");
    const media = { ...empty(), imageDataUrls: [imageUrl], videos: ["https://cdn.example.com/reference.mp4"], audios: ["https://cdn.example.com/reference.wav"] };
    const request = buildVideoBridgeRequest(wan, { ...config(wan.id), videoSeconds: "2", vquality: "1080", videoMode: "reference" }, wan.id, "fixture", media);
    assert.deepEqual(request.body, { model: wan.id, prompt: "fixture", resolution: "1080p", duration: 2, ratio: "16:9", watermark: false, reference_images: [imageUrl], reference_videos: media.videos, reference_audios: media.audios });
    assert.throws(() => buildVideoBridgeRequest(wan, { ...config(wan.id), videoMode: "frames" }, wan.id, "fixture", media), /不能混用参考视频或音频/);
    const seedance = info("doubao-seedance-2.0");
    const seedanceRequest = buildVideoBridgeRequest(seedance, { ...config(seedance.id), vquality: "4k", videoMode: "reference" }, seedance.id, "fixture", media);
    assert.equal((seedanceRequest.body as Record<string, unknown>).resolution, "4k");
    assert.equal((seedanceRequest.body as Record<string, unknown>).generate_audio, true);
});

test("MiniMax uses explicit metadata reference fields and never an unsupported audio toggle", () => {
    const model = info("minimax-h3");
    const request = buildVideoBridgeRequest(model, { ...config(model.id), vquality: "2K", videoMode: "reference" }, model.id, "fixture", { ...empty(), imageDataUrls: [imageUrl], audios: ["data:audio/wav;base64,AAAA"] });
    assert.deepEqual(request.body, { model: model.id, prompt: "fixture", resolution: "2k", duration: 5, ratio: "16:9", metadata: { referenceImages: [imageUrl], referenceAudios: ["data:audio/wav;base64,AAAA"] } });
    assert.throws(() => buildVideoBridgeRequest(model, { ...config(model.id), vquality: "1080", videoMode: "frames" }, model.id, "fixture", { ...empty(), imageDataUrls: [imageUrl] }), /首尾帧仅支持 768p/);
});

test("Google uses native image mode/video fields and does not silently choose edit or extend", () => {
    const veo = info("veo-3.1");
    assert.throws(() => buildVideoBridgeRequest(veo, { ...config(veo.id), videoSeconds: "4", videoMode: "reference" }, veo.id, "fixture", { ...empty(), imageDataUrls: [imageUrl] }), /固定 8 秒/);
    const gemini = info("gemini-omni-flash-1.2");
    assert.throws(() => buildVideoBridgeRequest(gemini, { ...config(gemini.id), videoMode: "reference" }, gemini.id, "fixture", { ...empty(), videos: ["https://cdn.example.com/reference.mp4"] }), /不自动切换编辑方式/);
    const request = buildVideoBridgeRequest(gemini, { ...config(gemini.id), videoMode: "reference", videoSeconds: "3" }, gemini.id, "fixture", { ...empty(), imageDataUrls: [imageUrl], videos: ["https://cdn.example.com/reference.mp4"] });
    assert.deepEqual(request.body, { model: gemini.id, prompt: "fixture", resolution: "720p", duration: 3, ratio: "16:9", images: [imageUrl], metadata: { video_mode: "reference" }, videos: ["https://cdn.example.com/reference.mp4"] });
    assert.throws(() => buildVideoBridgeRequest(veo, config(veo.id), veo.id, "fixture", { ...empty(), imageDataUrls: ["data:image/webp;base64,AAAA"] }), /仅接受 PNG \/ JPEG/);
});

test('Veo Fast new capabilities keep exact request IDs in JSON and binary reference requests', () => {
    const model = info('veo-3.1-fast'), id = model.aliases[0];
    for (const vquality of ['720', '1080', '4k']) for (const videoSeconds of ['4', '6', '8']) {
        const selected = { ...config(model.id), vquality, videoSeconds, videoMode: 'frames' };
        const before = JSON.stringify(selected);
        const request = buildVideoBridgeRequest(model, selected, id, 'fixture', empty());
        assert.equal((request.body as Record<string, unknown>).model, id);
        assert.equal((request.body as Record<string, unknown>).duration, Number(videoSeconds));
        assert.equal(JSON.stringify(selected), before);
    }
    for (const imageDataUrls of [[imageUrl], []]) {
        const images = imageDataUrls.length ? [] : [new File(['original'], 'ref.png', { type: 'image/png' })];
        assert.throws(() => buildVideoBridgeRequest(model, { ...config(model.id), videoMode: 'reference', videoSeconds: '6' }, id, 'fixture', { ...empty(), images, imageDataUrls }), /固定.*8 秒/);
        const valid = buildVideoBridgeRequest(model, { ...config(model.id), vquality: '4k', videoMode: 'reference', videoSeconds: '8' }, id, 'fixture', { ...empty(), images, imageDataUrls });
        assert.equal(valid.body instanceof FormData ? valid.body.get('model') : valid.body.model, id);
    }
});

test("reference videos are never disguised as inline files or credential-bearing URLs", () => {
    for (const value of [undefined, "blob:local-video", "data:video/mp4;base64,AAAA", "file:///clip.mp4", "http://cdn.example/clip.mp4", "https://user:secret@cdn.example/clip.mp4"]) assert.throws(() => videoBridgeMediaUrl(value, "视频"), /公开 HTTPS/);
    assert.equal(videoBridgeMediaUrl("https://cdn.example/clip.mp4?signature=fixture", "视频"), "https://cdn.example/clip.mp4?signature=fixture");
});

test('Grok bridge accepts normalized local images alongside public URLs without accepting local videos or audio', () => {
    for (const id of ['grok-imagine-video', 'grok-imagine-video-1.5']) {
        const model = info(id), inline = 'data:image/webp;base64,UklGRg==';
        for (const requestId of [model.id, ...model.aliases]) {
            const frame = buildVideoBridgeRequest(model, config(id), requestId, 'fixture', { ...empty(), imageDataUrls: [inline] });
            assert.equal((frame.body as Record<string, unknown>).image, inline);
            const mixed = buildVideoBridgeRequest(model, { ...config(id), videoMode: 'reference' }, requestId, 'fixture', { ...empty(), images: [image], imageDataUrls: ['https://cdn.example.com/first.png', inline] });
            assert.deepEqual((mixed.body as Record<string, unknown>).reference_images, ['https://cdn.example.com/first.png', inline]);
            assert.throws(() => buildVideoBridgeRequest(model, { ...config(id), videoMode: 'reference' }, requestId, 'fixture', { ...empty(), images: [image], imageDataUrls: Array(15).fill(inline) }), /最多支持 14.*图片/);
            for (const value of ['data:video/mp4;base64,AAAA', 'file:///local.png', 'blob:local-image', 'http://cdn.example/ref.png', 'https://user:secret@cdn.example/ref.png']) assert.throws(() => buildVideoBridgeRequest(model, config(id), requestId, 'fixture', { ...empty(), imageDataUrls: [value] }), /公开 HTTPS/);
        }
    }
});

test("verified request fixtures pass the actual deployed bridge normalizers when supplied", { skip: !process.env.ONEYES_BRIDGE_TEST_DIRECTORY }, async () => {
    const dir = process.env.ONEYES_BRIDGE_TEST_DIRECTORY!;
    const bridge88 = (await import(pathToFileURL(`${dir}/88api-request.mjs`).href)).default;
    const bridgeZY = (await import(pathToFileURL(`${dir}/zhiying-request.mjs`).href)).default;
    for (const model of videoModelCatalog.filter(usesVideoBridgeRequest)) {
        const fixtureMedia = model.id === "kling-3.0-motion-control" ? { ...empty(), imageDataUrls: [imageUrl], videos: ["https://cdn.example.com/motion.mp4"], referenceVideoDurationTotal: 5 }
            : model.id === 'grok-imagine-video-1.5' ? { ...empty(), imageDataUrls: ['https://cdn.example.com/image.png'] } : empty();
        const request = buildVideoBridgeRequest(model, config(model.id), model.id, "offline fixture", fixtureMedia);
        const http = new Request("https://fixture.invalid", { method: "POST", body: request.body instanceof FormData ? request.body : JSON.stringify(request.body), headers: request.contentType ? { "Content-Type": request.contentType } : undefined });
        const body = Buffer.from(await http.arrayBuffer());
        const adapter = model.provider === "zhiying" ? bridgeZY : bridge88;
        assert.doesNotThrow(() => adapter.normalizeCreateBody({ requestBuffer: body }, http.headers.get("Content-Type")), model.id);
    }
    for (const id of ["sd-2.5-fullblood", "sd-2.5-fullblood-line3"]) {
        const request = buildVideoBridgeRequest(info(id), config(id), id, "offline fixture", { ...empty(), images: [image], videos: [video], referenceVideoDurationTotal: 3 });
        const http = new Request("https://fixture.invalid", { method: "POST", body: request.body as FormData });
        const plan = bridgeZY.normalizeCreateBody({ requestBuffer: Buffer.from(await http.arrayBuffer()) }, http.headers.get("Content-Type"));
        assert.equal(plan.pendingFiles.length, 2);
        assert.equal(plan.payload.reference_images.length, 1);
        assert.equal(plan.payload.reference_videos.length, 1);
    }
    for (const model of videoModelCatalog.filter(model => model.id.includes('-discount'))) {
        const encoded = await encodeVideoBridgeRequest(buildVideoBridgeRequest(model, config(model.id), model.aliases[0], 'offline image fixture', { ...empty(), images: [image, image] }), model);
        const plan = bridgeZY.normalizeCreateBody({ requestBuffer: Buffer.from(await encoded.body.arrayBuffer()) }, encoded.contentType);
        assert.equal(plan.model, model.id); assert.equal(plan.pendingFiles.length, 2); assert.equal(plan.payload.reference_images.length, 2);
        for (const file of plan.pendingFiles) assert.deepEqual(file.bytes, Buffer.from(await image.arrayBuffer()));
    }
    for (const id of ["wan3.0-video", "wan3.0-video-prime", "doubao-seedance-2.0", "doubao-seedance-2.5", "minimax-h3", "veo-3.1", "veo-3.1-fast", "gemini-omni-flash-1.1", "gemini-omni-flash-1.2"]) {
        const model = info(id);
        for (const mode of ["frames", "reference"] as const) {
            const selected = { ...config(id), videoMode: mode, size: id === "doubao-seedance-2.5" && mode === "frames" ? "auto" : "16:9" };
            const request = buildVideoBridgeRequest(model, selected, id, "offline image fixture", { ...empty(), imageDataUrls: [imageUrl] });
            const plan = bridge88.normalizeCreateBody({ requestBuffer: Buffer.from(JSON.stringify(request.body)) }, "application/json");
            const sent = JSON.parse((plan.body || Buffer.from(JSON.stringify(request.body))).toString());
            assert.equal(sent.model, id);
            assert.equal(sent.duration, model.defaultSeconds);
            if (id.startsWith("wan")) assert.equal(sent.media.length, 1);
            if (id.startsWith("doubao")) assert.ok(mode === "frames" ? sent.metadata.firstFrame === imageUrl : sent.images[0] === imageUrl);
        }
    }
    for (const id of ["wan3.0-video", "doubao-seedance-2.0", "doubao-seedance-2.5", "gemini-omni-flash-1.1", "gemini-omni-flash-1.2"]) {
        const model = info(id);
        const request = buildVideoBridgeRequest(model, { ...config(id), videoMode: "reference" }, id, "offline reference fixture", { ...empty(), imageDataUrls: [imageUrl], videos: ["https://cdn.example.com/reference.mp4"] });
        assert.doesNotThrow(() => bridge88.normalizeCreateBody({ requestBuffer: Buffer.from(JSON.stringify(request.body)) }, "application/json"), `${id} reference video`);
    }
    for (const id of ['wan3.0-video', 'wan3.0-video-prime', 'veo-3.1', 'veo-3.1-fast', 'gemini-omni-flash-1.1', 'gemini-omni-flash-1.2']) for (const mode of ['frames', 'reference'] as const) {
        const model = info(id), selected = { ...config(id), videoMode: mode, ...(id === 'veo-3.1' ? { videoSeconds: '8' } : {}) };
        const request = await encodeVideoBridgeRequest(buildVideoBridgeRequest(model, selected, id, 'binary fixture', { ...empty(), images: [image, image] }), model);
        const bytes = Buffer.from(await request.body.arrayBuffer());
        const plan = bridge88.normalizeCreateBody({ requestBuffer: bytes }, request.contentType);
        assert.ok(plan); assert.ok(!bytes.includes(Buffer.from('data:image/')));
    }
});

test('bridge counts exact 128 MiB serialized binary bytes including boundary and UTF-8', async () => {
    const model = info('seedance-2.0-official'), unit = 1024 * 1024;
    const request = (first: number, second: number) => buildVideoBridgeRequest(model, config(model.id), model.id, '中文🎬', { ...empty(), videos: [new File([new Uint8Array(first)], 'a.mp4'), new File([new Uint8Array(second)], 'b.mp4')] });
    const overhead = (await new Response(request(0, 0).body as FormData).blob()).size;
    const accepted = await encodeVideoBridgeRequest(request(64 * unit, 64 * unit - overhead), model);
    assert.equal(accepted.body.size, 128 * unit); assert.match(accepted.contentType, /multipart\/form-data; boundary=/);
    await assert.rejects(encodeVideoBridgeRequest(request(64 * unit, 64 * unit - overhead + 1), model), /超过 128 MiB/);
});

test('multipart sums only text UTF-8 bytes and never counts binary media as inline text', async () => {
    const form = new FormData(), max = 32 * 1024 * 1024;
    form.append('one', '中'.repeat(Math.floor(max / 3))); form.append('two', 'x'.repeat(max % 3));
    form.append('reference_videos', new File([new Uint8Array(33 * 1024 * 1024)], 'clip.mp4'));
    await encodeVideoBridgeRequest({ body: form }, info('seedance-2.0-official'));
    form.append('extra', 'x'); await assert.rejects(encodeVideoBridgeRequest({ body: form }, info('seedance-2.0-official')), /普通文本字段合计超过 32 MiB/);
});

test('per-model file limits and live catalog values remain independent of the 128 MiB envelope', () => {
    const file = (size: number) => new File([new Uint8Array(size)], 'fixture.png', { type: 'image/png' });
    for (const id of ['seedance-2.0-official', 'seedance-2.0-fast-official', 'seedance-2.5-official', 'sd-2.5-fullblood-line3', 'wan3.0-video', ...videoModelCatalog.filter(model => model.id.includes('-discount')).map(model => model.id)]) {
        const max = (id.includes('-discount') ? 30 : id.startsWith('seedance') ? 16 : id.startsWith('sd-') ? 32 : 20) * 1024 * 1024;
        const model = info(id), selected = { ...config(id), videoMode: 'reference' };
        buildVideoBridgeRequest(model, selected, id, 'fixture', { ...empty(), images: [file(max)] });
        assert.throws(() => buildVideoBridgeRequest(model, selected, id, 'fixture', { ...empty(), images: [file(max + 1)] }), /单文件限制/);
    }
    const model = { ...info('seedance-2.0-official'), referenceFileMaxBytes: { image: 12, video: 20, audio: 22 } };
    assert.throws(() => buildVideoBridgeRequest(model, config(model.id), model.id, 'fixture', { ...empty(), images: [file(13)] }), /12 字节/);
    buildVideoBridgeRequest(model, config(model.id), model.id, 'fixture', { ...empty(), images: [file(12)] });
});

test('file-ID models accept local multipart and uploaded IDs with independent zero, unknown and explicit single-file limits', () => {
    const feed = parseVideoCatalog(videoFeed());
    const source = feed.data.find(row => row.id === 'fast-video-magi2')!;
    const parameters = { ...source.parameters!, audio_requires_image: true, reference_limits: { ...source.parameters!.reference_limits, total: 4 } };
    const model = { ...info('seedance-2.0-official'), id: source.id, parameters, resolutions: ['1080'], ratios: parameters.aspect_ratios,
        referenceLimits: parameters.reference_limits, referenceFileMaxBytes: parameters.reference_file_max_bytes, promptMin: parameters.prompt_min, promptMax: parameters.prompt_max };
    const selected = { ...config('seedance-2.0-official'), videoMode: 'reference', videoSeconds: '4', vquality: '1080', size: '16:9' };
    const prompt = 'test camera motion';
    const videoId = 'file_0123456789abcdefghij', audioId = 'file_abcdefghij0123456789';
    const inputs = { ...empty(), bridgeImages: [image], videos: [videoId], audios: [audioId], referenceVideoDurationTotal: 2.5 };
    const request = buildVideoBridgeRequest(model, selected, source.id, prompt, inputs);
    assert.ok(request.body instanceof FormData);
    assert.ok(request.body.get('reference_images') instanceof File);
    assert.equal(request.body.get('reference_videos'), videoId);
    assert.equal(request.body.get('reference_audios'), audioId);
    assert.throws(() => buildVideoBridgeRequest(model, selected, source.id, prompt, { ...inputs, bridgeImages: [] }), /参考音频.*参考图片/);
    assert.throws(() => buildVideoBridgeRequest(model, selected, source.id, prompt, { ...inputs, bridgeImages: Array(3).fill(image) }), /合计最多 4/);
    assert.throws(() => buildVideoBridgeRequest(model, selected, source.id, prompt, { ...inputs, videos: ['C:\\private\\video.mp4'] }), /本地文件或已上传/);
    class OversizedVideo extends File { get size() { return 104857601; } }
    const oversized = { ...inputs, videos: [new OversizedVideo([], 'large.mp4')] };
    assert.throws(() => buildVideoBridgeRequest(model, selected, source.id, prompt, oversized), /104857600 字节/);
    assert.throws(() => buildVideoBridgeRequest({ ...model, referenceFileMaxBytes: {}, parameters: { ...parameters, reference_file_max_bytes: { video: 0 } } }, selected, source.id, prompt, inputs), /最多支持 0 个参考视频/);
});

test('Wan and Google send local images as binary parts, preserve bytes/order and never add Base64 copies', async () => {
    for (const id of ['wan3.0-video', 'veo-3.1', 'gemini-omni-flash-1.1']) for (const mode of ['frames', 'reference']) {
        const selected = { ...config(id), videoMode: mode, videoSeconds: id === 'veo-3.1' ? '8' : config(id).videoSeconds };
        const body = buildVideoBridgeRequest(info(id), selected, id, 'fixture', { ...empty(), images: [image, image] }).body as FormData;
        const files = [...body.entries()].filter(([, value]) => value instanceof File);
        assert.deepEqual(files.map(([key]) => key), mode === 'frames' ? ['first_frame', 'last_frame'] : [id.startsWith('wan') ? 'reference_images' : 'images', id.startsWith('wan') ? 'reference_images' : 'images']);
        for (const [, file] of files) assert.deepEqual(await (file as File).arrayBuffer(), await image.arrayBuffer());
        assert.ok([...body.values()].every(value => typeof value !== 'string' || !value.includes('data:image/')));
        if (mode === 'frames') assert.throws(() => buildVideoBridgeRequest(info(id), selected, id, 'fixture', { ...empty(), images: [image], videos: ['https://cdn.example/video.mp4'] }), /不能.*混用/);
    }
});

test('MiniMax aggregates only encoded inline media at the exact decimal limit', async () => {
    const request = (extra: number) => ({ body: { model: 'minimax-h3', metadata: { referenceImages: ['data:image/png;base64,' + 'A'.repeat(16_000_000)], referenceAudios: ['data:audio/wav;base64,' + 'A'.repeat(16_000_000 + extra)] } }, contentType: 'application/json' });
    await encodeVideoBridgeRequest(request(0), info('minimax-h3'));
    await assert.rejects(encodeVideoBridgeRequest(request(1), info('minimax-h3')), /32,000,000 字节/);
});

test('Omni duration and material limits reject invalid combinations without rewriting selections', () => {
    for (const [id, max] of [['gemini-omni-flash-1.1', 10], ['gemini-omni-flash-1.2', 15]] as const) {
        for (const seconds of [3, max]) assert.equal((buildVideoBridgeRequest(info(id), { ...config(id), videoSeconds: String(seconds) }, id, 'fixture', empty()).body as Record<string, unknown>).duration, seconds);
        for (const seconds of [2, max + 1, 5.5]) assert.throws(() => buildVideoBridgeRequest(info(id), { ...config(id), videoSeconds: String(seconds) }, id, 'fixture', empty()), /支持.*秒/);
        const selected = { ...config(id), videoMode: 'reference' };
        assert.throws(() => buildVideoBridgeRequest(info(id), selected, id, 'fixture', { ...empty(), imageDataUrls: Array(11).fill(imageUrl) }), /最多支持 10.*图片/);
        assert.equal(selected.videoMode, 'reference');
    }
});
