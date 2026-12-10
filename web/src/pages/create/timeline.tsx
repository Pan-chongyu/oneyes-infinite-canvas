import { App, Button, Image } from "antd";
import { AudioLines, Download, FolderPlus, ImagePlus, LoaderCircle, RotateCw, Sparkles, Video } from "lucide-react";
import { saveAs } from "file-saver";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { taskStatus, videoTaskIssue } from "@/components/layout/video-task-status";
import { VideoMaterialFeedbackNotice } from "@/components/video-material-checks";
import { AudioSubmissionNotice } from "@/components/audio-submission-notice";
import { isRawSpeech } from "@/lib/oneyes-audio";
import { subtitleSrt } from "@/lib/canvas/studio";
import { splitModelInformation } from "@/lib/model-information";
import { videoDisplayText, videoErrorText } from "@/lib/video-display-text";
import type { ImageTask } from "@/services/api/image-tasks";
import type { CreationEntry, CreationFile, CreationMode } from "@/services/creation-storage";
import { refreshVideoRecovery, type VideoRecoveryJob } from "@/services/video-recovery";
import { useAssetStore } from "@/stores/use-asset-store";
import { modelOptionName } from "@/stores/use-config-store";
import { imageTasks } from "@/stores/use-image-task-store";
import { creationFile, creationFileUrl } from "./generation";

export const creationIcons = { image: ImagePlus, video: Video, audio: AudioLines, agent: Sparkles };
export const creationModes: CreationMode[] = ["image", "video", "audio", "agent"];

type EntryViewProps = {
    entry: CreationEntry;
    image?: ImageTask;
    video?: VideoRecoveryJob;
    running: boolean;
    onReference: (file: CreationFile) => void;
    onReuse: (entry: CreationEntry) => void;
    onPlan: (entry: CreationEntry) => void;
    onResume: () => void;
};

export function CreationEntryView({ entry, image, video, running, onReference, onReuse, onPlan, onResume }: EntryViewProps) {
    const { t, i18n } = useTranslation();
    const { message } = App.useApp();
    const Icon = creationIcons[entry.mode];
    const videoStatus = video && taskStatus(video.state);
    const imageStatus = image?.status;
    const retrievedImages = image?.images.slice().sort((a, b) => (a.resultIndex ?? 0) - (b.resultIndex ?? 0))
        .map(file => creationFile("image", file, undefined, file.id));
    const recoveredVideo = video?.state === "saved" && video.result;
    const media = entry.media ?? (recoveredVideo
        ? [creationFile("video", recoveredVideo, undefined, video.key)]
        : retrievedImages ?? []);
    const active = running || videoStatus?.group === "active" ||
        imageStatus === "submitting" || imageStatus === "processing" || imageStatus === "saving";
    const label = videoStatus?.label ?? (imageStatus ? t(`creation.imageState.${imageStatus}`)
        : t(`creation.state.${entry.state === "pending" && !active && !entry.videoReceipt ? "uncertain" : entry.state}`));
    const failure = video && videoStatus?.group === "attention"
        ? videoTaskIssue(video, videoErrorText(video.reason, { state: video.state }))
        : undefined;
    const statusError = imageStatus === "uncertain" ? t("creation.uncertainMedia")
        : imageStatus === "credentials" ? t("creation.originalImageKey")
        : imageStatus === "failed" ? t("creation.error.image") : undefined;
    const uncertain = entry.state === "pending" && !active && !image && !video && !entry.videoReceipt;
    const record = entry.audioSubmission;
    const audioNotice = record && !active && record.state !== "saved" && (record.state !== "submitting" || uncertain) ? record : undefined;
    const transcript = record?.operation === "transcription";
    const safeModel = splitModelInformation(modelOptionName(entry.model)).name;
    const model = entry.mode === "video" ? videoDisplayText(safeModel).replace(/https?:\/\/\S+/gi, "") : safeModel;
    const resumeImage = image?.remoteId && ["paused", "waiting", "credentials"].includes(image.status);
    const resumeNativeVideo = video?.taskId && videoStatus?.recoveryAction && window.oneYesDesktop?.videoTasks;

    return (
        <article className="border-b border-border/80 pb-6 last:border-b-0" data-creation-entry={entry.mode}>
            <div className="flex justify-end">
                <div className="max-w-[92%] rounded-2xl rounded-tr-md bg-secondary px-4 py-3 sm:max-w-[86%]">
                    <p className="m-0! whitespace-pre-wrap break-words text-sm leading-6">{entry.sourceVideoUrl ? "视频超分" : transcript ? t("oneyesAudio.transcription") : entry.prompt}</p>
                    {entry.references.length > 0 && <div className="mt-2 flex flex-wrap justify-end gap-1.5">
                        {entry.references.map(file => <CreationReference key={file.id} file={file} />)}
                    </div>}
                </div>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <span className="grid size-7 shrink-0 place-items-center rounded-md border border-border text-foreground"><Icon size={14} aria-hidden /></span>
                <span className="font-medium text-foreground">{t(`creation.mode.${entry.mode}`)}</span>
                {model && <span className="min-w-0 max-w-[15rem] truncate" title={model}>{model}</span>}
                <time className="ml-auto whitespace-nowrap tabular-nums" dateTime={new Date(entry.createdAt).toISOString()}>
                    {new Date(entry.createdAt).toLocaleTimeString(i18n.language, { hour: "2-digit", minute: "2-digit" })}
                </time>
            </div>
            <div className="mt-3 space-y-2" aria-live="polite">
                {(entry.reply || transcript && entry.state === "saved") && <p className="m-0! whitespace-pre-wrap break-words text-sm leading-6">{entry.reply || t("oneyesAudio.silent")}</p>}
                {entry.plan && <div className="rounded-xl border border-border bg-card px-4 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="m-0! text-sm font-semibold">{t("creation.plan", { mode: t(`creation.mode.${entry.plan.kind}`) })}</h3>
                        <Button size="small" onClick={() => onPlan(entry)}>{t("creation.usePlan")}</Button>
                    </div>
                    <p className="mb-0 mt-2 whitespace-pre-wrap break-words text-sm leading-6 text-muted-foreground">{entry.plan.prompt}</p>
                </div>}
                {media.length > 0 && <div className={media.length > 1 ? "grid grid-cols-1 gap-3 sm:grid-cols-2" : "grid grid-cols-1 gap-3"}>
                    {media.map(file => <CreationResult key={file.id} file={file} prompt={entry.prompt} onReference={onReference} />)}
                </div>}
                {(active || !entry.plan && !entry.reply && !media.length || statusError || failure || entry.error || audioNotice) &&
                    <div className="space-y-1.5">
                        <p className="m-0! flex items-center gap-1.5 text-xs font-medium text-muted-foreground" role="status">
                            {active && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden />}{label}
                        </p>
                        {audioNotice ? <AudioSubmissionNotice record={audioNotice} /> :
                            (statusError || failure || (uncertain ? t(entry.mode === "agent" ? "creation.interruptedPlan" : "creation.uncertainMedia") : entry.error)) && <p className="m-0! whitespace-pre-line break-words text-sm leading-5">
                            {statusError || failure?.title || (uncertain ? t(entry.mode === "agent" ? "creation.interruptedPlan" : "creation.uncertainMedia") : entry.error)}
                        </p>}
                        {failure?.next && <p className="m-0! text-xs leading-5 text-muted-foreground">{failure.next}</p>}
                        <VideoMaterialFeedbackNotice feedback={entry.videoFeedback} />
                    </div>}
                <div className="flex flex-wrap gap-1.5">
                    {!active && !uncertain && record?.state !== "review" && !entry.plan && imageStatus !== "uncertain" && video?.state !== "unknown" &&
                        <Button type="text" size="small" onClick={() => onReuse(entry)}>{t("creation.reusePrompt")}</Button>}
                    {entry.transcriptCues?.length ? <Button type="text" size="small" icon={<Download size={14} />} onClick={() =>
                        saveAs(new Blob([subtitleSrt(entry.transcriptCues!)], { type: "text/plain;charset=utf-8" }), `OneYes-${entry.id}.srt`)}>{t("oneyesAudio.downloadSubtitles")}</Button> : null}
                    {resumeImage && <Button size="small" icon={<RotateCw size={13} />} onClick={() => void imageTasks.resume(image.id).catch(() => message.error(t("creation.recoverFailed")))}>{t("creation.recoverImage")}</Button>}
                    {resumeNativeVideo && <Button size="small" icon={<RotateCw size={13} />} onClick={() => {
                        void resumeNativeVideo.call("retry", video.key).then(refreshVideoRecovery).catch(() => message.error(t("creation.recoverFailed")));
                    }}>{videoStatus.recoveryAction}</Button>}
                    {entry.videoReceipt && !entry.media?.length && !running && <Button size="small" icon={<RotateCw size={13} />} onClick={onResume}>{t("creation.recoverVideo")}</Button>}
                </div>
            </div>
        </article>
    );
}

function useCreationFileUrl(file: CreationFile) {
    const [result, setResult] = useState<{ key: string; url: string }>();
    useEffect(() => {
        let current = true;
        void creationFileUrl(file).then(url => { if (current) setResult({ key: file.storageKey, url }); })
            .catch(() => { if (current) setResult({ key: file.storageKey, url: "" }); });
        return () => { current = false; };
    }, [file.kind, file.storageKey]);
    return result?.key === file.storageKey ? result.url : undefined;
}

export function CreationReference({ file, onRemove }: { file: CreationFile; onRemove?: () => void }) {
    const { t } = useTranslation();
    const src = useCreationFileUrl(file);
    const Icon = creationIcons[file.kind];
    return (
        <span className="inline-flex max-w-52 items-center gap-1.5 rounded-md border border-border bg-background px-1.5 py-1 text-xs" title={file.name}>
            {file.kind === "image" && src
                ? <img className="size-5 shrink-0 rounded-sm object-cover" src={src} alt="" />
                : <Icon size={14} className="shrink-0 text-muted-foreground" aria-hidden />}
            <span className="truncate">{file.name}</span>
            {onRemove && <button type="button" className="ml-0.5 grid size-5 shrink-0 cursor-pointer place-items-center rounded-sm text-sm text-muted-foreground hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                aria-label={t("creation.removeFile", { name: file.name })} onClick={onRemove}>×</button>}
        </span>
    );
}

function CreationResult({ file, prompt, onReference }: { file: CreationFile; prompt: string; onReference: (file: CreationFile) => void }) {
    const { t } = useTranslation();
    const src = useCreationFileUrl(file);
    const addAsset = useAssetStore(state => state.addAsset);
    const { message } = App.useApp();
    const saveAsset = () => {
        if (!src || file.kind === "audio") return;
        const data = { storageKey: file.storageKey, width: file.width ?? 0, height: file.height ?? 0, bytes: file.bytes ?? 0, mimeType: file.mimeType };
        const metadata = { source: "creation", prompt };
        if (file.kind === "image") addAsset({ kind: "image", title: file.name, coverUrl: src, tags: [], metadata, data: { ...data, dataUrl: src } });
        else addAsset({ kind: "video", title: file.name, coverUrl: "", tags: [], metadata, data: { ...data, url: src } });
        message.success(t("common.addedToAssets"));
    };
    return (
        <figure className="m-0! min-w-0 overflow-hidden rounded-xl border border-border bg-card">
            {src ? file.kind === "image"
                ? <Image rootClassName="flex! w-full justify-center bg-muted/50" className="max-h-[380px] w-auto! object-contain" src={src} alt={t("creation.imageResult")} />
                : file.kind === "video"
                    ? <video src={src} controls playsInline preload="metadata" aria-label={t("creation.mode.video")} className="block max-h-[380px] w-full bg-muted/50" />
                    : <div className="flex items-center gap-3 bg-muted/40 px-4 py-4">
                        <AudioLines size={20} className="shrink-0 text-muted-foreground" aria-hidden />
                        {isRawSpeech(file.mimeType) ? <p className="m-0! text-xs text-muted-foreground">{t("oneyesAudio.rawDownload")}</p> :
                            <audio src={src} controls preload="metadata" aria-label={t("creation.mode.audio")} className="h-10 w-full min-w-0" />}
                    </div>
                : <p className="m-0! p-3 text-xs text-muted-foreground" role="status">{t(src === undefined ? "creation.readingFile" : "creation.missingFile")}</p>}
            <figcaption className="space-y-2 px-3 py-2">
                {file.resolutionWarning && <p className="m-0! text-xs leading-5 text-muted-foreground">{file.resolutionWarning}</p>}
                {src && <div className="flex flex-wrap items-center gap-1">
                    <Button size="small" type="text" icon={<Download size={14} />} onClick={() => saveAs(src, file.name)}>{t("common.download")}</Button>
                    <Button size="small" type="text" icon={<ImagePlus size={14} />} onClick={() => onReference(file)}>{t("creation.useReference")}</Button>
                    {file.kind !== "audio" && <Button size="small" type="text" icon={<FolderPlus size={14} />} onClick={saveAsset}>{t("common.addToAssets")}</Button>}
                </div>}
            </figcaption>
        </figure>
    );
}
