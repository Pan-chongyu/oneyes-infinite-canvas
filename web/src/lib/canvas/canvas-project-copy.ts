import type { CanvasProject } from "@/stores/canvas/use-canvas-store";

export function copyCanvasProjectSnapshot(source: CanvasProject, title: string): CanvasProject {
    const copy = structuredClone(source);
    copy.title = title;
    copy.createdAt = copy.updatedAt = new Date().toISOString();

    // Node IDs remain local to this document so plugin data and references still resolve.
    for (const { metadata } of copy.nodes) {
        if (!metadata) continue;
        const hasTask = Boolean(metadata.imageTaskId || metadata.videoTaskId || metadata.videoJobKey || metadata.videoDiagnosticId || metadata.videoRecoveryState);
        delete metadata.imageTaskId;
        delete metadata.videoTaskId;
        delete metadata.videoModelCallId;
        delete metadata.videoTaskProvider;
        delete metadata.videoJobKey;
        delete metadata.videoSavedSha256;
        delete metadata.videoDiagnosticId;
        delete metadata.videoDiagnostics;
        delete metadata.videoMaterialFeedback;
        delete metadata.videoRecoveryState;
        delete metadata.videoErrorCode;
        delete metadata.videoServerStatus;
        if (metadata.smartEdit) delete metadata.smartEdit.editorOutputId;
        for (const item of metadata.studio?.items ?? []) {
            if (item.state === "started") item.state = "pending";
        }

        for (const image of metadata.images ?? []) {
            if (image.status === "loading" || image.imageTaskId) {
                image.status = image.content || image.storageKey ? "success" : "idle";
                delete image.errorDetails;
                delete image.loadingMessage;
            }
            delete image.imageTaskId;
        }
        for (const text of metadata.texts ?? []) {
            if (text.status === "loading") {
                text.status = text.content ? "success" : "idle";
                delete text.errorDetails;
            }
        }
        if (hasTask || metadata.status === "loading") {
            const hasResult = metadata.content || metadata.storageKey ||
                metadata.images?.some(image => image.content || image.storageKey) ||
                metadata.texts?.some(text => text.content);
            metadata.status = hasResult ? "success" : "idle";
            delete metadata.errorDetails;
            delete metadata.loadingMessage;
        }
    }
    return copy;
}
