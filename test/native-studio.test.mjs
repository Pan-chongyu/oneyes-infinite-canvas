import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createWorkspace } from '../desktop/workspace.cjs';
import { createMediaTools } from '../desktop/media-tools.cjs';

const binaries = fileURLToPath(new URL('../desktop/media-bin/', import.meta.url));
const binary = name => join(binaries, name + (process.platform === 'win32' ? '.exe' : ''));
const native = existsSync(binary('oneyes-upscale')) && existsSync(binary('ffmpeg')) ? test : test.skip;
const url = 'oneyes-canvas://app/media-tools/';
const ffmpeg = async args => (await promisify(execFile)(binary('ffmpeg'), ['-nostdin', '-v', 'error', ...args], { encoding: 'buffer', windowsHide: true })).stdout;
const png = (filter, fmt = 'png') => ffmpeg(['-f','lavfi','-i', filter, '-frames:v','1','-c:v',fmt,'-f','image2pipe','pipe:1']);

async function environment(t) {
    const directory = await mkdtemp(join(tmpdir(), 'canvas-studio-'));
    const db = join(directory, 'library'), events = [];
    const videos = new Map();
    let lib = createWorkspace(db, binaries, key => videos.get(key));
    const media = createMediaTools({ directory, binaries, original: (...args) => lib.original(...args), changed: e => events.push(e) });
    t.after(async () => {
        await media.close(); await lib.close();
        await rm(directory, { recursive: true, force: true });
    });
    async function save(key, data) {
        const store = key.startsWith('image:') ? 'image' : 'media';
        const token = await lib.call('write', { store, key, bytes: data.length, mime: 'application/octet-stream' });
        const res = await lib.request(new Request('oneyes-canvas://app/workspace/' + token, { method: 'PUT', body: data }));
        assert.equal(res.status, 204);
        return { store, key };
    }
    async function processMedia(options, inputs) {
        const id = await media.create(options.position ? 'captureFrame' : 'studioImage', inputs.length, options);
        try {
            for (const [index, data] of inputs.entries()) {
                if (Buffer.isBuffer(data)) {
                    const res = await media.request(new Request(url + id + '/input/' + index, { method: 'PUT', body: data }));
                    assert.equal(res.status, 204);
                } else assert.equal(await media.source(id, index, data), true);
            }
            const [output] = await media.start(id);
            if (!output) return null;
            const res = await media.request(new Request(url + id + '/output/' + output.name));
            const bytes = Buffer.from(await res.arrayBuffer());
            assert.equal(res.headers.get('Content-Type'), 'image/png');
            assert.equal(bytes.length, output.bytes);
            const path = join(directory, id + '.png');
            await writeFile(path, bytes);
            const rgba = await ffmpeg(['-i', path, '-pix_fmt','rgba','-f','rawvideo','pipe:1']);
            assert.equal(rgba.length, output.width * output.height * 4);
            return { ...output, rgba, pixel(x, y) { return [...rgba.subarray((y*output.width+x)*4,(y*output.width+x)*4+4)]; } };
        } finally { await media.release(id); }
    }
    return { media, processMedia, save, directory, events, videos, db,
        restart: async () => { await lib.close(); lib = createWorkspace(db, binaries, key => videos.get(key)); } };
}

native('studio: match colour, alpha, offset, layer order, blend, UTF-8 board labels and lossless dimensions', async t => {
    const { save, processMedia, restart, directory } = await environment(t);
    const base = await save('image:base', await png('color=c=0x285078:s=157x81,format=rgba'));
    const top = await png('color=c=0xC83264:s=51x41,format=rgba');
    await restart();
    const adjusted = await processMedia({ tool: 'color', temperature: 10, exposure: 1 }, [base]);
    assert.deepEqual(adjusted.pixel(2,1), [90,160,230,255]);
    const match = await processMedia({ tool: 'color' }, [base, top]);
    assert.deepEqual(match.pixel(0,0), [200,50,100,255]);
    const layers = await processMedia({ tool: 'compose', layers: [{}, { x: 8, y: -5, scale: 2, opacity: 0.5 }] }, [base,top]);
    assert.deepEqual([layers.width, layers.height], [157,81]);
    assert.deepEqual(layers.pixel(7,2), [40,80,120,255]);
    assert.ok(layers.pixel(9,2).every((v,i) => Math.abs(v-[120,65,110,255][i]) <= 1));
    for (const blend of ['multiply', 'screen']) {
        const mix = await processMedia({ tool: 'compose', layers: [{}, { blend }] }, [base,top]);
        assert.ok(Math.abs(mix.pixel(2,2)[0] - (blend === 'multiply' ? 31 : 209)) <= 1);
    }
    const grid = await processMedia({ tool:'board', gap: 5, columns: 1, titles:['中文分镜', 'Frame 2'] }, [base,top]);
    assert.deepEqual([grid.width,grid.height], [167,305]);
    assert.deepEqual(grid.pixel(1,1), [255,255,255,255]);
    assert.deepEqual(grid.pixel(6,6), [40,80,120,255]);
    assert.deepEqual(grid.pixel(80,200), [200,50,100,255]);
    assert.ok(grid.rgba.subarray(167*88*4,167*149*4).includes(34), 'caption has solid ink');
    const plain = await processMedia({ tool:'board', gap: 0, labels: false, titles:['一','二'] }, [top,top]);
    assert.deepEqual([plain.width,plain.height], [102,41]);
    assert.equal(await processMedia({ tool:'color' }, [await png('color=red:s=24x24,format=rgba64be')]), null);
    assert.deepEqual(await readdir(join(directory,'media-work')), []);
});

native('real U²-Netp mask keeps the source resolution, colour and original transparency', async t => {
    const { processMedia, events } = await environment(t);
    const subject = await png('color=c=black@0:s=241x193,format=rgba,drawbox=x=54:y=43:w=106:h=103:c=white@0.5:t=fill:replace=1');
    const out = await processMedia({ tool:'cutout' }, [subject]);
    assert.deepEqual([out.width,out.height], [241,193]);
    assert.equal(out.pixel(0,0)[3], 0);
    assert.ok(out.pixel(115,100)[3] > 0);
    assert.deepEqual(out.pixel(115,100).slice(0,3), [255,255,255]);
    assert.ok(!out.rgba.some((v,i) => i%4 === 3 && v > 128));
    assert.ok(events.some(event => event.stage.includes('U²-Netp')));
});

native('direct input rejects tampered files, invalid jobs, stale revisions and duplicate attachments', async t => {
    const { media, save, db, directory } = await environment(t);
    const ref = await save('image:check', await png('color=green:s=23x21,format=rgba'));
    await assert.rejects(media.create('studioImage', 1, { tool: 'compose', layers: [{ opacity: 2 }] }));
    await assert.rejects(media.create('captureFrame', 1, { position: 'current', time: NaN }));
    await assert.rejects(media.create('studioImage', 1, { tool: 'board', titles: ['x'], columns: 0 }));
    const id = await media.create('studioImage', 1, { tool: 'color' });
    await assert.rejects(media.source(id, -1, ref));
    assert.equal(await media.source(id, 0, { store: 'image', key: 'image:missing' }), false);
    assert.equal(await media.source(id, 0, ref), true);
    await assert.rejects(media.source(id, 0, ref));
    await media.release(id);
    const files = join(db,'originals'), file = join(files,(await readdir(files))[0]);
    const bytes = await readFile(file);
    bytes[10] ^= 1;
    await writeFile(file, bytes);
    const bad = await media.create('studioImage', 1, { tool: 'color' });
    await assert.rejects(media.source(bad, 0, ref), /原件/);
    await assert.rejects(media.start(bad));
    await media.release(bad);
    const cancelled = await media.create('studioImage', 1, { tool:'cutout' });
    const attaching = media.source(cancelled,0,ref);
    await Promise.all([assert.rejects(attaching), media.release(cancelled)]);
    assert.deepEqual(await readdir(join(directory,'media-work')), []);
});

native('capture actual first, paused and terminal presentation frames, including a rotated locally saved movie', async t => {
    const { save, directory, processMedia, videos } = await environment(t);
    const path = join(directory,'synthetic.mp4'), timeline = join(directory, 'timeline.mkv');
    // Encode the five frames before muxing to MP4. When encoding straight
    // to MP4, FFmpeg 7.0.2 can write an edit list that discards frame 5.
    await ffmpeg(['-f','lavfi','-i','testsrc2=size=96x64:rate=5','-frames:v','5',
        '-vf',"setpts='if(gte(N,3),N+2,N)/(5*TB)'",'-fps_mode:v','passthrough',
        '-c:v','libx264','-bf','2','-pix_fmt','yuv420p',timeline]);
    await ffmpeg(['-i', timeline, '-map', '0:v:0', '-c', 'copy', path]);
    const ref = await save('video:clip',await readFile(path));
    const probe = await promisify(execFile)(binary('ffprobe'), ['-v','error','-select_streams','v:0','-show_entries',
        'frame=best_effort_timestamp_time','-of','json',path], { windowsHide:true });
    assert.deepEqual(JSON.parse(probe.stdout).frames.map(frame => Number(frame.best_effort_timestamp_time)), [0,0.2,0.4,1,1.2]);
    // Decode the reference sequentially without seeking. Use PNG for both
    // sides so RGB24 vs RGBA SIMD rounding cannot masquerade as a wrong frame.
    await ffmpeg(['-i',path,'-map','0:v:0','-fps_mode:v','passthrough','-start_number','0',join(directory,'ref-%d.png')]);
    const all = [];
    for (let i=0; i<5; i++) all.push(await ffmpeg(['-i',join(directory,'ref-'+i+'.png'),'-pix_fmt','rgba','-f','rawvideo','pipe:1']));
    assert.equal(new Set(all.map(data => createHash('sha256').update(data).digest('hex'))).size,5);
    for (const [position,time,index] of [['first',1,0],['current',0.91,2],['current',1,3],['last',0,4]]) {
        const frame = await processMedia({ position, time },[ref]);
        assert.ok(frame.rgba.equals(all[index]), position+' @ '+time+' yielded frame '+all.findIndex(data=>data.equals(frame.rgba)));
    }
    const rotated = join(directory, 'rotated.mp4');
    await ffmpeg(['-display_rotation:v:0','90','-i',path,'-map','0','-c','copy',rotated]);
    const key = '11111111-1111-1111-1111-111111111111', data = await readFile(rotated);
    videos.set(key, { file:key, video:rotated, bytes:data.length, digest:createHash('sha256').update(data).digest('hex'), mime:'video/mp4' });
    const shot = await processMedia({position:'last',time:0},[{store:'media',key:'video-job:'+key}]);
    assert.deepEqual([shot.width,shot.height], [64,96]);
});
