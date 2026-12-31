const { contextBridge, ipcRenderer } = require('electron');
const key = 'infinite-canvas:ai_config_store';
function check(name) { if (name !== key) throw new Error('不支持的配置'); }
contextBridge.exposeInMainWorld('oneYesDesktop', {
    clipboard: { read: () => ipcRenderer.invoke('clipboard:read'), writeImage: bytes => ipcRenderer.invoke('clipboard:writeImage', bytes) },
    ...(process.argv.includes('--oneyes-archives') ? { archives: {
        call: (operation, input) => ipcRenderer.invoke('archive:call', operation, input),
    } } : {}),
    ...(process.argv.includes('--oneyes-workspace') ? { workspace: {
        call: (operation, input) => ipcRenderer.invoke('workspace:call', operation, input),
    } } : {}),
    ...(process.argv.includes('--oneyes-image-export') ? { imageExport: {
        select: (name, bytes) => ipcRenderer.invoke('image-export:select', name, bytes),
        release: token => ipcRenderer.invoke('image-export:release', token),
    } } : {}),
    ...(process.argv.includes('--oneyes-image-inbox') ? { imageTasks: {
        call: (operation, input) => ipcRenderer.invoke('image-tasks:call', operation, input),
        subscribe(changed, progress) {
            const onChange = (_event, id) => changed(id);
            const onProgress = (_event, id, index, value) => progress(id, index, value);
            ipcRenderer.on('image-tasks:changed', onChange);
            ipcRenderer.on('image-tasks:progress', onProgress);
            return () => {
                ipcRenderer.removeListener('image-tasks:changed', onChange);
                ipcRenderer.removeListener('image-tasks:progress', onProgress);
            };
        },
    } } : {}),
    videoTasks: {
        call: (operation, args) => ipcRenderer.invoke('video-tasks:call', operation, args),
        subscribe(callback) {
            const listener = (_event, jobs) => callback(jobs);
            ipcRenderer.on('video-tasks:state', listener);
            return () => ipcRenderer.removeListener('video-tasks:state', listener);
        },
    },
    editor: { open: key => ipcRenderer.invoke('editor:open', key) },
    media: {
        ...(process.argv.includes('--oneyes-workspace') ? { source: (id, index, ref) => ipcRenderer.invoke('media:source', id, index, ref) } : {}),
        create: (operation, count, options) => ipcRenderer.invoke('media:create', operation, count, options),
        start: id => ipcRenderer.invoke('media:start', id),
        inspect: id => ipcRenderer.invoke('media:inspect', id),
        finish: id => ipcRenderer.invoke('media:finish', id),
        release: id => ipcRenderer.invoke('media:release', id),
        subscribe(callback) {
            const listener = (_event, state) => callback(state);
            ipcRenderer.on('media:state', listener);
            return () => ipcRenderer.removeListener('media:state', listener);
        },
    },
    diagnostics: { report: input => ipcRenderer.invoke('diagnostics:report', input), recover: input => ipcRenderer.invoke('diagnostics:recover', input) },
    windowChrome: {
        platform: process.platform,
        theme: theme => ipcRenderer.invoke('window:theme', theme),
        fullscreen: () => ipcRenderer.invoke('window:fullscreen'),
        subscribe(callback) {
            const listener = (_event, fullscreen) => callback(fullscreen);
            ipcRenderer.on('window:fullscreen', listener);
            return () => ipcRenderer.removeListener('window:fullscreen', listener);
        },
    },
    proxy: { test: config => ipcRenderer.invoke('proxy:test', config) },
    realtimeVoice: {
        call: (operation, id, value) => ipcRenderer.invoke('realtime-voice:call', operation, id, value),
        subscribe(callback) {
            const listener = (_event, value) => callback(value);
            ipcRenderer.on('realtime-voice:event', listener);
            return () => ipcRenderer.removeListener('realtime-voice:event', listener);
        },
    },
    models: { list: (apiKey, details) => ipcRenderer.invoke('models:list', apiKey, details),
        videoCatalog: id => ipcRenderer.invoke('models:videoCatalog', id), cancelVideoCatalog: id => ipcRenderer.invoke('models:videoCatalog', id, true) },
    account: { call: (operation, args) => ipcRenderer.invoke('account:call', operation, args) },
    agent: {
        call: operation => ipcRenderer.invoke('agent:call', operation),
        pluginOpen: () => ipcRenderer.invoke('agent:plugin-open'),
        onPluginOpen(callback) {
            const listener = () => callback();
            ipcRenderer.on('agent:plugin-open', listener);
            return () => ipcRenderer.removeListener('agent:plugin-open', listener);
        },
    },
    updates: {
        call: operation => ipcRenderer.invoke('update:call', operation),
        subscribe(callback) {
            const listener = (_event, state) => callback(state);
            ipcRenderer.on('update:state', listener);
            return () => ipcRenderer.removeListener('update:state', listener);
        },
    },
    collaboration: {
        call: (operation, args) => ipcRenderer.invoke('collaboration:call', operation, args),
        subscribe(callback) {
            const listener = (_event, state) => callback(state);
            ipcRenderer.on('collaboration:event', listener);
            return () => ipcRenderer.removeListener('collaboration:event', listener);
        },
    },
    storage: {
        getItem(name) { check(name); return ipcRenderer.invoke('config:read'); },
        setItem(name, value) { check(name); return ipcRenderer.invoke('config:write', value); },
        removeItem(name) { check(name); return ipcRenderer.invoke('config:remove'); },
    },
});
