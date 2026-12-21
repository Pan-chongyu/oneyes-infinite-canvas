const assert = require('node:assert/strict');

const trigger = 'document.querySelector("[data-config-node-settings] button")';
const panel = 'document.querySelector("[data-generation-settings]")';
const field = index => panel + '.querySelectorAll("[data-generation-quantity]")[' + index + ']';

async function edit({ win, js, wait }, value, index = 0) {
    win.focus();
    await wait('document.hasFocus()');
    const input = field(index);
    await js(input + '.focus();' + input + '.select()');
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Backspace' });
    await wait(input + '.value === ""');
    if (value) {
        await win.webContents.insertText(value);
        await wait(input + '.value === ' + JSON.stringify(value));
    }
}

async function checkSettings({ win, js, wait }) {
    const open = async (mode, protocol, video = false) => {
        await js(`resolutionTest.settings("${mode}", "${protocol}", ${video})`);
        await wait(`resolutionTest.node().metadata.generationMode === "${mode}" && !${panel}`);
        await js(trigger + '.click()');
        await wait(panel + '?.dataset.generationSettings === "' + mode + '"');
    };
    const close = async () => {
        await js(panel + '.querySelector("button").click()');
        await wait('!' + panel);
    };
    const escape = async () => {
        for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Escape' });
        await wait('!' + panel + ' && document.activeElement === ' + trigger);
    };
    const controls = () => js(panel + '.innerText');
    const summary = () => js(trigger + '.innerText');
    for (const protocol of ['openai', 'gemini', 'script']) {
        await open('image', protocol);
        assert.equal(await js(field(0) + '.value'), '1', 'negative saved quantity must not create a batch');
        assert.match(await summary(), /1 张/);
        assert.match(await controls(), /分辨率/);
        assert.match(await controls(), /宽高比/);
        assert.equal((await controls()).includes('质量'), protocol !== 'gemini');
        assert.equal((await controls()).includes('透明背景'), protocol !== 'gemini');
        assert.equal((await summary()).includes('高'), protocol !== 'gemini');
        await close();
        await open('text', protocol, true);
        assert.equal(await js(field(0) + '.value'), '15', 'legacy text counts use the submission limit');
        assert.match(await summary(), /15 次/);
        assert.equal((await controls()).includes('推理强度'), protocol !== 'gemini');
        assert.equal((await summary()).includes('极高'), protocol !== 'gemini');
        assert.equal(await js(field(1) + '.value'), '6');
        await close();
    }
    await open('text', 'openai', true);
    await edit({ win, js, wait }, '2');
    await js(field(0) + '.blur()');
    await wait('resolutionTest.node().metadata.textCount === 2');
    await edit({ win, js, wait }, '');
    await js(field(0) + '.blur()');
    await wait(field(0) + '.value === "2"');
    await edit({ win, js, wait }, '19', 1);
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Return' });
    await wait('resolutionTest.node().metadata.videoFrameCount === 19');
    await edit({ win, js, wait }, '7');
    await escape();
    assert.equal(await js('resolutionTest.node().metadata.textCount'), 2, 'Escape discards the unconfirmed number');
    await open('text', 'gemini');
    assert.equal(await js(panel + '.querySelectorAll("[data-generation-quantity]").length'), 1, 'no frame setting without video');
    await close();
    await open('image', 'openai');
    for (const [raw, expected] of [['19', 15], ['-3', 1], ['2.9', 2]]) {
        await edit({ win, js, wait }, raw);
        await js(field(0) + '.blur()');
        await wait('resolutionTest.node().metadata.count === ' + expected);
        assert.equal(await js(field(0) + '.value'), String(expected));
    }
    await js(panel + '.querySelector("[aria-label=增加生成张数]").click()');
    await wait('resolutionTest.node().metadata.count === 3');
    const dimensions = panel + '.querySelector("[data-custom-image-size]")';
    assert.equal(await js(dimensions + '.getAttribute("aria-expanded")'), 'false');
    assert.match(await js(dimensions + '.innerText'), /3840 × 2160/);
    await js(dimensions + '.click()');
    const width = panel + '.querySelector("input[aria-label=W]")';
    await wait('!!' + width);
    await js(`${width}.focus(); ${width}.value = "3839"; ${width}.blur()`);
    await wait('resolutionTest.node().metadata.size === "3839x2160"');
    await close();
    await js(trigger + '.click()');
    await wait(panel + ' && ' + width + '?.value === "3839"');
    assert.equal(await js(dimensions + '.getAttribute("aria-expanded")'), 'true', 'an existing custom width stays directly editable');
    await js(panel + '.querySelector("[aria-label=\'16 倍数对齐\']").click()');
    await wait(panel + '.querySelector("[role=switch]").getAttribute("aria-checked") === "true"');
    await js(`${width}.focus(); ${width}.value = "3838"; ${width}.blur()`);
    await wait('resolutionTest.node().metadata.size === "3840x2160"');
    await close();
    await js('resolutionTest.showNode()');
    console.log('GENERATION_SETTINGS_OK: drafts, clamped counts, frame independence, Esc, Gemini and script controls');
}

async function startBatch({ win, js, wait }) {
    await js(trigger + '.click()');
    await wait(panel + ' && ' + field(0) + '.value === "5"');
    await edit({ win, js, wait }, '2');
    const generate = 'document.querySelector("[data-node-id=generate] button.ant-btn-primary")';
    // No Enter or blur between typing and pressing Generate.
    const point = await js(`(() => {
        const button = ${generate}, r = button.getBoundingClientRect();
        const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
        return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
    })()`);
    assert.ok(point, 'settings must leave the generation action reachable');
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, button: 'left', clickCount: 1, ...point });
    await wait('generationTest.started() > 0 && !' + panel);
    assert.equal(await js('generationTest.started()'), 2, 'deleting 5 and typing 2 must not start 12 images');
    assert.equal(await js(trigger + '.disabled'), true);
    assert.equal(await js(generate + '.disabled'), false, 'Stop remains usable');
    assert.match(await js(trigger + '.innerText'), /2 张/);
}

async function checkPlacement({ js, wait, clickVisible }) {
    const bounds = `(() => {
        const dialog = ${panel};
        if (!dialog || getComputedStyle(dialog).visibility !== 'visible') return {};
        const r = dialog.getBoundingClientRect(), viewport = document.querySelector('[data-canvas-surface]').getBoundingClientRect();
        const node = document.querySelector('[data-node-id=config]').getBoundingClientRect();
        const button = document.querySelector('[data-node-id=config] .ant-btn-primary').getBoundingClientRect();
        const top = document.querySelector('[data-canvas-top-bar]').getBoundingClientRect().bottom;
        const body = dialog.lastElementChild;
        return { right: r.left >= node.right, left: r.right <= node.left,
            fits: r.left >= viewport.left && r.right <= viewport.right && r.top >= top && r.bottom <= viewport.bottom &&
                body.scrollWidth <= body.clientWidth + 1 && (r.top >= button.bottom || r.bottom <= button.top || r.left >= button.right || r.right <= button.left),
            scrolls: body.scrollHeight > body.clientHeight && getComputedStyle(body).overflowY === 'auto' };
    })()`;
    for (const [mode, model] of [['image', 'default::gpt-image-2'], ['text', 'default::gpt-5']]) {
        await js(`modelNodeTest.compact(.65,false,"${mode}","${model}"); modelNodeTest.toolbar(.65,60,78,false)`);
        await clickVisible(trigger);
        await wait(`${bounds}.fits && ${bounds}.right`);
        // Change only the transform, without a window resize or a scroll event.
        await js('modelNodeTest.toolbar(1,605,220,true)');
        await wait(`${bounds}.fits && ${bounds}.left`);
        await js(`document.querySelector('main').style.width='660px'; modelNodeTest.toolbar(1,160,150,true)`);
        await wait(`${bounds}.fits && !${bounds}.left && !${bounds}.right`);
        if (mode === 'image') {
            assert.equal(await js(bounds + '.scrolls'), true);
            await js(panel + '.lastElementChild.scrollTop = 10000');
            await wait(panel + '.lastElementChild.scrollTop > 0');
        }
        await js('modelNodeTest.toolbar(1,160,150,true,true)');
        await wait('!' + panel + ' && ' + trigger + '.disabled');
        await js('document.querySelector("main").style.width=""; modelNodeTest.toolbar(1,160,150,true,false)');
        await wait('!' + trigger + '.disabled && !' + panel);
    }
    await js('modelNodeTest.configure(1,40,160,true)');
    console.log('GENERATION_SETTINGS_POSITION_OK: node transforms, sidebars, internal scrolling and running lock');
}

module.exports = { checkSettings, startBatch, checkPlacement };
