/** @typedef {{input?: number, output?: number, total?: number}} ModelUsage */
/** @param {unknown} value */
const tokenCount = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

// Only explicitly reported token counts cross into the statistics store.
/** @param {any} value @returns {ModelUsage | undefined} */
export function readModelUsage(value) {
    const usage = value?.usage ?? value?.usageMetadata;
    if (!usage || typeof usage !== 'object') return;
    const input = tokenCount(usage.input_tokens ?? usage.prompt_tokens ?? usage.promptTokenCount);
    const output = tokenCount(usage.output_tokens ?? usage.completion_tokens ?? usage.candidatesTokenCount);
    const total = tokenCount(usage.total_tokens ?? usage.totalTokenCount);
    if (input !== undefined || output !== undefined || total !== undefined) {
        return { ...(input !== undefined && { input }), ...(output !== undefined && { output }), ...(total !== undefined && { total }) };
    }
}

/** @param {any} value */
export function readVideoModelUsage(value) {
    const payload = value?.code !== undefined ? value.data : value;
    return readModelUsage(payload?.response) ?? readModelUsage(payload) ?? readModelUsage(value);
}

/** @param {ModelUsage | undefined} usage */
export function modelUsageTotal(usage) {
    if (usage?.total !== undefined) return tokenCount(usage.total);
    if (usage?.input === undefined || usage?.output === undefined) return;
    return tokenCount(usage.input + usage.output);
}
