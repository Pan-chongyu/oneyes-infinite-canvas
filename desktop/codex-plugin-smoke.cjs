const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { setTimeout: wait } = require('node:timers/promises');

async function smokeCodexPlugin(connection, codexConfigPath) {
    const headers = { 'x-canvas-agent-token': connection.token, 'content-type': 'application/json' };
    const deadline = Date.now() + 20_000;
    let status;
    do {
        const response = await fetch(connection.url + '/agent/oneyes-plugin/status', { headers });
        assert.equal(response.status, 200);
        status = (await response.json()).result;
        if (status.hasCanvas) break;
        await wait(50);
    } while (Date.now() < deadline);
    assert.ok(status.connected && status.hasCanvas && status.projectId, 'Plugin did not open a real desktop canvas');
    const call = async (name, input) => {
        const response = await fetch(connection.url + '/agent/oneyes-plugin/tools', { method: 'POST', headers, body: JSON.stringify({ name, input }) });
        const data = await response.json();
        assert.equal(response.status, 200, data.error);
        return data.result;
    };
    await call('canvas_create_text_node', { text: 'OneYes Codex desktop smoke' });
    const canvas = await call('canvas_get_state', {});
    assert.equal(canvas.projectId, status.projectId);
    assert.ok(canvas.nodes.some(node => node.type === 'text' && node.metadata.content === 'OneYes Codex desktop smoke'));
    await assert.rejects(readFile(codexConfigPath), { code: 'ENOENT' });
    console.log('ONEYES_CODEX_PLUGIN_OK: native window opened and received the real plugin write');
}

module.exports = { smokeCodexPlugin };
