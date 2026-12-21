import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import axios from "axios";
import "@/i18n";
import "@/styles/globals.css";
import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { canvasThemes } from "@/lib/canvas-theme";
import { defaultConfig, useConfigStore, workbenchConfig, type AiConfig } from "@/stores/use-config-store";
import { requestEdit, requestGeneration } from "@/services/api/image";
import { storeGeneratedImage, useImageTaskStore } from "@/stores/use-image-task-store";
import { buildNodeGenerationContext } from "@/components/canvas/canvas-node-generation";
import { CanvasConfigNodePanel } from "@/components/canvas/canvas-config-node-panel";
import { buildGenerationConfig, generationModePatch } from "@/lib/canvas/node-generation-config";
import { applyNodeConfigPatch } from "@/lib/canvas/canvas-node-factory";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const requests: Array<{ model?: string; size?: string; quality?: string; background?: string; gemini?: unknown; edit: boolean }> = [];
let serverRejection = "";
// Capture the real axios request builder; no request may leave this fixture.
axios.defaults.adapter = async request => {
    const edit = request.data instanceof FormData;
    const body = edit ? undefined : typeof request.data === "string" ? JSON.parse(request.data) : request.data;
    const field = (key: string) => edit ? request.data.get(key) : body?.[key];
    requests.push({ model: field("model"), size: field("size"), quality: field("quality"), background: field("background"), gemini: body?.generationConfig?.imageConfig, edit });
    if (serverRejection) throw new axios.AxiosError("server rejected", "ERR_BAD_REQUEST", request, undefined, { data: { error: { message: serverRejection } }, status: 400, statusText: "Bad Request", config: request, headers: {} });
    return { data: body?.contents ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: pixel } }] } }] } : { data: [{ b64_json: pixel }] }, status: 200, statusText: "OK", config: request, headers: {} };
};
const sunburstRequests: Array<{ path: string; model: unknown; size: unknown; prompt: unknown; images: number }> = [];
let upstreamDimensions = { width: 1254, height: 1254 };
const fetchFixture = window.fetch.bind(window);
window.fetch = async (url, options) => {
    const target = new URL(String(url), location.href);
    if (target.hostname !== "oneyes.ai" && target.hostname !== "api.oneyes.ai") return fetchFixture(url, options);
    if (options?.method !== "POST" || !/^\/v1\/images\/(generations|edits)(\/async)?$/.test(target.pathname)) {
        throw Error("Unexpected OneYes request in resolution fixture");
    }
    const form = options.body instanceof FormData ? options.body : undefined;
    const body = form ? Object.fromEntries(form) : JSON.parse(String(options.body));
    sunburstRequests.push({ path: target.pathname, model: body.model, size: body.size, prompt: body.prompt, images: form?.getAll("image").length || 0 });
    if (serverRejection) return Response.json({ error: { message: serverRejection } }, { status: 400 });
    const canvas = document.createElement("canvas");
    canvas.width = upstreamDimensions.width;
    canvas.height = upstreamDimensions.height;
    const data = [{ b64_json: canvas.toDataURL("image/png").split(",")[1] }];
    if (target.pathname.endsWith("/async")) {
        return Response.json({ task_id: `img_fixture_${sunburstRequests.length}`, status: "completed", result: { data } }, { status: 202 });
    }
    return new Response(`data: ${JSON.stringify({ data })}\n\n`, { headers: { "content-type": "text/event-stream" } });
};
const base: AiConfig = { ...defaultConfig, size: "1k@16:9", count: "1", model: "fixture::gpt-image-2", imageModel: "fixture::gpt-image-2", videoModel: "fixture::grok-imagine-video", channels: [{ ...defaultConfig.channels[0], id: "fixture", apiKey: "fixture-only-key", baseUrl: "https://fixture.invalid/v1", models: [{ name: "gpt-image-2", capability: "image" }, { name: "grok-imagine-video", capability: "video" }] }] };
const referenceCanvas = document.createElement("canvas");
referenceCanvas.width = 12; referenceCanvas.height = 8;
referenceCanvas.getContext("2d")!.fillRect(0, 0, 12, 8);
const reference = { id: "ref", name: "reference.png", type: "image/png", dataUrl: referenceCanvas.toDataURL("image/png") };
function Fixture() {
    const [config, setConfig] = useState<AiConfig>(base);
    const [dark, setDark] = useState(true);
    const [showNode, setShowNode] = useState(false);
    const [withVideo, setWithVideo] = useState(false);
    const [node, setNode] = useState<CanvasNodeData>({ id: "resolution-node", type: CanvasNodeType.Config, title: "生成配置", position: { x: 0, y: 0 }, width: 400, height: 260, metadata: { generationMode: "image", size: "4k@16:9", prompt: "fixture" } });
    const active = showNode ? buildGenerationConfig(config, node, node.metadata?.generationMode || "image") : workbenchConfig(config, "image");
    Object.assign(window, { resolutionTest: {
        size: () => active.size,
        node: () => node,
        showNode: () => { useConfigStore.setState({ config: base }); setConfig(base); setShowNode(true); },
        settings: (mode: "image" | "text", protocol: "openai" | "gemini" | "script", video = false) => {
            const name = mode === "image" ? "fixture-image" : "fixture-text";
            const model = "fixture::" + name;
            const next: AiConfig = { ...base, model, [mode + "Model"]: model, channels: [{ ...base.channels[0],
                apiFormat: protocol === "openai" ? base.channels[0].apiFormat : "gemini",
                models: [{ name, capability: mode, script: protocol === "script" ? "// fixture" : "" }],
            }] };
            setWithVideo(video);
            useConfigStore.setState({ config: next });
            setConfig(next);
            setNode(previous => ({ ...previous, metadata: { ...previous.metadata, generationMode: mode, model,
                quality: "high", background: "transparent", reasoningEffort: "xhigh", count: -3, textCount: 37 } }));
        },
        videoSize: () => setNode(previous => applyNodeConfigPatch(previous, { size: "9:16", vquality: "720" })),
        copyNode: () => setNode(previous => ({ ...JSON.parse(JSON.stringify(previous)), id: "copy" })),
        mode: (mode: "image" | "video" | "text" | "audio") => setNode(previous => applyNodeConfigPatch(previous, generationModePatch(config, previous, mode))),
        custom: (size = "1600x1008") => { setShowNode(false); setConfig({ ...base, size, quality: "future-quality", background: "opaque" }); },
        sunburst: (name = "gpt-image-2.6-sunburst", size = "1:1") => {
            const model = "fixture::" + name;
            setShowNode(false);
            setConfig({ ...base, size, model, imageModel: model,
                channels: [{ ...base.channels[0], baseUrl: "https://oneyes.ai", models: [{ name, capability: "image" }] }] });
        },
        sunburstRequests: () => sunburstRequests,
        upstreamDimensions: (width: number, height: number) => { upstreamDimensions = { width, height }; },
        asyncImages: (enabled: boolean) => useConfigStore.setState(state => ({ config: { ...state.config, asyncImageGeneration: enabled } })),
        task: () => {
            const task = useImageTaskStore.getState().tasks[0];
            return task && { requestedSize: task.requestedSize, requestedAspectRatio: task.requestedAspectRatio, prompt: task.prompt };
        },
        requests: () => requests,
        theme: (value: boolean) => { setDark(value); document.documentElement.classList.toggle("dark", value); },
        reset: () => setConfig(base),
        gemini: () => setConfig({ ...config, imageModel: "gemini-fixture::gemini-3-pro-image-preview", channels: [base.channels[0], { ...base.channels[0], id: "gemini-fixture", apiFormat: "gemini" }] }),
        generate: async (edit: boolean) => {
            const result = edit ? await requestEdit(active, "fixture", [reference]) : await requestGeneration(active, "fixture");
            const stored = await storeGeneratedImage(result[0]);
            return { width: stored.width, height: stored.height, warning: stored.resolutionWarning };
        },
        reject: async (message: string, edit = false) => {
            serverRejection = message;
            try {
                await (edit ? requestEdit(active, "fixture", [reference]) : requestGeneration(active, "fixture"));
                return "unexpected success";
            } catch (error) { return (error as Error).message; }
            finally { serverRejection = ""; }
        },
    } });
    const videoCount = withVideo ? 1 : 0;
    return <main>{showNode ? <div style={{ width: 450, height: 320 }}><CanvasConfigNodePanel node={node} isRunning={false} inputSummary={{ textCount: 1, imageCount: 0, videoCount, audioCount: 0 }} context={{ ...buildNodeGenerationContext(node.id, [node], [], node.metadata?.composerContent ?? node.metadata?.prompt ?? ""), videoCount }} onConfigChange={(_id, patch) => setNode(previous => applyNodeConfigPatch(previous, patch))} onGenerate={() => {}} onStop={() => {}} onComposerToggle={() => {}} /></div> : <ImageSettingsPanel config={active} onConfigChange={(key, value) => setConfig(previous => ({ ...previous, [key]: value }))} theme={canvasThemes[dark ? "dark" : "light"]} />}</main>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
