import type { VideoModelInfo } from "./video-model-catalog";
import type { ReferenceVideo } from "@/types/media";

const sourceExtensions = /\.(?:mp4|flv|mov|3gp|avi|mpg|asf|wmv|mkv|ts|webm|mxf)$/i;

export function videoSourceLink(value: string | undefined, parameters: NonNullable<VideoModelInfo["parameters"]>, sourceOnly = false) {
    try {
        const url = new URL(value || "");
        const kind = url.protocol === "https:" ? "https_url" : url.protocol === "http:" ? "http_url" : "";
        if (!parameters.reference_input_types?.includes(kind) || url.username || url.password || url.hash) return;
        if (!url.hostname.includes(".") || /(?:^|\.)(?:localhost|local|internal)$|^(?:\d+\.){3}\d+$|\.\.|^\.|\.$/i.test(url.hostname)) return;
        if (sourceOnly && (!sourceExtensions.test(url.pathname) || parameters.source_video_max_url_chars &&
            new TextEncoder().encode(url.href).length > parameters.source_video_max_url_chars)) return;
        return url.href;
    } catch { return; }
}

export function videoExtension(mimeType?: string) {
    if (mimeType === "video/quicktime") return "mov";
    if (mimeType === "video/webm") return "webm";
    return "mp4";
}

export function sourceVideoReference(value: string | undefined, id = "source-video"): ReferenceVideo[] {
    const url = value?.trim();
    return url ? [{ id, name: "源视频", url, type: "" }] : [];
}
