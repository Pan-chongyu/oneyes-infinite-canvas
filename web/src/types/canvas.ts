export type Position = {
    x: number;
    y: number;
};

export type ViewportTransform = {
    x: number;
    y: number;
    k: number;
};

export enum CanvasNodeType {
    Image = "image",
    Text = "text",
    Config = "config",
    Video = "video",
    Audio = "audio",
    Group = "group",
}

// Node types are open strings: built-ins use CanvasNodeType and plugins use "<pluginId>:<name>".
export type CanvasNodeTypeId = CanvasNodeType | (string & {});

export type CanvasNodeStatus = "idle" | "success" | "loading" | "error";
export type CanvasGenerationMode = "text" | "image" | "video" | "audio";
export type CanvasImageGenerationType = "generation" | "edit";

export type CanvasNodeImage = {
    resolutionWarning?: string;
    id: string;
    imageTaskId?: string;
    status: CanvasNodeStatus;
    loadingMessage?: string;
    errorDetails?: string;
    content: string;
    storageKey?: string;
    naturalWidth: number;
    naturalHeight: number;
    bytes: number;
    mimeType: string;
};

export type CanvasNodeText = {
    id: string;
    status: CanvasNodeStatus;
    errorDetails?: string;
    content: string;
};

export type CanvasNodeMetadata = {
    resolutionWarning?: string;
    smartEdit?: import('./smart-edit').SmartEditSettings;
    studio?: import('./studio').StudioSettings;
    directorScene?: import("./director").DirectorScene;
    directorAssistant?: import("./director").DirectorAssistantSettings;
    directorDesk?: import("./director").DirectorDeskData;
    creatorSettings?: import("./creator-tools").CreatorSettings;
    upscaleSourceId?: string;
    imageTaskId?: string;
    content?: string;
    composerContent?: string;
    prompt?: string;
    status?: CanvasNodeStatus;
    loadingMessage?: string;
    errorDetails?: string;
    fontSize?: number;
    generationMode?: CanvasGenerationMode;
    generationType?: CanvasImageGenerationType;
    model?: string;
    reasoningEffort?: "auto" | "low" | "medium" | "high" | "xhigh";
    size?: string;
    generationSizes?: Partial<Record<"image" | "video", string>>;
    generationModels?: Partial<Record<CanvasGenerationMode, string>>;
    quality?: string;
    background?: string;
    count?: number;
    textCount?: number;
    videoFrameCount?: number;
    videoPromptSourceId?: string;
    texts?: CanvasNodeText[];
    primaryTextId?: string;
    seconds?: string;
    vquality?: string;
    generateAudio?: string;
    watermark?: string;
    videoMode?: string;
    videoOutputFormat?: string;
    videoReferenceTask?: string;
    videoFrameRole?: string;
    sourceVideoUrl?: string;
    audioVoice?: string;
    audioFormat?: string;
    audioSpeed?: string;
    audioInstructions?: string;
    audioLanguage?: string;
    audioTranscriptFormat?: string;
    generationAudioSettings?: Partial<Record<"speech" | "transcription" | "custom", { language?: string; voice?: string; format: string }>>;
    audioSubmission?: import("@/lib/oneyes-audio").AudioSubmission;
    transcriptCues?: import("./studio").SubtitleCue[];
    references?: string[];
    naturalWidth?: number;
    naturalHeight?: number;
    freeResize?: boolean;
    images?: CanvasNodeImage[];
    primaryImageId?: string;
    storageKey?: string;
    mimeType?: string;
    bytes?: number;
    durationMs?: number;
    videoTaskId?: string;
    videoModelCallId?: string;
    videoJobKey?: string;
    videoSavedSha256?: string;
    videoDiagnosticId?: string;
    videoDiagnostics?: ReturnType<typeof import('../../../desktop/video-diagnostics.mjs').safeVideoDiagnostics>;
    videoMaterialFeedback?: import('../../../desktop/video-diagnostics.mjs').VideoMaterialFeedback;
    videoRecoveryState?: string;
    videoErrorCode?: string;
    videoServerStatus?: string;
    videoTaskProvider?: "openai" | "gemini";
    groupId?: string;
    interactive?: boolean; // Plugin node interaction/move state; see CanvasNodeDefinition.interactionToggle.
};

export type CanvasNodeData = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    position: Position;
    width: number;
    height: number;
    metadata?: CanvasNodeMetadata;
};

export type CanvasConnection = {
    id: string;
    fromNodeId: string;
    toNodeId: string;
};

export type CanvasAssistantReference = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    dataUrl?: string;
    storageKey?: string;
    text?: string;
};

export type CanvasAssistantImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    prompt: string;
};

export type CanvasAssistantMessage = {
    id: string;
    role: "user" | "assistant" | "system" | "tool" | "error";
    title?: string;
    text: string;
    meta?: string;
    detail?: unknown;
    references?: CanvasAssistantReference[];
};

export type CanvasAssistantSession = {
    id: string;
    title: string;
    messages: CanvasAssistantMessage[];
    createdAt: string;
    updatedAt: string;
};

export type ConnectionHandle = {
    nodeId: string;
    handleType: "source" | "target";
};

export type SelectionBox = {
    startWorldX: number;
    startWorldY: number;
    currentWorldX: number;
    currentWorldY: number;
    additive: boolean;
    initialSelectedNodeIds: string[];
};

export type ContextMenuState =
    | { type: "canvas"; x: number; y: number; position: Position }
    | {
          type: "node";
          x: number;
          y: number;
          nodeId: string;
      }
    | {
          type: "connection";
          x: number;
          y: number;
          connectionId: string;
      };
