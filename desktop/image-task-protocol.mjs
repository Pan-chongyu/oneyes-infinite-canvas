// Used by both the web task manager and the desktop receipt queue.
export const MEDIA_POLL_INTERVAL_MS = 2500;

/** @param {string | null} after */
export function imagePollDelay(after) {
    const delay = after && /^\d+$/.test(after) ? Number(after) * 1000 : after ? Date.parse(after) - Date.now() : 0;
    return Number.isFinite(delay) && delay > 0 ? delay : undefined;
}

// A successful HTTP query can return a terminal task failure. Only the task
// status can cancel it. Never treat free-form messages as cancellation signals.
/** @param {{status?: string, error?: { message?: string, code?: string, type?: string } | string}} value */
export function terminalImageResult({ status, error }) {
    if (status === "cancelled" || status === "canceled") return { message: "服务端已取消生图任务，不会自动重新生成。" };
    if (status === "expired") return { reason: "not-found", message: "服务端确认任务已过期，无法继续取图。已保存的图片仍保留在本机。" };
    if (status !== "failed") return;
    const code = typeof error === "object" ? error?.code || error?.type : undefined;
    switch (code) {
        case "rate_limit_exceeded": return { reason: "rate-limit", message: "生图服务已限流，本次任务已结束。请稍后再试。" };
        case "invalid_image": return { reason: "invalid-image", message: "服务端无法处理参考图，请检查原图后再试。" };
        case "invalid_request_error": return { reason: "invalid-data", message: "生图参数未通过校验，请检查生成配置。" };
        case "invalid_api_key": return { reason: "authentication", message: "生图任务认证失败，请检查模型配置。" };
        case "permission_denied": return { reason: "permission", message: "当前账号无权使用该模型，请检查模型配置。" };
        case "timeout": return { reason: "timeout", message: "服务端处理超时，本次生图任务已结束。" };
    }
    const message = typeof error === "string" ? error : error?.message;
    return { reason: "server", message: message === "余额不足" ? "余额不足" : "服务端生图失败，请查看用量后再决定是否重新生成。" };
}

/** @param {{status?: string, result?: {data?: Array<{url?: string, b64_json?: string}>}, image_url?: string}} value */
export function taskImageSources(value) {
    const data = value.result?.data;
    const sources = Array.isArray(data) && data.length ? data.map(item => item.b64_json ? `data:image/png;base64,${item.b64_json}` : item.url || "") : value.image_url ? [value.image_url] : [];
    if (!sources.length || sources.some(source => !/^https:\/\//i.test(source) && !/^data:image\/[a-z0-9.+-]+;base64,/i.test(source))) throw new SyntaxError("异步任务未返回有效图片，请保留任务并重试取图。");
    return sources;
}
