export {};
declare global {
    interface Window {
        oneYesDesktop?: {
            realtimeVoice?: import('./services/api/realtime-voice').RealtimeVoiceBridge;
            clipboard?: { read(): Promise<{ image?: Uint8Array; type?: string; text?: string; files?: Array<{ name: string; image: Uint8Array; type: string }> }>; writeImage(bytes: Uint8Array): Promise<void> };
            workspace?: import('./services/desktop-library').WorkspaceBridge;
            archives?: import('./services/desktop-archives').ArchiveBridge;
            imageExport?: { select(name: string, bytes: number): Promise<string | undefined>; release(token: string): Promise<void> };
            imageTasks?: import('./services/api/image-tasks').ImageTaskBridge;
            videoTasks?: {
                call(operation: 'list'): Promise<import('./services/video-recovery').VideoRecoveryJob[]>;
                call(operation: 'prepare' | 'adopt', args: Record<string, unknown>): Promise<string>;
                call(operation: 'retry', key: string): Promise<import('./services/video-recovery').VideoRecoveryJob[]>;
                call(operation: 'attachResult', receipt: { key: string; taskId: string; projectId: string; nodeId: string; sha256: string }): Promise<boolean>;
                call(operation: 'submissionError', args: { key: string; reason: string }): Promise<void>;
                subscribe(callback: (jobs: import('./services/video-recovery').VideoRecoveryJob[]) => void): () => void;
            };
            editor?: { open(key: string): Promise<void> };
            media?: {
                create(operation: 'analyze' | 'sample' | 'concat' | 'mix' | 'extract' | 'subtitles' | 'editAnalyze' | 'editRender' | 'imageSuperResolution' | 'videoSuperResolution' | 'inspectReference' | 'studioImage' | 'captureFrame', count: number, options: Record<string, unknown> | undefined): Promise<string>;
                source?(id: string, index: number, ref: { store: 'image' | 'media'; key: string }): Promise<boolean>;
                start(id: string): Promise<{ data?: Array<{ name: string; kind: 'image' | 'video' | 'audio' | 'text'; bytes: number; time?: number; width?: number; height?: number }>; error?: string }>;
                inspect?(id: string): Promise<{ kind?: 'video' | 'audio'; width?: number; height?: number; durationMs?: number }>;
                finish(id: string): Promise<{ data?: Array<{ name: string; kind: 'image' | 'video' | 'audio' | 'text'; bytes: number }>; error?: string }>;
                release(id: string): Promise<void>;
                subscribe(callback: (state: { id: string; stage: string; progress?: number }) => void): () => void;
            };
            diagnostics?: {
                report(input: { component: string; stage: string; operation?: string; diagnosis?: import("./services/diagnostics").Diagnosis; error_type?: string; reason?: string; code?: string; status?: number; stack?: string[] }): Promise<void>;
                recover(input: { component: string; stage: string; operation: string }): Promise<void>;
            };
            windowChrome?: {
                platform: string;
                theme(theme: 'light' | 'dark'): Promise<void>;
                fullscreen(): Promise<boolean>;
                subscribe(callback: (fullscreen: boolean) => void): () => void;
            };
            updates: {
                call(operation: 'state' | 'check' | 'install'): Promise<import('./stores/use-desktop-update-store').DesktopUpdateState>;
                subscribe(callback: (state: import('./stores/use-desktop-update-store').DesktopUpdateState) => void): () => void;
            };
            collaboration: {
                call(operation: 'state' | 'host' | 'join' | 'update' | 'snapshot' | 'activate' | 'detach' | 'presence' | 'find' | 'cancel-join' | 'remove-member' | 'reconnect' | 'profile',
                    args?: { name?: string; nickname?: string; invite?: string; data?: string; projectId?: string; memberId?: string; presence?: import('./stores/canvas/use-collaboration-store').CollaborationPresence }): Promise<import('./stores/canvas/use-collaboration-store').CollaborationState & { data?: string; admitted?: boolean }>;
                subscribe(callback: (event: { kind: 'state' | 'update' | 'removed' | 'presence' | 'error' | 'assets'; message?: string; data?: string; peers?: import('./stores/canvas/use-collaboration-store').CollaborationPeer[] } & import('./stores/canvas/use-collaboration-store').CollaborationState) => void): () => void;
            };
            models: { list(apiKey: string, details?: boolean): Promise<{ data?: (string | { id: string; reference_file_max_bytes?: unknown })[]; error?: string; status?: number; diagnosticForwarded?: boolean; disconnected?: boolean }>; videoCatalog?(id: string): Promise<{ data?: unknown; error?: string }>; cancelVideoCatalog?(id: string): Promise<void> };
            proxy: { test(config: import('./services/api/local-proxy').ProxySettings): Promise<{ data?: { status: number }; error?: string }> };
            agent: {
                call(operation: 'status' | 'setup' | 'restore'): Promise<{ data?: { configured: boolean; url?: string; token?: string }; error?: string }>;
                pluginOpen?(): Promise<{ mode: 'current' | 'new' | 'recent'; url?: string; token?: string; error?: string } | null>;
                onPluginOpen?(callback: () => void): () => void;
            };
            storage: { getItem(name: string): Promise<string | null>; setItem(name: string, value: string): Promise<void>; removeItem(name: string): Promise<void> };
            account: { call(operation: string, args?: Record<string, unknown>): Promise<{ data?: unknown; error?: string }> };
        };
    }
}
