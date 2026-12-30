export const videoModelStatuses = { active: '可用', retired: '已下架', unavailable: '暂不可用', unknown: '状态待确认' };

/** @typedef {{allowed_mime_types?: string[], min_width?: number, max_width?: number, min_height?: number, max_height?: number, min_aspect_ratio?: number, aspect_ratios?: string[], min_duration_seconds?: number, max_duration_seconds?: number}} ReferenceConstraints */

function parseReferenceConstraints(value, fail) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(kind => !['image', 'video', 'audio'].includes(kind))) fail();
    const fields = ['min_width', 'max_width', 'min_height', 'max_height', 'min_aspect_ratio', 'min_duration_seconds', 'max_duration_seconds'];
    /** @type {Partial<Record<'image'|'video'|'audio', ReferenceConstraints>>} */
    const result = {};
    for (const [kind, rule] of Object.entries(value)) {
        if (!rule || typeof rule !== 'object' || Array.isArray(rule)) fail();
        const mime = rule.allowed_mime_types;
        if (mime !== undefined && (!Array.isArray(mime) || !mime.length || mime.some(type => typeof type !== 'string' ||
            !new RegExp('^(?:' + kind + '/[a-z0-9][a-z0-9.+-]*|application/ogg)$').test(type)))) fail();
        const ratios = rule.aspect_ratios;
        if (ratios !== undefined && (!Array.isArray(ratios) || !ratios.length || ratios.some(ratio => typeof ratio !== 'string' || !/^[1-9]\d{0,6}:[1-9]\d{0,6}$/.test(ratio)))) fail();
        const bounds = Object.fromEntries(fields.flatMap(key => {
            const number = rule[key];
            if (number === undefined) return [];
            if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0 || !key.endsWith('seconds') && key !== 'min_aspect_ratio' && !Number.isSafeInteger(number)) fail();
            return [[key, number]];
        }));
        for (const key of ['width', 'height', 'duration_seconds']) {
            if (bounds['min_' + key] > bounds['max_' + key]) fail();
        }
        result[kind] = { ...bounds, ...(mime && { allowed_mime_types: [...new Set(mime)] }), ...(ratios && { aspect_ratios: [...new Set(ratios)] }) };
    }
    return result;
}

/** @typedef {{durations?: number[], duration_min?: number, duration_max?: number}} ResolutionParameters */
/** @typedef {{resolutions: Record<string, ResolutionParameters>, default_resolution: string, default_duration: number, aspect_ratios: string[], default_aspect_ratio?: string, prompt_min?: number, prompt_max?: number, reference_limits: {images: number, videos: number, audios: number, total?: number}, reference_file_max_bytes?: Partial<Record<'image'|'video'|'audio', number>>, reference_constraints?: Partial<Record<'image'|'video'|'audio', ReferenceConstraints>>, reference_input_types?: string[], reference_image_input_types?: string[], reference_modes?: string[], reference_image_processing?: string[], audio_requires_image?: boolean, cancel_supported?: boolean, duration_automatic?: boolean, duration_follows_input?: boolean, duration_is_estimate?: boolean, audio_requires_visual?: boolean, audio_toggle_supported?: boolean, generate_audio?: boolean, extend_video_supported?: boolean, extend_video_min_seconds?: number, extend_video_max_seconds?: number, adaptive_requires_image?: boolean, first_frame_supported?: boolean, last_frame_supported?: boolean, tail_frame_without_first?: boolean, prompt_required?: boolean, single_video_edit_duration_must_match?: boolean, source_video_max_url_chars?: number, reference_video_total_max_seconds?: number, reference_audio_total_max_seconds?: number, output_formats?: string[], reference_task_types?: string[], task_types?: string[]}} VideoParameters */
const expandedInputs = ['https_url', 'http_url', 'file_upload'];
const materialMime = {
    image: { png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' },
    video: { mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' },
    audio: { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'application/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac' },
};

/** Only the published, reviewed constraint schema may drive a new request. @returns {VideoParameters | undefined} */
export function parseVideoParameters(value) {
    if (value === undefined) return;
    const fail = () => { throw Error('模型参数信息更新延迟'); };
    const object = value => value && typeof value === 'object' && !Array.isArray(value);
    const integer = value => Number.isSafeInteger(value) && value >= 0;
    const strings = (value, valid) => Array.isArray(value) && value.length && value.every(valid) && new Set(value).size === value.length;
    if (!object(value) || !object(value.resolutions) || !Object.keys(value.resolutions).length) fail();
    const sourceOnly = Array.isArray(value.reference_modes) && value.reference_modes[0] === 'source_video';
    const expanded = Array.isArray(value.reference_input_types) && value.reference_input_types.includes('https_url');
    const resolutions = Object.fromEntries(Object.entries(value.resolutions).map(([key, entry]) => {
        if (!/^(?:[1-9]\d*p|[1-9]\d*k)$/.test(key) || !object(entry)) fail();
        if (strings(entry.durations, seconds => integer(seconds) && seconds > 0)) return [key, { durations: [...entry.durations].sort((a, b) => a - b) }];
        if (expanded && sourceOnly && integer(entry.duration_min) && entry.duration_min > 0 && integer(entry.duration_max) && entry.duration_max >= entry.duration_min) {
            return [key, { duration_min: entry.duration_min, duration_max: entry.duration_max }];
        }
        fail();
    }));
    const selected = resolutions[value.default_resolution];
    const defaultDurationValid = selected && (value.default_duration === -1 && expanded && value.duration_automatic === true ||
        (selected.durations ? selected.durations.includes(value.default_duration) :
            integer(value.default_duration) && selected.duration_min <= value.default_duration && selected.duration_max >= value.default_duration));
    if (!defaultDurationValid ||
        !(strings(value.aspect_ratios, ratio => typeof ratio === 'string' && /^(?:auto|adaptive|[1-9]\d*:[1-9]\d*)$/.test(ratio)) || sourceOnly && Array.isArray(value.aspect_ratios) && !value.aspect_ratios.length) ||
        value.default_aspect_ratio !== undefined && !value.aspect_ratios.includes(value.default_aspect_ratio) ||
        !(integer(value.prompt_max) && value.prompt_max > 0 || expanded && value.prompt_max === undefined) || !object(value.reference_limits) ||
        !['images', 'videos', 'audios'].every(key => integer(value.reference_limits[key])) || value.reference_limits.total !== undefined && !integer(value.reference_limits.total)) fail();
    const limits = Object.fromEntries(['images', 'videos', 'audios', 'total'].filter(key => value.reference_limits[key] !== undefined).map(key => [key, value.reference_limits[key]]));
    if (value.prompt_min !== undefined && (!integer(value.prompt_min) || value.prompt_min < 1 || value.prompt_max !== undefined && value.prompt_min > value.prompt_max)) fail();
    if (value.audio_requires_image !== undefined && (typeof value.audio_requires_image !== 'boolean' || value.audio_requires_image && limits.audios > 0 && limits.images === 0)) fail();
    let fileLimits;
    if (value.reference_file_max_bytes !== undefined) {
        if (!object(value.reference_file_max_bytes) || Object.keys(value.reference_file_max_bytes).some(key => !['image', 'video', 'audio'].includes(key) || !integer(value.reference_file_max_bytes[key]))) fail();
        fileLimits = { ...value.reference_file_max_bytes };
    }
    const modes = sourceOnly ? ['source_video'] : expanded ? ['frames', 'multi_reference'] : ['multi_reference'];
    for (const [key, allowed] of [['reference_image_input_types', ['file_id', 'https_url']], ['reference_modes', modes], ['reference_image_processing', ['direct']],
        ['output_formats', ['mp4', 'mov']], ['reference_task_types', ['auto', 'reference', 'edit', 'extend']], ['task_types', ['text_to_video', 'image_to_video', 'reference_to_video', 'edit']]]) {
        if (value[key] !== undefined && !strings(value[key], item => allowed.includes(item))) fail();
    }
    if (value.reference_input_types !== undefined && (expanded
        ? !strings(value.reference_input_types, item => expandedInputs.includes(item)) || !value.reference_modes || sourceOnly === value.reference_input_types.includes('file_upload')
        : !strings(value.reference_input_types, item => item === 'file_id') ||
            value.reference_image_input_types && (value.reference_image_input_types.length !== 1 || value.reference_image_input_types[0] !== 'file_id'))) fail();
    if (sourceOnly && (!expanded || value.reference_modes.length !== 1 || value.duration_follows_input !== true || limits.videos !== 1 || limits.images !== 0 || limits.audios !== 0)) fail();
    const optional = {};
    for (const key of ['cancel_supported', 'duration_automatic', 'duration_follows_input', 'duration_is_estimate', 'audio_requires_visual',
        'audio_toggle_supported', 'generate_audio', 'extend_video_supported', 'adaptive_requires_image', 'first_frame_supported', 'last_frame_supported', 'tail_frame_without_first',
        'prompt_required', 'single_video_edit_duration_must_match']) {
        if (value[key] !== undefined) { if (typeof value[key] !== 'boolean') fail(); optional[key] = value[key]; }
    }
    for (const key of ['source_video_max_url_chars', 'reference_video_total_max_seconds', 'reference_audio_total_max_seconds',
        'extend_video_min_seconds', 'extend_video_max_seconds']) {
        if (value[key] !== undefined) { if (!integer(value[key]) || !value[key]) fail(); optional[key] = value[key]; }
    }
    if (value.extend_video_min_seconds > value.extend_video_max_seconds ||
        value.extend_video_supported && (!expanded || !value.reference_modes?.includes('multi_reference'))) fail();
    for (const key of ['output_formats', 'reference_task_types', 'task_types']) if (value[key]) optional[key] = [...value[key]];
    // Site catalogs use both flat fields and per-kind constraints. Preserve the stricter
    // intersection, including when an already normalized snapshot is read from disk.
    const rules = value.reference_constraints === undefined ? {} : parseReferenceConstraints(value.reference_constraints, fail);
    for (const [kind, mime] of Object.entries(materialMime)) {
        for (const formats of [value[kind + '_formats'], value['reference_' + kind + '_formats']]) {
            if (formats === undefined) continue;
            if (!strings(formats, item => typeof item === 'string' && Object.hasOwn(mime, item))) fail();
            const allowed = [...new Set(formats.map(format => mime[format]))];
            const existing = rules[kind]?.allowed_mime_types;
            const allowed_mime_types = existing ? allowed.filter(type => existing.includes(type)) : allowed;
            if (!allowed_mime_types.length) fail();
            rules[kind] = { ...rules[kind], allowed_mime_types };
        }
        const minima = kind === 'image' ? ['min_width', 'min_height', 'min_aspect_ratio'] : ['min_seconds'];
        for (const suffix of minima) {
            const bound = value['reference_' + kind + '_' + suffix];
            if (bound === undefined) continue;
            const field = suffix === 'min_seconds' ? 'min_duration_seconds' : suffix;
            if (typeof bound !== 'number' || !Number.isFinite(bound) || bound <= 0 ||
                (field === 'min_width' || field === 'min_height') && !Number.isSafeInteger(bound)) fail();
            rules[kind] = { ...rules[kind], [field]: Math.max(bound, rules[kind]?.[field] ?? 0) };
        }
    }
    return { resolutions, default_resolution: value.default_resolution, default_duration: value.default_duration,
        aspect_ratios: [...value.aspect_ratios], ...(value.default_aspect_ratio === undefined ? {} : { default_aspect_ratio: value.default_aspect_ratio }),
        ...(value.prompt_max === undefined ? {} : { prompt_max: value.prompt_max }), reference_limits: limits,
        ...(value.prompt_min === undefined ? {} : { prompt_min: value.prompt_min }),
        ...(value.audio_requires_image === undefined ? {} : { audio_requires_image: value.audio_requires_image }),
        ...(value.reference_input_types === undefined ? {} : { reference_input_types: [...value.reference_input_types] }),
        ...(fileLimits === undefined ? {} : { reference_file_max_bytes: fileLimits }),
        ...(Object.keys(rules).length ? { reference_constraints: parseReferenceConstraints(rules, fail) } : {}),
        ...(value.reference_image_input_types === undefined ? {} : { reference_image_input_types: [...value.reference_image_input_types] }),
        ...(value.reference_modes === undefined ? {} : { reference_modes: [...value.reference_modes] }),
        ...(value.reference_image_processing === undefined ? {} : { reference_image_processing: [...value.reference_image_processing] }),
        ...optional };
}

/** The feed allows one missed refresh plus a user-approved 60-second clock grace. */
export const VIDEO_CATALOG_REFRESH_MS = 300_000;
export const VIDEO_CATALOG_MAX_AGE_MS = 660_000;
export const VIDEO_CATALOG_URL = 'https://oneyes.ai/video-models/catalog.json';
export function videoCatalogExpired(catalog, now = Date.now()) {
    const generated = Date.parse(catalog.generated_at);
    return !Number.isFinite(generated) || generated > now + 60_000 || now - generated > VIDEO_CATALOG_MAX_AGE_MS;
}

export function publicVideoText(value) {
    return typeof value === 'string' && !/https?:\/\/|[\w-]+\.(?:ai|org|com|net|cn)(?=[:/\s]|$)|\b(?:\d{1,3}\.){3}\d{1,3}\b|88[\s-]*api|zhiying|智赢|上游|余额|积分|points?|credits?|balance|quota|bearer\s|(?:sk-|cfat_)[a-z0-9]/i.test(value)
        ? value.trim() : '';
}

function parsePrices(prices) {
    if (!Array.isArray(prices)) return [];
    const result = [];
    for (const price of prices) {
        if (typeof price?.amount_cny !== 'string' || !/^\d+(?:\.\d+)?$/.test(price.amount_cny) || !Number.isFinite(Number(price.amount_cny)) ||
            !['per_second', 'per_generation', 'per_million_tokens'].includes(price.unit)) return [];
        const resolution = typeof price.resolution === 'string' && /^(?:\d+p|\d+k)$/i.test(price.resolution) ? price.resolution.toLowerCase() : undefined;
        const variant = publicVideoText(price.variant);
        result.push({ amount_cny: price.amount_cny, unit: price.unit, ...(resolution ? { resolution } : {}), ...(variant ? { variant } : {}) });
    }
    return result;
}

/** Keep public display data only; labels and generation permissions are local policy. */
/** @param {unknown} input */
export function parseVideoCatalog(input, now = Date.now()) {
    const value = /** @type {any} */ (input);
    if (value?.schema_version !== 1 || !Array.isArray(value.data) || !value.data.length || typeof value.generated_at !== 'string' || !Number.isFinite(Date.parse(value.generated_at)) || Date.parse(value.generated_at) > now + 60_000 || typeof value.check?.stale !== 'boolean') throw Error('模型状态信息更新延迟');
    const seen = new Set();
    const data = /** @type {any[]} */ (value.data).map(item => {
        if (typeof item?.id !== 'string' || !item.id.trim() || seen.has(item.id) || !Array.isArray(item.request_ids) || !item.request_ids.length || item.request_ids.some(id => typeof id !== 'string' || !id.trim())) throw Error('模型状态信息更新延迟');
        seen.add(item.id);
        const status = Object.hasOwn(videoModelStatuses, item.status) ? item.status : 'unknown';
        let parameters, invalidParameters = false;
        try { parameters = parseVideoParameters(item.parameters); }
        catch { invalidParameters = true; }
        return { id: item.id, request_ids: [...new Set(item.request_ids)], recommended_request_id: item.request_ids.includes(item.recommended_request_id) ? item.recommended_request_id : undefined,
            model_name: publicVideoText(item.model_name) || publicVideoText(item.id) || '视频模型',
            model_info: publicVideoText(item.model_info), capabilities: publicVideoText(item.capabilities), price_description: publicVideoText(item.price_description), status,
            stale: value.check.stale || item.stale !== false, price_stale: item.price_stale !== false,
            parameters_stale: invalidParameters || item.parameters_stale !== false, new_tasks_enabled: typeof item.new_tasks_enabled === 'boolean' ? item.new_tasks_enabled : undefined,
            has_price: typeof item.has_price === 'boolean' ? item.has_price : undefined,
            parameters,
            prices: parsePrices(item.prices),
            checked_at: typeof item.checked_at === 'string' ? item.checked_at : '', status_updated_at: typeof item.status_updated_at === 'string' ? item.status_updated_at : '',
        };
    });
    const ids = data.flatMap(item => item.request_ids);
    if (new Set(ids).size !== ids.length) throw Error('模型状态信息更新延迟');
    return { schema_version: 1, generated_at: value.generated_at, refresh_after_seconds: Number.isFinite(value.refresh_after_seconds) && value.refresh_after_seconds > 0 ? value.refresh_after_seconds : 300, check: { checked_at: typeof value.check.checked_at === 'string' ? value.check.checked_at : '', stale: value.check.stale }, data };
}

export function createVideoCatalog(fetcher) {
    return async (signal) => {
        const response = await fetcher(VIDEO_CATALOG_URL, { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error', cache: 'no-store', signal });
        if (!response.ok) { await response.body?.cancel(); throw Error('模型状态信息更新延迟'); }
        return parseVideoCatalog(await response.json());
    };
}

export function registerVideoCatalog(ipcMain, trusted, fetcher) {
    const readCatalog = createVideoCatalog(fetcher);
    const pending = new Map();
    ipcMain.handle('models:videoCatalog', async (event, id, cancel = false) => {
        trusted(event);
        if (typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id)) return { error: '模型状态信息更新延迟' };
        const sender = event.sender, key = sender.id + ':' + id;
        if (cancel === true) { pending.get(key)?.abort(); return; }
        if (pending.has(key)) return { error: '模型状态信息更新延迟' };
        const controller = new AbortController(), abort = () => controller.abort();
        pending.set(key, controller);
        sender.once('destroyed', abort);
        try { return { data: await readCatalog(controller.signal) }; }
        catch { return { error: '模型状态信息更新延迟' }; }
        finally { sender.removeListener('destroyed', abort); pending.delete(key); }
    });
}
