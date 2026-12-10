const { app, BrowserWindow, ipcMain, net, protocol } = require('electron');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { createVault } = require('../../desktop/vault.cjs');
const { createVideoTasks, probeVideo } = require('../../desktop/video-tasks.cjs');
const { route } = require('../../desktop/protocol.cjs');

const root = process.env.CANVAS_CREATION_TEST_ROOT;
const profile = join(root, 'profile');
const restore = process.env.CANVAS_CREATION_TEST_RESTORE === '1';
const callsPath = join(root, 'calls.json');
const modelIds = ['grok-imagine-video', 'tts-1', 'gpt-5.4'];
const channel = { id: 'default', baseUrl: 'https://oneyes.ai', apiKey: 'fixture-key' };
const auth = 'Bearer ' + channel.apiKey;
const calls = existsSync(callsPath) ? JSON.parse(readFileSync(callsPath, 'utf8')) : [];
const record = event => { calls.push(event); writeFileSync(callsPath, JSON.stringify(calls)); };
app.setPath('userData', profile);
if (process.env.CANVAS_CREATION_SCREENSHOT) app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);

app.whenReady().then(async () => {
    const media = resolve('desktop/media-bin');
    const executable = name => join(media, name + (process.platform === 'win32' ? '.exe' : ''));
    const sampleVideo = join(root, 'sample.mp4'), sampleAudio = join(root, 'sample.wav'), sampleImage = join(root, 'sample.png');
    if (!restore) {
        execFileSync(executable('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=s=160x96:r=12:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', sampleVideo], { windowsHide: true });
        execFileSync(executable('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'sine=sample_rate=16000:duration=1', sampleAudio], { windowsHide: true });
        execFileSync(executable('ffmpeg'), ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', 'color=c=0x645f83:s=192x128', '-frames:v', '1', '-threads', '1', sampleImage], { windowsHide: true });
    }
    const png = readFileSync(sampleImage).toString('base64');
    const win = new BrowserWindow({ show: false, width: 1240, height: 820, webPreferences: {
        preload: resolve('desktop/preload.cjs'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        offscreen: Boolean(process.env.CANVAS_CREATION_SCREENSHOT),
    } });
    const failures = [];
    win.webContents.on('console-message', details => {
        if (details.level >= 3) console.error(details.message);
    });
    const videos = createVideoTasks({
        directory: profile, vault: createVault(profile, 'video-tasks'), credentials: async () => [channel], probe: probeVideo(executable('ffprobe')),
        changed: jobs => { if (!win.isDestroyed()) win.webContents.send('video-tasks:state', jobs); },
        fetcher: async (url, options) => {
            try {
                assert.equal(options.method, 'GET');
                assert.equal(options.credentials, 'omit');
                if (url === 'https://oneyes.ai/v1/videos/video-fixture') {
                    assert.equal(options.headers.Authorization, auth);
                    return Response.json({ id: 'video-fixture', status: restore ? 'completed' : 'processing',
                        ...(restore ? { url: 'https://video.fixture.test/video.mp4', usage: { total_tokens: 90 } } : {}) });
                }
                assert.equal(url, 'https://video.fixture.test/video.mp4');
                assert.equal(new Headers(options.headers).get('authorization'), null);
                return new Response(readFileSync(sampleVideo), { headers: { 'Content-Type': 'video/mp4' } });
            } catch (error) { failures.push(String(error)); throw error; }
        },
    });
    ipcMain.handle('video-tasks:call', (_event, operation, value) =>
        operation === 'submissionError' ? videos.submissionError(value.key, value.reason) : videos[operation](value));
    ipcMain.handle('models:list', (_event, key) => {
        assert.equal(key, channel.apiKey);
        return { data: modelIds };
    });
    ipcMain.handle('models:videoCatalog', () => ({ error: 'Isolated fixture' }));
    for (const name of ['config:read', 'config:write', 'config:remove', 'diagnostics:report', 'diagnostics:recover']) ipcMain.handle(name, () => null);
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        const blocked = /^https?:/.test(details.url);
        if (blocked) failures.push('Unexpected external request: ' + details.url);
        callback({ cancel: blocked });
    });
    protocol.handle('oneyes-canvas', async request => {
        const url = new URL(request.url);
        try {
            if (url.pathname.startsWith('/video-tasks/')) return videos.request(request);
            if (url.pathname.startsWith('/oneyes-api/v1/')) {
                assert.equal(request.headers.get('authorization'), auth);
                if (request.method === 'GET') {
                    const id = url.pathname.split('/').at(-1);
                    assert.ok(['image-first', 'image-restart'].includes(id));
                    return id === 'image-first' || restore ? Response.json({ id, status: 'completed', result: { data: [{ b64_json: png }], usage: { input_tokens: 10, output_tokens: id === 'image-first' ? 20 : 30 } } })
                        : Response.json({ id, status: 'processing' });
                }
                assert.equal(request.method, 'POST');
                const bytes = await request.arrayBuffer();
                const data = JSON.parse(Buffer.from(bytes).toString());
                if (restore && url.pathname.endsWith('/audio/speech') && data.input === 'private statistics test prompt') {
                    record('audio-rejected');
                    return Response.json({ error: { message: 'raw upstream error https://private.fixture.test sk-fixture-secret' } }, { status: 401 });
                }
                assert.equal(restore, false, 'A restarted session may only query existing tasks');
                if (url.pathname.endsWith('/responses')) {
                    assert.equal(data.model, 'gpt-5.4');
                    record('plan');
                    const plan = JSON.stringify({ kind: 'image', prompt: '雨夜的街道参考图', reply: '先把街道构图定下来。' });
                    const complete = { type: 'response.completed', response: { output_text: plan, usage: { input_tokens: 12, output_tokens: 8, total_tokens: 20 } } };
                    return new Response('data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: plan }) + '\n\ndata: ' + JSON.stringify(complete) + '\n\ndata: [DONE]\n\n',
                        { headers: { 'Content-Type': 'text/event-stream' } });
                }
                if (url.pathname.endsWith('/images/generations/async')) {
                    assert.equal(data.model, 'gpt-image-2');
                    assert.equal(data.n, 1);
                    const id = data.prompt.includes('重启') ? 'image-restart' : 'image-first';
                    if (id === 'image-first') assert.equal(data.prompt, '雨夜的街道参考图，多些玻璃倒影');
                    record(id);
                    return Response.json({ id, status: 'processing' }, { headers: { 'Retry-After': '1' } });
                }
                if (url.pathname.endsWith('/audio/speech')) {
                    assert.equal(data.model, 'tts-1');
                    assert.equal(data.input, '为这段视频配旁白');
                    assert.equal(data.response_format, 'wav');
                    record('audio');
                    return new Response(readFileSync(sampleAudio), { headers: { 'Content-Type': 'audio/wav' } });
                }
                assert.ok(url.pathname.endsWith('/videos/generations'));
                assert.equal(data.model, 'grok-imagine-video');
                assert.match(data.image?.url || data.reference_images?.[0]?.url, /^data:image\//);
                const headers = Object.fromEntries(request.headers), key = headers['x-oneyes-video-job'];
                assert.ok(key);
                await videos.beforeSubmit(key, 'https://oneyes.ai/v1/videos/generations', headers, bytes);
                record('video');
                const response = Response.json({ id: 'video-fixture', status: 'processing' });
                await videos.receipt(key, response);
                return response;
            }
            return net.fetch(route(request.url, root).file);
        } catch (error) {
            failures.push(String(error));
            console.error(error);
            return new Response(null, { status: 500 });
        }
    });
    const js = async code => {
        const result = await win.webContents.executeJavaScript(`(async () => {
            try { return { value: await (${code}) }; }
            catch (error) { return { error: String(error.stack || error) }; }
        })()`, true);
        if (result.error) throw Error(`Renderer failed evaluating ${code}: ${result.error}`);
        return result.value;
    };
    const wait = async (code, label = code) => {
        const deadline = Date.now() + 20000;
        while (!await js(code)) {
            assert.ok(Date.now() < deadline, label + '\n' + await js('document.body.innerText'));
            await new Promise(resolve => setTimeout(resolve, 35));
        }
    };
    const text = JSON.stringify;
    const button = label => `[...document.querySelectorAll('button')].find(b => b.offsetWidth && !b.disabled &&
        (b.textContent.replace(/\\s+/g, '') === ${text(label.replace(/\s+/g, ''))} || b.getAttribute('aria-label') === ${text(label)}))`;
    const click = async label => {
        await wait(`Boolean(${button(label)})`, label);
        await js(`(${button(label)}).click()`);
    };
    const prompt = 'document.querySelector(\'textarea[aria-label="创作提示词"]\')';
    const enter = value => js(`(() => {
        const field = ${prompt}; field.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${text(value)});
        field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const setMode = label => js(`[...document.querySelectorAll('[role="radiogroup"] label')]
        .find(item => item.textContent.trim() === ${text(label)}).querySelector('input').click()`);

    const rows = 'document.querySelectorAll("tbody tr[data-row-key]")';
    const tableTone = `Number(getComputedStyle(document.querySelector('thead th')).backgroundColor.match(/[0-9]+/g)?.[0] ?? NaN)`;
    const chartTab = label => js(`[...document.querySelectorAll('main label')].find(item => item.textContent.trim() === ${text(label)}).querySelector('input').click()`);
    const filterCalls = async (label, value) => {
        const filter = `document.querySelector('[role="combobox"][aria-label="${label}"]')`;
        await js(`(${filter}).closest('.ant-select').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))`);
        const choice = `[...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')].find(item => item.textContent.trim() === ${text(value)})`;
        await wait(`Boolean(${choice})`);
        await js(`(${choice}).click()`);
        await wait(filter + '.getAttribute("aria-expanded") === "false"');
    };
    async function openStatistics() {
        await win.loadURL('oneyes-canvas://app/model-stats');
        await wait('document.querySelector("main h1")?.textContent === "模型调用统计"');
        await wait(rows + '.length === 5');
    }

    try {
        await win.loadURL('oneyes-canvas://app/create');
        await wait(`Boolean(${prompt})`);
        if (restore) {
            assert.deepEqual(calls, ['plan', 'image-first', 'video', 'audio', 'image-restart']);
            await wait('document.querySelectorAll("figure img").length === 2');
            await wait('document.querySelector("figure video")?.readyState >= 1');
            await wait('document.querySelector("figure audio")?.readyState >= 1');
            assert.match(await js('document.body.innerText'), /雨夜的街道参考图[\s\S]*为这段视频配旁白[\s\S]*重启后继续取图/);
            await js('creationTest.cleanup()');
            await win.loadURL('oneyes-canvas://app/create');
            await wait('document.querySelectorAll("figure img").length === 2 && document.querySelector("figure audio")?.readyState >= 1');
            assert.equal(await js('creationTest.assets()'), 1);
            if (process.env.CANVAS_CREATION_SCREENSHOT) {
                await js('window.scrollTo(0,0)');
                writeFileSync(process.env.CANVAS_CREATION_SCREENSHOT.replace(/\.png$/, '-results.png'), (await win.capturePage()).toPNG());
            }
            console.log('CREATION_RESTART_OK: original receipts, all media, asset and cleanup');

            await openStatistics();
            await wait(`document.querySelector('[aria-label="调用概览"]').textContent.includes('180')`);
            assert.equal(await js(`[...${rows}].filter(row => row.children[1].textContent.trim() === '成功').length`), 5);
            await js('creationTest.rejectedAudio()');
            await wait(rows + '.length === 6');
            const failedRow = `[...${rows}].find(row => row.children[1].textContent.trim() === '失败')`;
            await wait(`Boolean(${failedRow})`);
            await js(`(${failedRow}).querySelector('button').click()`);
            await wait('Boolean(document.querySelector("[role=dialog]")?.textContent.includes("请求未获授权"))');
            assert.doesNotMatch(await js('document.body.innerText'), /sk-fixture-secret|private\.fixture\.test|private statistics test prompt|fixture-key/);
            await click('关闭');
            await chartTab('按模型');
            await wait(rows + '.length === 4');
            await chartTab('按日');
            await wait(rows + '.length > 0 && ' + rows + '.length <= 2');
            await chartTab('调用记录');
            await wait(rows + '.length === 6');
            await filterCalls('类型', '音频');
            await wait(rows + '.length === 2');
            await filterCalls('结果', '失败');
            await wait(rows + '.length === 1');
            const exportPath = join(root, 'model-calls.csv');
            const download = new Promise((resolve, reject) => win.webContents.session.once('will-download', (_event, item) => {
                item.setSavePath(exportPath);
                item.once('done', (_event, state) => state === 'completed' ? resolve() : reject(new Error('CSV download ' + state)));
            }));
            await click('导出 CSV');
            await download;
            const csv = readFileSync(exportPath, 'utf8');
            assert.equal(csv.split('\r\n').length, 2);
            assert.match(csv, /"tts-1","音频","失败","[0-9]+","401","","",""/);
            assert.doesNotMatch(csv, /fixture-key|video-fixture|image-restart|private statistics test prompt|sk-fixture-secret|private\.fixture\.test|雨夜/);
            assert.deepEqual(calls, ['plan', 'image-first', 'video', 'audio', 'image-restart', 'audio-rejected']);
            await filterCalls('类型', '全部类型');
            await filterCalls('结果', '全部结果');
            await wait(rows + '.length === 6');
            if (process.env.CANVAS_CREATION_SCREENSHOT) {
                await js('creationTest.theme("dark")');
                await wait('document.documentElement.classList.contains("dark")');
                await wait(tableTone + ' < 110', 'Dark model statistics header uses dark theme tokens');
                await wait('!document.querySelector(".ant-select-dropdown:not(.ant-select-dropdown-hidden)")');
                writeFileSync(process.env.CANVAS_CREATION_SCREENSHOT.replace(/\.png$/, '-model-stats.png'), (await win.capturePage()).toPNG());
            }
            win.setContentSize(420, 720);
            await js('creationTest.theme("light")');
            await wait('!document.documentElement.classList.contains("dark") && innerWidth < 520');
            await wait(tableTone + ' > 160', 'Light model statistics header uses light theme tokens');
            assert.ok(await js('document.querySelector("main").scrollWidth === document.querySelector("main").clientWidth'));
            if (process.env.CANVAS_CREATION_SCREENSHOT) {
                await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
                writeFileSync(process.env.CANVAS_CREATION_SCREENSHOT.replace(/\.png$/, '-model-stats-light.png'), (await win.capturePage()).toPNG());
            }
            console.log('MODEL_STATS_RESTART_OK: asynchronous image and video attributed once, final tokens and results, filters, safe details and real CSV export');
        } else {
            if (process.env.CANVAS_CREATION_SCREENSHOT) writeFileSync(process.env.CANVAS_CREATION_SCREENSHOT, (await win.capturePage()).toPNG());
            await setMode('Agent');
            await enter('做一张下雨的街道参考图');
            await click('获取方案');
            await wait(`Boolean(${button('使用方案')})`);
            assert.deepEqual(calls, ['plan']);
            await click('使用方案');
            await wait(`${prompt}.value === '雨夜的街道参考图'`);
            assert.deepEqual(calls, ['plan']);
            await enter('雨夜的街道参考图，多些玻璃倒影');
            await wait('document.querySelector("[role=combobox]")?.textContent.includes("提交后由服务器确认")');
            await click('开始生成');
            await wait('Boolean(document.querySelector("figure img")?.naturalWidth)');
            await click('加入我的资产');
            await click('用作参考');
            await setMode('视频');
            await enter('镜头从雨夜街道缓慢推进');
            await click('开始生成');
            await wait('creationTest.videoJobs().some(job => job.taskId === "video-fixture")');
            await setMode('音频');
            await enter('为这段视频配旁白');
            await click('开始生成');
            await wait('document.querySelector("figure audio")?.readyState >= 1');
            await setMode('图片');
            await enter('重启后继续取图');
            await click('开始生成');
            await wait('creationTest.imageTasks().some(task => task.remoteId === "image-restart")');
            assert.equal((await js('creationTest.sessions()'))[0].entries.length, 5);
            assert.deepEqual(calls, ['plan', 'image-first', 'video', 'audio', 'image-restart']);
            win.setSize(670, 720);
            await click('创作记录');
            await wait('Boolean(document.querySelector(".ant-drawer-open")?.innerText.includes("做一张下雨的街道参考图"))');
            await js('creationTest.theme("light")');
            await wait('!document.documentElement.classList.contains("dark")');
            assert.ok(await js('document.querySelector("main").scrollWidth === document.querySelector("main").clientWidth'));
            console.log('CREATION_WORKSPACE_OK: shared session, editable plan, reference, video, audio and narrow history');
            await openStatistics();
            assert.equal(await js(`[...${rows}].filter(row => row.children[1].textContent.trim() === '进行中').length`), 2);
        }
        assert.deepEqual(failures, []);
        await videos.close();
        app.exit(0);
    } catch (error) {
        console.error(error, failures);
        await videos.close();
        app.exit(1);
    }
}).catch(error => { console.error(error); app.exit(1); });
