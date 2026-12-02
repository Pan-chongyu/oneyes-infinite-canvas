import { useEffect, useLayoutEffect, useRef } from 'react';
import * as Y from 'yjs';
import { useNavigate } from 'react-router-dom';
import { flushCanvasStorage, useCanvasStore } from '@/stores/canvas/use-canvas-store';
import { useCollaborationStore, type CollaborationPresence, type CollaborationState } from '@/stores/canvas/use-collaboration-store';
import { useOneYesAccountStore } from '@/stores/use-oneyes-account-store';
import { base64ToBytes, bytesToBase64, canonicalCanvas, LOCAL_EDIT, REMOTE_EDIT, mergeSharedWithLocal, patchSharedCanvas, readSharedCanvas, sharedAssetKeys, trackSharedUndoAction, type SharedCanvas, type SharedAsset } from '@/lib/canvas/collaboration-document';
import { getImageBlob, setImageBlob, resolveImageUrl } from '@/services/image-storage';
import { getMediaBlob, setMediaBlob, resolveMediaUrl } from '@/services/file-storage';
import type { CanvasNodeData, CanvasConnection } from '@/types/canvas';

const empty = (): SharedCanvas => ({ title: '', nodes: [], connections: [] });
const native = () => window.oneYesDesktop?.collaboration;
const state = useCollaborationStore;
type NativeCollaboration = NonNullable<ReturnType<typeof native>>;
type CollaborationEvent = Parameters<Parameters<NativeCollaboration['subscribe']>[0]>[0];
type Session = {
    projectId: string; roomId: string; doc: Y.Doc; baseline: SharedCanvas; canonical: WeakMap<CanvasNodeData, CanvasNodeData>;
    undo: Y.UndoManager; ready: boolean; assets: Set<string>; assetRun?: Promise<void>; assetDirty?: boolean;
    unsubscribe: () => void; apply?: () => void; flush?: () => void; serial: Promise<unknown>; abort: AbortController;
};
let session: Session | undefined;
let opening = 0;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : '协作同步失败，请检查局域网连接后重试';
const blobFor = (key: string) => key.startsWith('image:') ? getImageBlob(key) : getMediaBlob(key);
const assetUrl = (roomId: string, hash: string) => 'oneyes-canvas://app/collaboration/assets/' + hash + '?room=' + roomId;

async function hashBlob(roomId: string, blob: Blob, signal: AbortSignal) {
    const response = await fetch('oneyes-canvas://app/collaboration/hash?room=' + roomId, { method: 'POST', body: blob, signal });
    if (!response.ok) throw Error('素材读取失败，请重新尝试同步');
    return response.json() as Promise<{ hash: string; bytes: number }>;
}

async function syncAssets(active: Session) {
    let missing = false;
    const signal = active.abort.signal;
    const keys = sharedAssetKeys(readSharedCanvas(active.doc).nodes);
    for (const key of keys) {
        signal.throwIfAborted();
        if (active.assets.has(key)) continue;
        const map = active.doc.getMap<SharedAsset>('assets');
        const manifest = map.get(key);
        const original = await blobFor(key);
        const local = original && await hashBlob(active.roomId, original, signal);
        const url = (hash: string) => assetUrl(active.roomId, hash);
        if (manifest && (!/^[a-f0-9]{64}$/.test(manifest.hash) || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0)) {
            throw Error('协作素材清单无效');
        }
        if (original && local && (!manifest || local.hash === manifest.hash)) {
            if (!(await fetch(url(local.hash), { method: 'HEAD', signal })).ok) {
                const result = await fetch(url(local.hash), { method: 'PUT', body: original, signal });
                if (!result.ok) throw Error('原始素材暂未同步，请检查本机存储后重试。');
            }
            signal.throwIfAborted();
            const current = map.get(key);
            if (current && current.hash !== local.hash) { missing = true; continue; }
            if (!current) active.doc.transact(() => map.set(key, { ...local, mime: original.type || 'application/octet-stream' }), 'asset');
        } else if (manifest) {
            if (original) throw Error('本机存在同名但内容不同的素材。请在来源设备重新导入该素材后共享。');
            const response = await fetch(url(manifest.hash), { signal });
            if (!response.ok) { missing = true; continue; }
            const blob = new Blob([await response.blob()], { type: manifest.mime });
            if (blob.size !== manifest.bytes || (await hashBlob(active.roomId, blob, signal)).hash !== manifest.hash) throw Error('协作素材完整性校验失败，请重新同步。');
            signal.throwIfAborted();
            if (await blobFor(key)) { active.assetDirty = true; continue; }
            if (key.startsWith('image:')) await setImageBlob(key, blob); else await setMediaBlob(key, blob);
        } else {
            missing = true;
            continue;
        }
        if (active !== session) return;
        active.assets.add(key); active.flush?.(); active.apply?.();
    }
    return missing;
}
function retryAssets() {
    const active = session;
    if (!active?.ready) return;
    if (active.assetRun) { active.assetDirty = true; return; }
    if (![...sharedAssetKeys(readSharedCanvas(active.doc).nodes)].some(key => !active.assets.has(key))) {
        if (state.getState().assetsPending) state.setState({ assetsPending: false });
        return;
    }
    state.setState({ error: undefined, syncing: true, assetsPending: true });
    active.assetRun = (async () => {
        let missing;
        do { active.assetDirty = false; missing = await syncAssets(active); } while (active === session && active.assetDirty);
        return missing;
    })().then(missing => {
        if (active === session) state.setState({ syncing: false, assetsPending: Boolean(missing) });
    }).catch(error => { if (active === session && !active.abort.signal.aborted) state.setState({ syncing: false, error: errorMessage(error) }); })
        .finally(() => {
            active.assetRun = undefined;
            if (active === session && active.assetDirty) retryAssets();
        });
}

function release(active: Session, revoked = false) {
    if (!revoked) active.flush?.();
    active.abort.abort();
    active.unsubscribe();
    active.undo.destroy();
    active.doc.destroy();
    if (session === active) session = undefined;
    return active.serial;
}
function showRoom(value: CollaborationState = {}) {
    const { status = 'offline', role, roomId, projectId, invite, invitations, members = 0, self, roster, nickname, pending, legacy, connectionMessage } = value;
    state.setState({ status, role, roomId, projectId, invite, invitations, members, roster, pending, legacy, connectionMessage,
        ...(self ? { self, nickname } : {}) });
}

async function attach(projectId: string, action = () => native()!.call('activate', { projectId }), current = () => true) {
    const openingId = ++opening;
    if (session) await release(session);
    if (openingId !== opening || !current()) return;
    state.setState({ error: undefined, syncing: false, assetsPending: false, canUndo: false, canRedo: false, peers: [], publishPresence: undefined });
    showRoom();
    const events: CollaborationEvent[] = [];
    let receive = (event: CollaborationEvent) => { events.push(event); };
    const unsubscribe = native()!.subscribe(event => { if (event.projectId === projectId) receive(event); });
    let result;
    try { result = await action(); } catch (error) { unsubscribe(); throw error; }
    if (openingId !== opening || !current()) { unsubscribe(); return; }
    if (!result.roomId || !result.role || !result.data || result.status === 'revoked') {
        unsubscribe();
        showRoom(result);
        return;
    }
    const doc = new Y.Doc();
    try { Y.applyUpdate(doc, base64ToBytes(result.data), REMOTE_EDIT); }
    catch (error) { unsubscribe(); doc.destroy(); throw error; }
    const undo = new Y.UndoManager([doc.getMap('nodes'), doc.getMap('connections'), doc.getMap('meta')], { trackedOrigins: new Set([LOCAL_EDIT]) });
    const undoAction = trackSharedUndoAction(undo);
    const active: Session = { projectId, roomId: result.roomId, doc, undo, baseline: readSharedCanvas(doc),
        canonical: new WeakMap(), ready: Boolean(result.admitted) && !result.pending, assets: new Set(),
        unsubscribe: () => {}, serial: Promise.resolve(), abort: new AbortController() };
    session = active;
    let updates: Uint8Array[] = [];
    const transmit = (update: Uint8Array, origin: unknown) => {
        if (origin === REMOTE_EDIT) return;
        updates.push(update);
        active.serial = active.serial.then(async () => {
            if (!updates.length) return;
            const batch = updates; updates = [];
            await native()?.call('update', { projectId, data: bytesToBase64(Y.mergeUpdates(batch)) });
        }).catch(error => { if (active === session) state.setState({ error: errorMessage(error) }); });
    };
    const refreshUndo = () => state.setState({ canUndo: undo.canUndo(), canRedo: undo.canRedo() });
    undo.on('stack-item-added', refreshUndo); undo.on('stack-item-popped', refreshUndo); undo.on('stack-cleared', refreshUndo);
    receive = event => {
        if (session !== active || event.roomId !== active.roomId) return;
        if (event.kind === 'state') {
            const reconnected = event.status === 'online' && state.getState().status !== 'online';
            showRoom(event);
            if (reconnected) retryAssets();
        } else if (event.kind === 'error') {
            state.setState({ error: event.message });
        } else if (event.kind === 'presence') {
            state.setState({ peers: event.peers || [] });
        } else if (event.kind === 'assets') {
            retryAssets();
        } else if (event.kind === 'update' && event.data) {
            try {
                active.flush?.(); Y.applyUpdate(doc, base64ToBytes(event.data), REMOTE_EDIT);
                active.ready = true; active.apply?.(); retryAssets();
            } catch (error) { state.setState({ error: errorMessage(error) }); }
        } else if (event.kind === 'removed') {
            void release(active, true);
            showRoom({ projectId, roomId: active.roomId, status: 'revoked' });
            state.setState({ syncing: false, assetsPending: false, peers: [], canUndo: false, canRedo: false, publishPresence: undefined, error: undefined });
        }
    };
    let presence: CollaborationPresence = { cursor: null, selected: [], action: null }, presenceFrame: number | undefined;
    const publishPresence = (patch: Partial<CollaborationPresence>) => {
        if (active !== session) return;
        if (patch.action !== undefined) undoAction(patch.action);
        presence = { ...presence, ...patch };
        const send = () => {
            presenceFrame = undefined;
            if (active === session && active.ready) void native()?.call('presence', { projectId, presence })
                .catch(error => { if (active === session) state.setState({ error: errorMessage(error) }); });
        };
        if (patch.cursor === null) {
            if (presenceFrame !== undefined) cancelAnimationFrame(presenceFrame);
            send();
        } else if (presenceFrame === undefined) presenceFrame = requestAnimationFrame(send);
    };
    active.unsubscribe = () => { unsubscribe(); doc.off('update', transmit); if (presenceFrame !== undefined) cancelAnimationFrame(presenceFrame); };
    doc.on('update', transmit);
    state.setState({ retry: retryAssets, publishPresence,
        undo: () => { if (session === active) { active.flush?.(); undo.stopCapturing(); undo.undo(); active.apply?.(); } },
        redo: () => { if (session === active) { active.flush?.(); undo.stopCapturing(); undo.redo(); active.apply?.(); } },
    });
    showRoom(result);
    for (const event of events) receive(event);
    retryAssets();
}

export function useCanvasCollaboration({ projectId, nodes, connections, title, setNodes, setConnections, loaded }: {
    projectId: string; nodes: CanvasNodeData[]; connections: CanvasConnection[]; title: string; loaded: boolean;
    setNodes: React.Dispatch<React.SetStateAction<CanvasNodeData[]>>; setConnections: React.Dispatch<React.SetStateAction<CanvasConnection[]>>;
}) {
    const navigate = useNavigate(), latest = useRef({ nodes, connections, title });
    // Layout cleanup flushes the previous project's snapshot before this commit replaces it.
    useLayoutEffect(() => { latest.current = { nodes, connections, title }; });
    const roomProject = state(value => value.projectId), activeStatus = state(value => value.status), pending = state(value => value.pending);
    const accountName = useOneYesAccountStore(value => value.user?.username || '');
    useEffect(() => {
        let cancelled = false;
        const profile = async (nickname?: string) => {
            if (!native()) return;
            const result = await native()!.call('profile', { name: accountName, ...(nickname === undefined ? {} : { nickname }) });
            if (!cancelled) state.setState({ self: result.self, nickname: result.nickname });
        };
        state.setState({ rename: profile });
        void profile().catch(error => { if (!cancelled) state.setState({ error: errorMessage(error) }); });
        return () => { cancelled = true; };
    }, [accountName]);
    useLayoutEffect(() => {
        const active = session;
        if (!loaded || !active || active.projectId !== projectId || !active.ready || !active.apply) return;
        const next = canonicalCanvas(latest.current,active.canonical);
        patchSharedCanvas(active.doc, next, active.baseline); active.baseline = next;
        retryAssets();
    }, [connections, loaded, nodes, projectId, title, roomProject]);
    useLayoutEffect(() => {
        const active = session;
        if (!loaded || !active || active.projectId !== projectId) return;
        const apply = () => {
            const shared = readSharedCanvas(active.doc);
            let merged = mergeSharedWithLocal(shared.nodes, latest.current.nodes);
            // Object URLs are resolved separately and never put into the shared document.
            const links=JSON.stringify(shared.connections)===JSON.stringify(latest.current.connections)?latest.current.connections:shared.connections;
            setNodes(merged); setConnections(links);
            if(shared.title!==latest.current.title)useCanvasStore.getState().renameProject(projectId, shared.title);
            active.baseline = canonicalCanvas(shared);
            latest.current = { nodes: merged, connections: links, title: shared.title };
            void (async () => {
                const source = merged;
                merged = await Promise.all(source.map(async node => {
                    if (!node.metadata || !(node.metadata.storageKey&&!node.metadata.content?.startsWith('blob:'))&&!node.metadata.images?.some(image=>image.storageKey&&!image.content?.startsWith('blob:'))) return node;
                    const metadata = { ...node.metadata };
                    if (metadata.storageKey) metadata.content = metadata.storageKey.startsWith('image:') ? await resolveImageUrl(metadata.storageKey, metadata.content) : await resolveMediaUrl(metadata.storageKey, metadata.content);
                    if (metadata.images) metadata.images = await Promise.all(metadata.images.map(async image => ({ ...image, content: await resolveImageUrl(image.storageKey, image.content) })));
                    return JSON.stringify(metadata)===JSON.stringify(node.metadata)?node:{ ...node, metadata };
                }));
                if (active !== session || latest.current.nodes !== source || merged.every((node,index)=>node===source[index])) return;
                latest.current.nodes = merged; setNodes(merged);
                useCanvasStore.getState().updateProject(projectId, { nodes: merged, connections: latest.current.connections });
            })().catch(error => state.setState({ error: errorMessage(error) }));
        };
        active.flush = () => {
            if (!active.ready) return;
            const next = canonicalCanvas(latest.current,active.canonical); patchSharedCanvas(active.doc, next, active.baseline); active.baseline = next;
            useCanvasStore.getState().updateProject(projectId, { nodes: latest.current.nodes, connections: latest.current.connections });
        };
        active.apply = apply;
        if (active.ready) apply();
        return () => { active.flush?.(); active.flush = undefined; active.apply = undefined; };
    }, [loaded, projectId, roomProject, setConnections, setNodes]);
    useEffect(() => {
        let mounted = true;
        state.setState({
            host: async () => {
                if (!loaded) throw Error('画布尚未加载');
                const doc = new Y.Doc();
                patchSharedCanvas(doc, canonicalCanvas(latest.current), empty());
                const data = bytesToBase64(Y.encodeStateAsUpdate(doc));
                doc.destroy();
                await flushCanvasStorage();
                await attach(projectId, () => native()!.call('host', { projectId, data }), () => mounted);
            },
            join: async invite => {
                const existing = await native()!.call('find', { invite });
                if (existing.projectId) { navigate('/canvas/' + existing.projectId); return; }
                const copy = useCanvasStore.getState().importProject({ title: '协作画布', nodes: [], connections: [] });
                try { await flushCanvasStorage(); await native()!.call('join', { projectId: copy, invite }); navigate('/canvas/' + copy); }
                catch (error) { useCanvasStore.getState().deleteProjects([copy]); throw error; }
            },
            removeMember: async memberId => { await native()!.call('remove-member', { projectId, memberId }); },
            cancelJoin: async () => {
                await native()!.call('cancel-join', { projectId });
                if (session?.projectId === projectId) await release(session, true);
                showRoom();
            },
        });
        if (loaded && native()) void attach(projectId, undefined, () => mounted).catch(error => { if (mounted) state.setState({ error: errorMessage(error) }); });
        return () => {
            mounted = false;
            if (session?.projectId === projectId) void release(session);
            void native()?.call('detach', { projectId }).catch(() => {});
        };
    }, [loaded, navigate, projectId]);
    useEffect(() => {
        const reconnect = () => { void native()?.call('reconnect').then(retryAssets).catch(error => state.setState({ error: errorMessage(error) })); };
        window.addEventListener('online', reconnect); window.addEventListener('offline', reconnect);
        return () => { window.removeEventListener('online', reconnect); window.removeEventListener('offline', reconnect); };
    }, []);
    return { active: roomProject === projectId && activeStatus !== 'offline' && activeStatus !== 'revoked' && !pending };
}
