const { app, BrowserWindow, net, protocol } = require('electron');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { route } = require('../../desktop/protocol.cjs');

const root = process.env.CANVAS_BUILTIN_AGENT_TEST_ROOT;
app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

app.whenReady().then(async () => {
    protocol.handle('oneyes-canvas', request => {
        if (new URL(request.url).pathname === '/plugins/index.json') return Response.json([]);
        return net.fetch(route(request.url, root).file);
    });
    const win = new BrowserWindow({ width: 1120, height: 800, show: false, webPreferences: { backgroundThrottling: false } });
    win.webContents.on('console-message', details => { if (details.level >= 3) console.error(details.message); });
    const js = source => win.webContents.executeJavaScript(source);
    const wait = async (source, label) => {
        const deadline = Date.now() + 20000;
        for (;;) {
            const result = await js(source);
            if (result) return result;
            if (Date.now() >= deadline) {
                const result = await js("({ requests: window.builtinFixture?.requests.length, panel: document.querySelector('[data-builtin-agent]')?.innerText })");
                throw Error('Canvas Agent did not reach ' + label + '\n' + JSON.stringify(result));
            }
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    };
    const q = JSON.stringify;
    const button = label => `[...document.querySelectorAll('button')].find(el => el.offsetWidth && (el.getAttribute('aria-label') === ${q(label)} || el.textContent.trim() === ${q(label)}))`;
    const rootElement = "document.querySelector('[data-builtin-agent]')";
    const bodyHas = value => `${rootElement}?.textContent.includes(${q(value)})`;
    const click = async label => {
        await wait(`(() => { const el = ${button(label)}; if (!el || el.disabled) return false; el.click(); return true; })()`, label);
    };
    const select = (label, value) => js(`(() => {
        const el = document.querySelector('select[aria-label=' + CSS.escape(${q(label)}) + ']');
        el.value = ${q(value)};
        el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    async function send(text) {
        await js(`(() => {
            const el = ${rootElement}.querySelector('textarea');
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, ${q(text)});
            el.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await click('发送消息');
    }
    async function model(name) {
        await wait(`(async () => {
            const trigger = ${rootElement}?.querySelector('[role="combobox"]');
            if (!trigger || !trigger.offsetWidth) return false;
            trigger.focus();
            trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true }));
            return true;
        })()`, 'model picker');
        await wait(`(() => {
            const option = [...document.querySelectorAll('[role="option"]')].find(el => el.textContent.includes(${q(name)}));
            if (!option) return false;
            option.click();
            return true;
        })()`, name);
        await wait(`${rootElement}.querySelector('[role="combobox"]')?.textContent.includes(${q(name)})`, 'selected model');
    }
    const board = () => js('builtinFixture.board()');
    const calls = () => js('builtinFixture.requests');
    const runCount = count => wait(`builtinFixture.requests.length === ${count}`, `${count} model requests`);
    const ready = () => wait(`${button('发送消息')} && !${button('停止回复')}`, 'assistant ready');
    await win.loadURL('oneyes-canvas://app/');
    await wait('window.builtinFixture?.board()?.projectId', 'first canvas');
    if (!await js(`Boolean(${rootElement}?.offsetWidth)`)) await click('Agent');
    await wait(`${rootElement}?.querySelector('select')?.options.length`, 'local conversation history');

    if (process.env.CANVAS_BUILTIN_AGENT_TEST_RESTORE) {
        assert.equal(await js('builtinFixture.requests.length'), 0);
        const ids = await js(`[...${rootElement}.querySelector('select').options].map(el => [el.textContent, el.value])`);
        const first = ids.find(([title]) => title === '生成雨夜分镜');
        assert.ok(first, 'original conversation is available after a process restart');
        await select('当前画布的对话', first[1]);
        await wait(bodyHas('分镜和生图配置已准备好。'), 'restored conversation');
        assert.equal((await board()).nodes.filter(node => node.title === '镜头脚本').length, 1);
        console.log('BUILTIN_AGENT_RESTART_VERIFIED');
        return app.exit(0);
    }

    await wait(bodyHas('用一句话开始创作'), 'first use');
    await click('Codex');
    await wait(`Boolean(!${rootElement}.offsetWidth && document.querySelector('[role="tab"]')?.offsetWidth)`, 'existing Codex panel');
    await click('内置 Agent');
    await js('builtinFixture.selectImage()');
    await wait(bodyHas('附带 1 张选中图片'), 'image selection');
    await js(`${rootElement}.querySelector('input[type="checkbox"]').click()`);
    await send('生成雨夜分镜');
    await wait(bodyHas('已应用 4 项画布操作'), 'applied changes');
    await ready();
    const initial = await calls();
    assert.equal(initial.length, 4);
    assert.ok(initial.every(request => request.authorised && request.credentials === 'omit'));
    const input = JSON.parse(initial[0].body);
    assert.equal(input.store, false);
    assert.ok(input.tools.every(tool => tool.name.startsWith('canvas_')));
    assert.match(initial[0].body, /data:image\/(webp|png);base64,/);
    assert.ok(!initial[0].body.includes('storageKey'));
    const after = await board();
    const text = after.nodes.find(node => node.title === '镜头脚本');
    const generation = after.nodes.find(node => node.title === '镜头生成');
    assert.equal(text.metadata.content, '镜头一：雨后街道');
    assert.equal(generation.metadata.model, 'default::gpt-image-2');
    assert.equal(generation.metadata.status, 'idle');
    assert.match(generation.metadata.composerContent, /@\[node:reference-image\]/);
    assert.deepEqual(after.connections.filter(item => item.toNodeId === generation.id).map(item => item.fromNodeId), [text.id, 'reference-image']);
    await click('定位节点');
    await wait(`builtinFixture.board()?.selectedNodeIds.includes(${q(generation.id)})`, 'locate generation node');
    await wait('builtinFixture.modelCalls().filter(call => call.state === "success" && call.usage?.total === 33).length === 4', 'model statistics');

    await click('新对话');
    await wait(bodyHas('用一句话开始创作'), 'new conversation');
    await model('gemini-test');
    await send('Gemini 看看画布');
    await wait(bodyHas('Gemini 已读取画布。'), 'Gemini tool round trip');
    await ready();
    const google = await calls();
    assert.match(google[4].path, /\/v1beta\/models\/gemini-test:streamGenerateContent$/);
    assert.match(google[5].body, /test-signature/);
    assert.match(google[5].body, /functionResponse/);
    await model('deepseek-test');
    await send('DeepSeek 看看画布');
    await wait(bodyHas('DeepSeek 已读取画布。'), 'DeepSeek tool round trip');
    await ready();
    assert.match((await calls())[7].body, /"reasoning_content":"fixture context"/);

    await model('gpt-6.1-sol');
    await js('builtinFixture.incomplete()');
    await send('这是未完成的修改');
    await wait(bodyHas('回复未完整返回，画布操作未应用。'), 'incomplete tool response');
    await ready();
    assert.equal((await board()).nodes.length, after.nodes.length);
    await js('builtinFixture.hold()');
    await send('停止这个回复');
    await runCount(11);
    await click('停止回复');
    await wait(bodyHas('回复已停止'), 'manual cancellation');
    await ready();
    assert.equal(await js('builtinFixture.cancelled()'), 1);
    assert.equal((await board()).nodes.length, after.nodes.length);

    await js('builtinFixture.hold()');
    await send('同时改画布');
    await runCount(12);
    await js('builtinFixture.changeImage(); builtinFixture.release()');
    await wait(bodyHas('对话期间画布内容发生了变化'), 'concurrent canvas change');
    await ready();
    assert.equal((await board()).nodes.length, after.nodes.length);
    assert.equal((await board()).nodes.find(node => node.id === 'reference-image').title, '用户已修改');

    await js('builtinFixture.reject()');
    await send('等待安全错误');
    await wait(bodyHas('当前文本模型连接失效'), 'filtered provider failure');
    await ready();
    assert.equal(await js(bodyHas('fixture.invalid')), false);
    let count = (await calls()).length;
    await js('builtinFixture.hold()');
    await send('切换画布时停止');
    await runCount(count + 1);
    await js('builtinFixture.navigate(builtinFixture.second)');
    await wait('builtinFixture.board()?.projectId === builtinFixture.second', 'second canvas');
    await wait(bodyHas('用一句话开始创作'), 'isolated new canvas conversation');
    assert.equal(await js(bodyHas('生成雨夜分镜')), false);
    assert.equal(await js('builtinFixture.cancelled()'), 2);
    assert.equal((await board()).nodes.length, 0);
    await js('builtinFixture.navigate(builtinFixture.first)');
    await wait('builtinFixture.board()?.projectId === builtinFixture.first', 'original canvas');
    const options = await wait(`[...${rootElement}.querySelector('select').options].map(el => [el.textContent, el.value])`, 'original history');
    assert.ok(options.some(([title]) => title === '生成雨夜分镜'));

    await js('builtinFixture.theme("light")');
    win.setSize(375, 700);
    await wait(`${rootElement}?.getBoundingClientRect().width > 0 && ${rootElement}?.getBoundingClientRect().right <= innerWidth`, 'narrow light panel');
    console.log('BUILTIN_AGENT_UI_AND_PROTOCOLS_VERIFIED');
    app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
