import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const agentRequire = createRequire(new URL('../canvas-agent/package.json', import.meta.url));
const { Client } = agentRequire('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = agentRequire('@modelcontextprotocol/sdk/client/stdio.js');
const pluginDirectory = resolve('plugins/oneyes-canvas');
const manifest = JSON.parse(await readFile(join(pluginDirectory, '.mcp.json'), 'utf8'));
const plugin = manifest.mcpServers['oneyes-canvas'];
const json = result => JSON.parse(result.content[0].text);

test('Git marketplace payload works offline and attaches only to the authenticated OneYes window', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'oneyes-codex-plugin-'));
    const env = { ...process.env, ONEYES_CANVAS_AGENT_HOME: directory, ONEYES_DESKTOP_AGENT: '1' };
    const token = 'isolated-plugin-test-0123456789';
    const auth = { 'x-canvas-agent-token': token, 'content-type': 'application/json' };
    const client = new Client({ name: 'oneyes-plugin-test', version: '1.0.0' });
    const transport = new StdioClientTransport({
        command: process.execPath, args: plugin.args, cwd: pluginDirectory,
        env: { ...env, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '' }, stderr: 'ignore',
    });
    let server, events;
    try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        for (const name of ['oneyes_canvas_open', 'oneyes_canvas_status', 'canvas_get_state', 'canvas_create_text_node']) assert.ok(tools.some(tool => tool.name === name));
        assert.equal(json(await client.callTool({ name: 'oneyes_canvas_status' })).connected, false);
        const missing = await client.callTool({ name: 'oneyes_canvas_open', arguments: {} });
        assert.equal(missing.isError, true);
        assert.match(missing.content[0].text, /手动启动一次/);

        const socket = createServer().listen(0, '127.0.0.1');
        await once(socket, 'listening');
        const port = socket.address().port;
        await new Promise((resolveClose, reject) => socket.close(error => error ? reject(error) : resolveClose()));
        const url = `http://127.0.0.1:${port}`;
        await writeFile(join(directory, 'canvas-agent.json'), JSON.stringify({ url, token, origins: ['https://fixture.example'] }));
        server = fork(resolve('canvas-agent/dist/index.js'), [], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        const [ready] = await once(server, 'message');
        assert.equal(ready.type, 'ready');
        assert.equal((await fetch(`${url}/agent/oneyes-plugin/status`)).status, 401);
        assert.equal((await fetch(`${url}/agent/oneyes-plugin/status?token=${token}`)).status, 403);
        assert.equal((await fetch(`${url}/agent/oneyes-plugin/status`, { headers: { ...auth, Origin: 'https://fixture.example' } })).status, 403);
        assert.equal(json(await client.callTool({ name: 'oneyes_canvas_status' })).connected, false);

        const origin = { ...auth, Origin: 'oneyes-canvas://app' };
        const subscribed = await fetch(`${url}/events?clientId=desktop`, { headers: origin });
        assert.equal(subscribed.status, 200);
        events = subscribed.body.getReader();
        const snapshot = { projectId: 'native-project', nodes: [], connections: [], selectedNodeIds: [] };
        const post = (path, body) => fetch(`${url}${path}?clientId=desktop`, { method: 'POST', headers: origin, body: JSON.stringify(body) });
        assert.equal((await post('/canvas/state', snapshot)).status, 200);
        assert.deepEqual(json(await client.callTool({ name: 'oneyes_canvas_status' })), { connected: true, hasCanvas: true, projectId: 'native-project' });
        assert.equal(json(await client.callTool({ name: 'canvas_get_state' })).projectId, 'native-project');
        const create = client.callTool({ name: 'canvas_create_text_node', arguments: { text: '插件创建的测试节点' } });
        const decoder = new TextDecoder();
        let buffered = '';
        let tool;
        while (!tool) {
            const chunk = await events.read();
            assert.equal(chunk.done, false);
            buffered += decoder.decode(chunk.value, { stream: true });
            const result = /event: tool_call\ndata: (.*)\n\n/.exec(buffered);
            if (result) tool = JSON.parse(result[1]);
        }
        assert.equal(tool.name, 'canvas_apply_ops');
        assert.equal(tool.input.ops[0].metadata.content, '插件创建的测试节点');
        await post('/canvas/result', { requestId: tool.requestId, result: { ok: true } });
        assert.deepEqual(json(await create), { ok: true });
    } finally {
        await events?.cancel();
        await client.close();
        if (server && server.exitCode === null) {
            const exited = once(server, 'exit');
            server.kill();
            await exited;
        }
        await rm(directory, { recursive: true, force: true });
    }
});
