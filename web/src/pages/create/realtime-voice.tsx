import { Button, Input, Modal, Select } from "antd";
import { Copy, Mic, Radio, Send, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCopyText } from "@/hooks/use-copy-text";
import { AUDIO_CHANNEL_ID, REALTIME_MODELS, type RealtimeModel } from "@/lib/oneyes-audio";
import { captureRealtimeMicrophone, queueRealtimePlayback, realtimeSampleRate, type RealtimeRecord, type RealtimeVoiceBridge } from "@/services/api/realtime-voice";
import { isAuthorizedAudioModel, type AiConfig } from "@/stores/use-config-store";
import { useOneYesAccountStore } from "@/stores/use-oneyes-account-store";

type Capture = Awaited<ReturnType<typeof captureRealtimeMicrophone>>;
type Session = { id: string; context: AudioContext; nextAudio: number; stream?: MediaStream; capture?: Capture };

export function RealtimeVoice({ config }: { config: AiConfig }) {
    const bridge = window.oneYesDesktop?.realtimeVoice;
    const channel = config.channels?.find(item => item.id === AUDIO_CHANNEL_ID);
    const models = channel ? REALTIME_MODELS.filter(model => isAuthorizedAudioModel(channel, model)) : [];
    const accountId = useOneYesAccountStore(state => state.user?.id);
    if (!bridge) return null;
    return <AuthorizedVoice bridge={bridge} models={models} key={accountId || "local"} credential={channel?.apiKey} />;
}

function AuthorizedVoice({ bridge, models, credential }: {
    bridge: RealtimeVoiceBridge; models: readonly RealtimeModel[]; credential?: string;
}) {
    const [records, setRecords] = useState<RealtimeRecord[]>([]);
    useEffect(() => {
        let current = true;
        setRecords([]);
        void bridge.call("history").then(history => { if (current) setRecords(history); }).catch(() => {});
        return () => { current = false; };
    }, [bridge, credential]);
    if (!models.length && !records.length) return null;
    return <VoiceDialog bridge={bridge} models={models} initialRecords={records} onRecords={setRecords} />;
}

function VoiceDialog({ bridge, models, initialRecords, onRecords }: {
    bridge: RealtimeVoiceBridge; models: readonly RealtimeModel[];
    initialRecords: RealtimeRecord[]; onRecords: (value: RealtimeRecord[]) => void;
}) {
    const { t, i18n } = useTranslation();
    const copy = useCopyText();
    const session = useRef<Session | undefined>(undefined);
    const closingId = useRef<string | undefined>(undefined);
    const [open, setOpen] = useState(false);
    const [selected, setSelected] = useState<RealtimeModel>();
    const [status, setStatus] = useState<"idle" | "connecting" | "ready" | "ending">("idle");
    const [recording, setRecording] = useState<"idle" | "starting" | "recording" | "sending">("idle");
    const [sending, setSending] = useState(false);
    const [draft, setDraft] = useState("");
    const [answer, setAnswer] = useState("");
    const [notice, setNotice] = useState("");
    const model = selected && models.includes(selected) ? selected : models[0];

    function release(current: Session) {
        if (session.current !== current) return;
        session.current = undefined;
        current.capture?.cancel();
        current.stream?.getTracks().forEach(track => track.stop());
        void current.context.close().catch(() => {});
    }

    useEffect(() => {
        const unsubscribe = bridge.subscribe(event => {
            const current = session.current;
            if (event.type === "state" && !["connecting", "open"].includes(event.state)) {
                void bridge.call("history").then(onRecords).catch(() => {});
                if (closingId.current === event.id) {
                    closingId.current = undefined;
                    setNotice(event.reason || "unknown");
                }
            }
            if (!current || current.id !== event.id) return;
            if (event.type === "ready") setStatus("ready");
            if (event.type === "audio" && current.context.state !== "closed") {
                current.nextAudio = queueRealtimePlayback(current.context, event.audio, current.nextAudio);
            }
            if (event.type === "text") setAnswer(value => value + event.text);
            if (event.type === "turn") {
                setSending(false);
                if (event.failed) setNotice("turn");
            }
            if (event.type === "state" && !["connecting", "open"].includes(event.state)) {
                release(current);
                setStatus("idle");
                setRecording("idle");
                setSending(false);
                setNotice(event.reason || "unknown");
            }
        });
        return () => {
            unsubscribe();
            const current = session.current;
            if (current) {
                release(current);
                void bridge.call("stop", current.id).catch(() => {});
            }
        };
    }, [bridge, onRecords]);

    async function start() {
        if (!model || session.current) return;
        let context;
        try { context = new AudioContext({ sampleRate: realtimeSampleRate }); }
        catch { setNotice("device"); return; }
        if (context.sampleRate !== realtimeSampleRate) {
            void context.close().catch(() => {});
            setNotice("device");
            return;
        }
        const current = { id: crypto.randomUUID(), context, nextAudio: 0 };
        session.current = current;
        setStatus("connecting");
        setAnswer("");
        setNotice("");
        try {
            await context.resume();
            if (session.current !== current) return;
            const result = await bridge.call("start", model, current.id);
            if (session.current !== current || result.id) return;
            setNotice(result.reason || "unknown");
        } catch {
            if (session.current !== current) return;
            setNotice("unknown");
            void bridge.call("stop", current.id).catch(() => {});
        }
        release(current);
        setStatus("idle");
        void bridge.call("history").then(onRecords).catch(() => {});
    }

    function stop(closeDialog = false) {
        const current = session.current;
        if (!current) return;
        closingId.current = current.id;
        release(current);
        setStatus(closeDialog ? "idle" : "ending");
        setRecording("idle");
        setSending(false);
        void bridge.call("stop", current.id).catch(() => setNotice("unknown")).finally(() => {
            setStatus(value => value === "ending" ? "idle" : value);
        });
    }

    async function record() {
        const current = session.current;
        if (!current || status !== "ready") return;
        setNotice("");
        setRecording("starting");
        try {
            if (!await bridge.call("mic", current.id, true) || session.current !== current) throw Error("mic");
            const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true }, video: false });
            if (session.current !== current) { stream.getTracks().forEach(track => track.stop()); return; }
            current.stream = stream;
            const capture = await captureRealtimeMicrophone(current.context, stream, bytes => bridge.call("audio", current.id, bytes));
            if (session.current !== current) { capture.cancel(); return; }
            current.capture = capture;
            setRecording("recording");
        } catch {
            current.stream?.getTracks().forEach(track => track.stop());
            if (session.current === current) {
                setNotice("microphone");
                setRecording("idle");
            }
        } finally { void bridge.call("mic", current.id, false).catch(() => {}); }
    }

    async function sendRecording() {
        const current = session.current;
        if (!current?.capture || sending || recording !== "recording") return;
        setRecording("sending");
        setAnswer("");
        setSending(true);
        try {
            const uploaded = await current.capture.finish();
            if (session.current !== current) return;
            if (!uploaded || !await bridge.call("commit", current.id)) {
                await bridge.call("clear", current.id);
                throw Error("send");
            }
        } catch {
            if (session.current === current) { setNotice("turn"); setSending(false); }
        } finally {
            if (session.current === current) {
                current.capture = undefined;
                current.stream = undefined;
                setRecording("idle");
            }
        }
    }

    async function sendText() {
        const current = session.current;
        if (!current || sending || recording !== "idle" || !draft.trim()) return;
        setNotice("");
        setAnswer("");
        setSending(true);
        try {
            if (!await bridge.call("text", current.id, draft)) throw Error("send");
            if (session.current === current) setDraft("");
        } catch {
            if (session.current === current) { setSending(false); setNotice("turn"); }
        }
    }

    return (
        <>
            <Button type="text" size="small" icon={<Radio size={15} />} onClick={() => { setNotice(""); setOpen(true); }}>
                {t("realtimeVoice.title")}
            </Button>
            <Modal title={t("realtimeVoice.title")} open={open} onCancel={() => { stop(true); setOpen(false); }} footer={null} destroyOnHidden>
                <div className="space-y-4 pt-2">
                    {models.length > 0 && <div className="space-y-3">
                        <div className="flex flex-wrap items-center gap-2">
                            <Select value={model} aria-label={t("realtimeVoice.model")} className="min-w-44 flex-1" disabled={status !== "idle"}
                                options={models.map(value => ({ value, label: value }))} onChange={setSelected} />
                            {status === "idle" ? <Button type="primary" onClick={() => void start()}>{t("realtimeVoice.connect")}</Button> :
                                <Button danger icon={<Square size={14} />} disabled={status === "ending"} onClick={() => stop()}>{t("realtimeVoice.end")}</Button>}
                        </div>
                        <p className="m-0! text-xs leading-relaxed text-muted-foreground">{t("realtimeVoice.billing")}</p>
                    </div>}
                    {status !== "idle" && <div role="status" className="flex items-center gap-2 text-sm">
                        <span className={`size-2 rounded-full ${status === "ready" ? "bg-emerald-500" : "bg-amber-500 motion-safe:animate-pulse"}`} />
                        {t(`realtimeVoice.${recording === "recording" ? "recording" : sending ? "waiting" : status}`)}
                    </div>}
                    {status === "ready" && <div className="flex flex-wrap items-center gap-2">
                        <Button icon={<Mic size={15} />} disabled={sending || recording === "starting"}
                            onClick={() => void (recording === "recording" ? sendRecording() : record())}>
                            {t(recording === "recording" ? "realtimeVoice.sendVoice" : "realtimeVoice.record")}
                        </Button>
                        <Input value={draft} onChange={event => setDraft(event.target.value)} aria-label={t("realtimeVoice.text")}
                            placeholder={t("realtimeVoice.text")} className="min-w-28 flex-1"
                            disabled={recording !== "idle" || sending}
                            onPressEnter={event => { if (!event.nativeEvent.isComposing) void sendText(); }} />
                        <Button icon={<Send size={15} />} aria-label={t("realtimeVoice.sendText")} title={t("realtimeVoice.sendText")}
                            disabled={sending || recording !== "idle" || !draft.trim()} onClick={() => void sendText()} />
                    </div>}
                    {notice && <p className="m-0! text-sm leading-relaxed" role="status">{t(`realtimeVoice.reason.${notice}`)}</p>}
                    {answer && <div className="thin-scrollbar max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border p-3 text-sm" aria-label={t("realtimeVoice.response")}>{answer}</div>}
                    {initialRecords.length > 0 && <section aria-label={t("realtimeVoice.records")} className="space-y-2 border-t border-border pt-3">
                        <h3 className="m-0! text-sm font-medium">{t("realtimeVoice.records")}</h3>
                        <ul className="thin-scrollbar m-0! max-h-40 list-none space-y-2 overflow-y-auto p-0">
                            {initialRecords.map(record => <li key={record.id} className="flex items-center gap-2 text-sm">
                                <div className="min-w-0 flex-1">
                                    <span className="block truncate font-medium">{record.model}</span>
                                    <span className="text-xs text-muted-foreground">{new Date(record.createdAt).toLocaleString(i18n.language)} · {t(`realtimeVoice.reason.${record.reason || "unknown"}`)}</span>
                                </div>
                                <Button type="text" size="small" icon={<Copy size={14} />} aria-label={t("oneyesAudio.copyRecord")}
                                    title={t("oneyesAudio.copyRecord")} onClick={() => copy(record.requestId || record.siteSessionId || record.id, t("oneyesAudio.recordCopied"))} />
                            </li>)}
                        </ul>
                    </section>}
                </div>
            </Modal>
        </>
    );
}
