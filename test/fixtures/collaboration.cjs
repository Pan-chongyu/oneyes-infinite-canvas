const { app, BrowserWindow, protocol, net, ipcMain } = require('electron');
const { join, resolve } = require('node:path');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createCollaboration } = require('../../desktop/collaboration.cjs');
const { createVault } = require('../../desktop/vault.cjs');
const { route } = require('../../desktop/protocol.cjs');
const trace = value => require('node:fs').appendFileSync(join(process.env.CANVAS_COLLABORATION_TEST_ROOT, 'trace.log'), value + '\n');
trace('entry'); process.on('exit', code => trace('exit ' + code)); app.on('will-quit', () => trace('will-quit'));
app.setPath('userData', join(process.env.CANVAS_COLLABORATION_TEST_ROOT, 'profile'));
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
app.whenReady().then(async () => {
    trace('ready');
    const directory = await fs.mkdtemp(join(tmpdir(), 'canvas-collab-ui-'));
    const services = new Map(), windows = [];
    const attachmentHash = createHash('sha256').update('original-file-bytes-peer').digest('hex');
    let releaseAttachment;
    const js = (win, code) => win.webContents.executeJavaScript(code).catch(error => {
        const consoleOutput = require('node:fs').readFileSync(join(process.env.CANVAS_COLLABORATION_TEST_ROOT, 'trace.log'), 'utf8');
        throw Error('Renderer expression failed: ' + code + '\n' + consoleOutput.split('\n').slice(-12).join('\n'), { cause: error });
    });
    const wait = async (win, code) => {
        const until = Date.now() + 15000;
        while (!await js(win, code)) {
            if (Date.now() > until) throw Error('协作界面等待失败: ' + code + ' ' + await js(win, 'JSON.stringify((({status,role,members,pending})=>({status,role,members,pending}))(collabTest.room()))'));
            await new Promise(resolve => setTimeout(resolve, 25));
        }
    };
    ipcMain.handle('collaboration:call', (event, op, args) => services.get(event.sender.id).call(op, args));
    const make = async () => {
        trace('make-window');
        const win = new BrowserWindow({ width: 1000, height: 720, show: false, webPreferences: { preload: resolve('desktop/preload.cjs'), partition: 'collaboration-' + windows.length, contextIsolation: true, sandbox: true, backgroundThrottling: false } });
        windows.push(win);
        win.webContents.on('console-message', event => { if (event.level === 'error') trace('renderer ' + event.message); });
        win.webContents.on('render-process-gone', (_event, details) => trace('renderer-gone ' + JSON.stringify(details)));
        const deviceDir = join(directory, 'device-' + win.webContents.id);
        const service = createCollaboration({ directory: deviceDir, vault: createVault(deviceDir, 'collaboration-rooms'), profileVault: createVault(deviceDir, 'collaboration-profile'), address: '127.0.0.1', changed: value => { if (!win.isDestroyed()) win.webContents.send('collaboration:event', value); } });
        services.set(win.webContents.id, service);
        win.webContents.session.protocol.handle('oneyes-canvas', async request => {
            if (!request.url.startsWith('oneyes-canvas://app/collaboration/')) return net.fetch(route(request.url, process.env.CANVAS_COLLABORATION_TEST_ROOT).file);
            if (request.method === 'PUT' && new URL(request.url).pathname.endsWith('/' + attachmentHash)) {
                await new Promise(resolve => { releaseAttachment = resolve; });
            }
            return service.request(request);
        });
        await win.loadURL('oneyes-canvas://app/'); trace('loaded'); await wait(win, '!!window.collabTest'); trace('test-ready'); return win;
    };
    try {
        const a = await make(), b = await make();
        trace('phase initial');
        if (process.env.CANVAS_COLLABORATION_SCREENSHOT) {
            a.showInactive();
            await js(a, 'document.querySelector("button").click()'); await wait(a, '!!document.querySelector(".ant-modal")');
            for (const dark of [false, true]) {
                await js(a, `collabTest.theme(${dark});new Promise(resolve=>setTimeout(resolve,300))`);
                await fs.writeFile(process.env.CANVAS_COLLABORATION_SCREENSHOT.replace('.png', dark ? '-dark.png' : '-light.png'), (await a.webContents.capturePage()).toPNG());
            }
            await js(a, 'document.querySelector(".ant-modal-close").click()');
        }
        await js(a, 'collabTest.account("小林");collabTest.host()'); await wait(a, '!!collabTest.room().invite');
        const invite = await js(a, 'collabTest.room().invite');
        await js(b, `collabTest.account("小周");collabTest.join(${JSON.stringify(invite)})`);
        await wait(b, 'collabTest.room().status === "online" && collabTest.state().nodes.some(n=>n.id==="text")');
        await wait(b, 'document.querySelector("[data-collaboration-status=online]")?.textContent.includes("2人")');
        assert.equal(await js(b, 'collabTest.originalProjects().length'), 2, 'joining preserves the original canvas');
        await wait(b, 'collabTest.room().peers.some(peer=>peer.name==="小林") && document.querySelector("[data-collaboration-member]")');
        await js(b, 'collabTest.rename("阿周")'); await wait(a, 'collabTest.room().peers.some(peer=>peer.name==="阿周")');
        trace('phase third-member');
        const c = await make();
        const thirdInvite = await js(a, 'collabTest.room().invite');
        assert.notEqual(thirdInvite, invite, 'each new member gets a fresh invitation');
        await js(c, `collabTest.account("小林");collabTest.join(${JSON.stringify(thirdInvite)})`);
        await wait(b, 'collabTest.room().members===3 && collabTest.room().peers.filter(peer=>peer.name==="小林").length===2');
        await js(a, 'collabTest.selected(["text"]);collabTest.action("move")');
        await js(c, 'collabTest.selected(["text"]);collabTest.action("edit")');
        await wait(b, 'document.querySelectorAll("[data-collaboration-node-label=text]").length===2 && Array.from(document.querySelectorAll("[data-collaboration-node-label=text]")).some(label=>label.textContent.includes("编辑中"))');
        const labels = await js(b, 'Array.from(document.querySelectorAll("[data-collaboration-node-label=text]")).map(label=>({name:label.textContent,color:label.style.color}))');
        trace('phase labels');
        assert.equal(new Set(labels.map(label=>label.name)).size,2,'same-name users have distinct labels');
        assert.equal(new Set(labels.map(label=>label.color)).size,2,'simultaneous operators have distinct colors');
        assert.equal(await js(b, 'document.body.textContent.includes("private@example.invalid")'),false,'email is never a collaboration identity');
        await js(b, 'collabTest.viewport({x:-500,y:-500,k:0.5});document.querySelector("[data-collaboration-member="+CSS.escape(collabTest.room().peers.find(peer=>peer.role==="host").id)+"]").click()');
        await wait(b, 'collabTest.view().x!==-500 && collabTest.view().k===0.5');
        trace('phase third-leave');
        const memberC = (await js(c, 'collabTest.room().self')).id;
        await js(c, 'collabTest.save()');
        await services.get(c.webContents.id).close();
        await wait(b, 'collabTest.room().members===2 && document.querySelectorAll("[data-collaboration-node-label=text]").length===1');
        await js(a, 'collabTest.selected([]);collabTest.action(null)'); await js(b, 'collabTest.viewport({x:0,y:0,k:1})');
        trace('phase edits');
        await Promise.all([js(a, 'collabTest.modify("text",{position:{x:250,y:180}})'), js(b, 'collabTest.modify("text",{title:"协作者标题"})')]);
        await wait(a, 'collabTest.state().nodes[0].title === "协作者标题"');
        await wait(b, 'collabTest.state().nodes[0].position.x===250');
        await js(a, 'collabTest.undo()');
        await wait(b, 'collabTest.state().nodes[0].position.x===100');
        assert.equal(await js(a, 'collabTest.state().nodes[0].title'), '协作者标题');
        await js(a, 'collabTest.redo();collabTest.add();collabTest.connect()');
        await wait(b, 'collabTest.state().connections.length === 1 && collabTest.state().nodes.length === 2');
        trace('phase native-drag');
        // Leave the pointer held: peers must see intermediate geometry, not only the final mouseup.
        const bounds=await js(a,'(()=>{const r=document.querySelector("[data-node-id=text] > .border-2").getBoundingClientRect();return {x:Math.round(r.x+40),y:Math.round(r.y+40)}})()');
        a.webContents.sendInputEvent({type:'mouseMove',...bounds});a.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...bounds});
        for(const dx of [20,60]){a.webContents.sendInputEvent({type:'mouseMove',x:bounds.x+dx,y:bounds.y+10});await wait(b,`collabTest.state().nodes.find(n=>n.id==="text").position.x===${250+dx}`);}
        a.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:bounds.x+60,y:bounds.y+10});await wait(a,'collabTest.interaction()===null');await js(a,'collabTest.undo()');await wait(b,'collabTest.state().nodes.find(n=>n.id==="text").position.x===250');await js(a,'collabTest.redo()');await wait(b,'collabTest.state().nodes.find(n=>n.id==="text").position.x===310');
        const resize=await js(a,'(()=>{const r=document.querySelector("[data-node-id=text] > .border-2").getBoundingClientRect();return {x:Math.round(r.right),y:Math.round(r.bottom)}})()');
        trace('phase native-resize');
        a.webContents.sendInputEvent({type:'mouseMove',...resize});a.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...resize});a.webContents.sendInputEvent({type:'mouseMove',x:resize.x+50,y:resize.y+30});
        await wait(b,'collabTest.state().nodes.find(n=>n.id==="text").width===350 && collabTest.state().nodes.find(n=>n.id==="text").height===200');
        a.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:resize.x+50,y:resize.y+30});
        await js(a,'document.querySelector("[data-node-id=text] > .border-2").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');await wait(a,'!!document.querySelector("[data-node-id=text] textarea")');
        trace('phase native-typing');
        await js(a,'(()=>{const field=document.querySelector("[data-node-id=text] textarea");Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,"实时协作，尚未结束输入🎬");field.dispatchEvent(new Event("input",{bubbles:true}));})()');
        await wait(b,'collabTest.state().nodes.find(n=>n.id==="text").metadata.content==="实时协作，尚未结束输入🎬"');assert.equal(await js(a,'!!document.querySelector("[data-node-id=text] textarea")'),true,'text is shared before the editor loses focus');
        await js(a,'document.querySelector("[data-node-id=text] textarea").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
        const handle=await js(a,'(()=>{const r=Array.from(document.querySelectorAll("[data-node-id=text] > .cursor-crosshair")).at(-1).getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');
        trace('phase native-connect');
        a.webContents.sendInputEvent({type:'mouseMove',...handle});a.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...handle});a.webContents.sendInputEvent({type:'mouseMove',x:800,y:400});
        await wait(b,'!!document.querySelector("[data-collaboration-connection] path")');assert.equal(await js(b,'collabTest.state().connections.length'),1,'unfinished connection is only a preview');
        a.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:800,y:400});await wait(b,'!document.querySelector("[data-collaboration-connection]")');
        await js(a,'collabTest.viewport({x:40,y:30,k:0.5});collabTest.selected(["text"]);collabTest.action("move")');await js(b,'collabTest.viewport({x:5,y:10,k:2})');
        await js(a,'(()=>{const canvas=document.querySelector("[data-canvas-surface]"),r=canvas.getBoundingClientRect();canvas.dispatchEvent(new PointerEvent("pointermove",{clientX:r.left+100,clientY:r.top+90,bubbles:true}));})()');
        await wait(b,'collabTest.room().peers.some(peer=>peer.cursor?.x===120&&peer.cursor?.y===120&&peer.action==="move") && !!document.querySelector("[data-collaboration-selection=text]")');
        assert.equal(await js(b,'document.querySelector("[data-collaboration-cursor]").style.transform'),'translate(120px, 120px) scale(0.5)','cursor maps to world coordinates and stays a constant screen size');
        await wait(b, 'document.querySelector("[data-collaboration-node-label=text]")?.textContent.includes("小林") && document.querySelector("[data-collaboration-node-label=text]")?.textContent.includes("移动中")');
        if(process.env.CANVAS_COLLABORATION_SCREENSHOT){b.showInactive();b.webContents.invalidate();await js(b,'collabTest.theme(true);collabTest.viewport({x:0,y:0,k:1});new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');await fs.writeFile(process.env.CANVAS_COLLABORATION_SCREENSHOT.replace('.png','-live.png'),(await b.webContents.capturePage()).toPNG());}
        await js(a,'window.dispatchEvent(new Event("blur"))');await wait(b,'collabTest.room().peers.every(peer=>!peer.cursor&&!peer.selected.length)');
        await js(a,'collabTest.action(null);collabTest.viewport({x:0,y:0,k:1})');await js(b,'collabTest.viewport({x:0,y:0,k:1})');
        await js(a, 'collabTest.media()');
        trace('phase media');
        await wait(b, 'collabTest.state().nodes.find(n=>n.id==="image")?.metadata?.content?.startsWith("blob:") && !collabTest.room().syncing');
        assert.deepEqual(await js(b, 'collabTest.bytes()'), await js(a, 'collabTest.bytes()'));
        assert.equal(await js(b, 'document.querySelector("img").naturalWidth'), 17);
        await js(b, 'collabTest.save()');
        const beforeRestart = await js(b, 'collabTest.state().id');
        await services.get(b.webContents.id).close();
        await js(a, 'collabTest.modify("text",{title:"重连保留的共享标题"})');
        await b.webContents.reload();
        await wait(b, '!!window.collabTest && collabTest.room().status==="online" && collabTest.state().nodes.find(n=>n.id==="text")?.title==="重连保留的共享标题" && document.querySelector("img")?.naturalWidth===17');
        assert.equal(await js(b, 'collabTest.state().id'), beforeRestart, 'automatically resume the same replica instead of importing another project');
        assert.equal(await js(b,'collabTest.room().self.name'),'阿周','encrypted nickname survives reload');
        assert.equal(await js(b, 'collabTest.originalProjects().length'), 2);
        await js(b, 'window.dispatchEvent(new Event("offline"))');
        await wait(b, 'collabTest.room().status==="reconnecting" && !!document.querySelector("[data-collaboration-status=reconnecting]")');
        await js(b, 'collabTest.modify("text",{title:"断网时编辑后自动合并"})');
        if (process.env.CANVAS_COLLABORATION_SCREENSHOT) {
            b.showInactive(); await js(b, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            await fs.writeFile(process.env.CANVAS_COLLABORATION_SCREENSHOT.replace('.png', '-reconnecting.png'), (await b.webContents.capturePage()).toPNG());
        }
        await js(b, 'window.dispatchEvent(new Event("online"))');
        await wait(b, 'collabTest.room().status==="online" && !!document.querySelector("[data-collaboration-status=online]")');
        await wait(a, 'collabTest.state().nodes.find(n=>n.id==="text").title==="断网时编辑后自动合并"');
        assert.deepEqual(await js(b, 'collabTest.bytes()'), await js(a, 'collabTest.bytes()'));
        trace('phase owner-away');
        await c.webContents.reload();
        await wait(c, '!!window.collabTest && collabTest.room().members===3 && document.querySelector("img")?.naturalWidth===17');
        await js(a, 'collabTest.save()');
        await services.get(a.webContents.id).close();
        await wait(b, 'collabTest.room().status==="online" && collabTest.room().members===2 && collabTest.room().roster.some(member=>member.role==="host"&&!member.online)');
        await js(b, 'document.querySelector("[data-collaboration-status=online]").click()');
        await wait(b, 'document.querySelector("[aria-label=房间成员]")?.textContent.includes("房主 · 离线")');
        assert.equal(await js(b, 'document.querySelectorAll("button[aria-label^=移除]").length'), 0);
        if (process.env.CANVAS_COLLABORATION_SCREENSHOT) {
            b.showInactive();
            await js(b, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            await wait(b, 'document.querySelector(".ant-modal")?.getAnimations({subtree:true}).every(item=>item.playState!=="running")');
            await fs.writeFile(process.env.CANVAS_COLLABORATION_SCREENSHOT.replace('.png', '-owner-away.png'), (await b.webContents.capturePage()).toPNG());
        }
        await js(b, 'document.querySelector(".ant-modal-close").click()');
        const replica = await js(b, 'collabTest.state().id'), roomId = await js(b, 'collabTest.room().roomId');
        const original = await js(b, 'collabTest.originalProjects().find(p=>p.id!==collabTest.state().id).id');
        await js(b, `collabTest.open(${JSON.stringify(original)})`);
        await wait(b, 'collabTest.room().status === "offline" && collabTest.state().nodes.length === 1');
        assert.equal(await js(b, 'collabTest.state().nodes[0].title'), '共创文字', 'opening the original canvas does not import the collaboration snapshot');
        await js(c, 'collabTest.modify("text",{title:"房主离线也能同步"});collabTest.media("-peer")');
        await js(b, `collabTest.open(${JSON.stringify(replica)})`);
        await wait(b, 'collabTest.room().status==="online" && collabTest.state().nodes.some(node=>node.title==="房主离线也能同步") && document.querySelector("[data-node-id=image-peer] img")?.naturalWidth===17');
        await wait(b, 'collabTest.room().assetsPending && !collabTest.room().syncing && document.querySelector("[data-collaboration-status=online]")?.textContent.includes("素材待同步")');
        assert.equal(typeof releaseAttachment, 'function');
        releaseAttachment();
        await wait(b, 'collabTest.bytes("-peer").then(result=>result.file==="original-file-bytes-peer" && !collabTest.room().syncing && !collabTest.room().assetsPending)');
        assert.equal(await js(b, 'collabTest.room().roomId'), roomId, 'same project after navigating back');
        assert.deepEqual(await js(b, 'collabTest.bytes("-peer")'), await js(c, 'collabTest.bytes("-peer")'));
        assert.equal(await js(b, 'collabTest.state().nodes.find(n=>n.id==="image").metadata.imageTaskId'), undefined);
        await js(b, 'collabTest.modify("extra",{title:"成员双向修改"})');
        await wait(c, 'collabTest.state().nodes.some(node=>node.title==="成员双向修改")');

        trace('phase owner-remove');
        await a.webContents.reload();
        await wait(a, `!!window.collabTest && collabTest.room().roomId===${JSON.stringify(roomId)} && collabTest.room().members===3 && collabTest.state().nodes.some(node=>node.title==="成员双向修改")`);
        await wait(a, '!!document.querySelector("[data-collaboration-status=online],[data-collaboration-status=syncing]")');
        await js(a, 'document.querySelector("[data-collaboration-status=online],[data-collaboration-status=syncing]").click()');
        const remove = `document.querySelector('[data-collaboration-member-detail="${memberC}"] button[aria-label^="移除"]')`;
        await wait(a, `Boolean(${remove})`);
        if (process.env.CANVAS_COLLABORATION_SCREENSHOT) {
            a.showInactive();
            await js(a, 'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
            await wait(a, 'document.querySelector(".ant-modal")?.getAnimations({subtree:true}).every(item=>item.playState!=="running")');
            await fs.writeFile(process.env.CANVAS_COLLABORATION_SCREENSHOT.replace('.png', '-members.png'), (await a.webContents.capturePage()).toPNG());
        }
        await js(a, `(${remove}).click()`);
        await wait(a, 'document.querySelector(".ant-modal-confirm")?.textContent.includes("已经同步到本机")');
        await js(a, 'document.querySelector(".ant-modal-confirm .ant-btn-primary").click()');
        await wait(c, 'collabTest.room().status==="revoked" && !!document.querySelector("[data-collaboration-status=revoked]") && !collabTest.room().peers.length');
        await wait(b, `collabTest.room().members===2 && !collabTest.room().roster.some(member=>member.id===${JSON.stringify(memberC)})`);
        await js(b, 'collabTest.modify("text",{title:"权限撤销后的新内容"})');
        await wait(a, 'collabTest.state().nodes.some(node=>node.title==="权限撤销后的新内容")');
        await js(c, 'collabTest.save()'); await c.webContents.reload();
        await wait(c, '!!window.collabTest && collabTest.room().status==="revoked" && document.querySelector("[data-node-id=image-peer] img")?.naturalWidth===17');
        assert.equal(await js(c, 'collabTest.state().nodes.find(node=>node.id==="text").title'), '房主离线也能同步');
        await fs.writeFile(join(process.env.CANVAS_COLLABORATION_TEST_ROOT, 'collaboration-result.json'), JSON.stringify({ passed: true }));
        console.log('COLLABORATION_UI_OK: live status, held editing, local undo, persistent rooms, owner-offline edits and original media, member removal and retained local replicas');
    } catch (error) { trace('phase failure ' + error.stack); throw error; }
    finally { trace('phase cleanup'); releaseAttachment?.(); windows.forEach(win => win.destroy()); await Promise.allSettled([...services.values()].map(service => service.close())); await fs.rm(directory, { recursive: true, force: true }); }
}).then(() => app.exit(0)).catch(error => { trace('error ' + error.stack); console.error(error); app.exit(1); });
