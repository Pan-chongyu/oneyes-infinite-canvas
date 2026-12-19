import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
const require = createRequire(import.meta.url);
const { createAccount, brokerCall } = require('../desktop/account.cjs');
const memory = () => { let value; return { read: async () => value, write: async v => { value = v; } }; };
const ok = data => Response.json({ code: 0, data });
const user = { id: 7, email: 'test@example.test', password: 'must-not-return' };
const inlineAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const remoteAvatar = 'https://images.example.test/profile.png';
test('standalone login, 2FA and rotating refresh survive restart without saving password or exposing tokens', async () => {
    const vault = memory(), calls = [];
    const fetcher = async (url, options) => {
        assert.ok(url.startsWith('https://oneyes.ai/api/v1/')); assert.equal(options.redirect, 'manual');
        calls.push(url);
        if (url.endsWith('/settings/public')) return ok({});
        if (url.endsWith('/auth/login')) return ok({ requires_2fa: true, temp_token: 'challenge-test' });
        if (url.endsWith('/auth/login/2fa')) { assert.equal(JSON.parse(options.body).temp_token, 'challenge-test'); return ok({ access_token: 'access-test', refresh_token: 'refresh-test', user }); }
        if (url.endsWith('/auth/refresh')) return ok({ access_token: 'new-access-test', refresh_token: 'rotated-test' });
        if (url.endsWith('/auth/me')) {
            if (options.headers.Authorization === 'Bearer access-test') return ok({ ...user, avatar_url: inlineAvatar });
            assert.equal(options.headers.Authorization, 'Bearer new-access-test');
            return ok({ ...user, avatar_url: remoteAvatar });
        }
        throw new Error('unexpected');
    };
    const account = createAccount({ vault, fetcher, broker: async () => { throw new Error('offline'); } });
    assert.equal((await account.call('restore')).user, null);
    assert.deepEqual(await account.call('login', { email: user.email, password: 'password-test' }), { requires_2fa: true });
    const session = await account.call('login_2fa', { code: '123456' });
    assert.equal(session.user.id, 7); assert.equal(session.source, 'login'); assert.ok(!JSON.stringify(session).includes('token'));
    assert.equal(session.user.avatar_url, inlineAvatar);
    assert.equal(JSON.parse(await vault.read()).user.avatar_url, inlineAvatar);
    assert.equal(calls.filter(url => url.endsWith('/auth/me')).length, 1);
    assert.ok(!(await vault.read()).includes('password'));
    const restored = await createAccount({ vault, fetcher }).call('restore');
    assert.equal(restored.user.id, 7); assert.equal(JSON.parse(await vault.read()).refresh_token, 'rotated-test');
    assert.equal(restored.user.avatar_url, remoteAvatar);
    await assert.rejects(account.call('delete_key', { account_id: 7 }), /不支持/);
    await assert.rejects(account.call('keys', { account_id: 8 }), /账号已变更/);
});
test('account requests prefer the direct route and safely fall back on transport errors', async () => {
    const vault = memory(), urls = [];
    const fetcher = async (url) => {
        urls.push(url);
        if (url.startsWith('https://oneyes.ai/')) throw new Error('direct route unavailable');
        return ok({});
    };
    const account = createAccount({ vault, fetcher });
    await account.call('settings');
    assert.ok(urls[0].startsWith('https://oneyes.ai/api/v1/'));
    assert.ok(urls[1].startsWith('https://api.oneyes.ai/api/v1/'));
});
test('account never replays a write after an HTTP response', async () => {
    const urls = [];
    const account = createAccount({ vault: memory(), fetcher: async (url) => {
        urls.push(url);
        return new Response(JSON.stringify({ code: 1, message: 'rejected' }), { status: 500, headers: { 'content-type': 'application/json' } });
    } });
    await assert.rejects(account.call('login_2fa', { code: '123456' }));
    assert.equal(urls.length, 1);
    assert.ok(urls[0].startsWith('https://oneyes.ai/'));
});
test('desktop sharing binds every key operation to the account and disconnecting never logs out the host', async () => {
    const vault = memory(), calls = [];
    let currentUser = { ...user, avatar_url: inlineAvatar };
    const broker = async (operation, args, accountId) => {
        calls.push(operation);
        if (operation === 'profile') return currentUser;
        assert.equal(accountId, 7); return { items: [], total: 0 };
    };
    const account = createAccount({ vault, broker, fetcher: () => { throw new Error('must not request tokens'); } });
    const restored = await account.call('restore');
    assert.equal(restored.source, 'desktop');
    assert.equal(restored.user.avatar_url, inlineAvatar);
    assert.deepEqual(calls, ['profile']);
    currentUser = { ...user, avatar_url: 'file:///private/image.png' };
    assert.equal((await account.call('restore')).user.avatar_url, null);
    currentUser = { ...user, avatar_url: remoteAvatar };
    assert.equal((await account.call('reuse')).user.avatar_url, remoteAvatar);
    await account.call('keys', { account_id: 7, page: 1 });
    currentUser = { ...user, id: 8 };
    await assert.rejects(account.call('restore'), /账号已变更/);
    await account.call('logout');
    assert.equal((await account.call('restore')).user, null); assert.ok(!calls.includes('logout'));
    assert.ok(!JSON.stringify(await vault.read()).includes('refresh_token'));
});
test('account redirects fail closed and corrupt sessions are preserved', async () => {
    const vault = memory();
    await vault.write('{bad');
    await assert.rejects(createAccount({ vault }).call('restore'));
    assert.equal(await vault.read(), '{bad');
    const account = createAccount({ vault: memory(), fetcher: async () => new Response(null, { status: 302 }) });
    await assert.rejects(account.call('login', {}), /重定向/);
});
test('Canvas key creation uses exact platform and group pairs including Grok Video, JEV and Gemini', async () => {
    const vault = memory(), created = [];
    const fetcher = async (url, options) => {
        if (url.endsWith('/settings/public')) return ok({});
        if (url.endsWith('/auth/login')) return ok({ access_token: 'access-test', user });
        if (url.endsWith('/groups/available')) return ok([
            { id: 4, name: 'Video', platform: 'Grok' },
            { id: 5, name: 'Video', platform: 'MiniMax' },
            { id: 18, name: 'JEV', platform: 'TypeSafe' },
            { id: 19, name: 'JEV', platform: 'OpenAI' },
            { id: 20, name: 'JEV-test', platform: 'TypeSafe' },
            { id: 21, name: 'Gemini', platform: 'Gemini' },
            { id: 22, name: 'Gemini', platform: 'OpenAI' },
            { id: 23, name: 'Gemini-test', platform: 'Gemini' },
        ]);
        if (url.endsWith('/keys') && options.method === 'POST') {
            const payload = JSON.parse(options.body);
            created.push(payload);
            return ok({ id: 9, name: payload.name, key: 'grok-video-key', status: 'active', group_id: payload.group_id });
        }
        throw new Error('unexpected request');
    };
    const account = createAccount({ vault, fetcher });
    await account.call('login', { email: user.email, password: 'password-test' });
    const key = await account.call('create_key', { account_id: 7, group_id: 4 });
    assert.equal(key.group_id, 4);
    assert.deepEqual(created, [{ name: 'Canvas_无限画布', group_id: 4 }]);
    await assert.rejects(account.call('create_key', { account_id: 7, group_id: 5 }), /不能用于 Canvas/);
    assert.equal(created.length, 1);
    assert.equal((await account.call('create_key', { account_id: 7, group_id: 18 })).group_id, 18);
    await assert.rejects(account.call('create_key', { account_id: 7, group_id: 19 }), /不能用于 Canvas/);
    await assert.rejects(account.call('create_key', { account_id: 7, group_id: 20 }), /不能用于 Canvas/);
    assert.equal((await account.call('create_key', { account_id: 7, group_id: 21 })).group_id, 21);
    for (const id of [22, 23]) await assert.rejects(account.call('create_key', { account_id: 7, group_id: id }), /不能用于 Canvas/);
    assert.deepEqual(created.map(item => item.group_id), [4, 18, 21]);
});
for (const [groupId, platform, name] of [[25, 'Grok', '音频'], [24, 'Composite', '复合模型平台']]) test(`standalone ${name} setup uses the official group and one idempotency key across transport fallback`, async () => {
    const writes = [];
    const account = createAccount({ vault: memory(), fetcher: async (url, options) => {
        const { hostname, pathname } = new URL(url);
        if (pathname.endsWith('/settings/public')) return ok({});
        if (pathname.endsWith('/auth/login')) return ok({ access_token: 'access-test', user });
        if (pathname.endsWith('/auth/me')) return ok(user);
        if (pathname.endsWith('/groups/available')) return ok([
            { id: groupId, name, platform }, { id: 26, name, platform },
        ]);
        assert.equal(pathname, '/api/v1/keys');
        assert.equal(options.method, 'POST');
        writes.push({ hostname, id: options.headers['Idempotency-Key'], body: JSON.parse(options.body) });
        if (hostname === 'oneyes.ai') throw new Error('first response lost');
        return ok({ id: 9, group_id: groupId, name: 'Canvas_无限画布', status: 'active', key: 'fixture-key' });
    } });
    await account.call('login');
    await assert.rejects(account.call('create_key', { account_id: 7, group_id: 26 }), /不能用于 Canvas/);
    assert.equal(writes.length, 0);
    assert.equal((await account.call('create_key', { account_id: 7, group_id: groupId })).group_id, groupId);
    assert.deepEqual(writes.map(write => write.hostname), ['oneyes.ai', 'api.oneyes.ai']);
    assert.match(writes[0].id, /^[a-f0-9-]{36}$/);
    assert.equal(writes[1].id, writes[0].id);
    assert.deepEqual(writes.map(write => write.body), Array(2).fill({ name: 'Canvas_无限画布', group_id: groupId }));
});
test('native broker uses OS-local IPC and a capability instead of passing credentials in URLs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'canvas-broker-'));
    const secret = randomBytes(32).toString('base64url');
    const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\OneYesCanvas-${secret}` : join(dir, 'canvas.sock');
    const server = net.createServer(socket => socket.once('data', bytes => {
        const request = JSON.parse(bytes.toString());
        assert.equal(request.secret, secret); assert.equal(request.operation, 'keys'); assert.equal(request.account_id, 7);
        socket.end(JSON.stringify({ data: { items: [], total: 0 } }) + '\n');
    }));
    try {
        await new Promise(resolve => server.listen(endpoint, resolve));
        await writeFile(join(dir, 'connection.json'), JSON.stringify({ endpoint, secret }), { mode: 0o600 });
        assert.equal((await brokerCall('keys', { page: 1 }, 7, dir)).total, 0);
        await writeFile(join(dir, 'connection.json'), JSON.stringify({ endpoint: 'https://evil.test', secret }));
        await assert.rejects(brokerCall('keys', {}, 7, dir), /无效/);
    } finally { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); }
});

test('account failures preserve only observed transport, attempt, elapsed time and cause for diagnostics', async () => {
    const { normalize } = require('../desktop/diagnostic-format.cjs');
    const vault = { read: async () => null, write: async () => {} };
    const observed = (value, source, reason) => {
        const row = normalize({ component: 'account', stage: 'request', operation: 'account-connect', diagnosis: { phase: 'connect' }, error: value });
        assert.equal(row.reason, reason); assert.equal(row.diagnosis.transport, source);
        assert.ok(Number.isInteger(row.diagnosis.duration_ms));
        assert.doesNotMatch(JSON.stringify(row), /PRIVATE|email|password|token/);
        return row;
    };
    const account = createAccount({ vault, broker: async () => { throw Object.assign(new Error('PRIVATE'), { code: 'ENOENT' }); },
        fetcher: async url => url.includes('/settings/') ? Response.json({}) :
            url.startsWith('https://oneyes.ai/') ? Promise.reject(Error('PRIVATE')) : Response.json({ message:'PRIVATE' }, { status: 401 }) });
    await assert.rejects(account.call('login', { email: 'PRIVATE', password: 'PRIVATE' }), error => {
        const row = observed(error, 'http', 'authentication');
        assert.equal(row.diagnosis.attempt, 2);
        return true;
    });
    await assert.rejects(account.call('reuse'), error => { observed(error, 'ipc', 'not-found'); return true; });
    const local = createAccount({ vault: { read: async () => { throw Object.assign(Error('PRIVATE'), { code: 'EACCES' }); } } });
    await assert.rejects(local.call('restore'), error => { observed(error, 'local', 'permission'); return true; });
});
