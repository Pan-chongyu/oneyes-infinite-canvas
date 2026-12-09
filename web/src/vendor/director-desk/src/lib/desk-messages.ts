import type { DirectorCameraCapture, DirectorCameraShot, DirectorProject } from "../studio/editor/schema/directorProject";
import type { ViewportAspectRatio } from "../studio/editor/schema/viewportAspectRatio";

type StoredCamera = Omit<DirectorCameraShot, "captures"> & { captures?: (Omit<DirectorCameraCapture, "dataUrl"> & { attachmentKey: string })[] };
type StoredProject = Omit<DirectorProject, "cameras"> & { cameras: StoredCamera[] };
export type Scene = { project: StoredProject; keys: string[]; aspectRatio?: ViewportAspectRatio };
export type Attachment = { key: string; file: Blob };
export type DeskAction =
    | { action: "load" }
    | { action: "save"; scene: Scene; added: Attachment[] }
    | { action: "background" }
    | { action: "captures"; items: { file: Blob; name: string }[] }
    | { action: "recording"; file: Blob; name: string; recordingId: string }
    | { action: "close" };
