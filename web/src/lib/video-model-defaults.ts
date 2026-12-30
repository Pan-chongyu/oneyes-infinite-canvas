import type { AiConfig } from '@/stores/use-config-store';
import { VIDEO_SECONDS_MIN } from './media-size';
import { getVideoModelInfo, videoReferenceTasks } from './video-model-info';

export type VideoAdvancedOptions = Pick<AiConfig, 'videoOutputFormat' | 'videoReferenceTask' | 'videoFrameRole'>;
export type VideoModelDefaults = Pick<AiConfig, 'vquality' | 'size' | 'videoSeconds' | 'videoMode' | 'videoGenerateAudio' | 'videoWatermark'> & VideoAdvancedOptions;

export function videoAdvancedOptions(config: VideoAdvancedOptions): VideoAdvancedOptions {
    return { ...(config.videoOutputFormat && { videoOutputFormat: config.videoOutputFormat }),
        ...(config.videoReferenceTask && { videoReferenceTask: config.videoReferenceTask }),
        ...(config.videoFrameRole && { videoFrameRole: config.videoFrameRole }) };
}

/** Applied on explicit selection only; never a fallback for a rejected paid request. */
export function minimumVideoModelDefaults(config: AiConfig, model: string): VideoModelDefaults {
    const info = getVideoModelInfo(config, model);
    const tasks = videoReferenceTasks(info);
    const resolutions = info?.resolutions || [/^minimax-h/i.test(model.split('::').at(-1) || '') ? '768' : '480'];
    const rank = (value: string) => parseFloat(value) * (/k$/i.test(value) ? 1000 : 1);
    const durations = info?.duration.values?.filter(value => value > 0);
    return {
        vquality: info?.parameters ? info.defaultResolution : [...resolutions].sort((a, b) => rank(a) - rank(b))[0],
        videoSeconds: String(info?.parameters ? info.defaultSeconds : durations?.length ? Math.min(...durations) : Math.max(1, info?.duration.min ?? VIDEO_SECONDS_MIN)),
        size: info?.parameters?.default_aspect_ratio?.replace(/^adaptive$/, 'auto') || (!info || !info.ratios.length || info.ratios.includes('auto') && !info.parameters?.adaptive_requires_image ? 'auto' : info.ratios.includes('16:9') ? '16:9' : info.ratios[0]),
        videoMode: info?.parameters?.reference_modes ? info.modes[0] : !info || info.modes.includes('frames') ? 'frames' : 'reference',
        videoGenerateAudio: info?.audio === 'required' ? 'true' : 'false',
        videoWatermark: 'false',
        ...(info?.parameters?.output_formats && { videoOutputFormat: info.parameters.output_formats[0] }),
        ...(tasks && { videoReferenceTask: tasks[0] }),
        ...(info?.parameters?.tail_frame_without_first && { videoFrameRole: 'first' }),
    };
}

export function videoModelDefaults(config: AiConfig, model: string): VideoModelDefaults {
    // Clear hidden choices inherited through a spread of the previous model, in
    // both the workbench and node defaults. Only restore this model's own choice.
    return {
        ...(config.videoReferenceTask !== undefined && { videoReferenceTask: undefined }),
        ...(config.videoFrameRole !== undefined && { videoFrameRole: undefined }),
        ...(config.videoOutputFormat !== undefined && { videoOutputFormat: undefined }),
        ...minimumVideoModelDefaults(config, model), ...config.videoModelDefaults?.[videoModelDefaultsKey(config, model)],
    };
}

export function videoModelDefaultsKey(config: AiConfig, model: string) {
    const info = getVideoModelInfo(config, model);
    return info ? model.slice(0, model.includes('::') ? model.indexOf('::') + 2 : 0) + info.id : model;
}

export function videoModelNodePatch(config: AiConfig, model: string) {
    const defaults = videoModelDefaults(config, model);
    return { model, vquality: defaults.vquality, size: defaults.size, seconds: defaults.videoSeconds,
        videoMode: defaults.videoMode, generateAudio: defaults.videoGenerateAudio, watermark: defaults.videoWatermark, ...videoAdvancedOptions(defaults) };
}
