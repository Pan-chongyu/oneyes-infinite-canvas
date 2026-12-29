import type { ReferenceKind, VideoMaterial, VideoReferenceSet } from "@/services/api/video-reference-check";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";

const names = {
    zh: { image: "图片", video: "视频", audio: "音频" },
    en: { image: "Image", video: "Video", audio: "Audio" },
};
const labelPattern = /(?<![\w@＠])[@＠](图片|视频|音频|Image|Video|Audio)(\d+)/gu;

export function studioLabel(kind: ReferenceKind, index: number, english: boolean) {
    return "@" + (english ? names.en : names.zh)[kind] + (index + 1);
}

// Number each kind in the same order as the inspected upload, never by the combined strip position.
export function studioMention(item: VideoMaterial, english: boolean, previewUrl?: string): CanvasResourceReference {
    return {
        id: item.key, nodeId: item.source.id, kind: item.kind, active: true,
        label: studioLabel(item.kind, item.index, english), title: item.name, previewUrl,
    };
}

// One pass avoids swapping a label twice or matching the "1" in "10". Only explicit @ tokens are references.
export function remapStudioMentions(prompt: string, kind: ReferenceKind, before: { id: string }[], after: { id: string }[]) {
    return prompt.replace(labelPattern, (token, name, number) => {
        if (names.zh[kind] !== name && names.en[kind] !== name) return token;
        const source = before[Number(number) - 1];
        if (!source) return token;
        const index = after.findIndex(item => item.id === source.id);
        return index < 0 ? "" : token[0] + name + (index + 1);
    });
}

// A draft can contain many alternatives. The explicit opt-in sends only named originals, once per
// type in first-mention order. Only the request copy and the history of that request get compact labels.
export function studioReferencePlan(prompt: string, draft: VideoReferenceSet, onlyMentioned: boolean) {
    const order = { image: [] as number[], video: [] as number[], audio: [] as number[] };
    const files = { image: draft.referenceImages, video: draft.referenceVideos, audio: draft.referenceAudios };
    let missing: string | undefined;
    const text = prompt.replace(labelPattern, (token, name, number) => {
        const kind = name === "图片" || name === "Image" ? "image" : name === "视频" || name === "Video" ? "video" : "audio";
        const index = Number(number) - 1;
        if (!files[kind][index] || String(index + 1) !== number) {
            missing ??= token;
            return token;
        }
        if (!onlyMentioned) return token;
        const group = order[kind];
        if (!group.includes(index)) group.push(index);
        return studioLabel(kind, group.indexOf(index), name === names.en[kind]);
    });
    const references: VideoReferenceSet = onlyMentioned ? {
        referenceImages: order.image.map(i => files.image[i]),
        referenceVideos: order.video.map(i => files.video[i]),
        referenceAudios: order.audio.map(i => files.audio[i]),
    } : draft;
    return { text, references, missing };
}

// Historical remote addresses and pre-upload identifiers are never loaded into browser media elements.
export function localPreviewUrl(url?: string) {
    return url && /^(?:blob:|data:(?:image|video|audio)\/|oneyes-canvas:\/\/app\/video-tasks\/[a-f0-9-]{36}\/content$)/i.test(url) ? url : undefined;
}
