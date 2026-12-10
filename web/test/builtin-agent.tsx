import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { MemoryRouter, Outlet, Route, Routes, useNavigate } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";

import "@/i18n";
import "antd/dist/reset.css";
import "@/styles/globals.css";
import { AgentPanel } from "@/components/agent/agent-panel";
import { getAntThemeConfig } from "@/lib/app-theme";
import { queryClient } from "@/lib/query-client";
import CanvasProjectPage from "@/pages/canvas/project";
import { uploadImage } from "@/services/image-storage";
import { useModelCallStore } from "@/services/model-call-stats";
import { flushCanvasStorage, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useAgentStore } from "@/stores/use-agent-store";
import { defaultConfig, GEMINI_CHANNEL_ID, useConfigStore } from "@/stores/use-config-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasNodeType } from "@/types/canvas";

const usage = { input_tokens: 21, output_tokens: 12, total_tokens: 33 };
const usageMetadata = { promptTokenCount: 11, candidatesTokenCount: 7, totalTokenCount: 18 };
const browserFetch = window.fetch.bind(window);
const requests: { path: string; body: string; credentials?: RequestCredentials; authorised: boolean }[] = [];
let hold = false;
let release: (() => void) | undefined;
let cancelled = 0;
let reject = false;
let failAfterTool = false;
let unrelated = 0;
let phase = 0;

const events = (data: unknown[]) => new Response(data.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
const toolItem = (name: string, args: object, index: number) => ({ id: `fc_${index}`, call_id: `call_${index}`, type: "function_call", name, arguments: JSON.stringify(args), status: "completed" });
function openAI(text: string, item?: ReturnType<typeof toolItem>, incomplete = false) {
    const created = { type: "response.created", response: { id: `resp_${requests.length}`, model: "gpt-6.1-sol", created_at: 1 } };
    const message = { type: "message", id: `msg_${requests.length}` };
    const parts = item ? [
        { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
        { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
        { type: "response.output_item.done", output_index: 0, item },
    ] : [
        { type: "response.output_item.added", output_index: 0, item: message },
        { type: "response.output_text.delta", item_id: message.id, output_index: 0, delta: text },
        { type: "response.output_item.done", output_index: 0, item: message },
    ];
    return events([created, ...parts, incomplete
        ? { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, usage } }
        : { type: "response.completed", response: { usage } }]);
}

window.fetch = async (input, init) => {
    const url = new URL(String(input), location.href);
    const path = url.pathname;
    if (url.protocol === location.protocol && url.host === location.host && !path.startsWith("/oneyes-api/")) return browserFetch(input, init);
    if (init?.method !== "POST" || !/\/(responses|chat\/completions|models\/gemini-test:streamGenerateContent)$/.test(path)) {
        if (path.endsWith("/models")) return Response.json({ data: [] });
        unrelated++;
        return new Response(null, { status: 404 });
    }
    const body = String(init.body);
    const key = new Headers(init.headers);
    requests.push({ path, body, credentials: init.credentials, authorised: key.get("authorization") === "Bearer fixture-key" || key.get("x-goog-api-key") === "fixture-key" });
    if (hold) {
        hold = false;
        if (init.signal?.aborted) throw init.signal.reason;
        await new Promise<void>((resolve, reject) => {
            const aborted = () => { cancelled++; reject(init.signal?.reason); };
            init.signal?.addEventListener("abort", aborted, { once: true });
            release = () => { init.signal?.removeEventListener("abort", aborted); resolve(); };
        });
    }
    if (reject) {
        reject = false;
        return Response.json({ error: { message: "Private error at https://fixture.invalid/internal" } }, { status: 401 });
    }
    const parsed = JSON.parse(body);
    const index = requests.length;
    if (path.endsWith("streamGenerateContent")) {
        const hasResult = Boolean(parsed.contents?.some((content: { parts: { functionResponse?: unknown }[] }) => content.parts.some(part => part.functionResponse)));
        return events([{ candidates: [{ index: 0, content: { role: "model", parts: hasResult ? [{ text: "Gemini 已读取画布。" }]
            : [{ functionCall: { name: "canvas_get_state", args: {} }, thoughtSignature: "test-signature" }] }, finishReason: "STOP" }], usageMetadata }]);
    }
    if (path.endsWith("chat/completions")) {
        const hasResult = Boolean(parsed.messages?.some((item: { role: string }) => item.role === "tool"));
        const delta = hasResult ? { content: "DeepSeek 已读取画布。" } : {
            reasoning_content: "fixture context",
            tool_calls: [{ index: 0, id: "deepseek_fixture", function: { name: "canvas_get_state", arguments: "{}" }, type: "function" }],
        };
        const base = { id: "chat-fixture", created: 1, model: "deepseek-test" };
        return events([{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
            { ...base, choices: [{ index: 0, delta: {}, finish_reason: hasResult ? "stop" : "tool_calls" }],
                usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 } }]);
    }
    if (failAfterTool && phase === 2) {
        failAfterTool = false;
        phase = 0;
        return openAI("这段回复没有完成。", undefined, true);
    }
    const outputs = parsed.input?.filter((item: { type?: string }) => item.type === "function_call_output") ?? [];
    switch (phase++) {
        case 0: return openAI("", toolItem("canvas_get_state", {}, index));
        case 1: return openAI("", toolItem("canvas_add_text", { title: "镜头脚本", text: "镜头一：雨后街道" }, index));
        case 2: {
            const node = JSON.parse(outputs.at(-1).output).nodeId;
            return openAI("", toolItem("canvas_create_generation", { title: "镜头生成", mode: "image", prompt: "雨夜长镜头", referenceIds: [node, "reference-image"] }, index));
        }
        default:
            phase = 0;
            return openAI("分镜和生图配置已准备好。");
    }
};

localStorage.setItem("infinite-canvas-locale", "zh-CN");
useThemeStore.setState({ theme: "dark" });
useConfigStore.setState({ config: {
    ...defaultConfig, baseUrl: "https://oneyes.ai", apiKey: "fixture-key", textModel: "default::gpt-6.1-sol", imageModel: "default::gpt-image-2",
    channels: [
        { id: "default", name: "OneYes", baseUrl: "https://oneyes.ai", apiKey: "fixture-key", apiFormat: "openai", models: [{ name: "gpt-6.1-sol", capability: "text" }, { name: "gpt-image-2", capability: "image" }] },
        { id: GEMINI_CHANNEL_ID, name: "Gemini", baseUrl: "https://oneyes.ai", apiKey: "fixture-key", apiFormat: "gemini", models: [{ name: "gemini-test", capability: "text" }] },
        { id: "oneyes-deepseek", name: "DeepSeek", baseUrl: "https://oneyes.ai", apiKey: "fixture-key", apiFormat: "openai", models: [{ name: "deepseek-test", capability: "text" }] },
    ],
} });
await useCanvasStore.persist.rehydrate();
if (!useCanvasStore.getState().projects.length) {
    const canvas = document.createElement("canvas");
    canvas.width = 16;
    canvas.height = 8;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#3d728a";
    context.fillRect(0, 0, 16, 8);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!)));
    const image = await uploadImage(blob);
    const { createProject, updateProject } = useCanvasStore.getState();
    const project = createProject("分镜测试");
    updateProject(project, { nodes: [
        { id: "reference-image", type: CanvasNodeType.Image, title: "雨夜参考图", position: { x: 36, y: 60 }, width: 180, height: 90, metadata: { content: image.url, storageKey: image.storageKey, status: "success", naturalWidth: 16, naturalHeight: 8 } },
    ] });
    createProject("另一张画布");
    await flushCanvasStorage();
}
const [second, first] = useCanvasStore.getState().projects;
const canvas = () => useAgentStore.getState().canvasContext;

function Fixture() {
    const navigate = useNavigate();
    const theme = useThemeStore(state => state.theme);
    Object.assign(window, { builtinFixture: {
        requests, board: () => canvas()?.readSnapshot?.(), project: (id: string) => useCanvasStore.getState().openProject(id),
        first: first.id, second: second.id, navigate: (id: string) => navigate(`/canvas/${id}`),
        selectImage: () => canvas()?.applyOps([{ type: "select_nodes", ids: ["reference-image"] }]),
        changeImage: () => canvas()?.applyOps([{ type: "update_node", id: "reference-image", patch: { title: "用户已修改" } }]),
        hold: () => { hold = true; }, release: () => release?.(), cancelled: () => cancelled, unrelated: () => unrelated,
        reject: () => { reject = true; }, incomplete: () => { phase = 1; failAfterTool = true; },
        modelCalls: () => Object.values(useModelCallStore.getState().calls),
        theme: (value: "light" | "dark") => useThemeStore.setState({ theme: value }),
    } });
    return <ConfigProvider theme={getAntThemeConfig(theme)}><App><QueryClientProvider client={queryClient}>
        <div className="relative flex h-dvh overflow-hidden">
            <div className="min-w-0 flex-1"><Outlet /></div>
            <AgentPanel />
        </div>
    </QueryClientProvider></App></ConfigProvider>;
}

createRoot(document.getElementById("root")!).render(
    <MemoryRouter initialEntries={[`/canvas/${first.id}`]}><Routes><Route element={<Fixture />}>
        <Route path="/canvas/:id" element={<CanvasProjectPage />} />
    </Route></Routes></MemoryRouter>,
);
