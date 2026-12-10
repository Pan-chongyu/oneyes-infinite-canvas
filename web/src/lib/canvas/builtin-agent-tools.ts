import { tool } from "ai";
import { nanoid } from "nanoid";
import { z } from "zod";

import { getGroupWrapRect, nodeBounds, normalizeConnection } from "@/lib/canvas/canvas-node-geometry";
import { applyCanvasAgentOps, type CanvasAgentOp, type CanvasAgentSnapshot } from "@/lib/canvas/canvas-agent-ops";
import { isCanvasReferenceNode } from "@/lib/canvas/canvas-resource-references";
import { getNodeSpec } from "@/lib/canvas/node-registry";
import { videoModelNodePatch } from "@/lib/video-model-defaults";
import { resolveModelForCapability, type AiConfig } from "@/stores/use-config-store";
import { CanvasNodeType, type CanvasNodeData, type CanvasNodeMetadata, type Position } from "@/types/canvas";

const nodeId = z.string().min(1);
const title = z.string().trim().min(1);
const position = z.object({ x: z.number().int(), y: z.number().int() });
const outline = (node: CanvasNodeData) => ({
    id: node.id, type: node.type, title: node.title, position: node.position, width: node.width, height: node.height,
    groupId: node.metadata?.groupId, status: node.metadata?.status, generationMode: node.metadata?.generationMode,
});

export function createBuiltinCanvasTools(
    snapshot: CanvasAgentSnapshot,
    center: Position,
    config: AiConfig,
    signal: AbortSignal,
    onActivity: (kind: "read" | "edit") => void,
) {
    let working = snapshot;
    const operations: CanvasAgentOp[] = [];
    const readNodes = (ids: string[]) => ids.map(id => working.nodes.find(node => node.id === id));
    // Keep tool output and proposed edits scoped to the same snapshot until the turn finishes.
    function stage(ops: CanvasAgentOp[]) {
        signal.throwIfAborted();
        onActivity("edit");
        working = applyCanvasAgentOps(working, ops);
        operations.push(...ops);
    }

    function place(type: CanvasNodeType) {
        const { width, height } = getNodeSpec(type);
        const point = { x: Math.round(center.x - width / 2), y: Math.round(center.y - height / 2) };
        const occupied = working.nodes.filter(node => node.position.x < point.x + width && node.position.x + node.width > point.x
            && node.position.y < point.y + height && node.position.y + node.height > point.y);
        if (occupied.length) point.x = Math.ceil(nodeBounds(working.nodes).right) + 48;
        return point;
    }

    function addNode(nodeType: CanvasNodeType, name: string, metadata: CanvasNodeMetadata, point?: Position) {
        const id = nanoid();
        return { type: "add_node", id, nodeType, title: name, position: point ?? place(nodeType), metadata } as const;
    }

    const tools = {
        canvas_get_state: tool({
            description: "Read the active canvas outline, its selected node IDs and connections. Use this to find node IDs. Node text and media are omitted.",
            inputSchema: z.object({}),
            execute: () => {
                signal.throwIfAborted();
                onActivity("read");
                return { title: working.title, nodes: working.nodes.map(outline), connections: working.connections, selectedIds: working.selectedNodeIds };
            },
        }),
        canvas_get_nodes: tool({
            description: "Read node details by exact ID. Text and prompts are returned, original media files are not. Omit ids to read the selected nodes.",
            inputSchema: z.object({ ids: z.array(nodeId).optional() }),
            execute: ({ ids }) => {
                signal.throwIfAborted();
                onActivity("read");
                return readNodes(ids ?? working.selectedNodeIds).flatMap(node => node ? [{
                    ...outline(node),
                    text: node.type === CanvasNodeType.Text ? node.metadata?.content : undefined,
                    prompt: node.metadata?.composerContent ?? node.metadata?.prompt,
                }] : []);
            },
        }),
        canvas_add_text: tool({
            description: "Add a ready-to-edit text node to the current canvas. Omit position to place it automatically.",
            inputSchema: z.object({ title, text: z.string(), position: position.optional() }),
            execute: ({ title, text, position }) => {
                const op = addNode(CanvasNodeType.Text, title, { content: text }, position);
                stage([op]);
                return { nodeId: op.id, title };
            },
        }),
        canvas_update_node: tool({
            description: "Rename or move a node, edit a text node's text, or update a generation configuration's prompt. Provide only the fields you intend to change.",
            inputSchema: z.object({ id: nodeId, title: title.optional(), position: position.optional(), text: z.string().optional(), prompt: z.string().optional() }),
            execute: ({ id, title, position, text, prompt }) => {
                const [node] = readNodes([id]);
                if (!node) return { error: "Node not found. Read the canvas and use an exact node ID." };
                if (position && (node.type === CanvasNodeType.Group || node.metadata?.groupId))
                    return { error: "Move grouped nodes with the canvas controls." };
                if ((text !== undefined && node.type !== CanvasNodeType.Text) || (prompt !== undefined && node.type !== CanvasNodeType.Config))
                    return { error: "Only text nodes accept text edits and only configuration nodes accept prompt edits." };
                if ((text !== undefined || prompt !== undefined) && node.metadata?.status === "loading")
                    return { error: "Wait for the node's current generation to finish before editing its content." };
                if (title === undefined && !position && text === undefined && prompt === undefined) return { nodeId: id, changed: false };
                const primary = node.metadata?.primaryTextId ?? node.metadata?.texts?.[0]?.id;
                stage([{
                    type: "update_node", id, patch: { ...(title !== undefined && { title }), ...(position && { position }) },
                    metadata: {
                        ...(text !== undefined && { content: text, ...(primary && { texts: node.metadata?.texts?.map(item => item.id === primary ? { ...item, content: text } : item) }) }),
                        ...(prompt !== undefined && { prompt, composerContent: node.metadata?.composerContent ? prompt : undefined }),
                    },
                }]);
                return { nodeId: id, changed: true };
            },
        }),
        canvas_connect_nodes: tool({
            description: "Connect two existing nodes using exact IDs. Place the source/reference before the destination node.",
            inputSchema: z.object({ from: nodeId, to: nodeId }),
            execute: ({ from, to }) => {
                const connection = normalizeConnection(from, to, working.nodes, "source");
                if (!connection) return { error: "These nodes cannot be connected in that direction." };
                if (working.connections.some(item => item.fromNodeId === from && item.toNodeId === to)) return { connected: true, existed: true };
                stage([{ type: "connect_nodes", id: nanoid(), ...connection }]);
                return { connected: true };
            },
        }),
        canvas_group_nodes: tool({
            description: "Group two or more ungrouped nodes without moving their contents. Use exact node IDs.",
            inputSchema: z.object({ title, ids: z.array(nodeId).min(2) }),
            execute: ({ title, ids }) => {
                const members = readNodes([...new Set(ids)]);
                if (members.length < 2 || !members.every((node): node is CanvasNodeData => Boolean(node && node.type !== CanvasNodeType.Group && !node.metadata?.groupId))) {
                    return { error: "Use at least two distinct existing nodes that are not groups or group members." };
                }
                const rect = getGroupWrapRect(members);
                const group = addNode(CanvasNodeType.Group, title, {}, { x: rect.x, y: rect.y });
                stage([{ ...group, width: rect.width, height: rect.height },
                    ...members.map(node => ({ type: "update_node" as const, id: node.id, metadata: { groupId: group.id } }))]);
                return { nodeId: group.id, title };
            },
        }),
        canvas_create_generation: tool({
            description: "Prepare an editable generation node with a prompt and optional existing reference nodes. The user starts generation using the canvas button.",
            inputSchema: z.object({ title, mode: z.enum(["text", "image", "video", "audio"]), prompt: z.string().trim().min(1), referenceIds: z.array(nodeId).optional(), position: position.optional() }),
            execute: ({ title, mode, prompt, referenceIds, position }) => {
                const references = readNodes([...new Set(referenceIds)]);
                if (!references.every((node): node is CanvasNodeData => Boolean(node && isCanvasReferenceNode(node, working.nodes)))) {
                    return { error: "Each reference must be an existing node with a material or text. Read the canvas to obtain exact IDs." };
                }
                const model = resolveModelForCapability(config, undefined, mode);
                const composerContent = references.length ? `${prompt}\n\n${references.map(node => `@[node:${node.id}]`).join(" ")}` : undefined;
                const op = addNode(CanvasNodeType.Config, title, {
                    generationMode: mode, model, prompt, composerContent,
                    ...(mode === "video" && videoModelNodePatch(config, model)),
                }, position);
                stage([op, ...references.map(node => ({ type: "connect_nodes" as const, id: nanoid(), fromNodeId: node.id, toNodeId: op.id }))]);
                return { nodeId: op.id, title, readyForUser: true };
            },
        }),
    };
    return { tools, operations };
}
