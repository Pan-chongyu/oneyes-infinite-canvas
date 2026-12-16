import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import "antd/dist/reset.css";
import "@/styles/globals.css";
import i18n from "@/i18n";
import { getAntThemeConfig } from "@/lib/app-theme";
import { queryClient } from "@/lib/query-client";
import { AUDIO_CHANNEL_ID, STT_SELECTION } from "@/lib/oneyes-audio";
import CanvasProjectPage from "@/pages/canvas/project";
import CreatePage from "@/pages/create";
import { AppConfigPanel } from "@/components/layout/app-config-modal";
import { creationStorage } from "@/services/creation-storage";
import { flushCanvasStorage, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { defaultConfig, useConfigStore } from "@/stores/use-config-store";
import { useModelCatalogStore } from "@/stores/use-model-catalog-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

await i18n.changeLanguage("zh-CN");
document.documentElement.classList.add("dark");
const tts = AUDIO_CHANNEL_ID + "::grok-tts";
useConfigStore.getState().replaceConfig({
    ...defaultConfig, audioModel: tts, audioFormat: "wav", channels: [
        { ...defaultConfig.channels[0], apiKey: "", models: [] },
        { ...defaultConfig.channels[0], id: AUDIO_CHANNEL_ID, apiKey: "fixture-audio", models: [] },
    ],
});
await useModelCatalogStore.getState().sync();
await useCanvasStore.persist.rehydrate();
const store = useCanvasStore.getState();
const existing = store.projects.find(item => item.title === "Audio fixture");
const projectId = existing?.id ?? store.createProject("Audio fixture");
if (!existing) {
    const node = (id: string, x: number, y: number, metadata: CanvasNodeData["metadata"]): CanvasNodeData => ({
        id, type: CanvasNodeType.Config, title: id, width: 350, height: 248, position: { x, y }, metadata: { generationMode: "audio", ...metadata },
    });
    store.updateProject(projectId, { nodes: [
        node("speech", 36, 68, { model: tts, composerContent: "  你好，画布！ 😀\n  " }),
        node("transcript", 36, 365, { model: STT_SELECTION, audioTranscriptFormat: "verbose_json" }),
        node("ambiguous", 538, 68, { model: tts, composerContent: "needs verification" }),
        node("interrupted", 538, 365, { model: tts, composerContent: "interrupt before response" }),
    ] });
    await flushCanvasStorage();
}
Object.assign(window, { audioFixture: {
    defaultVoice: () => useConfigStore.getState().config.audioVoice,
    board: () => useCanvasStore.getState().openProject(projectId),
    sessions: creationStorage.list,
    flush: flushCanvasStorage,
    sync: () => useModelCatalogStore.getState().sync(true),
} });

createRoot(document.getElementById("root")!).render(
    <ConfigProvider theme={getAntThemeConfig(true)}><App><QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[location.search.includes("preferences") ? "/preferences" : location.search.includes("workbench") ? "/create" : `/canvas/${projectId}`]}>
            <div className="relative h-dvh w-screen overflow-hidden bg-background text-foreground"><Routes>
                <Route path="/preferences" element={<div className="h-full overflow-auto p-6"><AppConfigPanel /></div>} />
                <Route path="/canvas/:id" element={<CanvasProjectPage />} />
                <Route path="/create" element={<CreatePage />} />
            </Routes></div>
        </MemoryRouter>
    </QueryClientProvider></App></ConfigProvider>,
);
