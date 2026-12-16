import i18n from "@/i18n";
import type { TFunction } from "i18next";

export const AUDIO_CHANNEL_ID = "oneyes-audio";
export const AUDIO_GROUP_ID = 25;
export const TTS_MODEL = "grok-tts";
export const STT_MODEL = "grok-stt";
export const REALTIME_MODELS = ["grok-voice-latest", "grok-voice-3.0"] as const;
export type RealtimeModel = typeof REALTIME_MODELS[number];
export const STT_SELECTION = `${AUDIO_CHANNEL_ID}::${STT_MODEL}`;
export const AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;
export const TRANSCRIPTION_FILE_ACCEPT = "audio/*,.mp3,.wav,.m4a,.flac,.ogg,.opus,.aac,.webm";
export const speechFormats = ["mp3", "wav", "pcm", "mulaw", "alaw"] as const;
// OneYes speech uses model-specific voice IDs. Older nodes can have a generic OpenAI voice.
export const speechVoices = [
    "eve", "ara", "rex", "sal", "leo", "carina", "zagan", "helix", "orion", "luna", "iris", "altair",
    "zenith", "perseus", "helios", "lux", "kepler", "rigel", "cosmo", "celeste", "ursa", "sirius",
    "lumen", "castor", "naksh", "atlas", "aurora", "liora",
] as const;

export function speechVoice(value?: string) {
    const id = typeof value === "string" ? value.trim().toLowerCase() : "";
    return speechVoices.find(voice => voice === id) ?? "eve";
}

export function speechVoiceName(value?: string) {
    const id = speechVoice(value);
    return id[0].toUpperCase() + id.slice(1);
}

export function speechVoiceOptions(t: TFunction) {
    return speechVoices.map(value => ({ value, label: `${speechVoiceName(value)} · ${t(`oneyesAudio.voices.${value}`)}` }));
}
export const transcriptionFormats = ["json", "text", "verbose_json"] as const;
export type SpeechFormat = typeof speechFormats[number];
export type TranscriptionFormat = typeof transcriptionFormats[number];
export type AudioOperation = "speech" | "transcription";

export const audioText = (key: string, values?: Record<string, unknown>) => i18n.t(`oneyesAudio.${key}`, values);

export function audioOperation(value: string | undefined): AudioOperation | undefined {
    const id = value?.includes("::") ? value.slice(value.indexOf("::") + 2) : value;
    return id === TTS_MODEL ? "speech" : id === STT_MODEL ? "transcription" : undefined;
}

export function publishedAudioModel(name: string) {
    return name === TTS_MODEL || name === STT_MODEL;
}

export function realtimeAudioModel(value?: string): value is RealtimeModel {
    return REALTIME_MODELS.some(model => model === value);
}

export function catalogAudioModel(name: string) {
    return publishedAudioModel(name) || realtimeAudioModel(name);
}

export function restrictedAudioModel(name: string) {
    return /^grok-(?:tts|stt|voice)(?:$|[-_\s[【(（])/i.test(name);
}

export function speechFormat(value: string): SpeechFormat {
    return speechFormats.find(format => format === value) ?? "mp3";
}

export function transcriptionFormat(value: string): TranscriptionFormat {
    return transcriptionFormats.find(format => format === value) ?? "json";
}

export const audioLanguages = ["auto", "zh", "en", "ja", "ko", "fr", "de", "es"] as const;

export function audioLanguage(value: string, operation: AudioOperation) {
    return audioLanguages.find(language => language === value) || (operation === "speech" ? "zh" : "auto");
}

export type AudioSubmission = {
    id: string;
    operation: AudioOperation;
    state: "submitting" | "saved" | "failed" | "review";
    requestId?: string;
    reason?: AudioSubmissionReason;
};

const submissionReasons = ["key", "input", "file", "fileSize", "rawInput", "limit", "unavailable", "unknown", "usage", "format", "save", "prepare", "unsent"] as const;
export type AudioSubmissionReason = typeof submissionReasons[number];

export function audioSubmissionDetails({ reason }: AudioSubmission) {
    return audioText(`error.${reason && submissionReasons.includes(reason) ? reason : "unknown"}`);
}

export function audioReviewRequired(submission?: AudioSubmission) {
    return submission?.state === "review" || submission?.state === "submitting";
}

export function audioRecordLabel(submission: AudioSubmission) {
    return audioText("record", { id: audioRecordId(submission) });
}

export function validAudioRecordId(id: unknown): id is string {
    return typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
}

export function audioRecordId(submission: AudioSubmission) {
    return validAudioRecordId(submission.requestId) ? submission.requestId : validAudioRecordId(submission.id) ? submission.id : "";
}

export function transcriptionFileIssue(file?: { bytes?: number; type?: string } | { size: number; type?: string }) {
    const size = file && ("size" in file ? file.size : file.bytes);
    if (!file || size === 0) return "file";
    if ((size ?? 0) > AUDIO_UPLOAD_BYTES) return "fileSize";
    if (isRawSpeech(file.type)) return "rawInput";
    if (file.type && !/^(?:audio\/|application\/(?:octet-stream|ogg)$|video\/webm$)/i.test(file.type)) return "input";
}

export function audioOriginalIssue(file?: Parameters<typeof transcriptionFileIssue>[0]) {
    const code = transcriptionFileIssue(file);
    return code ? audioText(`error.${code}`) : "";
}

export function transcriptionSourceIssue(sources: { bytes?: number; type?: string; storageKey?: string; url?: string }[]) {
    if (sources.length !== 1) return audioText("single");
    const [source] = sources;
    const issue = audioOriginalIssue(source);
    if (issue) return issue;
    return source.storageKey || /^(?:blob:|data:audio\/)/.test(source.url || "") ? "" : audioText("error.file");
}

export function isRawSpeech(mimeType?: string) {
    return /^(audio\/(?:pcm|mulaw|alaw|basic|l16))(?:;|$)/i.test(mimeType || "");
}
