const { join } = require('node:path');
const { readdir, writeFile, open, rm } = require('node:fs/promises');

async function validateFrame(file, meta) {
    const handle = await open(file, 'r');
    try {
        const header = Buffer.alloc(24), { bytesRead } = await handle.read(header, 0, 24, 0);
        if (bytesRead !== 24 || !header.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) || header.toString('ascii', 12, 16) !== 'IHDR' || header.readUInt32BE(16) !== meta.width * 3 || header.readUInt32BE(20) !== meta.height * 3) throw Error('AI 增强帧尺寸或格式不正确，已停止处理');
    } finally { await handle.close(); }
}

const frameFile = (engine, index) => engine + '-' + String(index).padStart(9, '0') + '.png';
async function nativeFrames(job, run, notify) {
    const { meta, frames } = job.upscale;
    let saved = 0;
    await run(job, 'oneyes-upscale', [frames.length, meta.width, meta.height].map(String), line => {
        if (line === 'saved ' + saved) { saved++; return; }
        const tile = /^tile (\d+) (\d+) (\d+)$/.exec(line);
        if (tile && Number(tile[1]) === saved && Number(tile[3]) > 0) {
            notify(job, `本机 AI 超采样 · 第 ${saved + 1} / ${frames.length} 帧`, (saved + Number(tile[2]) / Number(tile[3])) / frames.length * 100);
        }
    });
    if (saved !== frames.length) throw Error('原生超采样未完成');
    for (let i = 0; i < saved; i++) {
        job.controller.signal.throwIfAborted();
        await validateFrame(join(job.path, frameFile('native', i)), meta);
    }
}

// Only locally generated PNG names and probed timestamps enter this concat file.
async function prepareUpscale(job, { run, input, output, probe, notify }) {
    const meta = await probe(job, input(job, 0));
    if (['smpte2084', 'arib-std-b67'].includes(meta.video.color_transfer) || /^(yuva|rgba|bgra|gbrap)/.test(meta.video.pix_fmt || '') || meta.video.tags?.alpha_mode === '1') throw Error('当前视频超采样支持 SDR 不透明视频；HDR 或透明视频请先显式转换，原素材保持不变');
    const timing = JSON.parse(await run(job, 'ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time,pkt_duration_time,duration_time,width,height', '-of', 'json', input(job, 0)]));
    const origin = Number(timing.frames[0]?.best_effort_timestamp_time);
    const frames = timing.frames.map(frame => ({ time: Number(frame.best_effort_timestamp_time) - origin, duration: Number(frame.duration_time ?? frame.pkt_duration_time) }));
    if (!frames.length || frames.some((frame, index) => !Number.isFinite(frame.time) || index && frame.time <= frames[index - 1].time)) throw Error('视频时间轴不完整，无法保持原始帧顺序；原素材保持不变');
    const end = Number(meta.video.duration);
    const last = frames.at(-1);
    if (!(last.duration > 0)) last.duration = Number.isFinite(end) && end > last.time ? end - last.time : 1 / meta.fps;
    if (!Number.isFinite(last.duration) || !(last.duration > 0)) throw Error('无法确定视频末帧时长，已停止处理');
    notify(job, '正在读取原始视频帧');
    await run(job, 'ffmpeg', ['-nostdin', '-y', '-i', input(job, 0), '-map', '0:v:0', '-fps_mode:v', 'passthrough', join(job.path, 'frame-%09d.png')], line => {
        const match = /frame=\s*(\d+)/.exec(line);
        if (match) notify(job, '正在读取原始视频帧', Number(match[1]) / frames.length * 100);
    });
    const names = (await readdir(job.path)).filter(name => /^frame-\d+\.png$/.test(name)).sort((a, b) => Number(a.slice(6, -4)) - Number(b.slice(6, -4)));
    if (names.length !== frames.length) throw Error('原视频帧数与时间轴不一致，已停止处理');
    const [sarN, sarD] = String(meta.video.sample_aspect_ratio || '1:1').split(':').map(Number);
    const sar = sarN > 0 && sarD > 0 ? [sarN, sarD] : [1, 1];
    const rotation = Number(meta.video.side_data_list?.find(item => item.rotation !== undefined)?.rotation ?? meta.video.tags?.rotate ?? 0);
    if (Math.abs(rotation % 180) === 90) sar.reverse();
    job.upscale = { meta, frames, offset: origin - meta.startTime, sar: sar.join('/'), uploads: new Map(), mode: 'preparing' };
    if (job.options.native === true) {
        try {
            await nativeFrames(job, run, notify);
            job.upscale.mode = 'native';
        } catch {
            // Only local inference can fall back. Never restart cancellation, decode or mux failures.
            job.controller.signal.throwIfAborted();
            for (const file of await readdir(job.path)) {
                if (/^native-\d+\.png$/.test(file)) await rm(join(job.path, file), { force: true });
            }
            job.controller.signal.throwIfAborted();
            notify(job, '已切换至本机兼容模式，画面尺寸不变');
        }
        if (job.upscale.mode === 'native') return finishUpscale(job, { run, input, output, probe, notify });
    }
    const results = [];
    for (const [index, name] of names.entries()) {
        job.controller.signal.throwIfAborted();
        results.push({ ...await output(job, name, 'image'), time: frames[index].time });
    }
    job.upscale.mode = 'worker';
    return results;
}

async function finishUpscale(job, { run, input, output, probe, notify }) {
    const state = job.upscale;
    if (!state || (state.mode !== 'native' && state.uploads.size !== state.frames.length)) throw Error('请等待全部视频帧完成 AI 增强');
    await Promise.all(state.uploads.values());
    const { meta, frames } = state;
    const filename = index => frameFile(state.mode === 'native' ? 'native' : 'enhanced', index);
    const timeline = ['ffconcat version 1.0'];
    for (const [index, frame] of frames.entries()) {
        const duration = frames[index + 1] ? frames[index + 1].time - frame.time : frame.duration;
        timeline.push(`file '${filename(index)}'`, 'option framerate 1000000', `duration ${duration.toFixed(6)}`);
    }
    // A terminal frame supplies the last real frame's duration. Remove it with a
    // lossless remux before adding audio; -frames on the final mux would truncate audio.
    timeline.push(`file '${filename(frames.length - 1)}'`, 'option framerate 1000000');
    await writeFile(join(job.path, 'upscale-frames.txt'), timeline.join('\n'));
    const width = meta.width * job.options.scale, height = meta.height * job.options.scale;
    const filter = [job.options.scale === 2 && `scale=${width}:${height}:flags=lanczos`, `setsar=${state.sar}`].filter(Boolean).join(',');
    notify(job, '正在封装 AI 超采样视频');
    const encoded = join(job.path, 'upscale-encoded.mp4'), trimmed = join(job.path, 'upscale-video.mp4');
    await run(job, 'ffmpeg', ['-nostdin', '-y', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'concat,png_pipe', '-f', 'concat', '-safe', '0', '-i', join(job.path, 'upscale-frames.txt'), '-an', '-vf', filter, '-fps_mode:v', 'passthrough', '-enc_time_base:v', '1:1000000', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-bf', '0', '-pix_fmt', width % 2 || height % 2 ? 'yuv444p' : 'yuv420p', '-video_track_timescale', '1000000', encoded]);
    await run(job, 'ffmpeg', ['-nostdin', '-y', '-i', encoded, '-map', '0:v:0', '-c', 'copy', '-frames:v', String(frames.length), trimmed]);
    const name = `AI-video-ESPCN-${job.options.scale}x.mp4`;
    await run(job, 'ffmpeg', ['-nostdin', '-y', '-itsoffset', String(state.offset), '-i', trimmed, '-i', input(job, 0), '-map', '0:v:0', '-map', '1:a?', '-map_metadata', '1', '-metadata:s:v:0', 'rotate=0', '-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart', join(job.path, name)]);
    const actual = await probe(job, join(job.path, name));
    const check = JSON.parse(await run(job, 'ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=best_effort_timestamp_time,pkt_duration_time,duration_time', '-of', 'json', join(job.path, name)]));
    const times = check.frames.map(frame => Number(frame.best_effort_timestamp_time));
    // MP4 rounds to its microsecond track clock; compare at that representable precision.
    if (actual.width !== width || actual.height !== height || actual.audios.length !== meta.audios.length || times.length !== frames.length || times.some((time, index) => Math.abs((time - times[0]) - frames[index].time) > 0.000002)) throw Error('超采样结果的尺寸、时间轴或音轨校验失败，已停止保存；原素材保持不变');
    notify(job, '视频 AI 超采样完成', 100);
    return [await output(job, name, 'video')];
}
module.exports = { prepareUpscale, finishUpscale, validateFrame };
