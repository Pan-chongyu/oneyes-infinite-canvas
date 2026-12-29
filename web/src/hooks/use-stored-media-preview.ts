import { useEffect, useState } from "react";
import { resolveMediaUrl } from "@/services/file-storage";

// A URL is only valid for this renderer. Do not read every historical MP4 on opening the studio.
export function useStoredMediaPreview(source?: string, storageKey?: string, visible = true) {
    const [loaded, setLoaded] = useState<{ key: string; url: string }>();
    const needed = !source && storageKey && loaded?.key !== storageKey;
    useEffect(() => {
        if (!visible || !needed || !storageKey) return;
        let active = true;
        void resolveMediaUrl(storageKey).catch(() => "").then(url => {
            if (active) setLoaded({ key: storageKey, url });
        });
        return () => { active = false; };
    }, [visible, needed, storageKey]);
    return { url: source || (loaded && loaded.key === storageKey ? loaded.url : undefined), loading: Boolean(needed) };
}
