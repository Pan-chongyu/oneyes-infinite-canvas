import assert from "node:assert/strict";
import { after, test } from "node:test";

const values = new Map<string, string>();
globalThis.localStorage = {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }, removeItem: key => { values.delete(key); },
    clear: () => values.clear(), key: index => [...values.keys()][index] ?? null, get length() { return values.size; },
};
globalThis.window = { localStorage } as unknown as Window & typeof globalThis;
const { queryClient } = await import("@/lib/query-client");
const { AUDIO_CHANNEL_ID, AUDIO_UPLOAD_BYTES, STT_SELECTION, speechVoices, transcriptionSourceIssue } = await import("@/lib/oneyes-audio");
const { audioModelInformation, readAudioPrices, syncAudioPrices, useAudioPrices } = await import("./audio-prices");
const { requestAudioGeneration } = await import("./audio");
const { fetchModelCatalog } = await import("./model-catalog");
const { AudioRequestError } = await import("./oneyes-audio-request");
const { requestAudioTranscription } = await import("./transcription");
const { configureManual } = await import("./oneyes-account");
const { resetInterruptedGeneration } = await import("@/lib/canvas/canvas-generation-helpers");
const { defaultConfig, isAuthorizedAudioModel, isModelUnavailable, selectableModelsByCapability, syncChannelModels } = await import("@/stores/use-config-store");

const tts = `${AUDIO_CHANNEL_ID}::grok-tts`;
const stt = STT_SELECTION;
const base = {
    ...defaultConfig.channels[0], id: AUDIO_CHANNEL_ID, apiKey: "fixture-audio",
    models: [{ name: "grok-tts", capability: "audio" as const }, { name: "grok-stt", capability: "audio" as const }],
};
const publicModels = ["grok-tts", "grok-stt"];
let ids: (string | { id: string })[] = publicModels;
let catalogStatus = 200;
let discoveryReads = 0;
window.oneYesDesktop = { models: { list: async (key: string) => {
    discoveryReads++;
    if (catalogStatus !== 200) return { error: "http://private.example.test RAW_KEY_123", status: catalogStatus };
    return { data: key === base.apiKey ? ids : ["no-audio"] };
} } } as NonNullable<Window["oneYesDesktop"]>;
const config = { ...defaultConfig, channels: [{ ...defaultConfig.channels[0], models: [] }, base] };
const speech = { ...config, model: tts, audioFormat: "mp3" };
const transcript = { ...config, model: stt, audioLanguage: "zh" };
const wav = new Blob(["RIFF0000WAVEtest"], { type: "audio/wav" });
const mp3 = Uint8Array.from([73, 68, 51, 4, 0, 0, 0, 0, 0, 0, 255, 251, 16, 0]);
const requestId = "381ece4f-ddbd-4f4a-ba6e-0a536770fc27";
const hidden = /private\.example|RAW_KEY|provider balance|X-OneYes|bridge-receipt/;
const nativeBase = "oneyes-canvas://app/oneyes-api";
after(() => queryClient.clear());

test("audio requires an exact grant; realtime stays out of ordinary generation and requires the current Audio key", async () => {
    assert.equal(isModelUnavailable(config, tts), true);
    ids = ["grok-tts", { id: "grok-stt " }, "GROK-STT", "grok-voice-latest", "grok-voice-3.0"];
    const granted = await fetchModelCatalog(base, true);
    assert.deepEqual(granted, ["grok-tts", "grok-voice-3.0", "grok-voice-latest"]);
    const synchronized = syncChannelModels(base, granted);
    assert.equal(isAuthorizedAudioModel(synchronized, "grok-voice-latest"), true);
    assert.equal(isAuthorizedAudioModel({ ...synchronized, apiKey: "replaced" }, "grok-voice-latest"), false);
    assert.equal(isAuthorizedAudioModel(synchronized, "GROK-VOICE-3.0"), false);
    assert.deepEqual(selectableModelsByCapability({ ...config, channels: [synchronized] }, "audio"), [tts]);
    assert.deepEqual(selectableModelsByCapability(config, "audio"), [tts]);
    const beforeRequests = discoveryReads;
    await Promise.all([fetchModelCatalog(base), fetchModelCatalog(base)]);
    assert.equal(discoveryReads, beforeRequests);
    const oldGroup = { ...base, oneYes: { platform: "grok" as const, accountId: 7, keyId: 8, groupId: 4, groupName: "Video" } };
    await assert.rejects(fetchModelCatalog(oldGroup, true), /Key/);
    assert.equal(discoveryReads, beforeRequests);
    assert.ok(isModelUnavailable({ ...config, channels: [oldGroup] }, tts));
    assert.ok(isModelUnavailable({ ...config, channels: [{ ...base, apiKey: "another-key" }] }, tts));
    assert.deepEqual(syncChannelModels({ ...base, id: "oneyes-minimax", models: [] }, ["grok-stt", "grok-voice-3.0", "grok-imagine-video"]).models.map(model => model.name), ["grok-imagine-video"]);
    catalogStatus = 503;
    await assert.rejects(fetchModelCatalog(base, true));
    assert.deepEqual(selectableModelsByCapability(config, "audio"), [tts]);
    catalogStatus = 403;
    await assert.rejects(fetchModelCatalog(base, true));
    assert.deepEqual(selectableModelsByCapability(config, "audio"), []);
    catalogStatus = 200;
    ids = [];
    assert.deepEqual(await fetchModelCatalog(base, true), []);
    assert.deepEqual(selectableModelsByCapability(config, "audio"), []);
    ids = publicModels;
    const manual = await configureManual(config, { audio: base.apiKey });
    assert.deepEqual(selectableModelsByCapability(manual, "audio"), [tts, stt]);
});

test("TTS sends exact OneYes fields once and preserves the original text, binary and chosen format", async t => {
    const text = "  春天 😀\n ";
    let format = "mp3";
    const fetcher = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        assert.equal(url, nativeBase + "/v1/audio/speech");
        assert.equal(init.credentials, "omit");
        assert.equal(init.redirect, "error");
        assert.equal(init.method, "POST");
        assert.deepEqual(init.headers, { Authorization: "Bearer fixture-audio", "Content-Type": "application/json" });
        assert.deepEqual(JSON.parse(String(init.body)), { model: "grok-tts", input: text, voice: "eve", language: "zh", response_format: format });
        return new Response(format === "mp3" ? mp3 : format === "wav" ? wav : Uint8Array.from([0, 1, 2, 255]), {
            headers: { "content-type": format === "mp3" ? "audio/mpeg" : format === "mulaw" ? "audio/basic" : `audio/${format}` },
        });
    });
    const bytes = await requestAudioGeneration(speech, text);
    assert.equal(bytes.type, "audio/mpeg");
    assert.deepEqual(new Uint8Array(await bytes.arrayBuffer()), mp3);
    for (format of ["wav", "pcm", "mulaw", "alaw"]) {
        const audio = await requestAudioGeneration({ ...speech, audioVoice: "alloy", audioFormat: format }, text);
        assert.equal(audio.type, `audio/${format}`);
    }
    await assert.rejects(requestAudioGeneration(speech, " \n "), error => error instanceof AudioRequestError && error.code === "input");
    await assert.rejects(requestAudioGeneration({ ...speech, model: "default::grok-tts" }, text), error => error instanceof AudioRequestError && error.code === "key");
    await assert.rejects(requestAudioGeneration({ ...speech, model: "oneyes-audio::grok-voice-3.0" }, text), error => error instanceof AudioRequestError && error.code === "key");
    assert.equal(fetcher.mock.callCount(), 5);
});

test("TTS forwards every selectable voice, never a stale voice from an unrelated model", async t => {
    const submitted: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        submitted.push(JSON.parse(String(init.body)).voice);
        return new Response(mp3, { headers: { "Content-Type": "audio/mpeg" } });
    });
    assert.equal(new Set(speechVoices).size, 28);
    for (const audioVoice of [...speechVoices, " Ara ", "ALLOY", "unknown"]) {
        await requestAudioGeneration({ ...speech, audioVoice }, "你好");
    }
    assert.deepEqual(submitted, [...speechVoices, "ara", "eve", "eve"]);
});

test("STT rejects missing, unresolvable, raw and oversized sources before recording a request", () => {
    const source = { type: "audio/wav", bytes: AUDIO_UPLOAD_BYTES, storageKey: "audio:fixture" };
    assert.equal(transcriptionSourceIssue([source]), "");
    for (const invalid of [[], [source, source], [{ url: "" }], [{ url: "https://example.invalid/source.mp3" }],
        [{ ...source, type: "audio/pcm" }], [{ ...source, bytes: AUDIO_UPLOAD_BYTES + 1 }]]) {
        assert.ok(transcriptionSourceIssue(invalid));
    }
});

test("STT uses single-file multipart and supports all three outputs and the exact 25 MiB boundary", async t => {
    let format = "json";
    let expectedSize = AUDIO_UPLOAD_BYTES;
    const fetcher = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        assert.equal(url, nativeBase + "/v1/audio/transcriptions");
        assert.equal(init.credentials, "omit");
        assert.equal(init.method, "POST");
        assert.deepEqual(init.headers, { Authorization: "Bearer fixture-audio" });
        const form = init.body as FormData;
        assert.deepEqual([...form.keys()], ["model", "response_format", "language", "file"]);
        assert.equal(form.get("model"), "grok-stt");
        assert.equal(form.get("response_format"), format);
        assert.equal(form.get("language"), "zh");
        const file = form.get("file") as File;
        assert.equal(file.name, "音频.wav");
        assert.equal(file.size, expectedSize);
        assert.equal(file.type, "audio/wav");
        const text = "你好，画布！";
        return format === "text" ? new Response(text, { headers: { "Content-Type": "text/plain; charset=utf-8" } }) :
            Response.json({ text, ...(format === "verbose_json" ? { duration: 1.3, words: [{ word: "你好", start: 0, end: 0.38 }, { word: "画布", start: 0.4, end: 1.3 }], private_receipt: "RAW_KEY" } : {}) });
    });
    const atLimit = new Blob([new Uint8Array(AUDIO_UPLOAD_BYTES)], { type: "audio/wav" });
    const call = (blob: Blob) => requestAudioTranscription({ ...transcript, audioTranscriptFormat: format }, blob, "C:\\fixture\\音频.wav");
    assert.deepEqual(await call(atLimit), { text: "你好，画布！", cues: [], format: "json" });
    expectedSize = wav.size;
    format = "text";
    assert.deepEqual(await call(wav), { text: "你好，画布！", cues: [], format: "text" });
    format = "verbose_json";
    const out = await call(wav);
    assert.equal(out.text, "你好，画布！");
    assert.deepEqual(out.cues, [{ start: 0, end: 0.38, text: "你好" }, { start: 0.4, end: 1.3, text: "画布" }]);
    assert.doesNotMatch(JSON.stringify(out), hidden);
    for (const [blob, code] of [[new Blob([atLimit, "x"], { type: "audio/wav" }), "fileSize"], [new Blob(), "file"], [new Blob(["not audio"], { type: "application/json" }), "input"]] as const) {
        await assert.rejects(call(blob), error => error instanceof AudioRequestError && error.code === code);
    }
    assert.equal(fetcher.mock.callCount(), 3);
});

test("verbose STT uses word timings only when the response has no usable segments", async t => {
    const words = [{ start: 0, end: 0.5, word: "你好" }];
    let segments: unknown[] = [];
    const fetcher = t.mock.method(globalThis, "fetch", async () => Response.json({ text: "你好", segments, words }));
    const read = async () => (await requestAudioTranscription({ ...transcript, audioTranscriptFormat: "verbose_json" }, wav, "speech.wav")).cues;
    const fallback = [{ start: 0, end: 0.5, text: "你好" }];
    assert.deepEqual(await read(), fallback);
    segments = [null, { start: 1, end: 0, text: "无效" }];
    assert.deepEqual(await read(), fallback);
    segments = [{ start: 0, end: 0.3, text: "整句" }];
    words[0].start = 0.3;
    assert.deepEqual(await read(), segments);
    assert.equal(fetcher.mock.callCount(), 3);
});

test("ambiguous results, disconnect, abort and invalid response data do not repeat or reveal server details", async t => {
    const payload = { error: { message: "provider balance at https://private.example.test RAW_KEY_123" } };
    let respond: () => Response = () => new Response();
    const fetcher = t.mock.method(globalThis, "fetch", async () => respond());
    const cases = [
        [409, "audio_outcome_unknown", "unknown"], [409, "audio_usage_unavailable", "usage"],
        [429, "provider_busy", "limit"], [403, "account", "key"],
    ] as const;
    for (const [status, code, expected] of cases) {
        respond = () => Response.json({ error: { ...payload.error, code } }, { status, headers: { "X-Request-ID": requestId } });
        await assert.rejects(requestAudioGeneration(speech, "text"), error => {
            assert.ok(error instanceof AudioRequestError);
            assert.equal(error.code, expected);
            assert.equal(error.requestId, requestId);
            assert.doesNotMatch(error.message, hidden);
            return true;
        });
    }
    respond = () => { throw Error(payload.error.message); };
    await assert.rejects(requestAudioGeneration(speech, "text"), error =>
        error instanceof AudioRequestError && error.requiresReview && !hidden.test(error.message));
    const controller = new AbortController();
    respond = () => { controller.abort(); throw controller.signal.reason; };
    await assert.rejects(requestAudioGeneration(speech, "text", { signal: controller.signal }), error =>
        error instanceof AudioRequestError && error.code === "unknown");
    respond = () => new Response(JSON.stringify(payload), { headers: { "Content-Type": "audio/pcm", "X-Request-ID": "https://private.example.test",
        "X-OneYes-Audio-Receipt": "bridge-receipt" } });
    await assert.rejects(requestAudioGeneration({ ...speech, audioFormat: "pcm" }, "text"), error =>
        error instanceof AudioRequestError && error.code === "format" && !error.requestId);
    await assert.rejects(requestAudioGeneration(speech, "text"), error => error instanceof AudioRequestError && error.code === "format");
    respond = () => Response.json(payload);
    await assert.rejects(requestAudioTranscription({ ...transcript, audioTranscriptFormat: "text" }, wav, "test.wav"), error =>
        error instanceof AudioRequestError && error.code === "format");
    assert.equal(fetcher.mock.callCount(), 9);
    const node = { id: "config", type: "config", title: "test", width: 340, height: 240, position: { x: 0, y: 0 },
        metadata: { status: "loading", audioSubmission: { id: requestId, operation: "speech", state: "submitting" } } } as const;
    const [restored] = resetInterruptedGeneration([node]);
    assert.equal(restored.metadata?.audioSubmission?.state, "review");
    assert.equal(restored.metadata?.audioSubmission?.id, requestId);
    assert.equal(fetcher.mock.callCount(), 9);
});

test("metadata fetch is anonymous and generic prices never become audio rates", async t => {
    assert.deepEqual(readAudioPrices({ code: 0, data: { groups: [] } }), {});
    const json = { code: 0, data: { groups: [{ id: 25, models: [
        { name: "grok-tts", pricing: { currency: "USD", unit: "million_input_characters", unit_price: 94.12 } },
        { name: "grok-stt", pricing: { currency: "USD", unit: "request", unit_price: 29 } },
    ] }] } };
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        assert.equal(url, nativeBase + "/api/v1/model-plaza");
        assert.equal(init.credentials, "omit");
        assert.deepEqual(init.headers, { Accept: "application/json" });
        return Response.json(json);
    });
    await syncAudioPrices(true);
    const prices = useAudioPrices.getState().prices;
    assert.deepEqual(prices, { speech: 94.12 });
    assert.match(audioModelInformation(tts, prices, "zh-CN"), /94\.12.*百万输入字符/);
    assert.match(audioModelInformation(stt, prices, "zh-CN"), /0\.63018.*音频小时/);
});
