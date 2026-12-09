import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelUsageTotal, readModelUsage, readVideoModelUsage } from '../desktop/model-usage.mjs';

test('reports only numeric usage from recognized response fields', () => {
    assert.deepEqual(readModelUsage({ usage: { input_tokens: 0, output_tokens: 5, total_tokens: 7, secret: 'fixture' } }), { input: 0, output: 5, total: 7 });
    assert.deepEqual(readModelUsage({ usage: { prompt_tokens: 9, completion_tokens: 2 } }), { input: 9, output: 2 });
    assert.deepEqual(readModelUsage({ usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 30 } }), { input: 20, output: 8, total: 30 });
    assert.deepEqual(readVideoModelUsage({ code: 0, data: { response: { usage: { total_tokens: 15 } } } }), { total: 15 });
    assert.equal(readModelUsage({ usage: { input_tokens: -1, output_tokens: '32', total_tokens: 0.5 }, credits: 9 }), undefined);
});

test('does not estimate a total when one part is missing', () => {
    assert.equal(modelUsageTotal({ input: 6 }), undefined);
    assert.equal(modelUsageTotal({ input: 6, output: 0 }), 6);
    assert.equal(modelUsageTotal({ input: 6, output: 1, total: 10 }), 10);
    assert.equal(modelUsageTotal({ input: Number.MAX_SAFE_INTEGER, output: 1 }), undefined);
});
