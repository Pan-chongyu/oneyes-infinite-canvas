import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowUp, Check, Crosshair, Image as ImageIcon, Loader2, MessageSquarePlus, Sparkles, Square } from "lucide-react";
import { nanoid } from "nanoid";
import { useTranslation } from "react-i18next";

import { ModelPicker } from "@/components/model-picker";
import { canvasThemes } from "@/lib/canvas-theme";
import { BuiltinAgentError, runBuiltinCanvasAgent } from "@/services/api/builtin-canvas-agent";
import { loadBuiltinAgentHistory, newBuiltinAgentThread, saveBuiltinAgentHistory, type BuiltinAgentHistory, type BuiltinAgentMessage } from "@/services/builtin-agent-history";
import { useAgentStore } from "@/stores/use-agent-store";
import { flushCanvasStorage } from "@/stores/canvas/use-canvas-store";
import { resolveModelRequestConfig, resolveModelScript, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType } from "@/types/canvas";

function replaceMessage(document: BuiltinAgentHistory, message: BuiltinAgentMessage) {
    return { ...document, threads: document.threads.map(thread => thread.id === document.activeId ? {
        ...thread, messages: thread.messages.map(item => item.id === message.id ? message : item),
    } : thread) };
}

function assistantError(error: unknown) {
    if (error instanceof BuiltinAgentError) return error.reason;
    const status = (error as { statusCode?: number } | null)?.statusCode;
    if (status === 401 || status === 403) return "credentials";
    if (status === 429) return "limited";
    return "requestFailed";
}

export function BuiltinAgentPanel({ projectId }: { projectId: string }) {
    const { t } = useTranslation();
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const config = useEffectiveConfig();
    const [selectedModel, setSelectedModel] = useState(() => localStorage.getItem("canvas-builtin-agent-model") || "");
    const model = selectedModel || config.textModel;
    const readyModel = useConfigStore(state => state.isAiConfigReady)(config, model);
    const script = Boolean(resolveModelScript(config, model));
    const openConfig = useConfigStore(state => state.openConfigDialog);
    const selectedCount = useAgentStore(state => state.canvasContext?.snapshot.selectedNodeIds.length ?? 0);
    const selectedImageCount = useAgentStore(state => {
        const canvas = state.canvasContext?.snapshot;
        return canvas?.selectedNodeIds.filter(id => canvas.nodes.some(node => node.id === id && node.type === CanvasNodeType.Image)).length ?? 0;
    });
    const [includeImages, setIncludeImages] = useState(false);
    const [document, setDocument] = useState<BuiltinAgentHistory | null>(null);
    const documentRef = useRef<BuiltinAgentHistory | null>(null);
    const [storageError, setStorageError] = useState(false);
    const [draft, setDraft] = useState("");
    const [busy, setBusy] = useState(false);
    const [activity, setActivity] = useState("thinking");
    const [missingNodeId, setMissingNodeId] = useState("");
    const [liveText, setLiveText] = useState("");
    const controllerRef = useRef<AbortController | null>(null);
    const alive = useRef(true);
    const messagesEnd = useRef<HTMLDivElement>(null);
    const atBottom = useRef(true);

    const thread = document?.threads.find(item => item.id === document.activeId);

    useEffect(() => {
        alive.current = true;
        let current = true;
        void loadBuiltinAgentHistory(projectId).then(value => {
            if (!current) return;
            documentRef.current = value;
            setDocument(value);
        }).catch(() => { if (current) setStorageError(true); });
        return () => {
            current = false;
            alive.current = false;
            controllerRef.current?.abort();
        };
    }, [projectId]);

    useEffect(() => {
        if (atBottom.current) messagesEnd.current?.scrollIntoView({ block: "end" });
    }, [thread?.messages, liveText, activity]);

    async function persist(next: BuiltinAgentHistory) {
        try {
            const saved = await saveBuiltinAgentHistory(projectId, documentRef.current?.revision ?? "", next);
            documentRef.current = saved;
            if (alive.current) setDocument(saved);
            return saved;
        } catch (error) {
            if (alive.current) {
                setDocument(next);
                setStorageError(true);
            }
            throw error;
        }
    }

    async function changeThread(id?: string) {
        const current = documentRef.current;
        if (!current || controllerRef.current || busy || storageError) return;
        const next = newBuiltinAgentThread();
        const updated = id ? { ...current, activeId: id } : { ...current, activeId: next.id, threads: [...current.threads, next] };
        atBottom.current = true;
        setBusy(true);
        try { await persist(updated); } catch { /* Preserve the loaded record on storage errors. */ }
        finally { if (alive.current) setBusy(false); }
    }

    async function send() {
        const current = documentRef.current;
        const target = current?.threads.find(item => item.id === current.activeId);
        const context = useAgentStore.getState().canvasContext;
        const initialConfigStore = useConfigStore.getState();
        const activeConfig = initialConfigStore.config;
        if (!current || !target || !draft.trim() || !initialConfigStore.isAiConfigReady(activeConfig, model) || resolveModelScript(activeConfig, model) || busy || storageError || controllerRef.current
            || context?.snapshot.projectId !== projectId || !context.signal || context.signal.aborted || !context.readSnapshot || !context.getCenter) return;

        const initialConfig = resolveModelRequestConfig(activeConfig, model);
        const controller = new AbortController();
        controllerRef.current = controller;
        const signal = controller.signal;
        const leave = () => controller.abort();
        context.signal.addEventListener("abort", leave, { once: true });
        const unsubscribe = useConfigStore.subscribe(state => {
            try {
                const next = resolveModelRequestConfig(state.config, model);
                if (!state.isAiConfigReady(state.config, model) || next.apiKey !== initialConfig.apiKey
                    || next.baseUrl !== initialConfig.baseUrl || next.apiFormat !== initialConfig.apiFormat) controller.abort();
            } catch { controller.abort(); }
        });
        const snapshot = context.readSnapshot();
        const images = includeImages ? snapshot.nodes.filter(node => node.type === CanvasNodeType.Image && snapshot.selectedNodeIds.includes(node.id)) : [];
        const user: BuiltinAgentMessage = { id: nanoid(), role: "user", text: draft.trim(), images: images.map(node => node.title) };
        let assistant: BuiltinAgentMessage = { id: nanoid(), role: "assistant", text: "", status: "running" };
        let persisted = false;
        let streamed = "";
        let committed = false;
        atBottom.current = true;
        setBusy(true);
        setLiveText("");
        setActivity("thinking");
        try {
            await persist({ ...current, threads: current.threads.map(item => item.id === target.id ? {
                ...item, title: item.title || user.text, messages: [...item.messages, user, assistant],
            } : item) });
            persisted = true;
            if (alive.current) setDraft(value => value === draft ? "" : value);
            signal.throwIfAborted();
            // Completed turns form the conversation. Restored interrupted requests are displayed locally but never resubmitted.
            const prior = target.messages.filter((item, index, items) => item.role === "user"
                ? items[index + 1]?.status === "complete" : item.status === "complete");
            const result = await runBuiltinCanvasAgent({
                config: activeConfig, model, history: prior, prompt: user.text, images, snapshot, center: context.getCenter(), signal,
                onText: text => { streamed = text; if (alive.current) setLiveText(text); },
                onActivity: kind => { if (alive.current) setActivity(kind); },
            });
            signal.throwIfAborted();
            const latest = useAgentStore.getState().canvasContext;
            if (latest?.signal !== context.signal || latest.snapshot.projectId !== projectId) throw new BuiltinAgentError("changed");
            if (result.operations.length) {
                const live = latest.readSnapshot?.();
                if (!live || live.nodes !== snapshot.nodes || live.connections !== snapshot.connections) throw new BuiltinAgentError("changed");
                flushSync(() => { latest.applyOps(result.operations); });
                committed = true;
            }
            const nodeId = result.operations.findLast(op => op.type === "add_node" || op.type === "update_node")?.id;
            assistant = { ...assistant, status: "complete", text: result.answer, edits: result.operations.length, nodeId };
            if (committed) await flushCanvasStorage();
        } catch (error) {
            assistant = committed ? { ...assistant, error: "canvasSave" }
                : { ...assistant, status: signal.aborted ? "stopped" : "failed", text: streamed, error: signal.aborted ? undefined : assistantError(error) };
        } finally {
            try {
                if (persisted && documentRef.current) await persist(replaceMessage(documentRef.current, assistant));
            } catch { /* The in-memory response remains available if the disk write fails. */ }
            context.signal.removeEventListener("abort", leave);
            unsubscribe();
            if (controllerRef.current === controller) controllerRef.current = null;
            if (alive.current) {
                setLiveText("");
                setBusy(false);
            }
        }
    }

    const buttonClass = "grid h-9 w-9 shrink-0 place-items-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-1 disabled:opacity-40";
    return (
        <div className="flex min-h-0 flex-1 flex-col" data-builtin-agent>
            <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2.5" style={{ borderColor: theme.node.stroke }}>
                <select aria-label={t("agent.builtin.history")} className="min-w-0 flex-1 rounded-md bg-transparent px-2 py-2 text-xs focus-visible:outline-2" disabled={busy || !thread || storageError}
                    value={thread?.id ?? ""} onChange={event => void changeThread(event.target.value)}>
                    {!thread && <option>{t("agent.builtin.history")}</option>}
                    {document?.threads.map(item => <option key={item.id} value={item.id} style={{ background: theme.node.panel }}>{item.title || t("agent.builtin.newConversation")}</option>)}
                </select>
                <button type="button" aria-label={t("agent.builtin.newConversation")} title={t("agent.builtin.newConversation")} onClick={() => void changeThread()}
                    disabled={busy || !thread || !thread.messages.length || storageError} className={buttonClass}><MessageSquarePlus className="size-4" /></button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4" onScroll={event => {
                const el = event.currentTarget;
                atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
            }}>
                {thread && !thread.messages.length && (
                    <div className="mx-auto flex max-w-xs flex-col items-start gap-4 pt-8">
                        <span className="grid size-11 place-items-center rounded-xl border" style={{ borderColor: theme.node.stroke, background: theme.node.fill }}><Sparkles className="size-5" /></span>
                        <div>
                            <h2 className="mb-2 text-lg font-semibold">{t("agent.builtin.welcome")}</h2>
                            <p className="text-[13px] leading-6" style={{ color: theme.node.muted }}>{t("agent.builtin.intro")}</p>
                        </div>
                        <div className="grid w-full gap-2">
                            {["storyboard", "prompts", "review"].map(key => <button type="button" key={key}
                                onClick={() => setDraft(t(`agent.builtin.examples.${key}`))}
                                className="rounded-lg border px-3 py-3 text-left text-[13px] transition-colors hover:bg-black/5 focus-visible:outline-2 dark:hover:bg-white/10"
                                style={{ borderColor: theme.node.stroke }}>{t(`agent.builtin.examples.${key}`)}</button>)}
                        </div>
                    </div>
                )}
                {!document && !storageError && <div className="flex items-center gap-2 text-xs" role="status"><Loader2 className="size-4 animate-spin motion-reduce:animate-none" />{t("agent.builtin.loading")}</div>}
                <div className="space-y-5">
                    {thread?.messages.map(item => {
                        const user = item.role === "user";
                        const text = item.status === "running" ? liveText : item.text;
                        return <div key={item.id} className={user ? "ml-7" : "mr-2"}>
                            <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium" style={{ color: theme.node.muted }}>
                                {!user && <Sparkles className="size-3.5" />}{t(user ? "agent.builtin.you" : "agent.builtin.name")}
                            </div>
                            <div className={`select-text break-words whitespace-pre-wrap text-[13px] leading-6 ${user ? "rounded-xl px-3 py-2.5" : ""}`} style={user ? { background: theme.node.fill } : undefined}>{text}</div>
                            {!!item.images?.length && <div className="mt-1.5 flex flex-wrap items-center gap-1 text-xs" style={{ color: theme.node.muted }}><ImageIcon className="size-3.5 shrink-0" />{item.images.join("、")}</div>}
                            {item.status === "running" && <div className="mt-2 flex items-center gap-2 text-xs" role="status" style={{ color: theme.node.muted }}><Loader2 className="size-3.5 animate-spin motion-reduce:animate-none" />{t(`agent.builtin.activity.${activity}`)}</div>}
                            {item.status === "complete" && !!item.edits && <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                                <span className="inline-flex items-center gap-1.5 text-green-700 dark:text-green-400"><Check className="size-3.5" />{t("agent.builtin.applied", { count: item.edits })}</span>
                                {item.nodeId && <button type="button" className="inline-flex items-center gap-1.5 rounded py-1 hover:underline focus-visible:outline-2"
                                    onClick={() => {
                                        const canvas = useAgentStore.getState().canvasContext;
                                        if (canvas?.snapshot.projectId !== projectId || !canvas.readSnapshot?.().nodes.some(node => node.id === item.nodeId)) {
                                            setMissingNodeId(item.id);
                                            return;
                                        }
                                        setMissingNodeId("");
                                        canvas.focusNode?.(item.nodeId!);
                                    }}><Crosshair className="size-3.5" />{t("agent.builtin.locate")}</button>}
                                {missingNodeId === item.id && <span role="status" style={{ color: theme.node.muted }}>{t("agent.builtin.nodeMissing")}</span>}
                            </div>}
                            {(item.status === "failed" || item.error) && <p className="mt-2 rounded-lg border border-red-500/30 p-2.5 text-xs leading-5 text-red-700 dark:text-red-300" role="alert">{t(`agent.builtin.errors.${item.error || "requestFailed"}`, t("agent.builtin.errors.requestFailed"))}</p>}
                            {item.status === "stopped" && <p className="mt-2 text-xs" style={{ color: theme.node.muted }}>{t("agent.builtin.stopped")}</p>}
                        </div>;
                    })}
                </div>
                <div ref={messagesEnd} />
            </div>
            <div className="shrink-0 space-y-2 px-3 pb-3 pt-1">
                {storageError && <div className="rounded-lg border border-red-500/30 p-2.5 text-xs leading-5 text-red-700 dark:text-red-300" role="alert">{t("agent.builtin.errors.history")}</div>}
                {!readyModel && <button type="button" className="w-full rounded-lg border p-2.5 text-left text-xs" style={{ borderColor: theme.node.stroke }} onClick={() => openConfig(false, "channels")}>{t("agent.builtin.configure")}</button>}
                {script && <p className="text-xs" style={{ color: theme.node.muted }}>{t("agent.builtin.scriptModel")}</p>}
                <div className="rounded-2xl border px-3 py-2.5" style={{ borderColor: theme.node.stroke }}>
                    {!!selectedCount && <div className="mb-2 flex flex-wrap items-center gap-2 text-xs" style={{ color: theme.node.muted }}>
                        <span>{t("agent.builtin.selection", { count: selectedCount })}</span>
                        {!!selectedImageCount && <label className="inline-flex cursor-pointer items-center gap-1.5"><input type="checkbox" checked={includeImages} onChange={event => setIncludeImages(event.target.checked)} disabled={busy} />{t("agent.builtin.includeImages", { count: selectedImageCount })}</label>}
                    </div>}
                    <textarea aria-label={t("agent.builtin.placeholder")} value={draft} onChange={event => setDraft(event.target.value)} placeholder={t("agent.builtin.placeholder")}
                        onKeyDown={event => {
                            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                                event.preventDefault();
                                void send();
                            }
                        }}
                        className="min-h-18 max-h-40 w-full resize-y bg-transparent text-[13px] leading-6 outline-none placeholder:opacity-65" rows={3} />
                    <div className="flex items-center justify-between gap-2">
                        <div className={`min-w-0 flex-1 ${busy ? "pointer-events-none opacity-60" : ""}`}>
                            <ModelPicker config={config} value={model} capability="text" fullWidth className="!rounded-lg !border-0 !bg-transparent !px-1"
                                onChange={value => { if (!busy) { setSelectedModel(value); localStorage.setItem("canvas-builtin-agent-model", value); } }} onMissingConfig={() => openConfig(false, "channels")} />
                        </div>
                        {controllerRef.current ? <button type="button" className={buttonClass} style={{ background: theme.node.fill }} aria-label={t("agent.builtin.stop")} title={t("agent.builtin.stop")}
                            onClick={() => controllerRef.current?.abort()}><Square className="size-3.5 fill-current" /></button> :
                            <button type="button" className={`${buttonClass} border`} style={{ background: theme.node.text, color: theme.node.panel, borderColor: theme.node.text }}
                                aria-label={t("agent.builtin.send")} title={t("agent.builtin.send")} disabled={!draft.trim() || !thread || !readyModel || script || busy || storageError} onClick={() => void send()}><ArrowUp className="size-5" /></button>}
                    </div>
                </div>
            </div>
        </div>
    );
}
