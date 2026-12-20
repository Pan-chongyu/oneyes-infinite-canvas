import { saveAs } from "file-saver";
import { validateAssetExport, validateCanvasExport, type AssetExportItem } from "@/lib/import-validation";
import { validateZipEntryName } from "@/lib/zip";
import { imageOriginals, mediaOriginals } from "./desktop-library";
import { getImageBlob, invalidateImportedImage } from "./image-storage";
import { getMediaBlob, invalidateImportedMedia } from "./file-storage";
import { importPackageFiles } from "./import-package-files";

type Reference = { store: "image" | "media"; key: string };
type Original = { ref: Reference & { digest: string }; size: number; type: string };
type Entry = { name: string; size: number; ref?: Original["ref"] };
export type PackageFile = { name: string; data: Original | Blob | string };
export type ArchiveBridge = {
    call(op: "metadata", ref: Reference): Promise<{ size: number; type: string; digest: string } | null>;
    call(op: "begin", input: { mode: "read" | "write" }): Promise<string>;
    call(op: "inspect", input: { id: string; manifest: string }): Promise<{ json: string; entries: [string, number][] }>;
    call(op: "commit", input: { id: string; files: AssetExportItem[] }): Promise<boolean>;
    call(op: "save", input: { id: string; filename: string; entries: Entry[] }): Promise<boolean>;
    call(op: "release", input: { id: string }): Promise<void>;
};

const desktop = () => typeof window !== "undefined" ? window.oneYesDesktop?.archives : undefined;
const originals = (key: string) => key.startsWith("image:") ? imageOriginals : mediaOriginals;

export async function packageOriginal(key: string): Promise<Blob | Original | null> {
    const native = desktop();
    const image = key.startsWith("image:");
    const lookup = async () => {
        if (!native) return;
        const ref: Reference = { store: image ? "image" : "media", key };
        const item = await originals(key).ordered(key, () => native.call("metadata", ref));
        if (item) return { ref: { ...ref, digest: item.digest }, type: item.type, size: item.size };
    };
    const original = await lookup();
    if (original) return original;
    // The existing reader adopts legacy IndexedDB files without deleting them.
    const blob = await (image ? getImageBlob(key) : getMediaBlob(key));
    return blob && (await lookup() ?? blob);
}

async function upload(id: string, index: number, data: Blob, signal?: AbortSignal) {
    const res = await fetch(`oneyes-canvas://app/archives/${id}/${index}`, { method: "PUT", body: data, signal });
    if (!res.ok) throw Error("无法准备文件包，请检查本机可用空间");
}

export async function savePackage(filename: string, files: PackageFile[], signal?: AbortSignal) {
    const native = desktop();
    signal?.throwIfAborted();
    if (!native) {
        const { createZip } = await import("@/lib/zip");
        const zip = await createZip(files.map(({ name, data }) => {
            if (typeof data !== "string" && !(data instanceof Blob)) throw Error("本机原件暂不可用");
            return { name, data };
        }));
        signal?.throwIfAborted();
        saveAs(zip, filename);
        return true;
    }
    const id = await native.call("begin", { mode: "write" });
    const abort = () => { void native.call("release", { id }).catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
        const entries: Entry[] = [];
        for (const [index, { name, data }] of files.entries()) {
            signal?.throwIfAborted();
            validateZipEntryName(name);
            if (typeof data !== "string" && "ref" in data) entries.push({ name, size: data.size, ref: data.ref });
            else {
                const blob = typeof data === "string" ? new Blob([data]) : data;
                await upload(id, index, blob, signal);
                entries.push({ name, size: blob.size });
            }
        }
        signal?.throwIfAborted();
        return await native.call("save", { id, filename, entries });
    } finally {
        signal?.removeEventListener("abort", abort);
        await native.call("release", { id });
    }
}

async function loadPackage(file: File, manifest: "projects.json" | "assets.json") {
    const validate = manifest === "projects.json" ? validateCanvasExport : validateAssetExport;
    const filesOf = (data: Awaited<ReturnType<typeof validate>>) =>
        data.version === 3 ? data.projects.flatMap(item => item.files) : data.files;
    const native = desktop();
    if (!native) {
        const { readZip } = await import("@/lib/zip");
        const zip = await readZip(file);
        const json = zip.get(manifest);
        if (!json) throw Error("缺少文件清单");
        const data = await validate(JSON.parse(await json.text()), zip);
        await importPackageFiles(filesOf(data), zip);
        return data;
    }
    const id = await native.call("begin", { mode: "read" });
    try {
        await upload(id, 0, file);
        const { json, entries } = await native.call("inspect", { id, manifest });
        const zip = new Map(entries.map(([name, size]) => [name, { size, native: true as const }]));
        const data = await validate(JSON.parse(json), zip);
        const files = filesOf(data).map(({ storageKey, path, bytes, mimeType }) => ({ storageKey, path, bytes, mimeType }));
        const keys = [...new Set(files.map(item => item.storageKey))].sort();
        // Acquire in a stable order before atomically publishing the verified originals.
        const commit = async (index: number): Promise<void> => {
            if (index < keys.length) return originals(keys[index]).ordered(keys[index], () => commit(index + 1));
            await native.call("commit", { id, files });
            for (const key of keys) {
                if (key.startsWith("image:")) await invalidateImportedImage(key);
                else invalidateImportedMedia(key);
            }
        };
        await commit(0);
        return data;
    } finally { await native.call("release", { id }); }
}

export async function readProjectPackage(file: File) {
    const data = await loadPackage(file, "projects.json");
    if (data.version !== 3) throw Error("画布导出文件格式无效");
    return data.projects;
}

export async function readAssetPackage(file: File) {
    const data = await loadPackage(file, "assets.json");
    if (data.version !== 1) throw Error("素材导出文件格式无效");
    return data.assets;
}
