import localforage from "localforage";
import { nanoid } from "nanoid";
import { z } from "zod";

const messageSchema = z.object({
    id: z.string(),
    role: z.enum(["user", "assistant"]),
    text: z.string(),
    images: z.array(z.string()).optional(),
    status: z.enum(["running", "complete", "stopped", "failed"]).optional(),
    error: z.string().optional(),
    edits: z.number().int().nonnegative().optional(),
    nodeId: z.string().optional(),
});
const threadSchema = z.object({ id: z.string(), title: z.string(), messages: z.array(messageSchema) });
const documentSchema = z.object({
    version: z.literal(1), revision: z.string(), activeId: z.string(), threads: z.array(threadSchema),
});
export type BuiltinAgentMessage = z.infer<typeof messageSchema>;
export type BuiltinAgentThread = z.infer<typeof threadSchema>;
export type BuiltinAgentHistory = z.infer<typeof documentSchema>;

const storage = localforage.createInstance({ name: "infinite-canvas", storeName: "builtin_agent_history" });

export function newBuiltinAgentThread(): BuiltinAgentThread {
    return { id: nanoid(), title: "", messages: [] };
}

async function readHistory(projectId: string) {
    const raw = await storage.getItem(projectId);
    if (raw === null) return null;
    const saved = documentSchema.parse(raw);
    if (!saved.threads.some(thread => thread.id === saved.activeId)) throw Error("Invalid assistant history");
    return saved;
}

export async function loadBuiltinAgentHistory(projectId: string): Promise<BuiltinAgentHistory> {
    const stored = await readHistory(projectId);
    if (!stored) {
        const thread = newBuiltinAgentThread();
        return { version: 1, revision: "", activeId: thread.id, threads: [thread] };
    }
    return {
        ...stored, threads: stored.threads.map(thread => ({ ...thread, messages: thread.messages.map(message =>
            message.status === "running" ? { ...message, status: "stopped" } : message) })),
    };
}

export async function saveBuiltinAgentHistory(projectId: string, previousRevision: string, document: BuiltinAgentHistory) {
    const save = async () => {
        const current = await readHistory(projectId);
        if ((current?.revision ?? "") !== previousRevision) throw Error("Assistant history changed");
        const next = documentSchema.parse({ ...document, revision: nanoid() });
        await storage.setItem(projectId, next);
        return next;
    };
    return navigator.locks ? navigator.locks.request(`builtin-canvas-agent:${projectId}`, save) : save();
}
