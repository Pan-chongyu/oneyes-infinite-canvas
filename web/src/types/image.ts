export type ReferenceImage = {
    id: string;
    name: string;
    type: string;
    dataUrl: string;
    url?: string;
    storageKey?: string;
    fileId?: string;
};

export type ImageTransferProgress = {
    phase: "query" | "connecting" | "download" | "reconnecting" | "verifying" | "saving";
    bytesPerSecond?: number;
    stalled?: boolean;
    retryAt?: number;
    receivedBytes: number;
    totalBytes?: number;
    image?: { url: string; width: number; height: number };
};
