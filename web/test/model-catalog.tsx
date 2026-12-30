import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { App, Button, ConfigProvider } from "antd";
import { QueryClientProvider } from "@tanstack/react-query";
import "antd/dist/reset.css";
import "@/styles/globals.css";
import "@/i18n";
import { ChannelEditorDrawer } from "@/components/layout/channel-editor-drawer";
import { ModelPicker } from "@/components/model-picker";
import { useModelCatalogSync } from "@/hooks/use-model-catalog-sync";
import { queryClient } from "@/lib/query-client";
import { getAntThemeConfig } from "@/lib/app-theme";
import { defaultConfig, GROK_VIDEO_CHANNEL_ID, resolveModelRequestConfig, useConfigStore } from "@/stores/use-config-store";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { CanvasConfigNodePanel } from "@/components/canvas/canvas-config-node-panel";
import { CanvasNodeHoverToolbar } from "@/components/canvas/canvas-node-hover-toolbar";
import { CanvasNode } from "@/components/canvas/canvas-node";
import { InfiniteCanvas } from "@/components/canvas/infinite-canvas";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";
import { AppConfigPanel } from "@/components/layout/app-config-modal";
import { CanvasConfigComposer } from "@/components/canvas/canvas-config-composer";
import { CanvasPromptChipInput } from "@/components/canvas/canvas-prompt-chip-input";
import { buildNodeGenerationContext, buildNodeGenerationInputs } from "@/components/canvas/canvas-node-generation";
import { buildNodeMentionReferences } from "@/lib/canvas/canvas-resource-references";
import { MemoryRouter } from 'react-router-dom';
import { VideoRecovery } from '@/components/layout/video-recovery';
import { UserStatusActions } from '@/components/layout/user-status-actions';
import { useVideoRecoveryStore } from '@/services/video-recovery';
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { importAppConfig } from '@/services/config-file';

await useConfigStore.persist.rehydrate();
if (!new URLSearchParams(location.search).has('restore-model-cache')) {
    useConfigStore.getState().replaceConfig({ ...defaultConfig, channels: [{ ...defaultConfig.channels[0], apiKey: "fixture-model-key", models: [] }] });
}
Object.assign(window, { modelTest: {
    state: () => ({ ...useModelCatalogStore.getState(), config: useConfigStore.getState().config, feed: useVideoCatalogStore.getState() }),
    feedSync: () => useVideoCatalogStore.getState().sync(true),
    feedReset: () => useVideoCatalogStore.setState({ catalog: undefined, delayed: true }),
    expire: () => {
        // Advance both successful and unsuccessful discovery entries past their freshness window.
        const queryKey = ["oneyes-model-catalog"];
        for (const entry of queryClient.getQueryCache().findAll({ queryKey })) entry.setState({ errorUpdatedAt: 0 });
        return queryClient.invalidateQueries({ queryKey, refetchType: "none" });
    },
    sync: (force = false) => useModelCatalogStore.getState().sync(force),
    video: () => useConfigStore.getState().replaceConfig({ ...useConfigStore.getState().config, channels: [
        { ...defaultConfig.channels[0], apiKey: "fixture-model-key", models: [] },
        { ...defaultConfig.channels[0], id: GROK_VIDEO_CHANNEL_ID, apiKey: "fixture-model-key", models: [] },
    ], videoModel: `${GROK_VIDEO_CHANNEL_ID}::grok-imagine-video` }),
    request: () => {
        const config = useConfigStore.getState().config;
        return resolveModelRequestConfig(config, config.videoModel);
    },
    selectVideo: (model: string) => useConfigStore.getState().updateConfig('videoModel', model),
    replace: (config: typeof defaultConfig) => useConfigStore.getState().replaceConfig(config),
    restore: () => useConfigStore.persist.rehydrate(),
    importStreamPreference: () => importAppConfig(new File([JSON.stringify({ app: 'infinite-canvas', version: 1, config: { ...useConfigStore.getState().config, asyncImageGeneration: false }, webdav: useConfigStore.getState().webdav, promptSources: {} })], 'config.json')),
    checked: (name: string) => (Array.from(document.querySelectorAll("label.ant-checkbox-wrapper")).find(label => label.textContent?.trim() === name)?.querySelector("input") as HTMLInputElement)?.checked,
    toggle: (name: string) => (Array.from(document.querySelectorAll("label.ant-checkbox-wrapper")).find(label => label.textContent?.trim() === name)?.querySelector("input") as HTMLInputElement)?.click(),
} });
function Probe() {
    useModelCatalogSync();
    const config = useConfigStore(state => state.config);
    const [open, setOpen] = useState(false);
    const [canvas, setCanvas] = useState(false);
    const [mentions, setMentions] = useState(false);
    const [preferences, setPreferences] = useState(false);
    const [clipboard, setClipboard] = useState<React.ReactNode>(null);
    const [recovery, setRecovery] = useState(false);
    const [workbench, setWorkbench] = useState<React.ReactNode>(null);
    Object.assign(window, {
        showVideoRecovery: () => { useVideoRecoveryStore.setState({ open: true }); flushSync(() => setRecovery(true)); },
        setRecoveryTheme: (theme: 'light' | 'dark') => flushSync(() => useThemeStore.getState().setTheme(theme)),
        seedVideoWorkbench: async (model: string, savedJob: {key: string; taskId: string}) => {
            const { default: axios } = await import("axios");
            const submissions: { fields: Record<string, string>; files: string[] }[] = [];
            axios.defaults.adapter = async config => {
                if (config.method !== "post" || !config.url?.endsWith("/videos") || !(config.data instanceof Blob)) throw Error("Unexpected studio request");
                const data = await new Response(config.data, { headers: { "content-type": String(config.headers.get("Content-Type")) } }).formData();
                const fields: Record<string, string> = {};
                const files: string[] = [];
                for (const [field, value] of data) {
                    if (typeof value === "string") fields[field] = value;
                    else if (value.size) files.push(field);
                }
                submissions.push({ fields, files });
                return { config, data: { id: "studio-task-" + submissions.length }, status: 200, statusText: "OK", headers: {} };
            };
            const { logStore, buildLog, serializeLog, readStoredLogs, unconfirmedVideo } = await import("@/pages/video/studio-history");
            const { remapStudioMentions, localPreviewUrl, studioReferencePlan } = await import("@/pages/video/studio-references");
            const refs = Array.from({ length: 10 }, (_, i) => ({ id: String(i) }));
            const mapped = remapStudioMentions("@图片1 ＠图片10 @Video1 @Image2", "image", refs, refs.slice(1).reverse());
            if (mapped !== " ＠图片1 @Video1 @Image9" || localPreviewUrl("https://example.invalid/media.mp4")) throw Error("reference identity");
            const images = refs.map(item => ({ ...item, name: item.id, type: "image/png", dataUrl: "" }));
            const plan = studioReferencePlan("先@图片10 后@图片2 再@图片10 正文 name@Image9.test", {
                referenceImages: images, referenceVideos: [], referenceAudios: [],
            }, true);
            if (plan.missing || plan.text !== "先@图片1 后@图片2 再@图片1 正文 name@Image9.test"
                || plan.references.referenceImages.map(item => item.id).join() !== "9,1") throw Error("selected media order");
            const config = { ...useConfigStore.getState().config, model, videoModel: model, size: "9:16", vquality: "720", videoSeconds: "8",
                videoMode: "reference" as const, videoReferenceTask: "reference" as const, videoOutputFormat: "mp4" as const };
            const base = { model, config, references: [], durationMs: 0 };
            const saved = buildLog({ ...base, prompt: "云海之上的第一缕日光", status: "pending",
                task: { id: savedJob.taskId, nativeJobKey: savedJob.key, provider: "openai", model } });
            const rejected = buildLog({ ...base, prompt: "雨夜，镜头缓缓推向窗台", status: "failed", error: "private https://example.invalid/test" });
            await logStore.setItem("unconfirmed", serializeLog({ ...saved, id: "unconfirmed", task: undefined }));
            const uncertain = (await readStoredLogs()).find(log => log.id === "unconfirmed");
            if (!uncertain || !unconfirmedVideo(uncertain) || uncertain.task?.id) throw Error("lost task receipt");
            await logStore.removeItem("unconfirmed");
            await logStore.setItem("sun", serializeLog({ ...saved, id: "sun", createdAt: Date.now() - 120000 }));
            await logStore.setItem("rain", serializeLog({ ...rejected, id: "rain", createdAt: Date.now() - 600000 }));
            Object.assign(window, {
                studioSubmissions: submissions,
                studioAttempts: async () => (await readStoredLogs()).map(log => [log.model, log.task?.id, log.status]),
                checkStudioCleanup: async () => {
                    const { uploadMediaFile, getMediaBlob, cleanupUnusedMedia } = await import("@/services/file-storage");
                    const bytes = await getMediaBlob("video-job:" + savedJob.key);
                    if (!bytes) throw Error("missing fixture");
                    const result = await uploadMediaFile(bytes, "video");
                    const source = await uploadMediaFile(bytes, "video");
                    const orphan = await uploadMediaFile(bytes, "video");
                    await logStore.setItem("cleanup", { video: { storageKey: result.storageKey }, videos: [{ storageKey: source.storageKey }] });
                    await cleanupUnusedMedia({});
                    if ((await getMediaBlob(result.storageKey))?.size !== bytes.size || (await getMediaBlob(source.storageKey))?.size !== bytes.size
                        || await getMediaBlob(orphan.storageKey)) throw Error("video history media cleanup");
                    await logStore.removeItem("cleanup");
                },
                studioLog: (id: string) => logStore.getItem(id),
                getStudioVideo: async (key: string) => (await (await import("@/services/file-storage")).getMediaBlob(key))?.size,
            });
        },
        showVideoWorkbench: async (wide = false) => {
            const { default: VideoPage } = await import("@/pages/video");
            flushSync(() => setWorkbench(<QueryClientProvider client={queryClient}>
                <div key={wide ? "wide" : "compact"} className={wide ? "h-dvh w-full" : "h-dvh w-full max-w-[430px]"}><VideoPage /></div>
            </QueryClientProvider>));
        },
    });
    if (workbench) return workbench;
    if (recovery) return <MemoryRouter><div className="p-6"><UserStatusActions /><VideoRecovery /></div></MemoryRouter>;
    Object.assign(window, { showClipboardCanvas: async () => { const fixture = await import("./canvas-clipboard"); await fixture.prepareClipboardCanvas(); flushSync(() => setClipboard(<fixture.ClipboardCanvas />)); } });
    if (clipboard) return clipboard;
    Object.assign(window, { showModelCanvas: () => flushSync(() => setCanvas(true)), showMentionPreferences: () => flushSync(() => { setPreferences(false); setMentions(true); }), showPreferenceLayout: () => flushSync(() => setPreferences(true)), setPreferenceTheme: (dark: boolean) => useThemeStore.getState().setTheme(dark ? 'dark' : 'light') });
    if (preferences) return <main className="min-h-screen bg-background px-6 py-6 text-foreground"><div className="mx-auto max-w-5xl"><h1 className="mb-1 text-xl font-semibold">配置与用户偏好</h1><p className="mb-5 text-sm text-muted-foreground">OneYes 接入、模型选择、同步与本地存储</p><AppConfigPanel initialTab="preferences" /></div></main>;
    if (mentions) return <MentionPreferences />;
    if (canvas) return <ConfigCanvas />;
    return <div className="p-6">
        <div data-testid="text-picker"><ModelPicker config={config} value={config.textModel} capability="text" onChange={value => useConfigStore.getState().updateConfig("textModel", value)} /></div>
        <div data-testid="image-picker"><ModelPicker config={config} value={config.imageModel} capability="image" onChange={value => useConfigStore.getState().updateConfig("imageModel", value)} /></div>
        <div data-testid="video-picker"><ModelPicker config={config} value={config.videoModel} capability="video" onChange={value => useConfigStore.getState().updateConfig("videoModel", value)} /></div>
        <div data-testid="bare-video-picker"><ModelPicker config={config} value="default::layout-fixture-video" capability="video" onChange={() => {}} /></div>
        <Button data-testid="open-models" onClick={() => setOpen(true)}>管理模型</Button>
        <ChannelEditorDrawer open={open} channel={config.channels[0]} onClose={() => setOpen(false)} onSave={channel => useConfigStore.getState().replaceConfig({ ...useConfigStore.getState().config, channels: [channel] })} />
    </div>;
}

function MentionPreferences() {
    Object.assign(window, { setPreferenceTheme: (dark: boolean) => useThemeStore.getState().setTheme(dark ? 'dark' : 'light') });
    const makeImage = (color: string) => {
        const canvas = document.createElement("canvas"); canvas.width = canvas.height = 8;
        const context = canvas.getContext("2d")!; context.fillStyle = color; context.fillRect(0, 0, 8, 8);
        return canvas.toDataURL();
    };
    const [image, setImage] = useState(() => makeImage("red"));
    const [composer, setComposer] = useState("参考 @[node:image] 和 @[node:image] 继续写");
    const [prompt, setPrompt] = useState("参考 图片1 和 图片1 继续写");
    const edits = useRef(0);
    const nodes: CanvasNodeData[] = [
        { id: "image", type: CanvasNodeType.Image, title: "参考图", position: { x: 0, y: 0 }, width: 8, height: 8, metadata: { content: image } },
        { id: "config", type: CanvasNodeType.Config, title: "配置", position: { x: 0, y: 0 }, width: 300, height: 200, metadata: { composerContent: composer } },
    ];
    const connections = [{ id: "reference", fromNodeId: "image", toNodeId: "config" }];
    Object.assign(window, { mentionTest: {
        replace: (color: string) => flushSync(() => setImage(makeImage(color))),
        state: () => ({ image, composer, prompt, edits: edits.current, context: buildNodeGenerationContext("config", nodes, connections, composer) }),
    } });
    return <main className="p-4">
        <div className="grid grid-cols-2 gap-4">
            <div data-testid="mention-composer"><CanvasConfigComposer nodeId="config" nodes={nodes} value={composer} inputs={buildNodeGenerationInputs("config", nodes, connections)} onChange={value => { edits.current++; setComposer(value); }} onClose={() => {}} /></div>
            <div data-testid="mention-prompt"><CanvasPromptChipInput value={prompt} references={buildNodeMentionReferences(nodes[1], nodes, connections)} onChange={value => { edits.current++; setPrompt(value); }} className="min-h-28 p-3" /></div>
        </div>
        <AppConfigPanel initialTab="preferences" />
    </main>;
}

function ConfigCanvas() {
    const container = useRef<HTMLDivElement>(null), events = useRef({ drag: 0, background: 0, viewport: 0 });
    const actions = useRef<string[]>([]);
    const [frame, setFrame] = useState({ scale: 1, x: 40, y: 40 });
    const [toolbar, setToolbar] = useState(false);
    const [mounted, setMounted] = useState(true);
    const [node, setNode] = useState<CanvasNodeData>({ id: "config", type: CanvasNodeType.Config, title: "生成配置", position: { x: 0, y: 0 }, width: 600, height: 250, metadata: { generationMode: "video", model: `${GROK_VIDEO_CHANNEL_ID}::grok-imagine-video` } });
    Object.assign(window, { modelNodeTest: {
        state: () => node,
        video: (model: string, receipt: boolean) => flushSync(() => { setFrame({ scale: 1, x: 40, y: 180 }); setNode(previous => ({ ...previous, id: 'status-video', title: '历史视频', type: CanvasNodeType.Video, metadata: { model, status: 'error', errorDetails: '视频结果取回未完成，请重试查询原任务', videoTaskId: receipt ? 'original-receipt' : undefined } })); }),
        events: () => events.current,
        toolbar: (scale: number, x: number, y: number, dark: boolean, running = false, copy = false) => flushSync(() => { setToolbar(true); setFrame({ scale, x, y }); setNode(previous => ({ ...previous, id: copy ? 'config-copy' : 'config', metadata: { ...previous.metadata, status: running ? 'loading' : 'idle' } })); useThemeStore.getState().setTheme(dark ? 'dark' : 'light'); }),
        actions: () => actions.current,
        mount: (visible: boolean) => flushSync(() => setMounted(visible)),
        compact: (scale: number, dark: boolean, mode: 'image' | 'text' | 'video' | 'audio', model: string) => flushSync(() => { setFrame({ scale, x: 40, y: 40 }); setNode(previous => ({ ...previous, width: 340, height: 240, metadata: { generationMode: mode, model } })); useThemeStore.getState().setTheme(dark ? 'dark' : 'light'); }),
        configure: (scale: number, x: number, y: number, dark: boolean) => flushSync(() => { setFrame({ scale, x, y }); setNode(previous => ({ ...previous, width: 600, height: 250, metadata: { ...previous.metadata, generationMode: "video", model: "default::sd-2.5-fullblood" } })); useThemeStore.getState().setTheme(dark ? "dark" : "light"); events.current = { drag: 0, background: 0, viewport: 0 }; }),
    } });
    const props = { scale: frame.scale, isSelected: true, isRelated: false, isFocusRelated: false, isConnectionTarget: false, isConnecting: false, showPanel: false, showImageInfo: false,
        onMouseDown: (event: React.MouseEvent) => { event.stopPropagation(); events.current.drag++; }, onHoverStart: () => {}, onHoverEnd: () => {}, onConnectStart: () => {}, onResizeStart: () => {}, onResize: () => {}, onResizeEnd: () => {}, onContentChange: () => {}, onTitleChange: () => {}, onContextMenu: () => {} };
    const noop = () => {};
    return <main className="relative" style={{ height: "100vh" }}>{toolbar ? <div data-canvas-top-bar className="pointer-events-none absolute inset-x-0 top-0 h-16" /> : null}<InfiniteCanvas containerRef={container} viewport={{ x: frame.x, y: frame.y, k: frame.scale }} tool="select" onViewportChange={() => { events.current.viewport++; }} onCanvasMouseDown={() => { events.current.background++; }}>
        {mounted ? <CanvasNode {...props} data={node} onRetry={() => actions.current.push('retry')} renderNodeContent={node.type === CanvasNodeType.Video ? undefined : current => <CanvasConfigNodePanel node={current} isRunning={current.metadata?.status === 'loading'} inputSummary={{ textCount: 0, imageCount: 0, videoCount: 0, audioCount: 0 }} context={buildNodeGenerationContext(current.id, [current], [], current.metadata?.composerContent || "")} onConfigChange={(_id, patch) => setNode(previous => ({ ...previous, metadata: { ...previous.metadata, ...patch } }))} onGenerate={() => {}} onStop={() => { actions.current.push('stop'); setNode(previous => ({ ...previous, metadata: { ...previous.metadata, status: 'idle' } })); }} onComposerToggle={() => {}} />} /> : null}
        <CanvasNode {...props} data={{ id: "overlap", type: CanvasNodeType.Text, title: "相邻节点", position: { x: 0, y: 245 }, width: 600, height: 120, metadata: { content: "下拉菜单应在相邻节点之上" } }} />
    </InfiniteCanvas>{toolbar ? <CanvasNodeHoverToolbar node={mounted ? node : null} onKeep={noop} onLeave={noop} onInfo={() => actions.current.push('info')} onDecreaseFont={noop} onIncreaseFont={noop} onToggleDialog={() => actions.current.push('config')} onGenerateImage={noop} onUpload={noop} onDownload={noop} onSaveAsset={noop} onMaskEdit={noop} onCrop={noop} onSplit={noop} onUpscale={noop} onSuperResolve={noop} onAngle={noop} onViewImage={noop} onReversePrompt={noop} onRetry={noop} onToggleFreeResize={noop} onDelete={() => actions.current.push('delete')} /> : null}</main>;
}
function Providers() {
    const theme = useThemeStore(state => state.theme);
    useEffect(() => { document.documentElement.classList.toggle("dark", theme === "dark"); document.documentElement.style.colorScheme = theme; }, [theme]);
    return <ConfigProvider theme={getAntThemeConfig(theme === "dark")}><App><Probe /></App></ConfigProvider>;
}
createRoot(document.getElementById("root")!).render(<React.StrictMode><Providers /></React.StrictMode>);
