import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const { createMediaTools } = createRequire(import.meta.url)('../desktop/media-tools.cjs');
const binaries = resolve('desktop/media-bin');
const binary = name => join(binaries, name + (process.platform === 'win32' ? '.exe' : ''));
const exec = promisify(execFile);
const probe = async file => JSON.parse((await exec(binary('ffprobe'), ['-v','error','-show_streams','-show_format','-of','json',file])).stdout);
const frames = async file => JSON.parse((await exec(binary('ffprobe'), ['-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=best_effort_timestamp_time,pkt_duration_time,duration_time','-of','json',file])).stdout).frames;

test('native runtime loads offline and exits cleanly on an isolated FFmpeg frame', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'canvas-native-'));
    try {
        await exec(binary('ffmpeg'), ['-nostdin','-y','-f','lavfi','-i','testsrc2=s=32x24:r=5','-frames:v','1','frame-000000001.png'], {cwd});
        const {stderr} = await exec(binary('oneyes-upscale'), ['1','32','24'], {cwd,windowsHide:true});
        assert.match(stderr,/saved 0/);
        const output = await readFile(join(cwd,'native-000000000.png'));
        assert.deepEqual([output.readUInt32BE(16),output.readUInt32BE(20)],[96,72]);
    } finally { await rm(cwd,{recursive:true,force:true}); }
});

test('video upscale preserves VFR, last frame duration, rotation, all audio and exact chosen pixels; rejects invalid frames and cleans cancellation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-upscale-'));
    const events = [];
    const engine = createMediaTools({ directory: dir, binaries, changed: event => events.push(event) });
    const put = (id, path, bytes) => engine.request(new Request(`oneyes-canvas://app/media-tools/${id}/${path}`, { method:'PUT',body:bytes }));
    try {
        const source = join(dir,'source.mp4');
        const timeline=join(dir,'timeline.mp4');
        await exec(binary('ffmpeg'), ['-nostdin','-y','-f','lavfi','-i','testsrc2=s=32x24:r=5','-frames:v','3','-vf',"setpts='if(eq(N,2),3,N)/(5*TB)'",'-fps_mode:v','passthrough','-c:v','libx264','-pix_fmt','yuv420p',timeline]);
        await exec(binary('ffmpeg'), ['-nostdin','-y','-i',timeline,'-f','lavfi','-i','sine=frequency=440:duration=1.2','-f','lavfi','-i','sine=frequency=880:duration=1.2','-map','0:v','-map','1:a','-map','2:a','-c:v','copy','-c:a','aac',source]);
        const bytes = await readFile(source), expected = await frames(source);
        assert.equal(expected.length,3);
        const execute = async (file, scale, native = false) => {
            const original=await readFile(file), id=await engine.create('videoSuperResolution',1,{scale,native});
            await put(id,'input/0',original);
            const decoded = await engine.start(id);
            if (native) {
                assert.deepEqual(decoded.map(item=>item.kind), ['video'], 'no intermediate frames cross IPC');
                assert.ok(events.some(e => e.id === id && e.stage.startsWith('本机 AI 超采样')));
                await assert.rejects(put(id,'enhanced/0',Buffer.from('unexpected')),/无效/);
                await assert.rejects(engine.request(new Request(`oneyes-canvas://app/media-tools/${id}/output/frame-000000001.png`)),/无效/);
            }
            // Exercise the original transport separately. The actual WASM worker is covered in test:creator-codec.
            if (!native) for (const [index, frame] of decoded.entries()) {
                const response=await engine.request(new Request(`oneyes-canvas://app/media-tools/${id}/output/${frame.name}`));
                const input=join(dir,`input-${index}.png`), output=join(dir,`output-${index}.png`);
                await writeFile(input,Buffer.from(await response.arrayBuffer()));
                await exec(binary('ffmpeg'),['-nostdin','-y','-i',input,'-vf','scale=iw*3:ih*3',output]);
                await put(id,`enhanced/${index}`,await readFile(output));
            }
            const [result]=await engine.finish(id);
            if (native) assert.deepEqual(result,decoded[0]);
            const response=await engine.request(new Request(`oneyes-canvas://app/media-tools/${id}/output/${result.name}`));
            const saved=join(dir,`result-${scale}.mp4`); await writeFile(saved,Buffer.from(await response.arrayBuffer()));
            const info=await probe(saved), actual=await frames(saved), before=await probe(file), originalFrames=await frames(file);
            assert.equal(actual.length,originalFrames.length);
            actual.forEach((frame,index)=>assert.ok(Math.abs(Number(frame.best_effort_timestamp_time)-Number(actual[0].best_effort_timestamp_time)-(Number(originalFrames[index].best_effort_timestamp_time)-Number(originalFrames[0].best_effort_timestamp_time)))<0.000002));
            const duration=frame=>Number(frame.duration_time??frame.pkt_duration_time);
            assert.ok(Math.abs(duration(actual.at(-1))-duration(originalFrames.at(-1)))<0.000002,'last real frame keeps its complete duration');
            assert.equal(info.streams.filter(stream=>stream.codec_type==='audio').length,before.streams.filter(stream=>stream.codec_type==='audio').length);
            assert.ok(Math.abs(Number(info.format.duration)-Number(before.format.duration))<0.03,'audio tail is not truncated at video end');
            assert.deepEqual(await readFile(file),original);
            await engine.release(id);
            return info.streams.find(stream=>stream.codec_type==='video');
        };
        for (const native of [true,false]) for(const scale of [2,3]){const video=await execute(source,scale,native);assert.equal(video.width,32*scale);assert.equal(video.height,24*scale);}
        const rotated=join(dir,'rotated.mp4');await exec(binary('ffmpeg'),['-nostdin','-y','-display_rotation:v:0','90','-i',source,'-map','0','-c','copy',rotated]);
        for (const native of [true,false]) {
            const portrait=await execute(rotated,3,native);assert.equal(portrait.width,72);assert.equal(portrait.height,96);assert.ok(!portrait.side_data_list?.some(item=>item.rotation));
        }
        await assert.rejects(engine.create('videoSuperResolution',2,{scale:3}));
        await assert.rejects(engine.create('videoSuperResolution',1,{scale:4}));
        const invalid=await engine.create('videoSuperResolution',1,{scale:3});await put(invalid,'input/0',bytes);await engine.start(invalid);
        await assert.rejects(engine.finish(invalid),/全部视频帧/); await engine.release(invalid);
        const corrupt=await engine.create('videoSuperResolution',1,{scale:3});await put(corrupt,'input/0',bytes);await engine.start(corrupt);
        await assert.rejects(put(corrupt,'enhanced/0',Buffer.from('not png')),/尺寸或格式/);await engine.release(corrupt);
        const cancel=await engine.create('videoSuperResolution',1,{scale:3});await put(cancel,'input/0',bytes);
        const preparing=engine.start(cancel), rejection=assert.rejects(preparing,/取消|aborted/i);await engine.release(cancel);await rejection;
        assert.deepEqual(await readdir(join(dir,'media-work')),[]);
        let stopped;
        const aborting = createMediaTools({ directory: dir, binaries, changed: ({id, stage}) => {
            if (stage.startsWith('本机 AI 超采样')) stopped ||= aborting.release(id);
        }});
        const active=await aborting.create('videoSuperResolution',1,{scale:3,native:true});
        await aborting.request(new Request(`oneyes-canvas://app/media-tools/${active}/input/0`, { method:'PUT', body:bytes }));
        await assert.rejects(aborting.start(active),/取消|aborted/i);
        assert.ok(stopped);
        await stopped;
        await aborting.close();
        assert.deepEqual(await readdir(join(dir,'media-work')),[]);
    } finally { await engine.close(); await rm(dir,{recursive:true,force:true}); }
});

test('a missing helper or incomplete native output falls back to the same decoded frames, except on cancellation', async () => {
    const { prepareUpscale } = createRequire(import.meta.url)('../desktop/video-upscale.cjs');
    const path = await mkdtemp(join(tmpdir(), 'canvas-兼容 fallback-'));
    try {
        for (const failure of ['missing', 'partial', 'invalid', 'cancel']) {
            const job = { controller: new AbortController(), path, options:{ native:true, scale:2 } };
            const stages = [], runs = [];
            const prepare = prepareUpscale(job, {
                input: ()=>'input-0', output: async (_,name,kind)=>({name,kind}), notify: (_,stage)=>stages.push(stage),
                probe: async ()=>({video:{},fps:1,width:2,height:2,startTime:0}),
                run: async (_,name,args,line) => {
                    runs.push(name);
                    if(name==='ffprobe') return JSON.stringify({frames:[{best_effort_timestamp_time:0,duration_time:1}]});
                    if(name==='ffmpeg') return writeFile(join(path,'frame-000000001.png'),'original');
                    if(failure==='missing') throw Error('ENOENT');
                    if(failure==='cancel') { job.controller.abort(); throw Error('cancel'); }
                    await writeFile(join(path,'native-000000000.png'),'partial');
                    if(failure==='invalid') line('saved 0');
                },
            });
            if (failure === 'cancel') {
                await assert.rejects(prepare, {name:'AbortError'});
                assert.ok(!stages.some(stage=>stage.includes('兼容模式')));
            } else {
                assert.deepEqual(await prepare, [{name:'frame-000000001.png', kind:'image',time:0}]);
                assert.equal(job.upscale.mode,'worker');
                assert.ok(stages.some(stage=>stage.includes('兼容模式')));
            }
            assert.deepEqual(runs, ['ffprobe','ffmpeg','oneyes-upscale']);
            assert.deepEqual(await readdir(path),['frame-000000001.png']);
        }
    } finally { await rm(path,{recursive:true,force:true}); }
});
