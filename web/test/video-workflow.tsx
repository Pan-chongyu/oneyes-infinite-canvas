import React from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/i18n";
import "@/styles/globals.css";
import CanvasProject from "@/pages/canvas/project";
import type { VideoMaterialFeedback } from '../../desktop/video-diagnostics.mjs';
import { defaultConfig, GROK_VIDEO_CHANNEL_ID, useConfigStore } from "@/stores/use-config-store";
import { flushCanvasStorage, readSavedCanvasProjects, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { getAntThemeConfig } from "@/lib/app-theme";
import { VideoRecovery } from '@/components/layout/video-recovery';
import { refreshVideoRecovery, useVideoRecoveryStore } from '@/services/video-recovery';
import { createCanvasNode, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { createVideoNodeWorkflow } from "@/lib/canvas/video-node-workflow";
import { buildNodeGenerationContext, buildNodeResponseMessages, prepareNodeTextContext } from "@/components/canvas/canvas-node-generation";
import { uploadMediaFile, getMediaBlob, setMediaBlob } from "@/services/file-storage";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { getImageBlob, setImageBlob } from '@/services/image-storage';
import { materialSnapshot, inspectVideoReferences, type VideoReferenceSet, VideoReferenceCheckError } from '@/services/api/video-reference-check';
import { createVideoGenerationTask } from '@/services/api/video';
import { initializeDesktopTransport } from '@/services/api/desktop-transport';
import { fetchModelCatalogEntries } from '@/services/api/model-catalog';
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { parseVideoCatalog } from '../../desktop/video-catalog.mjs';
import { availableVideo, fixedVideoRows, videoFeed } from '../../test/fixtures/video-catalog-fixture.mjs';
import catalogFixture from '../../test/fixtures/video-catalog-auto-sync.json';
import expandedFixture from '../../test/fixtures/video-catalog-expanded.json';

initializeDesktopTransport();
await useConfigStore.persist.rehydrate();
await useCanvasStore.persist.rehydrate();
useConfigStore.setState({ config: { ...defaultConfig, textModel: "default::gpt-5.4", videoModel: "default::grok-imagine-video", channels: [{ ...defaultConfig.channels[0], apiKey: "fixture-key", models: [{ name: "gpt-5.4", capability: "text" }, { name: "grok-imagine-video", capability: "video" }] }, { ...defaultConfig.channels[0], id: 'old-channel', apiKey: 'original-recovery-key', models: [{ name: 'seedance-2.0', capability: 'video', unavailable: true }] }] } });
let projectId = localStorage.getItem("video-workflow-project");
if (!projectId) {
    const file = await uploadMediaFile(await (await fetch("/sample.mp4")).blob(), "video");
    const source = createCanvasNode(CanvasNodeType.Video, { x: 300, y: 300 }, { ...videoMetadata(file), prompt: "雨夜的城市，车辆缓慢驶过，镜头推进", model: "default::grok-imagine-video", size: "16:9", seconds: "5", vquality: "1080p", generateAudio: "true", watermark: "false", videoMode: "auto" });
    source.id = "source-video";
    projectId = useCanvasStore.getState().createProject("视频工作流回归");
    useCanvasStore.getState().updateProject(projectId, { nodes: [source], viewport: { x: 0, y: 0, k: 0.5 } });
    localStorage.setItem("video-workflow-project", projectId);
}
const state = () => useCanvasStore.getState().projects.find(project => project.id === projectId)!;
const originalFetch = window.fetch.bind(window);
const calls: unknown[] = [], errors: string[] = [];
let mode = "success";
window.addEventListener("error", event => errors.push(event.message));
window.addEventListener("unhandledrejection", event => errors.push(String(event.reason)));
window.fetch = async (input, options) => {
    if (String(input).includes("/responses")) {
        calls.push(JSON.parse(String(options?.body)));
        if (mode === "error") return Response.json({ error: { message: "fixture vision unsupported" } }, { status: 400 });
        if (mode === "hold") return new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true }));
        return new Response('data: {"type":"response.output_text.delta","delta":"雨夜城市，镜头缓慢推进，车辆驶过，冷色电影光影。"}\n\ndata: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } });
    }
    if (/^https?:/.test(String(input))) throw Error("External requests disabled in fixture");
    return originalFetch(input, options);
};

const materialId = 'fast-video-magi2';
const materialModel = GROK_VIDEO_CHANNEL_ID + "::" + materialId;
const otherId = 'fixture-audio-reference';
const fixtureImageKey = 'image:reference-pending';
const uploadedId = 'file_synthetic_verified_id_1';
let fixtureImage: Blob;
async function setupMaterials() {
    const image = document.createElement('canvas');
    image.width = 20; image.height = 12;
    image.getContext('2d')!.fillRect(0, 0, 20, 12);
    fixtureImage = await new Promise<Blob>(resolve => image.toBlob(value => resolve(value!), 'image/png'));
    const deployed = catalogFixture.data.find(row => row.id === materialId)!.parameters!;
    const rules = { ...deployed, reference_limits: { images: 2, videos: 1, audios: 1, total: 4 },
        reference_file_max_bytes: { image: 128 * 1024, video: 128 * 1024, audio: 48 * 1024 },
        reference_constraints: { image: { min_width: 16 }, video: { min_duration_seconds: 3 }, audio: { max_duration_seconds: 0.5 } } };
    const feed = parseVideoCatalog(videoFeed([
        availableVideo(materialId, { parameters: rules }),
        availableVideo(otherId, { parameters: { ...rules, audio_requires_image: true, reference_constraints: {} } }),
        availableVideo('happywan', { parameters: expandedFixture.data.find(item => item.id === 'happywan')!.parameters }),
        ...fixedVideoRows(),
    ]));
    useVideoCatalogStore.setState({ catalog: feed });
    const channel = { ...defaultConfig.channels[0], id: GROK_VIDEO_CHANNEL_ID, apiKey: 'synthetic-fixture-key', models: [
        { name: materialId, capability: 'video' as const }, { name: otherId, capability: 'video' as const },
        { name: 'happywan', capability: 'video' as const },
        ...fixedVideoRows().map(({ id }) => ({ name: id, capability: 'video' as const })),
    ] };
    const config = { ...useConfigStore.getState().config, model: materialModel, videoModel: materialModel,
        vquality: '1080', videoSeconds: '5', videoMode: 'reference', size: '16:9', channels: [...useConfigStore.getState().config.channels.filter(value => value.id !== channel.id), channel] };
    useConfigStore.setState({ config });
    await fetchModelCatalogEntries(channel, true);
    useModelCatalogStore.setState(state => ({ discoveryVersion: state.discoveryVersion + 1 }));
    return config;
}
async function pngFixture(width: number, height: number, color: string) {
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const paint = canvas.getContext('2d')!;
    paint.fillStyle = color; paint.fillRect(0, 0, width, height);
    return new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
}

async function seedFixedVideo() {
    const nodes = [], hashes: string[] = [];
    for (const [index, color] of ['#d21', '#58e', '#fb1'].entries()) {
        const storageKey = 'image:fixed-' + index;
        const blob = await pngFixture(480, 360, color);
        const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        hashes.push(Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join(''));
        const content = await setImageBlob(storageKey, blob);
        nodes.push({ ...createCanvasNode(CanvasNodeType.Image, { x: 60, y: 40 + index * 275 },
            { content, storageKey, mimeType: 'image/png' }), id: 'fixed-' + index, title: 'test-' + index + '.png' });
    }
    const storageKey = 'video:fixed-motion';
    const content = await setMediaBlob(storageKey, await (await originalFetch('/motion.mp4')).blob());
    nodes.push({ ...createCanvasNode(CanvasNodeType.Video, { x: 400, y: 650 }, { content, storageKey, mimeType: 'video/mp4' }),
        id: 'fixed-motion', title: 'motion.mp4' });
    const node = createCanvasNode(CanvasNodeType.Config, { x: 700, y: 200 }, {
        generationMode: 'video', model: GROK_VIDEO_CHANNEL_ID + '::magi-2-1080p',
        composerContent: '离线测试 ' + nodes.map(item => '@[node:' + item.id + ']').join(' '),
        vquality: '1080', seconds: '21', size: '16:9', videoMode: 'reference', generateAudio: 'false',
    });
    node.id = 'fixed-config';
    useCanvasStore.getState().updateProject(projectId!, { nodes: [...nodes, node], viewport: { x: 0, y: 0, k: .8 },
        connections: [...nodes].reverse().map(item => ({ id: 'link-' + item.id, fromNodeId: item.id, toNodeId: node.id })) });
    await flushCanvasStorage();
    return hashes;
}

async function fixedMaterialChecks() {
    const base = useConfigStore.getState().config;
    const config = { ...base, model: GROK_VIDEO_CHANNEL_ID + '::fixture-fixed-extension', videoMode: 'reference' };
    const urls: string[] = [];
    const url = (blob: Blob) => { const value = URL.createObjectURL(blob); urls.push(value); return value; };
    try {
        const film = await (await originalFetch('/motion.mp4')).blob();
        const audio = await (await originalFetch('/sample.wav')).blob();
        const media: VideoReferenceSet = {
            referenceImages: [
                { id: 'narrow', name: 'narrow.png', type: 'image/png', dataUrl: url(await pngFixture(300, 800, '#321')) },
                { id: 'exact', name: 'exact.png', type: 'image/png', dataUrl: url(await pngFixture(300, 750, '#246')) },
                { id: 'small', name: 'small.png', type: 'image/png', dataUrl: url(await pngFixture(299, 280, '#852')) },
            ],
            referenceVideos: ['one', 'two'].map(id => ({ id, name: id + '.mp4', type: 'video/mp4', url: url(film) })),
            referenceAudios: [{ id: 'short', name: 'short.wav', type: 'audio/wav', url: url(audio) }],
        };
        const check = async (videoReferenceTask: string) => {
            const snapshot = materialSnapshot({ ...config, videoReferenceTask }, media);
            const result = await inspectVideoReferences(snapshot);
            return Object.fromEntries(result.checks.map(item => [item.material.source.id, item.issues.map(issue => issue.text)]));
        };
        return { ordinary: await check('reference'), extend: await check('extend_source') };
    } finally { urls.forEach(value => URL.revokeObjectURL(value)); }
}

async function seedMaterialCanvas() {
    await setupMaterials();
    const invalids = [
        [CanvasNodeType.Image, 'material-wrong', '分镜图.jpg', new Blob([fixtureImage], { type: 'image/jpeg' }), 'image/jpeg', 'image:reference-wrong'],
        [CanvasNodeType.Image, 'material-damaged', '损坏图.png', new Blob([(await fixtureImage.arrayBuffer()).slice(0, 21)], { type: 'image/png' }), 'image/png', 'image:reference-damaged'],
        [CanvasNodeType.Image, 'material-pending', '待同步.png', null, '', fixtureImageKey],
        [CanvasNodeType.Video, 'material-film', '短镜头.mp4', await (await originalFetch('/sample.mp4')).blob(), 'video/mp4', 'video:reference-film'],
        [CanvasNodeType.Audio, 'material-audio', '长音轨.wav', await (await originalFetch('/sample.wav')).blob(), 'audio/wav', 'audio:reference-audio'],
    ] as const;
    const nodes = [];
    for (const [index, [type, id, title, blob, mimeType, storageKey]] of invalids.entries()) {
        const content = blob ? await (type === CanvasNodeType.Image ? setImageBlob(storageKey, blob) : setMediaBlob(storageKey, blob)) : '';
        const node = createCanvasNode(type, { x: 100 + (index % 2) * 300, y: 120 + Math.floor(index / 2) * 260 }, { content, mimeType, storageKey });
        nodes.push({ ...node, id, title });
    }
    const config = createCanvasNode(CanvasNodeType.Config, { x: 780, y: 290 }, { generationMode: 'video', model: materialModel,
        composerContent: '用这些测试素材创建一个长镜头 ' + nodes.map(node => '@[node:' + node.id + ']').join(' '),
        vquality: '1080', seconds: '5', size: '16:9', videoMode: 'reference' });
    config.id = 'material-config';
    useCanvasStore.getState().updateProject(projectId!, { nodes: [...state().nodes, ...nodes, config],
        connections: [...state().connections, ...nodes.map(node => ({ id: 'link-' + node.id, fromNodeId: node.id, toNodeId: config.id }))] });
    await flushCanvasStorage();
}
async function materialScenario(name: 'remote' | 'audio-only' | 'audited-limits' | 'preflight' | 'submission' | 'targeted' | 'mixed') {
    const config = await setupMaterials();
    const make = (id: string, dataUrl: string, path = '参考素材.png') => ({ id, name: path, type: 'image/png', dataUrl });
    const set: VideoReferenceSet = { referenceImages: [], referenceVideos: [], referenceAudios: [] };
    if (name === 'remote') set.referenceImages = [make('forbidden', 'https://fixture.invalid/forbidden'), make('lost', 'https://fixture.invalid/missing')];
    if (name === 'audio-only') {
        const blob = await (await originalFetch('/sample.wav')).blob();
        set.referenceAudios = [{ id: 'audio', name: 'sample.wav', url: URL.createObjectURL(blob), type: 'audio/wav' }];
        config.model = GROK_VIDEO_CHANNEL_ID + "::" + otherId;
    }
    if (name === 'audited-limits') {
        const sample = await (await originalFetch('/sample.wav')).blob();
        set.referenceImages = [make('dimensions', URL.createObjectURL(fixtureImage))];
        set.referenceAudios = [{ id: 'too-big', name: 'sample.wav', url: URL.createObjectURL(new Blob([sample, new Uint8Array(48 * 1024)], { type: 'audio/wav' })), type: 'audio/wav' }];
        const catalog = useVideoCatalogStore.getState().catalog!;
        useVideoCatalogStore.setState({ catalog: { ...catalog, data: catalog.data.map(row => row.id === materialId && row.parameters
            ? { ...row, parameters: { ...row.parameters, reference_constraints: { ...row.parameters.reference_constraints,
                image: { allowed_mime_types: ['image/jpeg'], min_width: 24, aspect_ratios: ['1:1'] } } } }
            : row) } });
    }
    if (name === 'preflight') set.referenceImages = [make('broken', 'data:image/png;base64,YmFk')];
    if (name === 'submission' || name === 'targeted' || name === 'mixed') {
        // Explicitly uploaded ID and one valid original, in the order sent to the mock.
        set.referenceImages = [{ ...make('uploaded', uploadedId), fileId: uploadedId }, make('second', URL.createObjectURL(fixtureImage))];
    }
    if (name === 'mixed') {
        set.referenceImages.splice(1, 0, { ...make('duplicate', uploadedId), fileId: uploadedId });
        const videoId = 'file_synthetic_verified_id_2', audioId = 'file_synthetic_verified_id_3';
        set.referenceVideos = [{ id: 'mixed-film', name: '镜头.mp4', type: 'video/mp4', url: videoId, fileId: videoId, durationMs: 4000 }];
        set.referenceAudios = [{ id: 'mixed-sound', name: '伴奏.wav', type: 'audio/wav', url: audioId, fileId: audioId, durationMs: 400 }];
    }
    const checks = async () => {
        const result = await inspectVideoReferences(materialSnapshot(config, set));
        return result.checks.map(item => ({ label: item.material.label, issues: item.issues, meta: item.meta, fileId: item.material.fileId }));
    };
    if (name === 'remote' || name === 'audio-only' || name === 'audited-limits') return checks();
    let feedback;
    try {
        await createVideoGenerationTask(config, '这是一个只使用合成素材的模拟测试', set.referenceImages, {
            validateReferences: true, onReferenceFeedback: value => { feedback = value; }, audios: set.referenceAudios, videos: set.referenceVideos,
        });
    } catch (error) {
        const reason = (error as Error);
        return { blocked: reason instanceof VideoReferenceCheckError, message: reason.message,
            origin: String((reason.cause as Error | undefined)?.cause || reason.cause || ''), feedback };
    } finally {
        for (const ref of set.referenceImages) if (ref.dataUrl.startsWith('blob:')) URL.revokeObjectURL(ref.dataUrl);
    }
}

Object.assign(window, { videoWorkflowTest: {
    state, flush: flushCanvasStorage, calls: () => calls, errors: () => errors, mode: (value: string) => { mode = value; },
    projectId, refreshRecovery: refreshVideoRecovery,
    savedCanvas: async () => (await readSavedCanvasProjects()).find(project => project.id === projectId),
    openVideoTasks: () => useVideoRecoveryStore.setState({ open: true }),
    seedNativeSave: async (key: string, taskId: string) => {
        const node = { ...createCanvasNode(CanvasNodeType.Video, { x: 400, y: 220 }, {
            content: '', status: 'loading', prompt: '隔离模拟本机取回', model: 'default::grok-imagine-video', videoJobKey: key,
            videoTaskId: taskId, videoTaskProvider: 'openai', vquality: '480', seconds: '5', size: '16:9',
        }), id: 'native-saved-video' };
        localStorage.setItem('video-workflow-native-save', '1');
        useCanvasStore.getState().updateProject(projectId!, { nodes: [node], connections: [], viewport: { x: 0, y: 0, k: .8 } });
        await flushCanvasStorage();
    },
    seedMaterialCanvas, setupMaterials, materialScenario, seedFixedVideo, fixedMaterialChecks,
    setVideoPriority: async (enabled: boolean) => {
        const { saveVideoRoute, videoRouteKey } = await import("@/lib/video-routing");
        const scope = videoRouteKey(useConfigStore.getState().config, materialModel);
        if (!scope) throw Error("No fixture scope");
        await saveVideoRoute(scope, enabled ? { mode: "priority", failover: true, backups: [GROK_VIDEO_CHANNEL_ID + "::" + otherId] } : null);
    },
    seedOutputChecks: async () => {
        const text = { generationMode: "text", model: "default::gpt-5.4", composerContent: "镜头说明" } as const;
        const failure = { ...createCanvasNode(CanvasNodeType.Config, { x: 240, y: 210 }, text), id: "retry-config" };
        const review = { ...createCanvasNode(CanvasNodeType.Config, { x: 240, y: 610 }, {
            ...text, generationModels: { text: text.model, audio: "default::grok-tts" },
            audioSubmission: { id: "saved-audio-record", operation: "speech", state: "review", reason: "unknown" },
        }), id: "review-config" };
        useCanvasStore.getState().updateProject(projectId!, { nodes: [failure, review], connections: [], viewport: { x: 0, y: 0, k: .75 } });
        await flushCanvasStorage();
    },
    seedConfigChecks: async () => {
        await setupMaterials();
        const png = await setImageBlob("image:audit-reference", fixtureImage);
        const storageKey = "video:audit-wired";
        const content = await setMediaBlob(storageKey, await (await originalFetch('/sample.mp4')).blob());
        const clip = { ...createCanvasNode(CanvasNodeType.Video, { x: 890, y: 640 }, { content, storageKey, mimeType: 'video/mp4' }), id: 'audit-clip', title: '走秀.mp4' };
        const image = { ...createCanvasNode(CanvasNodeType.Image, { x: 175, y: 640 }, { content: png, storageKey: "image:audit-reference", mimeType: "image/png" }), id: "audit-image", title: "参考镜头.png" };
        const node = (id: string, x: number, y: number, metadata: CanvasNodeData["metadata"]) =>
            ({ ...createCanvasNode(CanvasNodeType.Config, { x, y }, metadata), id });
        const initial = { generationMode: "text", model: "default::gpt-5.4" } as const;
        const video = { generationMode: "video", model: materialModel, vquality: "1080", seconds: "5", size: "16:9", videoMode: "reference" } as const;
        useCanvasStore.getState().updateProject(projectId!, {
            nodes: [node("audit-a", 220, 200, { ...initial, composerContent: "先处理这个镜头" }),
                node("audit-b", 620, 200, { ...initial, composerContent: "再处理另一个镜头" }),
                node("audit-prompt", 1020, 210, { ...video, composerContent: "🎬".repeat(8) }),
                node("audit-duration", 1370, 210, { ...video, seconds: "31", composerContent: "🎬".repeat(10) }),
                node("audit-reference", 530, 670, { ...video, composerContent: "这个镜头保持固定构图 @[node:missing-first]，继续向前 @[node:missing-second]" }),
                node("audit-wired", 1250, 640, { ...video, model: GROK_VIDEO_CHANNEL_ID + "::happywan", size: "auto", videoReferenceTask: "reference", composerContent: "t台" }),
                image, clip],
            connections: [{ id: "audit-link", fromNodeId: image.id, toNodeId: "audit-reference" },
                { id: "wired-link", fromNodeId: clip.id, toNodeId: "audit-wired" }],
            viewport: { x: 0, y: 0, k: .75 },
        });
        await flushCanvasStorage();
    },
    syncReference: () => setImageBlob(fixtureImageKey, fixtureImage),
    storedReference: async () => Boolean(await getImageBlob(fixtureImageKey)),
    switchMaterialLimits: (loose: boolean) => {
        const catalog = useVideoCatalogStore.getState().catalog!;
        const data = catalog.data.map(item => item.id !== materialId || !item.parameters ? item : {
            ...item, parameters: { ...item.parameters, reference_constraints: { ...item.parameters.reference_constraints, video: { min_duration_seconds: loose ? 1 : 3 } } },
        });
        useVideoCatalogStore.setState({ catalog: { ...catalog, data } });
    },
    seedErrorTask: async () => {
        const node = createCanvasNode(CanvasNodeType.Video, { x: 300, y: 300 }, { content: '', status: 'loading', prompt: '隔离审核回归', model: 'default::grok-imagine-video', videoJobKey: 'moderation-job', vquality: '1080', seconds: '5', size: '16:9' });
        node.id = 'moderation-video';
        useCanvasStore.getState().updateProject(projectId!, { nodes: [...state().nodes.filter(item => item.id !== node.id), node] });
        await flushCanvasStorage();
    },
    seedRetiredTask: async () => {
        const node = createCanvasNode(CanvasNodeType.Video, { x: 300, y: 300 }, { content: '', status: 'error', errorDetails: '暂时无法查询视频进度，原任务已保留。', model: 'old-channel::seedance-2.0', videoTaskId: 'original-task', videoTaskProvider: 'openai', vquality: '720', seconds: '5', size: '16:9' });
        node.id = 'retired-video';
        useCanvasStore.getState().updateProject(projectId!, { nodes: [...state().nodes, node] });
        await flushCanvasStorage();
    },
    seedUnconfirmedTask: async (feedback?: VideoMaterialFeedback) => {
        const node = createCanvasNode(CanvasNodeType.Video, { x: 300, y: 300 }, { content: '', status: 'error', prompt: '隔离模拟视频', model: 'default::grok-imagine-video', videoJobKey: 'unconfirmed-job', vquality: '480', seconds: '5', size: '16:9', videoMaterialFeedback: feedback });
        node.id = 'unconfirmed-video';
        useCanvasStore.getState().updateProject(projectId!, { nodes: [...state().nodes.filter(item => item.id !== node.id), node] });
        await flushCanvasStorage();
    },
    original: async () => { const source = state().nodes.find(node => node.id === "source-video")!; return { node: source, bytes: (await getMediaBlob(source.metadata!.storageKey!))!.size }; },
    theme: (dark: boolean) => useThemeStore.getState().setTheme(dark ? "dark" : "light"),
    service: async (kind: "cancel" | "invalid" | "missing" | "mixed" | "existing" | "ordinary") => {
        const source = state().nodes.find(node => node.id === "source-video")!, flow = createVideoNodeWorkflow(source, useConfigStore.getState().config, "reverse");
        const context = buildNodeGenerationContext(flow.configNode.id, [source, ...flow.nodes], flow.connections, flow.configNode.metadata!.composerContent!);
        const controller = new AbortController(); let stages = 0;
        if (kind === "invalid") context.referenceVideos[0] = { ...context.referenceVideos[0], storageKey: undefined, url: URL.createObjectURL(new Blob(["bad video"])) };
        if (kind === "missing") context.referenceVideos = [];
        if (kind === "mixed") { context.referenceImages.push({ id: "cover", name: "cover.png", type: "image/png", dataUrl: "data:image/png;base64,Y292ZXI=" }); context.referenceVideos.push({ ...context.referenceVideos[0], id: "second" }); }
        if (kind === "existing" || kind === "ordinary") context.prompt = "自定义重点：仔细描述衣服与镜头运动。";
        const prepared = await prepareNodeTextContext(context, 3, controller.signal, () => { if (kind === "cancel" && ++stages > 1) controller.abort(); }, kind === "ordinary" ? undefined : source.id);
        return { prepared, messages: buildNodeResponseMessages(prepared) };
    },
    missingRecipe: () => { try { createVideoNodeWorkflow({ ...state().nodes[0], metadata: { ...state().nodes[0].metadata, references: ["image:missing"] } }, useConfigStore.getState().config, "generate"); return ""; } catch (error) { return (error as Error).message; } },
    recipeWithRefs: () => {
        const image = createCanvasNode(CanvasNodeType.Image, { x: 0, y: 0 }, { content: "data:image/png;base64,Y292ZXI=", storageKey: "image:cover" });
        const source = { ...state().nodes[0], metadata: { ...state().nodes[0].metadata, references: ["image:cover"] } };
        const flow = createVideoNodeWorkflow(source, useConfigStore.getState().config, "generate", [image]);
        return buildNodeGenerationContext(flow.configNode.id, [image, ...flow.nodes], flow.connections, flow.configNode.metadata!.composerContent!);
    },
} });
function Fixture() {
    const theme = useThemeStore(store => store.theme);
    const recoveryOpen = useVideoRecoveryStore(store => store.open);
    return <ConfigProvider theme={getAntThemeConfig(theme === "dark")}><App><CanvasProject />{recoveryOpen || localStorage.getItem('video-workflow-native-save') ? <VideoRecovery /> : null}</App></ConfigProvider>;
}
createRoot(document.getElementById("root")!).render(<React.StrictMode><QueryClientProvider client={new QueryClient()}><MemoryRouter initialEntries={[`/canvas/${projectId}`]}><Routes><Route path="/canvas/:id" element={<Fixture />} /></Routes></MemoryRouter></QueryClientProvider></React.StrictMode>);
