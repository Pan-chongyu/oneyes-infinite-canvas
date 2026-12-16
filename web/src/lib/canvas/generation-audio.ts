import { normalizeAudioFormatValue, normalizeAudioSpeedValue, normalizeAudioVoiceValue } from "@/lib/audio-generation";
import { audioLanguage, audioOperation, speechFormat, speechVoice, transcriptionFormat } from "@/lib/oneyes-audio";
import type { AiConfig } from "@/stores/use-config-store";
import type { CanvasNodeMetadata } from "@/types/canvas";

/** Only persist the parameters actually used by this operation, never the connection. */
export function generationAudioSnapshot(config: AiConfig): Partial<CanvasNodeMetadata> {
    const { model } = config;
    const operation = audioOperation(model);
    if (operation === "speech") return {
        model, audioLanguage: audioLanguage(config.audioLanguage, operation),
        audioVoice: speechVoice(config.audioVoice), audioFormat: speechFormat(config.audioFormat),
    };
    if (operation === "transcription") return {
        model, audioLanguage: audioLanguage(config.audioLanguage, operation),
        audioTranscriptFormat: transcriptionFormat(config.audioTranscriptFormat),
    };
    return {
        model, audioVoice: normalizeAudioVoiceValue(config.audioVoice), audioFormat: normalizeAudioFormatValue(config.audioFormat),
        audioSpeed: normalizeAudioSpeedValue(config.audioSpeed), audioInstructions: config.audioInstructions.trim(),
    };
}
