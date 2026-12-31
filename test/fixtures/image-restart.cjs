const { app, BrowserWindow, protocol, net, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { createVault } = require('../../desktop/vault.cjs');
const { route } = require('../../desktop/protocol.cjs');
const { downloadImage } = require('../../desktop/image-download.cjs');
const { readFileSync, writeFileSync, existsSync, readdirSync } = require('node:fs');
const { createServer } = require('node:http');
const base = process.argv[2], profile = process.env.CANVAS_IMAGE_TEST_PROFILE, phase = process.env.CANVAS_IMAGE_TEST_PHASE;
console.log('ASYNC_IMAGE_RESTART_START', phase);
app.setPath('userData', profile);
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
app.whenReady().then(async () => {
    const vault = createVault(profile);
    ipcMain.handle('collaboration:call', () => undefined);
    ipcMain.handle('update:call', () => ({ status: 'idle' }));
    ipcMain.handle('diagnostics:report', () => {}); // Isolated fixture; never upload test errors.
    ipcMain.handle('config:read', () => vault.read());
    ipcMain.handle('config:write', (_event, value) => vault.write(value));
    ipcMain.handle('config:remove', () => vault.remove());
    const counter = resolve(profile, 'posts.json');
    const posts = () => existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
    let downloads = 0;
    const uploads = [];
    // Optional private fixture directory is local-only; never commit user images.
    const referenceDir = process.env.CANVAS_IMAGE_REFERENCE_DIR;
    const references = referenceDir ? readdirSync(referenceDir).filter(name => /\.(png|jpe?g)$/i.test(name)).sort().map(name => readFileSync(resolve(referenceDir, name))) : [];
    let attemptedPosts = 0;
    const signedImages = [0, 1, 2].map(index => `https://images.example.test/restarted-${index}.png?signature=a%2Fb%3D&x=1&x=2`);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGNgYPiHhIjiAACNIw/hUmVovQAAAABJRU5ErkJggg==', 'base64');
    const pendingImages = new Map();
    const { length, cut, synthetic } = require('./image-range.cjs');
    const { digest } = require('../../desktop/image-files.cjs');
    const rangeImage = synthetic();
    const intact = 'restartTest.allBlobs("' + digest(rangeImage) + '")';
    const firstHalf = Promise.withResolvers();
    let polls = 0, manualResumes = 0;
    let streamCalls = 0;
    const imageServer = createServer(async (req, res) => {
        if (req.url === '/stream-api') {
            try {
                streamCalls++;
                assert.equal(req.method, 'POST');
                assert.equal(req.headers.accept, 'text/event-stream');
                assert.equal(req.headers.authorization, 'Bearer fixture-private-key');
                const chunks = []; for await (const chunk of req) chunks.push(chunk);
                const request = new Request('http://fixture', { method: 'POST', headers: req.headers, body: Buffer.concat(chunks) });
                const form = req.headers['content-type'].includes('multipart/') ? await request.formData() : undefined;
                const body = form ? undefined : await request.json();
                assert.equal(form ? form.get('stream') : body.stream, form ? 'true' : true);
                assert.equal(form ? form.get('size') : body.size, '2048x1152');
                assert.equal(Number(form ? form.get('n') : body.n), 1);
                if (form) assert.ok(form.get('image') instanceof Blob);
                res.setHeader('Content-Type', 'text/event-stream');
                res.write('event: image_generation.partial_image\ndata: {"b64_json":"preview"}\n\n');
                res.end(`event: image_generation.completed\ndata: {"b64_json":"${png.toString('base64')}","output_index":0}\n\ndata: [DONE]\n\n`);
            } catch (error) { console.error(error); res.statusCode = 500; res.end(); }
            return;
        }
        assert.equal(req.headers.authorization, undefined); assert.equal(req.headers.cookie, undefined);
        res.setHeader('Content-Type', 'image/png'); // Deliberately no Access-Control-Allow-Origin.
        if (phase === 'partial' && req.url.includes('index=')) {
            const index = Number(new URL(req.url, 'http://fixture').searchParams.get('index'));
            pendingImages.set(index, res);
            // A serial downloader cannot pass: every sibling must start before any finishes.
            if (pendingImages.size === 3) for (const index of [2, 1, 0]) {
                const response = pendingImages.get(index);
                if (index === 0) {
                    response.writeHead(200, { ETag: '"original"', 'Content-Length': length });
                    response.write(rangeImage.subarray(0, cut)); // disconnect after healthy siblings are saved
                } else response.end(png);
            }
        } else if (phase === 'headless' && req.url.includes('index=')) {
            assert.equal(req.url, '/image.png?index=0');
            assert.equal(req.headers.range, 'bytes=' + cut + '-');
            assert.equal(req.headers['if-range'], '"original"');
            res.writeHead(206, { ETag: '"original"', 'Content-Length': length - cut,
                'Content-Range': 'bytes ' + cut + '-' + (length - 1) + '/' + length });
            res.end(rangeImage.subarray(cut));
        } else res.end(png);
    });
    // Some hosts assign ephemeral ports forbidden by Fetch/Chromium (e.g. 6666).
    // Probe with the standard Fetch port rules instead of weakening browser security.
    for (;;) {
        await new Promise(resolve => imageServer.listen(0, '127.0.0.1', resolve));
        try { await (await fetch(`http://127.0.0.1:${imageServer.address().port}/image.png`)).arrayBuffer(); break; }
        catch (error) {
            await new Promise(resolve => imageServer.close(resolve));
            if (error.cause?.message !== 'bad port') throw error;
        }
    }
    const imageOrigin = `http://127.0.0.1:${imageServer.address().port}/image.png`;
    const { createImageTasks } = require('../../desktop/image-tasks.cjs');
    // Observe completed writes without holding the encrypted file open while
    // Windows replaces it. The independent on-disk assertion still follows.
    const encrypted = createVault(profile, 'image-tasks');
    let persisted, lastPhase;
    async function observe(work) {
        const value = await work();
        persisted = value ? JSON.parse(value).jobs[0]?.status : undefined;
        return value;
    }
    let win;
    const inbox = createImageTasks({
        ...(phase === 'headless' ? {
            vault: {
                read: () => observe(() => encrypted.read()),
                write: data => observe(async () => { await encrypted.write(data); return data; }),
            },
            report: ({ stage }) => { lastPhase = stage; },
        } : {}),
        directory: profile, binaries: resolve('desktop/media-bin'),
        credentials: async () => JSON.parse(await vault.read() || '{}').state?.config.channels || [],
        changed: id => { if (win && !win.isDestroyed()) win.webContents.send('image-tasks:changed', id); },
        progress: (...args) => {
            if (args[1] === 0 && args[2]?.receivedBytes === cut) firstHalf.resolve();
            if (win && !win.isDestroyed()) win.webContents.send('image-tasks:progress', ...args);
        },
        fetcher: async (url, options) => {
            if (signedImages.includes(url)) {
                assert.equal(options.credentials, 'omit');
                assert.equal(options.redirect, 'error');
                assert.equal(new Headers(options.headers).has('authorization'), false);
                downloads++;
                return net.fetch(imageOrigin + '?index=' + signedImages.indexOf(url), options);
            }
            const request = new Request(url, options);
            assert.equal(request.headers.get('authorization'), 'Bearer fixture-private-key');
            assert.equal(request.headers.has('x-oneyes-image-job'), false);
            if (request.method === 'POST') {
                assert.equal(url, 'https://oneyes.ai/v1/images/edits/async');
                attemptedPosts++;
                const form = await request.formData();
                assert.equal(form.get('size'), '2048x1152', 'native async edits retain the chosen resolution');
                const files = form.getAll('image[]');
                assert.equal(files.length, references.length || 4, 'all reference images must survive native multipart transport');
                assert.equal(form.get('image'), null);
                assert.equal(form.get('stream'), null);
                assert.equal(new Set(files.map(file => file.name)).size, files.length, 'reference filenames must be unique');
                const { fileTypeFromBuffer } = await import('../../web/node_modules/file-type/core.js');
                for (const [index, file] of files.entries()) {
                    const bytes = Buffer.from(await file.arrayBuffer());
                    const type = await fileTypeFromBuffer(bytes);
                    assert.equal(file.type, 'image/webp');
                    assert.equal(file.type, type.mime, 'MIME must match real image bytes, not the old storage label');
                    assert.ok(file.name.endsWith('.' + type.ext));
                    assert.equal(bytes.toString('ascii', 12, 16), 'VP8L', 'upload must use lossless WebP without camera metadata');
                    uploads.push(bytes);
                }
                writeFileSync(counter, String(posts() + 1));
                // Even an old expiry hint must not block the real query on restart.
                return Response.json({ task_id: 'imgtask_restart', status: 'processing', expires_at: 1 }, { status: 202 });
            }
            assert.equal(request.method, 'GET');
            assert.equal(new URL(url).pathname, '/v1/images/tasks/imgtask_restart');
            if (phase === 'submit') return new Response(null, { status: 502 });
            if (phase === 'partial' && ++polls > 1) return new Promise(() => {}); // restart during the manual GET
            return Response.json({ task_id: 'imgtask_restart', status: 'completed', result: { data: signedImages.map(url => ({ url })) } });
        },
    });
    ipcMain.handle('image-tasks:call', (_event, op, args) => {
        if (op === 'resume') manualResumes++;
        return inbox.call(op, args);
    });
    const { createImageExport } = require('../../desktop/image-export.cjs');
    const filePath = resolve(profile, '原图 1.png');
    let dialogs = 0;
    const exporter = createImageExport(async options => {
        assert.equal(options.defaultPath, '原图 1.png');
        return { canceled: ++dialogs === 1, filePath };
    });
    ipcMain.handle('image-export:select', (_, name, bytes) => exporter.select(name, bytes));
    ipcMain.handle('image-export:release', (_, token) => exporter.release(token));
    await inbox.restored;
    protocol.handle('oneyes-canvas', async request => {
        if (request.url.startsWith('oneyes-canvas://app/image-export/')) return exporter.request(request);
        if (request.url.startsWith('oneyes-canvas://app/image-inbox/')) return inbox.request(request);
        const url = new URL(request.url);
        if (url.pathname === '/fixture-references') return Response.json(references.length);
        if (url.pathname.startsWith('/fixture-references/')) return new Response(references[Number(url.pathname.split('/').pop())]);
        if (url.pathname.startsWith('/fixture-uploads/')) return new Response(uploads[Number(url.pathname.split('/').pop())], { headers: { 'Content-Type': 'image/webp' } });
        if (url.pathname.startsWith('/oneyes-api/')) {
            if (phase === 'completed' && request.method === 'POST' && !url.pathname.endsWith('/async')) return net.fetch(imageOrigin.replace('/image.png', '/stream-api'), { method: 'POST', headers: request.headers, body: await request.arrayBuffer() });
            const localId = request.headers.get('x-oneyes-image-job');
            assert.ok(localId, 'async creation must use the desktop queue');
            return inbox.submit(localId, route(request.url, resolve('web/dist')).apis[0],
                Object.fromEntries(request.headers), await request.arrayBuffer());
        }
        if (url.pathname === '/image-download') {
            const target = route(request.url, resolve('web/dist'));
            return downloadImage(request, target.image, async (url, options) => {
                const index = signedImages.indexOf(url);
                assert.notEqual(index, -1, 'signed object URL must survive the native route'); downloads++;
                return net.fetch(`${imageOrigin}?index=${index}`, options);
            });
        }
        return net.fetch(`${base}${url.pathname === '/' ? '/__image-restart' : url.pathname}${url.search}`);
    });
    if (phase === 'headless') {
        const until = Date.now() + 120000;
        while (persisted !== 'ready') {
            if (Date.now() > until) throw Error('Background recovery failed: ' + persisted + ', phase=' + lastPhase + ', downloads=' + downloads);
            await new Promise(resolve => setTimeout(resolve, 25));
        }
        const saved = JSON.parse(await createVault(profile, 'image-tasks').read()).jobs[0];
        assert.equal(saved.status, 'ready');
        assert.equal(BrowserWindow.getAllWindows().length, 0);
        assert.equal(saved.files.length, 3);
        assert.equal(saved.files.find(item => item.index === 0).sha256, digest(rangeImage));
        console.log('NATIVE_IMAGE_RANGE_OK', { resumedAt: cut, transferred: length - cut });
        assert.equal(downloads, 1, 'only the missing result is downloaded after a process restart');
        assert.equal(posts(), 1);
        assert.ok(!JSON.stringify(saved).includes('fixture-private-key') && !JSON.stringify(saved).includes('signature='));
        await inbox.close();
        console.log('NATIVE_IMAGE_HEADLESS_OK: original GET recovery and disk verification with no renderer');
        app.exit(0);
        return;
    }
    win = new BrowserWindow({ show: false, width: 1300, height: 850, webPreferences: { backgroundThrottling: false, additionalArguments: ['--oneyes-image-inbox', '--oneyes-image-export'], preload: resolve('desktop/preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const js = code => win.webContents.executeJavaScript(code);
    const wait = async condition => { const end = Date.now() + 120000; while (!await js(condition)) { if (Date.now() > end) throw Error('Timed out: ' + condition); await new Promise(resolve => setTimeout(resolve, 25)); } };
    try {
        await win.loadURL(`oneyes-canvas://app/${phase === 'submit' ? '?submit' + (referenceDir ? '&realReferences' : '') : ''}`);
        await wait('!!window.restartTest');
        if (phase === 'submit') {
            await wait('restartTest.state().tasks[0]?.remoteId === "imgtask_restart"');
            assert.equal(posts(), 1);
            assert.equal(attemptedPosts, 1, 'invalid references must fail before submitting a paid request');
            assert.equal(await js('restartTest.canceled()'), true, 'cancellation must stop normalization without submitting a request');
            const errors = await js('restartTest.invalidReferenceErrors()');
            assert.equal(errors.length, 2);
            assert.match(errors[0], /第 2 张参考图「损坏的图.png」/);
            assert.match(errors[1], /第 2 张参考图「缓存丢失.png」/);
            const { actual, expected } = await js('restartTest.validateUploads()');
            assert.deepEqual(actual.map(({ bytes, ...pixels }) => pixels), expected.map(({ bytes, ...pixels }) => pixels), 'every native multipart file must preserve decoded pixels, alpha, dimensions and order');
            console.log('REFERENCE_NORMALIZATION_OK', actual.map((image, index) => ({ width: image.width, height: image.height, originalBytes: expected[index].bytes, uploadBytes: image.bytes })));
            assert.ok(await js('restartTest.node().metadata.images[0].imageTaskId'));
            await js('restartTest.refresh()');
            await wait('restartTest.state().tasks[0].status === "waiting"');
        } else if (phase === 'partial') {
            await wait('restartTest.state().tasks[0]?.images.length === 2');
            await firstHalf.promise;
            await wait('Boolean(document.querySelector("[data-node-id=restart-node] [data-image-phase=download]"))');
            const node = 'document.querySelector("[data-node-id=restart-node]")';
            assert.equal(await js('Number(' + node + '.querySelector("[role=progressbar]").getAttribute("aria-valuenow"))'), Math.floor(cut / length * 100));
            await wait(node + '.textContent.includes("重新连接")');
            assert.equal(downloads, 3, 'the manual control appears before any automatic reconnect');
            await js('restartTest.panel()');
            await wait('document.querySelector("#recovery-panel [role=progressbar]")?.getAttribute("aria-valuenow")==="' + Math.floor(cut / length * 100) + '"');
            assert.equal(await js('document.querySelector("#recovery-panel").textContent.includes("重新连接")'), true);
            await js('(() => { const b = Array.from(' + node + '.querySelectorAll("button")).find(b => b.textContent.includes("重新连接")); b.click(); b.click(); })()');
            await wait('Boolean(document.querySelector("#recovery-panel [data-image-phase=query]"))');
            assert.equal(polls, 2, 'one new GET despite two clicks');
            assert.equal(manualResumes, 1);
            await wait('restartTest.state().tasks[0]?.status === "waiting" && restartTest.state().tasks[0].images.length === 2');
            assert.deepEqual(await js('restartTest.state().tasks[0].images.map(image => image.resultIndex)'), [1, 2]);
            assert.equal(pendingImages.size, 3, 'native downloads overlap, including the failed first image');
            await js('restartTest.focus()');
            assert.equal(downloads, 3, 'mount and focus must respect the existing retry timer');
            assert.equal(posts(), 1, 'partial failure must not regenerate');
            assert.ok(await js(intact));
        } else {
            assert.equal(await js('restartTest.keyRestored()'), true, 'encrypted Key must restore before recovery');
            await wait('restartTest.state().tasks[0]?.status === "completed"');
            assert.equal(await js('restartTest.state().tasks[0].requestedSize'), '2048x1152');
            assert.match(await js('restartTest.state().tasks[0].images[0].resolutionWarning'), /请求 2048×1152/);
            assert.deepEqual(await js('restartTest.state().tasks[0].images.map(image => image.resultIndex)'), [0, 1, 2]);
            await wait('restartTest.node().metadata.status === "success" && !!document.querySelector("[data-node-id=restart-node] img")');
            assert.ok(await js('restartTest.blob()'), 'downloaded Blob survives process restart');
            assert.ok(await js(intact), 'every original image is intact after out-of-order recovery');
            assert.equal(posts(), 1, 'restart must never repeat a paid POST');
            assert.equal(downloads, 0, 'staged or imported originals must survive the next restart');
            assert.equal(await js(`fetch(${JSON.stringify(imageOrigin)}).then(() => false, () => true)`), true, 'fixture must reproduce the object-store CORS rejection');
            await js('restartTest.flush()');
            if (phase === 'restore') await js('restartTest.loseCheckpoint()');
            if (phase === 'completed') {
                assert.equal((await js('restartTest.exportLocal("blob")')).state, 'cancelled');
                assert.ok(!existsSync(filePath));
                for (const source of ['blob', 'url', 'storage']) {
                    const timing = await js('restartTest.exportLocal("' + source + '")');
                    assert.equal(timing.state, 'saved');
                    assert.ok(timing.reused);
                    assert.deepEqual(readFileSync(filePath), rangeImage);
                    console.log('LOCAL_IMAGE_EXPORT_OK', source, JSON.stringify(timing));
                }
                assert.equal(dialogs, 4);
                assert.equal(downloads, 0);
                await exporter.close();
                for (const edit of [false, true]) {
                    const result = await js(`restartTest.streamNative(${edit})`);
                    assert.equal(result.count, 1); assert.equal(result.requestedSize, '2048x1152');
                    assert.equal(result.taskCount, 1, 'streaming must not create a fake recovery task');
                }
                assert.equal(streamCalls, 2); assert.equal(posts(), 1, 'only the original async request is durably submitted');
                console.log('NATIVE_IMAGE_STREAM_OK: actual native protocol and HTTP SSE, JSON and binary multipart, selected size, original async task retained');
            }
        }
        await win.webContents.session.flushStorageData();
        await inbox.close();
        console.log(`ASYNC_IMAGE_RESTART_OK: ${phase}`);
        app.exit(0);
    } catch (error) {
        console.error(error);
        console.error(await js('({tasks: window.restartTest?.state(), node: window.restartTest?.node(), errors: window.fixtureErrors, body:document.body.innerText.slice(0,1000)})'));
        app.exit(1);
    }
}).catch(error => { console.error(error); app.exit(1); });
