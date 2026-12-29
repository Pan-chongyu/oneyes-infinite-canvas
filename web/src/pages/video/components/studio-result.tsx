import { useState } from "react";
import { App, Button } from "antd";
import { CircleAlert, Copy, Download, FolderPlus, ListVideo, LoaderCircle, Plus, RefreshCw, RotateCcw } from "lucide-react";
import { saveAs } from "file-saver";
import { useTranslation } from "react-i18next";
import { VideoMaterialFeedbackNotice } from "@/components/video-material-checks";
import { videoResolutionLabel, videoSecondsLabel, videoSizeLabel } from "@/components/video-settings-panel";
import { useStoredMediaPreview } from "@/hooks/use-stored-media-preview";
import { useCopyText } from "@/hooks/use-copy-text";
import { formatBytes, formatDuration } from "@/lib/image-utils";
import { videoExtension } from "@/lib/video-source-link";
import { useVideoRecoveryStore } from "@/services/video-recovery";
import { getMediaBlob } from "@/services/file-storage";
import { useAssetStore } from "@/stores/use-asset-store";
import { historyModel, type GenerationLog } from "../studio-history";
import { localPreviewUrl } from "../studio-references";

export function VideoTaskLink() {
    const { t } = useTranslation();
    return window.oneYesDesktop?.videoTasks ? <Button type="text" size="small" icon={<ListVideo size={14} />}
        onClick={() => useVideoRecoveryStore.setState({ open: true })}>{t("videoWorkbench.taskDetails")}</Button> : null;
}

export function PendingVideo({ submitting, elapsed }: { submitting?: boolean; elapsed: number }) {
    const { t } = useTranslation();
    return <div className="studio-screen" role="status">
        <div className="flex max-w-sm flex-col items-center gap-3 px-6 text-center">
            <LoaderCircle className="size-7 motion-safe:animate-spin" />
            <span className="font-medium tabular-nums">{t(submitting ? "videoWorkbench.submit" : "workbench.generating")} · {formatDuration(elapsed)}</span>
            {!submitting && <span className="text-xs leading-relaxed text-muted-foreground">{t("videoWorkbench.wait")}</span>}
        </div>
    </div>;
}

export function StudioResult({ log, elapsed, busy, onReuse, onReference, onQuery }: {
    log: GenerationLog;
    elapsed: number;
    busy: boolean;
    onReuse: () => void;
    onReference?: (url: string) => void;
    onQuery: () => void;
}) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const copy = useCopyText();
    const [unplayable, setUnplayable] = useState(false);
    const [downloading, setDownloading] = useState(false);
    const [duration, setDuration] = useState(0);
    const addAsset = useAssetStore(state => state.addAsset);
    const { video, prompt, status } = log;
    const { url: src, loading } = useStoredMediaPreview(localPreviewUrl(video?.url), video?.storageKey);
    const queryable = status === "failed" && log.task?.id && log.task.provider !== "plugin";

    async function download() {
        if (!video || !src || downloading) return;
        setDownloading(true);
        try {
            const blob = video.storageKey ? await getMediaBlob(video.storageKey) : await (await fetch(src)).blob();
            if (!blob?.size) throw Error();
            saveAs(blob, "OneYes-Video-" + log.createdAt + "." + videoExtension(video.mimeType));
        } catch {
            message.error(t("videoWorkbench.resultMissing"));
        } finally { setDownloading(false); }
    }

    function saveAsset() {
        if (!video || !src) return;
        addAsset({
            kind: "video", title: log.title || t("videoWorkbench.resultTitle"), coverUrl: "", tags: [], source: t("videoWorkbench.source"),
            data: { url: src, storageKey: video.storageKey, width: video.width, height: video.height, bytes: video.bytes, mimeType: video.mimeType },
            metadata: { source: "video-page", prompt },
        });
        message.success(t("common.addedToAssets"));
    }

    return <div className="flex min-h-0 flex-1 flex-col gap-4" data-studio-result={status}>
        {status === "pending" ? <PendingVideo elapsed={elapsed} /> :
            status === "success" && loading ? <div className="studio-screen" role="status"><LoaderCircle className="motion-safe:animate-spin" aria-label={t("videoWorkbench.loadingVideo")} /></div> :
            status === "success" && src && !unplayable ?
            <div className="studio-screen">
                <video src={src} controls playsInline preload="metadata" className="size-full object-contain" onError={() => setUnplayable(true)}
                    onLoadedMetadata={event => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)} />
            </div> :
            <div className="studio-screen overflow-y-auto!">
                <div className="m-auto flex max-w-lg flex-col items-center gap-3 p-5 text-center text-sm">
                    <CircleAlert size={26} className="text-destructive" />
                    {status === "success" ? t("videoWorkbench.resultMissing") : log.feedback ?
                        <VideoMaterialFeedbackNotice feedback={log.feedback} /> : log.error || t("workbench.generationFailed")}
                    <div className="flex flex-wrap justify-center gap-1.5">
                        {queryable && <Button size="small" icon={<RefreshCw size={13} />} onClick={onQuery} disabled={busy} data-query-original>{t("videoWorkbench.queryOriginal")}</Button>}
                        <VideoTaskLink />
                    </div>
                </div>
            </div>}
        {video && src && !unplayable && status === "success" && <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div className="flex flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-xs whitespace-nowrap text-muted-foreground">
                {video.width > 0 && video.height > 0 && <span>{video.width} × {video.height}</span>}
                {duration > 0 && <span>{t("videoWorkbench.duration", { time: formatDuration(duration * 1000) })}</span>}
                {video.bytes > 0 && <span>{formatBytes(video.bytes)}</span>}
            </div>
            {onReference && <Button size="small" disabled={busy} data-use-video-reference onClick={() => onReference(src)} icon={<Plus size={13} />}>{t("videoWorkbench.asReference")}</Button>}
            <Button size="small" data-save-video-asset onClick={saveAsset} icon={<FolderPlus size={13} />}>{t("common.addToAssets")}</Button>
            <Button size="small" onClick={() => void download()} loading={downloading} icon={<Download size={13} />}>{t("common.download")}</Button>
        </div>}
        <div className="space-y-2 border-t pt-3 text-xs">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <strong className="min-w-0 flex-1 truncate text-sm font-medium" title={historyModel(log.model)}>{historyModel(log.model)}</strong>
                {prompt && <Button type="text" size="small" icon={<Copy size={13} />} onClick={() => copy(prompt)}>{t("videoWorkbench.copyPrompt")}</Button>}
                {status !== "pending" && <Button size="small" disabled={busy} icon={<RotateCcw size={13} />} data-reuse-log onClick={onReuse}>
                    {t("videoWorkbench.reuse")}
                </Button>}
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
                {log.resolution && <span>{videoResolutionLabel(log.resolution)}</span>}
                {!log.sourceVideoUrl ? <><span>{videoSizeLabel(log.size)}</span><span>{videoSecondsLabel(log.seconds)}</span></> : <span>{t("videoWorkbench.sourceAsIs")}</span>}
                {status === "success" && log.durationMs > 0 && <span>{t("videoWorkbench.elapsed", { time: formatDuration(log.durationMs) })}</span>}
            </div>
            {prompt && <div data-result-prompt className="thin-scrollbar max-h-28 overflow-y-auto text-sm leading-relaxed break-words whitespace-pre-wrap">{prompt}</div>}
        </div>
    </div>;
}
