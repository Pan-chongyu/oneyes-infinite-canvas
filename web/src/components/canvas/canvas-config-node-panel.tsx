import { buildGenerationConfig, generationAudioSettingPatch, generationModePatch, generationModelPatch, isGenerationAudioAvailable } from "@/lib/canvas/node-generation-config";
import { useRef, useState, type CSSProperties } from "react";
import { CircleAlert, Image as ImageIcon, LoaderCircle, MessageSquare, Music2, Play, Settings2, Square, Upload, Video } from "lucide-react";
import { Button, Popover, Segmented } from "antd";
import { useTranslation } from "react-i18next";

import { ModelPicker } from "@/components/model-picker";
import { isModelUnavailable, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useVideoCatalogStore } from '@/stores/use-video-catalog-store';
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { CanvasAudioSettingsPopover } from "./canvas-audio-settings-popover";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";
import { CanvasTextSettingsPopover } from "./canvas-text-settings-popover";
import type { CanvasGenerationMode, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";
import type { VideoReferenceSummary } from "@/lib/video-capabilities";
import { DEFAULT_VIDEO_FRAME_COUNT } from "@/services/director-video";
import { getVideoModelInfo, videoModelConfigError, videoModelPromptError } from "@/lib/video-model-info";
import { useModelCatalogStore } from '@/stores/use-model-catalog-store';
import { useVideoReferenceCheck } from '@/hooks/use-video-reference-check';
import { materialSnapshot, referenceCheckBlocks, videoMaterialCounts, type VideoMaterial } from '@/services/api/video-reference-check';
import { VideoMaterialChecks } from '@/components/video-material-checks';
import { AudioSubmissionNotice } from "@/components/audio-submission-notice";
import { VideoSourceField } from "@/components/video-source-field";
import { canvasVideoSources, type NodeGenerationContext } from "./canvas-node-generation";
import { audioOperation, audioReviewRequired, transcriptionSourceIssue } from "@/lib/oneyes-audio";
import type { ReferenceAudio } from "@/types/media";

type CanvasConfigNodePanelProps = {
    node: CanvasNodeData;
    isRunning: boolean;
    isStopping?: boolean;
    inputSummary: VideoReferenceSummary & { textCount: number };
    context: NodeGenerationContext;
    onLocateReference?: (id: string) => void;
    transcriptionSources?: ReferenceAudio[];
    onChooseTranscriptionFile?: (id: string) => void;
    onChooseTranscriptionNode?: (id: string) => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onGenerate: (nodeId: string, preview?: VideoMaterial[]) => void;
    onStop: (nodeId: string) => void;
    onComposerToggle: (open?: boolean) => void;
};

export function CanvasConfigNodePanel({ node, isRunning, isStopping, inputSummary, context, onConfigChange, onGenerate, onStop, onComposerToggle, onLocateReference, transcriptionSources = [], onChooseTranscriptionFile, onChooseTranscriptionNode }: CanvasConfigNodePanelProps) {
    useVideoCatalogStore(state => state.catalog);
    useModelCatalogStore(state => state.discoveryVersion);
    const { t } = useTranslation();
    const globalConfig = useEffectiveConfig();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const mode = node.metadata?.generationMode || "image";
    const config = buildGenerationConfig(globalConfig, node, mode);
    const videoInfo = mode === "video" ? getVideoModelInfo(config) : undefined;
    const videoSourceOnly = videoInfo?.parameters?.duration_follows_input;
    const submission = mode === "video" ? canvasVideoSources(config, node, context) : context;
    const videoInputs = mode === "video" ? videoMaterialCounts(materialSnapshot(config, submission).materials) : submission;
    const materialCheck = useVideoReferenceCheck(config, mode === "video" ? submission : undefined,
        mode === 'video' ? node.metadata?.videoMaterialFeedback : undefined);
    const settingsButtonClassName = "canvas-compact-control !h-7 !w-full !justify-start !rounded-md !bg-transparent !px-1 !text-xs hover:!bg-black/5 dark:hover:!bg-white/10";
    const chipStyle = { background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text };
    const videoUnavailable = mode === 'video' && (!config.model || isModelUnavailable(config, config.model, 'video'));
    const audio = mode === "audio" ? audioOperation(config.model) : undefined;
    const transcription = audio === "transcription";
    const audioUnavailable = mode === "audio" && !isGenerationAudioAvailable(config);
    const record = mode === "audio" ? node.metadata?.audioSubmission : undefined;
    const sttIssue = transcription && transcriptionSources.length ? transcriptionSourceIssue(transcriptionSources) : "";
    const speech = audio === "speech" ? context.speechInput : undefined;
    const invalidSpeech = Boolean(speech?.missingReferenceIds.length);
    const hasPrompt = audio === "speech" ? Boolean(speech?.text.trim()) && !invalidSpeech : Boolean(submission.prompt.trim());
    const readyInput = transcription ? transcriptionSources.length === 1 && !sttIssue : hasPrompt ||
        (mode === "image" && submission.imageCount > 0) || (mode === "video" && Boolean(videoInputs.imageCount || videoInputs.videoCount || videoInputs.audioCount));
    const missing = transcription ? 0 : submission.missingReferenceIds.length;
    const promptIssue = !videoUnavailable && videoInfo && !videoSourceOnly && videoModelPromptError(videoInfo, submission.prompt, config);
    const parameterIssue = mode === "video" && !videoUnavailable && !promptIssue && videoModelConfigError(config, config.model, videoInputs);
    const canGenerate = readyInput && !audioUnavailable && !audioReviewRequired(record) && !videoUnavailable &&
        !promptIssue && !parameterIssue && !(mode === "video" && missing) && !referenceCheckBlocks(materialCheck);
    const [videoSettingsOpen, setVideoSettingsOpen] = useState(false);
    const videoSourceField = useRef<HTMLDivElement>(null);
    const chips = [
        ["textReferences", inputSummary.textCount, submission.textCount],
        ["references", inputSummary.imageCount, mode === "image" || mode === "text" || mode === "video" ? videoInputs.imageCount : 0],
        ["videoReferences", inputSummary.videoCount, mode === "text" || mode === "video" ? videoInputs.videoCount : 0],
        ["audioReferences", inputSummary.audioCount, mode === "video" ? videoInputs.audioCount : 0],
    ] as const;
    const materialProblems = materialCheck.checks.filter(item => item.issues.length).length;

    return (
        <div className="flex w-full min-w-0 cursor-move flex-col px-3 pb-3 pt-5 text-sm" style={{ color: theme.node.text }} onWheel={(event) => event.stopPropagation()}>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                <div className="shrink-0 text-sm font-semibold">{t("canvas.configNode.title")}</div>
                <div className="min-w-0 max-w-full cursor-default" onMouseDown={(event) => event.stopPropagation()}>
                    <Segmented
                        size="small"
                        disabled={isRunning || isStopping}
                        className="canvas-config-mode max-w-full !rounded-md !p-0.5 [&_.ant-segmented-group]:flex-wrap"
                        value={mode}
                        onChange={(value) => { setVideoSettingsOpen(false); onConfigChange(node.id, generationModePatch(globalConfig, node, value as CanvasGenerationMode)); }}
                        options={[
                            {
                                value: "image",
                                label: (
                                    <span className="inline-flex items-center gap-1">
                                        <ImageIcon className="size-3.5" />
                                        {t("canvas.configNode.image")}
                                    </span>
                                ),
                            },
                            {
                                value: "text",
                                label: (
                                    <span className="inline-flex items-center gap-1">
                                        <MessageSquare className="size-3.5" />
                                        {t("canvas.configNode.text")}
                                    </span>
                                ),
                            },
                            {
                                value: "video",
                                label: (
                                    <span className="inline-flex items-center gap-1">
                                        <Video className="size-3.5" />
                                        {t("canvas.configNode.video")}
                                    </span>
                                ),
                            },
                            {
                                value: "audio",
                                label: (
                                    <span className="inline-flex items-center gap-1">
                                        <Music2 className="size-3.5" />
                                        {t("canvas.configNode.audio")}
                                    </span>
                                ),
                            },
                        ]}
                    />
                </div>
            </div>

            <div className="mb-2 min-w-0" data-config-node-controls>
                {!audio && !audioUnavailable && !videoSourceOnly && <div className="mb-1.5 flex flex-wrap gap-1.5">
                    {chips.filter(([label, connected, used]) => label === "textReferences" || label === "references" || connected > 0 || used > 0).map(([label, connected, used]) => (
                        <InputChip key={label} label={t("canvas.configNode." + label)} used={used} connected={connected} style={chipStyle} />
                    ))}
                    {chips.some(([, connected, used]) => connected !== used) && <span className="self-center text-[10px] text-muted-foreground">{t("canvas.configNode.referenceUsageLegend")}</span>}
                    <button type="button" className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px]" style={chipStyle} onMouseDown={(event) => event.stopPropagation()} onClick={() => onComposerToggle()}>
                        <Settings2 className="size-3.5" />
                        {t("canvas.configNode.compose")}
                    </button>
                </div>}

                <div className="flex min-w-0 cursor-default flex-col gap-1" onMouseDown={(event) => event.stopPropagation()}>
                    <ModelPicker className="canvas-compact-control !h-auto min-h-10 !rounded-lg !py-1.5 shadow-none [&_[data-model-name]]:whitespace-normal [&_[data-model-name]]:break-all [&_[data-model-information]]:whitespace-normal [&_[data-model-information]]:break-words" config={config} value={config.model} onChange={(model) => onConfigChange(node.id, generationModelPatch(globalConfig, node, mode, model))} disabled={isRunning || isStopping} capability={mode} videoInput={mode === "video" ? { ...videoInputs, prompt: submission.prompt, materials: materialCheck.checks.map(item => item.material) } : undefined} onMissingConfig={() => openConfigDialog(true)} fullWidth />
                    <div className="min-w-0 [&>span]:w-full" data-config-node-settings>
                        {mode === "video" ? (
                            <CanvasVideoSettingsPopover config={config} inputs={videoInputs} placement="topRight" buttonClassName={settingsButtonClassName} open={videoSettingsOpen} onOpenChange={setVideoSettingsOpen} onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))} />
                        ) : mode === "image" ? (
                            <CanvasImageSettingsPopover config={config} disabled={isRunning || isStopping} buttonClassName={settingsButtonClassName} onConfigChange={(key, value) => onConfigChange(node.id, key === "count" ? { count: Number(value) } : { [key]: value })} />
                        ) : mode === "audio" ? (
                            audioUnavailable ? <Button size="small" type="link" className="h-auto! p-0!" onClick={() => openConfigDialog(false, "channels")}>
                                {t("oneyesAudio.configure")}
                            </Button> : <CanvasAudioSettingsPopover config={config} voiceOnNode disabled={isRunning} placement="topRight"
                                buttonClassName={settingsButtonClassName} onConfigChange={(key, value) => onConfigChange(node.id, generationAudioSettingPatch(globalConfig, node, key, value))} />
                        ) : (
                            <CanvasTextSettingsPopover config={config} count={node.metadata?.textCount} disabled={isRunning || isStopping} buttonClassName={settingsButtonClassName} onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} onCountChange={(textCount) => onConfigChange(node.id, { textCount })} videoFrameCount={node.metadata?.videoFrameCount ?? DEFAULT_VIDEO_FRAME_COUNT} onVideoFrameCountChange={submission.videoCount ? videoFrameCount => onConfigChange(node.id, { videoFrameCount }) : undefined} />
                        )}
                    </div>
                    {videoSourceOnly && <div ref={videoSourceField} className="pb-1 text-xs">
                        <VideoSourceField value={node.metadata?.sourceVideoUrl || ""} onChange={sourceVideoUrl => onConfigChange(node.id, { sourceVideoUrl })} />
                    </div>}
                    {transcription && <div className="space-y-1.5 pb-1 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                            <span className="font-medium">{t("oneyesAudio.source")}</span>
                            <div className="flex min-w-0 flex-wrap justify-end gap-1">
                                <Button size="small" type="text" disabled={isRunning || audioReviewRequired(record)} onClick={() => onChooseTranscriptionNode?.(node.id)}>{t("oneyesAudio.chooseNode")}</Button>
                                <Button size="small" type="text" icon={<Upload size={13} />} disabled={isRunning || audioReviewRequired(record)} onClick={() => onChooseTranscriptionFile?.(node.id)}>{t("oneyesAudio.upload")}</Button>
                            </div>
                        </div>
                        {transcriptionSources.length ? <ul className="m-0! grid list-none gap-1 p-0">
                            {transcriptionSources.map(reference => <li key={reference.id}>
                                <button type="button" className="flex w-full items-center gap-1.5 rounded border border-border px-2 py-1 text-left hover:bg-accent"
                                    title={reference.name} onClick={() => onLocateReference?.(reference.id)}>
                                    <Music2 size={12} className="shrink-0" /><span className="truncate">{reference.name}</span>
                                </button>
                            </li>)}
                        </ul> : <p className="m-0! leading-relaxed text-muted-foreground">{t("oneyesAudio.sourceHint")}</p>}
                        {sttIssue && <p className="m-0! text-destructive" role="status">{sttIssue}</p>}
                    </div>}
                    {speech && <>
                        <button type="button" data-speech-input disabled={isRunning} aria-label={t("oneyesAudio.input")}
                            className="flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs hover:bg-accent disabled:cursor-not-allowed"
                            style={{ borderColor: theme.node.stroke }} onClick={() => onComposerToggle()}>
                            <MessageSquare size={13} className="shrink-0" />
                            <span className="flex-1 truncate" style={{ color: hasPrompt ? theme.node.text : theme.node.muted }}>{speech.text.trim() || t("oneyesAudio.speechHint")}</span>
                            {hasPrompt && <span className="shrink-0 text-[11px] tabular-nums" style={{ color: theme.node.muted }}>
                                {t("oneyesAudio.characters", { count: Array.from(speech.text).length })}
                            </span>}
                        </button>
                        {invalidSpeech && <p className="m-0! text-xs text-destructive" role="status">{t("oneyesAudio.invalidText")}</p>}
                    </>}
                    {audioUnavailable && <div className="pb-1 text-xs">
                        <p role="status" className="m-0! text-muted-foreground">{t(config.model ? "oneyesAudio.unavailable" : "oneyesAudio.keyHint")}</p>
                    </div>}
                    {record && !isRunning && (record.state === "review" || record.state === "failed") &&
                        <AudioSubmissionNotice record={record} />}
                </div>
            </div>

            {mode === 'video' && (materialCheck.pending || materialProblems > 0 || materialCheck.feedback) &&
                <Popover trigger="click" placement="rightTop" content={<div className="thin-scrollbar max-h-[55vh] w-[min(22rem,75vw)] overflow-auto"
                    onWheel={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}>
                    <VideoMaterialChecks check={materialCheck} feedback={materialCheck.feedback} onLocate={onLocateReference} onRetry={materialCheck.retry} />
                </div>}>
                    <Button type="text" size="small" danger={!materialCheck.pending} className="mb-1 w-full shrink-0 justify-start! px-1! text-xs!" data-video-material-details
                        aria-busy={materialCheck.pending}
                        icon={materialCheck.pending ? <LoaderCircle size={13} className="motion-safe:animate-spin" aria-hidden /> : <CircleAlert size={13} aria-hidden />}
                        onMouseDown={event => event.stopPropagation()}>
                        {materialCheck.pending ? '正在校验参考素材…' : materialProblems > 0 ? materialProblems + ' 项参考素材需要处理' : '查看提交错误'}
                    </Button>
                </Popover>}
            {!isRunning && missing > 0 && <button type="button" data-config-missing-reference className="mb-1 shrink-0 rounded px-1 py-0.5 text-left text-[11px] leading-tight text-destructive hover:bg-accent" onMouseDown={event => event.stopPropagation()} onClick={() => onComposerToggle(true)}>{t("canvas.composer.missingHelp", { count: missing })}</button>}
            {!isRunning && !missing && (promptIssue || parameterIssue) && <button type="button" data-config-video-preflight className="mb-1 shrink-0 rounded px-1 py-0.5 text-left text-[11px] leading-tight text-destructive hover:bg-accent" onMouseDown={event => event.stopPropagation()}
                title={promptIssue ? t("canvas.configNode.compose") : t("settingsPanels.video.title")}
                onClick={() => promptIssue ? onComposerToggle(true) : videoSourceOnly && !videoInputs.videoCount ? videoSourceField.current?.querySelector("input")?.focus() : setVideoSettingsOpen(true)}>{promptIssue || parameterIssue}</button>}
            {videoUnavailable && config.model && !isRunning && <p role="status" className="mb-1.5 text-[11px]" style={{ color: theme.node.muted }}>该模型暂不可用，请选择其他模型。</p>}
            <Button
                type="primary"
                className="shrink-0 !h-9 !w-full !cursor-pointer !rounded-lg"
                danger={isRunning}
                disabled={isStopping || !isRunning && !canGenerate}
                aria-label={isRunning ? t(isStopping ? "canvas.configNode.stopping" : "canvas.configNode.stop") : undefined}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={() => (isRunning ? onStop(node.id) : onGenerate(node.id, mode === 'video' ? materialCheck.checks.map(item => item.material) : undefined))}
            >
                <span className="inline-flex items-center gap-1.5">
                    {isRunning ? (
                        <>
                            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden />
                            <Square className="size-3.5 fill-current" />
                            <span className="truncate" title={node.metadata?.loadingMessage}>{isStopping ? t("canvas.configNode.stopping") : node.metadata?.loadingMessage || t("canvas.configNode.stop")}</span>
                        </>
                    ) : (
                        <>
                            <Play className="size-4" />
                            <span>{videoSourceOnly ? "开始超分" : t(audio ? transcription ? "oneyesAudio.transcribe" : "oneyesAudio.synthesize" : "canvas.configNode.generate")}</span>
                        </>
                    )}
                </span>
            </Button>
        </div>
    );
}

function InputChip({ label, used, connected, style }: { label: string; used: number; connected: number; style: CSSProperties }) {
    const { t } = useTranslation();
    const details = t("canvas.configNode.referenceUsage", { used, connected });
    return (
        <div className="inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px]" style={style} title={details} aria-label={label + " " + details} data-config-reference-count>
            <span>{label}</span>
            <span className="font-medium tabular-nums">{used === connected ? used : used + "/" + connected}</span>
        </div>
    );
}


function videoConfigPatch(key: keyof AiConfig, value: string) {
    if (key === "videoSeconds") return { seconds: value };
    if (key === "videoGenerateAudio") return { generateAudio: value };
    if (key === "videoWatermark") return { watermark: value };
    if (key === "videoMode") return { videoMode: value };
    return { [key]: value };
}
