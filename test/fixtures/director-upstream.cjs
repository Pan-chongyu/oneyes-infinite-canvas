const assert = require('node:assert/strict');

async function verifyUpstreamDirector({ win, wait, js, restore, webgl, screenshot }) {
    const url = new URL(process.argv[2]);
    url.searchParams.set('upstream', '1');
    await win.loadURL(url.href);
    await wait('window.directorTest && document.querySelector("[data-director-node] button")');
    const desk = code => win.webContents.mainFrame.framesInSubtree.find(frame => frame.url === 'about:srcdoc')?.executeJavaScript(code);
    const iframe = 'document.querySelector(\'iframe[title="3D 导演台"]\')';
    const select = text => `Array.from(document.querySelectorAll("button,summary")).find(item=>item.textContent.trim()===${JSON.stringify(text)}||item.getAttribute("aria-label")===${JSON.stringify(text)})`;
    const click = async text => {
        await wait(async () => desk(`Boolean((${select(text)})?.checkVisibility())`)).catch(error => { throw Error(`Director control unavailable: ${text}`, { cause: error }); });
        await desk(`(${select(text)}).click()`);
    };
    const saved = () => js('directorTest.state().nodes[0].metadata?.directorDesk');
    const open = async () => {
        await js('Array.from(document.querySelectorAll("[data-director-node] button")).find(button=>button.textContent.trim()==="打开导演台").click()');
        await wait(async () => desk('document.querySelector("h1")?.textContent==="3D 导演台"'));
        assert.equal(await desk('location.origin'), 'null', 'director editor runs with an opaque origin');
        assert.equal(await desk('typeof window.oneYesDesktop'), 'undefined', 'the studio must not inherit the Electron bridge');
    };
    if (!restore) {
        await js('directorTest.configure(401,251)');
        await js('directorTest.inputs()');
        await js('Array.from(document.querySelectorAll("[data-director-node] button")).find(button=>button.textContent.trim()==="旧版布景与预演").click()');
        await wait('document.querySelector("[data-director-node] details")');
        await js('Array.from(document.querySelectorAll("[data-director-node] button")).find(button=>button.textContent.trim()==="返回 3D 导演台").click()');
    }
    await open();
    win.showInactive();
    const legacy = await js('directorTest.state().nodes[0].metadata.directorScene');
    const bounds = async selector => {
        let previous;
        await wait(async () => {
            const inner = await desk(`(() => {
                const target = document.querySelector(${JSON.stringify(selector)});
                if (!target?.checkVisibility()) return null;
                const rect = target.getBoundingClientRect();
                const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
                return target.contains(document.elementFromPoint(x, y)) ? { x, y, width: innerWidth, height: innerHeight } : null;
            })()`);
            if (!inner) return false;
            const frame = await js(`(() => {
                const element = ${iframe};
                for (let node = element; node; node = node.parentElement) {
                    if (node.getAnimations().some(a => (a.pending || a.playState === 'running') &&
                        a.effect?.getTiming().iterations !== Infinity)) return null;
                }
                return element.getBoundingClientRect().toJSON();
            })()`);
            if (!frame?.width || !frame.height) { previous = undefined; return false; }
            const point = { x: Math.round(frame.x + inner.x * frame.width / inner.width), y: Math.round(frame.y + inner.y * frame.height / inner.height) };
            const stable = previous?.x === point.x && previous?.y === point.y;
            previous = point;
            return stable && await js(`document.elementFromPoint(${point.x},${point.y})===${iframe}`);
        });
        return previous;
    };
    // CDP targets a composed page coordinate, including out-of-process frames.
    const press = (type, point, down = false) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', {
        type, ...point, button: type === 'mouseMoved' && !down ? 'none' : 'left',
        buttons: down ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    const settle = () => desk('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const close = async () => {
        win.show();
        win.focus();
        await desk('window.focus()');
        await wait(async () => await desk('document.hasFocus()'));
        await settle();
        // A restored srcdoc can have its final DOM bounds before Chromium routes
        // pointer input into the frame. Confirm the actual hover before one click.
        const selector = '[aria-label="关闭导演台"]';
        const point = await bounds(selector);
        await wait(async () => {
            // Moving once before the restored compositor is ready can drop
            // that move. Track the close target within the same hover wait.
            await press('mouseMoved', point);
            const hit = await desk(`document.querySelector('${selector}')?.matches(':hover')`);
            return hit && await js(`document.elementFromPoint(${point.x},${point.y})===${iframe}`);
        });
        await press('mousePressed', point, true);
        await press('mouseReleased', point);
        await wait(`!${iframe}`).catch(async error => {
            const notice = await desk('document.querySelector(".viewport-notice")?.textContent?.trim() || ""');
            throw Error(`Director window did not close after a verified hover. ${notice}`, { cause: error });
        });
    };

    if (restore) {
        const state = await saved();
        assert.equal(state.scene.project.cameras.filter(camera => camera.name.includes('环绕')).length, 4);
        assert.ok(state.scene.project.assets.some(asset => asset.kind === 'panorama'));
        for (const item of state.files) assert.ok((await js(`directorTest.attachment(${JSON.stringify(item.storageKey)})`))?.bytes > 0);
        assert.equal(legacy.width, 401);
        if (webgl) {
            assert.equal(state.scene.aspectRatio, '9:16');
            assert.ok(state.scene.project.assets.some(asset => asset.fileName === '取景道具.obj'));
            assert.ok(state.scene.project.objects.some(object => object.motionPath?.offsets.length > 1));
            assert.ok(await js('directorTest.state().nodes.some(node=>node.type==="video"&&node.metadata.bytes>0)'));
            await click('选择画幅比例');
            assert.equal(await desk('Array.from(document.querySelectorAll(".viewport-aspect-option")).find(button=>button.textContent.trim()==="9:16").getAttribute("aria-pressed")'), 'true');
        }
        await close();
        return;
    }

    await click('使用连接图片');
    await wait(async () => (await saved())?.files.length === 1);
    assert.ok((await saved()).scene.project.panoramaAssetId);

    if (webgl) {
        const obj = 'o Prop\nv -1 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n';
        await desk(`(() => {
            const input=document.querySelector('[data-testid="scene-local-model-input"]');
            const files=new DataTransfer();
            files.items.add(new File([${JSON.stringify(obj)}], "取景道具.obj"));
            input.files=files.files;
            input.dispatchEvent(new Event("change",{bubbles:true}));
        })()`);
        await wait(async () => (await saved())?.files.length === 2);
    }

    await click('镜头布局');
    await desk(`(() => {
        const select=document.querySelector(".camera-layout-form select");
        select.value=Array.from(select.options).find(option=>option.textContent.startsWith("角色")).value;
        select.dispatchEvent(new Event("change",{bubbles:true}));
    })()`);
    await click('生成布局');
    await click('添加 4 个镜头');
    await wait(async () => (await saved())?.scene.project.cameras.filter(camera => camera.name.includes('环绕')).length === 4);
    await click('镜头布局');

    if (webgl) {
        await click('选择画幅比例');
        await click('9:16');
        await wait(async () => (await saved())?.scene.aspectRatio === '9:16');
        await desk('document.querySelector("[role=treeitem][aria-label^=角色]").click()');
        await click('轨迹');
        await click('绘制轨迹');
        const point = await bounds('.motion-surface');
        await settle();
        await press('mouseMoved', point);
        await press('mousePressed', point, true);
        for (let index = 1; index < 6; index++) {
            await press('mouseMoved', { x: point.x + 12 * index, y: point.y + 4 * index }, true);
            await desk('new Promise(resolve=>requestAnimationFrame(resolve))');
        }
        await press('mouseReleased', { x: point.x + 60, y: point.y + 20 });
        await wait(async () => (await saved())?.scene.project.objects.some(object => object.motionPath?.offsets.length > 1));
        await click('当前视角截图');
        await wait('directorTest.state().connections.some(edge=>edge.fromNodeId==="director")');
        const image = await js('directorTest.image(1)');
        assert.ok(image.colors > 10, 'the output contains a rendered scene');
        assert.ok(Math.abs(image.width / image.height - 9 / 16) < 0.02, 'the export follows the selected viewport aspect ratio');
        await wait(async () => (await saved())?.scene.project.cameras.some(camera => camera.captures?.length));
        assert.equal(JSON.stringify(await js('directorTest.sharedDirector()')), JSON.stringify(await saved()), 'shared scenes retain attachment and capture IDs');
        await click('开始录制');
        await wait(async () => desk('Boolean(document.querySelector("[aria-label=停止录制]"))'));
        for (let frames = 0; frames < 6; frames++) await desk('new Promise(resolve=>requestAnimationFrame(resolve))');
        await click('停止录制');
        await wait('directorTest.state().nodes.some(node=>node.type==="video"&&node.metadata.bytes>0)');
        const output = await js('directorTest.state().nodes.find(node=>node.type==="video").metadata');
        assert.ok((await js(`directorTest.attachment(${JSON.stringify(output.storageKey)})`)).bytes > 0);
    } else {
        await wait(async () => desk('document.body.textContent.includes("3D 视口无法启动")'));
        assert.equal(await desk('Boolean(document.querySelector("[aria-label=当前视角截图]"))'), false);
    }
    await screenshot('oneyes-upstream-director-light.png');
    await js('directorTest.theme(true)');
    await wait(async () => desk('document.documentElement.dataset.theme==="dark"'));
    await screenshot('oneyes-upstream-director-dark.png');
    await close();
    assert.deepEqual(await js('directorTest.state().nodes[0].metadata.directorScene'), legacy);
    assert.equal(await js('directorTest.ai().length'), 0, 'local authoring must never call a model');
    await js('directorTest.save()');
}

module.exports = { verifyUpstreamDirector };
