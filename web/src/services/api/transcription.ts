import { buildApiUrl, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import { validateCues } from "@/lib/canvas/studio";
import type { SubtitleCue } from "@/types/studio";
import { measureModelCall } from "../model-call-stats";
import { audioLanguage, audioText, restrictedAudioModel, STT_MODEL, transcriptionFileIssue, transcriptionFormat, type TranscriptionFormat } from "@/lib/oneyes-audio";
import { AudioRequestError, requestOneYesAudio } from "./oneyes-audio-request";
import { getMediaBlob } from "../file-storage";

export type AudioTranscript = { text: string; cues: SubtitleCue[]; format: TranscriptionFormat; duration?: number };

export async function requestAudioTranscription(config: AiConfig, blob: Blob, name: string, signal?: AbortSignal): Promise<AudioTranscript> {
    const issue = transcriptionFileIssue(blob);
    if (issue) throw new AudioRequestError(issue);
    const format = transcriptionFormat(config.audioTranscriptFormat);
    const language = audioLanguage(config.audioLanguage, "transcription");
    const body = new FormData();
    body.append("model", STT_MODEL);
    body.append("response_format", format);
    if (language !== "auto") body.append("language", language);
    // Use a basename only. Fetch supplies the multipart boundary.
    body.append("file", blob, name.split(/[/\\]/).at(-1)?.replace(/[\r\n\0]/g, "") || "audio");
    return requestOneYesAudio(config, config.model || config.audioModel, "transcription", body, signal, async response => {
        const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
        if (format === "text") {
            if (mime !== "text/plain") throw new AudioRequestError("format");
            const text = await response.text();
            return { text, cues: [], format };
        }
        if (mime !== "application/json") throw new AudioRequestError("format");
        const value = await response.json().catch(() => null);
        if (typeof value?.text !== "string" || value.error) throw new AudioRequestError("format");
        if (format === "json") return { text: value.text, cues: [], format };
        const duration = typeof value.duration === "number" && Number.isFinite(value.duration) && value.duration > 0 ? value.duration : undefined;
        const cues: SubtitleCue[] = [];
        for (const timeline of [value.segments, value.words]) {
            if (!Array.isArray(timeline)) continue;
            for (const item of timeline) {
                const text = item?.text ?? item?.word;
                if (typeof text !== "string" || !text.trim() || !Number.isFinite(item.start) || !Number.isFinite(item.end) || item.start < (cues.at(-1)?.end ?? 0) || item.end <= item.start) continue;
                cues.push({ start: item.start, end: item.end, text });
            }
            if (cues.length) break;
        }
        return { text: value.text, cues, format, duration };
    });
}

export async function readTranscriptionSource(source: { storageKey?: string; url?: string }, signal?: AbortSignal) {
    try {
        const blob = source.storageKey ? await getMediaBlob(source.storageKey) :
            source.url?.startsWith("data:audio/") || source.url?.startsWith("blob:") ? await (await fetch(source.url, { signal })).blob() : null;
        if (blob) return blob;
    } catch { signal?.throwIfAborted(); }
    throw new AudioRequestError("file");
}

export async function transcribeAudio(config: AiConfig, blob: Blob, model: string, signal?: AbortSignal): Promise<SubtitleCue[]> {
    if (!model.trim()) throw Error("请先选择或填写支持时间戳的语音识别模型");
    if (restrictedAudioModel(model.split("::").at(-1) || "")) {
        throw Error(audioText("transcriptionEntry"));
    }
    const target = resolveModelRequestConfig(config, model);
    if (!target.apiKey || target.apiFormat === "gemini") throw Error("请配置 OpenAI 兼容的语音识别接口和 Key");
    const body = new FormData();
    body.append("file", blob, "speech.wav");
    body.append("model", target.model);
    body.append("response_format", "verbose_json");
    body.append("timestamp_granularities[]", "segment");
    return measureModelCall("audio", target.model, signal, async observe => {
        const response = await fetch(buildApiUrl(target.baseUrl, "/audio/transcriptions"), { method: "POST", headers: { Authorization: `Bearer ${target.apiKey}` }, body, signal });
        observe(undefined, response.status);
        if (!response.ok)
            throw Error(
                response.status === 404
                    ? "当前接口不支持语音识别，请选择已开通的识别模型"
                    : response.status === 401 || response.status === 403
                      ? "语音识别未获授权，请检查 Key 和分组权限"
                      : `语音识别失败（HTTP ${response.status}），请检查模型、额度或网络后手动重试`,
            );
        const value = await response.json().catch(() => null);
        observe(value);
        if (!Array.isArray(value?.segments) || value.segments.some((item: unknown) => !item || typeof item !== "object")) throw Error("模型未返回字幕时间戳，请选择支持 verbose_json 和 segment 时间戳的识别模型");
        return validateCues(value.segments.map((item: { start: number; end: number; text: string; speaker?: unknown }) => ({ start: item.start, end: item.end, text: item.text, ...(typeof item.speaker === "string" ? { speaker: item.speaker } : {}) })));
    });
}
