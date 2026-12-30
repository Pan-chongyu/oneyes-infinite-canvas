const { app, BrowserWindow, protocol, net, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { readFile, rename, writeFile } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { route } = require('../../desktop/protocol.cjs');
const { createVideoTasks, probeVideo } = require('../../desktop/video-tasks.cjs');
const { createNativeFetch } = require('../../desktop/native-fetch.cjs');
const { createServer } = require('node:http');
const { createVault } = require('../../desktop/vault.cjs');
const { createMediaTools } = require('../../desktop/media-tools.cjs');
const { videoErrorText, videoErrorMessages } = require('../../desktop/video-errors.mjs');
const { videoRequestDiagnostic, safeVideoDiagnostics } = require('../../desktop/video-diagnostics.mjs');
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
app.on('window-all-closed', () => {});
const profile = process.env.CANVAS_VIDEO_WORKFLOW_TEST_PROFILE;
app.setPath('userData', profile);
app.whenReady().then(async () => {
    const root = process.env.CANVAS_VIDEO_WORKFLOW_TEST_ROOT;
    const binary = join(resolve('desktop/media-bin'), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    await promisify(execFile)(binary, ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=s=480x360:r=2:d=21', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(root, 'motion.mp4')]);
    const motion = await readFile(join(root, 'motion.mp4'));
    const fixedRequests = [];
    await promisify(execFile)(binary, ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=192x128:r=12:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(root, 'sample.mp4')]);
    await promisify(execFile)(binary, ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'sine=frequency=800:sample_rate=16000:duration=1', join(root, 'sample.wav')]);
    const win = new BrowserWindow({ show: false, width: 1540, height: 1000, webPreferences: { preload: resolve('desktop/preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    const media = createMediaTools({ directory: profile, binaries: resolve('desktop/media-bin'), changed: state => { if (!win.isDestroyed()) win.webContents.send('media:state', state); } });
    ipcMain.handle('media:create', (_event, operation, count, options) => media.create(operation, count, options));
    ipcMain.handle('media:start', async (_event, id) => { try { return { data: await media.start(id) }; } catch (error) { return { error: error.message }; } });
    ipcMain.handle('media:inspect', (_event, id) => media.inspect(id));
    ipcMain.handle('media:release', (_event, id) => media.release(id));
    for (const name of ['config:read', 'config:write', 'config:remove', 'diagnostics:report', 'diagnostics:recover', 'window:theme']) ipcMain.handle(name, () => null);
    ipcMain.handle('collaboration:call', () => ({ status: 'offline' }));
    ipcMain.handle('update:call', () => ({ status: 'idle', currentVersion: 'fixture' }));
    const recoveries = [], videoOperations = [], modelReads = []; let recoveryResult, recoveryJob;
    const videoBytes = await readFile(join(root, 'sample.mp4'));
    const videoCredential = { id: 'default', baseUrl: 'https://oneyes.ai', apiKey: 'fixture-key', oneYes: { accountId: 42 } };
    const taskId = 'bv_0123456789abcdef0123456789abcdef';
    const videoPath = '/v1/videos/' + taskId;
    const tag = '"oneyes-canvas-saved-v1-' + videoBytes.length + '-' + createHash('sha256').update(videoBytes).digest('hex') + '"';
    const nativeRequests = [], receipts = [], loopback = [];
    const server = createServer((request, response) => {
        loopback.push({ path: request.url, method: request.method, tag: request.headers['if-none-match'], auth: request.headers.authorization,
            cookie: request.headers.cookie, range: request.headers.range });
        if (request.url === '/redirect') response.writeHead(302, { location: '/unexpected' }).end();
        else response.writeHead(304, { ETag: tag }).end();
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const localSite = 'http://127.0.0.1:' + server.address().port;
    const nativeFetch = createNativeFetch(net);
    const redirected = await nativeFetch(localSite + '/redirect', { method: 'HEAD', redirect: 'manual', credentials: 'omit', cache: 'no-store', headers: { 'If-None-Match': tag } });
    assert.equal(redirected.status, 302);
    assert.deepEqual(loopback.map(hit => hit.path), ['/redirect']);
    loopback.length = 0;
    const videoVault = createVault(profile, 'video-tasks');
    let nativeVideo, pending = false, pendingAttach, releaseAttachment;
    const attachmentGate = new Promise(resolve => { releaseAttachment = resolve; });
    const makeNativeVideo = () => createVideoTasks({
        directory: profile, vault: videoVault,
        probe: probeVideo(join(resolve('desktop/media-bin'), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')),
        credentials: async () => [videoCredential],
        receiptFetcher: async (target, options) => {
            const journal = JSON.parse(await videoVault.read()).jobs[0];
            receipts.push({ target, attachment: journal.canvasAttachment, state: journal.state });
            // Exercise Chromium against loopback only, using the production request options.
            return nativeFetch(localSite + new URL(target).pathname, options);
        },
        changed: jobs => { if (!win.isDestroyed()) win.webContents.send('video-tasks:state', jobs); },
        fetcher: async (target, options) => {
            assert.equal(options.method, 'GET');
            assert.equal(options.headers.Authorization, 'Bearer fixture-key');
            const url = new URL(target);
            assert.equal(url.origin, videoCredential.baseUrl);
            assert.equal(url.search, '');
            assert.ok([videoPath, videoPath + '/content'].includes(url.pathname));
            nativeRequests.push(url.pathname);
            if (url.pathname.endsWith('/content')) return new Response(videoBytes, {
                headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(videoBytes.length) },
            });
            return Response.json({ status: pending ? 'processing' : 'completed' });
        },
    });
    let materialMode = false, submitted = [];
    let routing = false;
    const routingJobs = [], routingPosts = [];
    const privateMaterialText = 'private-provider https://private.invalid/ sk-private 余额 9966';
    let materialError = { code: 'invalid_reference_format', stage: 'submit', upload_completed: true, message: privateMaterialText };
    const requestId = '12345678-1234-1234-1234-123456789abc';
    ipcMain.handle('models:list', (_event, key) => {
        modelReads.push(key);
        return { data: key === 'synthetic-fixture-key' ? ['fast-video-magi2', 'fixture-audio-reference', 'happywan', 'magi-2-1080p', 'fixture-fixed-extension', 'fixture-fixed-frames'] : ['grok-imagine-video', 'gpt-5.4'] };
    });
    ipcMain.handle('models:videoCatalog', () => ({ error: 'Isolated fixture' }));
    ipcMain.handle('video-tasks:call', async (_event, operation, input) => {
        videoOperations.push(operation);
        if (nativeVideo) {
            assert.ok(['list', 'attachResult', 'retry'].includes(operation), 'restart may only read or recover the original receipt');
            if (operation === 'attachResult') {
                const project = await win.webContents.executeJavaScript('videoWorkflowTest.savedCanvas()');
                const node = project.nodes.find(node => node.id === input.nodeId);
                assert.equal(node.metadata.videoSavedSha256, input.sha256);
                assert.equal(node.metadata.videoTaskId, input.taskId);
                pendingAttach = input;
                await win.webContents.executeJavaScript('void (window.fixtureVideoAttachmentSent = true)');
                await attachmentGate;
            }
            return nativeVideo[operation](input);
        }
        if (routing) {
            if (operation === 'list') return routingJobs;
            if (operation === 'submissionError') {
                assert.equal(input.key, routingJobs[0].key);
                return;
            }
            assert.equal(operation, 'prepare');
            const key = 'route-' + routingJobs.length;
            routingJobs.push({ key, model: input.model, state: 'prepared', target: input.target });
            return key;
        }
        if (operation === 'list') return recoveryJob ? [recoveryJob] : [];
        if (materialMode && operation === 'prepare') {
            assert.match(input.model, /^oneyes-minimax::(?:fast-video-magi2|happywan)$/);
            return 'mock-prepared-video';
        }
        if (materialMode && operation === 'submissionError') { assert.equal(input.key, 'mock-prepared-video'); return; }
        assert.equal(operation, 'adopt', 'recovery cannot prepare or submit a paid task');
        assert.equal(input.model, 'old-channel::seedance-2.0'); assert.equal(input.taskId, 'original-task');
        assert.equal(input.apiKey, 'original-recovery-key'); assert.equal(input.channelId, 'old-channel');
        assert.equal(input.parameters.vquality, '720'); assert.equal(input.parameters.videoSeconds, '5');
        assert.ok(recoveryResult); recoveries.push(input);
        recoveryJob = { ...input, apiKey: undefined, key: 'retired-job', diagnosticId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1', state: 'saved', result: recoveryResult };
        return recoveryJob.key;
    });
    protocol.handle('oneyes-canvas', async request => {
        const url = new URL(request.url);
        const path = url.pathname;
        if (path.startsWith('/media-tools/')) return media.request(request);
        if (path.startsWith('/video-tasks/') && nativeVideo) return nativeVideo.request(request);
        if (path === '/plugins/index.json') return Response.json([]);
        if (path === '/video-reference-source') {
            assert.equal(request.headers.get('authorization'), null);
            const remote = new URL(url.searchParams.get('url'));
            return new Response(null, { status: remote.pathname === '/forbidden' ? 403 : 410 });
        }
        if (materialMode && path === '/oneyes-api/v1/videos') {
            assert.equal(request.method, 'POST');
            if (routing) {
                const job = routingJobs.at(-1);
                assert.ok(job && job.state === 'prepared');
                if (job.model === 'oneyes-minimax::magi-2-1080p') {
                    const data = await request.formData();
                    const parts = data.getAll('reference_images');
                    const videos = data.getAll('reference_videos');
                    const hashes = await Promise.all(parts.map(async file => createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex')));
                    fixedRequests.push({ fields: [...data.keys()], hashes, motion: videos.length === 1 &&
                        Buffer.from(await videos[0].arrayBuffer()).equals(motion), key: request.headers.get('idempotency-key'),
                        values: ['model', 'resolution', 'duration', 'ratio'].map(field => data.get(field)) });
                    Object.assign(job, { taskId: 'fixture-fixed-video', state: 'saved', result: recoveryResult });
                    return Response.json({ request_id: job.taskId });
                }
                const body = await request.json();
                assert.equal(job.model, 'oneyes-minimax::' + body.model);
                assert.equal(request.headers.get('idempotency-key'), job.key);
                routingPosts.push(body);
                if (routingPosts.length === 1) {
                    job.state = 'failed';
                    return Response.json({ error: { code: 'video_model_unavailable' } }, { status: 400 });
                }
                assert.equal(routingPosts.length, 2);
                Object.assign(job, { taskId: 'original-alternate-receipt', state: 'saved', result: recoveryResult });
                return Response.json({ request_id: job.taskId });
            }
            const body = await request.formData();
            if (body.get('model') === 'happywan') {
                const clips = body.getAll('reference_videos');
                assert.equal(clips.length, 1);
                assert.ok(clips[0] instanceof File);
                assert.deepEqual(Buffer.from(await clips[0].arrayBuffer()), videoBytes);
                assert.equal(body.get('prompt'), 't台');
                assert.equal(body.get('reference_task_type'), 'reference');
                assert.equal(body.get('duration'), '5');
                assert.equal(body.get('resolution'), '1080p');
                assert.equal(body.get('ratio'), 'adaptive');
                submitted.push({ id: 'happywan', key: request.headers.get('idempotency-key') });
                return Response.json({ error: { code: 'invalid_request_error' } }, { status: 400 });
            }
            const images = body.getAll('reference_images');
            assert.equal(body.get('model'), 'fast-video-magi2');
            assert.equal(images[0], 'file_synthetic_verified_id_1');
            assert.ok(images[1] instanceof File && /^image\/(webp|png)$/.test(images[1].type));
            if (materialError.reference_errors) {
                assert.equal(images.length, 2);
                assert.deepEqual(body.getAll('reference_videos'), ['file_synthetic_verified_id_2']);
                assert.deepEqual(body.getAll('reference_audios'), ['file_synthetic_verified_id_3']);
            }
            submitted.push({ id: images[0], key: request.headers.get('idempotency-key') });
            return Response.json({ error: materialError }, { status: 400, headers: { 'x-request-id': requestId } });
        }
        const { file } = route(request.url, root); assert.ok(file); return net.fetch(file);
    });
    const external = [];
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => { const blocked = /^https?:/.test(details.url) && !details.url.startsWith(localSite + '/'); if (blocked) external.push(details.url); callback({ cancel: blocked }); });
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async code => { const until = Date.now() + 30000; while (!await js(code)) { if (Date.now() > until) throw Error(`Timed out: ${code}\n${await js('document.body.innerText')}`); await new Promise(resolve => setTimeout(resolve, 25)); } };
    const click = async text => { await js(`(()=>{const button=[...document.querySelectorAll('button')].find(b=>b.textContent.split(' ').join('').trim()===${JSON.stringify(text)}||b.getAttribute('aria-label')===${JSON.stringify(text)});if(!button||button.disabled)throw Error('Missing enabled button: '+${JSON.stringify(text)});button.click()})()`); };
    const context = async () => { await js(`document.querySelector('[data-node-id="source-video"]').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:300,clientY:300}))`); await wait(`document.body.innerText.includes('创建反推提示词')`); };
    const panel = id => `[data-node-id="${id}"]`;
    const start = async id => { await js(`(()=>{const root=document.querySelector(${JSON.stringify(panel(id))});if(!root)throw Error('Config panel missing');const button=[...root.querySelectorAll('button')].find(b=>b.textContent.trim()==='开始生成');if(!button||button.disabled)throw Error('Generate disabled');button.click();})()`); };
    try {
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=source-video]"))');
        const original = await js('videoWorkflowTest.original()');
        await context(); await click('创建反推提示词');
        await wait('videoWorkflowTest.state().nodes.length===3');
        let state = await js('videoWorkflowTest.state()');
        const config = state.nodes.find(node => node.metadata?.videoPromptSourceId), task = state.nodes.find(node => node.type === 'text');
        assert.equal(config.metadata.model, 'default::gpt-5.4'); assert.equal(config.metadata.videoFrameCount, 6); assert.equal(config.metadata.generationMode, 'text');
        assert.equal(state.connections.length, 2); assert.match(task.metadata.content, /镜头运动/); assert.deepEqual(await js('videoWorkflowTest.calls()'), []);
        await wait(`Boolean(document.querySelector(${JSON.stringify(panel(config.id))}))`);
        await js(`document.querySelector(${JSON.stringify(panel(config.id))}).querySelectorAll('.canvas-compact-control')[1].click()`);
        const frameInput = 'document.querySelector("input[aria-label=每段视频抽帧]")';
        const frameCount = `videoWorkflowTest.state().nodes.find(n=>n.id===${JSON.stringify(config.id)}).metadata.videoFrameCount`;
        // Keep the compositor active for the later stop confirmations. Hiding a previously
        // shown window can suspend the modal's leave animation on headless runners.
        win.show(); win.focus();
        await wait(`document.hasFocus() && ${frameInput}?.value === "6"`);
        await js(`${frameInput}.focus(); ${frameInput}.select()`);
        await wait('document.activeElement === ' + frameInput);
        await win.webContents.insertText('3');
        await wait(frameInput + '.value === "3"');
        assert.equal(await js(frameCount), 6, 'typing a draft must not update the saved frame count');
        await js('document.body.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))');
        await wait(`${frameCount} === 3 && !${frameInput}`);
        await start(config.id);
        await wait('videoWorkflowTest.state().nodes.some(n=>n.type==="text"&&n.metadata.content?.includes("冷色电影光影")&&n.metadata.status==="success")');
        const calls = await js('videoWorkflowTest.calls()'); assert.equal(calls.length, 1);
        assert.equal(calls[0].model, 'gpt-5.4');
        const content = calls[0].input.find(item => item.role === 'user').content;
        const images = content.filter(item => item.type === 'input_image'); assert.equal(images.length, 3);
        for (const frame of images) { const bytes = Buffer.from(frame.image_url.split(',')[1], 'base64'); assert.equal(bytes.readUInt32BE(16), 192); assert.equal(bytes.readUInt32BE(20), 128); }
        assert.notEqual(images[0].image_url, images[2].image_url); assert.match(JSON.stringify(content), /0\.000s/); assert.match(JSON.stringify(content), /1\.333s/); assert.match(JSON.stringify(content), /不包含音轨/);
        assert.match(JSON.stringify(content), /逐镜头检查/);assert.match(JSON.stringify(content), /主体运动和相机运动/);assert.match(JSON.stringify(content), /采样间隔不等于镜头时长/);
        const existing=await js("videoWorkflowTest.service('existing')"),ordinary=await js("videoWorkflowTest.service('ordinary')");
        assert.ok(existing.prepared.prompt.startsWith('自定义重点：'));assert.match(existing.prepared.prompt,/逐镜头检查/);assert.match(existing.prepared.prompt,/不擅自降低分辨率/);
        assert.ok(!ordinary.prepared.prompt.includes('逐镜头检查'),'ordinary video-to-text requests must retain their own task');
        assert.deepEqual(await js('videoWorkflowTest.original()'), original);
        for (const kind of ['cancel', 'invalid', 'missing']) await assert.rejects(js(`videoWorkflowTest.service('${kind}')`));
        const mixed = await js("videoWorkflowTest.service('mixed')"); assert.equal(mixed.prepared.referenceImages.length, 7); assert.equal(mixed.prepared.referenceImages[0].id, 'cover'); assert.match(mixed.prepared.prompt, /参考视频 2/);
        assert.equal((await js('videoWorkflowTest.calls()')).length, 1);
        assert.match(await js('videoWorkflowTest.missingRecipe()'), /原参考素材/);
        const copiedInputs = await js('videoWorkflowTest.recipeWithRefs()'); assert.equal(copiedInputs.referenceImages.length, 1); assert.equal(copiedInputs.referenceVideos.length, 0);
        await js('videoWorkflowTest.theme(true)'); await context(); await click('创建生成配置');
        await wait('videoWorkflowTest.state().nodes.some(n=>n.type==="config"&&n.metadata.generationMode==="video")');
        state = await js('videoWorkflowTest.state()');
        const recipe = state.nodes.find(node => node.metadata?.generationMode === 'video');
        for (const field of ['model', 'size', 'seconds', 'vquality', 'generateAudio', 'watermark', 'videoMode']) assert.equal(recipe.metadata[field], original.node.metadata[field], field);
        assert.equal(recipe.metadata.videoTaskId, undefined); assert.equal(recipe.metadata.storageKey, undefined); assert.equal(recipe.metadata.content, '');
        assert.equal(state.connections.some(link => link.fromNodeId === 'source-video' && link.toNodeId === recipe.id), false, 'copying recipe never silently changes generation into video editing');
        assert.equal((await js('videoWorkflowTest.calls()')).length, 1);
        await js('videoWorkflowTest.flush()');
        const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve)); win.reload(); await loaded;
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=source-video]"))');
        state = await js('videoWorkflowTest.state()'); assert.ok(state.nodes.some(node => node.id === recipe.id)); assert.equal(state.nodes.find(node => node.id === config.id).metadata.videoFrameCount, 3); assert.equal((await js('videoWorkflowTest.calls()')).length, 0, 'restart never generates automatically');
        const result = await js('videoWorkflowTest.service("mixed")'); assert.equal(result.prepared.referenceImages.length, 7, 'stored original video survives reload and still samples');
        await js(`(()=>{const node=document.querySelector('[data-node-id="source-video"]'),r=node.getBoundingClientRect();node.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:r.x+r.width/2,clientY:r.y+r.height/2}))})()`);
        await js(`window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}))`);
        await wait('Boolean(document.querySelector("[data-node-toolbar=source-video]"))');
        await wait('(()=>{const r=document.querySelector("[data-node-toolbar=source-video]").getBoundingClientRect();return r.left>=0&&r.right<=innerWidth})()');
        assert.equal(await js('Boolean(document.querySelector("[data-node-toolbar=source-video] button[aria-label=创建反推提示词]"))'), true);
        await js('videoWorkflowTest.mode("error")'); await start(config.id);
        await wait(`videoWorkflowTest.state().nodes.find(n=>n.id===${JSON.stringify(config.id)}).metadata.errorDetails?.includes('fixture vision unsupported')`);
        const failed = await js('videoWorkflowTest.state().nodes.find(n=>n.type==="text"&&n.metadata.status==="error")');
        await js('videoWorkflowTest.mode("success")');
        await js(`(()=>{const node=document.querySelector('[data-node-id="${failed.id}"]');node.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0}))})()`);
        await js(`window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}))`);
        await wait(`Boolean(document.querySelector('[data-node-toolbar="${failed.id}"]'))`);
        await js(`Array.from(document.querySelectorAll('[data-node-toolbar="${failed.id}"] button')).find(button=>button.textContent.includes('重试')).click()`);
        await wait(`videoWorkflowTest.state().nodes.find(n=>n.id===${JSON.stringify(failed.id)}).metadata.status==='success'`);
        const retried = await js('videoWorkflowTest.calls()'); assert.equal(retried.length, 2); assert.equal(retried[1].input.find(item=>item.role==='user').content.filter(item=>item.type==='input_image').length, 3, 'manual retry resamples video and retains composer references');
        await js('videoWorkflowTest.mode("hold")'); await start(config.id);
        await wait('videoWorkflowTest.calls().length===3');
        await js(`document.querySelector(${JSON.stringify(panel(config.id))}).querySelector('button.ant-btn-dangerous').click()`);
        const stopConfirm = '.ant-modal-confirm .ant-btn-dangerous';
        await wait('Boolean(document.querySelector(' + JSON.stringify(stopConfirm) + '))');
        await js('document.querySelector(' + JSON.stringify(stopConfirm) + ').click()');
        await wait(`videoWorkflowTest.state().nodes.find(n=>n.id===${JSON.stringify(config.id)}).metadata.status==='idle'`);
        await wait(`!videoWorkflowTest.state().nodes.find(n=>n.id===${JSON.stringify(config.id)}).metadata.loadingMessage`);
        assert.equal((await js('videoWorkflowTest.calls()')).length, 3, 'cancellation does not retry a paid request');
        assert.deepEqual(await js('videoWorkflowTest.errors()'), []); assert.deepEqual(external, []);
        const saved = (await js('videoWorkflowTest.original()')).node.metadata;
        recoveryResult = { url: saved.content, storageKey: saved.storageKey, bytes: saved.bytes, mimeType: saved.mimeType, width: saved.naturalWidth, height: saved.naturalHeight, durationMs: saved.durationMs };
        await js('videoWorkflowTest.seedRetiredTask()');
        const restored = new Promise(resolve => win.webContents.once('did-finish-load', resolve)); win.reload(); await restored;
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=retired-video]"))');
        assert.equal(recoveries.length, 0);
        await js(`(()=>{const button=[...document.querySelectorAll('[data-node-id=retired-video] button')].find(button=>button.textContent.includes('查看原任务'));if(!button)throw Error('Missing receipt recovery button');button.click()})()`);
        await wait('videoWorkflowTest.state().nodes.find(n=>n.id==="retired-video").metadata.status==="success"');
        const recovered = await js('videoWorkflowTest.state().nodes.find(n=>n.id==="retired-video").metadata');
        assert.equal(recovered.model, 'old-channel::seedance-2.0'); assert.equal(recovered.videoTaskId, 'original-task');
        assert.equal(recovered.vquality, '720'); assert.equal(recovered.seconds, '5'); assert.equal(recovered.storageKey, saved.storageKey);
        assert.equal(recoveries.length, 1); assert.deepEqual(await js('videoWorkflowTest.calls()'), []);
        assert.deepEqual(await js('videoWorkflowTest.errors()'), []); assert.deepEqual(external, []);
        console.log('NATIVE_RETIRED_MODEL_CANVAS_RECEIPT_RECOVERY_ORIGINAL_MODEL_KEY_AND_PARAMETERS_OK');
        const unconfirmedCases = [...['unknown', 'submitting', 'prepared', 'not_submitted'].map(status => ({ status, entry: 'overlay' })), ...['toolbar', 'panel'].map(entry => ({ status: 'unknown', entry }))];
        for (const { status, entry } of unconfirmedCases) {
            recoveryJob = { key: 'unconfirmed-job', diagnosticId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2', model: 'default::grok-imagine-video', site: 'https://oneyes.ai', channelId: 'default', provider: 'openai', state: status, createdAt: Date.now(), parameters: { size: '16:9', vquality: '480', videoSeconds: '5' } };
            await js('videoWorkflowTest.seedUnconfirmedTask()');
            const loaded = new Promise(resolve => win.webContents.once('did-finish-load', resolve)); win.reload(); await loaded;
            await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=unconfirmed-video]"))');
            const before = videoOperations.length;
            if (entry === 'overlay') await js(`(()=>{const button=[...document.querySelectorAll('[data-node-id=unconfirmed-video] button')].find(button=>button.textContent.includes('查看提交记录'));if(!button)throw Error('Missing safe recovery action');button.click()})()`);
            else {
                await js(`(()=>{const node=document.querySelector('[data-node-id=unconfirmed-video]'),r=node.getBoundingClientRect();node.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,clientX:r.x+r.width/2,clientY:r.y+r.height/2}))})()`);
                await js(`window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,button:0}))`);
                await wait('Boolean(document.querySelector("[data-node-toolbar=unconfirmed-video]"))');
                if (entry === 'toolbar') await js(`Array.from(document.querySelectorAll('[data-node-toolbar=unconfirmed-video] button')).find(button=>button.textContent.includes('查看提交记录')).click()`);
                else {
                    await js(`Array.from(document.querySelectorAll('[data-node-toolbar=unconfirmed-video] button')).find(button=>button.textContent.trim()==='编辑').click()`);
                    await wait('Boolean(document.querySelector("button[aria-label=查看提交记录]"))');
                    await js('document.querySelector("button[aria-label=查看提交记录]").click()');
                }
            }
            await wait('Boolean(document.querySelector("[aria-label=视频任务列表] summary"))');
            assert.ok(!await js('document.querySelector("[aria-label=视频任务列表]").innerText.includes("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2")'));
            await js('document.querySelector("[aria-label=视频任务列表] summary").click()');
            await wait('Boolean(document.querySelector("[aria-label=视频任务列表] details[open]")?.innerText.includes("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2"))');
            assert.ok(!await js('document.querySelector("[aria-label=视频任务列表]").innerText.includes("unconfirmed-job")'), 'recovery details display the independent diagnostic ID, never the private submission key');
            assert.equal(await js('[...document.querySelectorAll(".ant-modal-body button")].some(button=>/重试查询|生成/.test(button.textContent))'), false, status);
            assert.ok(videoOperations.slice(before).length > 0);
            assert.ok(videoOperations.slice(before).every(operation => operation === 'list'), status + ': ordinary retry cannot prepare, adopt or submit');
            assert.equal(modelReads.length, 0); assert.equal(recoveries.length, 1);
            assert.equal((await js('videoWorkflowTest.state().nodes.find(n=>n.id==="unconfirmed-video").metadata')).videoJobKey, 'unconfirmed-job');
            assert.deepEqual(await js('videoWorkflowTest.calls()'), []); assert.deepEqual(external, []);
        }
        assert.deepEqual(await js('videoWorkflowTest.errors()'), []);
        console.log('NATIVE_UNKNOWN_SUBMITTING_PREPARED_AND_NOT_SUBMITTED_OVERLAY_TOOLBAR_AND_GENERATE_PANEL_ZERO_PREPARE_OR_POST_OK');
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=source-video]"))');
        const privateText = '上游 智赢 88API VendorOther https://private.invalid Bearer sk-private balance=987654';
        const person = '参考图片可能包含真人或可识别人物，未通过上游内容审核。请更换参考图片后重试。';
        for (const [state, error, expected] of [
            ['failed', { type: 'upstream_error', message: person + ' ' + privateText }, videoErrorMessages.reference_person_policy],
            ['unknown', { code: 'creation_outcome_unknown', message: person + ' 任务未提交，不扣费' }, videoErrorMessages.creation_outcome_unknown],
            ['failed', { type: 'upstream_error', message: 'Upstream gateway error', upstream_error_message: person }, videoErrorMessages.unknown],
            ['failed', { code: 'content_policy', message: 'Content policy violation ' + privateText }, videoErrorMessages.content_policy],
            ['cancelled', { message: privateText }, videoErrorMessages.task_cancelled],
            ['failed', { code: 'invalid_reference_format', message: privateText }, videoErrorMessages.invalid_reference_format],
            ['failed', { code: 'material_count', message: privateText }, videoErrorMessages.material_count],
            ['failed', { code: 'media_too_large', message: privateText }, videoErrorMessages.media_too_large],
            ['failed', { code: 'duration_invalid', message: privateText }, videoErrorMessages.duration_invalid],
            ['failed', { code: 'resolution_or_ratio_invalid', message: privateText }, videoErrorMessages.resolution_invalid],
            ['failed', { code: 'unsupported_field', message: privateText }, videoErrorMessages.parameters_invalid],
            ...['reference_person_policy_rejected', 'content_policy_rejected', 'unsupported_resolution', 'unsupported_duration', 'unsupported_aspect_ratio', 'invalid_reference_dimensions', 'reference_unavailable', 'reference_required', 'too_many_references', 'video_model_unavailable', 'prompt_too_long', 'video_task_expired', 'video_task_canceled'].map(code => ['failed', { code, message: privateText }, videoErrorMessages[code]]),
            ...['video_service_busy', 'video_generation_timeout', 'video_status_unavailable', 'video_content_unavailable', 'video_not_ready'].map(code => ['waiting', { code, message: privateText }, videoErrorMessages[code]]),
        ]) {
            const before = videoOperations.length;
            recoveryJob = { key: 'moderation-job', model: 'default::grok-imagine-video', site: 'https://oneyes.ai', channelId: 'default', provider: 'openai', state, reason: videoErrorText({ error }, { state, requestId }), createdAt: Date.now(), parameters: { size: '16:9', vquality: '1080', videoSeconds: '5' }, target: { projectId: await js('videoWorkflowTest.projectId'), nodeId: 'moderation-video' } };
            if (error.code) { recoveryJob.taskId = 'original-error-task'; recoveryJob.errorCode = error.code; }
            await js('videoWorkflowTest.seedErrorTask()');
            await win.loadURL('oneyes-canvas://app/');
            await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=moderation-video]"))');
            await js('videoWorkflowTest.refreshRecovery()');
            const text = expected + '\n本站请求编号：' + requestId;
            const selector = `[data-node-id=moderation-video] [role=${state === 'waiting' ? 'status' : 'alert'}]`;
            await wait(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`);
            await js('videoWorkflowTest.flush()');
            await win.loadURL('oneyes-canvas://app/');
            await wait(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`);
            for (const dark of [false, true]) {
                await js(`videoWorkflowTest.theme(${dark})`);
                const body = await js(`(()=>{const root=document.querySelector('[data-node-id=moderation-video]'),alert=document.querySelector(${JSON.stringify(selector)}),a=alert.getBoundingClientRect(),r=root.getBoundingClientRect();return {text:alert.textContent,color:getComputedStyle(alert).color,visible:a.width>0&&a.height>0&&a.top>=r.top&&a.bottom<=r.bottom}})()`);
                assert.ok(body.text.includes(text)); assert.equal(body.visible, true); assert.equal(body.color, dark ? 'rgb(245, 245, 244)' : 'rgb(41, 37, 36)');
                assert.doesNotMatch(body.text, /上游|智赢|88API|VendorOther|https?:|Bearer|sk-private|987654|不扣费|任务未提交/);
                if (!process.env.CI && error.code === 'invalid_reference_format') {
                    win.showInactive(); win.webContents.invalidate();
                    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
                    await new Promise(resolve => setTimeout(resolve, 500));
                    await writeFile(`.secrets/qa-video-reference-format-${dark ? 'dark' : 'light'}.png`, (await win.capturePage()).toPNG());
                }
            }
            const metadata = await js('videoWorkflowTest.state().nodes.find(n=>n.id==="moderation-video").metadata');
            assert.equal(metadata.errorDetails, text); assert.equal(metadata.vquality, '1080'); assert.equal(metadata.seconds, '5'); assert.equal(metadata.videoJobKey, 'moderation-job');
            if (error.code) { assert.equal(metadata.videoTaskId, 'original-error-task'); assert.equal(metadata.videoErrorCode, error.code); }
            assert.ok(videoOperations.slice(before).every(operation => operation === 'list')); assert.equal(recoveries.length, 1); assert.equal(modelReads.length, 0);
            assert.deepEqual(await js('videoWorkflowTest.calls()'), []); assert.deepEqual(external, []); assert.deepEqual(await js('videoWorkflowTest.errors()'), []);
        }
        console.log('NATIVE_VIDEO_NODE_SPECIFIC_MODERATION_UNKNOWN_GENERIC_AND_PRIVATE_ERRORS_IPC_PERSISTENCE_REOPEN_BOTH_THEMES_ZERO_POST_OK');
        materialMode = true;
        recoveryJob = undefined;
        await js('videoWorkflowTest.seedMaterialCanvas()');
        const materials = '[data-node-id=material-config]';
        await win.loadURL('oneyes-canvas://app/');
        await wait(`Boolean(window.videoWorkflowTest && document.querySelector('${materials}'))`);
        await js('videoWorkflowTest.setupMaterials()');
        const materialHeading = materials + ' [data-video-material-details]';
        await wait(`document.querySelector('${materialHeading}')?.textContent.includes('需要处理')`);
        await js(`document.querySelector('${materialHeading}').click()`);
        const materialList = '[data-video-material-validation]';
        await wait(`document.querySelector('${materialList}')?.getBoundingClientRect().width > 200`);
        const display = async () => js(`document.querySelector(${JSON.stringify(materialList)})?.innerText`);
        const bad = await display();
        for (const expected of ['5 项参考素材需要处理', '分镜图.jpg', '实际 PNG 格式不符', '声明类型 image/jpeg', '损坏图.png', '无法解码',
            '素材待同步', '短镜头.mp4', '时长为 2 秒', '长音轨.wav', '合计 4 个参考素材', '时长为 1 秒']) assert.ok(bad?.includes(expected), `Missing ${expected}: ${bad}`);
        assert.ok(await js(`[...document.querySelectorAll('${materials} button')].some(button=>button.textContent.includes('开始生成')&&button.disabled)`));
        assert.equal(submitted.length, 0);
        const beforeChange = await js("videoWorkflowTest.storedReference()");
        assert.equal(beforeChange, false);
        await js('videoWorkflowTest.syncReference()');
        await wait("document.querySelector('[data-video-material-item=material-pending]') && !document.querySelector('[data-video-material-item=material-pending]').innerText.includes('待同步，本机')");
        await js('videoWorkflowTest.switchMaterialLimits(true)');
        await wait("document.querySelector('[data-video-material-item=material-audio]') && !document.querySelector('[data-video-material-item=material-film]')");
        await js('videoWorkflowTest.switchMaterialLimits(false)');
        await wait("document.querySelector('[data-video-material-item=material-film]')?.innerText.includes('时长为 2 秒')");
        if (!process.env.CI) {
            win.showInactive(); win.webContents.invalidate();
            await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            await writeFile('.secrets/qa-video-material-checks.png', (await win.capturePage()).toPNG());
        }
        await js(`document.querySelector('[data-video-material-item=material-wrong] button[aria-label="定位参考图 1"]').click()`);
        await wait('Boolean(document.querySelector("[data-node-toolbar=material-wrong]"))');
        const addressChecks = await js('videoWorkflowTest.materialScenario("remote")');
        assert.match(addressChecks[0].issues[0].text, /远程链接未授权/);
        assert.match(addressChecks[1].issues[0].text, /远程链接已过期/);
        const dependency = await js('videoWorkflowTest.materialScenario("audio-only")');
        assert.match(dependency[0].issues[0].text, /添加参考图/);
        const sizes = await js('videoWorkflowTest.materialScenario("audited-limits")');
        const imageIssues = sizes[0].issues.map(item => item.text).join('\n');
        assert.match(imageIssues, /实际格式为 PNG，此模型支持 JPG/);
        assert.match(imageIssues, /宽度为 20 像素/);
        assert.match(imageIssues, /实际尺寸为 20 × 12/);
        assert.match(sizes[1].issues[0].text, /超过此模型单文件 48 KiB 上限/);
        const beforePrepare = videoOperations.filter(operation => operation === 'prepare').length;
        assert.equal((await js('videoWorkflowTest.materialScenario("preflight")')).blocked, true);
        assert.equal(videoOperations.filter(operation => operation === 'prepare').length, beforePrepare);
        const unknown = await js('videoWorkflowTest.materialScenario("submission")');
        assert.ok(unknown.feedback?.diagnostic?.uploadCompleted, JSON.stringify({ outcome: unknown, submitCount: submitted.length, recentOperations: videoOperations.slice(-5) }));
        assert.equal(unknown.feedback.diagnostic.gatewayRequestId, requestId);
        assert.deepEqual(unknown.feedback.bindings, []);
        assert.deepEqual(unknown.feedback.candidates.map(item => item.id), ['uploaded', 'second']);
        assert.doesNotMatch(JSON.stringify(unknown), /private-provider|https:\/\/private|sk-private/);
        materialError = { code: 'invalid_request_error', param: 'reference_images[1]', message: '参考图片 1，' + privateMaterialText };
        const targeted = await js('videoWorkflowTest.materialScenario("targeted")');
        assert.deepEqual(targeted.feedback?.bindings.map(item => item.id), ['second']);
        assert.match(targeted.feedback.bindings[0].version, /^[0-9a-f]{64}$/);
        materialError = { code: 'reference_upload_failed', type: 'video_error', message: '参考图片 2，' + privateMaterialText };
        const stripped = await js('videoWorkflowTest.materialScenario("targeted")');
        assert.equal(stripped.feedback?.diagnostic?.errorCode, 'reference_upload_failed');
        assert.deepEqual(stripped.feedback.bindings.map(item => [item.id, item.kind, item.index]), [['second', 'image', 1]]);
        assert.doesNotMatch(JSON.stringify(stripped), /private-provider|private\.invalid|sk-private|余额|9966/);
        materialError = { ...materialError, message: '参考图片 3，' + privateMaterialText };
        const outOfRange = await js('videoWorkflowTest.materialScenario("targeted")');
        assert.deepEqual(outOfRange.feedback?.bindings, []);
        assert.equal(outOfRange.feedback.diagnostic.referenceIssues, undefined);
        assert.deepEqual(outOfRange.feedback.candidates.map(item => item.id), ['uploaded', 'second']);
        materialError = { code: 'invalid_request_error', stage: 'submit', upload_completed: true, message: privateMaterialText, param: 'reference_images[0]',
            reference_errors: [{ kind: 'video', index: 0, code: 'media_too_large' }, { kind: 'image', index: 1, code: 'invalid_reference_dimensions' },
                { kind: 'audio', index: 0, code: 'invalid_reference_format' }, { kind: 'video', index: 0, code: 'media_too_large' },
                { kind: 'audio', index: 1, code: 'invalid_reference_format' }] };
        const mixedRejection = await js('videoWorkflowTest.materialScenario("mixed")');
        assert.deepEqual(mixedRejection.feedback?.bindings.map(({ id, index, code }) => [id, index, code]), [
            ['mixed-film', 0, 'media_too_large'], ['second', 1, 'invalid_reference_dimensions'], ['mixed-sound', 0, 'invalid_reference_format'],
        ], JSON.stringify(mixedRejection));
        assert.equal(mixedRejection.feedback.diagnostic.referenceIssues.length, 3);
        assert.doesNotMatch(JSON.stringify(mixedRejection), /private-provider|private\.invalid|sk-private|余额|9966|file_synthetic/);
        assert.equal(submitted.length, 5, 'only the five explicit mock scenarios, no automatic retry');
        assert.ok(submitted.every(item => item.key === 'mock-prepared-video'));

        recoveryJob = { key: 'unconfirmed-job', diagnosticId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa2', model: 'oneyes-minimax::fast-video-magi2', site: 'https://oneyes.ai',
            state: 'failed', errorCode: 'invalid_reference_format', createdAt: Date.now(), parameters: { size: '16:9' }, target: { projectId: await js('videoWorkflowTest.projectId'), nodeId: 'unconfirmed-video' },
            diagnostics: { submit: videoRequestDiagnostic('https://oneyes.ai', { error: { code: 'invalid_reference_format', stage: 'submit', upload_completed: true } }, { 'x-request-id': requestId }, 400) } };
        await js('videoWorkflowTest.seedUnconfirmedTask(' + JSON.stringify(unknown.feedback) + ')');
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=unconfirmed-video]"))');
        await js('videoWorkflowTest.refreshRecovery()');
        const rejection = '[data-node-id=unconfirmed-video] [data-video-material-feedback]';
        await wait(`document.querySelector('${rejection}')?.innerText.includes('未能确认具体素材')`);
        assert.match(await js(`document.querySelector('${rejection}').innerText`), /素材已上传，视频提交被拒/);
        await wait(`document.querySelector('${rejection} [data-video-material-candidates]')?.innerText.includes('参考图片 2')`);
        assert.doesNotMatch(await js(`document.querySelector('${rejection}').innerText`), /private-provider|private\.invalid|sk-private|余额|9966/);
        assert.equal(await js('[...document.querySelectorAll("[data-node-id=unconfirmed-video] button")].some(button=>button.textContent.includes("查看原任务"))'), false);
        // A focused Electron document may choose the modern clipboard API instead of execCommand.
        // Keep both branches isolated from the system clipboard and verify the value actually copied.
        await js(`{
            Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
                writeText: async value => { window.fixtureCopied = value; },
            } });
            document.execCommand = command => {
                if (command !== "copy") return false;
                window.fixtureCopied = document.getSelection().toString();
                return true;
            };
            void 0;
        }`);
        await js(`document.querySelector('${rejection} button').click()`);
        await wait("document.body.innerText.includes('已复制本站请求编号')");
        assert.equal(await js('window.fixtureCopied'), requestId);
        await js('videoWorkflowTest.seedUnconfirmedTask(' + JSON.stringify(mixedRejection.feedback) + ')');
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest)');
        await js('videoWorkflowTest.refreshRecovery()');
        await wait(`document.querySelector('${rejection}')?.innerText.includes('参考音频 1')`);
        const description = await js(`document.querySelector('${rejection}').innerText`);
        for (const label of ['参考图片 2', '参考视频 1', '参考音频 1']) assert.ok(description.includes(label), description);
        assert.doesNotMatch(description, /参考图片 1|参考音频 2|private-provider|private\.invalid|sk-private|余额|9966/);
        await js('videoWorkflowTest.seedUnconfirmedTask(' + JSON.stringify(stripped.feedback) + ')');
        await win.loadURL('oneyes-canvas://app/');
        await wait("Boolean(window.videoWorkflowTest)");
        await js('videoWorkflowTest.refreshRecovery()');
        await wait("document.querySelector('" + rejection + "')?.innerText.includes('参考图片 2')");
        assert.match(await js("document.querySelector('" + rejection + "').innerText"), /参考素材上传失败/);
        assert.doesNotMatch(await js("document.querySelector('" + rejection + "').innerText"), /参考图片 1|private-provider|private\.invalid|sk-private|余额|9966/);
        // A crash can leave the durable diagnostic without renderer feedback.
        recoveryJob.diagnostics = { submit: mixedRejection.feedback.diagnostic };
        await js('videoWorkflowTest.seedUnconfirmedTask()');
        await win.loadURL('oneyes-canvas://app/');
        await wait("Boolean(window.videoWorkflowTest && document.querySelector('[data-node-id=unconfirmed-video]'))");
        await js('videoWorkflowTest.refreshRecovery()');
        await wait(`document.querySelector('${rejection}')?.innerText.includes('参考图片 2')`);
        await js(`[...document.querySelectorAll('[data-node-id=unconfirmed-video] button')].find(b=>b.textContent.includes('查看提交记录')).click()`);
        const taskList = '[aria-label=视频任务列表]';
        await wait(`document.querySelector('${taskList}')?.innerText.includes('参考音频 1')`);
        for (const selector of [taskList, rejection]) {
            const summary = await js(`document.querySelector('${selector}').innerText`);
            for (const label of ['参考图片 2', '参考视频 1', '参考音频 1']) assert.ok(summary.includes(label), summary);
            assert.doesNotMatch(summary, /参考图片 1|参考音频 2|private-provider|private\.invalid|sk-private|余额|9966|查看原任务|继续取回/);
        }
        await js(`{
            window.fixtureCopied = "";
            Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
                writeText: async value => { window.fixtureCopied = value; },
            } });
            document.execCommand = () => { window.fixtureCopied = document.getSelection().toString(); return true; };
            void 0;
        }`);
        await js(`[...document.querySelectorAll('${taskList} button')].find(b=>b.textContent.includes('复制本站请求编号')).click()`);
        await wait("window.fixtureCopied === " + JSON.stringify(requestId));
        // Only the native task journal survived. The server gave no index:
        // list the submitted positions without asserting any of them is wrong.
        recoveryJob.diagnostics = safeVideoDiagnostics({ submit: unknown.feedback.diagnostic },
            ['image', 'image', 'video', 'audio'].map(kind => ({ kind, id: 'opaque', storageKey: 'https://private.invalid' })));
        await js('videoWorkflowTest.seedUnconfirmedTask()');
        await win.loadURL('oneyes-canvas://app/');
        await wait("Boolean(window.videoWorkflowTest && document.querySelector('[data-node-id=unconfirmed-video]'))");
        await js('videoWorkflowTest.refreshRecovery()');
        await wait(`document.querySelector('${rejection} [data-video-material-candidates]')?.innerText.includes('参考音频 1')`);
        await js('videoWorkflowTest.openVideoTasks()');
        await wait(`document.querySelector('${taskList}')?.innerText.includes('待检查素材')`);
        for (const selector of [taskList, rejection]) {
            const summary = await js(`document.querySelector('${selector}').innerText`);
            for (const label of ['未能确认具体素材', '待检查素材', '参考图片 1', '参考图片 2', '参考视频 1', '参考音频 1'])
                assert.ok(summary.includes(label), summary);
            assert.doesNotMatch(summary, /请检查本次提交的|private\.invalid|opaque|查看原任务|继续取回|重新生成/);
        }
        assert.equal(submitted.length, 5);
        assert.deepEqual(external, []);
        console.log('NATIVE_VIDEO_MATERIALS_MIXED_ERRORS_PENDING_SYNC_RULE_CHANGES_SAFE_LINKS_ACTUAL_DECODE_AND_MOCK_SUBMIT_REJECTION_OK');
        if (process.env.CANVAS_VIDEO_WORKFLOW_SCREENSHOT) { win.showInactive(); win.webContents.invalidate(); await new Promise(resolve => setTimeout(resolve, 500)); await writeFile(join(tmpdir(), 'oneyes-video-workflow.png'), (await win.capturePage()).toPNG()); }
        const submissionsBeforeRepair = submitted.length;
        recoveryJob = undefined;
        await js('videoWorkflowTest.seedConfigChecks()');
        console.log('NATIVE_VIDEO_WORKFLOW_CONFIG_FIXTURE_READY');
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=audit-a]"))');
        await js('videoWorkflowTest.setupMaterials()');
        const selector = (id, query) => 'document.querySelector(' + JSON.stringify(panel(id) + ' ' + query) + ')';
        const submit = id => selector(id, 'button.ant-btn-primary');
        const preflight = id => selector(id, '[data-config-video-preflight]');
        const inspect = id => selector(id, '[data-config-missing-reference]');
        const openComposer = id => 'document.querySelector(' + JSON.stringify('[data-node-panel="' + id + '"] [contenteditable=true]') + ')';
        const editPrompt = (id, value) => js('(()=>{const e='+openComposer(id)+';e.focus(); e.textContent='+JSON.stringify(value)+';e.dispatchEvent(new InputEvent("input",{bubbles:true})); e.blur();})()');
        const shouldBeEnabled = id => 'Boolean(' + submit(id) + ' && !' + submit(id) + '.disabled)';
        await wait(preflight('audit-prompt') + '?.textContent.includes("还差 2 个")');
        assert.equal(await js(submit('audit-prompt') + '.disabled'), true);
        await js(preflight('audit-prompt') + '.click()');
        await wait('Boolean(' + openComposer('audit-prompt') + ')');
        await editPrompt('audit-prompt', '  ' + '🎬'.repeat(10) + '  ');
        await wait(shouldBeEnabled('audit-prompt'));
        await wait(preflight('audit-duration') + '?.textContent.includes("支持 4–30 秒")');
        assert.equal(await js(submit('audit-duration') + '.disabled'), true);
        await js(preflight('audit-duration') + '.click()');
        await wait('Boolean(document.querySelector(".canvas-image-settings-popover"))');
        assert.equal(await js(selector('audit-duration', '[data-config-node-settings] button') + '.getAttribute("aria-expanded")'), 'true');
        await js('document.body.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))');

        await wait(inspect('audit-reference') + '?.textContent.includes("2 项引用失效")');
        assert.equal(await js(submit('audit-reference') + '.disabled'), true);
        const imageCount = selector('audit-reference', '[data-config-reference-count][aria-label^="参考图 "]');
        assert.match(await js(imageCount + '.textContent'), /0\/1/);
        await js(inspect('audit-reference') + '.click()');
        await wait(openComposer('audit-reference') + '?.querySelectorAll("[data-missing-reference]").length===2');
        await click('移除失效引用');
        await wait('!' + inspect('audit-reference'));
        await wait(imageCount + '?.title.includes("本次使用 1 项")');
        await editPrompt('audit-reference', '这个镜头保持固定构图 @[node:audit-image]');
        await wait(imageCount + '?.title.includes("本次使用 1 项")');
        await wait(shouldBeEnabled('audit-reference'));
        assert.equal(submitted.length, submissionsBeforeRepair, 'repairing references and parameters must not create a video');
        console.log('NATIVE_VIDEO_WORKFLOW_REPAIRED_REFERENCES_BEFORE_SUBMISSION_OK');

        await js('videoWorkflowTest.mode("hold")');
        await js('(()=>{const b='+submit('audit-a')+';b.click();b.click()})()');
        await wait('videoWorkflowTest.calls().length===1 && '+submit('audit-a')+'?.classList.contains("ant-btn-dangerous")');
        await start('audit-b');
        await wait('videoWorkflowTest.calls().length===2 && '+submit('audit-b')+'?.classList.contains("ant-btn-dangerous")');
        assert.equal(await js(submit('audit-a') + '.getAttribute("aria-label")'), '停止');
        const stop = async id => {
            const dialog = '.ant-modal-confirm .ant-btn-dangerous';
            await wait('!document.querySelector(".ant-modal-confirm")');
            await js(submit(id) + '.click()');
            await wait('Boolean(document.querySelector(' + JSON.stringify(dialog) + '))');
            // An occluded window may suspend rAF. Use the fixture's bounded hit-test
            // and wait for the dialog's own animations before clicking.
            win.showInactive();
            win.webContents.invalidate();
            await wait(`(() => {
                const confirm = document.querySelector(${JSON.stringify(dialog)});
                if (!confirm || confirm.disabled) return false;
                const rect = confirm.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight
                    && confirm.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
                    && !confirm.closest('.ant-modal-confirm').getAnimations({ subtree: true }).some(animation => animation.playState === 'running');
            })()`);
            await js('document.querySelector(' + JSON.stringify(dialog) + ').click()');
            await wait(shouldBeEnabled(id) + ' && ' + submit(id) + '.textContent.trim()==="开始生成" && !document.querySelector(".ant-modal-confirm")');
        };
        await stop('audit-b');
        assert.equal(await js(submit('audit-a') + '.getAttribute("aria-label")'), '停止');
        assert.equal(await js('videoWorkflowTest.state().nodes.find(n=>n.id==="audit-a").metadata.status'), 'loading');
        await stop('audit-a');
        assert.equal(await js('videoWorkflowTest.calls().length'), 2);
        assert.equal(submitted.length, submissionsBeforeRepair);
        const wiredCount = selector('audit-wired', '[data-config-reference-count][aria-label^="参考视频 "]');
        await wait(wiredCount + '?.title.includes("本次使用 1 项")');
        await wait(shouldBeEnabled('audit-wired'));
        await start('audit-wired');
        await wait('videoWorkflowTest.state().nodes.find(n=>n.id==="audit-wired").metadata.status==="error"');
        assert.deepEqual(submitted.slice(submissionsBeforeRepair), [{ id: 'happywan', key: 'mock-prepared-video' }]);
        assert.deepEqual(external, []);
        console.log('HAPPYWAN_PLAIN_PROMPT_WIRED_ORIGINAL_1080P_ADAPTIVE_SINGLE_SUBMISSION_OK');
        assert.deepEqual(external, []);
        console.log('NATIVE_CONFIG_INDEPENDENT_STOP_DOUBLE_CLICK_REFERENCE_USAGE_MISSING_CHIPS_AND_VIDEO_PREFLIGHT_OK');
        routing = true;
        await js('videoWorkflowTest.setVideoPriority(true)');
        await wait(selector('audit-prompt', '[data-route-badge]') + '?.innerText.includes("优先")');
        await start('audit-prompt');
        await wait('videoWorkflowTest.state().nodes.some(node=>node.metadata?.videoTaskId==="original-alternate-receipt" && node.metadata?.status==="success")');
        await js('videoWorkflowTest.flush()');
        const routedCanvas = await js('videoWorkflowTest.savedCanvas()');
        const source = routedCanvas.nodes.find(node => node.id === 'audit-prompt');
        const routedResult = routedCanvas.nodes.find(node => node.metadata?.videoTaskId === 'original-alternate-receipt');
        assert.deepEqual(routingPosts.map(body => body.model), ['fast-video-magi2', 'fixture-audio-reference']);
        assert.deepEqual({ ...routingPosts[1], model: routingPosts[0].model }, routingPosts[0]);
        assert.equal(routingJobs[0].target.nodeId, routingJobs[1].target.nodeId);
        assert.equal(source.metadata.model, routingJobs[0].model);
        assert.equal(routedResult.metadata.videoJobKey, routingJobs[1].key);
        assert.equal(routedResult.metadata.model, routingJobs[1].model);
        assert.equal(routedCanvas.connections.filter(item => item.fromNodeId === source.id && item.toNodeId === routedResult.id).length, 1);
        await js('videoWorkflowTest.setVideoPriority(false)');
        routing = false;
        console.log('NATIVE_CANVAS_VIDEO_PRIORITY_REJECTION_PRESERVES_SOURCE_AND_STORES_EXACT_ALTERNATE_RECEIPT_OK');
        const ordered = await js('videoWorkflowTest.seedFixedVideo()');
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=fixed-config]"))');
        await js('videoWorkflowTest.setupMaterials()');
        const fixedChecks = await js('videoWorkflowTest.fixedMaterialChecks()');
        assert.match(fixedChecks.ordinary.narrow.join(), /宽高比.*0\.4/);
        assert.deepEqual(fixedChecks.ordinary.exact, []);
        assert.equal(fixedChecks.ordinary.small.length, 2);
        assert.match(fixedChecks.ordinary.one.join(), /42 秒.*30 秒/);
        assert.match(fixedChecks.ordinary.two.join(), /42 秒.*30 秒/);
        assert.deepEqual(fixedChecks.extend.one, []);
        assert.deepEqual(fixedChecks.extend.two, []);
        assert.match(fixedChecks.ordinary.short.join(), /至少 2 秒/);
        await wait(shouldBeEnabled('fixed-config'));
        await js(selector('fixed-config', '[data-config-node-settings] button') + '.click()');
        await wait('Boolean(document.querySelector(".canvas-image-settings-popover [data-video-fixed-audio]"))');
        const fixedText = await js('document.querySelector(".canvas-image-settings-popover").innerText');
        assert.match(fixedText, /固定开启/);
        assert.doesNotMatch(fixedText, /首尾帧|续写原片|成片格式/);
        await js('document.body.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))');
        routing = true;
        await start('fixed-config');
        await wait('videoWorkflowTest.state().nodes.some(node=>node.metadata?.videoTaskId==="fixture-fixed-video" && node.metadata?.status==="success")');
        routing = false;
        assert.deepEqual(fixedRequests, [{
            fields: ['model', 'prompt', 'duration', 'resolution', 'ratio', 'reference_images', 'reference_images', 'reference_images', 'reference_videos'],
            hashes: ordered, motion: true, key: routingJobs.at(-1).key, values: ['magi-2-1080p', '1080p', '21', '16:9'],
        }]);
        assert.deepEqual(external, []);
        console.log('NATIVE_CANVAS_FIXED_FORMAT_3_IMAGES_21S_MOTION_ORDER_SIZE_LIMITS_EXTENSION_AND_SINGLE_POST_OK');
        await js('videoWorkflowTest.seedOutputChecks()');
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=retry-config]"))');
        const configState = id => 'videoWorkflowTest.state().nodes.find(n=>n.id===' + JSON.stringify(id) + ')';
        await js('videoWorkflowTest.mode("error")');
        await start('retry-config');
        await wait(configState('retry-config') + '.metadata.status==="error"');
        await js('document.querySelector("[data-node-id=retry-config]").dispatchEvent(new MouseEvent("mousedown",{button:0,bubbles:true}))');
        await wait('Boolean(document.querySelector("[data-node-toolbar=retry-config]"))');
        assert.equal(await js('Boolean(document.querySelector(\'[data-node-toolbar=retry-config] [aria-label="重新生成"]\'))'), false);
        assert.doesNotMatch(await js('document.querySelector("[data-node-toolbar=retry-config]").innerText'), /重试/);
        await js('videoWorkflowTest.mode("success")');
        const reviewNotice = selector('review-config', '[data-audio-submission=review]');
        assert.equal(await js('Boolean(' + reviewNotice + ')'), false);
        for (const [index, id] of ['retry-config', 'retry-config', 'review-config'].entries()) {
            await wait(shouldBeEnabled(id) + ' && ' + submit(id) + '.textContent.trim()==="开始生成"');
            await start(id);
            await wait('videoWorkflowTest.calls().length===' + (index + 2) + ' && ' + configState(id) + '.metadata.status==="success" && videoWorkflowTest.state().nodes.filter(n=>n.type==="text"&&n.metadata.status==="success").length===' + (index + 1));
        }
        assert.deepEqual(await js('videoWorkflowTest.calls().map(c=>c.model)'), Array(4).fill('gpt-5.4'));
        const outputBoard = await js('videoWorkflowTest.state()');
        assert.equal(outputBoard.nodes.filter(n => n.type === 'config').length, 2);
        assert.equal(outputBoard.connections.length, 4);
        const results = outputBoard.nodes.filter(n => n.type === 'text').sort((a, b) => a.position.y - b.position.y);
        assert.equal(results.length, 4);
        for (const [i, item] of results.entries()) {
            if (i) assert.ok(item.position.y >= results[i - 1].position.y + results[i - 1].height);
            assert.ok(outputBoard.connections.some(edge => edge.toNodeId === item.id));
        }
        const switchReviewMode = label => js('[...document.querySelectorAll("[data-node-id=review-config] .canvas-config-mode label")].find(item => item.textContent.trim() === ' + JSON.stringify(label) + ').click()');
        const reviewGeometry = async () => {
            const measured = `(() => {
                const root = document.querySelector('[data-node-id=review-config]');
                const model = ${configState('review-config')}, scale = videoWorkflowTest.state().viewport.k;
                const box = root.getBoundingClientRect(), pin = root.querySelector('.cursor-crosshair').getBoundingClientRect();
                const action = root.querySelector('.ant-btn-primary').getBoundingClientRect();
                const tabs = root.querySelector('.canvas-config-mode');
                if (Math.abs(box.height / scale - model.height) > 0.1 || Math.abs(box.width / scale - model.width) > 0.1) return null;
                return { height: model.height, width: model.width, top: model.position.y,
                    centered: Math.abs(pin.y + pin.height / 2 - box.y - box.height / 2) < 1,
                    fits: action.bottom < box.bottom && [...tabs.querySelectorAll('label')].every(el => el.getBoundingClientRect().right <= box.right) };
            })()`;
            await wait(measured);
            const geometry = await js(measured);
            assert.ok(geometry.centered && geometry.fits, JSON.stringify(geometry));
            return geometry;
        };
        const resizeReview = async width => {
            await js(`(() => {
                const root = document.querySelector('[data-node-id=review-config]'), scale = videoWorkflowTest.state().viewport.k;
                const handle = root.querySelector('[data-resize-corner=top-right]'), box = root.getBoundingClientRect();
                const event = (name, x, y) => new MouseEvent(name, { bubbles: true, button: 0, clientX: x, clientY: y });
                handle.dispatchEvent(event('mousedown', box.right, box.top));
                window.dispatchEvent(event('mousemove', box.left + ${width} * scale, box.top + 64));
                window.dispatchEvent(event('mouseup', box.left + ${width} * scale, box.top + 64));
            })()`);
            await wait('Math.abs(' + configState('review-config') + '.width-' + width + ') < 1');
            return reviewGeometry();
        };
        const textBox = await reviewGeometry();
        const narrow = await resizeReview(220);
        assert.equal(narrow.top, textBox.top);
        assert.ok(narrow.height > textBox.height);
        assert.deepEqual(await resizeReview(textBox.width), textBox);
        await switchReviewMode('音频');
        await wait(reviewNotice + ' && ' + submit('review-config') + '.disabled');
        await wait(configState('review-config') + '.metadata.generationMode==="audio"');
        const audioBox = await reviewGeometry();
        assert.equal(audioBox.top, textBox.top);
        assert.ok(audioBox.height > textBox.height);
        await js('videoWorkflowTest.flush()');
        await win.loadURL('oneyes-canvas://app/');
        await wait('window.videoWorkflowTest && ' + reviewNotice + ' && ' + submit('review-config') + '.disabled');
        assert.deepEqual(await reviewGeometry(), audioBox);
        assert.equal(await js(configState('review-config') + '.metadata.audioSubmission.id'), 'saved-audio-record');
        await switchReviewMode('文本');
        await wait(shouldBeEnabled('review-config') + ' && !' + reviewNotice);
        assert.deepEqual(await reviewGeometry(), textBox);
        console.log('NATIVE_CONFIG_AUTO_HEIGHT_WIDTH_DRAG_ZOOM_PIN_MODES_AND_REOPEN_OK', textBox.height, narrow.height, audioBox.height);
        assert.deepEqual(await js('videoWorkflowTest.calls()'), []);
        assert.deepEqual(external, []);
        console.log('NATIVE_CONFIG_TYPED_GENERATION_AUDIO_REVIEW_RELOAD_AND_RESULT_SPACING_OK');
        // Real native file / encrypted journal and renderer IndexedDB, with a simulated OneYes receipt.
        nativeVideo = makeNativeVideo();
        const projectId = await js('videoWorkflowTest.projectId');
        const key = await nativeVideo.prepare({
            site: videoCredential.baseUrl, apiKey: videoCredential.apiKey, channelId: videoCredential.id, accountId: 42,
            model: 'default::grok-imagine-video', provider: 'openai', target: { projectId, nodeId: 'native-saved-video' },
        });
        const headers = { Authorization: 'Bearer fixture-key', 'Content-Type': 'application/json', 'Idempotency-Key': key };
        await nativeVideo.beforeSubmit(key, videoCredential.baseUrl + '/v1/videos', headers, '{}');
        await js('videoWorkflowTest.seedNativeSave(' + JSON.stringify(key) + ',' + JSON.stringify(taskId) + ')');
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=native-saved-video]"))');
        const savedLabel = 'document.querySelector("[data-node-id=native-saved-video] [role=status]")?.textContent.includes("已保存到本机")';
        await nativeVideo.receipt(key, Response.json({ id: taskId }));
        await wait('window.fixtureVideoAttachmentSent === true');
        const attachment = pendingAttach;
        assert.equal(attachment.sha256, createHash('sha256').update(videoBytes).digest('hex'));
        assert.equal((await nativeVideo.list())[0].canvasAttachment, undefined);
        assert.equal(Boolean(await js(savedLabel)), false);
        await js('videoWorkflowTest.openVideoTasks()');
        await wait('document.body.innerText.includes("等待关联画布") && document.body.innerText.includes("重试关联")');
        assert.equal(receipts.length, 0);
        releaseAttachment();
        await wait(savedLabel + ' && document.body.innerText.includes("已保存到本机")');
        assert.equal((await nativeVideo.list())[0].canvasAttachment, attachment.sha256);
        assert.equal(nativeRequests.filter(path => path.endsWith('/content')).length, 1);
        const until = Date.now() + 30000;
        for (;;) {
            const proof = JSON.parse(await videoVault.read()).jobs[0].saveReceipt;
            if (proof?.state === 'confirmed') break;
            if (Date.now() > until || proof && proof.state !== 'pending') throw Error('Missing MP4 confirmation ' + JSON.stringify({ receipts, proof }));
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.deepEqual(receipts, [{ target: videoCredential.baseUrl + videoPath + '/content', attachment: attachment.sha256, state: 'saved' }]);
        assert.deepEqual(loopback, [{ path: videoPath + '/content', method: 'HEAD', tag, auth: 'Bearer fixture-key', cookie: undefined, range: undefined }]);

        await nativeVideo.close();
        nativeVideo = makeNativeVideo();
        await win.loadURL('oneyes-canvas://app/');
        await wait(savedLabel);
        const networkAfterRestart = nativeRequests.length;
        assert.equal(networkAfterRestart, 2, 'valid files are reused offline across a restart');
        const retiringVideo = nativeVideo;
        await retiringVideo.close();
        pending = true;
        await rename(join(profile, 'video-results', key + '.video'), join(profile, 'video-results', 'isolated-missing-video.mp4'));
        // Chromium can ask the retiring worker for another Range during page replacement.
        const late = retiringVideo.request(new Request('oneyes-canvas://app/video-tasks/' + key + '/content', { method: 'HEAD' }));
        nativeVideo = makeNativeVideo();
        assert.equal((await late).status, 503);
        assert.equal(await retiringVideo.attachResult(attachment), false);
        await win.loadURL('oneyes-canvas://app/');
        await wait('Boolean(window.videoWorkflowTest && document.querySelector("[data-node-id=native-saved-video]"))');
        await wait('!document.querySelector("[data-node-id=native-saved-video] video") && !(' + savedLabel + ')');
        const recovering = await js('videoWorkflowTest.state().nodes.find(node => node.id === "native-saved-video").metadata');
        assert.equal(recovering.videoJobKey, key);
        assert.equal(recovering.videoTaskId, taskId);
        assert.equal(recovering.videoSavedSha256, undefined);
        pending = false;
        await nativeVideo.retry(key);
        await wait(savedLabel);
        assert.equal(nativeRequests.filter(path => path.endsWith('/content')).length, 2);
        assert.equal((await nativeVideo.list())[0].canvasAttachment, attachment.sha256);
        assert.deepEqual(await js('videoWorkflowTest.errors()'), []);
        assert.deepEqual(external, []);
        assert.equal(receipts.length, 1, 'no duplicate confirmation after restarting or recovering the same video');
        assert.equal(loopback.length, 1);
        console.log('NATIVE_MP4_CONDITIONAL_HEAD_AFTER_DURABLE_ATTACHMENT_OK');
        console.log('NATIVE_VIDEO_SAVED_AFTER_CANVAS_FLUSH_AND_GET_ONLY_RESTART_RECOVERY_OK');
        console.log('VIDEO_WORKFLOW_OK', { frames: 3, originalSize: '192x128', mockedModelRequests: 4, nativeSampling: true, restart: true, manualRetry: true, cancel: true });
    } catch (error) { console.error('VIDEO_WORKFLOW_FAILED', error); console.error(await js('({body:document.body.innerText.slice(-1400),errors:window.videoWorkflowTest?.errors()})')); throw error; }
    finally { releaseAttachment(); server.close(); win.destroy(); await nativeVideo?.close(); await media.close(); }
}).then(() => app.exit(0)).catch(error => { console.error(error); app.exit(1); });
