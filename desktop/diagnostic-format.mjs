// Diagnostic data is an allowlist, never a serialized Error/request/response.
const components = ['app', 'image', 'video', 'webdav', 'agent', 'update', 'account', 'models', 'storage', 'network', 'plugins', 'media'];
const stages = ['startup', 'request', 'submit', 'poll', 'save', 'restore', 'sync', 'connect', 'install', 'download', 'renderer', 'crash', 'load', 'setup', 'check', 'pause'];
const reasons = ['unknown', 'network', 'timeout', 'authentication', 'permission', 'not-found', 'rate-limit', 'server', 'invalid-image', 'invalid-data', 'storage', 'integrity', 'configuration', 'cancelled', 'runtime'];
const legacyOperations = ['agent-initialize', 'agent-models', 'agent-thread', 'agent-turn', 'agent-skills', 'agent-mcp', 'video-openai', 'video-grok', 'video-gemini', 'video-reference', 'video-content', 'media-analyze', 'media-render', 'media-process', 'update-feed', 'update-package', 'update-delta', 'update-installer'];
const diagnosisOperations = ['app-renderer', 'update-feed', 'video-bridge', 'account-connect', 'image-submit', 'image-poll', 'image-download', 'image-save', 'models-fetch', 'models-sync', 'agent-request', ...legacyOperations.filter(name => name.startsWith('agent-'))];
const operations = [...new Set([...legacyOperations, ...diagnosisOperations, 'video-diagnostics'])];
const phases = ['window-error', 'unhandled-rejection', 'react-caught', 'react-uncaught', 'check', 'connect', 'request', 'submit', 'poll', 'download', 'save', 'sync', 'rpc', 'startup', 'exit'];
const transports = ['http', 'ipc', 'stdio', 'local'];
const diagnosisReasons = [...reasons.filter(name => name !== 'unknown'), 'rpc-params', 'process-exit'];
const errorTypes = ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'DOMException', 'AgentApiError', 'ImageTaskHttpError', 'AxiosError', 'AbortError', 'TimeoutError', 'CodexReportedError', 'VideoTaskFailed'];
const codes = ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOSPC', 'EACCES', 'EPERM', 'ENOENT', 'EADDRINUSE', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_AGENT_CONFIG', 'ERR_AGENT_STARTUP', 'ERR_AGENT_EXIT', 'ERR_NETWORK', 'ERR_CANCELED', 'ERR_CONNECTION_CLOSED', 'ERR_FAILED', 'ERR_INTERNET_DISCONNECTED'];
codes.push('ERR_AGENT_RPC', 'ERR_AGENT_RPC_PARSE', 'ERR_AGENT_RPC_PARAMS', 'ERR_AGENT_RPC_METHOD', 'ERR_AGENT_THREAD_HISTORY_FORMAT', 'ERR_MEDIA_PROCESS');
function classify(text, status, code) {
    if (code === 'ERR_CANCELED') return 'cancelled';
    if (status === 401) return 'authentication';
    if (status === 403) return 'permission';
    if (status === 413 || status === 422) return 'invalid-data';
    if (status === 429) return 'rate-limit';
    if (status === 408) return 'timeout';
    // A response body can mention cancellation even when the request actually failed.
    if (status === 404 || status === 410) return 'not-found';
    if (status >= 500) return 'server';
    if (code === 'ENOENT') return 'not-found';
    if (/TimeoutError|timeout|timed out|超时/i.test(text) || code === 'ETIMEDOUT') return 'timeout';
    if (['ERR_AGENT_CONFIG', 'EADDRINUSE'].includes(code)) return 'configuration';
    if (['ERR_AGENT_RPC_PARSE', 'ERR_AGENT_RPC_PARAMS', 'ERR_AGENT_RPC_METHOD'].includes(code)) return 'configuration';
    if (code === 'ERR_MEDIA_PROCESS' || code === 'ERR_AGENT_THREAD_HISTORY_FORMAT') return 'invalid-data';
    if (['ERR_AGENT_STARTUP', 'ERR_AGENT_EXIT', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(code)) return 'runtime';
    if (['EACCES', 'EPERM'].includes(code)) return 'permission';
    if (code === 'ENOSPC') return 'storage';
    if (/\bnet::ERR_(?:CONNECTION_|INTERNET_|NETWORK_|NAME_NOT_RESOLVED|DNS_|PROXY_|TUNNEL_|ADDRESS_|FAILED)|\bERR_INTERNET_DISCONNECTED\b/i.test(text) || ['ERR_NETWORK', 'ERR_CONNECTION_CLOSED', 'ERR_INTERNET_DISCONNECTED'].includes(code)) return 'network';
    if (/abort|cancel|取消/i.test(text)) return 'cancelled';
    if (/unauthor|api.?key.*(?:invalid|无效)|认证/i.test(text)) return 'authentication';
    if (/permission|权限/i.test(text)) return 'permission';
    if (/not found|不存在|已过期|缺失/i.test(text)) return 'not-found';
    if (/sha.?256|checksum|signature|校验|签名/i.test(text)) return 'integrity';
    if (/invalid image|图片.*(?:损坏|无效)|无法解码/i.test(text)) return 'invalid-image';
    if (/network|fetch|socket|连接|网络/i.test(text) || /^E(CONN|NOTFOUND|AI_)/.test(code)) return 'network';
    if (/quota|indexeddb|存储|磁盘/i.test(text) || ['ENOSPC', 'EACCES'].includes(code)) return 'storage';
    if (/config|配置|模型.*不可用/i.test(text)) return 'configuration';
    if (/json|parse|format|格式/i.test(text)) return 'invalid-data';
    return 'unknown';
}

// Parse the same allowlist in the renderer (before IPC) and again in the native queue.
// Never spread caller input. In particular, false, 0 and a missing value differ.
function safeDiagnosis(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const safe = {};
    for (const [field, values] of Object.entries({ operation: diagnosisOperations, phase: phases, reason: diagnosisReasons, transport: transports })) {
        if (Object.hasOwn(value, field) && values.includes(value[field])) safe[field] = value[field];
    }
    for (const [field, min, max] of [['attempt', 1, 1000], ['duration_ms', 0, 86400000], ['exit_code', -2147483648, 4294967295]]) {
        const n = value[field];
        if (Object.hasOwn(value, field) && Number.isInteger(n) && n >= min && n <= max) safe[field] = n;
    }
    if (Object.hasOwn(value, 'retryable') && typeof value.retryable === 'boolean') safe.retryable = value.retryable;
    return Object.keys(safe).length ? safe : undefined;
}

const sourceFile = /^(?:(?:main|preload|agent|account|models|vault|updater|network|media|diagnostics|diagnostic-format|video-tasks|video-catalog|model-catalog|codex-client|codex|http|codex-history|codex-event-history|message-metadata|session|agent-runtime|canvas-agent|image-tasks|image-stream|image|use-image-task-store|use-model-catalog-store|oneyes-account|webdav-sync|index)\.(?:cjs|mjs|js|ts|tsx)|index-[a-zA-Z0-9_-]{3,10}\.js)$/;
function safeStack(lines) {
    return lines.flatMap(line => {
        if (typeof line !== 'string' || /[?#]/.test(line)) return [];
        const match = line.match(/(?:^|[\s/\\(])([a-zA-Z0-9_.-]+)(:\d{1,8}(?::\d{1,8})?)\)?\s*$/);
        return match && sourceFile.test(match[1]) && !/sk-|secret|token|password/i.test(match[1]) ? [match[1] + match[2]] : [];
    }).slice(0, 12);
}

function normalize(input = {}) {
    const raw = input.error ?? input, chain = [], seen = new Set();
    for (let item = raw; item != null && !seen.has(item); item = item?.cause) { seen.add(item); chain.push(item); }
    const status = [...chain.map(item => item?.status ?? item?.response?.status), input.status]
        .find(value => Number.isInteger(value) && value >= 400 && value <= 599) || 0;
    const code = [...chain.map(item => item?.code), input.code].find(value => codes.includes(value)) || '';
    const component = components.includes(input.component) ? input.component : 'app';
    const stage = stages.includes(input.stage) ? input.stage : 'request';
    const fields = chain.map(item => safeDiagnosis(item?.diagnosis)).reverse();
    const details = Object.assign({}, ...fields, safeDiagnosis(input.diagnosis));
    const operation = [input.operation, ...chain.map(item => item?.diagnosticOperation), details.operation]
        .find(value => operations.includes(value)) || (component === 'agent' ? (stage === 'startup' ? 'agent-initialize' : 'agent-request') : component === 'app' && stage === 'renderer' ? 'app-renderer' : undefined);
    const stack = safeStack(Array.isArray(input.stack) ? input.stack : chain.flatMap(item => typeof item?.stack === 'string' ? item.stack.split('\n').slice(1) : []));
    const rendererTypeError = operation === 'app-renderer' && (raw?.name || input.error_type) === 'TypeError';
    const classified = reasons.includes(input.reason) ? input.reason
        : reasons.includes(details.reason) ? details.reason
        : classify(chain.map(item => typeof item === 'string' ? item : String(item?.message || item?.name || '')).join('\n'), status, code);
    // A JavaScript property such as "cancel" is not a cancellation signal.
    const reason = rendererTypeError && (classified === 'unknown' || classified === 'cancelled' && code !== 'ERR_CANCELED') ? 'runtime' : classified;
    if (diagnosisOperations.includes(operation)) {
        details.operation = operation;
        if (code === 'ERR_AGENT_RPC_PARAMS') { details.phase = 'rpc'; details.reason = 'rpc-params'; }
        if (code === 'ERR_AGENT_EXIT') { details.phase = 'exit'; details.reason = 'process-exit'; }
        if (!details.phase && phases.includes(stage)) details.phase = stage;
        if (!details.reason && diagnosisReasons.includes(reason)) details.reason = reason;
    }
    const diagnosis = safeDiagnosis(details);
    return {
        component, stage,
        error_type: errorTypes.includes(raw?.name || input.error_type) ? raw?.name || input.error_type : 'Error',
        reason, code, status, stack,
        ...(operation ? { operation } : {}),
        ...(diagnosis ? { diagnosis } : {}),
    };
}
export { normalize, safeDiagnosis, components, stages, reasons, operations, legacyOperations };
