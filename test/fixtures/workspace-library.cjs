const { app, BrowserWindow, net, protocol } = require('electron');
const assert = require('node:assert/strict');
const { readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { route } = require('../../desktop/protocol.cjs');
const { unzipSync, strFromU8 } = require('../../web/node_modules/fflate');

const fixtureRoot = process.env.CANVAS_WORKSPACE_LIBRARY_TEST_ROOT;
const profile = join(fixtureRoot, 'profile');
app.setPath('userData', profile);
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

app.whenReady().then(async () => {
    protocol.handle('oneyes-canvas', request => {
        if (new URL(request.url).pathname === '/plugins/index.json') return Response.json([]);
        return net.fetch(route(request.url, fixtureRoot).file);
    });
    const win = new BrowserWindow({ width: 1180, height: 900, show: false, webPreferences: { backgroundThrottling: false } });
    win.webContents.on('console-message', details => { if (details.level >= 3) console.error(details.message); });
    win.webContents.debugger.attach('1.3');
    const js = async code => {
        const result = await win.webContents.executeJavaScript(`(async () => {
            try { return { value: await (${code}) }; }
            catch (error) { return { error: String(error.stack || error) }; }
        })()`, true);
        if (result.error) throw Error(`Renderer failed evaluating ${code}: ${result.error}`);
        return result.value;
    };
    const wait = async (read, label = read) => {
        const deadline = Date.now() + 20000;
        do {
            const result = await js(read);
            if (result) return result;
            await new Promise(resolve => setTimeout(resolve, 40));
        } while (Date.now() < deadline);
        throw Error('Workspace library did not reach ' + label);
    };
    const quote = JSON.stringify;
    const button = (label, scope = 'document') => `[...(${scope}?.querySelectorAll('button') ?? [])].find(el => el.offsetWidth && !el.disabled && (el.textContent.replace(/\\s+/g, '') === ${quote(label.replace(/\s+/g, ''))} || el.getAttribute('aria-label') === ${quote(label)}))`;
    const click = async (expression, native = false) => {
        const point = await wait(`(() => {
            const target = ${expression};
            if (!target?.offsetWidth) return null;
            const popup = target.closest('.ant-modal-wrap,.ant-select-dropdown,.ant-dropdown');
            if (popup?.getAnimations({subtree:true}).some(animation => animation.playState === 'running' &&
                    Number.isFinite(animation.effect?.getComputedTiming().endTime))) return null;
            target.scrollIntoView({block:'nearest',inline:'nearest'});
            const r = target.getBoundingClientRect(), x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
            if (!target.contains(document.elementFromPoint(x, y))) return null;
            if (!${native}) target.click();
            return {x, y};
        })()`, expression);
        if (!native) return;
        const mouse = win.webContents.debugger;
        await mouse.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
        await mouse.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1, ...point });
        await mouse.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
    };
    const confirm = (label, selector = ".ant-modal") => click(button(label, `document.querySelector(${quote(selector)})`));
    const enter = async (selector, value) => {
        await wait(`document.querySelector(${quote(selector)})?.offsetWidth > 0`);
        await js(`(() => {
            const node = document.querySelector(${quote(selector)});
            const { set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
            node.focus();
            set.call(node, ${quote(value)});
            node.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
    };
    const select = async (name, value, scope = '') => {
        const field = 'document.querySelector(' + quote(scope + '[aria-label="' + name + '"]') + ')';
        await wait('(' + field + ')?.offsetWidth > 0 && !(' + field + ').disabled');
        await click('(' + field + ")?.closest('.ant-select')", true);
        await wait('(' + field + ")?.getAttribute('aria-expanded') === 'true'");
        await click("[...document.querySelectorAll('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option')].find(el => el.textContent.trim() === " + quote(value) + ")");
    };
    const searchValue = (text, root = 'main') => `document.querySelector(${quote(root)})?.innerText.includes(${quote(text)})`;
    const downloadPath = join(profile, 'exported.zip');
    const download = new Promise(resolve => win.webContents.session.on('will-download', (_event, item) => {
        item.setSavePath(downloadPath);
        item.once('done', (_finished, state) => resolve(state));
    }));

    try {
        await win.loadURL(process.argv[2]);
        await wait(searchValue('街道构图'));
        const sourceAssets = await js('libraryTest.assets()');
        const original = (await js('libraryTest.projects()'))[0];
        assert.equal(sourceAssets.length, 3);
        assert.equal(await js('Object.keys(libraryTest.assignments()).length'), 0);
        await click(button('新建文件夹'));
        await enter('#asset-folder-name', '分镜参考');
        await confirm('保存');
        await wait(searchValue('这个文件夹还没有资产'));
        const [folder] = await js('libraryTest.folders()');
        assert.equal(folder.name, '分镜参考');
        await select('按文件夹筛选', '全部文件夹');
        await click(button('批量选择'));
        await click('document.querySelector(\'[aria-label="选择资产「街道构图」"]\')?.closest("label")');
        await click('document.querySelector(\'[aria-label="选择资产「街道镜头提示词」"]\')?.closest("label")');
        await wait(searchValue('已选 2 项'));
        await click(button('移动到文件夹'));
        await wait('document.querySelector(\'[aria-label="目标文件夹"]\')?.offsetWidth > 0');
        await confirm('移动');
        await wait(searchValue('已移动 2 项资产', 'body'));
        assert.equal(Object.keys(await js('libraryTest.assignments()')).length, 2);
        assert.deepEqual(await js('libraryTest.assets()'), sourceAssets);
        await select('按文件夹筛选', '分镜参考');
        assert.equal(await js(searchValue('品牌旁白')), false);
        await click(button('批量选择'));
        await click('[...document.querySelectorAll("label")].find(el => el.textContent.trim() === "选择本页")');
        await wait(searchValue('已选 2 项'));
        await click(button('导出所选'));
        const downloaded = await Promise.race([download, wait(searchValue('资产导出失败', 'body')).then(() => 'failed', () => 'timeout')]);
        assert.equal(downloaded, 'completed');
        const zip = unzipSync(await readFile(downloadPath));
        const exported = JSON.parse(strFromU8(zip['assets.json']));
        assert.deepEqual(exported.assets.map(asset => asset.title).sort(), ['街道构图', '街道镜头提示词'].sort());
        assert.deepEqual(exported.assets, sourceAssets.filter(asset => asset.title !== '品牌旁白'));
        assert.equal(exported.files.length, 1);
        assert.equal(zip[exported.files[0].path].byteLength, exported.files[0].bytes);

        await js("showLibrary('/canvas')");
        await wait(searchValue('街道分镜'));
        await js('libraryTest.failCopy()');
        await click(button('创建画布副本'));
        await wait(searchValue('画布副本保存失败', 'body'));
        assert.deepEqual(await js('libraryTest.projects()'), [original], 'storage failure rolls back the new copy');
        await click(button('创建画布副本'));
        await wait(searchValue('街道分镜（副本）'));
        await wait(searchValue('画布副本已保存', 'body'));
        const [copy, originalAfter] = await js('libraryTest.projects()');
        assert.deepEqual(originalAfter, original);
        assert.notEqual(copy.id, original.id);
        assert.equal(copy.title, '街道分镜（副本）');
        assert.deepEqual(copy.connections, original.connections);
        assert.deepEqual(copy.viewport, original.viewport);
        assert.deepEqual(copy.nodes.map(node => node.id), original.nodes.map(node => node.id));
        assert.equal(copy.nodes[1].metadata.status, 'success');
        assert.deepEqual(copy.nodes[1].metadata.images[0], original.nodes[1].metadata.images[0]);
        assert.equal(copy.nodes[1].metadata.groupId, 'group');
        assert.equal(copy.nodes[1].metadata.images[1].status, 'idle');
        assert.equal(copy.nodes[1].metadata.images[1].imageTaskId, undefined);
        assert.equal(copy.nodes[1].metadata.imageTaskId, undefined);
        assert.deepEqual(copy.nodes[2], original.nodes[2], 'model, node references and original attachment stay usable');
        assert.deepEqual(copy.nodes[3].metadata, { status: 'idle' }, 'draft does not inherit a recovery record');
        await wait(`(async () => (await libraryTest.saved()).projects?.projects.some(project => project.id === ${quote(copy.id)}))()`);

        await win.loadURL(process.argv[2]);
        await wait('window.libraryTest?.folders().some(folder => folder.name === "分镜参考")');
        assert.deepEqual(await js('libraryTest.projects().map(({id,title}) => [id,title])'), [[copy.id, copy.title], [original.id, original.title]]);
        assert.equal((await js('libraryTest.projects()'))[1].nodes[3].metadata.videoTaskId, 'original-receipt');
        await select('按文件夹筛选', '分镜参考');
        await wait(searchValue('街道构图'));
        assert.equal(await js(searchValue('品牌旁白')), false);
        await js('showAssetPicker()');
        await select('按文件夹筛选', '分镜参考', '.ant-modal ');
        await wait('document.querySelector(".ant-modal")?.innerText.includes("品牌旁白") === false');
        await click('[...document.querySelectorAll(".ant-modal button")].find(el => el.textContent.includes("街道构图"))');
        await wait('document.querySelector("#inserted-asset")?.textContent === "街道构图"');

        await js('libraryTheme(true)');
        await wait('document.documentElement.classList.contains("dark") && !document.querySelector(".ant-modal")');
        win.setContentSize(790, 710);
        await wait('innerWidth === 790');
        await click(button('文件夹操作'));
        await click('[...document.querySelectorAll("[role=menuitem]")].find(el => el.textContent.trim() === "重命名文件夹")');
        await enter('#asset-folder-name', '外景分镜');
        await confirm('保存');
        await wait('libraryTest.folders()[0]?.name === "外景分镜" && !document.querySelector(".ant-modal")');
        if (process.env.CANVAS_LIBRARY_SCREENSHOT) {
            win.showInactive();
            await writeFile(process.env.CANVAS_LIBRARY_SCREENSHOT, (await win.webContents.capturePage()).toPNG());
        }
        await click(button('文件夹操作'));
        await click('[...document.querySelectorAll("[role=menuitem]")].find(el => el.textContent.trim() === "删除文件夹")');
        await confirm('删除', '.ant-modal-confirm');
        await wait('libraryTest.folders().length === 0 && Object.keys(libraryTest.assignments()).length === 0');
        const assetsAfter = await js('libraryTest.assets()');
        assert.deepEqual(assetsAfter.map(({ id, title, kind }) => [id, title, kind]), sourceAssets.map(({ id, title, kind }) => [id, title, kind]));
        await js("showLibrary('/canvas')");
        await wait(searchValue(copy.title));
        await click(`[...document.querySelectorAll('article h2')].find(el => el.textContent === ${quote(copy.title)})?.closest('button')`);
        await wait("document.querySelector('[data-node-id=image] img')?.naturalWidth === 48");
        await wait("document.querySelector('[data-node-id=video]')?.innerText.includes('空视频节点')");
        await wait("Boolean(document.querySelector('[data-canvas-bottom-toolbar]'))");
        assert.equal((await js('libraryTest.projects()')).find(project => project.id === original.id).nodes[3].metadata.videoTaskId, 'original-receipt');
        await js("showLibrary('/canvas')");
        await wait(searchValue(copy.title));
        win.setContentSize(1220, 820);
        const example = await js("libraryTest.openUpscaleExample()");
        await js("showLibrary('/canvas/" + example + "')");
        await wait("document.querySelector('[data-node-id=upscale-input] img')?.naturalWidth === 48");
        await click('document.querySelector("[data-node-id=upscale-input]")', true);
        // Floating toolbar coordinates settle after selection. Open by the
        // intended accessible button, then verify a native click on the footer.
        await click(button('AI 超分'));
        const panel = 'document.querySelector("[data-creator-panel=superResolution]")';
        await wait(panel + '?.querySelector("[data-upscale-target]")?.innerText === "144 × 72"');
        await click(button('8K', panel));
        await wait(panel + '?.querySelector("[data-upscale-target]")?.innerText === "7680 × 3840"');
        await wait(panel + '?.querySelector("footer button")?.innerText.includes("开始 8K 超分")');
        await wait(button('超精细', panel) + '?.getAttribute("aria-checked")==="true"');
        await click(button('标准', panel));
        await wait(button('标准', panel) + '?.getAttribute("aria-checked")==="true"');
        await click(button('图文线稿', panel));
        await wait('!('+button('超精细', panel)+')');
        await click(button('丰富纹理', panel));
        await wait(panel + '?.innerText.includes("织物")');
        await click(button('超精细', panel));
        await click(button('生图模型增强', panel));
        await wait(button('超精细', panel) + '?.getAttribute("aria-checked")==="true"');
        await wait(panel + '?.querySelector("[aria-label=超分细节要求]")?.offsetWidth');
        await wait(button('丰富纹理', panel) + '?.getAttribute("aria-checked")==="true"');
        await wait(panel + '?.querySelector("[data-upscale-target]")?.innerText === "7680 × 3840"');
        win.setContentSize(900, 670);
        await wait('innerWidth===900');
        await wait(`(()=>{
            const p=${panel}, rect=p?.getBoundingClientRect(), b=p?.querySelector("footer button"), target=b?.getBoundingClientRect();
            const surface=document.querySelector("[data-canvas-surface]").getBoundingClientRect();
            const dock=document.querySelector("[data-canvas-bottom-toolbar]").getBoundingClientRect();
            return rect && target && rect.left>=surface.left && rect.right<=surface.right && rect.top>=surface.top && rect.bottom<=dock.top &&
                 b.innerText.includes("计费") && b.contains(document.elementFromPoint(target.x+target.width/2,target.y+target.height/2));
        })()`, 'upscale button above the bottom toolbar after resizing');
        await click(button('本地超分 · 免费', panel));
        await click(button('4×', panel));
        await wait(panel+'.querySelector("footer button")?.innerText.includes("4×")');
        // The popover repositions after the method switch and the window resize.
        // Require the same visible hit target on successive rendered frames.
        await wait(`(async()=>{
            const button=${panel}?.querySelector("footer button");
            if (!button || button.disabled) return false;
            const before=button.getBoundingClientRect();
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
            const after=button.getBoundingClientRect();
            return before.x===after.x && before.y===after.y &&
                button.contains(document.elementFromPoint(after.x+after.width/2,after.y+after.height/2));
        })()`, 'stable native upscale control');
        await click(panel+'.querySelector("footer button")', true);
        await wait(`(()=>{const p=libraryTest.projects().find(p=>p.id===${quote(example)});
            return p.nodes.length===3 && p.connections.length===2 && p.nodes.some(n=>n.metadata?.naturalWidth===192 && n.metadata.naturalHeight===96 && n.metadata.status==="success")})()`,
            'connected local 4x result from a native click');
        console.log('UPSCALE_TOOLBAR_OK: real canvas, panel above dock, live resize, native mouse, linked 4x result');
        console.log('WORKSPACE_LIBRARY_OK: old records, folder persistence, batch move and ZIP, picker, opening the independent copy and original task receipts');
        app.exit(0);
    } catch (error) {
        console.error(error);
        app.exit(1);
    }
});
