import { flushSync } from "react-dom";
import { fitNodeSize } from "@/lib/canvas/canvas-node-size";
import { createCanvasNode, imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { deleteStoredMedia, getMediaBlob, uploadMediaFile } from "@/services/file-storage";
import { deleteStoredImages, fetchImageBlob, getImageBlob, uploadImage } from "@/services/image-storage";
import type { CanvasNodeContext } from "@/types/canvas-plugin";
import type { CanvasAgentOp } from "./canvas-agent-ops";
import type { Attachment, DeskAction, Scene } from "@/vendor/director-desk/src/lib/desk-messages";

export function directorDeskSession(current: () => CanvasNodeContext, signal: AbortSignal) {
    const { projectId, node: { id } } = current();
    let loaded = false;
    let expected: string | undefined;
    const savedRecordings = new Set<string>();

    function owner() {
        signal.throwIfAborted();
        const ctx = current();
        const node = ctx.getNode(id);
        if (ctx.projectId !== projectId || !node) throw new Error("SCENE_CLOSED");
        return { ctx, node, saved: node.metadata?.directorDesk };
    }

    async function load() {
        const { saved } = owner();
        const scene = saved?.scene ?? null;
        const storage = new Map(saved?.files.map(file => [file.key, file.storageKey]));
        const files = await Promise.all((scene?.keys ?? []).map(async key => {
            const storageKey = storage.get(key);
            const file = storageKey?.startsWith("file:") ? await getMediaBlob(storageKey) : undefined;
            if (!file) throw new Error("ASSET_MISSING");
            return { key, file };
        }));
        owner();
        expected = JSON.stringify(saved);
        loaded = true;
        return { scene, files };
    }

    async function save(scene: Scene, added: Attachment[]) {
        const { saved } = owner();
        if (!loaded || scene.project.version !== 1) throw new Error("SCENE_NOT_LOADED");
        if (JSON.stringify(saved) !== expected) throw new Error("SCENE_CHANGED");
        const files = new Map(saved?.files.map(file => [file.key, file.storageKey]));
        const incoming = new Map(added.map(item => [item.key, item.file]));
        const created: string[] = [];
        let committed = false;
        try {
            for (const key of scene.keys) {
                if (files.has(key)) continue;
                const file = incoming.get(key);
                if (!(file instanceof Blob) || !file.size) throw new Error("ASSET_MISSING");
                owner();
                const { storageKey } = await uploadMediaFile(file);
                created.push(storageKey);
                files.set(key, storageKey);
            }
            const { ctx, saved: latest } = owner();
            if (JSON.stringify(latest) !== expected) throw new Error("SCENE_CHANGED");
            const next = { scene, files: scene.keys.map(key => ({ key, storageKey: files.get(key)! })) };
            const fingerprint = JSON.stringify(next);
            if (fingerprint !== expected) {
                flushSync(() => ctx.updateMetadata({ directorDesk: next }));
                expected = fingerprint;
                committed = true;
            }
            await ctx.flush?.();
        } finally {
            if (!committed && created.length) await deleteStoredMedia(created);
        }
    }

    async function background() {
        const node = owner().ctx.getUpstream().find(item => item.type === "image" && (item.metadata?.storageKey || item.metadata?.content));
        if (!node) throw new Error("IMAGE_REQUIRED");
        const { storageKey, content } = node.metadata!;
        const file = storageKey ? await getImageBlob(storageKey) : content ? await fetchImageBlob(content, { signal }) : null;
        owner();
        if (!file?.type.startsWith("image/")) throw new Error("IMAGE_REQUIRED");
        return { file, name: node.title };
    }

    async function importMedia(message: Extract<DeskAction, { action: "captures" | "recording" }>) {
        const video = message.action === "recording";
        if (video && savedRecordings.has(message.recordingId)) return owner().ctx.flush?.();
        const items = video ? [message] : message.items;
        const created: string[] = [];
        let committed = false;
        try {
            const outputs = [];
            for (const item of items) {
                owner();
                if (!(item.file instanceof Blob) || !item.file.size || !(video ? /^video\/(webm|mp4)(;|$)/i : /^image\/png$/i).test(item.file.type)) throw new Error("INVALID_CAPTURE");
                const metadata = video
                    ? videoMetadata(await uploadMediaFile(item.file, "video"))
                    : imageMetadata(await uploadImage(item.file, { signal }));
                if (!metadata.storageKey) throw new Error("INVALID_CAPTURE");
                created.push(metadata.storageKey);
                outputs.push({ name: item.name, metadata });
            }
            const { ctx, node } = owner();
            const neighbors = [...ctx.getNodes()].sort((a, b) => a.position.y - b.position.y);
            const x = node.position.x + node.width + 100;
            let y = node.position.y;
            const ops: CanvasAgentOp[] = [];
            for (const { name, metadata } of outputs) {
                const output = createCanvasNode(video ? "video" : "image", { x: 0, y: 0 });
                const { width, height } = fitNodeSize(metadata.naturalWidth || output.width, metadata.naturalHeight || output.height, 460, 360);
                for (const neighbor of neighbors) {
                    if (x < neighbor.position.x + neighbor.width && x + width > neighbor.position.x && y < neighbor.position.y + neighbor.height && y + height > neighbor.position.y) y = neighbor.position.y + neighbor.height + 32;
                }
                ops.push({
                    type: "add_node", id: output.id, nodeType: output.type, title: name, position: { x, y }, width, height,
                    metadata,
                }, { type: "connect_nodes", fromNodeId: id, toNodeId: output.id });
                y += height + 32;
            }
            flushSync(() => ctx.applyOps(ops));
            committed = true;
            if (video) savedRecordings.add(message.recordingId);
            await ctx.flush?.();
        } finally {
            if (!committed && created.length) await (video ? deleteStoredMedia(created) : deleteStoredImages(created));
        }
    }

    return { load, save, background, importMedia };
}
