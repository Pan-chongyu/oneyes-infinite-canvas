export const MAX_GENERATION_COUNT = 15;

/** Shared by the editor, node summary and submission. Never turn a negative value into a batch. */
export function getGenerationCount(value: string | number | undefined, max = MAX_GENERATION_COUNT) {
    const count = Math.floor(Number(value));
    return Number.isFinite(count) ? Math.max(1, Math.min(max, count)) : 1;
}
