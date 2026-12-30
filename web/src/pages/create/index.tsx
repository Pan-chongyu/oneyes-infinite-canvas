import { App, Button, Drawer, Input, Segmented } from "antd";
import { ArrowUp, BookOpen, ClipboardPaste, Ellipsis, FolderOpen, History, LoaderCircle, Paperclip, Plus, SlidersHorizontal, Square } from "lucide-react";
import { nanoid } from "nanoid";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";

import { AudioSettingsPanel } from "@/components/audio-settings-panel";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { getGenerationCount } from "@/lib/generation-count";
import { ModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { VideoMaterialChecks } from "@/components/video-material-checks";
import { VideoSettingsPanel } from "@/components/video-settings-panel";
import { VideoSourceField } from "@/components/video-source-field";
import { useVideoReferenceCheck } from "@/hooks/use-video-reference-check";
import { readSystemClipboard } from "@/lib/canvas/system-clipboard";
import { isGenerationAudioAvailable } from "@/lib/canvas/node-generation-config";
import { canvasThemes } from "@/lib/canvas-theme";
import { audioOperation, audioOriginalIssue, STT_SELECTION, TRANSCRIPTION_FILE_ACCEPT } from "@/lib/oneyes-audio";
import { getVideoModelInfo, videoModelConfigError, videoModelPromptError } from "@/lib/video-model-info";
import { sourceVideoReference } from "@/lib/video-source-link";
import { materialName, referenceCheckBlocks } from "@/services/api/video-reference-check";
import { creationMedia, type CreationEntry, type CreationFile, type CreationMedium, type CreationMode, type CreationOptions, type CreationSession } from "@/services/creation-storage";
import { useVideoRecoveryStore } from "@/services/video-recovery";
import { uploadImage } from "@/services/image-storage";
import { isModelUnavailable, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { imageTasks, useImageTaskStore } from "@/stores/use-image-task-store";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { creationConfig, creationFile, creationOptions, creationReferences, generateInSession, importCreationFile, modelCapability, referenceAllowed, resumeCreationVideo, switchCreationAudio } from "./generation";
import { beginCreation, endCreation, loadCreationSessions, newCreationSession, patchCreationEntry, removeCreationSession, updateCreationSession, useCreationSessions } from "./sessions";
import { CreationEntryView, CreationReference, creationIcons, creationModes } from "./timeline";
import { RealtimeVoice } from "./realtime-voice";

export default function CreatePage() {
    const { t, i18n } = useTranslation();
    const { message, modal } = App.useApp();
    const [params, setParams] = useSearchParams();
    const { sessions, loaded, storageError, active } = useCreationSessions();
    const explicitId = params.get("session");
    const session = sessions.find(item => item.id === explicitId) ?? sessions[0];
    const sessionId = session?.id;
    const latestEntry = session?.entries.at(-1);
    const [historyOpen, setHistoryOpen] = useState(false);
    const [editingTitle, setEditingTitle] = useState<string>();
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [promptLibraryOpen, setPromptLibraryOpen] = useState(false);
    const [assetsOpen, setAssetsOpen] = useState(false);
    const [attachmentsBusy, setAttachmentsBusy] = useState(false);
    const [scrollRevision, setScrollRevision] = useState(0);
    const fileInput = useRef<HTMLInputElement>(null);
    const videoControllers = useRef(new Set<AbortController>());
    const audioControllers = useRef(new Map<string, AbortController>());
    const tail = useRef<HTMLDivElement>(null);
    const composer = useRef<HTMLFormElement>(null);
    const timeline = useRef<HTMLDivElement>(null);
    const effectiveConfig = useEffectiveConfig();
    useModelCatalogStore(state => state.discoveryVersion);
    const openConfig = useConfigStore(state => state.openConfigDialog);
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const imageReceipts = useImageTaskStore(state => state.tasks);
    const videoJobs = useVideoRecoveryStore(state => state.jobs);
    const draft = session?.draft;
    const mode = draft?.mode ?? "image";
    const prompt = draft?.prompt ?? "";
    const references = draft?.references ?? [];
    const config = draft ? creationConfig(effectiveConfig, draft) : effectiveConfig;
    const model = config.model;
    const audio = mode === "audio" ? audioOperation(model) : undefined;
    const transcription = audio === "transcription";
    const selectedVideo = mode === "video" ? getVideoModelInfo(config, model) : undefined;
    const upscaling = selectedVideo?.parameters?.duration_follows_input;
    const videoRefs = mode === "video" ? upscaling ? { referenceImages: [], referenceVideos: sourceVideoReference(draft?.sourceVideoUrl), referenceAudios: [] } : creationReferences(references) : undefined;
    const lastFeedback = latestEntry?.mode === "video" && latestEntry.prompt === prompt.trim() ? latestEntry.videoFeedback : undefined;
    const check = useVideoReferenceCheck(config, videoRefs, lastFeedback);
    const videoInputs = {
        imageCount: videoRefs?.referenceImages.length ?? 0,
        videoCount: videoRefs?.referenceVideos.length ?? 0,
        audioCount: videoRefs?.referenceAudios.length ?? 0,
    };
    const incompatible = upscaling ? [] : references.filter(file => !referenceAllowed(mode, file.kind, model));
    const capability = modelCapability(mode);
    const unavailable = mode !== "image" && isModelUnavailable(config, model, capability);
    const audioNotConfigured = mode === "audio" && !isGenerationAudioAvailable(config);
    const audioIssue = transcription && (references.length > 1 ? t("oneyesAudio.single") :
        references.length === 1 ? audioOriginalIssue({ bytes: references[0].bytes, type: references[0].mimeType }) : "");
    const videoIssue = mode === "video" && model && !unavailable
        ? videoModelConfigError(config, model, videoInputs) || videoModelPromptError(selectedVideo, prompt, config)
        : undefined;
    const runningId = sessionId ? active[sessionId] : undefined;
    const noInput = transcription ? !references.length :
        !upscaling && !prompt.trim() && !(mode === "video" && selectedVideo?.parameters?.reference_input_types?.includes("file_upload") && references.length);
    const blocked = Boolean(!loaded || runningId || attachmentsBusy || noInput ||
        incompatible.length || audioIssue || audioNotConfigured || videoIssue || unavailable || referenceCheckBlocks(check));
    const imageCount = getGenerationCount(config.count);
    const empty = loaded && !session?.entries.length && !storageError;

    useEffect(() => {
        void loadCreationSessions();
        const active = videoControllers.current;
        return () => { for (const controller of active) controller.abort(); };
    }, []);
    useEffect(() => {
        if (loaded && !session && !useCreationSessions.getState().sessions.length) newCreationSession();
    }, [loaded, session]);
    useEffect(() => {
        if (!sessionId || !session) return;
        const pending = session.entries.find(entry => entry.state === "pending" && entry.videoReceipt);
        if (pending) void resumeCreationVideo(sessionId, pending).catch(() => message.error(t("creation.storageError")));
        // Only resume on opening a session. The current submit owns fresh receipts.
    }, [sessionId]);
    useEffect(() => { tail.current?.scrollIntoView({ block: "end" }); }, [sessionId, scrollRevision]);
    useEffect(() => {
        const view = timeline.current;
        if (!view || typeof ResizeObserver === "undefined") return;
        let lastHeight = view.scrollHeight;
        const observer = new ResizeObserver(() => {
            const scrollHeight = view.scrollHeight;
            if (lastHeight - view.scrollTop - view.clientHeight < view.clientHeight / 3) view.scrollTop = scrollHeight;
            lastHeight = scrollHeight;
        });
        if (view.firstElementChild) observer.observe(view.firstElementChild);
        return () => observer.disconnect();
    }, [sessionId]);

    const notifyStorage = () => message.error(t("creation.storageError"));
    const updateDraft = (apply: (value: CreationSession["draft"]) => CreationSession["draft"], id = sessionId) => {
        if (id) void updateCreationSession(id, item => ({ ...item, draft: apply(item.draft) })).catch(notifyStorage);
    };
    const selectSession = (id: string) => {
        setParams({ session: id }, { replace: true });
        setHistoryOpen(false);
        setEditingTitle(undefined);
    };
    const newSession = () => {
        if (!loaded) return;
        if (session && !session.entries.length && !prompt.trim() && !references.length && !session.title) {
            selectSession(session.id);
        } else {
            selectSession(newCreationSession().id);
        }
        composer.current?.querySelector("textarea")?.focus();
    };
    const setMode = (value: CreationMode) => {
        setSettingsOpen(false);
        updateDraft(current => ({ ...current, mode: value }));
    };
    const setModel = (value: string) => {
        if (!value || value === model) return;
        if (mode === "audio") {
            updateDraft(current => switchCreationAudio(effectiveConfig, current, value));
            return;
        }
        updateDraft(current => ({
            ...current,
            models: { ...current.models, [mode]: value },
            options: mode === "video" ? { ...current.options, video: undefined } : current.options,
        }));
    };
    const setOption = (key: keyof CreationOptions, value: string) => {
        if (mode === "agent") return;
        updateDraft(current => ({ ...current, options: { ...current.options, [mode]: { ...current.options[mode], [key]: value } } }));
    };
    const addRef = (file: CreationFile, switchMode = false) => updateDraft(current => {
        const chosen = creationConfig(effectiveConfig, current).model;
        if (switchMode && file.kind === "audio" && !isModelUnavailable(effectiveConfig, STT_SELECTION, "audio") && !audioOriginalIssue({ type: file.mimeType, bytes: file.bytes })) {
            return { ...switchCreationAudio(effectiveConfig, current, STT_SELECTION), references: [file] };
        }
        const nextMode = switchMode && !referenceAllowed(current.mode, file.kind, chosen) ? (file.kind === "image" ? "image" : "video") : current.mode;
        return { ...current, mode: nextMode, references: current.references.some(item => item.storageKey === file.storageKey)
            ? current.references : nextMode === "audio" ? [file] : [...current.references, file] };
    });
    const addFiles = async (files: File[]) => {
        if (!sessionId || !files.length) return;
        if (transcription && files.length !== 1) { message.warning(t("oneyesAudio.single")); return; }
        const fileIssue = transcription && audioOriginalIssue(files[0]);
        if (fileIssue) { message.warning(fileIssue); return; }
        setAttachmentsBusy(true);
        try {
            const items = await Promise.allSettled(files.map(async file => {
                const kind = transcription ? "audio" : creationMedia.find(item => file.type.startsWith(item + "/"));
                if (!kind || !referenceAllowed(mode, kind, model)) throw Error(file.name);
                return importCreationFile(file, kind);
            }));
            const stored = items.flatMap(item => item.status === "fulfilled" ? [item.value] : []);
            if (stored.length) updateDraft(current => {
                if (transcription) return audioOperation(creationConfig(effectiveConfig, current).model) === "transcription" && current.mode === "audio"
                    ? { ...current, references: stored } : current;
                return { ...current, references: [...current.references, ...stored] };
            }, sessionId);
            const issues = files.filter((_, index) => items[index].status === "rejected").map(file => materialName(file.name, t("creation.attachment")));
            if (issues.length) message.error(t("creation.fileError", { files: issues.join(i18n.language === "zh-CN" ? "、" : ", ") }));
        } catch (error) {
            message.error(t("creation.fileError", { files: error instanceof Error ? materialName(error.message, t("creation.attachment")) : t("creation.attachment") }));
        } finally {
            setAttachmentsBusy(false);
        }
    };
    const paste = async () => {
        try {
            const value = await readSystemClipboard();
            if (typeof value === "string" && !transcription) updateDraft(current => ({ ...current, prompt: current.prompt ? current.prompt + "\n" + value : value }));
            else if (typeof value === "string") message.info(t("oneyesAudio.error.file"));
            else if (value) await addFiles(Array.isArray(value) ? value : [value]);
            else message.info(t("creation.clipboardEmpty"));
        } catch {
            message.warning(t("creation.clipboardEmpty"));
        }
    };
    const insertAsset = async (asset: InsertAssetPayload) => {
        setAssetsOpen(false);
        if (asset.kind === "text" && !transcription) {
            updateDraft(current => ({ ...current, prompt: current.prompt ? current.prompt + "\n" + asset.content : asset.content }));
            return;
        }
        if (asset.kind === "text" || !referenceAllowed(mode, asset.kind, model)) {
            message.warning(t("creation.incompatible", { name: asset.title }));
            return;
        }
        setAttachmentsBusy(true);
        try {
            if (asset.storageKey) addRef(creationFile(asset.kind, { storageKey: asset.storageKey, mimeType: "" }, asset.title));
            else if (asset.kind === "image") {
                const file = await uploadImage(asset.dataUrl);
                if (!file.storageKey) throw Error("No local image");
                addRef(creationFile("image", { ...file, storageKey: file.storageKey }, asset.title));
            } else throw Error("No local video");
        } catch {
            message.error(t("creation.fileError", { files: materialName(asset.title, t("creation.attachment")) }));
        } finally {
            setAttachmentsBusy(false);
        }
    };

    const reuse = (entry: CreationEntry, plan: boolean) => {
        const proposal = plan ? entry.plan : undefined;
        updateDraft(current => ({
            ...current,
            prompt: proposal?.prompt ?? entry.prompt,
            sourceVideoUrl: entry.sourceVideoUrl,
            mode: proposal?.kind ?? entry.mode,
            references: entry.references,
            ...(proposal ? {} : {
                models: { ...current.models, [entry.mode]: entry.model },
                options: entry.mode === "agent" ? current.options : { ...current.options, [entry.mode]: entry.options },
            }),
        }));
        composer.current?.querySelector("textarea")?.focus();
    };
    const submit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (blocked || !session || !draft) return;
        if (!useConfigStore.getState().isAiConfigReady(config, model, capability)) {
            message.warning(t("workbench.configFirst"));
            openConfig(true);
            return;
        }
        const entry: CreationEntry = {
            id: nanoid(), createdAt: Date.now(), state: "pending", mode, prompt: transcription || upscaling ? "" : audio ? prompt : prompt.trim(), model,
            references: upscaling ? [] : [...references], sourceVideoUrl: upscaling ? draft.sourceVideoUrl?.trim() : undefined, options: creationOptions(config, mode),
            ...(audio && { audioSubmission: { id: crypto.randomUUID(), state: "submitting", operation: audio } }),
        };
        const id = session.id;
        if (!beginCreation(id, entry.id)) return;
        try {
            await updateCreationSession(id, current => ({
                ...current, title: current.title || (upscaling ? "视频超分" : transcription ? t("oneyesAudio.transcription") : [...entry.prompt].slice(0, 48).join("").replace(/\s+/g, " ")),
                updatedAt: entry.createdAt, entries: [...current.entries, entry],
                draft: { ...current.draft, ...(upscaling ? { sourceVideoUrl: "" } : { prompt: "", references: [] }) },
            }));
        } catch {
            // A stored session and local work record are required before any request can start.
            await updateCreationSession(id, current => ({
                ...current, entries: current.entries.filter(item => item.id !== entry.id),
                draft: upscaling ? { ...current.draft, sourceVideoUrl: current.draft.sourceVideoUrl || draft.sourceVideoUrl } :
                    current.draft.prompt || current.draft.references.length ? current.draft : draft,
            })).catch(() => undefined);
            notifyStorage();
            endCreation(id, entry.id);
            return;
        }
        setScrollRevision(value => value + 1);
        const controller = audio || mode === "video" ? new AbortController() : undefined;
        if (audio && controller) audioControllers.current.set(entry.id, controller);
        if (mode === "video" && controller) videoControllers.current.add(controller);
        try {
            await generateInSession(id, entry, config, session.entries, feedback => {
                void patchCreationEntry(id, entry.id, { videoFeedback: feedback }).catch(notifyStorage);
            }, controller?.signal, mode === 'video' ? check.checks.map(item => item.material) : undefined);
        } catch {
            notifyStorage();
        } finally {
            if (controller) videoControllers.current.delete(controller);
            audioControllers.current.delete(entry.id);
            endCreation(id, entry.id);
        }
    };

    const saveTitle = () => {
        if (!sessionId || !editingTitle?.trim()) return;
        const title = editingTitle.trim();
        void updateCreationSession(sessionId, current => ({ ...current, title })).catch(notifyStorage);
        setEditingTitle(undefined);
    };
    const removeSession = () => {
        if (!session || runningId) return;
        modal.confirm({
            title: t("creation.deleteTitle"),
            content: t("creation.deleteDescription"),
            okText: t("common.delete"),
            okButtonProps: { danger: true },
            cancelText: t("common.cancel"),
            onOk: async () => {
                try {
                    if (!await removeCreationSession(session.id)) message.info(t("creation.busy"));
                } catch {
                    notifyStorage();
                }
            },
        });
    };
    const history = sessions.filter(item => item.title || item.entries.length || item.draft.prompt.trim() || item.draft.references.length)
        .sort((left, right) => right.updatedAt - left.updatedAt);
    const sessionList = <div className="flex min-h-0 flex-1 flex-col gap-2">
        <Button type="default" icon={<Plus size={15} />} onClick={newSession} disabled={!loaded} className="w-full justify-start">{t("creation.newSession")}</Button>
        <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto" aria-label={t("creation.history")}>
            {history.map(item => <button type="button" key={item.id} onClick={() => selectSession(item.id)}
                aria-current={item.id === sessionId ? "true" : undefined} title={item.title || t("creation.newSession")}
                className="mb-0.5 flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2.5 text-left text-sm text-muted-foreground transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring aria-[current=true]:bg-sidebar-accent aria-[current=true]:text-foreground">
                <span className="min-w-0 flex-1 truncate">{item.title || t("creation.newSession")}</span>
                {!!active[item.id] && <span className="size-1.5 shrink-0 rounded-full bg-current" aria-label={t("creation.busy")} />}
            </button>)}
        </div>
    </div>;

    return (
        <main className="@container flex h-full min-h-0 flex-col overflow-hidden bg-background" data-creation-page>
            <header className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-3 sm:px-5">
                <Button type="text" icon={<History size={17} />} aria-label={t("creation.history")} title={t("creation.history")}
                    className="@[960px]:hidden!" onClick={() => setHistoryOpen(true)} />
                <h1 className="m-0! shrink-0 text-base font-semibold">{t("navigation.create")}</h1>
                {session?.title && <span className="h-4 w-px shrink-0 bg-border" aria-hidden />}
                {editingTitle !== undefined ? <div className="flex min-w-0 items-center gap-1">
                    <Input size="small" autoFocus aria-label={t("creation.rename")} value={editingTitle} onChange={event => setEditingTitle(event.target.value)} onPressEnter={event => { if (!event.nativeEvent.isComposing) saveTitle(); }} />
                    <Button size="small" onClick={saveTitle} disabled={!editingTitle.trim()}>{t("common.save")}</Button>
                    <Button size="small" type="text" onClick={() => setEditingTitle(undefined)}>{t("common.cancel")}</Button>
                </div> : <span className="truncate text-sm text-muted-foreground" title={session?.title}>{session?.title}</span>}
                <div className="ml-auto flex shrink-0 items-center gap-1">
                    <Button type="text" icon={<Plus size={17} />} aria-label={t("creation.newSession")} title={t("creation.newSession")}
                        className="@[960px]:hidden!" disabled={!loaded} onClick={newSession} />
                    {session && <details className="group relative">
                        <summary className="grid size-8 cursor-pointer list-none place-items-center rounded-md text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
                            aria-label={t("creation.sessionMenu")} title={t("creation.sessionMenu")}><Ellipsis size={18} /></summary>
                        <div className="absolute right-0 top-full z-20 mt-2 grid min-w-36 gap-1 rounded-lg border border-border bg-popover p-1.5 shadow-md">
                            <Button type="text" className="justify-start" onClick={event => { event.currentTarget.closest("details")?.removeAttribute("open"); setEditingTitle(session.title); }}>{t("creation.rename")}</Button>
                            <Button danger type="text" disabled={Boolean(runningId)} className="justify-start"
                                onClick={event => { event.currentTarget.closest("details")?.removeAttribute("open"); removeSession(); }}>{t("common.delete")}</Button>
                        </div>
                    </details>}
                </div>
            </header>

            <div className="flex min-h-0 flex-1">
                <aside className="hidden w-52 shrink-0 flex-col border-r border-border bg-sidebar/45 px-3 py-4 @[960px]:flex" aria-label={t("creation.history")}>{sessionList}</aside>
                <section className={`flex min-w-0 flex-1 flex-col ${empty ? "justify-center" : ""}`} aria-label={t("navigation.create")}>
                    <div ref={timeline} className={`thin-scrollbar min-h-0 overflow-y-auto ${empty ? "" : "flex-1"}`}>
                        <div className="mx-auto flex min-h-full w-full max-w-[800px] flex-col px-4 sm:px-7">
                            {storageError && <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-border p-2 text-xs" role="alert">
                                {t("creation.storageError")}{!loaded && <Button size="small" onClick={() => void loadCreationSessions()}>{t("creation.retry")}</Button>}
                            </div>}
                            {session?.entries.length ? (
                                <div className="space-y-6 pb-2 pt-5 sm:pt-7">
                                    {session.entries.map(entry => <CreationEntryView key={entry.id} entry={entry} running={entry.id === runningId}
                                        image={imageReceipts.find(item => item.history === "creation" && item.logId === entry.id)}
                                        video={videoJobs.find(item => item.key === entry.videoJobKey)}
                                        onReference={file => { addRef(file, true); composer.current?.querySelector("textarea")?.focus(); }}
                                        onReuse={item => reuse(item, false)} onPlan={item => reuse(item, true)}
                                        onResume={() => void resumeCreationVideo(session.id, entry).catch(notifyStorage)} />)}
                                    <div ref={tail} />
                                </div>
                            ) : empty ? (
                                <div className="pb-4 pt-3 sm:pb-6">
                                    <h2 className="m-0! max-w-xl text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">{t("creation.emptyTitle")}</h2>
                                    <p className="mb-0 mt-3 max-w-lg text-sm leading-6 text-muted-foreground">{t("creation.emptyDescription")}</p>
                                </div>
                            ) : !loaded && !storageError ? <div className="my-auto flex items-center gap-2 text-sm text-muted-foreground" role="status">
                                <LoaderCircle size={16} className="motion-safe:animate-spin" />{t("creation.loading")}
                            </div> : null}
                        </div>
                    </div>

                    {session && <div className={`shrink-0 bg-background px-3 pb-3 pt-2 sm:px-7 sm:pb-4 sm:pt-3 ${empty ? "" : "border-t border-border/60"}`}>
                        <form ref={composer} onSubmit={event => void submit(event)} className="mx-auto w-full max-w-[746px]"
                            onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
                            onDrop={event => { if (event.dataTransfer.files.length) { event.preventDefault(); if (!upscaling) void addFiles(Array.from(event.dataTransfer.files)); } }}>
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <Segmented<CreationMode> size="small" name="creation-mode" aria-label={t("creation.chooseMode")} value={mode} onChange={setMode}
                                options={creationModes.map(value => {
                                    const Icon = creationIcons[value];
                                    return { value, label: <span className="inline-flex items-center gap-1.5 py-0.5"><Icon size={14} aria-hidden />{t(`creation.mode.${value}`)}</span> };
                                })} />
                            {mode === "audio" && <RealtimeVoice config={effectiveConfig} />}
                            </div>
                            <div className="mt-2 overflow-hidden rounded-2xl border border-border bg-card shadow-sm focus-within:border-ring/65">
                                {!upscaling && references.length > 0 && <div className="thin-scrollbar flex max-h-[4.5rem] flex-wrap gap-1.5 overflow-auto px-3 pt-2.5">
                                    {references.map(file => <CreationReference key={file.id} file={file}
                                        onRemove={() => updateDraft(current => ({ ...current, references: current.references.filter(item => item.id !== file.id) }))} />)}
                                </div>}
                                {upscaling ? <div className="p-3"><VideoSourceField value={draft?.sourceVideoUrl || ""} onChange={sourceVideoUrl => updateDraft(current => ({ ...current, sourceVideoUrl }))} /></div> :
                                transcription ? <div className="px-3 py-2.5 text-xs text-muted-foreground">
                                    {t("oneyesAudio.sourceHint")}
                                </div> : <Input.TextArea aria-label={t(audio ? "oneyesAudio.input" : "creation.prompt")} placeholder={t(audio ? "oneyesAudio.prompt" : `creation.placeholder.${mode}`)} variant="borderless"
                                    className="px-3! py-2.5! leading-6!" value={prompt} autoSize={{ minRows: 2, maxRows: 5 }}
                                    onChange={event => updateDraft(current => ({ ...current, prompt: event.target.value }))}
                                    onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); void addFiles(Array.from(event.clipboardData.files)); } }}
                                    onKeyDown={event => {
                                        if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
                                            event.preventDefault();
                                            composer.current?.requestSubmit();
                                        }
                                    }} />}
                                <div className="flex flex-wrap items-center gap-1.5 border-t border-border/65 px-2.5 py-2">
                                    {!upscaling && <><input ref={fileInput} type="file" hidden multiple={!transcription} accept={transcription ? TRANSCRIPTION_FILE_ACCEPT : mode === "image" ? "image/*" : "image/*,video/*,audio/*"}
                                        onChange={event => { const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = ""; void addFiles(files); }} />
                                    <Button type="text" size="small" icon={<Paperclip size={16} />} aria-label={t(transcription ? "oneyesAudio.upload" : "creation.attachment")} title={t(transcription ? "oneyesAudio.upload" : "creation.attachment")}
                                        disabled={mode === "audio" && !transcription || attachmentsBusy} onClick={() => fileInput.current?.click()} />
                                    <Button type="text" size="small" icon={<ClipboardPaste size={16} />} aria-label={t("creation.paste")} title={t("creation.paste")}
                                        onClick={() => void paste()} />
                                    <Button type="text" size="small" icon={<BookOpen size={16} />} aria-label={t("navigation.prompts")} title={t("navigation.prompts")}
                                        onClick={() => setPromptLibraryOpen(true)} />
                                    <Button type="text" size="small" icon={<FolderOpen size={16} />} aria-label={t("navigation.assets")} title={t("navigation.assets")}
                                        onClick={() => setAssetsOpen(true)} /></>}
                                    <div className="min-w-28 flex-1 sm:ml-2 sm:flex-initial sm:max-w-[238px]">
                                        <ModelPicker key={mode} fullWidth config={config} value={model} capability={modelCapability(mode)} videoInput={mode === "video" ? { ...videoInputs, prompt, materials: check.checks.map(item => item.material) } : undefined} onChange={setModel}
                                            onMissingConfig={() => openConfig(true)} />
                                    </div>
                                    {mode !== "agent" && <Button type="text" size="small" icon={<SlidersHorizontal size={16} />} title={t("creation.settings")}
                                        aria-label={t("creation.settings")} onClick={() => setSettingsOpen(true)} />}
                                    {runningId && audioControllers.current.has(runningId) ?
                                        <Button className="ml-auto!" danger htmlType="button" icon={<Square size={14} />} onClick={() => modal.confirm({
                                            title: t("oneyesAudio.stopped"), content: t("oneyesAudio.stopDescription"),
                                            okText: t("oneyesAudio.stopped"), cancelText: t("common.cancel"),
                                            onOk: () => audioControllers.current.get(runningId)?.abort(),
                                        })}>{t("oneyesAudio.stopped")}</Button> :
                                        <Button className="ml-auto!" classNames={{ content: "whitespace-nowrap" }} type="primary" htmlType="submit" icon={<ArrowUp size={15} />} loading={Boolean(runningId)} disabled={blocked}>
                                            {upscaling ? "开始超分" : t(audio ? transcription ? "oneyesAudio.transcribe" : "oneyesAudio.synthesize" :
                                                mode === "agent" ? "creation.ask" : mode === "image" && imageCount > 1 ? "creation.generateImages" : "creation.generate", { count: imageCount })}
                                        </Button>}
                                </div>
                            </div>
                            {audio && <p className="m-0! pt-1.5 text-xs text-muted-foreground">{t("oneyesAudio.billing")}</p>}
                            {(audioNotConfigured || audioIssue || unavailable || videoIssue || incompatible.length > 0 || check.pending || referenceCheckBlocks(check) || check.feedback) && (
                                <div className="thin-scrollbar max-h-28 overflow-y-auto pt-1.5 text-xs leading-5" role="region" aria-label={t("creation.referenceStatus")}>
                                    {audioNotConfigured ? <Button size="small" type="link" className="h-auto! p-0!" onClick={() => openConfig(true)}>{t("oneyesAudio.configure")}</Button> :
                                        unavailable && <div>{t("creation.modelUnavailable")}</div>}
                                    {audioIssue && <div>{audioIssue}</div>}
                                    {videoIssue && <div>{videoIssue}</div>}
                                    {incompatible.map(file => <div key={file.id}>{t("creation.incompatible", { name: file.name })}</div>)}
                                    <VideoMaterialChecks check={check} onRetry={check.retry} feedback={check.feedback} />
                                </div>
                            )}
                        </form>
                    </div>}
                </section>
            </div>
            <Drawer title={t("creation.history")} placement="left" size="default" open={historyOpen} onClose={() => setHistoryOpen(false)} destroyOnHidden
                styles={{ body: { display: "flex", flexDirection: "column" } }}>{sessionList}</Drawer>
            <Drawer title={t("creation.settings")} size="default" open={settingsOpen} onClose={() => setSettingsOpen(false)} destroyOnHidden>
                {mode === "image" && <ImageSettingsPanel config={config} theme={theme} onConfigChange={setOption} showTitle={false} className="space-y-4" />}
                {mode === "video" && <VideoSettingsPanel config={config} model={model} inputs={videoInputs} theme={theme} onConfigChange={setOption}
                    showTitle={false} showModelSummary={false} className="space-y-4" />}
                {mode === "audio" && (audioNotConfigured ? <Button onClick={() => openConfig(true)}>{t("oneyesAudio.configure")}</Button> :
                    <AudioSettingsPanel config={config} theme={theme} onConfigChange={setOption} showTitle={false} className="space-y-4" />)}
            </Drawer>
            <PromptSelectDialog open={promptLibraryOpen} onOpenChange={setPromptLibraryOpen} onSelect={text => updateDraft(current => ({ ...current, prompt: current.prompt ? current.prompt + "\n" + text : text }))} />
            <AssetPickerModal open={assetsOpen} onClose={() => setAssetsOpen(false)} onInsert={asset => void insertAsset(asset)} />
        </main>
    );
}
