import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, realpath, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const require = createRequire(import.meta.url);
const { configureCodex, createAgent } = require('../desktop/agent.cjs');
const toml = require('@iarna/toml');
const settings = { url: 'http://127.0.0.1:17371', token: 'local-test-token-0123456789012345' };
const savedMessages = [
    { role: 'user', text: '保存的创作需求' },
    { role: 'assistant', text: '已恢复原画布对话' },
];

async function saveCodexHistory(codexHome, cwd, historyMode) {
    const threadId = randomUUID(), turnId = randomUUID();
    const timestamp = new Date().toISOString();
    const day = timestamp.slice(0, 10);
    const directory = join(codexHome, 'sessions', ...day.split('-'));
    const event = payload => ({ type: 'event_msg', payload });
    const completedItem = item => event({ type: 'item_completed', thread_id: threadId, turn_id: turnId, item, completed_at_ms: Date.parse(timestamp) });
    const entries = [
        { type: 'session_meta', payload: { id: threadId, timestamp, cwd, originator: 'codex', cli_version: historyMode === 'paginated' ? '0.172.0' : '0.146.0', source: 'cli', model_provider: 'oneyes', history_mode: historyMode } },
        event({ type: 'task_started', turn_id: turnId }),
        event({ type: 'user_message', message: savedMessages[0].text, kind: 'plain' }),
    ];
    if (historyMode === 'paginated') {
        entries.push(
            completedItem({ type: 'UserMessage', id: 'user-message', content: [{ type: 'text', text: savedMessages[0].text, text_elements: [] }] }),
            completedItem({ type: 'SubAgentActivity', id: `subagent-completed-${randomUUID()}`, kind: 'completed', agent_thread_id: randomUUID(), agent_path: '/root/worker' }),
            completedItem({ type: 'AgentMessage', id: 'agent-message', content: [{ type: 'Text', text: savedMessages[1].text }], phase: 'final_answer' }),
        );
    }
    entries.push(
        event({ type: 'agent_message', message: savedMessages[1].text, phase: 'final_answer' }),
        event({ type: 'task_complete', turn_id: turnId, last_agent_message: savedMessages[1].text }),
    );
    await mkdir(directory, { recursive: true });
    const filename = `rollout-${timestamp.slice(0, 19).replaceAll(':', '-')}-${threadId}.jsonl`;
    const lines = entries.map((entry, ordinal) => JSON.stringify({ timestamp, ...(historyMode === 'paginated' ? { ordinal } : {}), ...entry }));
    await writeFile(join(directory, filename), `${lines.join('\n')}\n`);
    return { threadId, turnId };
}

test('persistent Codex setup preserves account/models/other MCP, backs up once, rejects corrupt files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-codex-'));
    try {
        const file = join(dir, 'config.toml');
        const original = '# My configuration\nmodel="custom-model"\nmodel_provider="oneyes"\n[mcp_servers.other]\ncommand="custom-command"\n[model_providers.oneyes]\nbase_url="https://api.oneyes.ai/v1"\n';
        await writeFile(file, original);
        await configureCodex(file, settings);
        const value = toml.parse(await readFile(file, 'utf8'));
        assert.equal(value.model, 'custom-model');
        assert.equal(value.mcp_servers.other.command, 'custom-command');
        assert.equal(value.model_providers.oneyes.base_url, 'https://api.oneyes.ai/v1');
        assert.equal(value.mcp_servers['infinite-canvas'].http_headers['x-canvas-agent-token'], settings.token);
        await configureCodex(file, settings);
        const backups = (await readdir(dir)).filter(name => name.endsWith('.bak'));
        assert.equal(backups.length, 1);
        assert.equal(await readFile(join(dir, backups[0]), 'utf8'), original);
        await writeFile(file, '[broken');
        await assert.rejects(configureCodex(file, settings), /原文件未修改/);
        assert.equal(await readFile(file, 'utf8'), '[broken');
    } finally { await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('reconnecting replaces obsolete MCP transport but preserves tool restrictions, approval policy and custom headers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-codex-reconnect-'));
    try {
        const file = join(dir, 'config.toml');
        const original = { model: 'custom-model', model_providers: { oneyes: { name: 'OneYes', base_url: 'https://oneyes.ai/v1' } }, mcp_servers: { 'infinite-canvas': {
            command: 'old-node', args: ['old-bridge'], env: { OLD: 'value' }, bearer_token_env_var: 'OLD_TOKEN',
            enabled_tools: ['canvas_get_state'], disabled_tools: ['canvas_delete_nodes'], default_tools_approval_mode: 'prompt',
            startup_timeout_sec: 35, tool_timeout_sec: 120, http_headers: { 'X-Canvas-Agent-Token': 'old-token', 'x-custom-header': 'preserved' },
        } } };
        await writeFile(file, toml.stringify(original));
        await configureCodex(file, settings);
        const result = toml.parse(await readFile(file, 'utf8')), entry = result.mcp_servers['infinite-canvas'];
        for (const key of ['enabled_tools', 'disabled_tools', 'default_tools_approval_mode', 'startup_timeout_sec', 'tool_timeout_sec']) assert.deepEqual(entry[key], original.mcp_servers['infinite-canvas'][key]);
        assert.deepEqual(result.model_providers, original.model_providers);
        assert.equal(result.model, original.model);
        assert.deepEqual(entry.http_headers, { 'x-custom-header': 'preserved', 'x-canvas-agent-token': settings.token });
        assert.equal(entry.url, `${settings.url}/mcp`);
        for (const key of ['command', 'args', 'env', 'bearer_token_env_var']) assert.equal(key in entry, false);
        await configureCodex(file, settings);
        assert.equal((await readdir(dir)).filter(name => name.endsWith('.bak')).length, 1);
        for (const invalid of ['mcp_servers="wrong"', '[mcp_servers]\ninfinite-canvas="wrong"', '[mcp_servers.infinite-canvas]\nhttp_headers="wrong"']) {
            await writeFile(file, invalid);
            await assert.rejects(configureCodex(file, settings), /原文件未修改/);
            assert.equal(await readFile(file, 'utf8'), invalid);
        }
    } finally { await rm(dir, { recursive: true, force: true }); }
});

test('corrupt Agent config and an occupied port never replace Codex settings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-agent-conflict-'));
    const server = createServer(socket => socket.destroy());
    const port = await new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
    const options = { directory: dir, agentHome: join(dir, 'agent'), codexHome: join(dir, 'codex'), runtime: resolve('canvas-agent') };
    const errors = [];
    const agent = createAgent({ ...options, onError: error => errors.push(error) });
    try {
        await mkdir(options.agentHome); await mkdir(options.codexHome);
        const file = join(options.codexHome, 'config.toml'), original = 'model="preserved"\n';
        await writeFile(file, original);
        const agentFile = join(options.agentHome, 'canvas-agent.json');
        await writeFile(agentFile, '{broken');
        await assert.rejects(agent.setup(), /原文件已保留/);
        assert.equal(await readFile(agentFile, 'utf8'), '{broken');
        await writeFile(agentFile, JSON.stringify({ ...settings, url: `http://127.0.0.1:${port}` }));
        await assert.rejects(agent.setup(), error => error.code === 'EADDRINUSE' && /端口已被占用/.test(error.message));
        assert.equal(await readFile(file, 'utf8'), original);
        assert.deepEqual(await agent.status(), { configured: false });
        assert.deepEqual(errors, []); // The rejected startup is reported once by its caller, not again as a runtime exit.
    } finally { agent.stop(); await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('one click starts authenticated MCP and restores paginated and legacy Codex history after restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-agent-integration-'));
    const port = await new Promise(resolve => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
    const options = { directory: dir, agentHome: join(dir, 'agent'), codexHome: join(dir, 'codex'), runtime: resolve('canvas-agent') };
    let agent = createAgent(options);
    try {
        assert.deepEqual(await agent.restore(), { configured: false });
        assert.deepEqual(await readdir(dir), []);
        await mkdir(options.agentHome);
        await mkdir(options.codexHome);
        await writeFile(join(options.codexHome, 'config.toml'), toml.stringify({
            model: 'OneYes-中文模型', model_provider: 'oneyes', model_reasoning_effort: 'high',
            sqlite_home: options.codexHome, check_for_update_on_startup: false,
            model_providers: { oneyes: { name: 'OneYes', base_url: 'http://127.0.0.1:1/v1', wire_api: 'responses' } },
        }));
        const workspaceDirectory = join(dir, 'workspace');
        await mkdir(workspaceDirectory);
        const canonicalWorkspace = await realpath(workspaceDirectory);
        const workspacePath = join(dir, 'workspace-alias');
        await symlink(canonicalWorkspace, workspacePath, process.platform === 'win32' ? 'junction' : 'dir');
        const paginated = await saveCodexHistory(options.codexHome, canonicalWorkspace, 'paginated');
        const legacy = await saveCodexHistory(options.codexHome, canonicalWorkspace, 'legacy');
        const otherWorkspace = join(dir, 'other-workspace');
        await mkdir(otherWorkspace);
        const other = await saveCodexHistory(options.codexHome, await realpath(otherWorkspace), 'legacy');
        const workspace = { workspacePath, activeThreadId: paginated.threadId, pinnedThreadIds: [paginated.threadId] };
        await writeFile(join(options.agentHome, 'canvas-agent.json'), JSON.stringify({ ...settings, url: `http://127.0.0.1:${port}`, origins: ['oneyes-canvas://app', 'https://bound.example'], workspace }));
        const [connection, duplicate] = await Promise.all([agent.setup(), agent.setup()]);
        assert.deepEqual(connection, duplicate);
        assert.equal(connection.configured, true);
        const persisted = JSON.parse(await readFile(join(options.agentHome, 'canvas-agent.json'), 'utf8'));
        assert.equal(persisted.token, settings.token);
        assert.deepEqual(persisted.origins, ['https://bound.example']);
        assert.deepEqual(persisted.workspace, workspace);
        const unauthorized = await fetch(`${connection.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        assert.equal(unauthorized.status, 401);
        const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-canvas-agent-token': connection.token };
        const rpc = async (method, params = {}) => {
            const response = await fetch(`${connection.url}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
            assert.equal(response.status, 200);
            return response.json();
        };
        assert.equal((await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } })).result.serverInfo.name, 'canvas-agent');
        assert.ok((await rpc('tools/list')).result.tools.some(tool => tool.name === 'canvas_get_state'));
        // A second manager can reconnect without spawning or terminating an existing compatible service.
        const restored = createAgent(options);
        assert.deepEqual(await restored.restore(), connection);
        restored.stop();
        assert.equal((await rpc('tools/list')).result.tools.length > 0, true);
        agent.stop();
        await new Promise(resolve => setTimeout(resolve, 300));
        agent = createAgent(options);
        assert.deepEqual(await agent.restore(), connection);
        const cli = require.resolve('../canvas-agent/node_modules/@openai/codex/bin/codex.js');
        const { execFile } = require('node:child_process');
        const { promisify } = require('node:util');
        const { stdout } = await promisify(execFile)(process.execPath, [cli, 'mcp', 'get', 'infinite-canvas', '--json'], { env: { ...process.env, CODEX_HOME: options.codexHome } });
        assert.equal(JSON.parse(stdout).transport.url, `${connection.url}/mcp`);
        // A real thread must discover canvas tools even with an unavailable inherited proxy.
        // No login, model turns, user config, or paid requests are needed.
        const script = `const {CodexAppClient}=await import('./canvas-agent/dist/agent/codex-client.js');const events=[];const c=await CodexAppClient.start((type,value)=>{if(type==='agent_bootstrap')events.push(value)},()=>{});const models=await c.listModels(${JSON.stringify(dir)});const model=models.data.find(m=>m.isDefault);if(model?.model!=='OneYes-中文模型'||model.defaultReasoningEffort!=='high')throw Error('Effective model discovery failed');const thread=await c.startThread(${JSON.stringify(dir)},'request',true);const status=await c.request('mcpServerStatus/list',{threadId:thread.id,limit:100,detail:'toolsAndAuthOnly'});const canvas=status.data.find(s=>s.name==='infinite-canvas');if(events.some(e=>e.name==='infinite-canvas'&&e.status==='failed')||!canvas?.tools?.canvas_get_state)throw Error('Canvas MCP handshake/tools failed');console.log('CODEX_APP_SERVER_READY');process.exit(0);`;
        const proxy = 'http://127.0.0.1:1';
        const started = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, CODEX_HOME: options.codexHome, ONEYES_CANVAS_AGENT_HOME: options.agentHome, ONEYES_DESKTOP_AGENT: '1', HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NO_PROXY: '', no_proxy: '' }, timeout: 20_000 });
        assert.ok(started.stdout.includes('CODEX_APP_SERVER_READY'));

        const codexRequest = async (path, method = 'POST') => {
            const response = await fetch(`${connection.url}/agent/codex/${path}`, { method, headers: { ...headers, accept: 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) });
            const result = await response.json();
            assert.equal(response.status, 200, result.error);
            return result;
        };
        const initialized = await codexRequest('initialize');
        assert.equal(initialized.conversation.status, 'ready');
        assert.equal(initialized.conversation.threadId, paginated.threadId);
        assert.deepEqual(initialized.workspace, workspace);
        for (const history of [paginated, legacy]) {
            const path = `threads/${history.threadId}`;
            const restored = await codexRequest(`${path}/resume`);
            assert.equal(restored.thread.id, history.threadId);
            assert.equal(restored.conversation.status, 'ready');
            if (history === paginated) {
                assert.ok(restored.thread.turns.some(turn => turn.items.some(item => item.type === 'subAgentActivity' && item.kind === 'completed')));
            }
            const loaded = await codexRequest(path, 'GET');
            assert.equal(loaded.historyReady, true);
            assert.deepEqual(loaded.settledTurnIds, [history.turnId]);
            assert.deepEqual(loaded.messages.map(({ role, text }) => ({ role, text })), savedMessages);
        }
        const rejected = await fetch(`${connection.url}/agent/codex/threads/${other.threadId}`, { headers: { ...headers, accept: 'application/json' } });
        assert.equal(rejected.ok, false);
        assert.match((await rejected.json()).error, /不属于当前画布工作空间/);
    } finally { agent.stop(); await new Promise(resolve => setTimeout(resolve, 300)); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('an unexpected exit after the desktop Agent is ready reports the actual exit code once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-agent-exit-'));
    const port = await new Promise(resolve => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    const agentHome = join(dir, 'agent'), runtime = join(dir, 'runtime');
    const errors = [];
    let notify;
    const exited = new Promise(resolve => { notify = resolve; });
    const agent = createAgent({ directory: dir, agentHome, codexHome: join(dir, 'codex'), runtime, onError: (error, stage) => { errors.push({ error, stage }); notify(); } });
    try {
        await mkdir(agentHome);
        await mkdir(join(runtime, 'dist'), { recursive: true });
        await writeFile(join(agentHome, 'canvas-agent.json'), JSON.stringify({ ...settings, url: `http://127.0.0.1:${port}` }));
        await writeFile(join(runtime, 'dist/index.js'), `
            const config = require('./../../agent/canvas-agent.json');
            const server = require('node:http').createServer((req, res) => {
                if (req.url === '/exit') return res.end('ok', () => process.exit(17));
                res.end(JSON.stringify({ desktopBridge: 1, protocolVersion: 6 }));
            });
            server.listen(Number(process.env.PORT), '127.0.0.1', () => process.send({ type: 'ready', ...config }));
        `);
        const connection = await agent.pluginConnect();
        await (await fetch(connection.url + '/exit')).text();
        await exited;
        assert.equal(errors.length, 1);
        assert.equal(errors[0].stage, 'crash');
        assert.equal(errors[0].error.diagnosticOperation, 'agent-request');
        assert.deepEqual(errors[0].error.diagnosis, { phase: 'exit', reason: 'process-exit', transport: 'local', exit_code: 17 });
    } finally { agent.stop(); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test('startup config and module errors retain their cause, preserve originals and allow retry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-agent-startup-'));
    const port = await new Promise(resolve => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); }); });
    const options = { directory: dir, agentHome: join(dir, 'agent'), codexHome: join(dir, 'codex'), runtime: resolve('canvas-agent') };
    const errors = [];
    const agent = createAgent({ ...options, onError: error => errors.push(error) });
    let broken;
    try {
        await mkdir(options.agentHome); await mkdir(options.codexHome);
        const agentFile = join(options.agentHome, 'canvas-agent.json'), codexFile = join(options.codexHome, 'config.toml');
        const original = JSON.stringify({ ...settings, url: `http://127.0.0.1:${port}`, origins: ['oneyes-canvas://app.evil'] });
        await writeFile(agentFile, original); await writeFile(codexFile, 'model="preserved"\n');
        await assert.rejects(agent.setup(), error => error.code === 'ERR_AGENT_CONFIG' && /配置无效/.test(error.message) && !/端口/.test(error.message));
        assert.equal(await readFile(agentFile, 'utf8'), original);
        assert.equal(await readFile(codexFile, 'utf8'), 'model="preserved"\n');
        // Copy only the real bootstrap: missing dynamic imports must be reported through IPC.
        const runtime = join(dir, 'runtime'); await mkdir(join(runtime, 'dist'), { recursive: true });
        await writeFile(join(runtime, 'package.json'), '{"type":"module"}');
        await writeFile(join(runtime, 'dist/index.js'), await readFile(resolve('canvas-agent/dist/index.js')));
        broken = createAgent({ ...options, runtime, onError: error => errors.push(error) });
        await assert.rejects(broken.setup(), error => error.code === 'ERR_MODULE_NOT_FOUND' && /依赖缺失/.test(error.message) && !error.message.includes(dir));
        await writeFile(join(runtime, 'dist/index.js'), 'process.exit(1)');
        await assert.rejects(broken.setup(), error => {
            assert.equal(error.code, 'ERR_AGENT_EXIT'); assert.match(error.message, /进程意外退出/);
            assert.equal(error.diagnosticOperation, 'agent-initialize');
            assert.deepEqual(error.diagnosis, { phase: 'exit', reason: 'process-exit', transport: 'local', exit_code: 1 });
            return true;
        });
        await writeFile(agentFile, JSON.stringify({ ...settings, url: `http://127.0.0.1:${port}`, origins: ['oneyes-canvas://app'] }));
        assert.equal((await agent.setup()).configured, true);
        assert.equal(toml.parse(await readFile(codexFile, 'utf8')).model, 'preserved');
        assert.deepEqual(JSON.parse(await readFile(agentFile, 'utf8')).origins, []);
        assert.deepEqual(errors, []);
    } finally { agent.stop(); broken?.stop(); await new Promise(resolve => setTimeout(resolve, 300)); await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});
