import { lazy, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App, ConfigProvider } from "antd";
import zhCN from "antd/es/locale/zh_CN";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import "@/i18n";
import "antd/dist/reset.css";
import "@/styles/globals.css";

import { AssetPickerModal } from "@/components/canvas/asset-picker-modal";
import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { getAntThemeConfig } from "@/lib/app-theme";
import { localForageStorage } from "@/lib/localforage-storage";
import { queryClient } from "@/lib/query-client";
import { uploadImage } from "@/services/image-storage";
import { cropImage, splitImage } from "@/lib/canvas/canvas-image-data";
import { prepareReferenceFiles } from "@/services/api/image-references";
import { processLocalAi } from "@/services/creator-ai";
import { nativeStudioImages } from "@/services/creator-media";
import { readProjectPackage } from "@/services/desktop-archives";
import { ConfigLocalStorage } from "@/components/layout/config-local-storage";
import { imageOriginals, mediaOriginals, nativeImagePreview, nativeImageSize } from "@/services/desktop-library";
import { readSavedCanvasProjects } from "@/stores/canvas/use-canvas-store";
import AssetsPage from "@/pages/assets";
import CanvasPage from "@/pages/canvas";
import { flushCanvasStorage, useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useAssetFoldersStore } from "@/stores/use-asset-folders-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { CanvasNodeType, type CanvasNodeData } from "@/types/canvas";

registerBuiltinNodes();
const CanvasProject = lazy(() => import("@/pages/canvas/project"));
await Promise.all([useCanvasStore.persist.rehydrate(), useAssetStore.persist.rehydrate(), useAssetFoldersStore.persist.rehydrate()]);

const canvasKey = "infinite-canvas:canvas_store";
const assetKey = "infinite-canvas:asset_store";
const foldersKey = "infinite-canvas:asset_folders";
if (!window.oneYesDesktop?.workspace && !useCanvasStore.getState().projects.length) {
    const canvas = document.createElement("canvas");
    canvas.width = 48;
    canvas.height = 24;
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#bb6556";
    context.fillRect(0, 0, 48, 24);
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!)));
    const image = await uploadImage(blob);
    const { addAsset } = useAssetStore.getState();
    addAsset({ kind: "text", title: "街道镜头提示词", coverUrl: "", tags: [], data: { content: "远景，然后缓慢推近" } });
    addAsset({ kind: "image", title: "街道构图", coverUrl: image.url, tags: [], data: { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType } });
    addAsset({ kind: "text", title: "品牌旁白", coverUrl: "", tags: [], data: { content: "配音草稿" } });

    const projectId = useCanvasStore.getState().createProject("街道分镜");
    const node = (type: CanvasNodeType, id: string, metadata?: CanvasNodeData["metadata"]): CanvasNodeData => ({
        id, title: id, type, position: { x: 5, y: 10 }, width: 240, height: 160, metadata,
    });
    useCanvasStore.getState().updateProject(projectId, {
        nodes: [
            node(CanvasNodeType.Group, "group"),
            node(CanvasNodeType.Image, "image", { status: "loading", imageTaskId: "original-image-job", groupId: "group", images: [
                { id: "important", status: "success", content: image.url, storageKey: image.storageKey, naturalWidth: 48, naturalHeight: 24, bytes: image.bytes, mimeType: image.mimeType },
                { id: "in-flight", status: "loading", imageTaskId: "original-batch-job", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "" },
            ], primaryImageId: "important" }),
            node(CanvasNodeType.Config, "config", { composerContent: "参考 @[node:image]", model: "selected::image", references: [image.storageKey] }),
            node(CanvasNodeType.Video, "video", { status: "loading", videoTaskId: "original-receipt", videoJobKey: "original-video-job", videoTaskProvider: "openai" }),
        ],
        connections: [{ id: "link", fromNodeId: "image", toNodeId: "config" }],
        viewport: { x: 25, y: 40, k: 1.4 },
    });
    await flushCanvasStorage();
}

let failNextCanvasWrite = false;
const setItem = localForageStorage.setItem;
localForageStorage.setItem = (name, value) => {
    if (name === canvasKey && failNextCanvasWrite) {
        failNextCanvasWrite = false;
        return Promise.reject(new Error("test disk write failure"));
    }
    return setItem(name, value);
};

Object.assign(window, { libraryTest: {
    hydrated: () => useCanvasStore.getState().hydrated,
    failed: () => useCanvasStore.getState().loadError,
    flush: flushCanvasStorage,
    durable: readSavedCanvasProjects,
    async importTestZip(encoded: string) {
        const file = new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], "画布.zip");
        return (await readProjectPackage(file)).length;
    },
    async studio() {
        const storageKey = "image:isolated-preview";
        const canvas = new OffscreenCanvas(171, 81);
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#db7331";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await imageOriginals.setItem(storageKey, await canvas.convertToBlob());
        const node: CanvasNodeData = {
            id: "one", title: "分镜", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 50, height: 30,
            metadata: { storageKey: "image:unused", images: [{ id: "main", storageKey, status: "success" }], primaryImageId: "main" },
        };
        const sizes = [];
        try {
            for (const tool of ["board", "compose", "color", "cutout"] as const) {
                const results = await nativeStudioImages(tool, [node], {}, new AbortController().signal, () => {});
                if (!results) throw Error("Native operation did not return an image");
                const image = await createImageBitmap(results[0].blob);
                sizes.push([tool, image.width, image.height]);
                image.close();
            }
            return sizes;
        } finally { await imageOriginals.removeItem(storageKey); }
    },
    async seedLegacyFiles() {
        const state = useCanvasStore.getState();
        const id = state.projects[0].id;
        const nodes = state.projects[0].nodes.map(node => node.id !== "config" ? node : {
            ...node, metadata: { ...node.metadata, references: [...node.metadata!.references!, "audio:test", "video:test"] },
        });
        await mediaOriginals.setItem("audio:test", new Blob(["synthetic-audio"], { type: "audio/wav" }));
        await mediaOriginals.setItem("video:test", new Blob(["synthetic-video"], { type: "video/mp4" }));
        await mediaOriginals.setItem("file:replaced", new Blob(["old"], { type: "application/octet-stream" }));
        state.updateProject(id, { nodes });
        state.createProject("第二张画布");
        await flushCanvasStorage();
    },
    renameFirst() {
        const state = useCanvasStore.getState();
        state.renameProject(state.projects[0].id, "退出前最后修改");
    },
    async changeFirst() {
        const state = useCanvasStore.getState();
        state.renameProject(state.projects[0].id, "更新后的画布");
        await flushCanvasStorage();
    },
    async enhancePhoto(action: "guided" | "mismatch" | "cancel") {
        const original = new OffscreenCanvas(215, 37);
        const ctx = original.getContext("2d")!;
        ctx.fillStyle = "#da8130";
        ctx.fillRect(8, 0, 207, 37);
        const guide = new OffscreenCanvas(action === "mismatch" ? 74 : 430, 74);
        guide.getContext("2d")!.drawImage(original, 0, 0, guide.width, guide.height);
        const controller = new AbortController();
        const stages: string[] = [];
        try {
            const [file] = await processLocalAi("superResolution", await original.convertToBlob(), controller.signal, state => {
                stages.push(state.stage);
                if (action === "cancel") controller.abort();
            }, { scale: 2, detail: "texture", guide: await guide.convertToBlob() });
            const image = await createImageBitmap(file.blob);
            try { return { width: image.width, height: image.height, type: file.blob.type, stages }; }
            finally { image.close(); }
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
            if (error instanceof Error && error.message.includes("画幅与原图不一致")) return "mismatch";
            throw error;
        }
    },
    async editRoundTrip() {
        const key = "image:isolated-preview";
        const canvas = new OffscreenCanvas(17, 11);
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "rgba(240,50,100,0.5)";
        ctx.fillRect(0, 0, 17, 11);
        const original = await canvas.convertToBlob();
        await imageOriginals.setItem(key, original);
        try {
            const crop = await cropImage("unused", { x: 0.23, y: 0.2, width: 0.5, height: 0.4 }, key);
            const grid = await splitImage("unused", { rows: 2, columns: 2, verticalLines: [0.25], horizontalLines: [0.5] }, key);
            const results = [];
            for (const part of [crop, ...grid.map(piece => piece.input)]) {
                if (!(part instanceof Blob)) throw Error("Expected a native image");
                const size = await nativeImageSize(part);
                const bitmap = await createImageBitmap(part);
                try {
                    if (size?.width !== bitmap.width || size.height !== bitmap.height) throw Error("Unexpected edit dimensions");
                    ctx.clearRect(0, 0, 17, 11);
                    ctx.drawImage(bitmap, 0, 0);
                    results.push([bitmap.width, bitmap.height, ctx.getImageData(0, 0, 1, 1).data[3]]);
                } finally { bitmap.close(); }
            }
            const refs = [{ id: "first", storageKey: key, name: "same.jpg", type: "image/jpeg", dataUrl: "" },
                { id: "second", storageKey: key, name: "same.jpg", type: "image/jpeg", dataUrl: "" }];
            const checked = new OffscreenCanvas(3, 2);
            checked.getContext("2d")!.drawImage(canvas, 0, 0, 3, 2);
            const small = await checked.convertToBlob();
            const files = await prepareReferenceFiles(refs, undefined, undefined, new Map([["image:second", new File([small], "checked.png")]]));
            const [png] = await prepareReferenceFiles([refs[0]], undefined, "png");
            const names = [];
            for (const file of [...files, png]) {
                const bitmap = await createImageBitmap(file);
                try { names.push([file.name, file.type, bitmap.width, bitmap.height]); } finally { bitmap.close(); }
            }
            const controller = new AbortController();
            const pending = prepareReferenceFiles(refs, controller.signal);
            controller.abort();
            const cancelled = await pending.then(() => false, error => error.name === "AbortError");
            return { results, names, cancelled, order: grid.map(piece => [piece.row, piece.column]) };
        } finally { await imageOriginals.removeItem(key); }
    },
    async previewRoundTrip() {
        const key = "image:isolated-preview";
        const canvas = document.createElement("canvas");
        canvas.width = 960;
        canvas.height = 480;
        canvas.getContext("2d")!.fillRect(0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!)));
        const size = await nativeImageSize(blob);
        await imageOriginals.setItem(key, blob);
        try {
            const preview = await nativeImagePreview(key);
            if (!preview || !size) throw Error("Desktop preview unavailable");
            const bitmap = await createImageBitmap(preview);
            try { return [size.width, size.height, bitmap.width, bitmap.height, preview.type]; }
            finally { bitmap.close(); }
        } finally { await imageOriginals.removeItem(key); }
    },
    async imageInfo() {
        const key = useCanvasStore.getState().projects.at(-1)?.nodes.find(n => n.id === "image")?.metadata?.images?.[0].storageKey;
        if (!key) throw Error("No image key");
        const before = await imageOriginals.getItem(key);
        if (!before) throw Error("No image");
        const bitmap = await createImageBitmap(before);
        return [bitmap.width, bitmap.height, before.size, before.type, key];
    },
    async verifyOriginal(key: string) {
        const broken = new Blob(["broken"], { type: "image/png" });
        const saved = await uploadImage(broken, { storageKey: key });
        if (saved.width !== 48 || saved.height !== 24) return false;
        try { await uploadImage(broken, { storageKey: "image:invalid" }); }
        catch { return (await imageOriginals.getItem("image:invalid")) === null; }
        return false;
    },
    async replace() {
        await mediaOriginals.setItem("file:replaced", new Blob(["new"], { type: "application/octet-stream" }));
        await mediaOriginals.removeItem("video:test");
    },
    async readMedia(key: string) {
        const value = await mediaOriginals.getItem(key);
        return value ? [await value.text(), value.type] : null;
    },
    projects: () => useCanvasStore.getState().projects,
    openUpscaleExample: async () => {
        const id = useCanvasStore.getState().createProject("超分测试");
        const image = new OffscreenCanvas(48, 24);
        image.getContext("2d")!.fillRect(0, 0, 48, 24);
        const file = await uploadImage(await image.convertToBlob());
        const node: CanvasNodeData = { id: "upscale-input", type: CanvasNodeType.Image, title: "原图", position: { x: 180, y: 175 }, width: 300, height: 150,
            metadata: { status: "success", content: file.url, storageKey: file.storageKey, naturalWidth: file.width, naturalHeight: file.height, mimeType: file.mimeType } };
        useCanvasStore.getState().updateProject(id, { nodes: [node], connections: [], viewport: { x: 0, y: 0, k: 1 } });
        await flushCanvasStorage();
        return id;
    },
    assets: () => useAssetStore.getState().assets,
    folders: () => useAssetFoldersStore.getState().folders,
    assignments: () => useAssetFoldersStore.getState().assignments,
    failCopy: () => { failNextCanvasWrite = true; },
    saved: async () => {
        const [assets, folders, projects] = await Promise.all(
            [assetKey, foldersKey, canvasKey].map(async key => JSON.parse(await localForageStorage.getItem(key) || "{}").state),
        );
        return { assets, folders, projects };
    },
} });

function Fixture() {
    const [dark, setDark] = useState(false);
    const [picker, setPicker] = useState(false);
    const [inserted, setInserted] = useState("");
    const navigate = useNavigate();
    const theme = getAntThemeConfig(dark);
    Object.assign(window, { showLibrary: navigate, libraryTheme: setDark, showAssetPicker: () => setPicker(true) });
    useEffect(() => { document.documentElement.classList.toggle("dark", dark); }, [dark]);
    return <ConfigProvider locale={zhCN} theme={{ ...theme, token: { ...theme.token, motion: false } }}><App>
        <div className="h-dvh"><QueryClientProvider client={queryClient}><Suspense fallback={null}><Routes>
            <Route path="/assets" element={<AssetsPage />} />
            <Route path="/storage" element={<main className="mx-auto max-w-5xl p-6"><ConfigLocalStorage active /></main>} />
            <Route path="/canvas" element={<CanvasPage />} />
            <Route path="/canvas/:id" element={<CanvasProject />} />
        </Routes></Suspense></QueryClientProvider></div>
        <AssetPickerModal open={picker} onClose={() => setPicker(false)} onInsert={asset => { setInserted(asset.title); setPicker(false); }} />
        <output hidden id="inserted-asset">{inserted}</output>
    </App></ConfigProvider>;
}

createRoot(document.getElementById("root")!).render(<MemoryRouter initialEntries={["/assets"]}><Fixture /></MemoryRouter>);
