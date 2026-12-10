const WebSocket = require('ws');
const { randomUUID, createHash } = require('node:crypto');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const models = new Set(['grok-voice-latest', 'grok-voice-3.0']);
const MAX_SESSION_SECONDS = 600;
// The public bridge accepts at most 1 MiB per event.
const EVENT_BYTES = 1024 * 1024;
const safeId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value : undefined;
const safeSession = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : undefined;
const visibleRecord = ({ id, model, requestId, siteSessionId, state, reason, createdAt }) => ({ id, model, requestId, siteSessionId, state, reason, createdAt });
const uncertainCodes = new Set(['realtime_outcome_unknown', 'audio_outcome_unknown', 'realtime_usage_unavailable', 'audio_usage_unavailable', 'realtime_settlement_pending', 'realtime_session_exists']);
const hash = value => createHash('sha256').update(value).digest('hex');
const scopeFor = ({ channel, accountId }) => Number.isSafeInteger(accountId) && accountId > 0 ? hash(`account:${accountId}`)
    : channel?.apiKey?.trim() ? hash(`audio-key:${channel.apiKey.trim()}`) : undefined;

function realtimeAgent(settings, parseProxy) {
    if (settings.proxyEnabled !== true) return;
    if (settings.proxyMode !== 'upstream') throw new Error('proxy');
    const url = parseProxy({ url: settings.upstreamProxyUrl, username: settings.upstreamProxyUsername, password: settings.upstreamProxyPassword });
    return url.protocol.startsWith('socks') ? new SocksProxyAgent(url) : new HttpsProxyAgent(url);
}

function createRealtimeVoice({ vault, credentials, listModels, parseProxy, emit, openSocket = (url, options) => new WebSocket(url, options) }) {
    let active;
    let pendingWrite = Promise.resolve();
    const read = async () => JSON.parse(await vault.read() || '{"records":[],"active":null}');
    const write = (record, final = false) => {
        const current = { ...visibleRecord(record), scope: record.scope };
        const next = pendingWrite.then(async () => {
            const data = await read();
            if (final) data.records = [...data.records.filter(item => item.id !== current.id), current];
            data.active = final ? null : current;
            await vault.write(JSON.stringify(data));
        });
        pendingWrite = next.catch(() => {});
        return next;
    };
    const initialize = (async () => {
        const data = await read();
        if (data.active) await write({ ...data.active, state: 'review', reason: 'unknown' }, true);
    })();
    initialize.catch(() => {});
    const finish = (record, state, reason) => {
        if (record.final) return record.final;
        clearTimeout(record.timer);
        record.agent?.destroy();
        Object.assign(record, { state, reason });
        record.final = write(record, true).catch(() => {
            record.state = 'review';
            record.reason = 'unknown';
        }).then(() => {
            if (active === record) active = undefined;
            emit({ type: 'state', ...visibleRecord(record) });
        });
        return record.final;
    };
    function stop(expectedId, reason = 'ended') {
        const record = active;
        if (!record || (expectedId && record.id !== expectedId) || record.final) return;
        if (!record.socket) {
            record.cancelled = true;
            return;
        }
        record.stopReason = reason;
        if (record.socket.readyState === WebSocket.OPEN) record.socket.close(1000);
        else if (record.socket.readyState === WebSocket.CONNECTING) record.socket.terminate();
    }
    function receive(record, raw, binary) {
        if (active !== record || record.final || !record.ready || binary || raw.length > EVENT_BYTES) return;
        let value;
        try { value = JSON.parse(raw.toString()); } catch { return; }
        const id = record.id;
        switch (value?.type) {
            case 'session.updated':
                record.configured = true;
                emit({ id, type: 'ready' });
                break;
            case 'response.output_audio.delta':
            case 'response.audio.delta':
                if (typeof value.delta === 'string' && value.delta.length % 4 === 0) {
                    const bytes = Buffer.from(value.delta, 'base64');
                    if (bytes.length && bytes.length % 2 === 0) emit({ id, type: 'audio', audio: bytes });
                }
                break;
            case 'response.output_audio_transcript.delta':
            case 'response.audio_transcript.delta':
            case 'response.output_text.delta':
            case 'response.text.delta':
                if (typeof value.delta === 'string') emit({ id, type: 'text', text: value.delta });
                break;
            case 'response.done':
                record.pendingTurn = false;
                emit({ id, type: 'turn', failed: value.response?.status === 'failed' });
                break;
            case 'error':
                record.pendingTurn = false;
                if (uncertainCodes.has(value.error?.code)) {
                    record.socket.terminate();
                    void finish(record, 'review', 'unknown');
                } else if (!record.configured) {
                    record.socket.close(1000);
                    void finish(record, 'review', 'unknown');
                } else emit({ id, type: 'turn', failed: true });
                break;
        }
    }
    async function start(model, sessionId = randomUUID()) {
        if (!models.has(model) || !safeId(sessionId)) return { reason: 'key' };
        if (active) return { reason: 'busy' };
        const record = { id: sessionId, model, state: 'connecting', createdAt: Date.now() };
        active = record;
        try {
            await initialize;
            if ((await read()).records.some(item => item.id === sessionId)) throw Error('busy');
            const identity = await credentials();
            const { channel, settings } = identity;
            const key = channel?.apiKey?.trim();
            if (!key || channel.apiFormat !== 'openai' || !['https://oneyes.ai', 'https://api.oneyes.ai'].includes(channel.baseUrl) ||
                channel.oneYes && (channel.oneYes.platform !== 'grok' || channel.oneYes.groupId !== 25)) throw Error('key');
            record.fingerprint = hash(key);
            record.scope = scopeFor(identity);
            let available;
            try { available = await listModels(key, true); }
            catch (error) { throw Error([401, 403].includes(error?.status) ? 'key' : 'verify'); }
            if (!available.some(item => item.id === model)) throw Error('key');
            const current = await credentials();
            if (current.channel?.apiKey?.trim() !== key || scopeFor(current) !== record.scope) record.cancelled = true;
            try { record.agent = realtimeAgent(settings, parseProxy); } catch { throw Error('proxy'); }
            if (record.cancelled) throw Error('stopped');
            await write(record);
            if (record.cancelled) {
                await finish(record, 'rejected', 'stopped');
                return { reason: 'stopped' };
            }
            const url = new URL('wss://api.oneyes.ai/v1/realtime');
            url.searchParams.set('model', model);
            record.socket = openSocket(url, { headers: { Authorization: 'Bearer ' + key },
                agent: record.agent, followRedirects: false, maxPayload: EVENT_BYTES, perMessageDeflate: false });
            const socket = record.socket;
            const readHeaders = response => {
                record.requestId = safeId(response.headers['x-request-id']);
                record.siteSessionId = safeSession(response.headers['x-oneyes-realtime-session-id']);
            };
            socket.on('upgrade', readHeaders);
            socket.on('open', () => {
                record.ready = true;
                if (record.stopReason) { socket.close(1000); return; }
                record.state = 'open';
                record.timer = setTimeout(() => stop(record.id, 'limit'), MAX_SESSION_SECONDS * 1000);
                record.timer.unref?.();
                emit({ type: 'state', ...visibleRecord(record) });
                socket.send(JSON.stringify({ type: 'session.update', session: { voice: 'eve', turn_detection: null,
                    audio: { input: { format: { type: 'audio/pcm', rate: 24000 } }, output: { format: { type: 'audio/pcm', rate: 24000 } } } } }), error => {
                    if (error) { socket.terminate(); void finish(record, 'review', 'unknown'); }
                });
                void write(record).catch(() => { socket.terminate(); void finish(record, 'review', 'unknown'); });
            });
            socket.on('message', (raw, binary) => receive(record, raw, binary));
            socket.on('unexpected-response', (_request, response) => {
                readHeaders(response);
                const status = response.statusCode;
                const chunks = [];
                let bytes = 0;
                response.on('data', chunk => {
                    bytes += chunk.length;
                    if (bytes <= EVENT_BYTES) chunks.push(chunk);
                });
                response.once('end', () => {
                    let code;
                    try { code = JSON.parse(Buffer.concat(chunks)).error?.code; } catch { /* Unrecognized responses remain unconfirmed. */ }
                    const uncertain = uncertainCodes.has(code) || status === 409;
                    const notStarted = !uncertain && ['realtime_not_started', 'audio_not_started'].includes(code);
                    const billing = !uncertain && code === 'billing_service_error';
                    const denied = !uncertain && (status === 401 || status === 403 || status === 404);
                    const limited = status === 429 && !uncertain;
                    void finish(record, notStarted || denied || limited || billing ? 'rejected' : 'review',
                        notStarted ? 'notStarted' : billing ? 'billing' : limited ? 'limited' : denied ? 'key' : 'unknown');
                    socket.terminate();
                });
                response.once('error', () => { void finish(record, 'review', 'unknown'); socket.terminate(); });
            });
            socket.on('error', () => { void finish(record, 'review', 'unknown'); });
            socket.on('close', code => {
                const normal = record.ready && code === 1000;
                void finish(record, normal ? 'ended' : 'review', normal ? record.stopReason || 'ended' : 'unknown');
            });
            return { id: record.id };
        } catch (error) {
            record.agent?.destroy();
            if (active === record) active = undefined;
            const known = ['key', 'proxy', 'stopped', 'verify', 'busy'].includes(error?.message);
            if (!known) await finish(record, 'review', 'unknown');
            return { reason: known ? error.message : 'unknown' };
        }
    }
    function send(id, type, value) {
        const record = active;
        if (!canRecord(id)) return false;
        const sendEvent = event => {
            const data = JSON.stringify(event);
            if (Buffer.byteLength(data) > EVENT_BYTES) return false;
            record.socket.send(data, error => {
                if (error) { record.socket.terminate(); void finish(record, 'review', 'unknown'); }
            });
            return true;
        };
        if (record.pendingTurn) return false;
        if (type === 'text' && typeof value === 'string' && value.trim()) {
            record.pendingTurn = sendEvent({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: value }] } }) &&
                sendEvent({ type: 'response.create' });
            return record.pendingTurn;
        }
        if (type === 'audio' && value instanceof Uint8Array && value.byteLength > 0 && value.byteLength < EVENT_BYTES / 2 && value.byteLength % 2 === 0) {
            return sendEvent({ type: 'input_audio_buffer.append', audio: Buffer.from(value).toString('base64') });
        }
        if (type === 'commit') {
            record.pendingTurn = sendEvent({ type: 'input_audio_buffer.commit' }) && sendEvent({ type: 'response.create' });
            return record.pendingTurn;
        }
        if (type === 'clear') return sendEvent({ type: 'input_audio_buffer.clear' });
        return false;
    }
    function canRecord(id) {
        return Boolean(active && active.id === id && active.configured && !active.final && !active.stopReason && active.socket.readyState === WebSocket.OPEN);
    }
    return { start, stop, send, canRecord,
        async history() {
            await initialize;
            await pendingWrite;
            const scope = scopeFor(await credentials());
            return !scope ? [] : (await read()).records.filter(item => item.scope === scope).toReversed().map(visibleRecord);
        },
        checkKey(key) {
            if (active?.fingerprint && active.fingerprint !== hash(key || '')) stop();
        },
        async close() {
            const record = active;
            if (!record) return;
            stop(record.id);
            if (record.socket) {
                record.socket.terminate();
                await finish(record, 'review', 'unknown');
            }
        },
    };
}
module.exports = { createRealtimeVoice };
