const { app, BrowserWindow, protocol, net, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { resolve } = require('node:path');
const { join } = require('node:path');
const { readFile, writeFile, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { route } = require('../../desktop/protocol.cjs');
const { createMediaTools } = require('../../desktop/media-tools.cjs');
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
app.whenReady().then(async () => {
    const root = resolve('web/dist'), files = readdirSync(resolve(root, 'assets'));
    const ai = files.find(name => /^creator-ai\.worker-.+\.js$/.test(name));
    const compose = files.find(name => /^creator-compose\.worker-.+\.js$/.test(name));
    assert.ok(ai && compose);
    const localRequests = [];
    const directory = await mkdtemp(join(tmpdir(), 'canvas-upscale-codec-')), binaries = resolve('desktop/media-bin');
    const binary = name => join(binaries, name + (process.platform === 'win32' ? '.exe' : ''));
    const media = createMediaTools({ directory, binaries });
    const fixtureWidth = 233, fixtureHeight = 229;
    async function nativeFrame(request) {
        await writeFile(join(directory, 'frame-000000001.png'), new Uint8Array(await request.arrayBuffer()));
        await exec(binary('oneyes-upscale'), ['1', String(fixtureWidth), String(fixtureHeight)], { cwd: directory, windowsHide: true });
        return new Response(await readFile(join(directory, 'native-000000000.png')), { headers: { 'Content-Type': 'image/png' } });
    }
    protocol.handle('oneyes-canvas', request => {
        if (request.url === 'oneyes-canvas://app/native-frame' && request.method === 'POST') return nativeFrame(request);
        if (new URL(request.url).pathname.startsWith('/media-tools/')) return media.request(request);
        if (new URL(request.url).pathname === '/') return new Response('<main>Isolated creator tool test</main>', { headers: { 'Content-Type': 'text/html' } });
        const { file } = route(request.url, root);
        assert.ok(file); localRequests.push(file);
        return net.fetch(file);
    });
    const win = new BrowserWindow({ show: false, webPreferences: { preload: resolve('desktop/preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const trusted = event => assert.equal(event.sender, win.webContents);
    ipcMain.handle('media:create', (event,...args)=>{trusted(event);return media.create(...args);});
    for(const operation of ['start','finish'])ipcMain.handle('media:'+operation,async(event,id)=>{trusted(event);try{return {data:await media[operation](id)};}catch(error){return {error:error.message};}});
    ipcMain.handle('media:release',(event,id)=>{trusted(event);return media.release(id);});
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: /^https?:/.test(details.url) }));
    try {
        await win.loadURL('oneyes-canvas://app/');
        const result = await win.webContents.executeJavaScript(`(async () => {
            const surface = (w,h) => { const canvas = new OffscreenCanvas(w,h); return {canvas,ctx:canvas.getContext('2d',{willReadFrequently:true})}; };
            const process = async (script, data) => {
                const worker = new Worker('/assets/'+script, {type:'module'});
                try { return await new Promise((resolve,reject) => {
                    worker.onmessage=({data}) => { if(data.stage)return; data.blob ? resolve(data.blob) : reject(Error(data.error)); };
                    worker.onerror=event=>reject(Error(event.message)); worker.postMessage(data);
                }); } finally {worker.terminate();}
            };
            const input = surface(201,33);
            input.ctx.fillStyle='#51759b';input.ctx.fillRect(0,0,201,33);
            for(let x=0;x<201;x+=4){input.ctx.fillStyle=x%8?'#111111':'#eeeeee';input.ctx.fillRect(x,0,2,20);}
            const blob=await input.canvas.convertToBlob({type:'image/png'});
            const enhanced=await process('${ai}',{operation:'superResolution',blob});
            const bitmap=await createImageBitmap(enhanced), original=surface(bitmap.width,bitmap.height);
            original.ctx.drawImage(await createImageBitmap(blob),0,0,bitmap.width,bitmap.height);
            const bilinear=original.ctx.getImageData(0,0,bitmap.width,bitmap.height).data;
            original.ctx.clearRect(0,0,bitmap.width,bitmap.height);original.ctx.drawImage(bitmap,0,0);
            const neural=original.ctx.getImageData(0,0,bitmap.width,bitmap.height).data;
            let difference=0;for(let i=0;i<neural.length;i+=4)difference+=Math.abs(neural[i]-bilinear[i]);
            // The same source pixels must agree when a tile boundary moves. Compare
            // both internal crossings and partial edge tiles with a single-tile crop.
            const texture=surface(449,451),texturePixels=texture.ctx.createImageData(449,451);
            for(let y=0;y<451;y++)for(let x=0;x<449;x++){
                const value=Math.round(128+48*Math.sin(x*.17)+45*Math.cos(y*.11)+(x+y)%19);
                texturePixels.data.set([value,value,value,255],(y*449+x)*4);
            }
            texture.ctx.putImageData(texturePixels,0,0);
            const tiled=await createImageBitmap(await process('${ai}',{operation:'superResolution',blob:await texture.canvas.convertToBlob({type:'image/png'})}));
            const full=surface(tiled.width,tiled.height);full.ctx.drawImage(tiled,0,0);tiled.close();
            const seams=[];
            for(const [x,y,side] of [[176,176,96],[384,384,64]]){
                const patch=surface(side,side);patch.ctx.drawImage(texture.canvas,x,y,side,side,0,0,side,side);
                const reference=await createImageBitmap(await process('${ai}',{operation:'superResolution',blob:await patch.canvas.convertToBlob({type:'image/png'})}));
                const single=surface(reference.width,reference.height);single.ctx.drawImage(reference,0,0);reference.close();
                const margin=8,size=(side-2*margin)*3;
                const expected=single.ctx.getImageData(margin*3,margin*3,size,size).data;
                const actual=full.ctx.getImageData((x+margin)*3,(y+margin)*3,size,size).data;
                let maximum=0,total=0;
                for(let i=0;i<actual.length;i++){const delta=Math.abs(actual[i]-expected[i]);maximum=Math.max(maximum,delta);total+=delta;}
                seams.push({maximum,mean:total/actual.length});
            }
            const subject=surface(80,60);subject.ctx.fillStyle='white';subject.ctx.fillRect(0,0,80,60);subject.ctx.fillStyle='#223355';subject.ctx.beginPath();subject.ctx.ellipse(40,30,18,24,0,0,Math.PI*2);subject.ctx.fill();
            subject.ctx.clearRect(0,0,1,1);
            const removed=await process('${ai}',{operation:'cutout',blob:await subject.canvas.convertToBlob({type:'image/png'})});
            const cut=await createImageBitmap(removed);subject.ctx.clearRect(0,0,80,60);subject.ctx.drawImage(cut,0,0);
            const alpha=subject.ctx.getImageData(0,0,80,60).data;
            let low=255,high=0;for(let i=3;i<alpha.length;i+=4){low=Math.min(low,alpha[i]);high=Math.max(high,alpha[i]);}
            const transparent=surface(19,11),colored=transparent.ctx.createImageData(19,11);
            for(let y=0;y<11;y++)for(let x=0;x<19;x++)colored.data.set([255,x%2?40:0,y%2?200:0,Math.round(x/18*255)],(y*19+x)*4);
            transparent.ctx.putImageData(colored,0,0);
            const colorBlob=await transparent.canvas.convertToBlob({type:'image/png'});
            const colorResult=await createImageBitmap(await process('${ai}',{operation:'superResolution',blob:colorBlob}));
            const colorOutput=surface(57,33);colorOutput.ctx.drawImage(colorResult,0,0);colorResult.close();
            const colorPixels=colorOutput.ctx.getImageData(0,0,57,33).data;
            // Match production's PNG decode and CPU readback surface. A GPU-backed
            // renderer canvas uses a different high-quality resampler on macOS.
            const alphaReference=surface(57,33),alphaBitmap=await createImageBitmap(colorBlob);
            alphaReference.ctx.imageSmoothingEnabled=true;alphaReference.ctx.imageSmoothingQuality='high';alphaReference.ctx.drawImage(alphaBitmap,0,0,57,33);alphaBitmap.close();
            const expectedAlpha=alphaReference.ctx.getImageData(0,0,57,33).data;
            let alphaDelta=0;for(let i=3;i<colorPixels.length;i+=4)alphaDelta=Math.max(alphaDelta,Math.abs(colorPixels[i]-expectedAlpha[i]));
            const pixel=surface(1,1);pixel.ctx.fillStyle='#ff3030';pixel.ctx.fillRect(0,0,1,1);
            const tiny=await createImageBitmap(await process('${ai}',{operation:'superResolution',blob:await pixel.canvas.convertToBlob({type:'image/png'})}));
            // Compare actual pre-encode RGB, including partial tiles, saturated colours
            // and both 214-pixel joins. A plain resize must not pass as neural inference.
            const nativeComparison = await (async () => {
                const w=${fixtureWidth},h=${fixtureHeight},W=w*3,H=h*3,frame=surface(w,h);
                const input=frame.ctx.createImageData(w,h);
                for(let y=0;y<h;y++)for(let x=0;x<w;x++){
                    const v=Math.round(128+52*Math.sin(x*.27)+36*Math.cos(y*.13)+((x^y)&2?22:-22));
                    const band=(Math.floor(x/27)+Math.floor(y/23))%4;
                    input.data.set(band===0?[255,v,0,255]:band===1?[0,v,255,255]:[v,v,v,255],(y*w+x)*4);
                }
                frame.ctx.putImageData(input,0,0);
                const source=await frame.canvas.convertToBlob({type:'image/png'});
                const read=async (blob,resize=false)=>{
                    const bitmap=await createImageBitmap(blob),out=surface(W,H);
                    if(!resize&&(bitmap.width!==W||bitmap.height!==H))throw Error('Unexpected native or WASM frame size');
                    out.ctx.imageSmoothingQuality='high';out.ctx.drawImage(bitmap,0,0,W,H);bitmap.close();
                    return out.ctx.getImageData(0,0,W,H).data;
                };
                const wasm=await read(await process('${ai}',{operation:'superResolution',blob:source}));
                const response=await fetch('oneyes-canvas://app/native-frame',{method:'POST',body:source});
                if(!response.ok)throw Error('Native video inference failed');
                const native=await read(await response.blob()),smooth=await read(source,true);
                let rgb=0,luma=0,chroma=0,seam=0,count=0,resize=0;
                for(let y=0;y<H;y++)for(let x=0;x<W;x++){
                    const i=(y*W+x)*4;
                    if(native[i+3]!==255)throw Error('Opaque video frame lost alpha');
                    const r=native[i]-wasm[i],g=native[i+1]-wasm[i+1],b=native[i+2]-wasm[i+2];
                    const dy=.299*r+.587*g+.114*b,error=(Math.abs(r)+Math.abs(g)+Math.abs(b))/3;
                    rgb+=error;luma+=Math.abs(dy);
                    chroma+=(Math.abs(r-dy)+Math.abs(g-dy)+Math.abs(b-dy))/3;
                    resize+=Math.abs(.299*(smooth[i]-wasm[i])+.587*(smooth[i+1]-wasm[i+1])+.114*(smooth[i+2]-wasm[i+2]));
                    if(Math.abs(x+.5-214*3)<5*3||Math.abs(y+.5-214*3)<5*3){seam+=error;count++;}
                }
                const n=W*H;
                return {rgbMAE:rgb/n,lumaMAE:luma/n,chromaMAE:chroma/n,seamMAE:seam/count,resizeLumaMAE:resize/n};
            })();
            // Ground truth is a deterministic pattern. Reduce it to the input
            // and check local and reference-guided output using the shipped worker.
            const photoMetrics = [];
            const nativePhoto = async (blob, scale, guide, detail, ultra) => {
                const media = window.oneYesDesktop.media;
                const id = await media.create('imageSuperResolution', guide ? 2 : 1, {scale,detail,ultra});
                const base = 'oneyes-canvas://app/media-tools/'+id;
                try {
                    for(const [i,file] of (guide?[blob,guide]:[blob]).entries()) {
                        const sent=await fetch(base+'/input/'+i,{method:'PUT',body:file});
                        if(!sent.ok)throw Error('Cannot stage native photo');
                    }
                    const res=await media.start(id);
                    if(res.error || res.data?.[0]?.name!=='result.png')throw Error(res.error||'Missing native photo');
                    const read=await fetch(base+'/output/result.png');
                    const output=await read.blob();
                    if(!read.ok||output.size!==res.data[0].bytes||output.type!=='image/png')throw Error('Incomplete native image');
                    return createImageBitmap(output);
                } finally { await media.release(id); }
            };
            const photo = async (source,scale,guide,detail='texture',ultra=false)=>{
                const blob = await source.canvas.convertToBlob({type:'image/png'});
                const bitmap = await createImageBitmap(await process('${ai}',{operation:'superResolution',blob,options:{scale,detail,guide,ultra}}));
                const native = await nativePhoto(blob,scale,guide,detail,ultra);
                if(native.width!==bitmap.width||native.height!==bitmap.height)throw Error('Still size changed');
                const out=surface(bitmap.width,bitmap.height);
                out.ctx.drawImage(bitmap,0,0);bitmap.close();
                const pixels=()=>out.ctx.getImageData(0,0,out.canvas.width,out.canvas.height).data;
                const workerPixels=pixels();
                out.ctx.clearRect(0,0,native.width,native.height);
                out.ctx.drawImage(native,0,0);native.close();
                const nativePixels=pixels();
                let error=0,aMax=0;
                for(let i=0;i<nativePixels.length;i+=4){
                    const alpha=workerPixels[i+3]/255;
                    aMax=Math.max(aMax,Math.abs(workerPixels[i+3]-nativePixels[i+3]));
                    for(let j=0;j<3;j++)error+=Math.abs(workerPixels[i+j]-nativePixels[i+j])*alpha;
                }
                photoMetrics.push({scale,detail,ultra,guide:Boolean(guide),rgbMAE:error/(nativePixels.length*0.75),aMax});
                return out;
            };
            const pattern=surface(230*4,65*4),truth=pattern.ctx.createImageData(pattern.canvas.width,pattern.canvas.height);
            for(let y=0;y<pattern.canvas.height;y++) for(let x=0;x<pattern.canvas.width;x++){
                const v=125+48*Math.cos(.028*x+.045*y)+26*Math.sin(.3*x-.12*y)+20*Math.sin(1.7*x+1.2*y);
                truth.data.set([v,v,v,255],(y*pattern.canvas.width+x)*4);
            }
            pattern.ctx.putImageData(truth,0,0);
            const lowRes=surface(230,65);
            lowRes.ctx.imageSmoothingQuality='high';lowRes.ctx.drawImage(pattern.canvas,0,0,230,65);
            const guide=await pattern.canvas.convertToBlob({type:'image/png'});
            const local=await photo(lowRes,4),fused=await photo(lowRes,4,guide);
            const errors=canvas=>{
                const p=canvas.ctx.getImageData(0,0,920,260).data;
                let mse=0;for(let i=0;i<p.length;i+=4)mse+=(p[i]-truth.data[i])**2;
                return mse/(p.length/4);
            };
            const quality={local:errors(local),guided:errors(fused)};
            // Use an odd-width thin panorama to exercise fractional tile
            // boundaries and real 8K PNG encoding on every runner architecture.
            const panorama=surface(487,17);
            panorama.ctx.fillStyle='#4e729a'; panorama.ctx.fillRect(0,0,487,17);
            panorama.ctx.clearRect(0,0,14,17);
            for(let i=50;i<400;i+=4){panorama.ctx.fillStyle='#eee';panorama.ctx.fillRect(i,0,1,17);}
            const wide=await photo(panorama,'8k',undefined,'texture',true), mid=wide.ctx.getImageData(0,100,wide.canvas.width,1).data;
            if(wide.canvas.width!==7680 || wide.canvas.height!==Math.round(7680*17/487)) throw Error('Wrong 8K aspect');
            if(mid[3]!==0 || mid[(7680-1)*4+3]!==255) throw Error('8K alpha lost');
            for(let i=400;i<7680;i++) if(mid[i*4+3]!==255) throw Error('8K tile gap');
            if(!mid.slice(1200*4,6000*4).some((v,i)=>i%4===0&&v>150)) throw Error('8K texture lost');
            // Compare repeated low-contrast lines crossing tile 210 with
            // identical interior lines, at a pixel-aligned scale of 16.
            wide.canvas.width=0;
            const cloth=surface(480,9), strips=cloth.ctx.createImageData(480,9);
            for(let y=0;y<9;y++) for(let x=0;x<480;x++) {
                const v=x<340 ? 136+9*Math.cos(x*Math.PI/4)+5*Math.sin((x+y)*Math.PI/2) : 136;
                strips.data.set([v,v,v,255],(y*480+x)*4);
            }
            cloth.ctx.putImageData(strips,0,0);
            const woven=await photo(cloth,'8k',undefined,'natural');
            const scan=woven.ctx.getImageData(0,72,7680,1).data;
            let seamError=0, contrast=0, flatError=0, samples=0;
            for(let i=200*16;i<220*16;i++){
                seamError+=Math.abs(scan[i*4]-scan[(i-96*16)*4]);
                contrast+=Math.abs(scan[i*4]-136);
                samples++;
            }
            for(let i=430*16;i<466*16;i++)flatError=Math.max(flatError,Math.abs(scan[i*4]-136));
            quality.texture={seam:seamError/samples,contrast:contrast/samples,flatError};
            woven.canvas.width=0;
            // A vertical strip crosses horizontal readback bands. Compare
            // identical periods straddling y=840 to detect feedback at the join.
            const vertical=surface(9,480);
            vertical.ctx.rotate(Math.PI/2);
            vertical.ctx.drawImage(cloth.canvas,0,-9);
            const fine=await photo(vertical,'8k',undefined,'natural',true);
            const column=fine.ctx.getImageData(71,0,1,7680).data;
            let seam=0, flat=0;
            for(let y=800;y<880;y++){
                seam+=Math.abs(column[y*4]-column[(y+128*8)*4]);
            }
            for(let y=430*16;y<466*16;y++)flat=Math.max(flat,Math.abs(column[y*4]-136));
            quality.outputBand={seam:seam/80,flat};
            fine.canvas.width=0;
            const photoSeams=[];
            const region=surface(50,49);region.ctx.drawImage(lowRes.canvas,175,8,50,49,0,0,50,49);
            const ref=surface(200,196);ref.ctx.drawImage(pattern.canvas,700,32,200,196,0,0,200,196);
            const refBlob=await ref.canvas.convertToBlob({type:'image/png'});
            for(const scale of [2,3,4]){
                const big=scale===4?fused:await photo(lowRes,scale,guide),small=await photo(region,scale,refBlob);
                if(big.canvas.width!==230*scale||big.canvas.height!==65*scale)throw Error('wrong final size');
                const a=big.ctx.getImageData(185*scale,18*scale,30*scale,29*scale).data;
                const b=small.ctx.getImageData(10*scale,10*scale,30*scale,29*scale).data;
                let max=0,sum=0;for(let i=0;i<a.length;i++){const delta=Math.abs(a[i]-b[i]);max=Math.max(max,delta);sum+=delta;}
                photoSeams.push({scale,max,mean:sum/a.length});
            }
            const opaque=surface(76,44);opaque.ctx.fillStyle='#fff';opaque.ctx.fillRect(0,0,76,44);
            const alphaPhoto=await photo(transparent,4,await opaque.canvas.convertToBlob()), alphaSample=surface(76,44);
            alphaSample.ctx.imageSmoothingQuality='high';
            const colorInput=await createImageBitmap(colorBlob);
            alphaSample.ctx.drawImage(colorInput,0,0,76,44);colorInput.close();
            const pa=alphaPhoto.ctx.getImageData(0,0,76,44).data,pb=alphaSample.ctx.getImageData(0,0,76,44).data;
            let photoAlpha=0;for(let i=3;i<pa.length;i+=4)photoAlpha=Math.max(photoAlpha,Math.abs(pa[i]-pb[i]));
            const base=surface(4,3);base.ctx.fillStyle='red';base.ctx.fillRect(0,0,4,3);
            const top=surface(1,1);top.ctx.fillStyle='blue';top.ctx.fillRect(0,0,1,1);
            const blobs=await Promise.all([base,top].map(v=>v.canvas.convertToBlob({type:'image/png'})));
            const merged=await process('${compose}',{blobs,layers:[{},{x:1,y:1,opacity:0.5}]});
            const image=await createImageBitmap(merged);base.ctx.clearRect(0,0,4,3);base.ctx.drawImage(image,0,0);
            let invalid=false;try{await process('${compose}',{blobs,layers:[{blend:'copy'},{}]});}catch{invalid=true;}
            return {photoMetrics,nativeComparison,quality,photoSeams,photoAlpha,width:bitmap.width,height:bitmap.height,difference,seams,size:[full.canvas.width,full.canvas.height],cut:[cut.width,cut.height],alpha:[low,high,alpha[3]],alphaDelta,tiny:[tiny.width,tiny.height],composition:[image.width,image.height,...base.ctx.getImageData(1,1,1,1).data],invalid};
        })()`);
        const metrics = result.nativeComparison;
        console.log('NATIVE_ESPCN_VS_WASM: '+JSON.stringify(metrics));
        assert.ok(metrics.lumaMAE < metrics.resizeLumaMAE, 'native ESPCN must reproduce the neural luminance better than a resize');
        for (const key of ['rgbMAE','lumaMAE','chromaMAE','seamMAE']) {
            assert.ok(metrics[key] <= 1, key+' must agree within one 8-bit level on average');
        }
        console.log('PHOTO_RECONSTRUCTION: '+JSON.stringify({quality:result.quality,seams:result.photoSeams,alpha:result.photoAlpha}));
        console.log('NATIVE_STILL_VS_WORKER: '+JSON.stringify(result.photoMetrics));
        for (const row of result.photoMetrics) {
            assert.ok(row.rgbMAE <= 1, 'still prediction changed: '+JSON.stringify(row));
            assert.ok(row.aMax <= 1, 'alpha changed: '+JSON.stringify(row));
        }
        assert.ok(result.quality.guided < result.quality.local,'the aligned reference should restore fine contrast');
        assert.ok(result.quality.texture.seam < 1, '8K periodic fabric must agree across the model tile boundary');
        assert.ok(result.quality.texture.contrast > 4, '8K must preserve low-contrast thread detail');
        assert.ok(result.quality.texture.flatError <= 1, '8K must not produce texture on a flat background');
        assert.ok(result.quality.outputBand.seam < 1, '8K output bands must not introduce seams');
        assert.ok(result.quality.outputBand.flat <= 1, '8K fine reconstruction must preserve plain areas');
        assert.ok(result.photoAlpha<=1,'alpha must follow original rather than generated reference');
        for (const sample of result.photoSeams) assert.ok(sample.max <= 1 && sample.mean < 0.01, 'the hybrid pass must agree across block edges');
        assert.equal(result.width, 603); assert.equal(result.height, 99); assert.ok(result.difference > 100, 'AI result must differ from interpolated pixels');
        assert.deepEqual(result.size,[449*3,451*3]);
        for(const comparison of result.seams)assert.ok(comparison.maximum<=1 && comparison.mean<0.01, 'tile crossings must match single-tile inference: '+JSON.stringify(result.seams));
        console.log('SUPER_RESOLUTION_SEAMS_OK: '+JSON.stringify(result.seams));
        assert.deepEqual(result.cut, [80,60]); assert.equal(result.alpha[2], 0); assert.ok(result.alpha[0] < result.alpha[1]);
        assert.ok(result.alphaDelta<=1,'upscale must retain smoothly sampled original alpha: '+result.alphaDelta);assert.deepEqual(result.tiny,[3,3]);
        assert.deepEqual(result.composition.slice(0,2), [4,3]);
        // Skia's premultiplied-alpha rounding differs by one byte across native backends.
        const [red,green,blue,opacity] = result.composition.slice(2);
        assert.ok(Math.abs(red-127) <= 1 && Math.abs(blue-128) <= 1);
        assert.equal(green,0); assert.equal(opacity,255); assert.equal(result.invalid,true);
        assert.ok(localRequests.some(file=>file.endsWith('.wasm')) && localRequests.some(file=>file.endsWith('u2netp.onnx')) && localRequests.some(file=>file.endsWith('espcn-3x.onnx')));
        assert.equal(localRequests.filter(file=>file.endsWith('realesr-general-wdn-x4v3.onnx')).length, 3, 'reuse the local photo model across both passes of an 8K still');
        const file = join(directory,'source.mp4');
        const timeline=join(directory,'timeline.mp4');
        await exec(binary('ffmpeg'), ['-nostdin','-y','-f','lavfi','-i','testsrc2=s=32x24:r=5','-frames:v','3','-vf',"setpts='if(eq(N,2),3,N)/(5*TB)'",'-fps_mode:v','passthrough','-c:v','libx264','-pix_fmt','yuv420p',timeline]);
        await exec(binary('ffmpeg'), ['-nostdin','-y','-i',timeline,'-f','lavfi','-i','sine=frequency=440:duration=1.2','-map','0:v','-map','1:a','-c:v','copy','-c:a','aac',file]);
        const modelReads = localRequests.filter(file=>file.endsWith('espcn-3x.onnx')).length;
        const encoded = (await readFile(file)).toString('base64');
        const video = await win.webContents.executeJavaScript(`(async()=>{
            const media=window.oneYesDesktop.media,id=await media.create('videoSuperResolution',1,{scale:3});
            const worker=new Worker('/assets/${ai}',{type:'module'});
            const enhance=(blob,index)=>new Promise((resolve,reject)=>{worker.onmessage=({data})=>{if(data.stage)return;data.blob?resolve(data.blob):reject(Error(data.error));};worker.onerror=event=>reject(Error(event.message));worker.postMessage({id:index,operation:'superResolution',blob});});
            try{
                const put=await fetch('oneyes-canvas://app/media-tools/'+id+'/input/0',{method:'PUT',body:Uint8Array.from(atob('${encoded}'),c=>c.charCodeAt(0))});if(!put.ok)throw Error('Video upload failed');
                const prepared=await media.start(id);if(prepared.error)throw Error(prepared.error);
                for(const [index,frame] of prepared.data.entries()){
                    const source=await fetch('oneyes-canvas://app/media-tools/'+id+'/output/'+frame.name);
                    const blob=await enhance(await source.blob(),index);
                    const response=await fetch('oneyes-canvas://app/media-tools/'+id+'/enhanced/'+index,{method:'PUT',body:blob});if(!response.ok)throw Error('Enhanced upload failed');
                }
                const finished=await media.finish(id);if(finished.error)throw Error(finished.error);
                const response=await fetch('oneyes-canvas://app/media-tools/'+id+'/output/'+finished.data[0].name);
                return {bytes:Array.from(new Uint8Array(await response.arrayBuffer())),frames:prepared.data.length};
            }finally{worker.terminate();await media.release(id);}
        })()`);
        assert.equal(video.frames,3);assert.equal(localRequests.filter(file=>file.endsWith('espcn-3x.onnx')).length-modelReads,1,'reuse one real local model session for every video frame');
        const final=join(directory,'enhanced.mp4');await writeFile(final,Buffer.from(video.bytes));
        const information=JSON.parse((await exec(binary('ffprobe'),['-v','error','-show_streams','-show_format','-of','json',final])).stdout);
        assert.equal(information.streams[0].width,96);assert.equal(information.streams[0].height,72);assert.equal(information.streams.filter(item=>item.codec_type==='audio').length,1);assert.ok(Number(information.format.duration)>=1.2);
        console.log('CREATOR_TOOLS_OFFLINE_OK: real local models/WASM, 3x tiled inference, transparent cutout, layer blending, original sizes');
        console.log('VIDEO_UPSCALE_OFFLINE_OK: real native IPC, actual ESPCN frames, one model session, exact 3x video, VFR and audio');
        await media.close();await rm(directory,{recursive:true,force:true});
        app.exit(0);
    } catch(error) { console.error(error);await media.close();await rm(directory,{recursive:true,force:true}); app.exit(1); }
}).catch(error=>{console.error(error);app.exit(1);});
