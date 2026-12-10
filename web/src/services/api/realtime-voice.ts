import type { RealtimeModel } from "@/lib/oneyes-audio";
import microphoneWorklet from "./realtime-microphone.js?url&no-inline";

export type RealtimeReason = "key" | "proxy" | "verify" | "busy" | "stopped" | "ended" | "limit" | "limited" | "billing" | "unknown" | "notStarted";
export type RealtimeRecord = {
    id: string;
    model: RealtimeModel;
    state: "connecting" | "open" | "ended" | "review" | "rejected";
    requestId?: string;
    siteSessionId?: string;
    reason?: RealtimeReason;
    createdAt: number;
};
export type RealtimeEvent = { type: "state" } & RealtimeRecord |
    { id: string; type: "ready" } |
    { id: string; type: "turn"; failed: boolean } |
    { id: string; type: "audio"; audio: Uint8Array } |
    { id: string; type: "text"; text: string };

export type RealtimeVoiceBridge = {
    call(operation: "history"): Promise<RealtimeRecord[]>;
    call(operation: "start", model: RealtimeModel, id: string): Promise<{ id?: string; reason?: RealtimeReason }>;
    call(operation: "stop", id: string): Promise<void>;
    call(operation: "mic", id: string, enable: boolean): Promise<boolean>;
    call(operation: "text", id: string, value: string): Promise<boolean>;
    call(operation: "audio", id: string, value: Uint8Array): Promise<boolean>;
    call(operation: "commit" | "clear", id: string): Promise<boolean>;
    subscribe(listener: (event: RealtimeEvent) => void): () => void;
};

export const realtimeSampleRate = 24_000;

export async function captureRealtimeMicrophone(context: AudioContext, stream: MediaStream, send: (bytes: Uint8Array) => Promise<boolean>) {
    await context.audioWorklet.addModule(microphoneWorklet);
    const source = context.createMediaStreamSource(stream);
    const worklet = new AudioWorkletNode(context, "oneyes-microphone", { channelCount: 1, channelCountMode: "explicit" });
    let lastUpload = Promise.resolve(true);
    let flushed: (() => void) | undefined;
    let closed = false;
    worklet.port.onmessage = ({ data }) => {
        if (data === "flushed") flushed?.();
        else if (data instanceof ArrayBuffer) {
            const upload = send(new Uint8Array(data)).catch(() => false);
            lastUpload = Promise.all([lastUpload, upload]).then(results => results.every(Boolean));
        }
    };
    source.connect(worklet);
    // The worklet emits silence to its output; only reply audio is played.
    worklet.connect(context.destination);
    const stop = () => {
        if (closed) return;
        closed = true;
        source.disconnect();
        worklet.disconnect();
        worklet.port.close();
        stream.getTracks().forEach(track => track.stop());
        flushed?.();
    };
    return {
        cancel: stop,
        async finish() {
            if (closed) return false;
            await new Promise<void>(resolve => {
                flushed = resolve;
                worklet.port.postMessage("flush");
            });
            if (closed) return false;
            stop();
            return lastUpload;
        },
    };
}

export function queueRealtimePlayback(context: AudioContext, bytes: Uint8Array, nextTime: number) {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const samples = context.createBuffer(1, data.byteLength / 2, realtimeSampleRate);
    const channel = samples.getChannelData(0);
    for (let index = 0; index < channel.length; index++) channel[index] = data.getInt16(index * 2, true) / 32768;
    const chunk = context.createBufferSource();
    chunk.buffer = samples;
    chunk.connect(context.destination);
    chunk.onended = () => chunk.disconnect();
    const start = Math.max(nextTime, context.currentTime);
    chunk.start(start);
    return start + samples.duration;
}
