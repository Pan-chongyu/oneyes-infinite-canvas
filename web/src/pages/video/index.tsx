import { BookOpen, ClipboardPaste, Eye, Film, FolderPlus, History, PencilLine, Plus, SlidersHorizontal, Sparkles, Upload, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { App, Button, Checkbox, Drawer } from "antd";
import { nanoid } from "nanoid";
import { useTranslation } from "react-i18next";

import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { CanvasResourceMentionTextarea } from "@/components/canvas/canvas-resource-mention-textarea";
import { ModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { VideoSettingsPanel, normalizeVideoResolutionValue, normalizeVideoSizeValue, videoModeLabel, videoResolutionLabel, videoSecondsLabel, videoSizeLabel } from "@/components/video-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { readSystemClipboard } from "@/lib/canvas/system-clipboard";
import { clampVideoSeconds } from "@/lib/media-size";
import { getVideoModelInfo, hasExtensionSource, videoInputLimits, videoModelConfigError, videoModelPromptError } from "@/lib/video-model-info";
import { videoReferenceFileLimit } from "@/lib/video-material-policy";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { type VideoReferenceSummary } from "@/lib/video-capabilities";
import { sourceVideoReference } from "@/lib/video-source-link";
import { videoTaskStatus } from "@/components/layout/video-task-status";
import { useVideoRecoveryStore } from "@/services/video-recovery";
import { VideoSourceField } from "@/components/video-source-field";
import { resolveMediaUrl, uploadMediaFile } from "@/services/file-storage";
import { resolveImageUrl, previewUrlFor, getImagePreviewRevision, subscribeImagePreviews, uploadImage } from "@/services/image-storage";
import { runVideoModels } from "@/services/api/video-routing";
import { videoRouteInput, type VideoRouteInput } from "@/lib/video-routing";
import { createVideoGenerationTask, waitForVideoGenerationTask, storeGeneratedVideo } from "@/services/api/video";
import { materialSnapshot, referenceCheckBlocks, requiresPublicReference, VideoReferenceCheckError } from "@/services/api/video-reference-check";
import { useVideoReferenceCheck } from "@/hooks/use-video-reference-check";
import { VideoMaterialChecks } from "@/components/video-material-checks";
import type { VideoMaterialFeedback } from "../../../../desktop/video-diagnostics.mjs";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import { boolConfig, isModelUnavailable, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useVideoCatalogStore } from "@/stores/use-video-catalog-store";
import { videoErrorText } from "@/lib/video-display-text";
import { useThemeStore } from "@/stores/use-theme-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { localPreviewUrl, studioReferencePlan, remapStudioMentions, studioMention } from "./studio-references";
import { buildLog, logStore, readStoredLogs, restoreReferences, reuseVideoConfig, serializeLog, type GenerationLog } from "./studio-history";
import { HistoryPanel } from "./components/history-panel";
import { ReferencePreview, ReferenceStrip, type StudioItem } from "./components/studio-media";
import { PendingVideo, StudioResult, VideoTaskLink } from "./components/studio-result";
import "./studio.css";

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

export default function VideoPage() {
    const { message, modal } = App.useApp();
    const { t, i18n } = useTranslation();
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const promptRef = useRef<HTMLTextAreaElement>(null);
    const stageRef = useRef<HTMLElement>(null);
    const editorRef = useRef<HTMLDivElement>(null);
    const dragDepthRef = useRef(0);
    const pollControllersRef = useRef(new Map<string, AbortController>());
    const mountedRef = useRef(true);
    const effectiveConfig = useEffectiveConfig("video");
    const updateConfig = useConfigStore(state => state.updateConfig);
    const isAiConfigReady = useConfigStore(state => state.isAiConfigReady);
    const openConfigDialog = useConfigStore(state => state.openConfigDialog);
    const [prompt, setPrompt] = useState("");
    const [onlyMentioned, setOnlyMentioned] = useState(false);
    const [sourceVideoUrl, setSourceVideoUrl] = useState("");
    const [references, setReferences] = useState<ReferenceImage[]>([]);
    const [videos, setVideos] = useState<ReferenceVideo[]>([]);
    const [audios, setAudios] = useState<ReferenceAudio[]>([]);
    const submission = useRef<AbortController | null>(null);
    const [materialFeedback, setMaterialFeedback] = useState<VideoMaterialFeedback>();
    const [logs, setLogs] = useState<GenerationLog[]>([]);
    const [submitting, setSubmitting] = useState(false);
    const [routeProgress, setRouteProgress] = useState("");
    const [importing, setImporting] = useState(false);
    const importingRef = useRef(false);
    const [logsOpen, setLogsOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [submissionStarted, setSubmissionStarted] = useState(0);
    const [elapsedMs, setElapsedMs] = useState(0);
    const [previewLogId, setPreviewLogId] = useState<string>();
    const [selectedMediaId, setSelectedMediaId] = useState<string>();
    const [referenceDragTarget, setReferenceDragTarget] = useState(false);
    const [autoRunToken, setAutoRunToken] = useState(0);
    const videoCommand = useWorkbenchAgentStore(state => state.videoCommand);
    const clearVideoCommand = useWorkbenchAgentStore(state => state.clearVideoCommand);
    const updateAgentTask = useWorkbenchAgentStore(state => state.updateTask);
    const processedCommandRef = useRef(0);
    const agentTaskIdRef = useRef<string | undefined>(undefined);

    const model = effectiveConfig.videoModel;
    useVideoCatalogStore(state => state.catalog);
    useModelCatalogStore(state => state.discoveryVersion);
    const modelInfo = getVideoModelInfo(effectiveConfig, model);
    const upscaling = modelInfo?.parameters?.duration_follows_input;
    const uploadedMedia = modelInfo?.parameters?.reference_input_types?.includes("file_upload");
    const accepts = (kind: "video" | "audio") => Boolean(!upscaling && modelInfo?.referenceLimits[`${kind}s`] &&
        videoReferenceFileLimit(modelInfo, kind) !== 0 && !requiresPublicReference(modelInfo, kind));
    const videoAccepted = accepts("video");
    const audioAccepted = accepts("audio");
    const imageAccepted = !upscaling && (!modelInfo || modelInfo.referenceLimits.images !== 0 && videoReferenceFileLimit(modelInfo, "image") !== 0);
    const allowed = [imageAccepted && "image", videoAccepted && "video", audioAccepted && "audio"].filter(Boolean) as ("image" | "audio" | "video")[];
    const requestConfig = buildVideoConfig(effectiveConfig, model);
    const inputLimits = modelInfo && videoInputLimits(modelInfo, requestConfig);
    const draft = { referenceImages: references, referenceVideos: videos, referenceAudios: audios };
    const selective = !upscaling && onlyMentioned && Boolean(references.length + videos.length + audios.length);
    const plan = studioReferencePlan(upscaling ? "" : prompt.trim(), draft, selective);
    const referenceSet = upscaling ? { referenceImages: [], referenceVideos: sourceVideoReference(sourceVideoUrl), referenceAudios: [] } : plan.references;
    const check = useVideoReferenceCheck(requestConfig, referenceSet, materialFeedback);
    const materials = upscaling ? [] : selective ? materialSnapshot(requestConfig, draft).materials : check.checks.map(item => item.material);
    const inputs = { imageCount: referenceSet.referenceImages.length, audioCount: referenceSet.referenceAudios.length, videoCount: referenceSet.referenceVideos.length };
    const currentForm = useRef({ requestConfig, referenceSet, prompt: "" });
    const { text, missing } = plan;
    currentForm.current = { requestConfig, referenceSet, prompt: text };
    const hasInput = upscaling ? inputs.videoCount > 0 : Boolean(text || uploadedMedia && (inputs.imageCount + inputs.videoCount + inputs.audioCount));
    const unavailable = model && isModelUnavailable(effectiveConfig, model, "video");
    const incompleteMention = !upscaling && /(^|[^\w@＠])[@＠]$/u.test(text);
    const promptError = incompleteMention ? t(materials.length ? "videoWorkbench.mentionPick" : "videoWorkbench.mentionEmpty") :
        missing ? t("videoWorkbench.mentionMissing", { label: missing }) :
        selective && !check.checks.length ? t("videoWorkbench.mustMention") :
        !unavailable && model && (videoModelConfigError(requestConfig, model, inputs) || (hasInput ? videoModelPromptError(modelInfo, text, requestConfig) : undefined));
    const hasDraft = Boolean(prompt || sourceVideoUrl || references.length || videos.length || audios.length);
    const busy = submitting || importing;
    const previewLog = logs.find(log => log.id === previewLogId);
    const pending = logs.find(log => log.status === "pending");
    const running = submitting || Boolean(pending || routeProgress);
    const startedAt = submitting ? submissionStarted : (previewLog?.status === "pending" ? previewLog.createdAt : pending?.createdAt);
    const canGenerate = Boolean(hasInput && model && !promptError && !referenceCheckBlocks(check) && !unavailable && !busy && !running);
    const frames = requestConfig.videoMode === "frames" && modelInfo?.modes.includes("frames");
    const items: StudioItem[] = materials.map(material => {
        const checked = check.checks.find(entry => entry.material.key === material.key);
        const index = checked?.material.index;
        const role = material.kind === "video" && index === 0 && hasExtensionSource(modelInfo, requestConfig)
            ? t("videoWorkbench.extensionSource") : material.kind === "image" && frames && index !== undefined && index < 2 ?
            t(index === 1 || inputs.imageCount === 1 && requestConfig.videoFrameRole === "last" && modelInfo?.parameters?.tail_frame_without_first ?
                "videoWorkbench.lastFrame" : "videoWorkbench.firstFrame") : undefined;
        const thumbnail = material.kind === "image" ? previewUrlFor(material.source.storageKey) : undefined;
        const mention = studioMention(material, i18n.resolvedLanguage?.startsWith("en") || false, thumbnail || localPreviewUrl(material.url));
        const unreadable = checked && !material.url && !material.source.storageKey && !material.fileId;
        const issues = unreadable ? [{ text: t("videoWorkbench.reimport") }] : checked?.issues || [];
        return { ...checked, material, mention, issues, role, included: Boolean(checked) };
    });
    const displayCheck = { ...check, checks: items.filter(item => item.included) };
    const selected = items.find(item => item.material.source.id === selectedMediaId) || items[0];
    const canChangeMode = frames && modelInfo?.modes.includes("reference") &&
        (inputs.videoCount > 0 || inputs.audioCount > 0 || inputs.imageCount > (modelInfo?.parameters?.last_frame_supported === false ? 1 : 2));
    const hint = !model ? t("videoWorkbench.needModel") : unavailable ? t("videoWorkbench.notAvailable") : promptError ||
        (referenceCheckBlocks(check) ? t(check.pending ? "videoWorkbench.check" : "videoWorkbench.fix") :
            !hasInput && t(upscaling ? "videoWorkbench.uploadSource" : "videoWorkbench.generateNoPrompt"));

    useEffect(() => {
        if (!running || !startedAt) return;
        const tick = () => setElapsedMs(Math.max(0, Date.now() - startedAt));
        tick();
        const timer = window.setInterval(tick, 1000);
        return () => window.clearInterval(timer);
    }, [running, startedAt]);

    useEffect(() => {
        mountedRef.current = true;
        let active = true;
        void readStoredLogs().then(saved => {
            if (!active) return;
            setLogs(current => [...current, ...saved.filter(log => !current.some(item => item.id === log.id))]);
            const latest = saved.find(log => log.status === "pending" && log.task?.id);
            const form = currentForm.current;
            if (latest && !submission.current && !form.prompt && !form.referenceSet.referenceImages.length &&
                !form.referenceSet.referenceVideos.length && !form.referenceSet.referenceAudios.length) {
                setPreviewLogId(id => id || latest.id);
            }
            for (const log of saved) if (log.status === "pending" && log.task?.id) void pollGenerationLog(log);
        }).catch(() => { if (active) message.error(t("videoWorkbench.historyError")); });
        return () => {
            active = false;
            mountedRef.current = false;
            submission.current?.abort();
            pollControllersRef.current.forEach(controller => controller.abort());
        };
    }, []);

    const focusDraft = () => {
        editorRef.current?.scrollTo({ top: 0 });
        editorRef.current?.closest(".studio-editor")?.scrollIntoView({ block: "nearest" });
        promptRef.current?.focus({ preventScroll: true });
    };
    const showStage = () => requestAnimationFrame(() => stageRef.current?.scrollIntoView({ block: "nearest" }));
    const showMaterial = (id: string, openStage = false) => {
        setSelectedMediaId(id);
        setPreviewLogId(undefined);
        if (openStage) showStage();
    };
    const insertMention = (label: string) => {
        const input = promptRef.current;
        if (!input || busy) return;
        const before = prompt.slice(0, input.selectionStart).replace(/(^|[^\w@＠])[@＠]$/, "$1");
        const after = prompt.slice(input.selectionEnd);
        const prefix = before + (/\w$/.test(before) ? " " : "") + label + (/^\s/.test(after) ? "" : " ");
        setPrompt(prefix + after);
        const item = items.find(entry => entry.mention.label === label);
        if (item) showMaterial(item.material.source.id);
        requestAnimationFrame(() => { focusDraft(); input.setSelectionRange(prefix.length, prefix.length); });
    };
    const changeReference = ({ material }: StudioItem, offset: -1 | 0 | 1) => {
        if (busy) return;
        const { source, kind } = material;
        const update = <T extends { id: string }>(list: T[], set: (next: T[]) => void) => {
            const at = list.findIndex(item => item.id === source.id);
            if (at < 0) return;
            const next = offset ? moveListItem(list, at, offset) : list.filter(item => item.id !== source.id);
            const revised = remapStudioMentions(prompt, kind, list, next);
            if (!offset && prompt.length > revised.length) message.info(t("videoWorkbench.mentionRemoved"));
            setPrompt(revised);
            set(next);
        };
        if (kind === "image") update(references, setReferences);
        else if (kind === "video") update(videos, setVideos);
        else update(audios, setAudios);
        if (offset) showMaterial(source.id);
    };

    const importDraft = async (work: () => Promise<void>) => {
        if (submitting || importingRef.current) return;
        importingRef.current = true;
        setImporting(true);
        try { await work(); }
        catch { if (mountedRef.current) message.warning(t("videoWorkbench.importError")); }
        finally {
            importingRef.current = false;
            if (mountedRef.current) setImporting(false);
        }
    };
    const addReferences = async (files: File[]) => {
        if (!files.length || upscaling) return;
        const added: { images: ReferenceImage[]; videos: ReferenceVideo[]; audios: ReferenceAudio[] } = { images: [], videos: [], audios: [] };
        let failed = false;
        // Stage the whole selection before enabling Generate, even for mixed drops.
        for (const file of files) {
            if (!mountedRef.current) return;
            const kind = file.type.startsWith("video/") || !file.type && /\.(mp4|mov|webm|mkv|avi)$/i.test(file.name) ? "video" :
                file.type.startsWith("audio/") || !file.type && /\.(mp3|wav|ogg|flac|m4a|aac)$/i.test(file.name) ? "audio" : "image";
            const ref = { id: nanoid(), name: file.name, type: file.type };
            try {
                if (kind === "image") {
                    const stored = await uploadImage(file);
                    added.images.push({ ...ref, dataUrl: stored.url, storageKey: stored.storageKey });
                } else {
                    const stored = await uploadMediaFile(file, kind);
                    (kind === "video" ? added.videos : added.audios).push({ ...stored, ...ref });
                }
            } catch {
                // Never submit the remaining files as if the whole drop succeeded. Preserve the failed slot
                // so later @ labels still refer to the same files and the material check can flag the gap.
                failed = true;
                if (kind === "image") added.images.push({ ...ref, dataUrl: "" });
                else (kind === "video" ? added.videos : added.audios).push({ ...ref, url: "" });
            }
        }
        if (!mountedRef.current) return;
        if (failed) message.warning(t("videoWorkbench.importError"));
        setReferences(value => [...value, ...added.images]);
        setVideos(value => [...value, ...added.videos]);
        setAudios(value => [...value, ...added.audios]);
        const first = added.images[0] || added.videos[0] || added.audios[0];
        if (first) showMaterial(first.id);
    };

    const handleReferenceDrop = (event: DragEvent<HTMLElement>) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        dragDepthRef.current = 0;
        setReferenceDragTarget(false);
        const files = Array.from(event.dataTransfer.files);
        void importDraft(() => addReferences(files));
    };

    const addReferencesFromClipboard = () => importDraft(async () => {
        const content = await readSystemClipboard({ allImages: true });
        if (!content || typeof content === "string") { message.info(t("videoWorkbench.clipboardEmpty")); return; }
        await addReferences(Array.isArray(content) ? content : [content]);
    });

    const insertPickedAsset = (payload: InsertAssetPayload) => importDraft(async () => {
        const id = nanoid();
        if (payload.kind === "text") {
            setPrompt(previous => previous ? previous + "\n" + payload.content : payload.content);
        } else {
            if (!allowed.includes(payload.kind)) { message.warning(t("videoWorkbench.incompatible")); return; }
            const duplicate = payload.storageKey && items.find(item => item.material.source.storageKey === payload.storageKey);
            if (duplicate) {
                message.info(t("videoWorkbench.duplicate"));
                showMaterial(duplicate.material.source.id);
                setAssetPickerOpen(false);
                return;
            }
            if (payload.kind === "image") {
                const stored = payload.storageKey ? { url: await resolveImageUrl(payload.storageKey, payload.dataUrl), storageKey: payload.storageKey, mimeType: "" }
                    : await uploadImage(payload.dataUrl);
                setReferences(value => [...value, { id, name: payload.title, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey }]);
            } else {
                const url = await resolveMediaUrl(payload.storageKey, payload.url);
                setVideos(value => [...value, { id, name: payload.title, type: "", url, storageKey: payload.storageKey }]);
            }
            showMaterial(id);
        }
        setAssetPickerOpen(false);
    });

    const createSession = () => {
        if (busy) return;
        const reset = () => {
            setPrompt("");
            setOnlyMentioned(false);
            setReferences([]);
            setVideos([]);
            setAudios([]);
            setSourceVideoUrl("");
            setMaterialFeedback(undefined);
            setLogsOpen(false);
            setPreviewLogId(undefined);
            setSelectedMediaId(undefined);
            requestAnimationFrame(focusDraft);
        };
        if (!hasDraft) return reset();
        modal.confirm({ title: t("videoWorkbench.newConfirm"), content: t("videoWorkbench.newHint"),
            okText: t("videoWorkbench.newAction"), cancelText: t("common.cancel"), onOk: reset });
    };

    const reuseLog = (log: GenerationLog) => {
        const apply = () => importDraft(async () => {
            const originals = await restoreReferences(log);
            if (!mountedRef.current) return;
            const store = useConfigStore.getState();
            store.replaceConfig(reuseVideoConfig(store.config, log));
            setPrompt(log.prompt);
            setOnlyMentioned(Boolean(log.onlyMentioned));
            setReferences(originals.references);
            setVideos(originals.videos);
            setAudios(originals.audios);
            setSourceVideoUrl(log.sourceVideoUrl || "");
            setMaterialFeedback(log.feedback);
            setPreviewLogId(undefined);
            setSelectedMediaId(undefined);
            message.success(t("videoWorkbench.reused"));
            requestAnimationFrame(focusDraft);
        });
        if (!hasDraft) return void apply();
        modal.confirm({ title: t("videoWorkbench.reuseTitle"), content: t("videoWorkbench.reuseHint"),
            okText: t("videoWorkbench.reuse"), cancelText: t("common.cancel"), onOk: apply });
    };

    const deleteLogs = async (ids: string[]) => {
        const saved = logs.filter(log => ids.includes(log.id) && log.status !== "pending" && !pollControllersRef.current.has(log.id));
        // Completed files can also belong to assets, canvases or other video references.
        const removed = await Promise.allSettled(saved.map(log => logStore.removeItem(log.id)));
        const deleted = new Set(saved.filter((_, index) => removed[index].status === "fulfilled").map(item => item.id));
        setLogs(current => current.filter(log => !deleted.has(log.id)));
        if (deleted.size !== saved.length) message.error(t("videoWorkbench.removeError"));
        setPreviewLogId(id => id && deleted.has(id) ? undefined : id);
    };

    const saveLog = async (log: GenerationLog) => {
        setLogs(entries => [log, ...entries.filter(item => item.id !== log.id)].sort((a, b) => b.createdAt - a.createdAt));
        // A local history write failure cannot turn an accepted task into another paid submission.
        try { await logStore.setItem(log.id, serializeLog(log)); return true; }
        catch { if (mountedRef.current) message.warning(t("videoWorkbench.unsaved")); return false; }
    };

    const generate = async (automatic = false) => {
        if (running || submission.current || importingRef.current || pollControllersRef.current.size) return;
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
        const { key: formKey } = materialSnapshot(snapshot.config, referenceSet);
        const selectedMaterials = check.checks.map(item => item.material);
        setSubmitting(true);
        if (agentTaskId) updateAgentTask(agentTaskId, { status: "running", error: undefined });
        setPreviewLogId(undefined);
        setSubmissionStarted(Date.now());
        showStage();
        try {
            await runVideoModels(snapshot.config, videoRouteInput(snapshot.text, selectedMaterials), async attempt => {
                const { config, assertCurrent, singleAttempt } = attempt;
                const started = Date.now();
                let feedback: VideoMaterialFeedback | undefined;
                setSubmitting(true);
                setSubmissionStarted(started);
                if (attempt.routed) setRouteProgress(t("videoRouting.attempt", { number: attempt.number, model: attempt.label }));
                if (attempt.number > 1) {
                    assertCurrent?.();
                    setPreviewLogId(undefined);
                    message.info(t("videoRouting.switched", { model: attempt.label }));
                }
                const record = { ...snapshot, config, model: config.model, prompt: snapshot.text };
                let task;
                try {
                    task = await createVideoGenerationTask(config, snapshot.text, snapshot.references, {
                        signal: controller.signal, validateReferences: true, videos: snapshot.videos, audios: snapshot.audios,
                        singleAttempt, assertCurrent, onPrepared: async key => attempt.onPrepared(key),
                        onReferenceFeedback: value => { feedback = value; setMaterialFeedback(value); },
                    });
                } catch (error) {
                    if (mountedRef.current && !(error instanceof VideoReferenceCheckError)) {
                        const reason = videoErrorText(error);
                        const log = buildLog({ ...record, durationMs: Date.now() - started, status: "failed", error: reason });
                        setPreviewLogId(log.id);
                        if (!await saveLog({ ...log, feedback })) throw Error(reason);
                    }
                    throw error;
                }
                setMaterialFeedback(undefined);
                const log = buildLog({ ...record, durationMs: 0, status: "pending", task });
                setPreviewLogId(log.id);
                const persisted = await saveLog(log);
                setSubmitting(false);
                if (controller.signal.aborted) return;
                await pollGenerationLog(log, config, agentTaskId, persisted);
            }, {
                signal: controller.signal, singleModel: automatic || Boolean(agentTaskId),
                assertCurrent: () => {
                    controller.signal.throwIfAborted();
                    const form = currentForm.current;
                    if (importingRef.current || form.prompt.trim() !== snapshot.text || materialSnapshot(form.requestConfig, form.referenceSet).key !== formKey) throw new VideoReferenceCheckError();
                },
            });
        } catch (error) {
            if (!mountedRef.current || controller.signal.aborted) return;
            const validation = error instanceof VideoReferenceCheckError;
            const errorMessage = validation ? error.message : videoErrorText(error);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", successCount: 0, failCount: 1, error: errorMessage });
            if (validation) message.warning(errorMessage);
            else message.error(errorMessage);
        } finally {
            if (submission.current === controller) {
                submission.current = null;
                setSubmitting(false);
                setRouteProgress("");
            }
        }
    };

    // Handle video-generation commands from the Agent panel by setting the prompt and optionally starting generation.
    useEffect(() => {
        if (!videoCommand || videoCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = videoCommand.nonce;
        clearVideoCommand();
        if (busy || videoCommand.run && running) {
            if (videoCommand.taskId) updateAgentTask(videoCommand.taskId, { status: "failed", error: t("videoWorkbench.busy") });
            return;
        }
        if (typeof videoCommand.prompt === "string") setPrompt(videoCommand.prompt);
        if (videoCommand.run) {
            agentTaskIdRef.current = videoCommand.taskId;
            setAutoRunToken((value) => value + 1);
        }
    }, [videoCommand, clearVideoCommand, busy, running, updateAgentTask, t]);

    useEffect(() => {
        if (!autoRunToken) return;
        void generate(true);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoRunToken]);

    const buildRequestSnapshot = () => {
        if (!hasInput && !upscaling) {
            message.error(t("videoWorkbench.promptRequired"));
            return null;
        }
        if (upscaling && !inputs.videoCount) { message.warning("请添加一个可公开读取的源视频链接。"); return null; }
        const invalidPrompt = promptError || videoModelPromptError(modelInfo, text, requestConfig);
        if (invalidPrompt) { message.warning(invalidPrompt); return null; }
        if (referenceCheckBlocks(check)) {
            message.warning(check.pending ? '正在校验参考素材，请稍候。' : '请先处理已标记的参考素材。');
            return null;
        }
        if (model && isModelUnavailable(effectiveConfig, model, 'video')) {
            message.warning('该模型暂不可用，请选择其他模型。');
            return null;
        }
        if (!model || !isAiConfigReady(effectiveConfig, model)) {
            message.warning(t("workbench.configFirst"));
            openConfigDialog(true);
            return null;
        }
        return { text, config: requestConfig, onlyMentioned: selective, references: [...referenceSet.referenceImages], videos: referenceSet.referenceVideos,
            audios: referenceSet.referenceAudios, sourceVideoUrl: upscaling ? sourceVideoUrl.trim() : undefined };
    };

    const pollGenerationLog = async (log: GenerationLog, configOverride?: AiConfig, agentTaskId?: string, persisted = true) => {
        if (!mountedRef.current || !log.task?.id || pollControllersRef.current.has(log.id)) return;
        const controller = new AbortController();
        pollControllersRef.current.set(log.id, controller);
        const taskConfig = buildVideoConfig({ ...effectiveConfig, ...log.config }, log.task.model || log.model);
        try {
            if (log.status !== "pending") {
                const api = window.oneYesDesktop?.videoTasks;
                const key = log.task.nativeJobKey;
                if (api && key) {
                    const job = (await api.call("list")).find(item => item.key === key);
                    controller.signal.throwIfAborted();
                    if (!job || job.taskId !== log.task.id || ["confirmation", "unknown", "not_submitted"].includes(job.state)) {
                        useVideoRecoveryStore.setState({ open: true });
                        return;
                    }
                    if (job.state !== "saved" && videoTaskStatus(job, false, Boolean(job.target)).recoveryAction) {
                        useVideoRecoveryStore.setState({ jobs: await api.call("retry", key) });
                    }
                }
                await saveLog({ ...log, status: "pending", error: undefined });
            }
            const result = await waitForVideoGenerationTask(configOverride || taskConfig, log.task, { signal: controller.signal });
            controller.signal.throwIfAborted();
            const stored = await storeGeneratedVideo(result);
            if (controller.signal.aborted) return;
            const video = {
                id: nanoid(), storageKey: stored.storageKey, url: stored.url, bytes: stored.bytes, mimeType: stored.mimeType,
                width: stored.width || 0, height: stored.height || 0, durationMs: stored.durationMs,
            };
            await saveLog({ ...log, status: "success", durationMs: Date.now() - log.createdAt, video, error: undefined });
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "succeeded", successCount: 1, failCount: 0, error: undefined });
            if (configOverride) message.success(t("videoWorkbench.generated"));
        } catch (error) {
            if (controller.signal.aborted) return;
            const errorMessage = videoErrorText(error instanceof Error ? error.message : t("workbench.generationFailed"));
            const saved = await saveLog({ ...log, status: "failed", durationMs: Date.now() - log.createdAt, error: errorMessage });
            if (configOverride) throw persisted && saved ? error : Error(errorMessage);
            message.error(errorMessage);
        } finally {
            pollControllersRef.current.delete(log.id);
        }
    };

    const showLog = (id: string) => {
        setPreviewLogId(id);
        setLogsOpen(false);
        showStage();
    };
    const historyProps = { logs, activeId: previewLogId, onNew: createSession, onPreview: showLog, onDelete: deleteLogs, busy };
    const generated = previewLog?.video;
    const previewingReference = !previewLog && !submitting && selected;
    const addResult = generated && videoAccepted ? (url: string) => {
        void insertPickedAsset({ kind: "video", title: t("videoWorkbench.resultTitle"), url, storageKey: generated.storageKey });
    } : undefined;
    const appendPrompt = (value: string) => setPrompt(previous => previous ? previous + "\n" + value : value);
    const types = allowed.map(kind => t(`videoWorkbench.${kind}`)).join(i18n.resolvedLanguage?.startsWith("en") ? ", " : "、");
    const summary = [model && videoResolutionLabel(requestConfig.vquality), ...(upscaling ? [t("videoWorkbench.sourceAsIs")] :
        [videoSizeLabel(requestConfig.size), videoSecondsLabel(requestConfig.videoSeconds), videoModeLabel(requestConfig.videoMode)])].filter(Boolean).join(" · ");
    const words = Array.from(text).length;
    const settings = { config: effectiveConfig, inputs, model, updateConfig, openConfigDialog,
        videoInput: videoRouteInput(text, check.checks.map(item => item.material)) };
    const card = "min-w-0 min-h-0 rounded-xl border border-border bg-card";

    return (
        <div className="video-studio h-full min-h-0 overflow-hidden bg-background text-foreground">
            <main className="studio-layout thin-scrollbar">
                <aside className={card + " studio-history p-4"}><HistoryPanel {...historyProps} /></aside>
                <section className={card + " studio-editor flex flex-col overflow-hidden"} aria-label={t("videoWorkbench.title")}>
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pt-4 pb-3">
                        <h1 className="m-0! text-lg font-semibold tracking-tight">{t("videoWorkbench.title")}</h1>
                        <div className="flex items-center gap-1">
                            <Button className="studio-history-trigger" type="text" size="small" icon={<History size={15} />} onClick={() => setLogsOpen(true)}>
                                {t("workbench.logs")}
                            </Button>
                            {(previewLog || selected || submitting) && <Button className="studio-stage-trigger" size="small" type="text" icon={<Eye size={15} />} onClick={showStage}>
                                {t("assets.preview")}
                            </Button>}
                        </div>
                    </div>
                    <div ref={editorRef} className="thin-scrollbar min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 pt-1 pb-4" inert={busy}>
                        {upscaling ? <section className="space-y-2">
                            <VideoSourceField value={sourceVideoUrl} onChange={setSourceVideoUrl} />
                            <VideoMaterialChecks check={check} onRetry={check.retry} feedback={check.feedback} />
                        </section> : <>
                            <div>
                                <div className="mb-2 flex flex-wrap items-center justify-between gap-1">
                                    <label htmlFor="video-prompt" className="text-sm font-medium">{t("workbench.prompt")}</label>
                                    <div className="flex items-center gap-0.5">
                                        <Button type="text" size="small" icon={<BookOpen size={14} />} onClick={() => setPromptDialogOpen(true)}>
                                            {t("videoWorkbench.library")}
                                        </Button>
                                        <Button type="text" size="small" icon={<FolderPlus size={14} />} onClick={() => setAssetPickerOpen(true)}>
                                            {t("videoWorkbench.assets")}
                                        </Button>
                                    </div>
                                </div>
                                <div className="rounded-xl border bg-background/50 focus-within:border-foreground/65 focus-within:ring-1 focus-within:ring-foreground/20">
                                    <CanvasResourceMentionTextarea id="video-prompt" ref={promptRef} inlineMentions highlightLabels={false}
                                        containerClassName="h-auto!" value={prompt} onChange={setPrompt} references={items.map(item => item.mention)}
                                        onMentionSelected={item => showMaterial(item.nodeId)}
                                        className="thin-scrollbar block h-28 w-full min-h-20 resize-y bg-transparent px-3 pt-2.5 text-sm leading-6 outline-none placeholder:text-muted-foreground"
                                        onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
                                        onDrop={handleReferenceDrop}
                                        onPaste={event => {
                                            if (!event.clipboardData.files.length) return;
                                            event.preventDefault();
                                            const files = Array.from(event.clipboardData.files);
                                            void importDraft(() => addReferences(files));
                                        }}
                                        aria-describedby="video-prompt-hint" placeholder={t("videoWorkbench.promptPlaceholder")} />
                                    <div id="video-prompt-hint" className="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
                                        {items.length ? <Checkbox data-only-mentioned checked={onlyMentioned} onChange={event => setOnlyMentioned(event.target.checked)}
                                            title={t("videoWorkbench.scopeHint")} className="text-xs! text-muted-foreground!">
                                            {t("videoWorkbench.onlyMentioned")}
                                        </Checkbox> : <span>{t(/[@＠]$/.test(prompt) ? "videoWorkbench.mentionEmpty" : "videoWorkbench.mentionHint")}</span>}
                                        <span className={"shrink-0 tabular-nums " + (modelInfo?.promptMax && words > modelInfo.promptMax ? "text-destructive" : "")}
                                            data-prompt-length>{words}{modelInfo?.promptMax ? " / " + modelInfo.promptMax : ""}</span>
                                    </div>
                                </div>
                            </div>
                            <div className="min-w-0">
                                <div className="mb-2 flex flex-wrap items-center justify-between gap-1">
                                    <span className="text-sm font-medium">{t("videoWorkbench.referenceTitle")}
                                        {items.length > 0 && <span className="ml-2 text-xs font-normal tabular-nums text-muted-foreground">
                                            {selective ? t("videoWorkbench.using", { used: check.checks.length, total: items.length }) :
                                                <>{items.length}{inputLimits?.total ? " / " + inputLimits.total : ""}</>}
                                        </span>}
                                    </span>
                                    <div className="flex gap-1">
                                        {imageAccepted && <Button type="text" size="small" data-studio-paste icon={<ClipboardPaste size={14} />} onClick={() => void addReferencesFromClipboard()}>
                                            {t("videoWorkbench.paste")}
                                        </Button>}
                                        {!!allowed.length && <Button type="text" size="small" icon={<Upload size={14} />} onClick={() => fileInputRef.current?.click()}>
                                            {t("workbench.upload")}
                                        </Button>}
                                    </div>
                                </div>
                                <div data-studio-drop className={"thin-scrollbar flex min-w-0 gap-2 overflow-x-auto rounded-xl border border-dashed p-2 " +
                                    (referenceDragTarget ? "border-foreground bg-muted" : "border-border")}
                                    onDragEnter={event => {
                                        event.preventDefault();
                                        if (event.dataTransfer.types.includes("Files")) { dragDepthRef.current++; setReferenceDragTarget(true); }
                                    }}
                                    onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; }}
                                    onDragLeave={() => {
                                        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                                        if (!dragDepthRef.current) setReferenceDragTarget(false);
                                    }}
                                    onDrop={handleReferenceDrop}>
                                    <ReferenceStrip items={items} selected={previewingReference || undefined} onChange={changeReference}
                                        onSelect={item => showMaterial(item.material.source.id, true)} onInsert={insertMention} />
                                    {allowed.length ? <button type="button" aria-label={t("videoWorkbench.addMedia")} onClick={() => fileInputRef.current?.click()}
                                        className={"flex shrink-0 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-lg text-xs text-muted-foreground hover:bg-muted hover:text-foreground " +
                                            (items.length ? "h-[70px] w-16 bg-muted/50" : "min-h-[68px] w-full px-2")}>
                                        <Plus size={18} />
                                        {!items.length && (referenceDragTarget ? t("videoWorkbench.dropReferences") : t("videoWorkbench.drop", { types }))}
                                    </button> : !items.length && <span className="p-2 text-xs text-muted-foreground">{t("videoWorkbench.incompatible")}</span>}
                                </div>
                                {canChangeMode && <Button size="small" className="mt-2" onClick={() => updateConfig("videoMode", "reference")}>{t("videoWorkbench.useMode")}</Button>}
                                <VideoMaterialChecks check={displayCheck} onRetry={check.retry} feedback={check.feedback} onLocate={id => {
                                    showMaterial(id);
                                    const target = Array.from(editorRef.current?.querySelectorAll<HTMLElement>("[data-studio-material]") || [])
                                        .find(element => element.dataset.studioMaterial === id);
                                    target?.scrollIntoView({ block: "nearest", inline: "center" });
                                    target?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
                                }} />
                            </div>
                        </>}
                        <GenerationSettings {...settings} onOpenParameters={() => setSettingsOpen(true)} />
                    </div>
                    <footer className="shrink-0 space-y-2 border-t px-4 py-3" data-studio-submit>
                        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground" role="status">
                            <span className="min-w-0 leading-5">{routeProgress || (importing ? t("videoWorkbench.importing") : submitting ? t("videoWorkbench.submit") : hint || summary)}</span>
                            {pending && previewLogId !== pending.id && <Button type="text" size="small" onClick={() => showLog(pending.id)}>{t("videoWorkbench.review")}</Button>}
                        </div>
                        <Button type="primary" size="large" block icon={<Sparkles size={16} />} loading={running} disabled={!canGenerate}
                            onClick={() => void generate()}>{t(running ? "workbench.generating" : upscaling ? "videoWorkbench.upscale" : "workbench.generate")}</Button>
                    </footer>
                </section>
                <section ref={stageRef} className={card + " studio-stage thin-scrollbar flex flex-col gap-4 overflow-y-auto p-4"}>
                    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                        <h2 className="m-0! text-base font-semibold">{t(previewingReference ? "videoWorkbench.previewTitle" : "workbench.results")}</h2>
                        {previewLog ? <Button type="text" size="small" icon={<X size={14} />} data-back-to-draft
                            onClick={() => { setPreviewLogId(undefined); focusDraft(); }}>{t("videoWorkbench.backToDraft")}</Button> : <VideoTaskLink />}
                    </header>
                    {previewLog ? <StudioResult key={previewLog.id} log={previewLog} elapsed={elapsedMs} busy={busy}
                        onReuse={() => reuseLog(previewLog)} onQuery={() => void pollGenerationLog(previewLog)} onReference={addResult} /> :
                        submitting ? <PendingVideo submitting elapsed={elapsedMs} /> :
                        selected ? <ReferencePreview key={selected.material.key} items={items} selected={selected}
                            onSelect={item => showMaterial(item.material.source.id)} onInsert={insertMention} /> :
                        <div className="studio-screen studio-empty">
                            <div className="flex max-w-sm flex-col items-center gap-3 px-5 text-center">
                                <Film className="mb-1 size-9 text-muted-foreground" strokeWidth={1.35} />
                                <strong className="text-base font-medium">{t("videoWorkbench.empty")}</strong>
                                <p className="m-0! text-sm leading-relaxed text-muted-foreground">{t(upscaling ? "videoWorkbench.upscaleHint" : "videoWorkbench.newPromptHint")}</p>
                                {!upscaling && <div className="mt-1 flex flex-wrap justify-center gap-2">
                                    <Button icon={<PencilLine size={14} />} onClick={focusDraft}>{t("videoWorkbench.writePrompt")}</Button>
                                    {!!allowed.length && <Button disabled={busy} icon={<Plus size={14} />} onClick={() => fileInputRef.current?.click()}>{t("videoWorkbench.addMedia")}</Button>}
                                </div>}
                            </div>
                        </div>}
                </section>
            </main>
            <input ref={fileInputRef} type="file" accept={allowed.map(kind => kind + "/*").join(",")} multiple className="hidden"
                onChange={event => {
                    const files = Array.from(event.currentTarget.files || []);
                    event.currentTarget.value = "";
                    void importDraft(() => addReferences(files));
                }} />
            <Drawer placement="bottom" size="min(82vh, 720px)" destroyOnHidden closable={false} aria-label={t("workbench.logs")} open={logsOpen} onClose={() => setLogsOpen(false)}>
                <HistoryPanel {...historyProps} onClose={() => setLogsOpen(false)} />
            </Drawer>
            <Drawer title={t("workbench.settings")} placement="bottom" size="82vh" open={settingsOpen} onClose={() => setSettingsOpen(false)}>
                <div className="pb-4" inert={busy}>
                    <GenerationSettings {...settings} visible={settingsOpen} />
                </div>
            </Drawer>
            <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={appendPrompt} />
            <AssetPickerModal open={assetPickerOpen} defaultTab="my-assets" onInsert={payload => void insertPickedAsset(payload)} onClose={() => setAssetPickerOpen(false)} />
        </div>
    );
}

function GenerationSettings({ config, inputs, videoInput, model, updateConfig, openConfigDialog, onOpenParameters, visible }: {
    config: AiConfig;
    inputs: VideoReferenceSummary;
    videoInput: VideoRouteInput;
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
                <span className="mb-2 block text-sm font-medium">{t("workbench.model")}</span>
                <ModelPicker config={config} value={model} onChange={(value) => updateConfig("videoModel", value)}
                    capability="video" videoInput={videoInput} layout="detailed" fullWidth onMissingConfig={() => openConfigDialog(false)} />
            </label>
            {onOpenParameters && <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-lg border border-border px-3 py-1.5 text-xs sm:hidden">
                <span className="min-w-0 flex-1 leading-5 text-muted-foreground [overflow-wrap:anywhere]">
                    {videoResolutionLabel(config.vquality)} · {getVideoModelInfo(config, model)?.parameters?.duration_follows_input ? t("videoWorkbench.sourceAsIs") : [videoSizeLabel(config.size), videoSecondsLabel(String(seconds)), videoModeLabel(config.videoMode)].join(" · ")}
                </span>
                <Button size="small" type="text" icon={<SlidersHorizontal className="size-4" />} onClick={onOpenParameters}>{t("workbench.adjust")}</Button>
            </div>}
            <div className={onOpenParameters ? "hidden sm:block" : undefined}>
                <VideoSettingsPanel config={{ ...config, model }} inputs={inputs} onConfigChange={(key, value) => updateConfig(key === "size" ? "videoSize" : key, value)}
                    theme={theme} showTitle={false} compact showModelSummary={false} visible={visible} className="space-y-3.5" />
            </div>
        </div>
    );
}

function moveListItem<T>(items: T[], index: number, offset: number) {
    const targetIndex = index + offset;
    if (targetIndex < 0 || targetIndex >= items.length) return items;
    const next = [...items];
    [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
    return next;
}

function buildVideoConfig(config: AiConfig, model: string): AiConfig {
    if (getVideoModelInfo(config, model)) return { ...config, model, videoModel: model };
    return {
        ...config,
        model,
        videoModel: model,
        size: normalizeVideoSize(config.size),
        videoSeconds: normalizeVideoSeconds(config.videoSeconds),
        vquality: normalizeVideoResolutionValue(config.vquality),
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
