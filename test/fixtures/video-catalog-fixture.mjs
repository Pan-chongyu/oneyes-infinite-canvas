import previous from './video-catalog-public.json' with { type: 'json' };
import deployed from './video-catalog-auto-sync.json' with { type: 'json' };

/** @template T @param {T[]} data */
export function videoFeed(data = /** @type {T[]} */ (/** @type {unknown} */ (deployed.data)), now = Date.now()) {
    const generated_at = new Date(now).toISOString();
    return { schema_version: 1, generated_at, refresh_after_seconds: 300, check: { stale: false, checked_at: generated_at }, data: structuredClone(data) };
}

export function availableVideo(id, patch = {}) {
    return { id, request_ids: [id], model_name: id, model_info: '720p 5s ¥1/条',
        status: 'active', new_tasks_enabled: true, stale: false, price_stale: false, parameters_stale: false,
        has_price: true, prices: [{ amount_cny: '1', unit: 'per_generation' }], ...patch };
}

// Synthetic rows for fixed containers. Deliberately keep the authorized request
// alias different from today's display price to catch accidental ID rewriting.
export function fixedVideoRows() {
    const parameters = {
        resolutions: { '1080p': { durations: Array.from({ length: 27 }, (_, i) => i + 4) } },
        default_resolution: '1080p', default_duration: 5, default_aspect_ratio: '16:9',
        aspect_ratios: ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'],
        reference_modes: ['multi_reference'], reference_input_types: ['https_url', 'file_upload'],
        reference_limits: { images: 10, videos: 5, audios: 3, total: 18 },
        reference_file_max_bytes: { image: 62914560, video: 62914560, audio: 62914560 },
        reference_image_formats: ['jpeg', 'png', 'webp', 'gif'], reference_image_min_width: 300,
        reference_image_min_height: 300, reference_image_min_aspect_ratio: 0.4,
        reference_video_formats: ['mp4', 'mov'], reference_video_min_seconds: 2, reference_video_total_max_seconds: 30,
        reference_audio_formats: ['mp3', 'wav', 'm4a', 'aac'], reference_audio_min_seconds: 2, reference_audio_total_max_seconds: 30,
        output_formats: ['mp4'], generate_audio: true, audio_toggle_supported: false, first_frame_supported: false, last_frame_supported: false,
    };
    const id = 'magi-2-1080p', alias = id + ' [1080p 4-30s ¥5.28/条]';
    return [
        availableVideo(id, { parameters, request_ids: [id, alias], recommended_request_id: alias,
            model_info: '1080p 4-30s ¥4.84/条', prices: [{ amount_cny: '4.84', unit: 'per_generation' }] }),
        availableVideo('fixture-fixed-frames', { parameters: { ...parameters, reference_modes: ['frames'],
            first_frame_supported: true, last_frame_supported: true, reference_limits: { images: 2, videos: 0, audios: 0, total: 2 } } }),
        availableVideo('fixture-fixed-extension', { parameters: { ...parameters, reference_modes: ['multi_reference', 'frames'],
            first_frame_supported: true, last_frame_supported: true, extend_video_supported: true,
            extend_video_min_seconds: 2, extend_video_max_seconds: 600 } }),
    ];
}

// The older protocol/UI fixtures exercise now-retired adapters with synthetic
// availability. Release eligibility is covered separately with the live snapshot.
export function historicalProtocolFeed(includeRetired = false) {
    return videoFeed(previous.data.filter(row => includeRetired || row.status === 'active').map(row => ({
        ...row, status: 'active', new_tasks_enabled: true, price_stale: false, parameters_stale: false,
        has_price: true, prices: [{ amount_cny: '1', unit: 'per_generation' }],
    })));
}
