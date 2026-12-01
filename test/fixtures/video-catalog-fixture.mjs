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

// The older protocol/UI fixtures exercise now-retired adapters with synthetic
// availability. Release eligibility is covered separately with the live snapshot.
export function historicalProtocolFeed(includeRetired = false) {
    return videoFeed(previous.data.filter(row => includeRetired || row.status === 'active').map(row => ({
        ...row, status: 'active', new_tasks_enabled: true, price_stale: false, parameters_stale: false,
        has_price: true, prices: [{ amount_cny: '1', unit: 'per_generation' }],
    })));
}
