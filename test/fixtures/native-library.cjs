const { app, BrowserWindow, ipcMain, net, protocol, session } = require('electron');
const assert = require('node:assert/strict');
const { readFile, writeFile, readdir } = require('node:fs/promises');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { unzipSync, strFromU8 } = require('../../web/node_modules/fflate');
const { route } = require('../../desktop/protocol.cjs');
const { createWorkspace, flushWorkspace } = require('../../desktop/workspace.cjs');
const { createMediaTools } = require('../../desktop/media-tools.cjs');
const { createArchives } = require('../../desktop/archives.cjs');
const root = process.env.CANVAS_WORKSPACE_LIBRARY_TEST_ROOT;
const phase = process.env.CANVAS_NATIVE_PHASE;
const profile = join(root, 'native-profile');
const directory = join(profile, 'canvas-library');
app.setPath('userData', profile);
app.disableHardwareAcceleration();
// Keep the process alive while the worker closes and the phase receipt is flushed.
app.on('window-all-closed', () => {});
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

app.whenReady().then(async () => {
    if (phase === 'corrupt') {
        const db = new DatabaseSync(join(directory, 'library.sqlite'), { readOnly: true });
        const { file } = db.prepare("SELECT file FROM originals WHERE store='media' AND key='file:replaced'").get();
        db.close();
        await writeFile(join(directory, 'originals', file), 'bad');
    }
    const native = phase !== 'legacy';
    const library = native && createWorkspace(directory);
    const calls = [];
    const archiveCalls = [];
    const archives = native && createArchives({ directory: profile, workspace: library, saveDialog: async () => join(root, 'migrated.zip') });
    ipcMain.handle('archive:call', (_, op, args) => { archiveCalls.push(op); return archives.call(op, args); });
    const media = native && createMediaTools({
        original: library.original,
        directory: profile, binaries: join(__dirname, '../../desktop/media-bin'),
        changed: state => win.webContents.send('media:state', state),
    });
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, respond) => respond({ cancel: true }));
    protocol.handle('oneyes-canvas', request => {
        if (request.url.startsWith('oneyes-canvas://app/workspace/')) return library.request(request);
        if (request.url.startsWith('oneyes-canvas://app/archives/')) return archives.request(request);
        if (request.url.startsWith('oneyes-canvas://app/media-tools/')) return media.request(request);
        if (new URL(request.url).pathname === '/plugins/index.json') return Response.json([]);
        return net.fetch(route(request.url, root).file);
    });
    const win = new BrowserWindow({ width: 1180, height: 900, show: false, webPreferences: {
        backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false,
        ...(native ? { preload: join(__dirname, '../../desktop/preload.cjs'), additionalArguments: ['--oneyes-workspace', '--oneyes-archives'] } : {}),
    } });
    ipcMain.handle('media:create', (event, operation, count, options) => {
        assert.equal(event.sender, win.webContents);
        calls.push([operation, count]);
        return media.create(operation, count, options);
    });
    ipcMain.handle('media:source', (_, id, index, ref) => media.source(id, index, ref));
    ipcMain.handle('media:start', async (_, id) => {
        try { return { data: await media.start(id) }; }
        catch { return { error: 'local error' }; }
    });
    ipcMain.handle('media:release', (_, id) => media.release(id));
    const changes = [];
    const previewCalls = [];
    ipcMain.handle('workspace:call', async (event, operation, input) => {
        assert.equal(event.sender, win.webContents);
        assert.equal(event.senderFrame, win.webContents.mainFrame);
        if (operation === 'inspectImage' || input?.key === 'image:isolated-preview') previewCalls.push(operation);
        const result = await library.call(operation, input);
        if (operation === 'commit') changes.push(result.changed);
        return result;
    });
    win.webContents.on('console-message', details => { if (details.level >= 3) console.error(details.message); });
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

    try {
        await win.loadURL('oneyes-canvas://app/');
        await wait('window.libraryTest && window.showLibrary && libraryTest.hydrated()', 'project hydration');
        if (!native) {
            await js('libraryTest.seedLegacyFiles()');
            assert.equal((await js('libraryTest.projects()')).length, 2);
            const meta = await js('libraryTest.imageInfo()');
            await writeFile(join(root, 'image.json'), JSON.stringify(meta));
            console.log('LIBRARY_LEGACY_OK');
            return;
        }
        const projects = await js('libraryTest.projects()');
        const meta = JSON.parse(await readFile(join(root, 'image.json'), 'utf8'));
        assert.deepEqual(meta.slice(0, 2), [48, 24]);
        assert.equal(projects.length, 2);
        assert.equal(projects[1].nodes[1].metadata.images[1].imageTaskId, 'original-batch-job');
        assert.equal(projects[1].nodes[2].metadata.composerContent, '参考 @[node:image]');
        assert.equal(projects[1].nodes[3].metadata.videoTaskId, 'original-receipt');
        assert.deepEqual(projects[1].connections, [{ id: 'link', fromNodeId: 'image', toNodeId: 'config' }]);
        assert.deepEqual(await js('libraryTest.imageInfo()'), meta);
        assert.equal(await js('(async () => (await libraryTest.saved()).projects.projects[0].title)()'), '第二张画布');
        if (phase === 'migrate') {
            await js('libraryTest.flush()');
            await js('libraryTest.changeFirst()');
            assert.deepEqual(changes, [2, 1]);
            assert.equal(await js('libraryTest.verifyOriginal(' + JSON.stringify(meta[4]) + ')'), true);
            assert.deepEqual(await js('libraryTest.imageInfo()'), meta);
            previewCalls.length = 0;
            assert.deepEqual(await js('libraryTest.previewRoundTrip()'), [960, 480, 768, 384, 'image/webp']);
            assert.ok(previewCalls.includes('inspectImage') && previewCalls.includes('previewImage'));
            assert.ok(!previewCalls.includes('read'), 'native preview must not read the full original back into the renderer');
            previewCalls.length = 0;
            const edits = await js('libraryTest.editRoundTrip()');
            assert.deepEqual(edits.results.map(v => v.slice(0, 2)), [[9,5],[4,6],[13,6],[4,5],[13,5]]);
            assert.ok(edits.results.every(v => v[2] === 127 || v[2] === 128));
            assert.deepEqual(edits.order, [[0,0],[0,1],[1,0],[1,1]]);
            assert.deepEqual(edits.names, [['reference-1.webp','image/webp',17,11],['reference-2.webp','image/webp',3,2],['reference-1.png','image/png',17,11]]);
            assert.ok(edits.cancelled);
            assert.ok(previewCalls.includes('editImage') && !previewCalls.includes('read') && !previewCalls.includes('inspectImage'), JSON.stringify(previewCalls));
            console.log('DESKTOP_NATIVE_EDIT_AND_REFERENCES_OK');
            const guided = await js('libraryTest.enhancePhoto("guided")');
            assert.deepEqual([guided.width, guided.height, guided.type], [430, 74, 'image/png']);
            assert.ok(guided.stages.includes('正在编码无损 PNG'), JSON.stringify(guided));
            assert.equal(await js('libraryTest.enhancePhoto("mismatch")'), 'mismatch');
            assert.equal(await js('libraryTest.enhancePhoto("cancel")'), 'cancelled');
            assert.deepEqual(calls, [['imageSuperResolution', 2], ['imageSuperResolution', 2]]);
            assert.deepEqual(await readdir(join(profile, 'media-work')), []);
            console.log('DESKTOP_PHOTO_NATIVE_GUIDE_MISMATCH_AND_CANCELLATION_OK');
            previewCalls.length = 0;
            assert.deepEqual(await js('libraryTest.studio()'), [
                ['board',219,193], ['compose',171,81], ['color',171,81], ['cutout',171,81],
            ]);
            assert.equal(calls.filter(item => item[0] === 'studioImage').length, 4);
            assert.ok(!previewCalls.includes('read'), 'studio should not fetch project originals through the renderer');
            console.log('DESKTOP_STUDIO_DIRECT_ORIGINAL_OK');
            await js('showLibrary("/storage")');
            const panel = 'document.querySelector("[data-desktop-library]")';
            await wait(panel + '?.querySelectorAll("button").length === 2', 'copy action');
            if (process.env.CANVAS_LIBRARY_CAPTURE) {
                await js('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))');
                const snapshot = await win.webContents.capturePage();
                await writeFile(process.env.CANVAS_LIBRARY_CAPTURE, snapshot.toPNG());
            }
            await js(panel + '.querySelectorAll("button")[1].click()');
            await wait(panel + '?.querySelectorAll("button").length === 1 && !' + panel + '.querySelector("button").disabled', 'copy complete');
            assert.equal((await library.call('stats')).files, 4);
            const file = join(root, 'migrated.zip');
            await js(panel + '.querySelector("button").click()');
            await wait(panel + '?.querySelector("[role=status]") && !' + panel + '.querySelector("button").disabled', 'export complete');
            assert.ok(archiveCalls.includes('save'));
            const zip = unzipSync(await readFile(file));
            const data = JSON.parse(strFromU8(zip['projects.json']));
            assert.equal(data.version, 3);
            const files = data.projects[1].files;
            assert.equal(files.length, 3);
            for (const f of files) {
                assert.equal(zip[f.path].length, f.bytes);
                if (f.storageKey === meta[4]) assert.equal(f.bytes, meta[2]);
                else assert.equal(strFromU8(zip[f.path]), 'synthetic-' + f.storageKey.split(':')[0]);
            }
            assert.equal(await js('libraryTest.importTestZip(' + JSON.stringify((await readFile(file)).toString('base64')) + ')'), 2);
            assert.ok(archiveCalls.includes('commit'));
            assert.deepEqual(await readdir(join(profile, 'archive-work')), []);
            await js('libraryTest.renameFirst()');
            await flushWorkspace(win);
            assert.equal(JSON.parse((await library.call('load')).documents[0]).title, '退出前最后修改');
            console.log('LIBRARY_MIGRATED_OK: ZIP includes reference-only media and exit waits for pending edits');
        } else {
            assert.equal(projects[0].title, '退出前最后修改');
            assert.deepEqual(await js('libraryTest.durable()'), projects);
            assert.deepEqual(await js('libraryTest.readMedia("audio:test")'), ['synthetic-audio', 'audio/wav']);
            if (phase === 'restore') {
                assert.deepEqual(await js('libraryTest.readMedia("video:test")'), ['synthetic-video', 'video/mp4']);
                await js('libraryTest.replace()');
                assert.deepEqual(await js('libraryTest.readMedia("file:replaced")'), ['new', 'application/octet-stream']);
                console.log('LIBRARY_RESTART_OK: native contents and unchanged legacy snapshot');
            } else {
                assert.equal(await js('libraryTest.readMedia("video:test")'), null);
                await assert.rejects(js('libraryTest.readMedia("file:replaced")'), /本机素材/);
                console.log('LIBRARY_CORRUPTION_OK: stale bytes rejected, deletions persist');
            }
        }
    } finally {
        win.destroy();
        if (archives) await archives.close();
        if (media) await media.close();
        if (library) await library.close();
    }
}).then(async () => {
    await writeFile(join(root, 'verified-' + phase + '.json'), JSON.stringify({ phase }));
    app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
