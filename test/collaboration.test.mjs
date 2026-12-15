import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomBytes, createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Y = require('yjs');
const { createCollaboration, parseInvite, lanAddress } = require('../desktop/collaboration.cjs');
const wire = require('../desktop/collaboration-wire.cjs');
const { createVault } = require('../desktop/vault.cjs');
const { WebSocket } = require('ws');

const wait = async (predicate, step) => {
    const until = Date.now() + 12000;
    while (!await predicate()) {
        if (Date.now() > until) throw Error('协作测试等待失败: ' + step);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
};
const src = 'oneyes-canvas://app/collaboration/assets/';
const encode = doc => Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
const put = (service, bytes) => service.request(new Request(src + 'new', { method: 'PUT', body: bytes }));
const nextInvite = host => host.state().invite;
async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'canvas-lan-test-')), services = [];
    t.after(async () => {
        await Promise.allSettled(services.map(service => service.close()));
        await rm(root, { recursive: true, force: true });
    });
    function open(id, changed) {
        const directory = join(root, id);
        const service = createCollaboration({ directory, address: '127.0.0.1', changed,
            vault: createVault(directory, 'collaboration-rooms'), profileVault: createVault(directory, 'collaboration-profile') });
        services.push(service);
        return service;
    }
    return { open, root };
}
async function value(service, projectId, key) {
    const doc = new Y.Doc();
    try {
        Y.applyUpdate(doc, Buffer.from((await service.call('snapshot', { projectId })).data, 'base64'));
        return doc.getMap('test').get(key);
    } finally { doc.destroy(); }
}
async function edit(service, projectId, key, content) {
    const doc = new Y.Doc();
    try {
        doc.getMap('test').set(key, content);
        await service.call('update', { projectId, data: encode(doc) });
    } finally { doc.destroy(); }
}
async function add(host, guest, projectId) {
    const invite = nextInvite(host);
    await guest.call('join', { projectId, invite });
    await wait(() => guest.state().status === 'online' && host.state().invite !== invite, 'one-time invitation accepted');
    return invite;
}

test('private address validation, legacy invite message and signed membership integrity', () => {
    for (const host of ['10.0.1.2', '192.168.0.2', '172.16.0.2', '127.0.0.1', '169.254.0.1']) assert.equal(lanAddress(host), true);
    for (const host of ['192.168.evil.com', '10.999.1.1', '8.8.8.8', 'localhost', '[::1]', '172.32.1.1']) assert.equal(lanAddress(host), false);
    const owner = wire.deviceKeys(), joiner = wire.deviceKeys(), room = 'a'.repeat(32);
    const invite = { host: '192.168.0.2', port: 6000, room, owner: owner.publicKey, secret: wire.random() };
    assert.deepEqual(parseInvite(wire.makeInvite(invite)), invite);
    for (const update of [{ host: '8.8.8.8' }, { port: 0 }, { owner: 'bad' }, { secret: 'bad' }]) assert.throws(() => parseInvite(wire.makeInvite({ ...invite, ...update })));
    assert.throws(() => parseInvite('ONEYESCANVAS1.anything'), /旧版/);
    const members = [{ key: owner.publicKey, name: '房主', color: 0, revoked: false }, { key: joiner.publicKey, name: '成员', color: 1, revoked: true }];
    const roster = wire.signRoster(owner, room, 2, members);
    assert.deepEqual(wire.readRoster(roster, room, owner.publicKey), roster);
    for (const forged of [{ ...roster, revision: 9 }, { ...roster, members: members.map(member => ({ ...member, revoked: false })) }, wire.signRoster(joiner, room, 99, members)]) {
        assert.throws(() => wire.readRoster(forged, room, owner.publicKey));
    }
    assert.throws(() => wire.readRoster(roster, 'b'.repeat(32), owner.publicKey));
});

test('members share edits and original bytes while the owner and its local view are gone', async t => {
    const { open } = await fixture(t);
    const a = open('owner'), b = open('b'), c = open('c');
    await a.call('host', { projectId: 'a' });
    await edit(a, 'a', 'owner', 'first');
    const invite = await add(a, b, 'b');
    await add(a, c, 'c');
    await wait(() => [a, b, c].every(peer => peer.state().members === 3), 'all devices directly connected');
    assert.equal((await b.call('find', { invite })).projectId, 'b', 'the same invite opens the original replica');
    assert.equal(await value(b, 'b', 'owner'), 'first');
    await a.close();
    await wait(() => b.state().members === 2 && c.state().members === 2, 'guests remain online after owner exit');
    assert.equal(b.state().roster.find(member => member.role === 'host').online, false);
    await Promise.all([edit(b, 'b', 'left', '🎬 B'), edit(c, 'c', 'right', '🎨 C')]);
    await wait(async () => await value(b, 'b', 'right') === '🎨 C' && await value(c, 'c', 'left') === '🎬 B', 'bidirectional edits without owner');
    const duplicate = randomBytes(800000);
    for (const response of await Promise.all([put(b, duplicate), put(b, duplicate)])) assert.equal(response.status, 200);
    const hash = createHash('sha256').update(duplicate).digest('hex');
    const remote = await c.request(new Request(src + hash));
    assert.deepEqual(Buffer.from(await remote.arrayBuffer()), duplicate);
    assert.equal((await b.request(new Request(src + '../secret'))).status, 400);
    const { hash: back } = await (await put(c, Buffer.from('音视频源文件 C'))).json();
    assert.equal(await (await b.request(new Request(src + back))).text(), '音视频源文件 C');

    await b.call('detach', { projectId: 'b' });
    assert.equal(b.state().status, 'offline', 'UI detaches only the selected canvas');
    await edit(c, 'c', 'background', 42);
    await wait(async () => await value(b, 'b', 'background') === 42, 'receive edits with another canvas selected');
    const result = await b.call('activate', { projectId: 'b' });
    assert.equal(result.members, 2);
    assert.equal(result.roomId, c.state().roomId);
});

test('owner-only removal propagates to an offline former member through another member after owner exit', async t => {
    const { open, root } = await fixture(t);
    let a = open('a'), c = open('c');
    const b = open('b'), d = open('new');
    await a.call('host', { projectId: 'a' });
    await add(a, b, 'b');
    const used = await add(a, c, 'c'), removed = c.state().self.id;
    await wait(() => b.state().members === 3 && c.state().members === 3, 'mesh is ready');
    await assert.rejects(b.call('remove-member', { projectId: 'b', memberId: removed }), /仅房主/);
    await edit(c, 'c', 'prior', 'local retained');
    await wait(async () => await value(a, 'a', 'prior') === 'local retained', 'last valid write');
    await c.close();
    await wait(() => a.state().roster.some(member => member.id === removed && !member.online), 'offline member is still visible');
    await a.call('remove-member', { projectId: 'a', memberId: removed });
    const fresh = nextInvite(a);
    await wait(() => !b.state().roster.some(member => member.id === removed) && b.state().members === 2, 'revocation reached an online member');
    await d.call('join', { projectId: 'd', invite: used });
    await wait(() => d.state().connectionMessage?.includes('已使用'), 'new identity cannot redeem an already-used invitation');
    assert.equal((await d.call('snapshot')).data, 'AAA=');
    await d.call('cancel-join', { projectId: 'd' });
    await a.close();
    await edit(b, 'b', 'privateAfterRemoval', 'only remaining members');
    c = open('c');
    await c.call('activate', { projectId: 'c' });
    await wait(() => c.state().status === 'revoked', 'offline revocation learned from guest');
    await assert.rejects(c.call('update', { projectId: 'c', data: 'AAA=' }), /房主已移除/);
    await assert.rejects(c.call('find', { invite: fresh }), /房主已移除/);
    assert.equal(await value(c, 'c', 'prior'), 'local retained');
    assert.equal(await value(c, 'c', 'privateAfterRemoval'), undefined);
    assert.equal((await c.request(new Request(src + '0'.repeat(64)))).status, 409);
    await a.initialize();
    await a.call('activate', { projectId: 'a' });
    assert.ok(a.state().roster.every(member => member.id !== removed), 'owner cannot roll back revocation on restart');
    await c.close();
    c = open('c');
    assert.equal((await c.call('activate', { projectId: 'c' })).status, 'revoked');
    const profile = await readFile(join(root, 'b', 'collaboration-profile.enc'));
    assert.equal(profile.includes(Buffer.from('privateKey')), false);
    const record = await readFile(join(root, 'a', 'collaboration-room-' + parseInvite(fresh).room + '.enc'));
    assert.equal(record.includes(Buffer.from(parseInvite(fresh).secret)), false);
});

test('all members can restart without the owner and reuse the same encrypted room and original cache', async t => {
    const { open } = await fixture(t);
    const a = open('a');
    let b = open('b'), c = open('c');
    await a.call('host', { projectId: 'a' });
    await add(a, b, 'b');
    await c.call('profile', { nickname: '剪辑师 🎬' });
    const invite = await add(a, c, 'c');
    await wait(() => b.state().members === 3 && c.state().members === 3, 'initial direct paths recorded');
    const self = c.state().self, roomId = c.state().roomId;
    const bytes = randomBytes(700000), { hash } = await (await put(c, bytes)).json();
    await a.close(); await b.close();
    await edit(c, 'c', 'whileAlone', 'offline change');
    await c.close();
    b = open('b'); c = open('c');
    const project = await c.call('activate', { projectId: 'c' });
    assert.equal(project.roomId, roomId);
    assert.equal(project.self.name, '剪辑师 🎬');
    assert.equal(project.self.id, self.id);
    assert.equal(project.self.color, self.color);
    await edit(c, 'c', 'beforeOtherMemberOpens', 'another offline change');
    assert.equal((await b.call('activate', { projectId: 'unrelated' })).role, undefined);
    await wait(async () => await value(b, 'b', 'beforeOtherMemberOpens') === 'another offline change', 'sync in background across full restart');
    assert.equal(await value(b, 'b', 'whileAlone'), 'offline change');
    await b.call('activate', { projectId: 'b' });
    assert.deepEqual(Buffer.from(await (await b.request(new Request(src + hash))).arrayBuffer()), bytes);
    assert.equal((await c.call('find', { invite })).projectId, 'c');
    await c.call('host', { projectId: 'second' });
    assert.notEqual(c.state().roomId, roomId);
    assert.equal((await c.call('activate', { projectId: 'c' })).roomId, roomId);
});

test('LAN discovery reconnects existing members when their previous listening ports are occupied', async t => {
    const { open, root } = await fixture(t);
    const a = open('a');
    let b = open('b'), c = open('c');
    await a.call('host', { projectId: 'a' });
    await add(a, b, 'b'); await add(a, c, 'c');
    await wait(() => b.state().members === 3 && c.state().members === 3, 'room is fully connected');
    await a.close(); await b.close(); await c.close();
    const blockers = [];
    t.after(async () => { await Promise.all(blockers.map(server => new Promise(resolve => server.close(resolve)))); });
    for (const id of ['b', 'c']) {
        const { port } = JSON.parse(await createVault(join(root, id), 'collaboration-rooms').read());
        const server = createServer(socket => socket.destroy());
        blockers.push(server);
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
    }
    b = open('b'); c = open('c');
    await b.call('activate', { projectId: 'b' }); await c.call('activate', { projectId: 'c' });
    await wait(() => b.state().members === 2 && c.state().members === 2, 'multicast discovery finds both changed ports');
    await edit(c, 'c', 'fromChangedPort', true);
    await wait(async () => await value(b, 'b', 'fromChangedPort') === true, 'edit over rebuilt direct route');
});

test('a website and unadmitted native device never receive a member roster or canvas', async t => {
    const { open } = await fixture(t);
    const a = open('a');
    const invite = parseInvite((await a.call('host', { projectId: 'a' })).invite);
    const url = 'ws://' + invite.host + ':' + invite.port + '/canvas/' + invite.room;
    const browser = new WebSocket(url, { origin: 'https://example.invalid' });
    browser.on('error', () => {});
    await new Promise(resolve => browser.once('close', resolve));
    const peer = new WebSocket(url);
    peer.on('error', () => {});
    const client = wire.makeHello(wire.deviceKeys(), invite.port);
    await once(peer, 'open');
    peer.send(JSON.stringify({ type: 'hello', ...client.fields }));
    const [greeting] = await once(peer, 'message');
    assert.equal(JSON.parse(String(greeting)).type, 'hello');
    peer.send(JSON.stringify({ type: 'auth', signature: 'invalid' }));
    await once(peer, 'close');
    assert.equal(a.state().members, 1);
});

test('live edits and cursor presence bypass a paused original transfer on a direct member link', async t => {
    const { open } = await fixture(t), events = [];
    const a = open('a'), b = open('b'), c = open('c', event => events.push(event));
    await a.call('host', { projectId: 'a' });
    await add(a, b, 'b'); await add(a, c, 'c');
    await wait(() => b.state().members === 3 && c.state().members === 3, 'direct B-C link');
    await a.close();
    let release, paused = false;
    const send = WebSocket.prototype.send;
    t.mock.method(WebSocket.prototype, 'send', function (data, options, callback) {
        const done = typeof options === 'function' ? options : callback;
        if (done && String(data).length > 300000 && !paused) {
            paused = true;
            return send.call(this, data, error => { release = () => done(error); });
        }
        return send.call(this, data, options, callback);
    });
    try {
        const blob = randomBytes(850000), { hash } = await (await put(b, blob)).json();
        const downloading = c.request(new Request(src + hash));
        await wait(() => Boolean(release), 'file transfer is held');
        await edit(b, 'b', 'moving', 'before media completes');
        await b.call('presence', { presence: { cursor: { x: 42, y: 95 }, action: 'move', selected: ['node'] } });
        await wait(async () => await value(c, 'c', 'moving') === 'before media completes' &&
            events.some(event => event.kind === 'presence' && event.peers.some(peer => peer.cursor?.x === 42 && peer.action === 'move')), 'edit and cursor while file is held');
        release(); release = undefined;
        assert.deepEqual(Buffer.from(await (await downloading).arrayBuffer()), blob);
        await assert.rejects(b.call('presence', { presence: { cursor: { x: Infinity, y: 0 }, selected: [], action: null } }), /无效/);
        const beforeDisconnect = events.length;
        assert.equal((await b.call('reconnect')).status, 'reconnecting');
        // Both peers may reconnect before the next poll. Observe the cursor-clear
        // event itself, independently of the momentary state on the other peer.
        await wait(() => events.slice(beforeDisconnect).some(event => event.kind === 'presence' && event.peers.length === 0), 'disconnect clears cursor');
        await wait(() => b.state().members === 2, 'forced reconnect');
        assert.equal(await value(c, 'c', 'moving'), 'before media completes');
    } finally {
        release?.();
    }
});
