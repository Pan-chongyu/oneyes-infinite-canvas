import type { AiConfig } from '@/stores/use-config-store';
import type { VideoCatalog } from '@/stores/use-video-catalog-store';
import { videoCatalogExpired, videoModelStatuses } from '../../../desktop/video-catalog.mjs';
import { currentVideoModelIds } from '@/services/api/model-catalog';
import { videoModelCatalog } from './video-model-catalog';

const nativeModels = new Set(['sora-2', 'sora-2-pro', 'seedance-2.5', 'grok-imagine-video', 'grok-imagine-video-1.5']);
const reviewedBridgeModels = new Set(videoModelCatalog.map(model => model.id));
export const supportsNativeVideoRequest = (name: string) => nativeModels.has(name);

function videoModelTarget(config: AiConfig, value: string) {
    const index = value.indexOf('::'), name = index < 0 ? value : value.slice(index + 2);
    const channel = index < 0 ? config.channels.find(channel => channel.models.some(model => model.name === name)) : config.channels.find(channel => channel.id === value.slice(0, index));
    const model = channel?.models.find(model => model.name === name);
    let oneYes = false;
    try { oneYes = ['https://oneyes.ai', 'https://api.oneyes.ai'].includes(new URL(channel?.baseUrl || config.baseUrl).origin); } catch { /* Custom model. */ }
    return { name, channel, model, oneYes: oneYes && !model?.script?.trim() && (channel?.apiFormat || config.apiFormat) === 'openai' };
}

export function videoModelMetadata(config: AiConfig, value: string, catalog?: VideoCatalog) {
    // Exact aliases only; a public feed cannot authorize or rewrite a request ID.
    const target = videoModelTarget(config, value);
    return target.oneYes ? catalog?.data.find(model => model.request_ids.includes(target.name)) : undefined;
}

export function isManagedVideoModel(config: AiConfig, value: string, catalog?: VideoCatalog) {
    const { name, oneYes, channel } = videoModelTarget(config, value);
    return oneYes && (!supportsNativeVideoRequest(name) || Boolean(videoModelMetadata(config, value, catalog)) ||
        (channel?.id === 'oneyes-minimax' || channel?.oneYes?.platform === 'grok') && name.startsWith('grok-imagine-video'));
}

export function videoModelState(config: AiConfig, value: string, catalog?: VideoCatalog) {
    const { name, channel, model, oneYes } = videoModelTarget(config, value);
    const metadata = videoModelMetadata(config, value, catalog);
    const managed = isManagedVideoModel(config, value, catalog);
    const status: keyof typeof videoModelStatuses = metadata?.status || (managed ? 'unknown' : 'active');
    const priceStale = metadata?.price_stale === true, parametersStale = metadata?.parameters_stale === true;
    const newTasksEnabled = metadata?.new_tasks_enabled;
    const code = status === 'retired' ? 'model_retired' : status === 'unavailable' ? 'model_unavailable' :
        newTasksEnabled === false ? 'model_paused' : parametersStale ? 'model_parameters_pending' :
        managed && (!metadata || !metadata.parameters && !reviewedBridgeModels.has(metadata.id)) ? 'model_parameters_pending' :
        managed && (status !== 'active' || newTasksEnabled !== true || metadata?.has_price !== true || !metadata.prices.length || priceStale) ? 'model_unavailable' : undefined;
    const disabled = model?.unavailable === true || Boolean(code) || oneYes && !currentVideoModelIds(channel)?.has(name);
    const label = status === 'retired' ? videoModelStatuses.retired : newTasksEnabled === false && status !== 'unavailable' ? '暂停新建' :
        disabled ? videoModelStatuses.unavailable : videoModelStatuses[status];
    const stale = managed && (!catalog || videoCatalogExpired(catalog) || metadata?.stale === true);
    return { status, label, disabled, code, stale, priceStale, parametersStale };
}
