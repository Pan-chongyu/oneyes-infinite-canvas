const { open } = require('node:fs/promises');
const { join } = require('node:path');

function validatePhoto(count, options) {
    if (![1, 2].includes(count) || ![2, 3, 4, '8k'].includes(options?.scale) ||
        !['natural', 'texture', 'graphic', 'portrait'].includes(options.detail) ||
        (options.ultra !== undefined && typeof options.ultra !== 'boolean')) {
        throw Error('请选择有效的图片超分参数');
    }
}

const labels = {
    decode: '正在读取原图', photo: '8K 重建 · 恢复细纹', guide: '正在融合原图与模型细节',
    infer: '正在重建图片细节', refine: '8K 超精细 · 正在重建纹理', encode: '正在编码无损 PNG',
};

async function enhancePhoto(job, { run, output, notify }) {
    const { scale, detail, ultra } = job.options;
    let stage = labels.decode;
    const args = ['photo', String(scale), detail, ultra === true ? '1' : '0', String(job.count)];
    const summary = await run(job, 'oneyes-upscale', args, line => {
        const [op, value, count] = line.split(' ');
        if (op === 'stage' && Object.hasOwn(labels, value)) {
            stage = labels[value];
            notify(job, stage);
        }
        if (op === 'tile' && +value > 0 && +value <= +count) notify(job, stage + ' · ' + value + ' / ' + count, 100 * value / count);
    });
    job.controller.signal.throwIfAborted();
    const dims = summary.trim().split(' ').map(Number);
    const [w, h, width, height] = dims;
    const target = n => scale === '8k' ? Math.round(n * 7680 / Math.max(w, h)) : n * scale;
    if (dims.length !== 4 || !dims.every(n => Number.isSafeInteger(n) && n > 0) || width !== target(w) || height !== target(h)) {
        throw Error('图片超分输出尺寸不符');
    }
    return pngResult(job, output, width, height);
}

async function pngResult(job, output, width, height) {
    const file = await open(join(job.path, 'result.png'), 'r');
    try {
        const header = Buffer.alloc(24);
        const { bytesRead } = await file.read(header, 0, header.length, 0);
        if (bytesRead !== header.length || header.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
            header.toString('latin1', 12, 16) !== 'IHDR' || header.readUInt32BE(16) !== width || header.readUInt32BE(20) !== height) {
            throw Error('无法验证原尺寸 PNG 结果');
        }
    } finally { await file.close(); }
    return [{ ...await output(job, 'result.png', 'image'), width, height }];
}
module.exports = { enhancePhoto, validatePhoto, pngResult };
