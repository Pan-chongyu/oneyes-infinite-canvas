import localforage from "localforage";
import { nanoid } from "nanoid";
import { create } from "zustand";

import { readModelUsage } from "../../../desktop/model-usage.mjs";
import { splitModelInformation } from "@/lib/model-information";
import { videoDisplayText } from "@/lib/video-display-text";

export const modelCallKinds = ["image", "video", "audio", "text", "decision"] as const;
export const modelCallStates = ["pending", "success", "failed", "cancelled", "unknown"] as const;
export type ModelCallKind = typeof modelCallKinds[number];
export type ModelCallState = typeof modelCallStates[number];
export type ModelUsage = NonNullable<ReturnType<typeof readModelUsage>>;
export type ModelCall = {
    id: string;
    model: string;
    kind: ModelCallKind;
    state: ModelCallState;
    startedAt: number;
    finishedAt?: number;
    httpStatus?: number;
    usage?: ModelUsage;
    recoverable?: boolean;
};

const storage = localforage.createInstance({ name: "infinite-canvas", storeName: "model_call_stats", driver: localforage.INDEXEDDB });
export const useModelCallStore = create<{ calls: Record<string, ModelCall>; error: boolean }>(() => ({ calls: {}, error: false }));
const writes = new Map<string, Promise<void>>();

export function modelCallLabel(model: string, kind: ModelCallKind) {
    const name = model.includes("::") ? model.slice(model.indexOf("::") + 2) : model;
    const display = kind === "video" ? videoDisplayText(splitModelInformation(name).name) : name;
    return display.replace(/(?:https?|file):\/\/\S+|(?:\bBearer\s+|\bsk[-_])[A-Za-z0-9_-]+/gi, "")
        .replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s*(?:\([^()]*\)|（[^（）]*）)\s*$/u, "").trim();
}

export function modelCallHttpStatus(value: unknown) {
    return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function publish(call: ModelCall) {
    useModelCallStore.setState(state => ({ calls: { ...state.calls, [call.id]: call } }));
}

function enqueue(id: string, operation: () => Promise<void>) {
    if (typeof window === "undefined") return;
    const write = (writes.get(id) || Promise.resolve()).then(operation).catch(() => useModelCallStore.setState({ error: true }));
    writes.set(id, write);
    void write.then(() => { if (writes.get(id) === write) writes.delete(id); });
}

export async function loadModelCalls() {
    const calls: Record<string, ModelCall> = {};
    try {
        await storage.iterate<ModelCall, void>(call => {
            calls[call.id] = call.state === "pending" && !call.recoverable ? { ...call, state: "unknown" } : call;
        });
        useModelCallStore.setState(state => ({ calls: { ...calls, ...state.calls } }));
    } catch {
        useModelCallStore.setState({ error: true });
    }
}

export function startModelCall(kind: ModelCallKind, model: string, id = nanoid(), recoverable = false) {
    const call: ModelCall = { id, kind, model: modelCallLabel(model, kind), startedAt: Date.now(), state: "pending", ...(recoverable && { recoverable }) };
    if (typeof window !== "undefined") {
        publish(call);
        enqueue(id, async () => { await storage.setItem(id, call); });
    }
    return id;
}

export function updateModelCall(id: string, state: ModelCallState, observation?: { usage?: ModelUsage; httpStatus?: number; finishedAt?: number }) {
    const finishedAt = state === "success" || state === "failed" || state === "cancelled" ? observation?.finishedAt ?? Date.now() : undefined;
    enqueue(id, async () => {
        const { calls } = useModelCallStore.getState();
        const previous = Object.hasOwn(calls, id) ? calls[id] : await storage.getItem<ModelCall>(id);
        if (!previous || previous.finishedAt !== undefined) return;
        const usage = observation?.usage ? { ...previous.usage, ...observation.usage } : previous.usage;
        const httpStatus = modelCallHttpStatus(observation?.httpStatus) ?? previous.httpStatus;
        if (previous.state === state && httpStatus === previous.httpStatus && JSON.stringify(usage) === JSON.stringify(previous.usage)) return;
        const call = { ...previous, state, finishedAt, usage, httpStatus };
        publish(call);
        await storage.setItem(id, call);
    });
}

export function modelCallErrorStatus(error: unknown) {
    const response = error as { status?: unknown; response?: { status?: unknown } } | null;
    try { return modelCallHttpStatus(response?.response?.status ?? response?.status); }
    catch { return undefined; }
}

function modelCallCancelled(error: unknown, signal?: AbortSignal) {
    return signal?.aborted || (error instanceof Error && ["AbortError", "CanceledError"].includes(error.name));
}

export type ObserveModelResponse = (payload?: unknown, httpStatus?: number) => void;

export async function measureModelCall<T>(kind: ModelCallKind, model: string, signal: AbortSignal | undefined, request: (observe: ObserveModelResponse) => Promise<T>) {
    if (signal?.aborted || typeof window === "undefined") return request(() => {});
    const id = startModelCall(kind, model);
    let usage: ModelUsage | undefined, httpStatus: number | undefined;
    const observe: ObserveModelResponse = (payload, status) => {
        httpStatus = modelCallHttpStatus(status) ?? httpStatus;
        try {
            const observed = readModelUsage(payload);
            if (observed) usage = { ...usage, ...observed };
        } catch { /* Custom model scripts can return arbitrary objects. */ }
    };
    try {
        const value = await request(observe);
        updateModelCall(id, "success", { usage, httpStatus });
        return value;
    } catch (error) {
        updateModelCall(id, modelCallCancelled(error, signal) ? "cancelled" : "failed", { usage, httpStatus: modelCallErrorStatus(error) ?? httpStatus });
        throw error;
    }
}
