const { app, BrowserWindow, protocol, net, ipcMain, shell, dialog, nativeTheme, Tray, Menu, nativeImage, powerMonitor, clipboard } = require('electron');
const { readClipboard, writeClipboardImage } = require('./clipboard.cjs');
const { dirname, isAbsolute, join, resolve } = require('node:path');
const { createDiagnostics } = require('./diagnostics.cjs');
const { createVault } = require('./vault.cjs');
const { route, rendererReportsImage } = require('./protocol.cjs');
const { createRealtimeVoice } = require('./realtime-voice.cjs');
const { downloadImage } = require('./image-download.cjs');
const { createImageExport } = require('./image-export.cjs');
const { readReferenceSource } = require('./video-reference-source.cjs');
const { createMediaTools } = require('./media-tools.cjs');
const { requestWebdav } = require('./webdav.cjs');
const { createAccount } = require('./account.cjs');
const { createAgent } = require('./agent.cjs');
const { createNetwork } = require('./network.cjs');
const { createModelCatalog } = require('./models.cjs');
const { registerVideoCatalog } = require('./video-catalog.mjs');
const { createUpdater } = require('./updater.cjs');
const { createReleaseFetcher } = require('./release-fetch.cjs');
const { createNativeFetch } = require('./native-fetch.cjs');
const { updateTarget } = require('./update-platform.cjs');
const { prepareInstall } = require('./update-install.cjs');
const { windowChromeOptions, syncWindowTheme } = require('./window-chrome.cjs');
const { createEditorWindows } = require('./editor-windows.cjs');
const { createCollaboration } = require('./collaboration.cjs');
const { createTray, closeToTray } = require('./tray.cjs');
const { configurePermissions } = require('./permissions.cjs');
const { createImageTasks } = require('./image-tasks.cjs');
const { createWorkspace, flushWorkspace } = require('./workspace.cjs');
const { createArchives } = require('./archives.cjs');
const { createVideoTasks, probeVideo } = require('./video-tasks.cjs');
const { videoErrorText } = require('./video-errors.mjs');
protocol.registerSchemesAsPrivileged([{ scheme: 'oneyes-canvas', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
let window;
let tray, quitting = false;
function codexOpenMode(args) {
    return args.find(arg => /^--oneyes-codex-open=(current|new|recent)$/.test(arg))?.split('=')[1];
}
let pendingCodexOpen = codexOpenMode(process.argv);
let diagnostics = { report: async () => {}, recover: async () => {}, close: async () => {} };
const report = (component, stage, error) => { void diagnostics.report({ component, stage, error }); };
const smoke = process.argv.includes('--smoke-test');
if (smoke) app.setPath('userData', join(app.getPath('temp'), 'oneyes-canvas-smoke-' + process.pid));
if (!app.requestSingleInstanceLock()) app.quit();
else {
app.on('second-instance', (_event, args) => {
    if (quitting) return;
    const mode = codexOpenMode(args);
    if (mode) pendingCodexOpen = mode;
    if (window) {
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
        if (mode) window.webContents.send('agent:plugin-open');
    }
});
app.whenReady().then(async () => {
    const editors = createEditorWindows({ BrowserWindow, dialog, directory: __dirname, chrome: windowChromeOptions, report,
        theme: w => syncWindowTheme(w, nativeTheme, nativeTheme.shouldUseDarkColors ? 'dark' : 'light') });
    const root = resolve(__dirname, '../web/dist'), vault = createVault(app.getPath('userData'));
    // Native installation identity and encrypted queue are independent of account/API keys.
    try {
        const os = require('node:os');
        let machine = os.machine();
        if (process.platform === 'darwin') {
            const result = await require('node:util').promisify(require('node:child_process').execFile)('/usr/sbin/sysctl', ['-n', 'hw.optional.arm64']);
            if (result.stdout.trim() === '1') machine = 'arm64';
        }
        diagnostics = await createDiagnostics({ vault: createVault(app.getPath('userData'), 'diagnostics'), fetcher: (...args) => net.fetch(...args),
            enabled: app.isPackaged && !smoke,
            metadata: { version: app.getVersion(), platform: {win32:'windows',darwin:'macos',linux:'linux'}[process.platform],
                arch: /^(arm64|aarch64)$/i.test(machine) ? 'arm64' : 'x64', os_release: os.release().split(/[^\d.]/)[0], electron: process.versions.electron } });
    } catch { /* Preserve unreadable diagnostics without blocking startup. */ }
    process.on('uncaughtExceptionMonitor', error => report('app', 'crash', error));
    const saved = await vault.read(); // Refuse to overwrite an unreadable vault.
    const network = await createNetwork(createNativeFetch(net));
    const media = createMediaTools({ directory: app.getPath('userData'), binaries: app.isPackaged ? join(process.resourcesPath, 'media-bin') : join(__dirname, 'media-bin'),
        original: (ref, signal) => workspace.original(ref, signal),
        onError: (error, stage, operation) => { void diagnostics.report({ component: 'media', stage, operation, error }); },
        changed: state => { if (window && !window.isDestroyed()) window.webContents.send('media:state', state); } });
    network.configure(saved ? JSON.parse(saved).state?.config : {});
    const accountVault = createVault(app.getPath('userData'), 'account');
    const account = createAccount({ vault: accountVault, fetcher: network.fetch });
    // A cached account alone is insufficient to authorize a receipt after a restart.
    let receiptAccountId;
    const videoCredentials = async () => {
        const config = JSON.parse(await vault.read() || '{}').state?.config || {};
        const session = JSON.parse(await accountVault.read() || '{}');
        return (config.channels || []).filter(channel => !channel.oneYes || channel.oneYes.accountId === session.user?.id);
    };
    const videoTasks = createVideoTasks({ directory: app.getPath('userData'), vault: createVault(app.getPath('userData'), 'video-tasks'),
        fetcher: network.fetch, receiptFetcher: network.fetchSameOrigin, credentials: videoCredentials,
        receiptCredentials: async () => receiptAccountId
            ? (await videoCredentials()).filter(channel => channel.oneYes?.accountId === receiptAccountId) : [],
        probe: probeVideo(join(app.isPackaged ? join(process.resourcesPath, 'media-bin') : join(__dirname, 'media-bin'), 'ffprobe' + (process.platform === 'win32' ? '.exe' : ''))),
        report: (stage, error) => report('video', stage, error),
        changed: jobs => { if (window && !window.isDestroyed()) window.webContents.send('video-tasks:state', jobs); } });
    const workspace = createWorkspace(join(app.getPath('userData'), 'canvas-library'),
        app.isPackaged ? join(process.resourcesPath, 'media-bin') : join(__dirname, 'media-bin'), videoTasks.savedOriginal);
    const archives = createArchives({
        directory: app.getPath('userData'), workspace,
        async saveDialog(defaultPath) {
            const selected = await dialog.showSaveDialog(window, { defaultPath, filters: [{ name: 'ZIP', extensions: ['zip'] }] });
            return selected.canceled ? undefined : selected.filePath;
        },
    });
    // Avoid restoring a stale Windows shell location. Remember the user's
    // selection only in this process, never in the renderer or diagnostics.
    let imageExportFolder;
    const imageExport = createImageExport(async options => {
        if (process.platform === 'win32') {
            try { options.defaultPath = join(imageExportFolder || app.getPath('downloads'), options.defaultPath); }
            catch { /* Let the OS choose if Downloads is unavailable. */ }
        }
        const result = await dialog.showSaveDialog(window, options);
        if (!result.canceled && result.filePath) imageExportFolder = dirname(result.filePath);
        return result;
    });
    const imageTasks = createImageTasks({
        directory: app.getPath('userData'),
        binaries: app.isPackaged ? join(process.resourcesPath, 'media-bin') : join(__dirname, 'media-bin'),
        fetcher: network.fetch, credentials: videoCredentials,
        report: event => { void diagnostics.report(event); },
        changed: id => { if (window && !window.isDestroyed()) window.webContents.send('image-tasks:changed', id); },
        progress: (id, index, value) => { if (window && !window.isDestroyed()) window.webContents.send('image-tasks:progress', id, index, value); },
    });
    const wakeImages = () => { void imageTasks.wake().catch(error => report('image', 'save', error)); };
    const listModels = createModelCatalog(network.fetch);
    const { parseProxy } = await import('../canvas-proxy/transport.js');
    let micGrant;
    const realtimeVoice = createRealtimeVoice({
        vault: createVault(app.getPath('userData'), 'realtime-voice'), listModels, parseProxy,
        credentials: async () => {
            const settings = JSON.parse(await vault.read() || '{}').state?.config || {};
            const session = JSON.parse(await createVault(app.getPath('userData'), 'account').read() || '{}');
            const channel = settings.channels?.find(item => item.id === 'oneyes-audio' && (!item.oneYes || item.oneYes.accountId === session.user?.id));
            return { settings, channel, accountId: session.user?.id };
        },
        emit(event) {
            if (window && !window.isDestroyed()) window.webContents.send('realtime-voice:event', event);
        },
    });
    if (smoke) {
        const smokePort = await new Promise(resolve => { const server = require('node:net').createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
        const fs = require('node:fs/promises');
        await fs.mkdir(join(app.getPath('userData'), 'agent'), { recursive: true });
        await fs.writeFile(join(app.getPath('userData'), 'agent/canvas-agent.json'), JSON.stringify({ url: `http://127.0.0.1:${smokePort}`, token: require('node:crypto').randomBytes(18).toString('hex'), origins: ['oneyes-canvas://app'] }));
    }
    const agent = createAgent({ directory: app.getPath('userData'), onError: (error, stage) => report('agent', stage, error), runtime: app.isPackaged ? join(process.resourcesPath, 'canvas-agent') : resolve(__dirname, '../canvas-agent'),
        ...(smoke ? { agentHome: join(app.getPath('userData'), 'agent'), codexHome: join(app.getPath('userData'), 'codex') } : {}) });
    if (app.isPackaged && !smoke) {
        const appImage = process.platform === 'linux' && process.env.APPIMAGE;
        void agent.registerPluginLauncher(appImage && isAbsolute(appImage) ? appImage : process.execPath).catch(error => report('agent', 'startup', error));
    }
    let windowsInstall;
    const updater = createUpdater({ currentVersion: app.getVersion(), directory: app.getPath('userData'), target: () => updateTarget(), fetcher: createReleaseFetcher({ request: network.fetch }),
        installerCache: process.platform === 'win32' && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'oneyes-infinite-canvas-updater', 'installer.exe') : undefined,
        enabled: app.isPackaged && !smoke,
        onError: (error, stage, operation) => { void diagnostics.report({ component: 'update', stage, operation, error }); },
        onRecovered: (stage, operation) => { void diagnostics.recover({ component: 'update', stage, operation }); },
        changed: state => {
            if (!window || window.isDestroyed()) return;
            window.webContents.send('update:state', state);
            if (process.platform === 'win32') {
                const measurable = state.status === 'installing' ? state.phase === 'verifying' : !state.phase;
                const busy = state.status === 'downloading' || state.status === 'installing';
                try { window.setProgressBar(busy && state.phase !== 'handoff' ? (measurable ? state.progress / 100 : 2) : -1); }
                catch { /* The shell may be unavailable. Keep installing. */ }
            }
        },
        install: async (plan, progress) => {
            // Do not start the Windows worker before the final save has actually succeeded.
            if (plan.platform === 'win32') {
                if (quitting) throw new Error('正在退出应用，请重新打开后再更新');
                progress('saving');
                return new Promise((resolve, reject) => {
                    windowsInstall = { plan, progress, resolve, reject };
                    app.quit();
                });
            }
            progress('saving'); await editors.flushAll();
            progress('preparing'); const apply = await prepareInstall(plan); await apply();
            progress('handoff'); app.quit();
        } });
    const collaboration = createCollaboration({ directory: join(app.getPath('userData'), 'collaboration'), vault: createVault(app.getPath('userData'), 'collaboration-rooms'),
        legacyVault: createVault(app.getPath('userData'), 'collaboration'), profileVault: createVault(app.getPath('userData'), 'collaboration-profile'), changed: state => {
        if (!window || window.isDestroyed()) return;
        window.webContents.send('collaboration:event', state);
    } });
    void collaboration.initialize().catch(error => report('collaboration', 'restore', error));
    powerMonitor.on('resume', () => { wakeImages(); void collaboration.call('reconnect').catch(() => {}); void videoTasks.wake().catch(() => {}); });
    let diagnosticsClosed = false;
    app.on('before-quit', event => {
        if (diagnosticsClosed) return;
        event.preventDefault();
        if (quitting) return;
        quitting = true;
        // Persist only; never hold app exit waiting for a network upload.
        const save = (async () => {
            if (windowsInstall) await editors.saveForUpdate();
            else await editors.flushAll();
            try { await flushWorkspace(window); }
            catch { throw Object.assign(new Error('无法保存画布'), { code: 'LIBRARY_SAVE_FAILED' }); }
        })();
        void save.then(async () => {
            if (windowsInstall) {
                windowsInstall.progress('preparing');
                const apply = await prepareInstall(windowsInstall.plan);
                await apply();
                windowsInstall.progress('handoff');
                windowsInstall.resolve();
                windowsInstall = undefined;
            }
            updater.close(); agent.stop(); await realtimeVoice.close(); await videoTasks.close(); await imageTasks.close(); await imageExport.close(); network.close(); await collaboration.close();
            await Promise.allSettled([diagnostics.close(), archives.close(), media.close()]);
            await workspace.close();
            diagnosticsClosed = true; tray?.destroy(); tray = undefined; app.quit();
        }).catch(async error => {
            quitting = false;
            if (windowsInstall) {
                const saving = updater.state().phase === 'saving';
                editors.cancelUpdate();
                const reason = error.code === 'LIBRARY_SAVE_FAILED' ? '画布未能保存，请检查磁盘空间后重试更新。'
                    : saving ? '剪辑项目未能保存，请先返回剪辑窗口保存，再重试更新。' : '无法启动更新助手，请检查磁盘空间和系统权限后重试。';
                windowsInstall.reject(Object.assign(new Error(reason, { cause: error }), { code: error.code }));
                windowsInstall = undefined;
                return;
            }
            report('app', 'save', error);
            if (error.code === 'LIBRARY_SAVE_FAILED') {
                window?.show();
                const result = await dialog.showMessageBox({ type: 'error', message: '画布未保存，已暂停退出',
                    detail: '请检查磁盘空间和文件权限。强制退出会丢失未保存的修改。',
                    buttons: ['返回画布', '放弃未保存的修改并退出'], defaultId: 0, cancelId: 0 });
                if (result.response === 1) app.exit(0);
                return;
            }
            await dialog.showMessageBox({type:'error',message:'剪辑项目未能保存，已暂停退出',detail:'请返回剪辑窗口重试保存，或在窗口关闭提示中选择强制关闭。',buttons:['返回剪辑']});
        });
    });
    protocol.handle('oneyes-canvas', async request => {
        try {
            if (request.url.startsWith('oneyes-canvas://app/media-tools/')) return await media.request(request);
            if (request.url.startsWith('oneyes-canvas://app/collaboration/')) return await collaboration.request(request);
            if (request.url.startsWith('oneyes-canvas://app/workspace/')) return await workspace.request(request);
            if (request.url.startsWith('oneyes-canvas://app/archives/')) return await archives.request(request);
            if (request.url.startsWith('oneyes-canvas://app/image-export/')) return await imageExport.request(request);
            if (request.url.startsWith('oneyes-canvas://app/image-inbox/')) return await imageTasks.request(request);
            if (request.url.startsWith('oneyes-canvas://app/video-tasks/')) return await videoTasks.request(request);
            if (['/video-reference-source', '/video-reference-head', '/video-reference-public-source'].includes(new URL(request.url).pathname)) return await readReferenceSource(request);
            const target = route(request.url, root);
            if (target.file) return net.fetch(target.file);
            if (target.image) return await downloadImage(request, target.image, network.fetch);
            if (target.webdav) return await requestWebdav(request, target.webdav, network.fetch);
            if (target.anonymous && request.method !== 'GET') return new Response(null, { status: 405 });
            if (!['GET', 'HEAD', 'POST', 'DELETE', 'PATCH', 'PUT', 'OPTIONS', 'PROPFIND', 'MKCOL', 'COPY', 'MOVE', 'LOCK', 'UNLOCK', 'PROPPATCH'].includes(request.method)) return new Response(null, { status: 405 });
            const headers = {};
            const imageJob = request.headers.get('x-oneyes-image-job');
            const videoJob = request.headers.get('x-oneyes-video-job');
            const skip = new Set(['host', 'connection', 'content-length', 'accept-encoding', 'origin', 'referer', 'proxy-authorization', 'x-oneyes-video-job', 'x-oneyes-image-job']);
            for (const [name, value] of request.headers) if (!skip.has(name) && !name.startsWith('sec-')) headers[name] = value;
            const body = !['GET', 'HEAD'].includes(request.method) ? await request.arrayBuffer() : undefined;
            const urls = target.apis || [target.api];
            if (imageJob) {
                if (videoJob || request.method !== 'POST' || !target.apis) throw Error('无效图片任务');
                return await imageTasks.submit(imageJob, urls[0], headers, body);
            }
            if (videoJob) {
                if (request.method !== 'POST') throw Error('视频创建方法无效');
                await videoTasks.beforeSubmit(videoJob, urls[0], headers, body);
            }
            let upstream;
            const apiUrl = new URL(urls[0]);
            const oneYesAudio = ['oneyes.ai', 'api.oneyes.ai'].includes(apiUrl.hostname) &&
                ['/v1/audio/speech', '/v1/audio/transcriptions'].includes(apiUrl.pathname);
            if (oneYesAudio) delete headers.cookie;
            for (let index = 0; index < urls.length; index += 1) {
                const oneYes = ['oneyes.ai', 'api.oneyes.ai'].includes(new URL(urls[index]).hostname);
                try {
                    upstream = await network.fetch(urls[index], {
                        method: request.method, headers: target.anonymous ? { Accept: 'application/json' } : headers,
                        redirect: oneYes ? 'manual' : 'follow', signal: request.signal,
                        ...(target.anonymous || oneYesAudio ? { credentials: 'omit' } : {}),
                        ...(body ? { body } : {}),
                    }, target.proxy);
                } catch (error) {
                    if (['GET', 'HEAD'].includes(request.method) && index + 1 < urls.length) continue;
                    throw error;
                }
                // Only read requests may fail over after an HTTP gateway error.
                // Never replay a write after a server has received it.
                if (request.method === 'GET' && index + 1 < urls.length && (upstream.status === 408 || upstream.status >= 500)) continue;
                break;
            }
            if (!upstream) throw new Error('OneYes 接口无响应');
            if (videoJob) await videoTasks.receipt(videoJob, upstream);
            if (upstream.status >= 300 && upstream.status < 400) return Response.json({ error: { message: 'OneYes 接口发生重定向，已停止请求以保护 API Key' } }, { status: 502 });
            const responseHeaders = new Headers(upstream.headers);
            for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) responseHeaders.delete(name);
            for (const name of oneYesAudio ? [...responseHeaders.keys()] : []) {
                if (name !== 'content-type' && name !== 'x-request-id') responseHeaders.delete(name);
            }
            return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
        } catch (error) {
            if (!rendererReportsImage(request)) report(request.url.includes('/webdav?') ? 'webdav' : 'network', 'request', error);
            return Response.json({ error: { message: /^(代理|请填写代理|WebDAV)/.test(error.message) ? error.message : '连接服务失败，请检查网络后重试' } }, { status: 502 });
        }
    });
    const trusted = event => {
        if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || !event.senderFrame.url.startsWith('oneyes-canvas://app/')) throw new Error('拒绝访问配置');
    };
    ipcMain.handle('archive:call', (event, op, data) => { trusted(event); return archives.call(op, data); });
    ipcMain.handle('workspace:call', (event, operation, input) => {
        trusted(event);
        return workspace.call(operation, input);
    });
    ipcMain.handle('image-export:select', async (event, name, bytes) => {
        trusted(event);
        try { return await imageExport.select(name, bytes); }
        catch { throw Error('无法保存原图，请检查文件名和保存位置'); }
    });
    ipcMain.handle('image-export:release', (event, token) => { trusted(event); imageExport.release(token); });
    ipcMain.handle('image-tasks:call', async (event, operation, input) => {
        trusted(event);
        try { return await imageTasks.call(operation, input); }
        catch { throw Error('本机生图记录暂不可读，请检查存储空间后重试取图'); }
    });
    ipcMain.handle('clipboard:read', event => { trusted(event); return readClipboard(clipboard); });
    ipcMain.handle('clipboard:writeImage', (event, bytes) => { trusted(event); return writeClipboardImage(clipboard, bytes); });
    ipcMain.handle('editor:open', (event, key) => { trusted(event); if (!quitting) return editors.open(key); });
    ipcMain.handle('editor:close', event => { if (!editors.trusted(event)) throw new Error('拒绝访问剪辑窗口'); editors.close(event); });
    ipcMain.handle('editor:report', (event, stage, error) => { if (!editors.trusted(event)) throw new Error('拒绝访问剪辑窗口'); return diagnostics.report({component:'media',stage,error}); });
    ipcMain.handle('media:create', (event, operation, count, options) => { trusted(event); return media.create(operation, count, options); });
    ipcMain.handle('media:source', (event, id, index, ref) => { trusted(event); return media.source(id, index, ref); });
    ipcMain.handle('media:start', async (event, id) => { trusted(event); try { return { data: await media.start(id) }; } catch (error) { return { error: error.message }; } });
    ipcMain.handle('media:inspect', async (event, id) => { trusted(event); return media.inspect(id); });
    ipcMain.handle('media:finish', async (event, id) => { trusted(event); try { return { data: await media.finish(id) }; } catch (error) { return { error: error.message }; } });
    ipcMain.handle('media:release', (event, id) => { trusted(event); return media.release(id); });
    ipcMain.handle('diagnostics:report', (event, input) => { trusted(event); return diagnostics.report(input); });
    ipcMain.handle('diagnostics:recover', (event, input) => { trusted(event); return diagnostics.recover(input); });
    ipcMain.handle('window:theme', (event, theme) => { trusted(event); syncWindowTheme(window, nativeTheme, theme); });
    ipcMain.handle('window:fullscreen', event => { trusted(event); return window.isFullScreen(); });
    ipcMain.handle('config:read', event => { trusted(event); return vault.read(); });
    ipcMain.handle('config:write', async (event, value) => { trusted(event); const config = JSON.parse(value).state?.config; await vault.write(value); network.configure(config); wakeImages(); await videoTasks.wake();
        realtimeVoice.checkKey(config?.channels?.find(item => item.id === 'oneyes-audio')?.apiKey?.trim()); });
    ipcMain.handle('config:remove', async event => { trusted(event); await vault.remove(); network.configure({}); wakeImages(); realtimeVoice.stop(); await videoTasks.wake(); });
    ipcMain.handle('realtime-voice:call', async (event, operation, id, value) => {
        trusted(event);
        if (operation === 'history') return realtimeVoice.history();
        if (operation === 'stop') { micGrant = undefined; realtimeVoice.stop(id); return; }
        if (operation === 'start' && !quitting) return realtimeVoice.start(id, value);
        if (operation === 'mic') {
            const granted = value === true && realtimeVoice.canRecord(id);
            micGrant = granted ? { contents: event.sender, id } : undefined;
            return granted;
        }
        if (['text', 'audio', 'commit', 'clear'].includes(operation)) return realtimeVoice.send(id, operation, value);
    });
    ipcMain.handle('video-tasks:call', async (event, operation, args) => {
        trusted(event);
        if (!['list', 'prepare', 'adopt', 'retry', 'attachResult', 'submissionError'].includes(operation)) throw Error('不支持的视频任务操作');
        try {
            return await (operation === 'submissionError' ? videoTasks.submissionError(args.key, args.reason) : videoTasks[operation](args));
        } catch (error) {
            if (operation === 'attachResult' || ['EACCES', 'EPERM', 'ENOSPC', 'ENOENT', 'EBUSY', 'EIO', 'EROFS'].includes(error.code)) {
                report('video', 'save', error);
                throw Error('本机视频任务暂时无法保存或读取，请稍后重试。');
            }
            throw Error(videoErrorText(error));
        }
    });
    ipcMain.handle('proxy:test', async (event, config) => {
        trusted(event);
        try { return { data: await network.test(config) }; }
        catch (error) { report('network', 'request', error); return { error: error.message }; }
    });
    ipcMain.handle('account:call', async (event, operation, args) => {
        trusted(event);
        try {
            const identityChange = ['restore', 'login', 'login_2fa', 'logout', 'reuse'].includes(operation);
            if (identityChange) { receiptAccountId = undefined; videoTasks.wakeReceipts(); }
            const data = await account.call(operation, args);
            if (identityChange) receiptAccountId = data?.user?.id;
            if (operation === 'restore') videoTasks.wakeReceipts();
            if (['login', 'login_2fa', 'logout', 'reuse'].includes(operation)) { realtimeVoice.stop(); wakeImages(); await videoTasks.wake(); }
            return { data };
        }
        catch (error) {
            const connecting = ['login', 'login_2fa', 'reuse', 'restore'].includes(operation);
            void diagnostics.report({ component: 'account', stage: 'request', error,
                ...(connecting && { operation: 'account-connect', diagnosis: { phase: 'connect' } }) });
            return { error: error.message };
        }
    });
    ipcMain.handle('models:list', async (event, apiKey, details) => {
        trusted(event);
        const start = performance.now();
        try { return { data: await listModels(apiKey, details === true) }; }
        catch (error) {
            void diagnostics.report({ component: 'models', stage: 'request', operation: 'models-fetch', error,
                diagnosis: { phase: 'request', duration_ms: Math.round(performance.now() - start) } });
            return { error: error.message, status: error.status, diagnosticForwarded: true, disconnected: error.disconnected === true };
        }
    });
    registerVideoCatalog(ipcMain, trusted, network.fetch);
    ipcMain.handle('agent:call', async (event, operation) => {
        trusted(event);
        if (!['status', 'setup', 'restore'].includes(operation)) throw new Error('不支持的接入操作');
        try { return { data: await agent[operation]() }; }
        catch (error) { report('agent', operation === 'status' ? 'check' : 'startup', error); return { error: error.message }; }
    });
    ipcMain.handle('agent:plugin-open', async event => {
        trusted(event);
        const mode = pendingCodexOpen;
        if (!mode || quitting) return null;
        pendingCodexOpen = undefined;
        try { return { mode, ...await agent.pluginConnect() }; }
        catch (error) { report('agent', 'startup', error); return { mode, error: error.message }; }
    });
    ipcMain.handle('update:call', async (event, operation) => {
        trusted(event);
        if (operation === 'check') await updater.check();
        else if (operation === 'install') await updater.apply();
        else if (operation !== 'state') throw new Error('不支持的更新操作');
        return updater.state();
    });
    ipcMain.handle('collaboration:call', async (event, operation, args) => {
        trusted(event);
        if (quitting) return collaboration.state();
        return collaboration.call(operation, args);
    });
    let updateStarted = false;
    function createWindow() {
        window = new BrowserWindow({ width: 1380, height: 900, minWidth: 980, minHeight: 650, title: 'OneYes Canvas', show: !smoke, backgroundColor: '#0a0a0a', ...windowChromeOptions(), icon: join(__dirname, process.platform === 'win32' ? 'resources/icon.ico' : 'resources/icon.png'), webPreferences: { additionalArguments: ['--oneyes-image-export', '--oneyes-image-inbox', '--oneyes-workspace', '--oneyes-archives'], preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
        for (const name of ['enter-full-screen', 'leave-full-screen']) window.on(name, () => window.webContents.send('window:fullscreen', window.isFullScreen()));
        window.on('close', event => {
            micGrant = undefined;
            realtimeVoice.stop();
            closeToTray(() => window, () => quitting, () => Boolean(tray))(event);
        });
        const detachCollaboration = () => { micGrant = undefined; void realtimeVoice.close(); void collaboration.call('detach').catch(() => {}); };
        window.webContents.on('render-process-gone', (_event, details) => { editors.disconnectHost(); detachCollaboration(); imageExport.clear(); if (details.reason !== 'clean-exit') void diagnostics.report({ component:'app', stage:'crash', reason:'runtime' }); });
        window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) { detachCollaboration(); workspace.clearTickets(); imageExport.clear(); void archives.clear(); } });
        window.webContents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => { if (mainFrame && code !== -3) report('app', 'load', new Error('network')); });
        window.setMenuBarVisibility(false);
        const external = url => { try { const u = new URL(url); if (u.protocol === 'https:' && !u.username && !u.password) void shell.openExternal(u.href); } catch {} };
        window.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
        window.webContents.on('will-navigate', (event, url) => { if (!url.startsWith('oneyes-canvas://app/')) { event.preventDefault(); external(url); } });
        configurePermissions(window.webContents.session, contents => micGrant?.contents === contents && realtimeVoice.canRecord(micGrant.id));
        window.webContents.session.on('will-download', (_event, item) => item.setSaveDialogOptions({ title: '保存文件' }));
        window.on('closed', () => { editors.disconnectHost(); detachCollaboration(); imageExport.clear(); window = null; });
        if (!smoke) window.webContents.once('did-finish-load', async () => {
            await window.webContents.executeJavaScript(`new Promise(resolve => {
                const ready = () => { if (!document.body.dataset.canvasReady) return; observer.disconnect(); resolve(true); };
                const observer = new MutationObserver(ready); observer.observe(document.body, {attributes:true}); ready();
            })`);
            if (process.argv.includes('--oneyes-updated')) {
                const fs = require('node:fs/promises'), root = join(app.getPath('userData'), 'ota');
                await fs.mkdir(root, { recursive: true, mode: 0o700 });
                await fs.writeFile(join(root, `installed-${app.getVersion()}.ok`), 'ready', { mode: 0o600 });
            }
            if (!updateStarted) {
                updateStarted = true;
                void updater.start({ redownload: process.platform === 'win32' && process.argv.includes('--oneyes-recheck-update') });
            }
        });
        if (smoke) window.webContents.on('did-finish-load', async () => {
            try {
                const info = await window.webContents.executeJavaScript(`new Promise(resolve => {
                    const ready = () => { if (!document.body.dataset.canvasReady) return; observer.disconnect(); resolve({title:document.title,protocol:location.protocol,bridge:!!window.oneYesDesktop}); };
                    const observer = new MutationObserver(ready); observer.observe(document.body, {attributes:true}); ready();
                })`);
                if (info.protocol !== 'oneyes-canvas:' || !info.bridge || !info.title.includes('OneYes')) throw new Error('Desktop boot smoke failed');
                const libraryReady = await window.webContents.executeJavaScript(`(async () => {
                    const bridge = window.oneYesDesktop.workspace;
                    const stats = await bridge.call("stats");
                    if (!Number.isSafeInteger(stats.projects)) return false;
                    const ref = { store: "image", key: "image:smoke" };
                    const token = await bridge.call("write", { ...ref, mime: "application/octet-stream", bytes: 4 });
                    const root = "oneyes-canvas://app/workspace/";
                    const saved = await fetch(root + token, { method: "PUT", body: new Blob(["test"]) });
                    if (!saved.ok) return false;
                    const read = await bridge.call("read", ref);
                    const result = await (await fetch(root + read.token)).text();
                    const archive = window.oneYesDesktop.archives;
                    const info = await archive.call("metadata", ref);
                    if (info?.size !== 4 || info.digest !== read.digest) return false;
                    const id = await archive.call("begin", { mode: "write" });
                    await archive.call("release", { id });
                    await bridge.call("remove", ref);
                    return result === "test";
                })()`);
                if (!libraryReady) throw new Error('Packaged library worker failed');
                await require('./clipboard-smoke.cjs').smokeClipboard(window);
                if (process.platform === 'darwin') {
                    if (!tray) throw new Error('Native macOS tray was not created');
                    const assert = require('node:assert/strict'), image = tray.image;
                    assert.equal(image.isTemplateImage(), true);
                    assert.deepEqual(image.getSize(), { width: 16, height: 16 });
                    for (const scaleFactor of [1, 2]) {
                        assert.ok(image.getScaleFactors().includes(scaleFactor), 'Menu bar Retina representation missing');
                        const pixels = image.toBitmap({ scaleFactor });
                        assert.equal(pixels.length, (16 * scaleFactor) ** 2 * 4);
                        let ink = 0;
                        for (let i = 0; i < pixels.length; i += 4) {
                            assert.equal(pixels[i] + pixels[i + 1] + pixels[i + 2], 0, 'Menu bar image must contain black and alpha only');
                            ink += pixels[i + 3];
                        }
                        assert.ok(ink > 0 && ink < pixels.length / 4 * 255 / 2, 'Menu bar image must show a glyph without an app-icon tile');
                    }
                    console.log('MACOS_MONOCHROME_TEMPLATE_TRAY_RETINA_OK');
                }
                if (tray) {
                    const smokeWindow = window;
                    smokeWindow.show();
                    await new Promise(resolve => setTimeout(resolve, 50));
                    smokeWindow.close();
                    if (smokeWindow.isVisible()) throw new Error('Close button did not hide the window to the tray');
                    await new Promise(resolve => setTimeout(resolve, 50));
                    tray.restore();
                    await new Promise(resolve => setTimeout(resolve, 50));
                    if (!smokeWindow.isVisible()) throw new Error('Tray click did not restore the window');
                }
                await require('./media-smoke.cjs').smokeMedia(app.isPackaged ? join(process.resourcesPath, 'media-bin') : join(__dirname, 'media-bin'), window);
                const chrome = await window.webContents.executeJavaScript(`(async () => {
                    const bar = document.querySelector('.desktop-titlebar'), api = window.oneYesDesktop.windowChrome;
                    return { platform: api.platform, fullscreen: await api.fullscreen(), height: bar?.getBoundingClientRect().height,
                        drag: bar && getComputedStyle(bar).getPropertyValue('-webkit-app-region'), theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light' };
                })()`);
                const workspaceTitlebarHeight = process.platform === 'win32' ? 48 : 36;
                if (chrome.platform !== process.platform || chrome.fullscreen || chrome.height !== workspaceTitlebarHeight || chrome.drag !== 'drag') throw new Error('Integrated titlebar layout failed');
                await window.webContents.executeJavaScript("window.oneYesDesktop.windowChrome.theme('light')");
                if (nativeTheme.themeSource !== 'light') throw new Error('Native titlebar theme sync failed');
                await window.webContents.executeJavaScript(`window.oneYesDesktop.windowChrome.theme('${chrome.theme}')`);
                const update = await window.webContents.executeJavaScript("window.oneYesDesktop.updates.call('state')");
                if (update.currentVersion !== app.getVersion() || update.supported) throw new Error('Packaged updater bridge failed');
                await window.webContents.executeJavaScript("window.oneYesDesktop.diagnostics.report({component:'app',stage:'renderer',error:{name:'Error',message:'isolated smoke',stack:'',code:'',status:0}})");
                await require('./diagnostics-smoke.cjs').smokeDiagnostics((...args) => net.fetch(...args), app.getPath('userData'));
                await require('./update-delta-smoke.cjs').smokeDelta(app.getPath('userData'));
                await require('./collaboration-smoke.cjs').smokeCollaboration(join(app.getPath('userData'), 'collaboration-test'), window);
                await require('./proxy-smoke.cjs').runProxySmoke(window);
                pendingCodexOpen = 'new';
                window.webContents.send('agent:plugin-open');
                await require('./codex-plugin-smoke.cjs').smokeCodexPlugin(await agent.pluginConnect(), join(app.getPath('userData'), 'codex', 'config.toml'));
                const connection = await agent.setup();
                if (!connection.configured || !(await agent.status()).configured) throw new Error('Persistent Codex setup failed');
                const migrated = JSON.parse(await require('node:fs/promises').readFile(join(app.getPath('userData'), 'agent/canvas-agent.json'), 'utf8'));
                if (migrated.token !== connection.token || migrated.origins?.length !== 0) throw new Error('Legacy desktop Agent origin migration failed');
                const bridgeState = await fetch(`${connection.url}/health`).then(r => r.json());
                const workspace = join(app.getPath('userData'), 'agent/codex-workspaces/site');
                if (bridgeState.conversation.status !== 'idle' || require('node:fs').existsSync(workspace)) throw new Error('Background bridge accessed the workspace before explicit Agent use');
                const mcp = await fetch(`${connection.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-canvas-agent-token': connection.token }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'desktop-smoke', version: '1' } } }) }).then(r => r.json());
                if (!mcp.result?.serverInfo) throw new Error('Packaged MCP handshake failed');
                const runtime = app.isPackaged ? join(process.resourcesPath, 'canvas-agent') : resolve(__dirname, '../canvas-agent');
                const cli = join(runtime, 'node_modules/@openai/codex/bin/codex.js');
                const result = await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, [cli, 'mcp', 'get', 'infinite-canvas', '--json'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', CODEX_HOME: join(app.getPath('userData'), 'codex') }, windowsHide: true });
                if (JSON.parse(result.stdout).transport.url !== `${connection.url}/mcp`) throw new Error('Packaged Codex config validation failed');
                const moduleUrl = require('node:url').pathToFileURL(join(runtime, 'dist/agent/codex-client.js')).href;
                await require('node:fs/promises').mkdir(workspace, { recursive: true });
                const initialize = `const {CodexAppClient}=await import(${JSON.stringify(moduleUrl)});const events=[];const c=await CodexAppClient.start((type,value)=>{if(type==='agent_bootstrap')events.push(value)},()=>{});const thread=await c.startThread(${JSON.stringify(join(app.getPath('userData'), 'agent/codex-workspaces/site'))},'request',true);const status=await c.request('mcpServerStatus/list',{threadId:thread.id,limit:100,detail:'toolsAndAuthOnly'});if(events.some(e=>e.name==='infinite-canvas'&&e.status==='failed')||!status.data.find(s=>s.name==='infinite-canvas')?.tools?.canvas_get_state)throw Error('Packaged Canvas MCP handshake/tools failed');console.log('APP_SERVER_READY');process.exit(0);`;
                const proxy = 'http://127.0.0.1:1';
                const initialized = await require('node:util').promisify(require('node:child_process').execFile)(process.execPath, ['--input-type=module', '-e', initialize], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ONEYES_DESKTOP_AGENT: '1', ONEYES_CANVAS_AGENT_HOME: join(app.getPath('userData'), 'agent'), CODEX_HOME: join(app.getPath('userData'), 'codex'), HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NO_PROXY: '', no_proxy: '' }, windowsHide: true, timeout: 20_000 });
                if (!initialized.stdout.includes('APP_SERVER_READY')) throw new Error('Packaged Codex app-server initialization failed');
                console.log('ONEYES_CANVAS_SMOKE_OK', JSON.stringify({ ...info, codex: true, mcp: true, tray: Boolean(tray) })); app.quit();
            } catch (error) { console.error('ONEYES_CANVAS_SMOKE_FAILED', error.message); agent.stop(); app.exit(1); }
        });
        void window.loadURL('oneyes-canvas://app/');
    }
    try { tray = createTray({ Tray, Menu, nativeImage, iconPath: join(__dirname, 'resources/icon.png'), getWindow: () => window, quit: () => app.quit() }); }
    catch (error) { report('app', 'tray', error); }
    createWindow();
    app.on('activate', () => { if (!window) createWindow(); else { window.show(); window.focus(); } });
}).catch(async error => { await diagnostics.report({ component:'app', stage:'startup', error }); await diagnostics.close(); dialog.showErrorBox('OneYes Canvas', '无法读取本地配置。请备份应用数据后检查文件权限或配置完整性，原文件已保留。'); app.exit(1); });
app.on('window-all-closed', () => { if (!tray) app.quit(); });
}
