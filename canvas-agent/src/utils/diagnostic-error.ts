const operations = ['agent-request', 'agent-initialize', 'agent-models', 'agent-thread', 'agent-turn', 'agent-skills', 'agent-mcp'];
const codes = ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_AGENT_CONFIG', 'EADDRINUSE', 'ERR_AGENT_RPC', 'ERR_AGENT_RPC_PARSE', 'ERR_AGENT_RPC_METHOD', 'ERR_AGENT_RPC_PARAMS', 'ERR_AGENT_THREAD_HISTORY_FORMAT',
    'ERR_AGENT_EXIT', 'ERR_AGENT_STARTUP', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'ERR_CANCELED'];
const forwarded = new WeakSet<Error>();

// Keep messages, RPC bodies and file paths out of diagnostic IPC too.
export function diagnosticError(input: Error, fallback = 'agent-request', status?: number) {
    const value = input as Error & { code?: string; status?: number; diagnosticOperation?: string; diagnosis?: { exit_code?: number } };
    const code = codes.find(item => item === value.code);
    const diagnosticOperation = operations.find(item => item === value.diagnosticOperation) ?? operations.find(item => item === fallback) ?? 'agent-request';
    const httpStatus = value.status ?? status;
    const rpc = code?.startsWith('ERR_AGENT_RPC') || code === 'ERR_AGENT_THREAD_HISTORY_FORMAT';
    const exit = value.diagnosis?.exit_code;
    const validExit = typeof exit === 'number' && Number.isInteger(exit) && exit >= -2147483648 && exit <= 4294967295;
    const stack = typeof value.stack === 'string' ? value.stack.split('\n').slice(1).flatMap(line => {
        const frame = !/[?#]/.test(line) && line.match(/[/\\]((?:index|codex-client|codex|http|codex-history|codex-event-history|message-metadata|session|agent-runtime)\.[jt]s:\d{1,8}:\d{1,8})\)?\s*$/);
        return frame ? [frame[1]] : [];
    }).slice(0, 12) : [];
    return {
        name: ['CodexReportedError', 'TypeError', 'RangeError', 'SyntaxError', 'TimeoutError', 'AbortError'].includes(value.name) ? value.name : 'Error',
        ...(code && { code }), diagnosticOperation,
        ...(Number.isInteger(httpStatus) && httpStatus! >= 400 && httpStatus! <= 599 && { status: httpStatus }),
        ...(stack.length && { stack: ['Error', ...stack].join('\n') }),
        diagnosis: code === 'ERR_AGENT_EXIT' ? { phase: 'exit', transport: 'stdio', reason: 'process-exit', ...(validExit && { exit_code: exit }) }
            : rpc ? { phase: 'rpc', transport: 'stdio', ...(code === 'ERR_AGENT_RPC_PARAMS' && { reason: 'rpc-params' }) }
            : { phase: 'request', ...(status && { transport: 'http' }) },
    };
}

// A single failed RPC may reject several callers and surface again in the HTTP middleware.
export function forwardDiagnostic(error: Error, operation?: string, status?: number) {
    if (forwarded.has(error)) return true;
    if (process.env.ONEYES_DESKTOP_AGENT !== '1' || !process.connected || !process.send) return false;
    try {
        process.send({ type: 'diagnostic', error: diagnosticError(error, operation, status) }, () => {});
        forwarded.add(error);
        return true;
    } catch { return false; }
}
