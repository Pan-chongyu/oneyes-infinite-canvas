import { buildGenerationConfig, generationModePatch } from "@/lib/canvas/node-generation-config";
import type { CSSProperties } from "react";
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
import { videoModelNodePatch } from '@/lib/video-model-defaults';
import { getVideoModelInfo } from '@/lib/video-model-info';
import { useModelCatalogStore } from '@/stores/use-model-catalog-store';
import { useVideoReferenceCheck } from '@/hooks/use-video-reference-check';
import { referenceCheckBlocks, type VideoReferenceSet } from '@/services/api/video-reference-check';
import { VideoMaterialChecks } from '@/components/video-material-checks';
import { AudioSubmissionNotice } from "@/components/audio-submission-notice";
import { VideoSourceField } from "@/components/video-source-field";
import { videoModelConfigError } from "@/lib/video-model-info";
import { audioOperation, audioOriginalIssue, audioReviewRequired } from "@/lib/oneyes-audio";
import type { ReferenceAudio } from "@/types/media";

type CanvasConfigNodePanelProps = {
    node: CanvasNodeData;
    isRunning: boolean;
    inputSummary: { textCount: number; imageCount: number; videoCount: number; audioCount: number };
    videoInputs: VideoReferenceSummary & Partial<VideoReferenceSet>;
    onLocateReference?: (id: string) => void;
    transcriptionSources?: ReferenceAudio[];
    onChooseTranscriptionFile?: (id: string) => void;
    onChooseTranscriptionNode?: (id: string) => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onGenerate: (nodeId: string) => void;
    onStop: (nodeId: string) => void;
    onComposerToggle: () => void;
};

export function CanvasConfigNodePanel({ node, isRunning, inputSummary, videoInputs, onConfigChange, onGenerate, onStop, onComposerToggle, onLocateReference, transcriptionSources = [], onChooseTranscriptionFile, onChooseTranscriptionNode }: CanvasConfigNodePanelProps) {
    useVideoCatalogStore(state => state.catalog);
    useModelCatalogStore(state => state.discoveryVersion);
    const { t } = useTranslation();
    const globalConfig = useEffectiveConfig();
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const mode = node.metadata?.generationMode || "image";
    const config = buildGenerationConfig(globalConfig, node, mode);
    const videoInfo = mode === 'video' ? getVideoModelInfo(config) : undefined;
    const videoSourceOnly = videoInfo?.parameters?.duration_follows_input;
    const videoSourceError = videoSourceOnly && videoModelConfigError(config, config.model, videoInputs);
    const materialCheck = useVideoReferenceCheck(config, mode === 'video' && videoInputs.referenceImages ? videoInputs as VideoReferenceSet : undefined,
        mode === 'video' ? node.metadata?.videoMaterialFeedback : undefined);
    const settingsButtonClassName = "canvas-compact-control !h-7 !w-full !justify-start !rounded-md !bg-transparent !px-1 !text-xs hover:!bg-black/5 dark:hover:!bg-white/10";
    const chipStyle = { background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text };
    const hasAnyInput = Boolean(inputSummary.textCount || inputSummary.imageCount || inputSummary.videoCount || inputSummary.audioCount);
    const hasComposerContent = Boolean((node.metadata?.composerContent ?? node.metadata?.prompt ?? "").trim());
    const videoUnavailable = mode === 'video' && (!config.model || isModelUnavailable(config, config.model, 'video'));
    const audio = mode === "audio" ? audioOperation(config.model) : undefined;
    const transcription = audio === "transcription";
    const audioUnavailable = mode === "audio" && (!config.model || Boolean(audio) && isModelUnavailable(config, config.model, "audio"));
    const record = node.metadata?.audioSubmission;
    const sttIssue = transcriptionSources.length > 1 ? t("oneyesAudio.single") :
        transcriptionSources.length === 1 ? audioOriginalIssue(transcriptionSources[0]) : "";
    const readyInput = videoSourceOnly ? !videoSourceError : transcription ? transcriptionSources.length === 1 && !sttIssue :
        hasComposerContent || (mode === "audio" ? inputSummary.textCount > 0 : hasAnyInput);
    const canGenerate = readyInput && !audioUnavailable && !audioReviewRequired(record) && !videoUnavailable && !referenceCheckBlocks(materialCheck);
    const materialProblems = materialCheck.checks.filter(item => item.issues.length).length;

    return (
        <div className="flex h-full w-full cursor-move flex-col px-3 pb-3 pt-5 text-sm" style={{ color: theme.node.text }} onWheel={(event) => event.stopPropagation()}>
            <div className="mb-1.5 flex shrink-0 items-center justify-between gap-3">
                <div className="shrink-0 text-sm font-semibold">{t("canvas.configNode.title")}</div>
                <div className="cursor-default" onMouseDown={(event) => event.stopPropagation()}>
                    <Segmented
                        size="small"
                        disabled={isRunning && Boolean(record)}
                        className="canvas-config-mode !rounded-md !p-0.5"
                        value={mode}
                        onChange={(value) => onConfigChange(node.id, generationModePatch(globalConfig, node, value as CanvasGenerationMode))}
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

            <div className="thin-scrollbar mb-2 min-h-0 flex-1 overflow-y-auto" data-config-node-controls>
                {!audio && !videoSourceOnly && <div className="mb-1.5 flex flex-wrap gap-1.5">
                    <InputChip label={t("canvas.configNode.prompt")} value={t("canvas.configNode.items", { count: inputSummary.textCount })} style={chipStyle} />
                    <InputChip label={t("canvas.configNode.references")} value={t("canvas.configNode.images", { count: inputSummary.imageCount })} style={chipStyle} />
                    {videoInfo?.referenceLimits.videos !== 0 || inputSummary.videoCount > 0 ? <InputChip label={t("canvas.configNode.videoReferences")} value={t("canvas.configNode.items", { count: inputSummary.videoCount })} style={chipStyle} /> : null}
                    {videoInfo?.referenceLimits.audios !== 0 || inputSummary.audioCount > 0 ? <InputChip label={t("canvas.configNode.audioReferences")} value={t("canvas.configNode.items", { count: inputSummary.audioCount })} style={chipStyle} /> : null}
                    <button type="button" className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px]" style={chipStyle} onMouseDown={(event) => event.stopPropagation()} onClick={onComposerToggle}>
                        <Settings2 className="size-3.5" />
                        {t("canvas.configNode.compose")}
                    </button>
                </div>}

                <div className="flex min-w-0 cursor-default flex-col gap-1" onMouseDown={(event) => event.stopPropagation()}>
                    <ModelPicker className="canvas-compact-control !h-auto min-h-10 !rounded-lg !py-1.5 shadow-none [&_[data-model-name]]:whitespace-normal [&_[data-model-name]]:break-all [&_[data-model-information]]:whitespace-normal [&_[data-model-information]]:break-words" config={config} value={config.model} onChange={(model) => onConfigChange(node.id, mode === 'video' && model !== config.model ? videoModelNodePatch(globalConfig, model) : { model })} disabled={isRunning && Boolean(record)} capability={mode} onMissingConfig={() => openConfigDialog(true)} fullWidth />
                    <div className="min-w-0 [&>span]:w-full" data-config-node-settings>
                        {mode === "video" ? (
                            <CanvasVideoSettingsPopover config={config} inputs={videoInputs} placement="topRight" buttonClassName={settingsButtonClassName} onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))} />
                        ) : mode === "image" ? (
                            <CanvasImageSettingsPopover config={config} placement="topRight" autoAdjustOverflow={false} buttonClassName={settingsButtonClassName} onConfigChange={(key, value) => onConfigChange(node.id, key === "count" ? { count: Number(value) || 1 } : { [key]: value })} />
                        ) : mode === "audio" ? (
                            <CanvasAudioSettingsPopover config={config} placement="topRight" buttonClassName={settingsButtonClassName} onConfigChange={(key, value) => onConfigChange(node.id, { [key]: value })} />
                        ) : (
                            <CanvasTextSettingsPopover config={config} count={node.metadata?.textCount || 1} placement="topRight" buttonClassName={settingsButtonClassName} onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} onCountChange={(textCount) => onConfigChange(node.id, { textCount })} videoFrameCount={node.metadata?.videoFrameCount ?? DEFAULT_VIDEO_FRAME_COUNT} onVideoFrameCountChange={inputSummary.videoCount ? videoFrameCount => onConfigChange(node.id, { videoFrameCount }) : undefined} />
                        )}
                    </div>
                    {videoSourceOnly && <div className="pb-1 text-xs">
                        <VideoSourceField value={node.metadata?.sourceVideoUrl || ""} onChange={sourceVideoUrl => onConfigChange(node.id, { sourceVideoUrl })} />
                        {videoSourceError && <p className="m-0! pt-1 text-muted-foreground">{videoSourceError}</p>}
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
                    {audio === "speech" && <Button size="small" type="default" icon={<MessageSquare size={13} />}
                        className="justify-start!" onClick={onComposerToggle}>{t("oneyesAudio.input")}</Button>}
                    {audioUnavailable && <div className="pb-1 text-xs">
                        <Button size="small" type="link" className="h-auto! p-0!" onClick={() => openConfigDialog(true)}>{t("oneyesAudio.configure")}</Button>
                        <p className="m-0! text-muted-foreground">{t("oneyesAudio.keyLabel")}</p>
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
            {videoUnavailable && config.model && !isRunning && <p role="status" className="mb-1.5 text-[11px]" style={{ color: theme.node.muted }}>该模型暂不可用，请选择其他模型。</p>}
            <Button
                type="primary"
                className="mt-auto shrink-0 !h-9 !w-full !cursor-pointer !rounded-lg"
                danger={isRunning}
                disabled={!isRunning && !canGenerate}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={() => (isRunning ? onStop(node.id) : onGenerate(node.id))}
            >
                <span className="inline-flex items-center gap-1.5">
                    {isRunning ? (
                        <>
                            <LoaderCircle className="size-4 animate-spin" />
                            <Square className="size-3.5 fill-current" />
                            <span className="truncate" title={node.metadata?.loadingMessage}>{node.metadata?.loadingMessage || t("canvas.configNode.stop")}</span>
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

function InputChip({ label, value, style }: { label: string; value: string; style: CSSProperties }) {
    return (
        <div className="inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px]" style={style}>
            <span>{label}</span>
            <span className="font-medium">{value}</span>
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
