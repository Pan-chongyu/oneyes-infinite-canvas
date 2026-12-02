import { Select } from "antd";
import { FolderClosed } from "lucide-react";
import { useTranslation } from "react-i18next";

import { allAssetFolders, unfiledAssets, useAssetFoldersStore } from "@/stores/use-asset-folders-store";

export function AssetFolderSelect({ value, onChange, destination = false, size, className }: {
    value: string;
    onChange: (value: string) => void;
    destination?: boolean;
    size?: "small";
    className?: string;
}) {
    const { t } = useTranslation();
    const folders = useAssetFoldersStore(state => state.folders);
    const hydrated = useAssetFoldersStore(state => state.hydrated);
    const options = [
        ...(destination ? [] : [{ value: allAssetFolders, label: t("assets.folders.all") }]),
        { value: unfiledAssets, label: t("assets.folders.unfiled") },
        ...folders.map(folder => ({ value: folder.id, label: folder.name })),
    ];
    return (
        <Select
            className={className}
            size={size}
            aria-label={t(destination ? "assets.folders.destination" : "assets.folders.filter")}
            prefix={<FolderClosed size={14} className="text-muted-foreground" aria-hidden />}
            disabled={!hydrated}
            value={value}
            onChange={onChange}
            options={options}
        />
    );
}
