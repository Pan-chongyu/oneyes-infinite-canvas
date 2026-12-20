import type { AiTextMessage } from "@/services/api/image";
import i18n from "@/i18n";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import { CanvasNodeType, type CanvasConnection, type CanvasNodeData } from "@/types/canvas";
import { getGenerationResourceNodes, getGroupResourceNodes } from "@/lib/canvas/canvas-resource-references";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { getVideoModelInfo } from "@/lib/video-model-info";
import { sourceVideoReference } from "@/lib/video-source-link";
import type { AiConfig } from "@/stores/use-config-store";

export const CONFIG_REFERENCE_PATTERN = /@\[node:([^\]]+)\]/g;

export type SpeechInput = { text: string; missingReferenceIds: string[] };

export type NodeGenerationContext = {
    prompt: string;
    speechInput?: SpeechInput;
    referenceImages: ReferenceImage[];
    referenceVideos: ReferenceVideo[];
    referenceAudios: ReferenceAudio[];
    textCount: number;
    imageCount: number;
    videoCount: number;
    audioCount: number;
    missingReferenceIds: string[];
};

type NodeGenerationResourceInput = {
    nodeId: string;
    type: "text" | "image" | "video" | "audio";
    title: string;
    text?: string;
    image?: ReferenceImage;
    video?: ReferenceVideo;
    audio?: ReferenceAudio;
};

type NodeGenerationGroupInput = {
    nodeId: string;
    type: "group";
    title: string;
    children: NodeGenerationResourceInput[];
};

export type NodeGenerationInput = NodeGenerationResourceInput | NodeGenerationGroupInput;

export function buildSpeechInput(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], prompt: string): SpeechInput {
    return resolveSpeechInput(nodes.find(node => node.id === nodeId), buildNodeGenerationInputs(nodeId, nodes, connections), prompt);
}

// Speech is read verbatim and billed by character. Never add prompt labels or media descriptions.
function resolveSpeechInput(node: CanvasNodeData | undefined, inputs: NodeGenerationInput[], prompt: string): SpeechInput {
    const paragraphs = (items: NodeGenerationInput[]) => flattenGenerationInputs(items)
        .flatMap(item => item.type === "text" && item.text?.trim() ? [item.text] : []);
    if (!node?.metadata?.composerContent?.trim() && !prompt.match(CONFIG_REFERENCE_PATTERN)) {
        const connected = paragraphs(inputs);
        return { text: [prompt, ...connected].filter(Boolean).join("\n\n"), missingReferenceIds: [] };
    }
    const byId = new Map(inputs.map(input => [input.nodeId, input]));
    const missing = new Set<string>();
    const text = prompt.replace(CONFIG_REFERENCE_PATTERN, (_, id: string) => {
        const input = byId.get(id);
        const content = input ? paragraphs([input]).join("\n\n") : "";
        if (!content) missing.add(id);
        return content;
    });
    return { text, missingReferenceIds: [...missing] };
}

export function buildNodeGenerationContext(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], prompt: string, includePendingMedia = false, preserveWhitespace = false): NodeGenerationContext {
    const inputs = buildNodeGenerationInputs(nodeId, nodes, connections, includePendingMedia);
    const sourceNode = nodes.find((node) => node.id === nodeId);
    return resolveNodeGenerationContext(sourceNode, inputs, prompt, preserveWhitespace);
}

export function resolveNodeGenerationContext(node: CanvasNodeData | undefined, inputs: NodeGenerationInput[], prompt: string, preserveWhitespace = false): NodeGenerationContext {
    const speechInput = node?.metadata?.generationMode === "audio" ? resolveSpeechInput(node, inputs, prompt) : undefined;
    const isConfig = node?.type === CanvasNodeType.Config;
    const composed = isConfig && Boolean(node.metadata?.composerContent?.trim());
    // Any explicit mention, including a broken one, owns the selection. Plain video
    // instructions keep the wired media but must not import unrelated text nodes.
    if ((isConfig && prompt.match(CONFIG_REFERENCE_PATTERN)) || (composed && node.metadata?.generationMode !== "video")) {
        const context = buildComposerGenerationContext(inputs, prompt, preserveWhitespace);
        return speechInput ? { ...context, speechInput } : context;
    }

    const resources = flattenGenerationInputs(inputs);
    const resourceInputs = composed ? resources.filter(input => input.type !== "text") : resources;
    let textIndex = 0;
    const upstreamText = resourceInputs.flatMap((input) => (input.text ? [textBlock(generationLabel("text", textIndex++), input.text)] : [])).join("\n\n");
    const referenceImages = resourceInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = resourceInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = resourceInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return {
        prompt: upstreamText ? `${prompt}\n\n${upstreamText}` : prompt,
        ...(speechInput && { speechInput }),
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: resourceInputs.filter((input) => input.type === "text").length,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
        missingReferenceIds: [],
    };
}

function buildComposerGenerationContext(inputs: NodeGenerationInput[], prompt: string, preserveWhitespace: boolean): NodeGenerationContext {
    const inputByNodeId = new Map(inputs.map((input) => [input.nodeId, input]));
    const selectedInputs: NodeGenerationResourceInput[] = [];
    const labelByNodeId = new Map<string, string>();
    const textBlocks: string[] = [];
    const counts = { image: 0, video: 0, audio: 0, text: 0 };
    const missing = new Set<string>();
    let lastIndex = 0;
    let nextPrompt = "";

    for (const match of prompt.matchAll(CONFIG_REFERENCE_PATTERN)) {
        nextPrompt += prompt.slice(lastIndex, match.index);
        const input = inputByNodeId.get(match[1]);
        if (input) {
            const labels = flattenGenerationInputs([input]).map((resource) => {
                let label = labelByNodeId.get(resource.nodeId);
                if (!label) {
                    label = generationLabel(resource.type, counts[resource.type]++);
                    labelByNodeId.set(resource.nodeId, label);
                    if (resource.type === "text") textBlocks.push(textBlock(label, resource.text || ""));
                    else selectedInputs.push(resource);
                }
                return resource.type === "text" ? `【${label}】` : label;
            });
            nextPrompt += labels.join("、");
        } else {
            missing.add(match[1]);
        }
        lastIndex = match.index + match[0].length;
    }

    nextPrompt += prompt.slice(lastIndex);
    if (textBlocks.length) nextPrompt = `${preserveWhitespace ? nextPrompt : nextPrompt.trim()}\n\n${textBlocks.join("\n\n")}`;
    const referenceImages = selectedInputs.map((input) => input.image).filter((image): image is ReferenceImage => Boolean(image));
    const referenceVideos = selectedInputs.map((input) => input.video).filter((video): video is ReferenceVideo => Boolean(video));
    const referenceAudios = selectedInputs.map((input) => input.audio).filter((audio): audio is ReferenceAudio => Boolean(audio));

    return {
        prompt: nextPrompt,
        referenceImages,
        referenceVideos,
        referenceAudios,
        textCount: counts.text,
        imageCount: referenceImages.length,
        videoCount: referenceVideos.length,
        audioCount: referenceAudios.length,
        missingReferenceIds: [...missing],
    };
}

export function canvasVideoSources(config: AiConfig, node: CanvasNodeData | undefined, context: NodeGenerationContext): NodeGenerationContext {
    if (!getVideoModelInfo(config)?.parameters?.duration_follows_input) return context;
    const referenceVideos = sourceVideoReference(node?.metadata?.sourceVideoUrl, node?.id);
    return { prompt: "", referenceImages: [], referenceAudios: [], referenceVideos,
        textCount: 0, imageCount: 0, audioCount: 0, videoCount: referenceVideos.length, missingReferenceIds: [] };
}

export function buildNodeGenerationInputs(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[], includePendingMedia = false): NodeGenerationInput[] {
    return getGenerationResourceNodes(nodeId, nodes, connections, includePendingMedia).flatMap((node): NodeGenerationInput[] => {
        if (node.type === CanvasNodeType.Group || node.type==='studio:reference') {
            const children = getGroupResourceNodes(node.id, nodes, connections, includePendingMedia).flatMap(child => readNodeGenerationResource(child, includePendingMedia));
            return children.length ? [{ nodeId: node.id, type: "group", title: node.title, children }] : [];
        }
        return readNodeGenerationResource(node, includePendingMedia);
    });
}

function flattenGenerationInputs(inputs: NodeGenerationInput[]) {
    const resources = inputs.flatMap((input) => (input.type === "group" ? input.children : [input]));
    return [...new Map(resources.map((input) => [input.nodeId, input])).values()];
}

export function getTranscriptionSources(nodeId: string, nodes: CanvasNodeData[], connections: CanvasConnection[]) {
    return flattenGenerationInputs(buildNodeGenerationInputs(nodeId, nodes, connections, true)).flatMap(input => input.audio ? [{ ...input.audio, name: input.title }] : []);
}

function readNodeGenerationResource(node: CanvasNodeData, includePendingMedia: boolean): NodeGenerationResourceInput[] {
    const image = readReferenceImage(node, includePendingMedia);
    if (image) return [{ nodeId: node.id, type: "image", title: node.title, image }];
    const video = readReferenceVideo(node, includePendingMedia);
    if (video) return [{ nodeId: node.id, type: "video", title: node.title, video }];
    const audio = readReferenceAudio(node, includePendingMedia);
    if (audio) return [{ nodeId: node.id, type: "audio", title: node.title, audio }];
    const resource = getNodeDefinition(node.type)?.resource?.(node);
    if (resource?.kind === "image" && resource.url) return [{ nodeId: node.id, type: "image", title: node.title, image: { id: node.id, name: includePendingMedia ? node.title : `${node.title || node.id}.png`, type: node.metadata?.mimeType || (includePendingMedia ? "" : "image/png"), dataUrl: resource.url, storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "video" && resource.url) return [{ nodeId: node.id, type: "video", title: node.title, video: { id: node.id, name: `${node.title || node.id}.mp4`, type: node.metadata?.mimeType || "video/mp4", url: resource.url, storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "audio" && resource.url) return [{ nodeId: node.id, type: "audio", title: node.title, audio: { id: node.id, name: `${node.title || node.id}.mp3`, type: node.metadata?.mimeType || "audio/mpeg", url: resource.url, storageKey: node.metadata?.storageKey } }];
    if (resource?.kind === "text" && resource.text) return [{ nodeId: node.id, type: "text", title: node.title, text: resource.text }];
    const text = readNodeTextInput(node);
    return text ? [{ nodeId: node.id, type: "text", title: node.title, text }] : [];
}

export function buildNodeResponseMessages(context: NodeGenerationContext): AiTextMessage[] {
    if (context.referenceVideos.length) throw Error(i18n.t("canvas.videoWorkflow.notSampled"));
    if (!context.referenceImages.length) {
        return [{ role: "user", content: context.prompt }];
    }

    return [
        {
            role: "user",
            content: [{ type: "text" as const, text: context.prompt }, ...context.referenceImages.map((image) => ({ type: "image_url" as const, image_url: { url: image.dataUrl } }))],
        },
    ];
}

export async function hydrateNodeGenerationContext(context: NodeGenerationContext, signal?: AbortSignal) {
    const { imageToDataUrl } = await import("@/services/image-storage");
    return { ...context, referenceImages: await Promise.all(context.referenceImages.map(async (image) => ({ ...image, dataUrl: await imageToDataUrl(image, { signal }) }))) };
}

export async function prepareNodeTextContext(context: NodeGenerationContext, count: number | undefined, signal: AbortSignal, progress: (text: string) => void, sourceId?: string): Promise<NodeGenerationContext> {
    signal.throwIfAborted();
    if (sourceId && !context.referenceVideos.some(video => video.id === sourceId)) throw Error(i18n.t("canvas.videoWorkflow.missingVideo"));
    if (!context.referenceVideos.length) return context;
    const { sampleDirectorVideo, DEFAULT_VIDEO_FRAME_COUNT } = await import("@/services/director-video");
    const { creatorSourceBlob } = await import("@/services/creator-media");
    const { readFileAsDataUrl } = await import("@/lib/image-utils");
    const referenceImages = [...context.referenceImages], descriptions: string[] = [];
    for (const [index, video] of context.referenceVideos.entries()) {
        signal.throwIfAborted();
        progress(i18n.t("canvas.videoWorkflow.reading", { index: index + 1 }));
        const source: CanvasNodeData = { id: video.id, type: CanvasNodeType.Video, title: video.name, position: { x: 0, y: 0 }, width: 1, height: 1, metadata: { content: video.url, storageKey: video.storageKey } };
        const blob = await creatorSourceBlob(source, signal);
        const sampled = await sampleDirectorVideo(blob, count ?? DEFAULT_VIDEO_FRAME_COUNT, signal, progress);
        descriptions.push(`${i18n.t("canvas.configNode.videoReferences")} ${index + 1}：${sampled.duration.toFixed(3)}s，${sampled.width} × ${sampled.height}`);
        for (const [frameIndex, frame] of sampled.frames.entries()) {
            signal.throwIfAborted();
            descriptions.push(`${imageReferenceLabel(referenceImages.length)}：${frame.time.toFixed(3)}s`);
            referenceImages.push({ id: `${video.id}:frame:${frameIndex}`, name: `${video.id}-${frameIndex}.png`, type: "image/png", dataUrl: await readFileAsDataUrl(new File([frame.blob], "frame.png", { type: "image/png" })) });
        }
    }
    signal.throwIfAborted();
    progress(i18n.t("canvas.videoWorkflow.analyzing"));
    return { ...context, prompt: [context.prompt, sourceId && i18n.t("canvas.videoWorkflow.analysis"), `${i18n.t("canvas.videoWorkflow.frameContext")}\n${descriptions.join("\n")}`].filter(Boolean).join("\n\n"), referenceImages, referenceVideos: [], imageCount: referenceImages.length };
}

function readNodeTextInput(node: CanvasNodeData) {
    if (node.type === CanvasNodeType.Text) return node.metadata?.content || node.metadata?.prompt || "";
    return node.metadata?.prompt || "";
}

function textBlock(label: string, text: string) {
    return `【${label}】\n${text}`;
}

function generationLabel(type: NodeGenerationResourceInput["type"], index: number) {
    if (type === "image") return imageReferenceLabel(index);
    if (type === "video") return i18n.t("canvas.configNode.videoReferences") + ` ${index + 1}`;
    if (type === "audio") return i18n.t("canvas.configNode.audioReferences") + ` ${index + 1}`;
    return i18n.t("canvas.composer.resources.text", { index: index + 1 });
}

function readReferenceImage(node: CanvasNodeData, includePendingMedia: boolean): ReferenceImage | null {
    if (node.type !== CanvasNodeType.Image || !includePendingMedia && !node.metadata?.content) return null;
    return {
        id: node.id,
        name: includePendingMedia ? node.title : `${node.title || node.id}.png`,
        type: node.metadata?.mimeType || (includePendingMedia ? "" : "image/png"),
        dataUrl: node.metadata?.content || "",
        storageKey: node.metadata?.storageKey,
    };
}

function readReferenceVideo(node: CanvasNodeData, includePendingMedia: boolean): ReferenceVideo | null {
    if (node.type !== CanvasNodeType.Video || !includePendingMedia && !node.metadata?.content) return null;
    return {
        id: node.id,
        name: includePendingMedia ? node.title : `${node.title || node.id}.mp4`,
        type: node.metadata?.mimeType || (includePendingMedia ? "" : "video/mp4"),
        url: node.metadata?.content || "",
        storageKey: node.metadata?.storageKey,
        bytes: node.metadata?.bytes,
        width: node.metadata?.naturalWidth,
        height: node.metadata?.naturalHeight,
        durationMs: node.metadata?.durationMs,
    };
}

function readReferenceAudio(node: CanvasNodeData, includePendingMedia: boolean): ReferenceAudio | null {
    if (node.type !== CanvasNodeType.Audio || !includePendingMedia && !node.metadata?.content) return null;
    return {
        id: node.id,
        name: includePendingMedia ? node.title : `${node.title || node.id}.mp3`,
        type: node.metadata?.mimeType || (includePendingMedia ? "" : "audio/mpeg"),
        url: node.metadata?.content || "",
        storageKey: node.metadata?.storageKey,
        durationMs: node.metadata?.durationMs,
        bytes: node.metadata?.bytes,
    };
}
