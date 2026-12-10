import { audioOperation, audioText, validAudioRecordId, type AudioOperation, type AudioSubmissionReason } from "@/lib/oneyes-audio";
import { buildApiUrl, isAuthorizedAudioModel, modelOptionName, OPENAI_BASE_URL, resolveModelChannel, type AiConfig } from "@/stores/use-config-store";
import { measureModelCall } from "../model-call-stats";

type AudioErrorCode = Exclude<AudioSubmissionReason, "save" | "prepare" | "unsent">;

export class AudioRequestError extends Error {
    constructor(readonly code: AudioErrorCode, readonly requestId?: string) {
        super(audioText(`error.${code}`));
    }
    get requiresReview() { return this.code === "unknown" || this.code === "usage" || this.code === "format"; }
}

export async function requestOneYesAudio<T>(config: AiConfig, selection: string, operation: AudioOperation,
    body: string | FormData, signal: AbortSignal | undefined, read: (response: Response) => Promise<T>) {
    const model = modelOptionName(selection);
    const channel = resolveModelChannel(config, selection);
    if (!isAuthorizedAudioModel(channel, model) || audioOperation(model) !== operation) throw new AudioRequestError("key");
    signal?.throwIfAborted();
    return measureModelCall("audio", model, signal, async observe => {
        let requestId: string | undefined;
        try {
            const response = await fetch(buildApiUrl(OPENAI_BASE_URL, operation === "speech" ? "/audio/speech" : "/audio/transcriptions"), {
                method: "POST", credentials: "omit", redirect: "error", signal, body,
                headers: { Authorization: `Bearer ${channel.apiKey.trim()}`, ...(typeof body === "string" && { "Content-Type": "application/json" }) },
            });
            observe(undefined, response.status);
            const id = response.headers.get("x-request-id");
            if (validAudioRecordId(id)) requestId = id;
            if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const code = payload?.error?.code ?? payload?.code;
                if (code === "audio_usage_unavailable") throw new AudioRequestError("usage", requestId);
                if (code === "audio_outcome_unknown" || response.status === 409 || response.status === 408 || response.status >= 500) throw new AudioRequestError("unknown", requestId);
                if (response.status === 401 || response.status === 403) throw new AudioRequestError("key", requestId);
                if (response.status === 429 || response.status === 402) throw new AudioRequestError("limit", requestId);
                if (response.status === 413) throw new AudioRequestError(operation === "transcription" ? "fileSize" : "input", requestId);
                throw new AudioRequestError([400, 415, 422].includes(response.status) ? "input" : "unavailable", requestId);
            }
            try { return await read(response); }
            catch (error) {
                if (error instanceof AudioRequestError) throw new AudioRequestError(error.code, requestId);
                throw new AudioRequestError("unknown", requestId);
            }
        } catch (error) {
            // A cancelled read or network failure cannot prove whether the site processed a write.
            if (signal?.aborted) throw new AudioRequestError("unknown", requestId);
            throw error instanceof AudioRequestError ? error : new AudioRequestError("unknown", requestId);
        }
    });
}
