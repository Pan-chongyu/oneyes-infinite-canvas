import localforage from "localforage";
import type { AiConfig } from "@/stores/use-config-store";
import type { AudioSubmission } from "@/lib/oneyes-audio";
import type { SubtitleCue } from "@/types/studio";
import type { VideoGenerationTask } from "@/services/api/video";
import type { VideoMaterialFeedback } from "../../../desktop/video-diagnostics.mjs";

export type CreationMedium = "image" | "video" | "audio";
export type CreationMode = CreationMedium | "agent";
export const creationMedia = ["image", "video", "audio"] as const;

export type CreationFile = {
    id: string;
    kind: CreationMedium;
    name: string;
    storageKey: string;
    mimeType: string;
    bytes?: number;
    width?: number;
    height?: number;
    durationMs?: number;
    resolutionWarning?: string;
};

export type CreationOptions = Partial<Pick<AiConfig, "quality" | "size" | "count" | "background" | "vquality" | "videoSeconds" |
    "videoMode" | "videoGenerateAudio" | "videoWatermark" | "videoOutputFormat" | "videoReferenceTask" | "videoFrameRole" |
    "audioVoice" | "audioFormat" | "audioSpeed" | "audioInstructions" |
    "audioLanguage" | "audioTranscriptFormat">>;
export type CreationPlan = { kind: CreationMedium; prompt: string };
export type CreationEntry = {
    id: string;
    createdAt: number;
    mode: CreationMode;
    prompt: string;
    model: string;
    references: CreationFile[];
    sourceVideoUrl?: string;
    options: CreationOptions;
    state: "pending" | "saved" | "failed";
    media?: CreationFile[];
    reply?: string;
    plan?: CreationPlan;
    error?: string;
    videoJobKey?: string;
    videoReceipt?: { task: VideoGenerationTask; site: string; credential: string };
    videoFeedback?: VideoMaterialFeedback;
    audioSubmission?: AudioSubmission;
    transcriptCues?: SubtitleCue[];
};

export type CreationSession = {
    id: string;
    title: string;
    updatedAt: number;
    draft: {
        mode: CreationMode;
        prompt: string;
        references: CreationFile[];
        sourceVideoUrl?: string;
        models: Partial<Record<CreationMode, string>>;
        audioLanguages?: Partial<Record<"speech" | "transcription", string>>;
        options: Partial<Record<CreationMedium, CreationOptions>>;
    };
    entries: CreationEntry[];
};

const sessions = localforage.createInstance({ name: "infinite-canvas", storeName: "creation_sessions" });

export const creationStorage = {
    async list() {
        const items: CreationSession[] = [];
        await sessions.iterate<CreationSession, void>(session => { items.push(session); });
        return items.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    put: (session: CreationSession) => sessions.setItem(session.id, session),
    remove: (id: string) => sessions.removeItem(id),
    async collectFiles(keys: Set<string>) {
        await sessions.iterate<CreationSession, void>(session => {
            for (const file of session.draft.references) keys.add(file.storageKey);
            for (const entry of session.entries) {
                for (const file of entry.references) keys.add(file.storageKey);
                for (const file of entry.media ?? []) keys.add(file.storageKey);
            }
        });
    },
};
