import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { createRealtimeVoice } from '../desktop/realtime-voice.cjs';

const model = 'grok-voice-3.0';
const publicRequest = 'c0e65b03-6ab4-4899-be52-67aabf24a5b2';
const publicSession = '78ed3e37c09f4fe6b3ebd12d60195f01';
const account = {
    accountId: 42, settings: { proxyEnabled: false },
    channel: { id: 'oneyes-audio', apiFormat: 'openai', baseUrl: 'https://oneyes.ai', apiKey: 'fixture-key',
        oneYes: { platform: 'grok', groupId: 25 } },
};

function localVault(initial) {
    let data = initial && JSON.stringify(initial);
    return { read: async () => data, write: async value => { data = value; } };
}

async function loopback(t, status = 101, code) {
    const http = createServer();
    const websocket = new WebSocketServer({ noServer: true });
    const requests = [];
    const fromClient = [];
    websocket.on('headers', headers => {
        headers.push('X-Request-ID: ' + publicRequest, 'X-OneYes-Realtime-Session-ID: ' + publicSession, 'X-OneYes-Receipt: hidden-fixture-value');
    });
    http.on('upgrade', (req, socket, head) => {
        requests.push({ path: req.url, authorization: req.headers.authorization, protocol: req.headers['sec-websocket-protocol'] });
        if (status !== 101) {
            const body = JSON.stringify({ error: { code, message: 'private.test 10.0.0.99 fixture-key hidden signature' } });
            socket.end(`HTTP/1.1 ${status} Fixture\r\nConnection: close\r\nX-Request-ID: ${publicRequest}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
            return;
        }
        websocket.handleUpgrade(req, socket, head, client => {
            websocket.emit('connection', client);
            client.on('message', data => {
                const event = JSON.parse(data);
                fromClient.push(event);
                if (event.type === 'session.update') client.send(JSON.stringify({ type: 'session.updated' }));
                if (event.type === 'response.create') {
                    client.send(JSON.stringify({ type: 'response.output_audio.delta', delta: 'AQABAA==' }));
                    client.send(JSON.stringify({ type: 'response.output_audio_transcript.delta', delta: '模拟回复' }));
                    client.send(JSON.stringify({ type: 'response.done', response: { status: 'completed', balance: 'hidden-fixture-value' } }));
                }
            });
        });
    });
    http.listen(0, '127.0.0.1');
    await once(http, 'listening');
    t.after(async () => {
        for (const client of websocket.clients) client.terminate();
        await Promise.all([new Promise(resolve => websocket.close(resolve)), new Promise(resolve => http.close(resolve))]);
    });
    return { websocket, requests, fromClient, openSocket(url, options) {
        assert.equal(url.href, 'wss://api.oneyes.ai/v1/realtime?model=' + model);
        assert.equal(options.followRedirects, false);
        return new WebSocket('ws://127.0.0.1:' + http.address().port + url.pathname + url.search, options);
    } };
}

function monitor(input) {
    const events = [];
    let observer;
    const voice = createRealtimeVoice({ vault: localVault(), credentials: async () => account,
        listModels: async () => [{ id: model }], ...input, emit: event => { events.push(event); observer?.(); } });
    async function wait(predicate) {
        if (!events.some(predicate)) await new Promise(resolve => { observer = () => { if (events.some(predicate)) resolve(); }; });
        observer = undefined;
        return events.find(predicate);
    }
    return { voice, events, wait };
}

test('realtime opens once through the fixed site, relays only supported events and retains a public session ID', { timeout: 5000 }, async t => {
    const server = await loopback(t);
    let identity = account;
    const { voice, events, wait } = monitor({ openSocket: server.openSocket, credentials: async () => identity });
    const { id } = await voice.start(model);
    assert.ok(id);
    await wait(event => event.type === 'ready');
    assert.equal(voice.canRecord(id), true);
    assert.deepEqual(server.requests, [{ path: '/v1/realtime?model=' + model, authorization: 'Bearer fixture-key', protocol: undefined }]);
    assert.deepEqual(server.fromClient[0].session, { voice: 'eve', turn_detection: null,
        audio: { input: { format: { type: 'audio/pcm', rate: 24000 } }, output: { format: { type: 'audio/pcm', rate: 24000 } } } });
    assert.equal(voice.send(id, 'audio', new Uint8Array([1, 0, 1, 0])), true);
    assert.equal(voice.send(id, 'commit'), true);
    assert.equal(voice.send(id, 'text', 'duplicate prohibited while replying'), false);
    await wait(event => event.type === 'turn');
    assert.deepEqual(server.fromClient.slice(1).map(event => event.type), ['input_audio_buffer.append', 'input_audio_buffer.commit', 'response.create']);
    assert.deepEqual([...events.find(event => event.type === 'audio').audio], [1, 0, 1, 0]);
    assert.equal(events.find(event => event.type === 'text').text, '模拟回复');
    assert.equal(voice.send(id, 'text', '由用户手动发送'), true);
    await once([...server.websocket.clients][0], 'message');
    voice.stop(id);
    await wait(event => event.state === 'ended');
    const [record] = await voice.history();
    assert.equal(record.requestId, publicRequest);
    assert.equal(record.siteSessionId, publicSession);
    assert.doesNotMatch(JSON.stringify({ events, record }), /fixture-key|hidden-fixture-value|scope/);
    assert.deepEqual(await voice.start(model, id), { reason: 'busy' });
    identity = { ...account, accountId: 24 };
    assert.deepEqual(await voice.history(), []);
    assert.equal(server.requests.length, 1);
});

test('unpublished models, changed credentials and an unrelated group cannot open a socket', { timeout: 5000 }, async () => {
    let identity = account;
    let models = [{ id: model + ' ' }];
    const { voice } = monitor({ credentials: async () => identity, listModels: async () => models,
        openSocket: () => assert.fail('an unapproved key must never open a socket') });
    assert.deepEqual(await voice.start(model), { reason: 'key' });
    models = [{ id: model }];
    identity = { ...account, channel: { ...account.channel, oneYes: { platform: 'grok', groupId: 21 } } };
    assert.deepEqual(await voice.start(model), { reason: 'key' });
    let unblock;
    let checked;
    const verifying = new Promise(resolve => { checked = resolve; });
    const pending = monitor({ credentials: async () => account, listModels: () => { checked(); return new Promise(resolve => { unblock = resolve; }); },
        openSocket: () => assert.fail('rotation cancelled the original request') }).voice;
    const id = randomUUID();
    const result = pending.start(model, id);
    await verifying;
    pending.stop(id);
    unblock(models);
    assert.deepEqual(await result, { reason: 'stopped' });
});

test('unknown, capacity and verified pre-start errors preserve distinct safe outcomes without redial', { timeout: 5000 }, async t => {
    for (const [status, code, state, reason] of [
        [409, 'realtime_outcome_unknown', 'review', 'unknown'],
        [503, 'realtime_not_started', 'rejected', 'notStarted'],
        [429, 'rate_limit_exceeded', 'rejected', 'limited'],
        [503, 'api_error', 'review', 'unknown'],
    ]) {
        const server = await loopback(t, status, code);
        const { voice, wait } = monitor({ openSocket: server.openSocket });
        assert.ok((await voice.start(model)).id);
        await wait(event => event.state === state);
        const [record] = await voice.history();
        assert.equal(record.reason, reason);
        assert.equal(record.requestId, publicRequest);
        assert.doesNotMatch(JSON.stringify(record), /private\.test|10\.0\.0|fixture-key|signature/);
        assert.equal(server.requests.length, 1);
    }
});

test('restarting during an open connection retains a review record and does not open another socket', async () => {
    const id = randomUUID();
    const active = { id, model, state: 'open', requestId: publicRequest, createdAt: Date.now(),
        scope: createHash('sha256').update('account:42').digest('hex') };
    const { voice } = monitor({ vault: localVault({ active, records: [] }), openSocket: () => assert.fail('startup must not dial') });
    const [record] = await voice.history();
    assert.deepEqual(record, { id, model, requestId: publicRequest, siteSessionId: undefined, createdAt: active.createdAt, state: 'review', reason: 'unknown' });
    assert.deepEqual(await voice.start(model, id), { reason: 'busy' });
});
