const { join } = require('node:path');
const { writeFile } = require('node:fs/promises');
const { pngResult } = require('./image-upscale.cjs');

function studioOptions(operation, count, o) {
    if (operation === 'captureFrame') {
        if (count !== 1 || !['first', 'last', 'current'].includes(o.position) || !Number.isFinite(o.time) || o.time < 0)
            throw Error('无效的截帧位置');
        return { position: o.position, time: o.time };
    }
    const { tool } = o;
    if (tool === 'cutout' && count === 1) return { tool };
    if (tool === 'color' && (count === 1 || count === 2)) {
        const { exposure = 0, contrast = 1, temperature = 0 } = o;
        if (![exposure, contrast, temperature].every(Number.isFinite) || contrast < 0) throw Error('调色参数无效');
        return { tool, reference: count === 2, exposure, contrast, temperature };
    }
    if (tool === 'board' && Array.isArray(o.titles) && o.titles.length === count && o.titles.every(t => typeof t === 'string')) {
        const { columns = Math.ceil(Math.sqrt(count)), gap = 24, labels = true } = o;
        if (!Number.isSafeInteger(columns) || columns < 1 || !Number.isSafeInteger(gap) || gap < 0 || typeof labels !== 'boolean')
            throw Error('请填写有效的列数和间距');
        return { tool, columns, gap, labels, titles: o.titles };
    }
    if (tool === 'compose' && Array.isArray(o.layers) && o.layers.length === count) {
        const layers = o.layers.map(({ x = 0, y = 0, scale = 1, opacity = 1, blend = 'source-over' }) => {
            if (![x, y, scale, opacity].every(Number.isFinite) || scale <= 0 || opacity < 0 || opacity > 1 ||
                !['source-over', 'multiply', 'screen'].includes(blend)) throw Error('请检查图层位置、缩放、透明度和混合模式');
            return { x, y, scale, opacity, blend };
        });
        return { tool, layers };
    }
    throw Error('请检查图片和处理方式');
}

async function studioImage(job, { run, notify, output }) {
    await writeFile(join(job.path, 'studio.json'), JSON.stringify(job.options), { flag: 'wx', mode: 0o600 });
    notify(job, { cutout: '加载本机抠图模型', color: '正在调整原图色彩', board: '正在拼合分镜', compose: '正在合成图层' }[job.options.tool]);
    const summary = await run(job, 'oneyes-upscale', ['studio'], line => {
        if (line === 'stage infer') notify(job, 'U²-Netp 正在识别主体');
        if (line === 'stage encode') notify(job, '正在编码无损 PNG');
    });
    job.controller.signal.throwIfAborted();
    if (summary.trim() === 'compatibility') return [];
    const [width, height] = summary.trim().split(' ').map(Number);
    if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('图片尺寸无效');
    return pngResult(job, output, width, height);
}

// Packet order is not presentation order for B-frames. Scan timestamps as a
// stream, then accurately seek and decode one frame, including variable FPS.
async function captureFrame(job, { input, run, output, probe }) {
    const src = input(job, 0);
    const { startTime, width, height, video } = await probe(job, src);
    const { position, time } = job.options;
    if (video.sample_aspect_ratio && !['1:1', 'N/A'].includes(video.sample_aspect_ratio)) return [];
    let seek = 0;
    if (position !== 'first') {
        const target = position === 'last' ? Infinity : time;
        let best = -Infinity;
        await run(job, 'ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,flags',
            '-of', 'csv=p=0', src], undefined, line => {
            const [value, flags] = line.split(',');
            const pts = Number(value) - startTime;
            if (value && Number.isFinite(pts) && !flags?.includes('D') && pts <= target && pts > best) best = pts;
        });
        if (best === -Infinity) return [];
        seek = Math.max(0, best);
    }
    await run(job, 'ffmpeg', ['-nostdin', '-v', 'error', '-ss', seek.toFixed(6), '-i', src,
        '-map', '0:v:0', '-an', '-frames:v', '1', '-fps_mode', 'passthrough', '-update', '1', 'result.png']);
    return pngResult(job, output, width, height);
}

module.exports = { studioOptions, studioImage, captureFrame };
