import { nanoid } from "nanoid";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { localForageStorage } from "@/lib/localforage-storage";

export const allAssetFolders = "all";
export const unfiledAssets = "unfiled";

type AssetFolder = { id: string; name: string };
type AssetFoldersState = {
    hydrated: boolean;
    folders: AssetFolder[];
    assignments: Record<string, string>;
    saveFolder: (name: string, id?: string) => string | undefined;
    removeFolder: (id: string) => void;
    moveAssets: (ids: readonly string[], folderId: string) => void;
};

export const useAssetFoldersStore = create<AssetFoldersState>()(
    persist(
        (set, get) => ({
            hydrated: false,
            folders: [],
            assignments: {},
            saveFolder: (value, id) => {
                const name = value.trim();
                const { folders } = get();
                if (!name || folders.some(folder => folder.id !== id && folder.name.toLowerCase() === name.toLowerCase())) return;
                if (id) {
                    if (!folders.some(folder => folder.id === id)) return;
                    set({ folders: folders.map(folder => folder.id === id ? { id, name } : folder) });
                    return id;
                }
                const folder = { id: nanoid(), name };
                set({ folders: [...folders, folder] });
                return folder.id;
            },
            removeFolder: id => {
                const { folders, assignments } = get();
                set({
                    folders: folders.filter(folder => folder.id !== id),
                    assignments: Object.fromEntries(Object.entries(assignments).filter(([, folderId]) => folderId !== id)),
                });
            },
            moveAssets: (ids, folderId) => {
                if (!ids.length) return;
                const { folders, assignments } = get();
                if (folderId !== unfiledAssets && !folders.some(folder => folder.id === folderId)) return;
                if (folderId === unfiledAssets) {
                    if (!ids.some(id => Object.hasOwn(assignments, id))) return;
                    const next = { ...assignments };
                    for (const id of ids) delete next[id];
                    set({ assignments: next });
                } else {
                    set({ assignments: { ...assignments, ...Object.fromEntries(ids.map(id => [id, folderId])) } });
                }
            },
        }),
        {
            name: "infinite-canvas:asset_folders",
            storage: createJSONStorage(() => localForageStorage),
            partialize: ({ folders, assignments }) => ({ folders, assignments }),
            merge: (persisted, current) => ({ ...current, ...(persisted as Pick<AssetFoldersState, "folders" | "assignments"> | undefined), hydrated: true }),
        },
    ),
);

export function assetInFolder(id: string, folderId: string, assignments: Record<string, string>) {
    if (folderId === allAssetFolders) return true;
    const assignment = Object.hasOwn(assignments, id) ? assignments[id] : unfiledAssets;
    return assignment === folderId;
}
