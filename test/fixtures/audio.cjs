const { app, BrowserWindow, ipcMain, net, protocol } = require('electron');
const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { writeFileSync } = require('node:fs');
const { route } = require('../../desktop/protocol.cjs');
const { configurePermissions } = require('../../desktop/permissions.cjs');
const { createRealtimeVoice } = require('../../desktop/realtime-voice.cjs');
const { createVault } = require('../../desktop/vault.cjs');
const WebSocket = require('ws');
const { once } = require('node:events');

const root = process.env.CANVAS_AUDIO_TEST_ROOT;
const restored = process.env.CANVAS_AUDIO_TEST_RESTORE === '1';
const origin = 'oneyes-canvas://app/';
const requestId = '381ece4f-ddbd-4f4a-ba6e-0a536770fc27';
const calls = [];
const failures = [];
const voiceEvents = [];
let allowRealtime = false, voiceHandshakes = 0;
const wav = Buffer.alloc(44 + 16000);
wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
wav.write('data', 36); wav.writeUInt32LE(wav.length - 44, 40);

app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('use-fake-device-for-media-stream');
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
ipcMain.handle('models:list', (_event, key) => {
    assert.equal(key, 'fixture-audio');
    return { data: ['grok-tts', 'grok-stt', ...(allowRealtime ? ['grok-voice-latest', 'grok-voice-3.0'] : [])] };
});
ipcMain.handle('models:videoCatalog', () => ({ error: 'isolated fixture' }));
for (const name of ['config:read', 'config:write', 'config:remove', 'diagnostics:report', 'diagnostics:recover']) ipcMain.handle(name, () => null);
ipcMain.handle('collaboration:call', () => ({}));
ipcMain.handle('update:call', () => ({ state: 'idle' }));

app.whenReady().then(async () => {
    protocol.handle('oneyes-canvas', async request => {
        const path = new URL(request.url).pathname;
        try {
            if (path === '/plugins/index.json') return Response.json([]);
            if (path === '/fixture.wav') return new Response(wav, { headers: { 'Content-Type': 'audio/wav' } });
            const target = route(request.url, root);
            if (target.file) return net.fetch(target.file);
            assert.equal(new URL(target.apis[0]).origin, 'https://oneyes.ai');
            assert.equal(request.headers.get('cookie'), null);
            if (target.anonymous) {
                assert.equal(request.method, 'GET');
                assert.equal(request.headers.get('authorization'), null);
                return Response.json({ code: 0, data: { groups: [] } });
            }
            assert.equal(restored, false, 'restart must not replay audio requests');
            assert.equal(request.method, 'POST');
            assert.equal(request.headers.get('authorization'), 'Bearer fixture-audio');
            if (path.endsWith('/audio/speech')) {
                const payload = await request.json();
                calls.push(payload.input);
                assert.deepEqual(Object.keys(payload).sort(), ['input', 'language', 'model', 'response_format', 'voice']);
                assert.equal(payload.model, 'grok-tts');
                assert.equal(payload.response_format, 'wav');
                assert.equal(payload.voice, payload.input.includes('画布') ? 'orion' : 'eve');
                assert.equal(payload.language, payload.input.includes('画布') ? 'ja' : 'zh');
                if (payload.input === 'interrupt before response') return new Promise(resolve => {
                    request.signal.addEventListener('abort', () => resolve(new Response(null, { status: 502 })), { once: true });
                });
                if (payload.input === 'needs verification') return Response.json({
                    error: { code: 'audio_usage_unavailable', message: 'upstream provider balance at http://10.0.0.5/private RAW_TEST_KEY' },
                }, { status: 409, headers: { 'x-request-id': requestId, 'x-oneyes-audio-receipt': 'fixture-private-receipt' } });
                return new Response(wav, { headers: { 'Content-Type': 'audio/wav' } });
            }
            assert.ok(path.endsWith('/audio/transcriptions'));
            assert.match(request.headers.get('content-type'), /^multipart\/form-data; boundary=.+$/);
            const form = await request.formData();
            const format = form.get('response_format');
            calls.push('transcription:' + format);
            assert.deepEqual([...form.keys()].sort(), ['file', 'model', 'response_format']);
            assert.equal(form.get('model'), 'grok-stt');
            const file = form.get('file');
            assert.equal(file.type, 'audio/wav');
            assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav);
            return format === 'text' ? new Response('工作台转写结果', { headers: { 'Content-Type': 'text/plain' } }) :
                Response.json({ text: '画布转写结果', duration: 0.5, segments: [{ text: '画布转写结果', start: 0, end: 0.5 }] });
        } catch (error) {
            failures.push(error.message);
            return Response.json({}, { status: 500 });
        }
    });
    const win = new BrowserWindow({ width: 1200, height: 960, show: false, webPreferences: {
        preload: resolve('desktop/preload.cjs'), contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, offscreen: Boolean(process.env.CANVAS_AUDIO_SCREENSHOT),
    } });
    const localVoice = new WebSocket.WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(localVoice, 'listening');
    localVoice.on('connection', (socket, request) => {
        voiceHandshakes++;
        assert.equal(request.url, '/v1/realtime?model=grok-voice-latest');
        assert.equal(request.headers.authorization, 'Bearer fixture-audio');
        socket.on('message', data => {
            const event = JSON.parse(data);
            voiceEvents.push(event.type);
            if (event.type === 'session.update') socket.send(JSON.stringify({ type: 'session.updated' }));
            if (event.type === 'response.create') {
                socket.send(JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.alloc(4800).toString('base64') }));
                socket.send(JSON.stringify({ type: 'response.output_audio_transcript.delta', delta: '实时回复已收到' }));
                socket.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
            }
        });
    });
    let micId;
    let microphoneRequests = 0;
    const voice = createRealtimeVoice({
        vault: createVault(app.getPath('userData'), 'realtime-voice'),
        credentials: async () => ({ channel: { apiKey: 'fixture-audio', baseUrl: 'https://oneyes.ai', apiFormat: 'openai' }, settings: {} }),
        listModels: async () => allowRealtime ? [{ id: 'grok-voice-latest' }, { id: 'grok-voice-3.0' }] : [],
        openSocket: (url, options) => new WebSocket('ws://127.0.0.1:' + localVoice.address().port + url.pathname + url.search, options),
        emit: event => { if (!win.isDestroyed()) win.webContents.send('realtime-voice:event', event); },
    });
    ipcMain.handle('realtime-voice:call', (_event, operation, id, value) => {
        if (operation === 'start') return voice.start(id, value);
        if (operation === 'history') return voice.history();
        if (operation === 'stop') { micId = undefined; return voice.stop(id); }
        if (operation === 'mic') {
            if (value) microphoneRequests++;
            micId = value ? id : undefined;
            return value && voice.canRecord(id);
        }
        return voice.send(id, operation, value);
    });
    configurePermissions(win.webContents.session, contents => contents === win.webContents && voice.canRecord(micId));
    win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
        const cancel = /^https?:/.test(details.url);
        if (cancel) failures.push('Unexpected external request');
        callback({ cancel });
    });
    const js = async code => {
        const result = await win.webContents.executeJavaScript(`(async()=>{try{return {value:await eval(${JSON.stringify(code)})}}catch(error){return {error:String(error)}}})()`, true);
        if (result.error) throw Error(code + ': ' + result.error);
        return result.value;
    };
    const q = JSON.stringify;
    const row = id => `document.querySelector('[data-node-id="${id}"]')`;
    const button = (name, scope = 'document') => `[...${scope}.querySelectorAll("button")].find(el => el.offsetParent !== null && (el.textContent.trim() === ${q(name)} || el.getAttribute("aria-label") === ${q(name)}))`;
    const until = async (read, description) => {
        const end = Date.now() + 20000;
        for (;;) {
            const value = await read().catch(() => false);
            if (value) return value;
            if (failures.length || Date.now() > end) throw Error(description + '\n' + failures.join('\n') + '\n' + await js('document.body.innerText'));
            await new Promise(resolve => setTimeout(resolve, 30));
        }
    };
    const wait = condition => until(() => js(`(async () => Boolean(${condition}))()`), condition);
    const click = async expression => { await wait(`(${expression}) && !(${expression}).disabled`); await js(`(${expression}).click()`); };
    await win.webContents.debugger.attach('1.3');
    const trustedClick = async expression => {
        // The dialog can still be moving when the local socket reports ready.
        // Resolve the target again on each layout change, then send one real click.
        const point = await until(() => js(`(() => {
            const el = (${expression});
            if (!el || el.disabled) return false;
            el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
            for (let node = el; node; node = node.parentElement) {
                if (node.getAnimations().some(a => (a.pending || a.playState === 'running') &&
                    a.effect?.getTiming().iterations !== Infinity)) return false;
            }
            const r = el.getBoundingClientRect();
            const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
            return r.width > 0 && r.height > 0 && el.contains(document.elementFromPoint(x, y)) && { x, y };
        })()`), 'Waiting for a clickable target: ' + expression);
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1, buttons: 1 });
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    };
    const pick = async (selector, id, inspect) => {
        await wait(`(${selector})`);
        await js(`(${selector}).scrollIntoView({block:"nearest"})`);
        const point = await js(`(()=>{const r=(${selector}).getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1, buttons: 1 });
        await win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
        const option = `document.querySelector(` + q(`[role=option][data-model-id="oneyes-audio::${id}"]`) + `)`;
        await wait(option);
        if (inspect) {
            const modelInfo = await js(`[...document.querySelectorAll('[role=option][data-model-id]')].map(el=>[el.querySelector('[data-model-name]')?.textContent,el.querySelector('[data-model-information]')?.textContent])`);
            assert.deepEqual(modelInfo.map(item => item[0]).sort(), ['grok-stt', 'grok-tts']);
            assert.match(modelInfo.find(([name]) => name === 'grok-tts')[1], /94\.5.*百万输入字符/);
            assert.match(modelInfo.find(([name]) => name === 'grok-stt')[1], /0\.63018.*音频小时/);
        }
        await js(`(${option}).click()`);
        await wait(`(${selector})?.textContent.includes(${q(id)})`);
    };
    const attach = input => js(`(async()=>{const blob=await (await fetch('/fixture.wav')).blob();const files=new DataTransfer();
        files.items.add(new File([blob],"台词.wav",{type:"audio/wav"}));const source=document.querySelector(${q(input)});
        source.files=files.files;source.dispatchEvent(new Event("change",{bubbles:true}));})()`);
    const observe = id => `audioFixture.board().nodes.find(node=>node.id===${q(id)})?.metadata?.audioSubmission?.state`;
    const voiceSelect = `(${row('speech')})?.querySelector("[data-speech-voice]")`;
    const choose = async (expression, value) => {
        await wait(expression);
        await js(`(()=>{const el=${expression};el.value=${q(value)};el.dispatchEvent(new Event("change",{bubbles:true}));})()`);
        await wait(`(${expression}).value === ${q(value)}`);
    };
    const hasSavedAudio = `[...document.querySelectorAll('audio')].some(el=>el.readyState>=1 && el.duration>0 && el.currentSrc.startsWith("blob:"))`;

    if (!restored) {
        await win.loadURL(origin + '?preferences');
        const preferences = 'document.getElementById("audio-defaults-heading")?.closest("section")';
        await wait(`(${preferences})?.textContent.includes("默认音色")`);
        assert.equal(await js(`(${preferences}).textContent.includes("Alloy")`), false);
        const voicePicker = `(${preferences}).querySelector(".ant-select")`;
        await js(`(${voicePicker}).scrollIntoView({block:"center",behavior:"instant"})`);
        await trustedClick(voicePicker);
        // The menu is portaled and scaled during its entrance. Do not click stale screen coordinates.
        const ara = `[...document.querySelectorAll(".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option")].find(el=>el.textContent.startsWith("Ara"))`;
        await wait(`(${voicePicker}).querySelector('[aria-expanded=true]') && (${ara})`);
        await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        await js('Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{})))');
        await wait(`(()=>{const el=${ara};if(!el)return false;const r=el.getBoundingClientRect();return r.width>0 && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`);
        await click(ara);
        await wait('audioFixture.defaultVoice() === "ara"');
        assert.equal(calls.length, 0, 'editing audio preferences must not generate');
        await win.loadURL(origin + '?workbench');
        await wait('window.audioFixture');
        const mode = '[...document.querySelectorAll("form label")].find(el=>el.textContent.trim()==="音频")';
        await wait(mode);
        await js(`(${mode}).click()`);
        await click(button('生成参数'));
        const panelSelect = value => `[...document.querySelectorAll(".ant-drawer select")].find(el=>[...el.options].some(o=>o.value===${q(value)}))`;
        await choose(panelSelect('ara'), 'ara');
        await choose(panelSelect('fr'), 'fr');
        const closeSettings = async () => {
            win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
            win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
            await wait('!document.querySelector(".ant-drawer")');
        };
        await closeSettings();
        await pick('document.querySelector("form [role=combobox]")', 'grok-stt', true);
        const workForm = 'document.querySelector("form")';
        await wait(`(${button('开始转写', workForm)}).disabled`);
        await attach('form input[type=file]');
        await wait(`(${workForm}).textContent.includes("台词.wav")`);
        await click(button('生成参数'));
        await choose(panelSelect('verbose_json'), 'text');
        assert.equal(await js(`(${panelSelect('fr')}).value`), 'auto');
        assert.equal(await js(`Boolean(${panelSelect('ara')})`), false);
        await closeSettings();
        await click(button('开始转写', workForm));
        // The workbench renders the reply before its queued IndexedDB transaction commits.
        await wait('document.body.textContent.includes("工作台转写结果") && (await audioFixture.sessions())[0]?.entries?.[0]?.state === "saved"');
        assert.equal((await js('audioFixture.sessions()'))[0].entries[0].reply, '工作台转写结果');
        assert.equal(await js(`Boolean(${button('实时语音')})`), false);
        allowRealtime = true;
        await js('audioFixture.sync()');
        await click(button('实时语音'));
        await wait('document.querySelector("[role=dialog]")?.textContent.includes("含空闲")');
        await trustedClick(button('开始连接'));
        await wait('document.querySelector("[role=dialog]")?.textContent.includes("已连接")');
        await trustedClick(button('开始说话'));
        await wait('document.querySelector("[role=dialog]")?.textContent.includes("正在录音")');
        assert.equal(microphoneRequests, 1, 'request the microphone once from a single user click');
        const recorded = Date.now() + 10000;
        while (!voiceEvents.includes('input_audio_buffer.append') && Date.now() < recorded) await new Promise(resolve => setTimeout(resolve, 30));
        assert.ok(voiceEvents.includes('input_audio_buffer.append'), 'fake microphone reached the isolated socket');
        await click(button('发送语音'));
        await wait('document.querySelector("[role=dialog]")?.textContent.includes("实时回复已收到")');
        assert.ok(voiceEvents.includes('input_audio_buffer.commit'));
        [...localVoice.clients][0].terminate();
        await wait('document.querySelector("[role=dialog]")?.textContent.includes("连接或计费结果待核对")');
        assert.equal(voiceHandshakes, 1);

        await win.loadURL(origin);
        await wait(row('speech'));
        await wait(`(${voiceSelect})?.value === "eve"`);
        assert.equal(await js(`(${voiceSelect}).options.length`), 28);
        await wait(`(()=>{const el=${voiceSelect}, r=el.getBoundingClientRect();return r.width>0 && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===el})()`);
        assert.ok(await js(`(${row("speech")}).querySelector("[data-speech-input]").textContent.includes("${Array.from('  你好，画布！ 😀\n  ').length} 字符")`));
        await choose(voiceSelect, 'orion');
        await click(button('音频设置', row('speech')));
        const languages = 'document.querySelector(".canvas-image-settings-popover select")';
        await choose(languages, 'ja');
        await js(`(${languages}).dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
        await wait(`!${languages}`);
        const nodePicker = `(${row("speech")}).querySelector('[role=combobox]')`;
        await pick(nodePicker, 'grok-stt');
        await wait(`!(${voiceSelect}) && (${row("speech")}).textContent.includes("自动识别")`);
        assert.equal(await js(`(${button('开始转写', row('speech'))}).disabled`), true);
        await pick(nodePicker, 'grok-tts');
        await wait(`(${voiceSelect})?.value === "orion" && (${row("speech")}).textContent.includes("日语")`);
        assert.deepEqual(calls, ['transcription:text'], 'changing voice or mode must never generate');
        await click(button('开始合成', row('speech')));
        await wait(`${observe('speech')} === 'saved'`);
        await wait(hasSavedAudio);
        assert.equal(await js(`(${button('开始转写', row('transcript'))}).disabled`), true);
        const chooseFile = button('选择音频文件', row('transcript'));
        await wait(chooseFile);
        await js(`(()=>{const open=HTMLInputElement.prototype.click;HTMLInputElement.prototype.click=function(){};
            try {(${chooseFile}).click();} finally {HTMLInputElement.prototype.click=open;}})()`);
        await attach('input[type=file]:not([multiple])');
        await wait(`(${row('transcript')}).textContent.includes("台词.wav")`);
        await click(button('开始转写', row('transcript')));
        await wait(`${observe('transcript')} === "saved" && document.body.textContent.includes("画布转写结果")`);
        assert.ok((await js('audioFixture.board()')).nodes.some(node => node.metadata?.transcriptCues?.[0]?.text === '画布转写结果'));
        const generated = (await js('audioFixture.board()')).nodes.find(node => node.type === 'audio' && node.metadata?.audioSubmission?.state === 'saved');
        await click(button('选画布音频', row('transcript')));
        await js(`(${row(generated.id)}).querySelector("[data-canvas-no-zoom]").parentElement.dispatchEvent(new MouseEvent("mousedown",{button:0,bubbles:true}))`);
        await wait(`audioFixture.board().connections.some(edge=>edge.fromNodeId===${q(generated.id)} && edge.toNodeId==="transcript")`);
        await click(button('开始合成', row('ambiguous')));
        await wait(`${observe('ambiguous')} === "review" && (${button('开始合成', row('ambiguous'))})?.disabled &&
            (${row('ambiguous')}).textContent.includes("已保留本次记录")`);
        const beforeRestart = await js('audioFixture.board()');
        assert.equal(beforeRestart.nodes.find(node => node.id === 'ambiguous').metadata.audioSubmission.requestId, requestId);
        assert.doesNotMatch(await js('document.body.textContent'), /provider balance|10\.0\.0\.5|RAW_TEST|fixture-private-receipt/);
        const speechOutput = beforeRestart.nodes.find(node => node.type === 'audio' && node.metadata?.audioSubmission?.state === 'saved');
        assert.ok(speechOutput.metadata.storageKey.startsWith('audio:'));
        assert.equal(speechOutput.metadata.audioVoice, 'orion');
        assert.equal(speechOutput.metadata.prompt, '  你好，画布！ 😀\n  ');
        assert.ok(beforeRestart.connections.some(edge => edge.fromNodeId === 'speech' && edge.toNodeId === speechOutput.id));

        if (process.env.CANVAS_AUDIO_SCREENSHOT) writeFileSync(process.env.CANVAS_AUDIO_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        await click(button('开始合成', row('interrupted')));
        await wait(`${observe('interrupted')} === 'submitting'`);
        const deadline = Date.now() + 10000;
        while (!calls.includes('interrupt before response') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(calls, ['transcription:text', '  你好，画布！ 😀\n  ', 'transcription:verbose_json', 'needs verification', 'interrupt before response']);
        await js('audioFixture.flush()');
    } else {
        await win.loadURL(origin);
        await wait(`${row('speech')} && ${observe('interrupted')} === "review" &&
            (${button('开始合成', row('interrupted'))})?.disabled &&
            (${row('interrupted')})?.querySelector('[data-audio-submission="review"]')`);
        await wait(hasSavedAudio);
        assert.equal(await js(`(${voiceSelect}).value`), 'orion');
        assert.equal(await js(observe('ambiguous')), 'review');
        assert.ok(await js('document.body.textContent.includes("画布转写结果")'));
        await win.loadURL(origin + '?workbench');
        await wait('document.body.textContent.includes("工作台转写结果")');
        const mode = '[...document.querySelectorAll("form label")].find(el=>el.textContent.trim()==="音频")';
        await wait(mode);
        await js(`(${mode}).click()`);
        await click(button('实时语音'));
        await wait('document.querySelector("[role=dialog]")?.textContent.includes("连接或计费结果待核对")');
        assert.equal(await js(`Boolean(${button('开始连接')})`), false);
        assert.equal(voiceHandshakes, 0, 'reopening history creates no connection');
        assert.deepEqual(calls, []);
    }
    assert.deepEqual(failures, []);
    console.log(restored ? 'ONEYES_AUDIO_RESTART_OK' : 'ONEYES_AUDIO_UI_OK');
    win.destroy();
    await new Promise(resolve => localVoice.close(resolve));
    app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
