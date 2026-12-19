import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";

import { nanoid } from "nanoid";
import i18n from "@/i18n";
import { localForageStorage, readLegacyProjects } from "@/lib/localforage-storage";
import { workspace, type ProjectSnapshot } from "@/services/desktop-library";
import type { CanvasBackgroundMode } from "@/lib/canvas-theme";
import type { CanvasAssistantSession, CanvasConnection, CanvasNodeData, ViewportTransform } from "@/types/canvas";
import { copyCanvasProjectSnapshot } from "@/lib/canvas/canvas-project-copy";

export type CanvasProject = {
    id: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
    viewport: ViewportTransform;
};

export type CanvasDeletedProject = {
    id: string;
    deletedAt: string;
};

type CanvasStore = {
    hydrated: boolean;
    loadError: boolean;
    projects: CanvasProject[];
    deletedProjects: CanvasDeletedProject[];
    createProject: (title?: string) => string;
    importProject: (project: Partial<CanvasProject>) => string;
    duplicateProject: (id: string, title: string) => Promise<string>;
    openProject: (id: string) => CanvasProject | null;
    renameProject: (id: string, title: string) => void;
    deleteProjects: (ids: string[]) => void;
    replaceProjects: (projects: CanvasProject[], deletedProjects?: CanvasDeletedProject[]) => void;
    updateProject: (id: string, patch: Partial<Pick<CanvasProject, "nodes" | "connections" | "chatSessions" | "activeChatId" | "backgroundMode" | "showImageInfo" | "viewport">>) => void;
};

const initialViewport: ViewportTransform = { x: 0, y: 0, k: 1 };
const CANVAS_STORE_KEY = "infinite-canvas:canvas_store";
type PersistedCanvasState = Pick<CanvasStore, "projects" | "deletedProjects">;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let queuedPersistState: PersistedCanvasState | null = null;
let saveQueue = Promise.resolve();
let durable: { revision: string; projects: Map<string, CanvasProject>; deleted: CanvasDeletedProject[] } | null = null;
let loaded = false;

function parseSnapshot(snapshot: ProjectSnapshot): PersistedCanvasState {
    const projects = snapshot.documents.map(value => JSON.parse(value) as CanvasProject);
    const deletedProjects = JSON.parse(snapshot.deleted) as CanvasDeletedProject[];
    return { projects, deletedProjects };
}

async function readProjects(name: string, initialize = false): Promise<PersistedCanvasState | null> {
    const db = workspace();
    const snapshot = await db?.call("load");
    if (snapshot) {
        const state = parseSnapshot(snapshot);
        if (initialize) durable = { revision: snapshot.revision, projects: new Map(state.projects.map(p => [p.id, p])), deleted: state.deletedProjects };
        return state;
    }
    if (durable) throw Error("本机项目库不可用，已暂停写入。");
    const value = db ? await readLegacyProjects(name) : await localForageStorage.getItem(name);
    if (value == null) return null;
    const saved = JSON.parse(value) as StorageValue<PersistedCanvasState>;
    if ((saved.version ?? 0) !== 0 || !Array.isArray(saved.state?.projects) ||
        saved.state.projects.some(p => !p?.id || !Array.isArray(p.nodes) || !Array.isArray(p.connections)) ||
        new Set(saved.state.projects.map(p => p.id)).size !== saved.state.projects.length ||
        (saved.state.deletedProjects != null && !Array.isArray(saved.state.deletedProjects)))
        throw Error("无法识别画布存储版本");
    return { projects: saved.state.projects, deletedProjects: saved.state.deletedProjects ?? [] };
}

async function persistProjects(name: string, state: PersistedCanvasState) {
    const db = workspace();
    if (!db) {
        await localForageStorage.setItem(name, JSON.stringify({ state, version: 0 }));
        return;
    }
    const { projects, deletedProjects } = state;
    const next = new Map(projects.map(project => [project.id, project]));
    if (next.size !== projects.length) throw Error("画布编号重复，已保留上次保存的版本。");
    // Project records are replaced immutably by all canvas actions. Omit untouched
    // documents, including their node metadata and chat history, from serialization and IPC.
    const documents = projects.filter(p => durable?.projects.get(p.id) !== p).map(p => JSON.stringify(p));
    const previous = durable && Array.from(durable.projects.keys());
    const sameOrder = previous?.length === projects.length && projects.every((p, i) => p.id === previous[i]);
    const order = sameOrder ? undefined : Array.from(next.keys());
    const deleted = durable?.deleted === deletedProjects ? undefined : JSON.stringify(deletedProjects);
    if (durable && !documents.length && !order && !deleted) return;
    const saved = await db.call("commit", { revision: durable?.revision ?? null, documents, order, deleted });
    durable = { revision: saved.revision, projects: next, deleted: deletedProjects };
}

function writeCanvasStorage(name: string, state: PersistedCanvasState) {
    const saved = saveQueue.then(() => persistProjects(name, state));
    saveQueue = saved.catch(() => {});
    return saved;
}
export async function readSavedCanvasProjects(): Promise<CanvasProject[]> {
    await saveQueue;
    return (await readProjects(CANVAS_STORE_KEY))?.projects ?? [];
}
export async function flushCanvasStorage() {
    if (!loaded || !useCanvasStore.getState().hydrated) throw new Error('画布尚未完成加载');
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    const { projects, deletedProjects } = useCanvasStore.getState();
    await writeCanvasStorage(CANVAS_STORE_KEY, { projects, deletedProjects });
}

const canvasStorage: PersistStorage<CanvasStore> = {
    getItem: async (name) => {
        loaded = false;
        await saveQueue;
        const state = await readProjects(name, true);
        queuedPersistState = state;
        loaded = true;
        return state ? { state: state as CanvasStore, version: 0 } : null;
    },
    setItem: (name, value) => {
        if (!loaded) return;
        const nextState = value.state as PersistedCanvasState;
        if (queuedPersistState && queuedPersistState.projects === nextState.projects && queuedPersistState.deletedProjects === nextState.deletedProjects) return;
        queuedPersistState = nextState;
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            saveTimer = null;
            void writeCanvasStorage(name, nextState).catch(() => {
                if (queuedPersistState === nextState) queuedPersistState = null;
                window.dispatchEvent(new Event("canvas-library-save-error"));
            });
        }, 400);
    },
    removeItem: async (name) => {
        if (!workspace()) return localForageStorage.removeItem(name);
        if (!loaded) throw Error("画布尚未完成加载");
        if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
        await writeCanvasStorage(name, { projects: [], deletedProjects: [] });
        queuedPersistState = null;
    },
};

export const useCanvasStore = create<CanvasStore>()(
    persist(
        (set, get) => ({
            hydrated: false,
            loadError: false,
            projects: [],
            deletedProjects: [],
            createProject: (title = i18n.t("canvas.project.untitled")) => {
                const now = new Date().toISOString();
                const id = nanoid();
                const project: CanvasProject = {
                    id,
                    title,
                    createdAt: now,
                    updatedAt: now,
                    nodes: [],
                    connections: [],
                    chatSessions: [],
                    activeChatId: null,
                    backgroundMode: "lines",
                    showImageInfo: false,
                    viewport: initialViewport,
                };
                set((state) => ({ projects: [project, ...state.projects] }));
                return id;
            },
            importProject: (source) => {
                const now = new Date().toISOString();
                const project: CanvasProject = {
                    id: nanoid(),
                    title: source.title || i18n.t("canvas.project.imported"),
                    createdAt: source.createdAt || now,
                    updatedAt: now,
                    nodes: source.nodes || [],
                    connections: source.connections || [],
                    chatSessions: source.chatSessions || [],
                    activeChatId: source.activeChatId || null,
                    backgroundMode: source.backgroundMode || "lines",
                    showImageInfo: source.showImageInfo || false,
                    viewport: source.viewport || initialViewport,
                };
                set((state) => ({ projects: [project, ...state.projects] }));
                return project.id;
            },
            duplicateProject: async (sourceId, title) => {
                const store = get();
                const source = store.openProject(sourceId);
                if (!store.hydrated || !source) throw new Error("画布暂不可读");
                const newId = store.importProject(copyCanvasProjectSnapshot(source, title));
                try {
                    await flushCanvasStorage();
                    return newId;
                } catch (error) {
                    set(state => ({ projects: state.projects.filter(project => project.id !== newId) }));
                    throw error;
                }
            },
            openProject: (id) => {
                return get().projects.find((item) => item.id === id) || null;
            },
            renameProject: (id, title) =>
                set((state) => ({
                    projects: state.projects.map((project) => (project.id === id ? { ...project, title: title.trim() || project.title, updatedAt: new Date().toISOString() } : project)),
                })),
            deleteProjects: (ids) =>
                set((state) => {
                    const now = new Date().toISOString();
                    const removing = new Set(ids);
                    const projects = state.projects.filter((project) => !removing.has(project.id));
                    const deletedProjects = [...state.deletedProjects.filter((item) => !removing.has(item.id)), ...ids.map((id) => ({ id, deletedAt: now }))];
                    return { projects, deletedProjects };
                }),
            replaceProjects: (projects, deletedProjects = []) => set({ projects, deletedProjects }),
            updateProject: (id, patch) =>
                set((state) => ({
                    projects: state.projects.map((project) => (project.id === id ? { ...project, ...patch, updatedAt: new Date().toISOString() } : project)),
                })),
        }),
        {
            name: CANVAS_STORE_KEY,
            storage: canvasStorage,
            partialize: (state) =>
                ({
                    projects: state.projects,
                    deletedProjects: state.deletedProjects,
                }) as StorageValue<CanvasStore>["state"],
            onRehydrateStorage: () => (_state, error) => {
                if (error) {
                    loaded = false;
                    useCanvasStore.setState({ hydrated: false, loadError: true });
                    return;
                }
                useCanvasStore.setState({ hydrated: true, loadError: false });
            },
        },
    ),
);

if (workspace()) {
    window.addEventListener("canvas-library-flush", event => {
        const pending = (event as CustomEvent<Promise<void>[]>).detail;
        if (useCanvasStore.getState().hydrated && Array.isArray(pending)) pending.push(flushCanvasStorage());
    });
}
