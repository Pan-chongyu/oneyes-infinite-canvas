import { nanoid } from "nanoid";
import { create } from "zustand";

import { creationStorage, type CreationEntry, type CreationSession } from "@/services/creation-storage";
import { audioText } from "@/lib/oneyes-audio";

type SessionState = {
    sessions: CreationSession[];
    loaded: boolean;
    storageError: boolean;
    active: Record<string, string>;
};

export const useCreationSessions = create<SessionState>(() => ({ sessions: [], loaded: false, storageError: false, active: {} }));

let loading: Promise<void> | undefined;
const pendingWrites = new Map<string, Promise<unknown>>();
const removing = new Set<string>();

export function loadCreationSessions() {
    if (!loading) loading = creationStorage.list().then(sessions => {
        useCreationSessions.setState({ sessions: sessions.map(session => ({
            ...session,
            entries: session.entries.map(entry => entry.audioSubmission?.state === "submitting" ? {
                ...entry, state: "failed", error: audioText("error.unknown"), audioSubmission: { ...entry.audioSubmission, state: "review", reason: "unknown" },
            } : entry),
        })), loaded: true, storageError: false });
    }).catch(() => {
        useCreationSessions.setState({ storageError: true });
        loading = undefined;
    });
    return loading;
}

export function newCreationSession(): CreationSession {
    const session: CreationSession = {
        id: nanoid(), title: "", updatedAt: Date.now(), entries: [],
        draft: { mode: "image", prompt: "", references: [], models: {}, options: {} },
    };
    useCreationSessions.setState(state => ({ sessions: [session, ...state.sessions] }));
    return session;
}

function write(id: string, save: () => Promise<unknown>) {
    const current = (pendingWrites.get(id) ?? Promise.resolve()).then(save);
    const settled = current.catch(() => useCreationSessions.setState({ storageError: true }));
    pendingWrites.set(id, settled);
    void settled.then(() => { if (pendingWrites.get(id) === settled) pendingWrites.delete(id); });
    return current;
}

export function updateCreationSession(id: string, apply: (session: CreationSession) => CreationSession) {
    const state = useCreationSessions.getState();
    const session = state.sessions.find(item => item.id === id);
    if (!session || removing.has(id)) return Promise.reject(Error("Creation session unavailable"));
    const next = apply(session);
    useCreationSessions.setState({ sessions: state.sessions.map(item => item.id === id ? next : item) });
    return write(id, () => creationStorage.put(next));
}

export function patchCreationEntry(sessionId: string, entryId: string, patch: Partial<CreationEntry>) {
    return updateCreationSession(sessionId, session => ({
        ...session, entries: session.entries.map(entry => entry.id === entryId ? { ...entry, ...patch } : entry),
    }));
}

export async function removeCreationSession(id: string) {
    if (removing.has(id) || useCreationSessions.getState().active[id]) return false;
    removing.add(id);
    try {
        await write(id, () => creationStorage.remove(id));
        useCreationSessions.setState(state => ({ sessions: state.sessions.filter(item => item.id !== id) }));
        return true;
    } finally {
        removing.delete(id);
    }
}

export function beginCreation(sessionId: string, entryId: string) {
    const state = useCreationSessions.getState();
    if (removing.has(sessionId) || state.active[sessionId] || !state.sessions.some(session => session.id === sessionId)) return false;
    useCreationSessions.setState({ active: { ...state.active, [sessionId]: entryId } });
    return true;
}

export function endCreation(sessionId: string, entryId: string) {
    useCreationSessions.setState(state => {
        if (state.active[sessionId] !== entryId) return state;
        const active = { ...state.active };
        delete active[sessionId];
        return { active };
    });
}
