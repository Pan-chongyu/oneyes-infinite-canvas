import { queryClient } from '@/lib/query-client';
import { createVideoCatalog, parseVideoCatalog, VIDEO_CATALOG_REFRESH_MS } from '../../../../desktop/video-catalog.mjs';

const queryKey = ['oneyes-video-model-metadata'];
export const cancelVideoCatalog = () => queryClient.cancelQueries({ queryKey });
export async function fetchVideoCatalog(force = false) {
    const cached = queryClient.getQueryState(queryKey);
    if (!force && cached?.status === 'error' && cached.fetchStatus === 'idle' && Date.now() - cached.errorUpdatedAt < VIDEO_CATALOG_REFRESH_MS) {
        throw Error('模型状态信息更新延迟');
    }
    return queryClient.fetchQuery({
        queryKey, staleTime: force ? 0 : VIDEO_CATALOG_REFRESH_MS,
        queryFn: async ({ signal }) => {
            const models = window.oneYesDesktop?.models;
            if (!models) return createVideoCatalog(fetch)(signal);
            if (!models.videoCatalog) throw Error('模型状态信息更新延迟');
            const id = crypto.randomUUID();
            const cancel = () => { void models.cancelVideoCatalog?.(id).catch(() => {}); };
            signal.addEventListener('abort', cancel, { once: true });
            try {
                const result = await models.videoCatalog(id);
                signal.throwIfAborted();
                if (result.error) throw Error('模型状态信息更新延迟');
                return parseVideoCatalog(result.data);
            } finally {
                signal.removeEventListener('abort', cancel);
            }
        },
    });
}
