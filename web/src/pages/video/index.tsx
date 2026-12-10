import { ArrowLeft, ArrowRight, BookOpen, CheckSquare, ClipboardPaste, Download, FolderPlus, History, LoaderCircle, Plus, SlidersHorizontal, Sparkles, Trash2, Upload, VideoIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { App, Button, Checkbox, Drawer, Empty, Input, Modal, Tag, Typography } from "antd";
import localforage from "localforage";
import { nanoid } from "nanoid";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";

import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { ModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { VideoSettingsPanel, normalizeVideoResolutionValue, normalizeVideoSizeValue, videoModeLabel, videoResolutionLabel, videoSizeLabel } from "@/components/video-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { clampVideoSeconds } from "@/lib/media-size";
import { getVideoModelInfo, videoModelConfigError, videoModelPromptError } from "@/lib/video-model-info";
import { videoAdvancedOptions, type VideoAdvancedOptions } from "@/lib/video-model-defaults";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { type VideoReferenceSummary } from "@/lib/video-capabilities";
import { sourceVideoReference, videoExtension } from "@/lib/video-source-link";
import { VideoSourceField } from "@/components/video-source-field";
import { formatBytes, formatDuration } from "@/lib/image-utils";
import { deleteStoredMedia, resolveMediaUrl, uploadMediaFile } from "@/services/file-storage";
import { resolveImageUrl, ensureImagePreview, getImagePreviewRevision, previewUrlFor, subscribeImagePreviews, uploadImage } from "@/services/image-storage";
import { createVideoGenerationTask, waitForVideoGenerationTask, storeGeneratedVideo, type VideoGenerationTask } from "@/services/api/video";
import { materialName, materialSnapshot, referenceCheckBlocks, VideoReferenceCheckError } from '@/services/api/video-reference-check';
import { useVideoReferenceCheck } from '@/hooks/use-video-reference-check';
import { MaterialHints, VideoMaterialChecks, VideoMaterialFeedbackNotice } from '@/components/video-material-checks';
import type { VideoMaterialFeedback } from '../../../../desktop/video-diagnostics.mjs';
import { useAssetStore } from "@/stores/use-asset-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import { boolConfig, isModelUnavailable, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { videoErrorText } from "@/lib/video-display-text";
import { useThemeStore } from "@/stores/use-theme-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import i18n from "@/i18n";

type GeneratedVideo = {
    id: string;
    url: string;
    storageKey: string;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

type GenerationResult = {
    id: string;
    status: "pending" | "success" | "failed";
    video?: GeneratedVideo;
    error?: string;
    feedback?: VideoMaterialFeedback;
};

type GenerationLog = {
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    videos?: ReferenceVideo[];
    audios?: ReferenceAudio[];
    sourceVideoUrl?: string;
    durationMs: number;
    size: string;
    resolution: string;
    seconds: string;
    status: "pending" | "success" | "failed";
    task?: VideoGenerationTask;
    video?: GeneratedVideo;
    error?: string;
    feedback?: VideoMaterialFeedback;
};

type GenerationLogConfig = Pick<AiConfig, "model" | "videoModel" | "size" | "vquality" | "videoSeconds" | "videoGenerateAudio" | "videoWatermark" | "videoMode"> & VideoAdvancedOptions;

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

const LOG_STORE_KEY = "infinite-canvas:video_generation_logs";
const logStore = localforage.createInstance({ name: "infinite-canvas", storeName: "video_generation_logs" });

export default function VideoPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const dragDepthRef = useRef(0);
    const activeLogIdsRef = useRef<Set<string>>(new Set());
    const pollControllersRef = useRef(new Map<string, AbortController>());
    const mountedRef = useRef(true);
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const addAsset = useAssetStore((state) => state.addAsset);
    const [prompt, setPrompt] = useState("");
    const [sourceVideoUrl, setSourceVideoUrl] = useState("");
    const [references, setReferences] = useState<ReferenceImage[]>([]);
    const [videos, setVideos] = useState<ReferenceVideo[]>([]);
    const [audios, setAudios] = useState<ReferenceAudio[]>([]);
    const unpersisted = useRef(new Set<string>());
    const submission = useRef<AbortController | null>(null);
    const [materialFeedback, setMaterialFeedback] = useState<VideoMaterialFeedback>();
    const [results, setResults] = useState<GenerationResult[]>([]);
    const [logs, setLogs] = useState<GenerationLog[]>([]);
    const [running, setRunning] = useState(false);
    const [logsOpen, setLogsOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [startedAt, setStartedAt] = useState(0);
    const [elapsedMs, setElapsedMs] = useState(0);
    const [selectedLogIds, setSelectedLogIds] = useState<string[]>([]);
    const [previewLog, setPreviewLog] = useState<GenerationLog | null>(null);
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const [referenceDragTarget, setReferenceDragTarget] = useState(false);
    const [autoRunToken, setAutoRunToken] = useState(0);
    const videoCommand = useWorkbenchAgentStore((state) => state.videoCommand);
    const clearVideoCommand = useWorkbenchAgentStore((state) => state.clearVideoCommand);
    const updateAgentTask = useWorkbenchAgentStore((state) => state.updateTask);
    const processedCommandRef = useRef(0);
    const agentTaskIdRef = useRef<string | undefined>(undefined);

    const model = effectiveConfig.videoModel;
    useVideoCatalogStore(state => state.catalog);
    useModelCatalogStore(state => state.discoveryVersion);
    const modelInfo = getVideoModelInfo(effectiveConfig, model);
    const upscaling = modelInfo?.parameters?.duration_follows_input;
    const uploadedMedia = modelInfo?.parameters?.reference_input_types?.includes("file_upload");
    const videoAccepted = Boolean(uploadedMedia && modelInfo?.referenceLimits.videos);
    const audioAccepted = Boolean(uploadedMedia && modelInfo?.referenceLimits.audios);
    const referenceImageLimit = modelInfo?.parameters?.reference_file_max_bytes?.image === 0 ? 0 : modelInfo?.referenceLimits.images ?? 7;
    const referenceSet = { referenceImages: upscaling ? [] : references, referenceVideos: upscaling ? sourceVideoReference(sourceVideoUrl) : videos, referenceAudios: upscaling ? [] : audios };
    const inputs = { imageCount: referenceSet.referenceImages.length, audioCount: referenceSet.referenceAudios.length, videoCount: referenceSet.referenceVideos.length };
    const requestConfig = buildVideoConfig(effectiveConfig, model);
    const check = useVideoReferenceCheck(requestConfig, referenceSet, materialFeedback);
    const currentForm = useRef({ requestConfig, referenceSet, prompt: "" });
    currentForm.current = { requestConfig, referenceSet, prompt: upscaling ? "" : prompt.trim() };
    const hasInput = upscaling ? inputs.videoCount > 0 : Boolean(prompt.trim() || uploadedMedia && (inputs.imageCount + inputs.videoCount + inputs.audioCount));
    const unavailable = model && isModelUnavailable(effectiveConfig, model, 'video');
    const promptError = !unavailable && model && (videoModelConfigError(requestConfig, model, inputs) || (hasInput ? videoModelPromptError(modelInfo, prompt) : undefined));
    const canGenerate = Boolean(hasInput && model && !promptError && !referenceCheckBlocks(check) && !unavailable);

    useEffect(() => {
        if (!running || !startedAt) return;
        const timer = window.setInterval(() => setElapsedMs(performance.now() - startedAt), 1000);
        return () => window.clearInterval(timer);
    }, [running, startedAt]);

    useEffect(() => {
        mountedRef.current = true;
        void refreshLogs();
        return () => {
            mountedRef.current = false;
            submission.current?.abort();
            pollControllersRef.current.forEach(controller => controller.abort());
            unpersisted.current.forEach(url => URL.revokeObjectURL(url));
            unpersisted.current.clear();
        };
    }, []);

    const addReferences = async (list?: FileList | File[] | null) => {
        const files = Array.from(list || []);
        const isVideo = (file: File) => file.type.startsWith("video/") || !file.type && /\.(?:mp4|mov|webm|mkv|avi)$/i.test(file.name);
        const isAudio = (file: File) => file.type.startsWith("audio/") || !file.type && /\.(?:mp3|wav|ogg|flac|m4a|aac)$/i.test(file.name);
        const otherMedia = files.filter(file => isVideo(file) || isAudio(file));
        if (otherMedia.length) {
            const results = await Promise.allSettled(otherMedia.map(async file => {
                const kind = isVideo(file) ? "video" : "audio";
                const stored = await uploadMediaFile(file, kind);
                return { kind, item: { ...stored, id: nanoid(), name: file.name, type: stored.mimeType } };
            }));
            if (!mountedRef.current) return;
            const items = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
            setVideos(value => [...value, ...items.filter(item => item.kind === "video").map(item => item.item)]);
            setAudios(value => [...value, ...items.filter(item => item.kind === "audio").map(item => item.item)]);
            if (items.length !== results.length) message.warning("部分参考视频或音频无法导入，请重新选择可以打开的原文件。");
        }
        const nextReferences = await Promise.all(
            files.filter(file => !isVideo(file) && !isAudio(file)).map(async file => {
                const ref = { id: nanoid(), name: file.name, type: file.type };
                try {
                    const image = await uploadImage(file);
                    return { ...ref, dataUrl: image.url, storageKey: image.storageKey };
                } catch {
                    const url = URL.createObjectURL(file);
                    unpersisted.current.add(url);
                    return { ...ref, dataUrl: url };
                }
            }),
        );
        if (!mountedRef.current) {
            for (const item of nextReferences) if (unpersisted.current.delete(item.dataUrl)) URL.revokeObjectURL(item.dataUrl);
            return;
        }
        setReferences(value => [...value, ...nextReferences]);
    };

    const handleReferenceDragEnter = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        dragDepthRef.current += 1;
        if (event.dataTransfer.types.includes("Files")) setReferenceDragTarget(true);
    };

    const handleReferenceDragLeave = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (!dragDepthRef.current) setReferenceDragTarget(false);
    };

    const handleReferenceDrop = (event: DragEvent<HTMLDivElement>) => {
        event.preventDefault();
        dragDepthRef.current = 0;
        setReferenceDragTarget(false);
        void addReferences(event.dataTransfer.files);
    };

    const addReferencesFromClipboard = async () => {
        try {
            const items = await navigator.clipboard.read();
            const blobs = await Promise.all(items.flatMap((item) => item.types.filter((type) => type.startsWith("image/")).map((type) => item.getType(type))));
            if (!blobs.length) {
                message.error(t("videoWorkbench.clipboardEmpty"));
                return;
            }
            await addReferences(blobs.map((blob, index) => new File([blob], '剪切板图片 ' + (index + 1), { type: blob.type })));
            message.success(t("videoWorkbench.clipboardAdded", { count: blobs.length }));
        } catch {
            message.error(t("videoWorkbench.clipboardEmpty"));
        }
    };
    const generate = async () => {
        if (running || submission.current) return;
        const agentTaskId = agentTaskIdRef.current;
        agentTaskIdRef.current = undefined;
        const snapshot = buildRequestSnapshot();
        if (!snapshot) {
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: t("videoWorkbench.invalidParams") });
            return;
        }
        setElapsedMs(0);
        const controller = new AbortController();
        submission.current = controller;
        const formKey = materialSnapshot(snapshot.config, referenceSet).key;
        let feedback: VideoMaterialFeedback | undefined;
        setRunning(true);
        if (agentTaskId) updateAgentTask(agentTaskId, { status: "running", error: undefined });
        setPreviewLog(null);
        setResults([{ id: nanoid(), status: "pending" }]);
        const batchStartedAt = performance.now();
        setStartedAt(batchStartedAt);
        try {
            const task = await createVideoGenerationTask(snapshot.config, snapshot.text, snapshot.references, {
                signal: controller.signal, validateReferences: true, videos: snapshot.videos, audios: snapshot.audios,
                assertCurrent: () => {
                    controller.signal.throwIfAborted();
                    const form = currentForm.current;
                    if (form.prompt.trim() !== snapshot.text || materialSnapshot(form.requestConfig, form.referenceSet).key !== formKey) throw new VideoReferenceCheckError();
                },
                onReferenceFeedback: value => { feedback = value; setMaterialFeedback(value); },
            });
            setMaterialFeedback(undefined);
            const log = buildLog({ ...snapshot, prompt: snapshot.text, model, durationMs: 0, status: "pending", task });
            await saveLog(log, false);
            void pollGenerationLog(log, snapshot.config, agentTaskId);
        } catch (error) {
            if (!mountedRef.current) return;
            if (error instanceof VideoReferenceCheckError) {
                setResults([]);
                message.warning(error.message);
                setRunning(false);
                if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: error.message });
                return;
            }
            const errorMessage = videoErrorText(error instanceof Error ? error.message : t("workbench.generationFailed"));
            const log = buildLog({ ...snapshot, prompt: snapshot.text, model, durationMs: performance.now() - batchStartedAt, status: "failed", error: errorMessage });
            setResults([{ id: log.id, status: "failed", error: errorMessage, feedback }]);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", successCount: 0, failCount: 1, error: errorMessage });
            await saveLog({ ...log, feedback });
            message.error(errorMessage);
            setRunning(false);
        } finally {
            if (submission.current === controller) submission.current = null;
        }
    };

    // Handle video-generation commands from the Agent panel by setting the prompt and optionally starting generation.
    useEffect(() => {
        if (!videoCommand || videoCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = videoCommand.nonce;
        clearVideoCommand();
        if (typeof videoCommand.prompt === "string") setPrompt(videoCommand.prompt);
        if (videoCommand.run && running) {
            if (videoCommand.taskId) updateAgentTask(videoCommand.taskId, { status: "failed", error: t("videoWorkbench.busy") });
            return;
        }
        if (videoCommand.run) {
            agentTaskIdRef.current = videoCommand.taskId;
            setAutoRunToken((value) => value + 1);
        }
    }, [videoCommand, clearVideoCommand, running, updateAgentTask]);

    useEffect(() => {
        if (!autoRunToken) return;
        void generate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoRunToken]);

    const buildRequestSnapshot = () => {
        const text = upscaling ? "" : prompt.trim();
        if (!hasInput && !upscaling) {
            message.error(t("videoWorkbench.promptRequired"));
            return null;
        }
        if (upscaling && !inputs.videoCount) { message.warning("请添加一个可公开读取的源视频链接。"); return null; }
        const invalidPrompt = videoModelConfigError(requestConfig, model, inputs) || videoModelPromptError(modelInfo, text);
        if (invalidPrompt) { message.warning(invalidPrompt); return null; }
        if (referenceCheckBlocks(check)) {
            message.warning(check.pending ? '正在校验参考素材，请稍候。' : '请先处理已标记的参考素材。');
            return null;
        }
        if (model && isModelUnavailable(effectiveConfig, model, 'video')) {
            message.warning('该模型暂不可用，请选择其他模型。');
            return null;
        }
        if (!isAiConfigReady(effectiveConfig, model)) {
            message.warning(t("workbench.configFirst"));
            openConfigDialog(true);
            return null;
        }
        return { text, config: requestConfig, references: [...referenceSet.referenceImages], videos: referenceSet.referenceVideos,
            audios: referenceSet.referenceAudios, sourceVideoUrl: upscaling ? sourceVideoUrl.trim() : undefined };
    };

    const downloadVideo = (video: GeneratedVideo) => {
        saveAs(video.url, "video." + videoExtension(video.mimeType));
    };

    const saveResultToAssets = (video: GeneratedVideo) => {
        addAsset({
            kind: "video",
            title: t("videoWorkbench.resultTitle"),
            coverUrl: "",
            tags: [],
            source: t("videoWorkbench.source"),
            data: { url: video.url, storageKey: video.storageKey, width: video.width, height: video.height, bytes: video.bytes, mimeType: video.mimeType },
            metadata: { source: "video-page", prompt },
        });
        message.success(t("common.addedToAssets"));
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        if (payload.kind === "text") {
            setPrompt(payload.content);
        } else if (payload.kind === "image") {
            if (references.length >= referenceImageLimit) {
                message.warning(t('videoWorkbench.referenceLimit', { count: referenceImageLimit }));
                return;
            }
            const stored = await uploadImage(payload.dataUrl);
            setReferences(value => [...value, { id: nanoid(), name: payload.title, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }]);
        } else if (payload.kind === "video" && videoAccepted) {
            setVideos(value => [...value, { id: nanoid(), name: payload.title, type: "", url: payload.url, storageKey: payload.storageKey }]);
        }
        setAssetPickerOpen(false);
    };

    const createSession = () => {
        setPrompt("");
        setReferences([]);
        setVideos([]);
        setAudios([]);
        setSourceVideoUrl("");
        setMaterialFeedback(undefined);
        unpersisted.current.forEach(url => URL.revokeObjectURL(url));
        unpersisted.current.clear();
        setResults([]);
        setElapsedMs(0);
        setStartedAt(0);
        setSelectedLogIds([]);
        setPreviewLog(null);
    };

    const deleteSelectedLogs = () => {
        const mediaKeys = logs
            .filter((log) => selectedLogIds.includes(log.id))
            .map((log) => log.video?.storageKey)
            .filter((key): key is string => Boolean(key));
        selectedLogIds.forEach(id => pollControllersRef.current.get(id)?.abort());
        void Promise.all([deleteStoredMedia(mediaKeys), ...selectedLogIds.map((id) => logStore.removeItem(id))]).then(() => refreshLogs());
        if (previewLog && selectedLogIds.includes(previewLog.id)) {
            setPreviewLog(null);
            setResults([]);
        }
        setSelectedLogIds([]);
        setDeleteConfirmOpen(false);
    };

    const saveLog = async (log: GenerationLog, resumePending = true) => {
        await logStore.setItem(log.id, serializeLog(log));
        await refreshLogs(resumePending);
    };

    const refreshLogs = async (resumePending = true) => {
        const nextLogs = await readStoredLogs();
        setLogs(nextLogs);
        if (resumePending) resumePendingLogs(nextLogs);
        return nextLogs;
    };

    const resumePendingLogs = (items: GenerationLog[]) => {
        for (const log of items) {
            if (log.status === "pending" && log.task) void pollGenerationLog(log);
        }
    };

    const pollGenerationLog = async (log: GenerationLog, configOverride?: AiConfig, agentTaskId?: string) => {
        if (!mountedRef.current || !log.task || activeLogIdsRef.current.has(log.id)) return;
        activeLogIdsRef.current.add(log.id);
        const controller = new AbortController();
        pollControllersRef.current.set(log.id, controller);
        setRunning(true);
        setStartedAt((value) => value || performance.now());
        setResults((value) => (value.length ? value : [{ id: log.id, status: "pending" }]));
        const taskConfig = buildVideoConfig({ ...effectiveConfig, ...log.config }, log.task.model || log.model);
        try {
            if (log.status !== "pending") await saveLog({ ...log, status: "pending", error: undefined }, false);
            const result = await waitForVideoGenerationTask(configOverride || taskConfig, log.task, { signal: controller.signal });
            const stored = await storeGeneratedVideo(result);
            if (controller.signal.aborted) return;
            const nextVideo: GeneratedVideo = {
                id: nanoid(),
                url: stored.url,
                storageKey: stored.storageKey,
                durationMs: Date.now() - log.createdAt,
                width: stored.width || 1280,
                height: stored.height || 720,
                bytes: stored.bytes,
                mimeType: stored.mimeType,
            };
            setResults([{ id: nextVideo.id, status: "success", video: nextVideo }]);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "succeeded", successCount: 1, failCount: 0, error: undefined });
            await saveLog({ ...log, status: "success", durationMs: nextVideo.durationMs, video: nextVideo, error: undefined });
            message.success(t("videoWorkbench.generated"));
        } catch (error) {
            if (controller.signal.aborted) return;
            const errorMessage = videoErrorText(error instanceof Error ? error.message : t("workbench.generationFailed"));
            setResults([{ id: log.id, status: "failed", error: errorMessage }]);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", successCount: 0, failCount: 1, error: errorMessage });
            await saveLog({ ...log, status: "failed", durationMs: Date.now() - log.createdAt, error: errorMessage });
            message.error(errorMessage);
        } finally {
            activeLogIdsRef.current.delete(log.id);
            pollControllersRef.current.delete(log.id);
            if (!activeLogIdsRef.current.size) {
                setRunning(false);
                setStartedAt(0);
            }
        }
    };

    const previewGenerationLog = (log: GenerationLog) => {
        setPreviewLog(log);
        setLogsOpen(false);
        setPrompt(log.prompt);
        setReferences(log.references || []);
        setVideos(log.sourceVideoUrl ? [] : log.videos || []);
        setAudios(log.audios || []);
        setSourceVideoUrl(log.sourceVideoUrl || "");
        setMaterialFeedback(log.feedback);
        if (log.config.videoModel || log.model) updateConfig("videoModel", log.config.videoModel || log.model);
        if (log.config.size) updateConfig("size", log.config.size);
        if (log.config.vquality) updateConfig("vquality", log.config.vquality);
        if (log.config.videoSeconds) updateConfig("videoSeconds", log.config.videoSeconds);
        if (log.config.videoGenerateAudio) updateConfig("videoGenerateAudio", log.config.videoGenerateAudio);
        if (log.config.videoWatermark) updateConfig("videoWatermark", log.config.videoWatermark);
        if (log.config.videoMode) updateConfig("videoMode", log.config.videoMode);
        setResults(log.status === "pending" ? [{ id: log.id, status: "pending" }] : log.video ? [{ id: log.video.id, status: "success", video: log.video }] : [{ id: log.id, status: "failed", error: log.error || t("workbench.generationFailed"), feedback: log.feedback }]);
    };

    return (
        <div className="flex h-full flex-col overflow-hidden bg-stone-50 text-stone-900 dark:bg-stone-950 dark:text-stone-100">
            <main className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto p-3 lg:grid-cols-[300px_minmax(0,1fr)] lg:overflow-hidden xl:grid-cols-[320px_minmax(0,1fr)]">
                <aside className="thin-scrollbar hidden min-h-0 overflow-y-auto rounded-lg border border-stone-200 bg-card p-4 shadow-sm dark:border-stone-800 lg:block">
                    <LogPanel logs={logs} selectedLogIds={selectedLogIds} activeLogId={previewLog?.id} onSelectedLogIdsChange={setSelectedLogIds} onCreateSession={createSession} onDeleteSelected={() => setDeleteConfirmOpen(true)} onPreviewLog={previewGenerationLog} />
                </aside>

                <section className="grid min-w-0 gap-3 lg:min-h-0 lg:overflow-hidden xl:grid-cols-[420px_minmax(0,1fr)]">
                    <div className="thin-scrollbar flex min-w-0 flex-col rounded-lg border border-stone-200 bg-card p-4 shadow-sm dark:border-stone-800 lg:min-h-0 lg:overflow-y-auto">
                        <div className="flex items-start justify-between gap-3">
                            <h1 className="text-2xl font-semibold text-stone-950 dark:text-stone-100">{t("videoWorkbench.title")}</h1>
                            <div className="flex shrink-0 gap-2 lg:hidden">
                                <Button icon={<History className="size-4" />} onClick={() => setLogsOpen(true)}>
                                    {t("workbench.logs")}
                                </Button>
                                <Button icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                    {t("workbench.settings")}
                                </Button>
                            </div>
                        </div>

                        <div className="mt-6 space-y-5">
                            {upscaling ? <section className="space-y-2">
                                <VideoSourceField value={sourceVideoUrl} onChange={setSourceVideoUrl} />
                                <VideoMaterialChecks check={check} onRetry={check.retry} feedback={check.feedback} />
                            </section> : <>
                            <div>
                                <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                                    <span className="text-base font-semibold">{t("workbench.prompt")}</span>
                                    <div className="flex flex-wrap gap-2">
                                        <Button size="small" icon={<BookOpen className="size-3.5" />} onClick={() => setPromptDialogOpen(true)}>
                                            {t("workbench.viewPrompts")}
                                        </Button>
                                        <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => setAssetPickerOpen(true)}>
                                            {t("workbench.viewAssets")}
                                        </Button>
                                    </div>
                                </div>
                                <Input.TextArea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={7} placeholder={t("videoWorkbench.promptPlaceholder")} />
                            </div>

                            <div className="min-w-0">
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-base font-semibold">{videoAccepted || audioAccepted ? "参考素材" : t("videoWorkbench.references")}</span>
                                    <div className="flex gap-2">
                                        <Button size="small" icon={<ClipboardPaste className="size-3.5" />} onClick={() => void addReferencesFromClipboard()}>
                                            {t("workbench.clipboard")}
                                        </Button>
                                        <Button size="small" icon={<Upload className="size-3.5" />} onClick={() => fileInputRef.current?.click()}>
                                            {t("workbench.upload")}
                                        </Button>
                                    </div>
                                </div>
                                <div
                                    className={`hover-scrollbar hover-scrollbar-hint flex min-h-24 w-full min-w-0 max-w-full gap-2 overflow-x-scroll overflow-y-hidden rounded-lg border border-dashed p-2 pb-3 overscroll-x-contain transition-colors ${referenceDragTarget ? "border-stone-900 bg-stone-100/80 dark:border-stone-100 dark:bg-stone-900/80" : "border-stone-300 dark:border-stone-700"}`}
                                    onDragEnter={handleReferenceDragEnter}
                                    onDragOver={(event) => {
                                        event.preventDefault();
                                        event.dataTransfer.dropEffect = "copy";
                                    }}
                                    onDragLeave={handleReferenceDragLeave}
                                    onDrop={handleReferenceDrop}
                                >
                                    {references.map((item, index) => {
                                        const entry = check.checks.find(candidate => candidate.material.source.id === item.id);
                                        const issues = entry?.issues.length;
                                        return <div key={item.id} className={issues ? 'w-44 shrink-0 space-y-1 rounded-md border border-destructive/40 p-1.5' : 'w-20 shrink-0'}>
                                            <div className="group relative size-20 overflow-hidden rounded-md border">
                                                <img src={previewUrlFor(item.storageKey) || item.dataUrl} alt={entry?.material.name || '参考图'} className="size-full object-cover" />
                                                <span className="absolute left-1 top-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">{index + 1}</span>
                                                <ReferenceOrderButtons index={index} total={references.length} onMove={(offset) => setReferences((value) => moveListItem(value, index, offset))} />
                                                <button type="button" className="absolute right-1 top-1 flex size-6 items-center justify-center rounded bg-black/60 text-white" onClick={() => {
                                                    if (unpersisted.current.delete(item.dataUrl)) URL.revokeObjectURL(item.dataUrl);
                                                    setReferences(value => value.filter(ref => ref.id !== item.id));
                                                }} aria-label={t("videoWorkbench.removeImage")}>
                                                    <Trash2 className="size-3.5" />
                                                </button>
                                            </div>
                                            {entry && Boolean(issues) && <div className="space-y-1">
                                                <p className="m-0! text-xs font-medium break-all">{entry.material.label} · {entry.material.name}</p>
                                                <MaterialHints item={entry} />
                                            </div>}
                                        </div>;
                                    })}
                                    {!references.length && !videos.length && !audios.length ? <div className="flex min-w-full items-center justify-center text-sm text-stone-500">{videoAccepted || audioAccepted ? "拖入图片或模型支持的影音文件" : !referenceImageLimit ? t('videoWorkbench.referenceLimit', { count: 0 }) : referenceDragTarget ? t("videoWorkbench.dropReferences") : t("videoWorkbench.noImages", { count: referenceImageLimit })}</div> : null}
                                </div>
                                {(videos.length > 0 || audios.length > 0) && <div className="mt-2 grid gap-1.5">
                                    {([...videos.map(item => ({ item, kind: "video" })), ...audios.map(item => ({ item, kind: "audio" }))]).map(({ item, kind }, index) => (
                                        <div key={item.id} className="flex min-w-0 items-center gap-2 rounded-md border border-border px-2 py-1 text-xs">
                                            <span className="min-w-0 flex-1 truncate">{materialName(item.name, kind === "video" ? "参考视频" : "参考音频")}</span>
                                            <Button type="text" size="small" icon={<Trash2 size={13} />} aria-label={`移除参考素材 ${index + 1}`}
                                                onClick={() => kind === "video" ? setVideos(items => items.filter(entry => entry.id !== item.id)) : setAudios(items => items.filter(entry => entry.id !== item.id))} />
                                        </div>
                                    ))}
                                </div>}
                                <VideoMaterialChecks check={check} onRetry={check.retry} feedback={check.feedback} />
                            </div>
                            </>}

                            <GenerationSettings config={effectiveConfig} inputs={inputs} model={model} updateConfig={updateConfig}
                                openConfigDialog={openConfigDialog} onOpenParameters={() => setSettingsOpen(true)} />
                        </div>

                        <div className="mt-auto pt-6">
                            {promptError && <p role="status" className="mb-2 text-xs text-muted-foreground">{promptError}</p>}
                            <Button type="primary" size="large" block icon={<Sparkles className="size-4" />} loading={running} disabled={!canGenerate || running} onClick={() => void generate()}>
                                {upscaling ? "开始超分" : t("workbench.generate")}
                            </Button>
                        </div>
                    </div>

                    <div className="thin-scrollbar rounded-lg border border-stone-200 bg-card p-4 shadow-sm dark:border-stone-800 lg:min-h-0 lg:overflow-y-auto lg:p-5">
                        <div className="mb-4 flex items-center justify-between gap-3">
                            <h2 className="text-xl font-semibold">{t("workbench.results")}</h2>
                            {running ? <Tag className="m-0 px-2 py-1">{t("workbench.waiting", { time: formatDuration(elapsedMs) })}</Tag> : null}
                        </div>
                        {results.length ? (
                            <div className="grid gap-4">
                                {results.map((result) => {
                                    if (result.status === 'success' && result.video) return <ResultVideoCard key={result.id} video={result.video} onDownload={downloadVideo} onSaveAsset={saveResultToAssets} />;
                                    if (result.status !== 'failed') return <PendingVideoCard key={result.id} />;
                                    const log = logs.find(item => item.id === result.id && item.task?.id);
                                    return <FailedVideoCard key={result.id} error={result.error || t('workbench.generationFailed')} feedback={result.feedback}
                                        onRetry={log ? () => void pollGenerationLog(log) : undefined} />;
                                })}
                            </div>
                        ) : (
                            <div className="flex min-h-[320px] flex-col items-center justify-center rounded-lg border border-dashed border-stone-300 text-center dark:border-stone-700 lg:min-h-[560px]">
                                <VideoIcon className="mb-4 size-11 text-stone-400" />
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("videoWorkbench.empty")} />
                            </div>
                        )}
                    </div>
                </section>
            </main>
            <input
                ref={fileInputRef}
                type="file"
                accept={["image/*", ...(videoAccepted ? ["video/*"] : []), ...(audioAccepted ? ["audio/*"] : [])].join(",")}
                multiple
                className="hidden"
                onChange={(event) => {
                    void addReferences(event.target.files);
                    event.target.value = "";
                }}
            />
            <Drawer title={t("workbench.logs")} placement="bottom" size="large" open={logsOpen} onClose={() => setLogsOpen(false)}>
                <LogPanel logs={logs} selectedLogIds={selectedLogIds} activeLogId={previewLog?.id} onSelectedLogIdsChange={setSelectedLogIds} onCreateSession={createSession} onDeleteSelected={() => setDeleteConfirmOpen(true)} onPreviewLog={previewGenerationLog} />
            </Drawer>
            <Drawer title={t("workbench.settings")} placement="bottom" height="82vh" open={settingsOpen} onClose={() => setSettingsOpen(false)}>
                <div className="pb-4">
                    <GenerationSettings config={effectiveConfig} inputs={inputs} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} visible={settingsOpen} />
                </div>
            </Drawer>
            <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} />
            <AssetPickerModal open={assetPickerOpen} defaultTab="my-assets" onInsert={(payload) => void insertPickedAsset(payload)} onClose={() => setAssetPickerOpen(false)} />
            <Modal title={t("workbench.deleteLogs")} open={deleteConfirmOpen} onCancel={() => setDeleteConfirmOpen(false)} onOk={deleteSelectedLogs} okText={t("common.delete")} okButtonProps={{ danger: true }} cancelText={t("common.cancel")}>
                {t("workbench.deleteLogsConfirm", { count: selectedLogIds.length })}
            </Modal>
        </div>
    );
}

function GenerationSettings({ config, inputs, model, updateConfig, openConfigDialog, onOpenParameters, visible }: {
    config: AiConfig;
    inputs: VideoReferenceSummary;
    model: string;
    updateConfig: UpdateAiConfig;
    openConfigDialog: (shouldPromptContinue?: boolean) => void;
    onOpenParameters?: () => void;
    visible?: boolean;
}) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const { t } = useTranslation();
    const seconds = getVideoModelInfo(config, model) ? config.videoSeconds : normalizeVideoSeconds(config.videoSeconds);

    return (
        <div data-workbench-video-model className="min-w-0 space-y-3">
            <label className="block">
                <span className="mb-2 block text-base font-semibold">{t("workbench.model")}</span>
                <ModelPicker config={config} value={model} onChange={(value) => updateConfig("videoModel", value)}
                    capability="video" layout="detailed" fullWidth onMissingConfig={() => openConfigDialog(false)} />
            </label>
            {onOpenParameters && <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-lg border border-border px-3 py-1.5 text-xs sm:hidden">
                <span className="min-w-0 flex-1 leading-5 text-muted-foreground [overflow-wrap:anywhere]">
                    {videoResolutionLabel(config.vquality)} · {videoSizeLabel(config.size)} · {seconds}s · {videoModeLabel(config.videoMode)}
                </span>
                <Button size="small" type="text" icon={<SlidersHorizontal className="size-4" />} onClick={onOpenParameters}>{t("workbench.adjust")}</Button>
            </div>}
            <div className={onOpenParameters ? "hidden sm:block" : undefined}>
                <VideoSettingsPanel config={{ ...config, model }} inputs={inputs} onConfigChange={(key, value) => updateConfig(key, value)}
                    theme={theme} showTitle={false} showModelSummary={false} visible={visible} className="space-y-4" />
            </div>
        </div>
    );
}

function ResultVideoCard({ video, onDownload, onSaveAsset }: { video: GeneratedVideo; onDownload: (video: GeneratedVideo) => void; onSaveAsset: (video: GeneratedVideo) => void }) {
    const { t } = useTranslation();
    return (
        <div className="overflow-hidden rounded-lg border border-stone-200 bg-background dark:border-stone-800">
            <video src={video.url} controls className="aspect-video w-full bg-black object-contain" />
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-stone-200 px-3 py-2.5 dark:border-stone-800">
                <div className="flex min-w-0 flex-wrap gap-x-2 gap-y-1 text-xs text-stone-500 dark:text-stone-400">
                    <span>
                        {video.width}x{video.height}
                    </span>
                    <span>{formatBytes(video.bytes)}</span>
                    <span>{formatDuration(video.durationMs)}</span>
                </div>
                <div className="flex shrink-0 gap-1">
                    <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => onSaveAsset(video)}>
                        {t("common.addToAssets")}
                    </Button>
                    <Button size="small" icon={<Download className="size-3.5" />} onClick={() => onDownload(video)}>
                        {t("common.download")}
                    </Button>
                </div>
            </div>
        </div>
    );
}

function PendingVideoCard() {
    const { t } = useTranslation();
    return (
        <div className="relative aspect-video overflow-hidden rounded-lg border border-dashed border-stone-300 bg-stone-50 dark:border-stone-700 dark:bg-stone-900">
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-stone-500 dark:text-stone-400">
                <LoaderCircle className="size-6 animate-spin" />
                <span>{t("workbench.generating")}</span>
            </div>
        </div>
    );
}

function FailedVideoCard({ error, onRetry, feedback }: { error: string; onRetry?: () => void; feedback?: VideoMaterialFeedback }) {
    const { t } = useTranslation();
    return (
        <div className="overflow-hidden rounded-lg border border-red-200 bg-red-50 dark:border-red-950 dark:bg-red-950/20">
            <div className="flex aspect-video flex-col items-center justify-center gap-3 p-5 text-center">
                <div className="text-sm font-medium text-red-600 dark:text-red-300">{t("workbench.failed")}</div>
                {!feedback && <Typography.Paragraph ellipsis={{ rows: 4 }} className="!mb-0 !text-xs !text-red-500 dark:!text-red-300">
                    {videoErrorText(error)}
                </Typography.Paragraph>}
                <VideoMaterialFeedbackNotice feedback={feedback} />
            </div>
            {onRetry && <div className="flex justify-end border-t border-red-200 p-3 dark:border-red-950">
                <Button size="small" danger onClick={onRetry}>
                    查询原任务
                </Button>
            </div>}
        </div>
    );
}

function LogPanel({
    logs,
    selectedLogIds,
    activeLogId,
    onSelectedLogIdsChange,
    onCreateSession,
    onDeleteSelected,
    onPreviewLog,
}: {
    logs: GenerationLog[];
    selectedLogIds: string[];
    activeLogId?: string;
    onSelectedLogIdsChange: (ids: string[]) => void;
    onCreateSession: () => void;
    onDeleteSelected: () => void;
    onPreviewLog: (log: GenerationLog) => void;
}) {
    const { t } = useTranslation();
    const allSelected = Boolean(logs.length) && selectedLogIds.length === logs.length;
    const toggleAll = () => onSelectedLogIdsChange(allSelected ? [] : logs.map((log) => log.id));

    return (
        <>
            <div className="mb-3 flex items-center justify-between gap-3">
                <h2 className="text-base font-semibold">{t("workbench.logs")}</h2>
                <Tag className="m-0">{logs.length}</Tag>
            </div>
            <div className="mb-4 flex flex-wrap gap-2">
                <Button size="small" icon={<Plus className="size-3.5" />} onClick={onCreateSession}>
                    {t("workbench.new")}
                </Button>
                <Button size="small" icon={<CheckSquare className="size-3.5" />} disabled={!logs.length} onClick={toggleAll}>
                    {allSelected ? t("common.cancel") : t("workbench.selectAll")}
                </Button>
                <Button size="small" danger icon={<Trash2 className="size-3.5" />} disabled={!selectedLogIds.length} onClick={onDeleteSelected}>
                    {t("common.delete")}
                </Button>
            </div>
            <div className="space-y-3">
                {logs.map((log) => (
                    <LogCard key={log.id} log={log} selected={selectedLogIds.includes(log.id)} active={activeLogId === log.id} onSelectedChange={(checked) => onSelectedLogIdsChange(checked ? [...selectedLogIds, log.id] : selectedLogIds.filter((id) => id !== log.id))} onClick={() => onPreviewLog(log)} />
                ))}
                {!logs.length ? <div className="flex min-h-48 items-center justify-center rounded-lg border border-dashed border-stone-300 text-center text-sm text-stone-500 dark:border-stone-700">{t("workbench.noLogs")}</div> : null}
            </div>
        </>
    );
}

function LogCard({ log, selected, active, onSelectedChange, onClick }: { log: GenerationLog; selected: boolean; active: boolean; onSelectedChange: (checked: boolean) => void; onClick: () => void }) {
    const { t } = useTranslation();
    return (
        <button type="button" className={`block w-full rounded-lg border p-2 text-left transition ${active ? "border-stone-900 bg-blue-50 dark:border-stone-100 dark:bg-blue-950/20" : "border-stone-200 bg-background hover:bg-stone-50 dark:border-stone-800 dark:hover:bg-stone-900"}`} onClick={onClick}>
            <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2">
                <Checkbox className="mt-0.5" checked={selected} onClick={(event) => event.stopPropagation()} onChange={(event) => onSelectedChange(event.target.checked)} />
                <div className="min-w-0">
                    <div className="truncate text-sm font-semibold leading-5">{log.title}</div>
                    <div className="mt-2 flex flex-wrap gap-1">
                        <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none">{log.size}</Tag>
                        <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none">{videoResolutionLabel(log.resolution)}</Tag>
                        <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none">{log.seconds}s</Tag>
                    </div>
                </div>
                <div className="grid justify-items-end gap-2">
                    <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none" color={log.status === "success" ? "blue" : log.status === "pending" ? "processing" : "red"}>
                        {t(`workbench.${log.status === "success" ? "success" : log.status === "pending" ? "generating" : "failed"}`)}
                    </Tag>
                    <Tag className="m-0 flex h-6 items-center rounded-md px-1.5 text-xs leading-none" color="green">
                        {formatDuration(log.durationMs)}
                    </Tag>
                </div>
            </div>
        </button>
    );
}

async function readStoredLogs() {
    if (typeof window === "undefined") return [];
    try {
        const logs: GenerationLog[] = [];
        await logStore.iterate<GenerationLog, void>((value) => {
            logs.push(value);
        });
        return (await Promise.all(logs.map(normalizeLog))).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    } catch {
        return [];
    }
}

async function normalizeLog(log: Partial<GenerationLog>): Promise<GenerationLog> {
    const video = log.video?.storageKey ? { ...log.video, url: await resolveMediaUrl(log.video.storageKey, log.video.url) } : log.video;
    const references = await Promise.all(
        (log.references || []).map(async (item) => {
            void ensureImagePreview(item.storageKey);
            return { ...item, dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl) };
        }),
    );
    const config = normalizeLogConfig(log);
    return {
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || i18n.t("workbench.untitled"),
        prompt: log.prompt || "",
        time: log.time || new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model: log.model || config.videoModel || "",
        config,
        references,
        videos: log.videos,
        audios: log.audios,
        sourceVideoUrl: log.sourceVideoUrl,
        durationMs: log.durationMs || 0,
        size: log.size || config.size || "",
        resolution: normalizeResolution(log.resolution || config.vquality || ""),
        seconds: log.seconds || config.videoSeconds || "",
        status: log.status || "success",
        task: log.task,
        video,
        error: log.error ? videoErrorText(log.error) : undefined,
        feedback: log.feedback,
    };
}

function serializeLog(log: GenerationLog): GenerationLog {
    return {
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        videos: log.videos?.map(item => ({ ...item, url: item.storageKey ? "" : item.url })),
        audios: log.audios?.map(item => ({ ...item, url: item.storageKey ? "" : item.url })),
        video: log.video?.storageKey ? { ...log.video, url: "" } : log.video,
    };
}

function moveListItem<T>(items: T[], index: number, offset: number) {
    const targetIndex = index + offset;
    if (targetIndex < 0 || targetIndex >= items.length) return items;
    const next = [...items];
    [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
    return next;
}

function ReferenceOrderButtons({ index, total, onMove }: { index: number; total: number; onMove: (offset: number) => void }) {
    if (total <= 1) return null;
    return (
        <div className="absolute inset-x-1 bottom-1 flex justify-between">
            <Button size="small" className="!h-6 !w-6 !min-w-6 !rounded-full !bg-white/85 !p-0 !shadow-sm" icon={<ArrowLeft className="size-3" />} disabled={index <= 0} onClick={() => onMove(-1)} />
            <Button size="small" className="!h-6 !w-6 !min-w-6 !rounded-full !bg-white/85 !p-0 !shadow-sm" icon={<ArrowRight className="size-3" />} disabled={index >= total - 1} onClick={() => onMove(1)} />
        </div>
    );
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        videoModel: log.config?.videoModel || log.model || "",
        size: log.config?.size || log.size || "",
        vquality: normalizeResolution(log.config?.vquality || log.resolution || ""),
        videoSeconds: log.config?.videoSeconds || log.seconds || "",
        videoGenerateAudio: log.config?.videoGenerateAudio || "true",
        videoWatermark: log.config?.videoWatermark || "false",
        videoMode: log.config?.videoMode === "reference" ? "reference" : "frames",
        ...videoAdvancedOptions(log.config || {}),
    };
}

function buildLog({ prompt, model, config, references, videos, audios, sourceVideoUrl, durationMs, status, task, video, error }: {
    prompt: string; model: string; config: AiConfig; references: ReferenceImage[]; videos?: ReferenceVideo[]; audios?: ReferenceAudio[];
    sourceVideoUrl?: string; durationMs: number; status: GenerationLog["status"]; task?: VideoGenerationTask; video?: GeneratedVideo; error?: string;
}): GenerationLog {
    const logConfig = {
        model: config.model,
        videoModel: config.videoModel,
        size: config.size,
        vquality: normalizeResolution(config.vquality),
        videoSeconds: config.videoSeconds,
        videoGenerateAudio: config.videoGenerateAudio,
        videoWatermark: config.videoWatermark,
        videoMode: config.videoMode === "reference" ? "reference" : "frames",
        ...videoAdvancedOptions(config),
    };
    return {
        id: nanoid(),
        createdAt: Date.now(),
        title: prompt.slice(0, 12) || i18n.t("workbench.untitled"),
        prompt,
        time: new Date().toLocaleString(i18n.resolvedLanguage, { hour12: false }),
        model,
        config: logConfig,
        references,
        videos: sourceVideoUrl ? undefined : videos,
        audios,
        sourceVideoUrl,
        durationMs,
        size: logConfig.size,
        resolution: logConfig.vquality,
        seconds: logConfig.videoSeconds,
        status,
        task,
        video,
        error,
    };
}

function buildVideoConfig(config: AiConfig, model: string): AiConfig {
    if (getVideoModelInfo(config, model)) return { ...config, model, videoModel: model };
    return {
        ...config,
        model,
        videoModel: model,
        size: normalizeVideoSize(config.size),
        videoSeconds: normalizeVideoSeconds(config.videoSeconds),
        vquality: normalizeResolution(config.vquality),
        videoGenerateAudio: String(boolConfig(config.videoGenerateAudio, true)),
        videoWatermark: String(boolConfig(config.videoWatermark, false)),
        videoMode: config.videoMode === "reference" ? "reference" : "frames",
    };
}

function normalizeVideoSeconds(value: string) {
    if (String(value).trim() === "-1") return "-1";
    return clampVideoSeconds(value);
}

function normalizeVideoSize(value: string) {
    return normalizeVideoSizeValue(value);
}

function normalizeResolution(value: string) {
    return normalizeVideoResolutionValue(value);
}
