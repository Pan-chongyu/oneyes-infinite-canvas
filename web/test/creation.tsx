import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { useEffect } from "react";
import "antd/dist/reset.css";
import "@/styles/globals.css";
import i18n from "@/i18n";
import { getAntThemeConfig } from "@/lib/app-theme";
import { queryClient } from "@/lib/query-client";
import { defaultConfig, useConfigStore } from "@/stores/use-config-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { initializeImageTasks, useImageTaskStore } from "@/stores/use-image-task-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { fetchModelCatalogEntries } from "@/services/api/model-catalog";
import { initializeDesktopTransport } from "@/services/api/desktop-transport";
import { refreshVideoRecovery, useVideoRecoveryStore } from "@/services/video-recovery";
import { creationStorage } from "@/services/creation-storage";
import { cleanupUnusedImages } from "@/services/image-storage";
import { cleanupUnusedMedia } from "@/services/file-storage";
import CreatePage from "@/pages/create";
import ModelStatsPage from "@/pages/model-stats";
import { requestAudioGeneration } from "@/services/api/audio";

initializeDesktopTransport();
await i18n.changeLanguage("zh-CN");
const models = [
    { name: "gpt-image-2", capability: "image" as const, unavailable: true },
    { name: "grok-imagine-video", capability: "video" as const },
    { name: "tts-1", capability: "audio" as const },
    { name: "gpt-5.4", capability: "text" as const },
];
const channel = { ...defaultConfig.channels[0], id: "default", apiKey: "fixture-key", models };
useConfigStore.setState({ config: {
    ...defaultConfig, size: "auto", audioFormat: "wav", count: "1", imageModel: "default::gpt-image-2", videoModel: "default::grok-imagine-video",
    audioModel: "default::tts-1", textModel: "default::gpt-5.4", channels: [channel], models: models.map(model => "default::" + model.name),
} });
await fetchModelCatalogEntries(channel, true);
// Listen before reading, just as VideoRecovery does. A fast restore can finish
// between the initial IPC snapshot and React's first effect.
const unsubscribeVideo = window.oneYesDesktop!.videoTasks!.subscribe(jobs => useVideoRecoveryStore.setState({ jobs }));
window.addEventListener("pagehide", unsubscribeVideo, { once: true });
await refreshVideoRecovery();
initializeImageTasks();

Object.assign(window, { creationTest: {
    sessions: creationStorage.list,
    assets: () => useAssetStore.getState().assets.length,
    rejectedAudio: () => requestAudioGeneration({ ...useConfigStore.getState().config, model: "default::tts-1" }, "private statistics test prompt").catch(() => undefined),
    imageTasks: () => useImageTaskStore.getState().tasks.map(({ logId, remoteId, status }) => ({ logId, remoteId, status })),
    videoJobs: () => useVideoRecoveryStore.getState().jobs.map(({ key, taskId, state }) => ({ key, taskId, state })),
    cleanup: async () => {
        await cleanupUnusedImages({});
        await cleanupUnusedMedia({});
    },
    theme: (theme: "dark" | "light") => useThemeStore.getState().setTheme(theme),
} });

function Fixture() {
    const theme = useThemeStore(state => state.theme);
    useEffect(() => {
        document.documentElement.classList.toggle("dark", theme === "dark");
    }, [theme]);
    return <ConfigProvider theme={getAntThemeConfig(theme === "dark")}><App><QueryClientProvider client={queryClient}>
        <BrowserRouter><div className="h-dvh bg-background text-foreground"><Routes>
            <Route path="/create" element={<CreatePage />} />
            <Route path="/model-stats" element={<ModelStatsPage />} />
            <Route path="*" element={<Link to="/create">创作</Link>} />
        </Routes></div></BrowserRouter>
    </QueryClientProvider></App></ConfigProvider>;
}

createRoot(document.getElementById("root")!).render(<Fixture />);
