const assert = require('node:assert/strict');
const { join } = require('node:path');
const { createCollaboration } = require('./collaboration.cjs');
async function smokeCollaboration(directory, window) {
    const [a, b, c] = ['owner', 'member-1', 'member-2'].map(name => createCollaboration({ directory: join(directory, name), address: '127.0.0.1' }));
    const wait = async check => {
        const until = Date.now() + 10000;
        while (!check()) {
            if (Date.now() > until) throw Error('Packaged collaboration connection failed');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    };
    try {
        const bridge = await window.webContents.executeJavaScript("window.oneYesDesktop.collaboration.call('state')");
        assert.equal(bridge.status, 'offline');
        const room = await a.call('host', { projectId: 'owner' });
        await b.call('join', { invite: room.invite, projectId: 'member-1' });
        await wait(() => a.state().members === 2);
        await c.call('join', { invite: a.state().invite, projectId: 'member-2' });
        await wait(() => b.state().members === 3 && c.state().members === 3);
        await a.close();
        await wait(() => b.state().members === 2 && c.state().members === 2);
        const source = Buffer.from('packaged-original-素材');
        const uploaded = await b.request(new Request('oneyes-canvas://app/collaboration/assets/new', { method: 'PUT', body: source }));
        assert.equal(uploaded.status, 200);
        const { hash } = await uploaded.json();
        const downloaded = await c.request(new Request('oneyes-canvas://app/collaboration/assets/' + hash));
        assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), source);
    } finally { await Promise.all([a.close(), b.close(), c.close()]); }
}
module.exports = { smokeCollaboration };
