import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import { QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import "antd/dist/reset.css";
import "streamdown/styles.css";
import "@/i18n";
import "@/styles/globals.css";
import { DesktopUpdate } from "@/components/layout/desktop-update";
import { CanvasTopBar } from "@/components/canvas/canvas-top-bar";
import { CanvasToolbar } from "@/components/canvas/canvas-toolbar";
import { CanvasZoomControls } from "@/components/canvas/canvas-zoom-controls";
import { CanvasTitlebarSlot, DesktopTitlebar } from "@/components/layout/desktop-titlebar";
import { useThemeStore } from "@/stores/use-theme-store";
import { canvasThemes } from "@/lib/canvas-theme";
import { useDesktopUpdateStore, type DesktopUpdateState } from "@/stores/use-desktop-update-store";
import { useAgentStore } from "@/stores/use-agent-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { localForageStorage } from "@/lib/localforage-storage";
import { getAntThemeConfig } from "@/lib/app-theme";
import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { Minimap } from "@/components/canvas/canvas-mini-map";
import UserLayout from "@/layouts/user-layout";
import { queryClient } from "@/lib/query-client";
import { useConfigStore } from "@/stores/use-config-store";
registerBuiltinNodes();
let subscriber: (state: DesktopUpdateState) => void;
let setFullscreen: (value: boolean) => void;
const operations: string[] = [];
const canvasActions: string[] = [];
let saveGate: Promise<void> | undefined, releaseSave: (() => void) | undefined;
let showCanvas: (value: boolean) => void;
let showSidebar: (value: boolean) => void;
const setItem = localForageStorage.setItem;
localForageStorage.setItem = async (key, value) => { if (key === 'infinite-canvas:canvas_store') await saveGate; return setItem(key, value); };
const state: DesktopUpdateState = { status: 'ready', currentVersion: '0.20.20', version: '0.20.21', progress: 100, downloaded: 100, total: 100, notes: '支持签名 OTA，后台下载后点击即可更新。', error: '', supported: true, mode: 'full' };
Object.assign(window, { oneYesDesktop: {
    updates: { call: async (op: string) => { operations.push(op); return state; }, subscribe: (next: typeof subscriber) => { subscriber = next; return () => {}; } },
    windowChrome: { platform: new URLSearchParams(location.search).get('platform'), theme: async () => {}, fullscreen: async () => false,
        subscribe: (listener: typeof setFullscreen) => { setFullscreen = listener; return () => {}; } },
    videoTasks: { call: async () => [], subscribe: () => () => {} }, collaboration: {},
}, updateTest: {
    status: (status: DesktopUpdateState['status'], supported = true, phase: DesktopUpdateState['phase'] = '', mode: DesktopUpdateState['mode'] = 'full') => { state.status = status; state.phase = phase; state.supported = supported; state.mode = mode; state.progress = status === 'downloading' ? 36 : 100; subscriber({ ...state }); },
    state: () => ({ ...useDesktopUpdateStore.getState(), operations }),
    agentBusy: (busy: boolean) => useAgentStore.setState({ waiting: busy }),
    agentConnected: (connected: boolean) => useAgentStore.setState({ connected }),
    pauseSave: () => { saveGate = new Promise(resolve => { releaseSave = resolve; }); },
    resumeSave: () => { releaseSave?.(); saveGate = undefined; },
    saved: async () => JSON.parse(await localForageStorage.getItem('infinite-canvas:canvas_store') || '{}').state?.projects?.[0]?.title,
    theme: (dark: boolean) => { document.documentElement.classList.toggle('dark', dark); useThemeStore.setState({ theme: dark ? 'dark' : 'light' }); },
    canvas: () => showCanvas(true),
    sidebar: () => {
        useConfigStore.setState({ setupStatus: "skipped", isSetupOpen: false });
        showSidebar(true);
    },
    fullscreen: (value: boolean) => setFullscreen(value),
    actions: () => canvasActions,
} });
useCanvasStore.setState({ hydrated: true, projects: [{ id: 'ota-fixture', title: 'OTA 未落盘画布', createdAt: '', updatedAt: '', nodes: [], connections: [], chatSessions: [], activeChatId: null, backgroundMode: 'lines', showImageInfo: false, viewport: { x: 0, y: 0, k: 1 } }] });
function Workspace() {
    const { pathname } = useLocation();
    return <UserLayout><main className="h-full" data-workspace-path={pathname} /></UserLayout>;
}

function Fixture() {
    const [canvas, setCanvas] = useState(false); showCanvas = setCanvas;
    const [sidebar, setSidebar] = useState(false); showSidebar = setSidebar;
    const [slot, setSlot] = useState<HTMLDivElement | null>(null);
    const [scale, setScale] = useState(1);
    const [minimap, setMinimap] = useState(false);
    const dark = useThemeStore(state => state.theme) === 'dark', theme = canvasThemes[dark ? 'dark' : 'light'];
    const mark = (action: string) => () => { canvasActions.push(action); };
    const noop = () => {};
    if (sidebar) return (
        <ConfigProvider theme={getAntThemeConfig(dark)}><App>
            <QueryClientProvider client={queryClient}>
                <MemoryRouter initialEntries={["/assets"]}><Workspace /></MemoryRouter>
            </QueryClientProvider>
        </App></ConfigProvider>
    );
    return <ConfigProvider theme={getAntThemeConfig(dark)}><App>{canvas ? <main className="relative flex h-screen flex-col overflow-hidden" style={{ background: theme.canvas.background, color: theme.node.text }}>
        <DesktopTitlebar canvas canvasControlsRef={setSlot} />
        <CanvasTitlebarSlot.Provider value={slot}>
            <CanvasTopBar title="很长的创作项目标题用来检查缩窄后能否正常截断并始终保留窗口控制按钮" titleDraft="" isTitleEditing={false} onTitleDraftChange={noop}
                onStartTitleEditing={mark('rename')} onFinishTitleEditing={noop} onCancelTitleEditing={noop} onHome={noop} onProjects={noop} onCreateProject={noop}
                onDeleteProject={noop} onExportProject={noop} onOpenPlugins={mark('plugins')} agentOpen={false}
                compactAgentStatus={{ connected: false, enabled: false, activity: '' }} onToggleAgent={mark('agent')}
            />
        </CanvasTitlebarSlot.Provider>
        <section data-canvas-fixture-workspace className="relative min-h-0 flex-1 overflow-hidden">
            <p data-update-outside className="absolute left-8 top-16">画布工作区</p>
            <CanvasToolbar selectedCount={2} canvasTool="select" canUndo canRedo canArrange backgroundMode="lines" showImageInfo={false}
                onAddText={mark('node:text')} onAddImage={noop} onAddVideo={noop} onAddAudio={noop} onAddConfig={noop} onAddGroup={noop}
                onAddExtensionNode={noop} onAddTemplate={noop} onUndo={mark('undo')} onRedo={noop} onUpload={noop} onDelete={noop}
                onClear={mark('clear')} onArrange={mark('arrange')} onFocusSelected={noop} onCanvasToolChange={noop}
                onBackgroundModeChange={noop} onShowImageInfoChange={noop} />
            {minimap && <Minimap nodes={[]} viewport={{ x: 0, y: 0, k: scale }} viewportSize={{ width: 800, height: 600 }} onViewportChange={mark('minimap')} />}
            <CanvasZoomControls scale={scale} onScaleChange={setScale} onReset={() => setScale(1)}
                isMiniMapOpen={minimap} onToggleMiniMap={() => setMinimap(value => !value)} />
        </section>
    </main> : <div className="flex min-h-screen flex-col bg-background p-8 text-foreground">
        <h1 className="text-xl font-medium">OneYes Canvas</h1>
        <p className="mt-2 text-sm text-muted-foreground">更新在后台准备，继续完成手头的创作。</p>
        <div className="mt-auto w-[184px]"><DesktopUpdate variant="sidebar" /></div>
    </div>}</App></ConfigProvider>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
