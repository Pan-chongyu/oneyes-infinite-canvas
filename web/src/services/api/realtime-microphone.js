/* global AudioWorkletProcessor, registerProcessor */

class OneYesMicrophone extends AudioWorkletProcessor {
    constructor() {
        super();
        // 100 ms PCM16 at the negotiated 24 kHz sample rate.
        this.buffer = new DataView(new ArrayBuffer(4800));
        this.offset = 0;
        this.recording = true;
        this.port.onmessage = ({ data }) => {
            if (data !== "flush") return;
            this.recording = false;
            this.send();
            this.port.postMessage("flushed");
        };
    }
    send() {
        if (!this.offset) return;
        const bytes = this.buffer.buffer.slice(0, this.offset);
        this.offset = 0;
        this.port.postMessage(bytes, [bytes]);
    }
    process(inputs) {
        const samples = inputs[0]?.[0];
        if (!samples || !this.recording) return true;
        for (const sample of samples) {
            const s = Math.max(-1, Math.min(1, sample));
            this.buffer.setInt16(this.offset, s * (s < 0 ? 32768 : 32767), true);
            this.offset += 2;
            if (this.offset === this.buffer.byteLength) this.send();
        }
        return true;
    }
}

registerProcessor("oneyes-microphone", OneYesMicrophone);
