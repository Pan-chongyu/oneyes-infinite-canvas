// User-facing video errors are generated here, never copied from a service body.
const parameterMessage = '视频参数不受支持，请在模型列表刷新后重新选择模型，核对时长、分辨率、比例和素材模式。';
export const videoErrorMessages = {
    unknown: '视频处理暂未完成，请稍后查看任务或联系支持。',
    service_unavailable: '视频服务暂时不可用，请稍后重试或切换模型。',
    creation_outcome_unknown: '提交结果尚未确认，已保留恢复记录，请勿重复生成。',
    content_policy: '参考素材未通过内容审核，请更换素材或调整提示词后重新提交。',
    reference_person_policy: '参考图片可能包含真人或可识别人物，未通过内容审核。请更换参考图片后重试。',
    duration_invalid: '当前模型不支持所选时长，请按参数面板中该模型允许的时长调整；原设置已保留。',
    resolution_invalid: '当前模型不支持所选分辨率或画面比例，请调整参数面板中的设置；原分辨率已保留。',
    reference_1080: '当前参考模式不支持 1080p，请主动选择支持的配置；已保留所选分辨率。',
    minimax_resolution: '当前模型仅支持 768p / 1080p / 2K，请在参数面板主动选择；原分辨率已保留。',
    material_count: '参考素材数量超过当前模型限制，请按参数面板减少素材后重新提交。',
    material_conflict: '参考素材设置重复或冲突，请检查首尾帧和参考图片。',
    reference_identity: '同一参考素材 ID 指向不同文件，请重新选择素材；未提交生成。',
    reference_required: '该模型需要参考素材，请按模型要求添加图片、视频或音频。',
    reference_image_required: '当前模型需要参考图片，请先添加图片。',
    reference_upload_required: '参考素材尚未上传完成或无法读取，请重新选择或上传素材后再提交。',
    reference_upload_failed: '参考素材上传失败，请检查原件和网络，或换用可正常打开的素材。',
    invalid_reference: '参考素材不符合模型要求，请按模型支持的格式和参数调整素材。',
    unsupported_media: '视频请求或素材格式不受支持（415），请更新客户端并重新选择受支持的素材格式。',
    invalid_reference_format: '参考素材格式不受支持，请更换为模型支持的图片、视频或音频格式。',
    unsupported_reference_media: '该模型仅支持文字和参考图片生成，不支持参考视频、视频编辑或上传参考音频；请移除不支持的素材。',
    media_too_large: '当前模型或访问入口拒绝了素材大小，请检查模型单文件限制或减少素材；未自动重发，不会降低画质或更改接口地址。',
    inline_text_too_large: '内联文本或 Base64 素材超过 32 MiB，请使用二进制文件 part 或受支持的预上传素材；未自动重新生成，不会降低画质。',
    bridge_request_too_large: '视频请求正文超过 128 MiB（含封装开销），请减少素材或使用受支持的预上传入口；模型单文件与 CDN 限制独立生效，未自动重发或更改站点地址。',
    watermark_invalid: '水印开关参数无效，请在参数面板重新选择开启或关闭。',
    parameters_invalid: parameterMessage,
    parameters_invalid_422: '视频参数不受支持（422），请检查时长、分辨率、比例和素材模式；参数已保留，不会自动重新提交。',
    unsupported_field: parameterMessage,
    conflicting_parameters: '视频参数互相冲突，请按当前模型重新选择设置。',
    conflicting_media_modes: '本次素材模式冲突，请检查是否混用了首尾帧、续写原片和参考素材。',
    invalid_request: '视频请求不符合模型要求，请检查提示词、参数和素材。',
    invalid_request_body: '视频请求格式有误，请更新应用后核对当前模型设置。',
    invalid_media_url: '参考素材链接不符合要求，请更换可读取的链接或上传原件。',
    unsupported_model: '当前不支持此视频模型，请刷新模型列表后选择可用模型。',
    model_not_allowed: '当前 API Key 无权调用该模型，请刷新模型列表并检查官网 Key 分组权限；不会自动换 Key、分组或放宽模型权限。',
    model_missing: '当前 API Key 的可用模型列表不包含所选模型，请刷新模型列表并检查官网分组权限；不会自动换 Key、分组或付费模型。',
    model_parameters_pending: '该模型参数尚未完成适配，请刷新模型列表或选择其他模型；已有任务仍可取回。',
    model_parameters_changed: '视频模型参数已更新，请查看参数面板后再提交。',
    model_unavailable: '当前视频模型暂不可用，请刷新模型列表或选择其他可用模型。',
    model_retired: '该视频模型已下架，不能新建或重新生成；已提交的任务仍可查询和取回，请选择其他可用模型开始新任务。',
    model_paused: '该视频模型已暂停新建任务；已有任务仍可查询和取回，请选择其他可用模型开始新任务。',
    task_missing: '找不到任务（404），请核对官网任务和用量并联系支持；原记录已保留，请不要反复生成。',
    task_expired: '原视频任务已过期（410），请核对官网任务和用量并联系支持；不会自动重新生成。',
    not_found: '视频接口或任务暂不可用（404），请检查所选模型、Key 分组和官网任务记录；不会自动重新生成。',
    credentials: '原任务凭据不可用，请重新登录或恢复原 API Key 后重试；原任务已保留。',
    waiting: '暂时无法获取任务进度，网络恢复后继续查询原任务，不会重新生成。',
    download: '视频结果取回未完成，原任务已保留，可继续恢复；不会重新生成。',
    save_error: '视频保存未完成，请检查磁盘空间和目录权限后重试；原任务已保留。',
    local_video_recovering: '正在从原任务取回视频…',
    local_video_missing: '本机视频文件已缺失，可继续取回原任务。',
    local_video_damaged: '本机视频文件校验失败，可继续取回原任务。',
    local_video_unreadable: '本机视频文件暂时无法读取，请检查存储权限后继续取回。',
    confirmation: '请确认当前登录账号为原提交账号，再恢复原任务；不会重新生成。',
    not_submitted: '素材排队等待已中断，尚未提交生成；原请求记录已保留，不会自动重新提交。',
    throttled: '素材处理繁忙，尚未提交生成，正在按服务器要求等待。',
    cancelled: '已取消本次等待；已提交的任务保留在视频任务中。',
    task_cancelled: '服务端已取消原视频任务，已停止等待并保留记录；不会自动重新生成。',
    node_deleted: '视频节点已删除，已停止提交。',
    reference_person_policy_rejected: '参考图片可能包含真人或可识别人物，未通过内容审核。请更换参考图片后重试。',
    content_policy_rejected: '参考素材或提示词未通过内容审核，请调整内容后重试。',
    unsupported_resolution: '所选分辨率不受支持，请选择该模型支持的分辨率。',
    unsupported_duration: '所选视频时长不受支持，请选择该模型支持的时长。',
    unsupported_aspect_ratio: '所选画幅比例不受支持，请选择该模型支持的比例。',
    invalid_reference_dimensions: '参考素材的尺寸或比例不符合模型要求，请调整素材后重试。',
    reference_unavailable: '参考素材暂时无法读取，请确认素材可访问或重新上传后重试。',
    too_many_references: '参考素材数量不符合模型要求，请减少或调整素材后重试。',
    video_model_unavailable: '所选视频模型暂不可用，请选择其他可用模型。',
    prompt_too_long: '提示词过长，请缩短提示词后重试。',
    prompt_too_short: '提示词太短，请按参数面板的字符数要求补充后再生成。',
    video_service_busy: '视频服务繁忙，请稍后使用原任务信息继续。',
    video_generation_timeout: '任务处理时间较长，请保留原任务编号，稍后继续查询。',
    video_status_unavailable: '视频状态暂时无法查询，请保留原任务编号，稍后继续查询。',
    video_content_unavailable: '视频下载暂时失败，请继续取回原任务。',
    video_task_expired: '原视频任务或结果已过期，请保留任务编号并联系管理员核对。',
    video_task_canceled: '原视频任务已取消，请核对任务状态。',
    video_generation_failed: '视频生成未完成，请检查素材或联系管理员核对原任务。',
    video_not_ready: '视频尚未完成，请继续查询原任务。',
};

/** Only explicit public codes determine GET recovery; never wording or type. @param {any} value */
export function videoErrorCode(value) {
    let data = value?.response?.data ?? value;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return ''; } }
    const code = data?.error?.code ?? data?.code;
    return typeof code === 'string' ? code.toLowerCase() : '';
}
/** @param {unknown} value */
export function videoErrorRetryable(value) {
    return ['video_service_busy', 'video_generation_timeout', 'video_status_unavailable', 'video_content_unavailable', 'video_not_ready'].includes(videoErrorCode(value));
}

/**
 * A paid fallback needs a terminal, successful query for this exact receipt.
 * Only the live attempt can consume this evidence. No status is inferred from
 * stored captions, generic network failures or error response bodies.
 * @param {any} data @param {string} taskId @param {number} httpStatus
 */
export function confirmedVideoGenerationFailure(data, taskId, httpStatus) {
    if (httpStatus !== 200 || !taskId || !['failed', 'error'].includes(data?.status)) return false;
    if ([data.id, data.request_id, data.task_id, data.taskId].some(id => id != null && id !== taskId)) return false;
    if (data.video?.respect_moderation === false || data.video?.url || data.video_url || data.result_url ||
        data.content?.video_url || data.content?.url || data.url || data.output || data.result || data.error_code ||
        data.error?.retryable === true || data.retryable === true) return false;
    const code = videoErrorCode(data);
    if (code) return ['video_generation_failed', 'video_model_unavailable', 'model_unavailable'].includes(code);
    // Some compatible servers only return {status: 'failed'}. If extra failure
    // details are present without a known public code, leave them for review.
    return data.status === 'failed' && !data.error && !data.message && !data.reason && !data.code;
}

/** Only a site response header is evidence of a site request ID; never body IDs.
 * @param {string} url @param {{get?: (name: string) => unknown, [key: string]: any}} headers */
export function videoSiteRequestId(url, headers) {
    if (!/^https:\/\/(?:api\.)?oneyes\.ai(?:\/|$)|^oneyes-canvas:\/\/app\/oneyes-api(?:\/|$)/i.test(url)) return;
    const id = headers.get?.('x-request-id') ?? headers['x-request-id'] ?? headers['X-Request-Id'];
    return typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id) ? id : undefined;
}

/** @param {unknown} value @param {{state?: string, stage?: string, status?: number, requestId?: string}} [context] */
export function videoErrorText(value, context = {}) {
    const error = value && typeof value === 'object' ? /** @type {any} */ (value) : {};
    const response = error.response;
    let payload = response?.data ?? value;
    if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { /* Only classify text, never return it. */ } }
    const data = payload && typeof payload === 'object' ? /** @type {any} */ (payload) : {};
    const detail = Array.isArray(data.detail) ? data.detail : [];
    const texts = [typeof payload === 'string' ? payload : '', data.message, data.msg, typeof data.error === 'string' ? data.error : data.error?.message, typeof data.detail === 'string' ? data.detail : '', ...detail.map(item => item?.msg)].filter(item => typeof item === 'string' && item.trim());
    const text = texts.join(' ');
    const code = String(data.error?.code ?? data.code ?? data.error?.type ?? '').toLowerCase();
    const status = context.status ?? response?.status ?? error.status;
    // An already generated message may cross IPC, storage or a display boundary.
    // Match the complete message and a strictly validated site ID, never a prefix.
    const existing = text.match(/^(.*?)(?:\n本站请求编号：([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}))?$/i);
    const canonical = Object.values(videoErrorMessages).includes(existing?.[1]) ? existing[1] : undefined;
    let kind = 'unknown';
    if (error.name === 'AbortError' || error.name === 'CanceledError') kind = 'cancelled';
    else if (code === 'creation_outcome_unknown' || context.state === 'unknown' || /未取得可靠(?:任务|回执)|no video task|no task id|(?:creation|submission) outcome is unknown|task id could not be confirmed|video was submitted but (?:its response could not be verified|.*receipt could not be saved)|提交结果(?:不确定|尚未确认)/i.test(text)) kind = 'creation_outcome_unknown';
    else if (context.state === 'cancelled' || context.state === 'canceled') kind = code === 'video_task_canceled' ? code : 'task_cancelled';
    // Explicit, documented public codes select fixed local actions, never raw text.
    else if (['reference_person_policy_rejected', 'content_policy_rejected', 'unsupported_resolution', 'unsupported_duration', 'unsupported_aspect_ratio', 'invalid_reference_dimensions', 'reference_unavailable', 'reference_required', 'too_many_references', 'video_model_unavailable', 'prompt_too_long', 'video_service_busy', 'video_generation_timeout', 'video_status_unavailable', 'video_content_unavailable', 'video_task_expired', 'video_task_canceled', 'video_generation_failed', 'video_not_ready'].includes(videoErrorCode(data))) kind = videoErrorCode(data);
    else if (['invalid_reference', 'invalid_reference_format', 'material_count', 'media_too_large', 'duration_invalid', 'watermark_invalid', 'material_conflict', 'reference_upload_required', 'reference_upload_failed', 'inline_text_too_large', 'bridge_request_too_large'].includes(code)) kind = code;
    else if (code === 'resolution_or_ratio_invalid') kind = 'resolution_invalid';
    else if (['unsupported_field', 'parameters_invalid', 'conflicting_parameters', 'conflicting_media_modes', 'invalid_request',
        'invalid_request_body', 'invalid_media_url', 'unsupported_model'].includes(code)) kind = code;
    // Only classify the current public error's explicit rejection semantics.
    // Internal diagnostics and generic gateway errors provide no such evidence.
    else if (/参考(?:图片|图像).{0,12}(?:真人|可识别人物).{0,20}(?:未通过(?:上游)?(?:内容)?审核|审核(?:未通过|拒绝))/.test(text)) kind = 'reference_person_policy';
    else if (code === 'content_policy') kind = 'content_policy';
    else if (/quota|balance|credit|insufficient|余额|积分|额度|欠费/i.test(code + ' ' + text)) kind = 'service_unavailable';
    else if (context.state === 'confirmation') kind = 'confirmation';
    else if (context.state === 'not_submitted') kind = 'not_submitted';
    else if (context.state === 'throttled') kind = 'throttled';
    else if (code === 'model_not_allowed' || /model[_ ]not[_ ]allowed|模型.*(?:未获准|无权限|未允许)/i.test(text)) kind = 'model_not_allowed';
    else if (/可用模型列表不包含/.test(text)) kind = 'model_missing';
    else if (code === 'model_retired') kind = 'model_retired';
    else if (code === 'model_paused') kind = 'model_paused';
    else if (code === 'model_parameters_pending' || code === 'model_parameters_changed') kind = code;
    else if (/^该模型的提示词至少需要 \d+ 个字符，(?:请补充后再生成|还差 \d+ 个)。$/.test(text) || code === 'prompt_too_short') kind = 'prompt_too_short';
    else if (/^该模型的提示词最多支持 \d+ 个字符，(?:请缩短后再生成|请删减 \d+ 个)。$/.test(text)) kind = 'prompt_too_long';
    else if (text === '该模型使用参考音频时需要同时添加一张参考图片。') kind = 'reference_image_required';
    else if (code === 'model_unavailable' || /(?:model|模型).{0,40}(?:temporarily unavailable|is not available|暂(?:时)?不可用)/i.test(text)) kind = 'model_unavailable';
    else if (code === 'content_policy' || /moderation|content.?policy|可识别人物|真人|未通过.*审核/i.test(text)) kind = 'content_policy';
    else if (code === 'inline_text_too_large') kind = code;
    else if (code === 'bridge_request_too_large') kind = code;
    else if (code === 'media_too_large' || code === 'material_too_large' || status === 413 || /超过.*(?:MiB|字节|单文件限制)/i.test(text)) kind = 'media_too_large';
    else if (code === 'task_not_found' || context.state === 'missing' || /task[_ ]not[_ ]found/i.test(text)) kind = 'task_missing';
    else if (context.state === 'expired' || status === 410) kind = 'task_expired';
    else if (context.state === 'credentials') kind = 'credentials';
    else if (['local_video_recovering', 'local_video_missing', 'local_video_damaged', 'local_video_unreadable'].includes(code)) kind = code;
    else if (context.state === 'save_error' || ['ENOSPC', 'EACCES', 'EPERM', 'EROFS', 'EIO'].includes(error.code)) kind = 'save_error';
    else if (context.state === 'download_error' || context.stage === 'download') kind = 'download';
    else if (code === 'material_conflict' || /Duplicate or conflicting|Conflicting.*frame|参考素材.*(?:冲突|重复)/i.test(text)) kind = 'material_conflict';
    else if (/同一参考素材 ID/.test(text)) kind = 'reference_identity';
    else if (code === 'material_count' || /too many.*(?:image|video|audio)|素材.*(?:数量|合计最多)|最多.*(?:参考|图片|音频|视频)/i.test(text)) kind = 'material_count';
    else if (/1080p.*not supported.*reference-to-video|不支持参考模式的 1080p|参考模式.*不支持.*1080p|多参考素材仅支持 480p \/ 720p|尾帧仅支持 480p \/ 720p/is.test(text)) kind = 'reference_1080';
    else if (/^该模型支持 768p \/ 1080p \/ 2K，请主动选择支持的分辨率；已保留原设置。$/.test(text)) kind = 'minimax_resolution';
    else if (code === 'duration_invalid' || /duration.{0,80}(?:invalid|outside|out of range|unsupported|not supported)|(?:invalid|unsupported).{0,30}duration|时长.{0,20}(?:不支持|超出|超范围|无效)|不支持.{0,10}时长|支持 [\d /–.-]+ 秒|固定 \d+ 秒|最多支持 \d+ 秒/i.test(text)) kind = 'duration_invalid';
    else if (code === 'resolution_or_ratio_invalid' || /(?:unsupported|invalid).{0,30}(?:resolution|aspect.?ratio)|(?:resolution|aspect.?ratio).{0,30}(?:unsupported|not supported|invalid)|(?:分辨率|画幅比例|像素尺寸).{0,20}(?:不支持|无效|不符)|(?:不支持|仅支持).{0,20}(?:分辨率|比例)|请(?:主动选择支持的分辨率|调整画幅比例)/i.test(text)) kind = 'resolution_invalid';
    else if (code === 'watermark_invalid' || /watermark.{0,50}(?:invalid|must|not supported)|(?:invalid|unsupported).{0,30}watermark|水印(?:开关)?参数无效/i.test(text)) kind = 'watermark_invalid';
    else if (/需要(?:至少一张)?参考图片|requires an input image/i.test(text)) kind = 'reference_image_required';
    else if (code === 'reference_upload_required' || /素材.*(?:上传|读取)|参考.*(?:损坏|解码|无法|HTTPS)|invalid image data/i.test(text)) kind = 'reference_upload_required';
    else if (status === 415 || /(?:status|HTTP)\s*415\b/i.test(text)) kind = 'unsupported_media';
    else if (status === 422) kind = 'parameters_invalid_422';
    else if (/参数.{0,15}(?:无效|不支持|冲突)|首尾帧不能|仅支持参考模式|固定生成音频/i.test(text)) kind = 'parameters_invalid';
    else if (status === 404) kind = 'not_found';
    else if (/视频节点已删除/.test(text)) kind = 'node_deleted';
    else if (context.stage === 'poll' && (!status || status === 408 || status === 429 || status >= 500) || context.state === 'waiting') kind = 'waiting';
    // No balance-specific UI is inferred here: these responses are not proof of
    // site billing ownership, even when a service uses INSUFFICIENT_BALANCE.
    // A stored safe string must never override uncertain submission or cancel.
    // No submission/billing promise is inferred from wording or HTTP status.
    const message = ['creation_outcome_unknown', 'cancelled', 'task_cancelled', 'video_task_canceled'].includes(kind) ? videoErrorMessages[kind] : canonical || videoErrorMessages[kind];
    const id = context.requestId ?? existing?.[2];
    return message + (typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id) ? '\n本站请求编号：' + id : '');
}
