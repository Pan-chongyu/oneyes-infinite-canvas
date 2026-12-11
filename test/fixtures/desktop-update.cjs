const { app, BrowserWindow, net } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { windowChromeOptions } = require('../../desktop/window-chrome.cjs');
app.setPath('userData', mkdtempSync(join(tmpdir(), 'canvas-update-ui-')));
async function nativeReleaseRedirect() {
    const { createServer } = require('node:http');
    const { createNativeFetch } = require('../../desktop/native-fetch.cjs');
    const { createReleaseFetcher } = require('../../desktop/release-fetch.cjs');
    const native = createNativeFetch(net), payload = Buffer.from('official fixture bytes');
    let downloads = 0, metadata = 0, resolutions = 0, fallbacks = 0, limited = '', expired = false, waiting, cancelled;
    const requested = new Promise(resolve => { waiting = resolve; }), disconnected = new Promise(resolve => { cancelled = resolve; });
    const server = createServer((request, response) => {
        if (request.url === '/probe') { response.end(); return; }
        if (request.url === '/wait') { request.on('close', cancelled); waiting(); return; }
        if (request.url.endsWith('/latest')) {
            metadata++;
            if (limited === 'metadata') { response.writeHead(403); response.end(); return; }
            response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ tag_name: 'v1', assets: [{ name: 'probe.bin', id: 1, state: 'uploaded' }] })); return;
        }
        if (request.url.includes('/assets/1')) {
            resolutions++; assert.equal(request.headers['cache-control'], 'no-cache');
            if (limited === 'asset' || resolutions > 60) { response.writeHead(403); response.end(); return; }
            response.writeHead(302, { Location: `https://release-assets.githubusercontent.com/fixture/file/${resolutions}` }); response.end(); return;
        }
        if (request.url.endsWith('/download/probe.bin') || request.url.endsWith('/download/v1/probe.bin')) {
            fallbacks++; assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined); assert.equal(request.headers['cache-control'], 'no-cache');
            if (request.url.includes('/latest/download/')) { response.writeHead(302, { Location: 'https://github.com/owner/repo/releases/download/v1/probe.bin' }); response.end(); return; }
            assert.ok(request.url.includes('/download/v1/'));
            response.writeHead(302, { Location: 'https://release-assets.githubusercontent.com/fixture/file/fallback' }); response.end(); return;
        }
        if (request.url === '/redirect') { response.writeHead(302, { Location: 'https://release-assets.githubusercontent.com/fixture/file/1' }); response.end(); return; }
        if (request.url.startsWith('/fixture/file/')) {
            downloads++; assert.equal(request.headers.authorization, undefined); assert.equal(request.headers.cookie, undefined);
            assert.equal(request.headers.range, 'bytes=2-'); assert.equal(request.headers['if-range'], '"fixture"');
            if (expired && request.url.endsWith('/1')) { response.writeHead(403); response.end(); return; }
            response.writeHead(206, { 'Content-Range': `bytes 2-${payload.length - 1}/${payload.length}` }); response.end(payload.subarray(2)); return;
        }
        response.writeHead(503, { 'Content-Type': 'application/json' }); response.end('{"unavailable":true}');
    });
    for (;;) {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        try { await (await fetch(`http://127.0.0.1:${server.address().port}/probe`)).arrayBuffer(); break; }
        catch (error) { await new Promise(resolve => server.close(resolve)); if (error.cause?.message !== 'bad port') throw error; }
    }
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
        const redirect = await native(origin + '/redirect', { redirect: 'manual' });
        assert.equal(redirect.status, 302); assert.equal(downloads, 0); assert.equal(new URL(redirect.headers.get('location')).hostname, 'release-assets.githubusercontent.com');
        const download = createReleaseFetcher({ token: 'fixture-secret', request: (url, init) => native(origin + new URL(url).pathname, init) });
        const range = async () => {
            const response = await download('https://github.com/owner/repo/releases/latest/download/probe.bin', { headers: { Range: 'bytes=2-', 'If-Range': '"fixture"', Cookie: 'private', Authorization: 'private' } });
            assert.equal(response.status, 206); assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload.subarray(2));
        };
        for (let i = 0; i < 100; i++) await range();
        assert.equal(downloads, 100); assert.equal(metadata, 1); assert.equal(resolutions, 1); assert.equal(fallbacks, 0);
        expired = true; await range(); assert.equal(resolutions, 2); assert.equal(downloads, 102);
        for (const stage of ['metadata', 'asset']) { limited = stage; download.reset(); await range(); }
        assert.equal(fallbacks, 3);
        const failed = await native(origin + '/failed', { redirect: 'manual' }); assert.equal(failed.status, 503); assert.deepEqual(await failed.json(), { unavailable: true });
        const abort = new AbortController(), pending = native(origin + '/wait', { redirect: 'manual', signal: abort.signal });
        await requested; abort.abort(); await assert.rejects(pending, { name: 'AbortError' }); await disconnected;
        await assert.rejects(native(origin + '/wait', { redirect: 'manual', signal: abort.signal }), { name: 'AbortError' });
        console.log('NATIVE_RELEASE_API_OK: 100 native byte ranges resolve once, expired URL renewal, rate-limited API fallback, no credential forwarding, HTTP failure and abort');
    } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
async function nativeResume() {
    const { createServer } = require('node:http');
    const { generateKeyPairSync, sign, createHash } = require('node:crypto');
    const { readFile, rm } = require('node:fs/promises');
    const { legacyUpdate } = require('./legacy-update.cjs');
    const { createUpdater } = legacyUpdate('updater.cjs');
    const { createReleaseFetcher } = legacyUpdate('release-fetch.cjs');
    const native = require('../../desktop/native-fetch.cjs').createNativeFetch(net);
    const { filename, RELEASE_ROOT } = require('../../desktop/update-policy.cjs');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const payload = Buffer.from('native signed update fixture '.repeat(128)), prefix = payload.subarray(0, 256);
    const file = filename('0.21.0', 'win32', 'x64', 'nsis');
    const text = JSON.stringify({ schema: 1, version: '0.21.0', notes: 'fixture', platforms: { 'win32-x64-nsis': { file, size: payload.length, sha256: createHash('sha256').update(payload).digest('hex'), url: `${RELEASE_ROOT}/download/v0.21.0/${file}`, rangeBlockmap: { file: file + '.blockmap', url: `${RELEASE_ROOT}/download/v0.21.0/${file}.blockmap`, size: 1, sha256: 'a'.repeat(64) } } } });
    const signature = sign(null, Buffer.from(text), privateKey).toString('base64');
    let pending, first = true, installs = 0, apiCalls = 0;
    const ranges = [];
    const server = createServer((request, response) => {
        if (request.url === '/probe') { response.end(); return; }
        if (/\/releases\/(?:latest|tags\/v0.21.0)$/.test(request.url)) {
            apiCalls++; response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ assets: ['canvas-latest.json', 'canvas-latest.json.sig', file].map((name, i) => ({ name, id: i + 1, state: 'uploaded' })) })); return;
        }
        if (request.url.includes('/releases/assets/')) {
            apiCalls++; const name = ['canvas-latest.json', 'canvas-latest.json.sig', file][Number(request.url.split('/').at(-1)) - 1];
            response.writeHead(302, { Location: `https://release-assets.githubusercontent.com/fixture/${name}` }); response.end(); return;
        }
        assert.ok(!request.url.endsWith('.blockmap'), 'the old updater must ignore the new range map');
        if (request.url.endsWith('.sig')) { response.end(signature); return; }
        if (request.url.endsWith('.json')) { response.end(text); return; }
        ranges.push(request.headers.range);
        if (first) {
            first = false; pending = response;
            response.writeHead(200, { ETag: '"native"', 'Content-Length': payload.length, 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' }); response.write(prefix);
        } else {
            assert.equal(request.headers.range, `bytes=${prefix.length}-`);
            assert.equal(request.headers['if-range'], '"native"');
            response.writeHead(206, { ETag: '"native"', 'Content-Range': `bytes ${prefix.length}-${payload.length - 1}/${payload.length}`, 'Content-Length': payload.length - prefix.length });
            response.end(payload.subarray(prefix.length));
        }
    });
    for (;;) {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        try { await (await fetch(`http://127.0.0.1:${server.address().port}/probe`)).arrayBuffer(); break; }
        catch (error) { await new Promise(resolve => server.close(resolve)); if (error.cause?.message !== 'bad port') throw error; }
    }
    const directory = join(app.getPath('userData'), 'native-ota');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const options = { currentVersion: '0.20.207', directory, publicKey, target: async () => ({ platform: 'win32', arch: 'x64', format: 'nsis' }),
        fetcher: createReleaseFetcher({ request: (url, init) => native(origin + new URL(url).pathname, init) }),
        install: async plan => { assert.deepEqual(await readFile(plan.file), payload); installs++; },
        changed: state => { if (state.downloaded === prefix.length && pending) { pending.destroy(); pending = null; } },
    };
    const updater = createUpdater(options), restarted = createUpdater(options);
    try {
        await updater.check(); assert.equal(updater.state().status, 'error');
        assert.deepEqual(await readFile(join(directory, 'ota/0.21.0', file + '.part')), prefix);
        updater.close();
        await restarted.check(); assert.equal(restarted.state().status, 'ready');
        await restarted.apply(); assert.equal(installs, 1);
        assert.deepEqual(ranges, [undefined, `bytes=${prefix.length}-`]);
        assert.equal(apiCalls, 10);
        console.log('NATIVE_OTA_RESUME_OK: unmodified v0.20.207 engine and API resolver, new signed feed, socket interruption, Range/If-Range, complete-file hash before installation');
    } finally { updater.close(); restarted.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await rm(directory, { recursive: true, force: true }); }
}
async function nativeBlockResume(platform, arch, format, fullPackage = false) {
    const { createServer } = require('node:http'), { gzipSync } = require('node:zlib');
    const { generateKeyPairSync, sign, createHash } = require('node:crypto');
    const { mkdir, writeFile, readFile, stat } = require('node:fs/promises');
    const { createUpdater, FULL_DOWNLOAD_CHUNK_BYTES: chunkBytes } = require('../../desktop/updater.cjs');
    const { filename, RELEASE_ROOT } = require('../../desktop/update-policy.cjs');
    const { publicKey, privateKey } = generateKeyPairSync('ed25519'), hash = bytes => createHash('sha256').update(bytes).digest('hex');
    const base = Buffer.concat([Buffer.alloc(64, 1), Buffer.alloc(64, 2)]);
    const next = fullPackage
        ? Buffer.concat([Buffer.alloc(chunkBytes, 2), Buffer.alloc(chunkBytes, 3), Buffer.from('final')])
        : Buffer.concat([Buffer.alloc(64, 2), Buffer.alloc(64, 3)]);
    const interruptStart = fullPackage ? chunkBytes : 64;
    const interruptEnd = fullPackage ? chunkBytes * 2 - 1 : 127;
    const prefix = fullPackage ? 1024 * 1024 : 7;
    const map = bytes => gzipSync(JSON.stringify({ version: '2', files: [{ name: 'file', offset: 0, sizes: [64, 64], checksums: [hash(bytes.subarray(0, 64)), hash(bytes.subarray(64))] }] }));
    const release = (version, bytes) => {
        const file = filename(version, platform, arch, format), url = `${RELEASE_ROOT}/download/v${version}/${file}`, blockmap = map(bytes);
        const entry = { file, url, size: bytes.length, sha256: hash(bytes) };
        const index = { file: file + '.blockmap', url: url + '.blockmap', size: blockmap.length, sha256: hash(blockmap) };
        const published = fullPackage ? entry : { ...entry, [version === '1.0.0' ? 'blockmap' : 'rangeBlockmap']: index };
        const text = JSON.stringify({ schema: 1, version, notes: 'native blocks', platforms: { [`${platform}-${arch}-${format}`]: published } });
        return { entry, text, signature: sign(null, Buffer.from(text), privateKey).toString('base64'), blockmap };
    };
    const old = release('1.0.0', base), current = release('1.0.1', next), ranges = [];
    let pending, interrupted = false, installs = 0;
    const server = createServer((request, response) => {
        if (request.url === '/probe') { response.end(); return; }
        if (request.url.endsWith('.sig')) { response.end(current.signature); return; }
        if (request.url.endsWith('.json')) { response.end(current.text); return; }
        if (request.url.endsWith('.blockmap')) { response.end(request.url.includes('/v1.0.0/') ? old.blockmap : current.blockmap); return; }
        const range = request.headers.range;
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        assert.ok(match, 'request must cover a bounded byte range');
        assert.equal(request.headers['if-range'], ranges.length ? '"native-blocks"' : undefined);
        ranges.push(range);
        const start = Number(match[1]), end = Number(match[2]);
        response.writeHead(206, { ETag: '"native-blocks"', 'Content-Range': `bytes ${start}-${end}/${next.length}`, 'Content-Length': end - start + 1, 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
        if (!interrupted && start === interruptStart) {
            interrupted = true;
            pending = response;
            response.write(next.subarray(start, start + prefix));
        } else {
            response.end(next.subarray(start, end + 1));
        }
    });
    for (;;) {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        try { await (await fetch(`http://127.0.0.1:${server.address().port}/probe`)).arrayBuffer(); break; }
        catch (error) { await new Promise(resolve => server.close(resolve)); if (error.cause?.message !== 'bad port') throw error; }
    }
    const directory = join(app.getPath('userData'), `native-${fullPackage ? 'chunks' : 'blocks'}-${platform}-${arch}-${format}`);
    if (!fullPackage) {
        const folder = join(directory, 'ota/base-1.0.0');
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, old.entry.file), base);
        await writeFile(join(folder, 'canvas-latest.json'), old.text);
        await writeFile(join(folder, 'canvas-latest.json.sig'), old.signature);
    }
    const origin = `http://127.0.0.1:${server.address().port}`;
    let lastDownloadError;
    const options = { currentVersion: '1.0.0', directory, publicKey, target: async () => ({ platform, arch, format }), fetcher: (url, init) => net.fetch(origin + new URL(url).pathname, init),
        install: async plan => { assert.deepEqual(await readFile(plan.file), next); installs++; },
        onError: error => { lastDownloadError = error; },
        changed: state => {
            if (pending && state.downloaded > (fullPackage ? interruptStart : 0)) {
                pending.destroy();
                pending = null;
            }
        },
    };
    const updater = createUpdater(options), restarted = createUpdater(options);
    try {
        await updater.check(); assert.equal(updater.state().status, 'error'); updater.close();
        const { size: offset } = await stat(join(directory, 'ota/1.0.1', current.entry.file + (fullPackage ? '.part' : '.blocks.part')));
        assert.ok(offset > interruptStart && offset <= interruptStart + prefix);
        lastDownloadError = undefined;
        await restarted.check();
        assert.equal(restarted.state().status, 'ready', `${platform}/${arch}/${format} resume: ${lastDownloadError?.stack || restarted.state().error}`);
        assert.equal(restarted.state().mode, fullPackage ? 'chunked' : 'delta');
        await restarted.apply(); assert.equal(installs, 1);
        const resumed = [`bytes=${interruptStart}-${interruptEnd}`, `bytes=${offset}-${interruptEnd}`];
        assert.deepEqual(ranges, fullPackage ? [`bytes=0-${chunkBytes - 1}`, ...resumed, `bytes=${chunkBytes * 2}-${next.length - 1}`] : resumed);
        console.log(fullPackage ? 'NATIVE_FULL_CHUNK_OTA_OK: no base, multiple byte ranges, socket interruption, exact resume and signed installer' : 'NATIVE_BLOCK_OTA_OK: actual Electron socket interruption, copied blocks, range resume and signed full-file validation');
    } finally { updater.close(); restarted.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
app.whenReady().then(async () => {
    const win = new BrowserWindow({ ...windowChromeOptions(), show: false, width: 1000, height: 720, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.on('console-message', details => { if (details.level >= 2) console.error(details.message); });
    const js = async code => { try { return await win.webContents.executeJavaScript(code); } catch(error) { throw new Error(code + ': ' + error.message); } };
    const wait = async condition => { const end = Date.now() + 20000; while (!await js(condition)) { if (Date.now() > end) throw Error('Timed out: ' + condition); await new Promise(resolve => setTimeout(resolve, 25)); } };
    try {
        await nativeReleaseRedirect();
        await nativeResume();
        await nativeBlockResume('darwin', 'arm64', 'zip', true);
        for(const platform of ['win32','darwin','linux'])for(const arch of ['x64','arm64'])for(const format of {win32:['nsis'],darwin:['zip'],linux:['AppImage','deb','rpm']}[platform])await nativeBlockResume(platform,arch,format);
        const fixtureUrl = new URL(process.argv[2]);
        fixtureUrl.searchParams.set('platform', process.platform);
        await win.loadURL(fixtureUrl.href);
        await wait('window.updateTest && document.querySelector("[aria-expanded]")');
        await js('document.querySelector("[aria-expanded]").click()');
        await wait('document.querySelector("section[aria-label=软件更新]")');
        const contrast = async () => js(`(() => {
            const button = document.querySelector('section[aria-label="软件更新"] > button');
            const style = getComputedStyle(button), panel = getComputedStyle(button.parentElement);
            const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
            const ctx = canvas.getContext('2d');
            const rgb = color => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3); };
            const opacity = Number(style.opacity), base = rgb(panel.backgroundColor);
            const composite = color => rgb(color).map((value, i) => value * opacity + base[i] * (1 - opacity));
            const luminance = color => color.map(value => { value /= 255; return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4; }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
            const fg = luminance(composite(style.color)), bg = luminance(composite(style.backgroundColor));
            return { ratio: (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05), color: style.color, background: style.backgroundColor, icon: getComputedStyle(button.querySelector('svg')).color, disabled: button.disabled };
        })()`);
        for (const dark of [false, true]) {
            await js(`updateTest.theme(${dark})`);
            for (const status of ['idle', 'checking', 'downloading', 'installing', 'ready', 'error']) {
                await js(`updateTest.status('${status}')`);
                await wait(`updateTest.state().status === '${status}' && document.querySelector('section > button').disabled === ${['checking', 'downloading', 'installing'].includes(status)}`);
                const colors = await contrast();
                assert.ok(colors.ratio >= 4.5, `${dark ? 'dark' : 'light'} ${status} button contrast: ${JSON.stringify(colors)}`);
                assert.equal(colors.icon, colors.color, 'update icon must match readable button text');
            }
            await js('updateTest.status("idle", false)');
            await wait('document.querySelector("section > button").disabled');
            assert.ok((await contrast()).ratio >= 4.5, 'unsupported target button remains legible');
        }
        await js('updateTest.theme(false); updateTest.status("ready")');
        await wait('!document.querySelector("section > button").disabled');
        assert.match(await js('document.body.textContent'), /新版本 v0.20.21 已下载完成/);
        await js('updateTest.agentBusy(true);Array.from(document.querySelectorAll("section button")).find(x=>x.textContent === "更新并重启").click()');
        await js('new Promise(resolve => setTimeout(resolve, 100))');
        assert.ok(!(await js('updateTest.state().operations')).includes('install'));
        await js('updateTest.agentBusy(false);updateTest.pauseSave();Array.from(document.querySelectorAll("section button")).find(x=>x.textContent === "更新并重启").click()');
        await wait('document.querySelector("section > button").disabled && document.querySelector("section > button").textContent.includes("正在保存画布")');
        await js('document.querySelector("section > button").click()');assert.ok(!(await js('updateTest.state().operations')).includes('install'),'saving must complete before installation');
        await js('updateTest.resumeSave()');
        await wait('updateTest.state().operations.includes("install")');
        assert.equal((await js('updateTest.state().operations')).filter(op=>op==='install').length,1,'duplicate clicks share one installation');
        assert.equal(await js('updateTest.saved()'), 'OTA 未落盘画布');
        await js('updateTest.status("downloading", true, "", "chunked")');
        await wait('document.querySelector("[role=progressbar]")');
        assert.match(await js('document.querySelector("section").textContent'), /分块下载/);
        assert.equal(await js('document.querySelector("[role=progressbar]").getAttribute("aria-valuenow")'), '36');
        for (const [status, phase, title] of [['downloading', 'planning', '分析增量'], ['downloading', 'reconstructing', '合成更新包'], ['downloading', 'verifying', '校验更新包'], ['installing', 'saving', '保存剪辑'], ['installing', 'preparing', '准备安装'], ['installing', 'handoff', '转入安装窗口']]) {
            await js(`updateTest.status('${status}', true, '${phase}')`);
            await wait(`document.querySelector('section').textContent.includes('${title}')`);
            assert.equal(await js('document.querySelector("[role=progressbar]").getAttribute("aria-valuenow")'), null, 'unmeasurable work must never show a fake percentage');
            assert.equal(await js('document.querySelectorAll("ol[aria-label=更新步骤] li").length'), 4);
        }
        await js('updateTest.status("installing", true, "verifying")');
        await wait('document.querySelector("[role=progressbar]").getAttribute("aria-valuenow") === "100"');
        await js('updateTest.status("ready")');
        await wait('document.body.textContent.includes("新版本 v0.20.21")');
        const before = await js('document.querySelector("section").getBoundingClientRect().toJSON()');
        assert.ok(before.width <= 281 && before.height < 300, 'compact update panel');
        if (process.env.CANVAS_UPDATE_SCREENSHOT) {
            win.showInactive(); win.webContents.invalidate();
            await js('new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            writeFileSync(process.env.CANVAS_UPDATE_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
            await js('updateTest.theme(true)');
            win.setSize(400, 680);
            await js('new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            const narrow = await js('document.querySelector("section").getBoundingClientRect().toJSON()');
            assert.ok(narrow.left >= 0 && narrow.right <= 400);
            win.webContents.invalidate();
            writeFileSync(process.env.CANVAS_UPDATE_SCREENSHOT.replace('.png', '-dark.png'), (await win.webContents.capturePage()).toPNG());
        }
        await js('updateTest.canvas()');
        await wait('document.querySelector(".desktop-titlebar [data-canvas-top-bar] [data-canvas-update] button")');
        await wait('!document.querySelector(".ant-message-notice")');
        const trigger = '[data-canvas-update] button[aria-label="软件更新"]';
        for (const [width, dark] of [[1440, false], [980, true], [680, false]]) {
            win.setSize(width, 720);
            await js(`updateTest.theme(${dark});updateTest.status('ready')`);
            await wait(`innerWidth === ${width}`);
            await js(`document.querySelector('${trigger}').click()`);
            await wait(`document.querySelector('${trigger}').getAttribute('aria-expanded') === 'true' && document.querySelector('section[aria-label="软件更新"]')`);
            await wait(`(() => { const panel = document.querySelector('.ant-popover'); return panel && getComputedStyle(panel).opacity === '1' && panel.getAnimations({subtree:true}).every(animation => animation.playState !== 'running'); })()`);
            await js('new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            const bounds = await js(`(() => {
                const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
                const bar = document.querySelector('[data-canvas-top-bar]');
                return { top:rect('[data-canvas-top-bar]'), trigger:rect('${trigger}'), panel:rect('section[aria-label="软件更新"]'),
                    title:rect('[data-canvas-title]'), width:innerWidth, count:document.querySelectorAll('button[aria-label="软件更新"]').length,
                    native:navigator.windowControlsOverlay?.visible ? navigator.windowControlsOverlay.getTitlebarAreaRect().toJSON() : null,
                    drag:getComputedStyle(document.querySelector('.desktop-titlebar')).getPropertyValue('-webkit-app-region'),
                    noDrag:getComputedStyle(document.querySelector('${trigger}')).getPropertyValue('-webkit-app-region'),
                    maxRight:Math.max(...Array.from(bar.querySelectorAll('button'), item => item.getBoundingClientRect().right)),
                    left:bar.querySelector('button').getBoundingClientRect().left,
                    dragWidth:rect('.canvas-titlebar-drag').width, canvasClipping:bar.scrollWidth > bar.clientWidth,
                    workspace:rect('[data-canvas-fixture-workspace]'), zoom:rect('[data-canvas-zoom-controls]'), dock:rect('[data-canvas-bottom-toolbar]'),
                    toolbarHasDocks:!!bar.querySelector('[data-canvas-zoom-controls],[data-canvas-bottom-toolbar]') };
            })()`);
            assert.equal(bounds.count, 1, 'canvas has one update entry and no duplicate bottom overlay');
            assert.ok(bounds.trigger.top >= bounds.top.top && bounds.trigger.bottom <= bounds.top.bottom, 'update belongs to top toolbar');
            assert.ok(bounds.panel.top >= bounds.trigger.bottom && bounds.panel.left >= 0 && bounds.panel.right <= bounds.width, 'panel opens below toolbar and stays in viewport');
            const items = await js(`Array.from(document.querySelector('[data-canvas-top-bar]').children, item => item.getBoundingClientRect().toJSON())`);
            for (let index = 1; index < items.length; index++) assert.ok(items[index - 1].right <= items[index].left, 'project title and status do not overlap');
            assert.ok(bounds.title.right <= bounds.trigger.left && bounds.title.width > 0, 'project title yields space to update controls');
            assert.equal(await js(`getComputedStyle(document.querySelector('[data-canvas-title] span')).overflow`), 'hidden', 'long title is visually clipped');
            assert.equal(bounds.top.height, 36);
            assert.equal(bounds.drag, 'drag');
            assert.equal(bounds.noDrag, 'no-drag');
            assert.equal(bounds.canvasClipping, false);
            assert.ok(bounds.dragWidth >= 18, 'visible title bar retains a drag region');
            assert.equal(bounds.toolbarHasDocks, false, 'canvas controls are below the title bar');
            assert.ok(bounds.zoom.left > bounds.workspace.left && bounds.zoom.right < bounds.dock.left, 'zoom stays on the bottom left of the editing dock');
            assert.equal(bounds.workspace.bottom - bounds.zoom.bottom, 20);
            assert.equal(bounds.workspace.bottom - bounds.dock.bottom, 20);
            if (process.platform === 'darwin') assert.ok(bounds.left >= 76, 'stoplight controls have a dedicated area');
            else if (bounds.native) assert.ok(bounds.left >= bounds.native.left && bounds.maxRight <= bounds.native.right, 'buttons fit Chromium control overlay content bounds');
            else assert.ok(bounds.maxRight <= bounds.width - 140, 'platform fallback reserves the native window controls');
            assert.ok((await contrast()).ratio >= 4.5);
            if (process.env.CANVAS_UPDATE_SCREENSHOT) {
                win.showInactive(); win.webContents.invalidate();
                await js('new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
                writeFileSync(process.env.CANVAS_UPDATE_SCREENSHOT.replace('.png', `-canvas-${width}.png`), (await win.webContents.capturePage()).toPNG());
            }
            win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
            win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
            await wait(`document.querySelector('${trigger}').getAttribute('aria-expanded') === 'false'`);
            assert.equal(await js(`document.activeElement === document.querySelector('${trigger}')`), true);
            await js(`document.querySelector('${trigger}').click()`);
            await wait(`document.querySelector('${trigger}').getAttribute('aria-expanded') === 'true'`);
            const outside = await js('document.querySelector("[data-update-outside]").getBoundingClientRect().toJSON()');
            const point = { x: Math.round(outside.left + 5), y: Math.round(outside.top + 5), button: 'left', clickCount: 1 };
            win.webContents.sendInputEvent({ type: 'mouseDown', ...point }); win.webContents.sendInputEvent({ type: 'mouseUp', ...point });
            await wait(`document.querySelector('${trigger}').getAttribute('aria-expanded') === 'false'`);
        }
        const click = async label => {
            const locate = `(() => {
                for (const item of document.querySelectorAll('button,[role=menuitem]')) {
                    if (item.getAttribute('aria-label') !== ${JSON.stringify(label)} && item.textContent.trim() !== ${JSON.stringify(label)}) continue;
                    if (item.closest('.ant-dropdown-hidden,.ant-popover-hidden')) continue;
                    const popup = item.closest('.ant-dropdown,.ant-popover');
                    if (popup?.getAnimations({ subtree:true }).some(animation => animation.playState === 'running')) continue;
                    const rect = item.getBoundingClientRect();
                    const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
                    if (item.contains(document.elementFromPoint(x, y))) return { x, y, button:'left', clickCount:1 };
                }
                return null;
            })()`;
            const deadline = Date.now() + 20000;
            let point;
            while (!(point = await js(locate)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
            assert.ok(point, 'visible entry ' + label);
            win.webContents.sendInputEvent({ type: 'mouseMove', x: point.x, y: point.y });
            win.webContents.sendInputEvent({ type: 'mouseDown', ...point });
            win.webContents.sendInputEvent({ type: 'mouseUp', ...point });
        };
        await click('工作区设置');
        await wait(`[...document.querySelectorAll('.ant-dropdown [role="menuitem"]')].some(item => item.offsetWidth && item.textContent.trim() === '节点插件')`);
        assert.deepEqual(await js(`[...document.querySelectorAll('.ant-dropdown [role="menuitem"]')].filter(item => item.offsetWidth).map(item => item.textContent.trim())`),
            ['配置', '节点插件', '切换到 English']);
        await click('节点插件');
        await wait('updateTest.actions().includes("plugins")');
        await click('一键整理');
        await wait('updateTest.actions().includes("arrange")');
        await click('文本');
        await wait('updateTest.actions().includes("node:text")');
        const slider = '[data-canvas-zoom-controls] input[type=range]';
        const beforeZoom = await js(`Number(document.querySelector('${slider}').value)`);
        await js(`document.querySelector('${slider}').focus()`);
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
        await wait(`Number(document.querySelector('${slider}').value) === ${beforeZoom + 1}`);
        await click('打开小地图');
        await wait('document.querySelector("[data-canvas-minimap]")');
        const map = await js('document.querySelector("[data-canvas-minimap]").getBoundingClientRect().toJSON()');
        const mapPoint = { x: Math.round(map.left + map.width / 2), y: Math.round(map.top + map.height / 2), button: 'left', clickCount: 1 };
        win.webContents.sendInputEvent({ type: 'mouseDown', ...mapPoint });
        win.webContents.sendInputEvent({ type: 'mouseUp', ...mapPoint });
        await wait('updateTest.actions().includes("minimap")');
        await click('重置视图');
        await wait(`document.querySelector('${slider}').value === '100'`);
        await js('updateTest.fullscreen(true)');
        await wait('!document.querySelector(".desktop-titlebar") && !!document.querySelector("header [data-canvas-top-bar]")');
        await click('Agent');
        await wait('updateTest.actions().includes("agent")');
        console.log('CANVAS_TITLEBAR_UI_OK: native safe area, original bottom docks, arrange, add node, zoom, minimap and fullscreen');

        const brandSelector = 'a[aria-label="OneYes Canvas"]';
        win.setSize(1000, 720);
        await js('updateTest.sidebar()');
        await wait('innerWidth === 1000 && document.querySelector(\'[data-workspace-path="/assets"]\') && !!document.querySelector(".desktop-titlebar")');
        await wait(`Boolean(document.querySelector('${process.platform === 'win32' ? '.desktop-titlebar' : 'aside'} ${brandSelector}'))`);
        assert.ok(await js('!/(本地工作区|Local workspace)/i.test(document.querySelector("aside").textContent)'));
        assert.ok(await js(`[...document.querySelectorAll('aside button[aria-label="视频任务与恢复"]')].some(button => button.offsetWidth > 0)`));
        for (const dark of [true, false]) {
            await js(`updateTest.theme(${dark}); updateTest.agentConnected(${dark}); updateTest.status(${dark ? '"ready"' : '"idle"'})`);
            await wait(`document.querySelector('aside footer button[aria-label="软件更新"] [aria-live]').textContent === '${dark ? 'v0.20.21 已就绪' : 'v0.20.20'}'`);
            await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
            await wait(`[document.querySelector('aside'), document.querySelector('.desktop-titlebar')].every(element =>
                element.getAnimations({subtree:true}).every(animation => animation.playState !== 'running' || animation.effect?.getComputedTiming().endTime === Infinity))`);
            const footer = await js(`(() => {
                const [assistant, shortcuts, updateRow] = document.querySelector('aside footer').children;
                const version = updateRow.querySelector('button');
                const navItem = document.querySelector('nav a[href="/"]');
                const rect = element => element.getBoundingClientRect();
                const centerX = element => rect(element).left + rect(element).width / 2;
                const centerY = element => rect(element).top + rect(element).height / 2;
                const actions = Array.from(shortcuts.children);
                const rows = [assistant, shortcuts, version];
                const icons = [navItem.querySelector('svg'), assistant.querySelector('svg'), actions[0].querySelector('svg'), version.querySelector('svg')];
                const labels = [navItem.querySelector('span'), assistant.querySelector('span'), version.querySelector('[aria-live]')];
                const connected = assistant.querySelector('[role="status"] > span');
                const ready = version.querySelector('span[aria-hidden] > span');
                return {
                    rowHeights: rows.map(row => rect(row).height),
                    rowGaps: rows.slice(1).map((row, index) => rect(row).top - rect(rows[index]).bottom),
                    rowBounds: rows.map(row => [rect(row).left, rect(row).right]),
                    iconCenters: icons.map(centerX),
                    labelStarts: labels.map(label => rect(label).left),
                    shortcutCenters: actions.map(centerX),
                    shortcutLabels: actions.map(action => action.getAttribute('aria-label')),
                    shortcutRowOffsets: actions.map(action => centerY(action) - centerY(shortcuts)),
                    statusCenters: [connected, ready].map(dot => dot ? centerX(dot) : null),
                    clickable: [assistant, ...actions, version].every(control => control.contains(document.elementFromPoint(centerX(control), centerY(control)))),
                    updateCount: document.querySelectorAll('button[aria-label="软件更新"]').length
                };
            })()`);
            assert.deepEqual(footer.rowHeights, [32, 32, 32]);
            assert.deepEqual(footer.rowGaps, [4, 4]);
            assert.ok(footer.rowBounds.every(bounds => bounds[0] === footer.rowBounds[0][0] && bounds[1] === footer.rowBounds[0][1]));
            assert.ok(footer.iconCenters.every(center => Math.abs(center - footer.iconCenters[0]) < 1), 'sidebar and footer share an icon column');
            assert.ok(footer.labelStarts.every(start => Math.abs(start - footer.labelStarts[0]) < 1), 'assistant and version follow the navigation text');
            const [first, middle, last] = footer.shortcutCenters;
            assert.deepEqual(footer.shortcutLabels, ['视频任务与恢复', '切换到 English', dark ? '切换到浅色主题' : '切换到深色主题']);
            assert.ok(Math.abs((middle - first) - (last - middle)) < 1);
            assert.ok(footer.shortcutRowOffsets.every(offset => Math.abs(offset) < 1));
            assert.deepEqual(footer.statusCenters, dark ? [last, last] : [null, null]);
            assert.ok(footer.clickable);
            assert.equal(footer.updateCount, 1);
            const layout = await js(`(() => {
                const links = [...document.querySelectorAll('${brandSelector}')].filter(link => link.offsetWidth > 0);
                const brand = links[0], header = document.querySelector('.desktop-titlebar');
                const firstLink = document.querySelector('nav a[href="/"]');
                const first = firstLink.getBoundingClientRect();
                const mark = brand.firstElementChild.getBoundingClientRect();
                const menuIcon = firstLink.querySelector('svg').getBoundingClientRect();
                const wordmark = brand.querySelector('.truncate');
                const rect = brand.getBoundingClientRect();
                const point = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
                const overlay = navigator.windowControlsOverlay;
                return { count: links.length, height: header.offsetHeight, drag: getComputedStyle(header).getPropertyValue('-webkit-app-region'),
                    inTitlebar: header.contains(brand), interactive: getComputedStyle(brand).getPropertyValue('-webkit-app-region'),
                    top: rect.top, bottom: rect.bottom, point, clickable: brand.contains(document.elementFromPoint(point.x, point.y)),
                    brandColor: getComputedStyle(brand).color, foreground: getComputedStyle(document.body).color,
                    menuTop: first.top, menuHeight: first.height,
                    alignedIcon: Math.abs((mark.left + mark.right - menuIcon.left - menuIcon.right) / 2) < 1,
                    alignedText: Math.abs(wordmark.getBoundingClientRect().left - firstLink.querySelector('span').getBoundingClientRect().left) < 1,
                    markWidth: mark.width, wordmarkSize: getComputedStyle(wordmark).fontSize,
                    wordmarkFits: wordmark.scrollWidth <= wordmark.clientWidth,
                    controlsClear: !overlay?.visible || rect.right <= overlay.getTitlebarAreaRect().right };
            })()`);
            assert.equal(layout.count, 1);
            assert.equal(layout.height, process.platform === 'win32' ? 48 : 36);
            assert.equal(layout.drag, 'drag');
            assert.equal(layout.brandColor, layout.foreground);
            assert.ok(layout.menuHeight >= 40 && layout.clickable);
            if (process.platform === 'win32') {
                assert.equal(layout.inTitlebar, true);
                assert.equal(layout.interactive, 'no-drag');
                assert.ok(layout.controlsClear);
                assert.equal(layout.top, 8);
                assert.equal(layout.height - layout.bottom, 8);
                assert.equal(layout.menuTop - layout.height, 8);
                assert.equal(layout.markWidth, 32);
                assert.equal(layout.wordmarkSize, '18px');
                assert.ok(layout.alignedIcon && layout.alignedText && layout.wordmarkFits);
                if (process.env.CANVAS_UPDATE_SCREENSHOT) {
                    await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
                    writeFileSync(process.env.CANVAS_UPDATE_SCREENSHOT.replace('.png', `-sidebar-${dark ? 'dark' : 'light'}.png`), (await win.webContents.capturePage()).toPNG());
                }
                const mouse = { ...layout.point, button: 'left', clickCount: 1 };
                win.webContents.sendInputEvent({ type: 'mouseMove', ...layout.point });
                win.webContents.sendInputEvent({ type: 'mouseDown', ...mouse });
                win.webContents.sendInputEvent({ type: 'mouseUp', ...mouse });
                await wait('Boolean(document.querySelector(\'[data-workspace-path="/"]\'))');
                await js('document.querySelector(\'nav a[href="/assets"]\').click()');
                await wait('Boolean(document.querySelector(\'[data-workspace-path="/assets"]\'))');
            } else {
                assert.equal(layout.inTitlebar, false);
                assert.equal(layout.menuTop, layout.height + 80);
            }
        }
        await click('软件更新');
        await wait(`document.querySelector('section[aria-label="软件更新"]')?.textContent.includes('检查更新')`);
        const closeSidebarUpdate = async () => {
            win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
            win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
            await wait(`document.querySelector('[data-canvas-update="sidebar"] button').getAttribute('aria-expanded') === 'false'`);
        };
        await closeSidebarUpdate();
        win.setSize(680, 720);
        await wait(`innerWidth === 680 && !!document.querySelector('aside ${brandSelector}')?.offsetWidth`);
        assert.equal(await js(`document.querySelector('aside a[aria-label="文档"], aside a[aria-label="Documentation"]')`), null);
        await click('视频任务与恢复');
        await wait(`document.querySelector('[role="dialog"]')?.textContent.includes('视频任务')`);
        await js(`document.querySelector('[role="dialog"] button[aria-label="Close"]').click()`);
        await wait(`!document.querySelector('.ant-modal-open')`);
        assert.equal(await js(`[...document.querySelectorAll('${brandSelector}')].filter(link => link.offsetWidth > 0).length`), 1);
        assert.equal(await js('document.querySelector(".desktop-titlebar").offsetHeight'), 36);
        assert.ok(await js(`(() => {
            const update = document.querySelector('[data-canvas-update="sidebar"]');
            const bounds = update.getBoundingClientRect();
            return getComputedStyle(update).position === 'fixed' && bounds.left === 12 && innerHeight - bounds.bottom === 12;
        })()`));
        await click('软件更新');
        await wait(`(() => {
            const update = document.querySelector('[data-canvas-update="sidebar"]');
            const panel = document.querySelector('section[aria-label="软件更新"]');
            if (!panel || update.querySelector('button').getAttribute('aria-expanded') !== 'true') return false;
            const bounds = panel.getBoundingClientRect();
            return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= update.getBoundingClientRect().top;
        })()`);
        await closeSidebarUpdate();
        win.setSize(1000, 720);
        await js('updateTest.fullscreen(true)');
        await wait('innerWidth === 1000 && !document.querySelector(".desktop-titlebar")');
        assert.ok(await js(`document.querySelector('aside ${brandSelector}').offsetWidth > 0`));
        assert.equal(await js('document.querySelector(\'nav a[href="/"]\').getBoundingClientRect().top'), process.platform === 'win32' ? 56 : 80);
        console.log('WORKSPACE_SIDEBAR_OK: three evenly spaced shortcuts without the docs link, navigation alignment, connected/ready states, update interaction, narrow layout and fullscreen fallback');
        console.log('OTA_UI_OK: version prompt, background progress, busy guard, save before install, compact top toolbar panel, viewport bounds, Escape and outside dismissal'); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
