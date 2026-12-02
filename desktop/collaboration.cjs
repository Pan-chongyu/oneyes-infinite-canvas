const crypto = require('node:crypto');
const { join } = require('node:path');
const { WebSocket, WebSocketServer } = require('ws');
const Y = require('yjs');
const { createVault } = require('./vault.cjs');
const { interfaces, createDiscovery } = require('./collaboration-discovery.cjs');
const { createRoomAssets } = require('./collaboration-assets.cjs');
const wire = require('./collaboration-wire.cjs');

const RECONNECT_MS = 3000;
const encode = bytes => Buffer.from(bytes).toString('base64');
const decode = data => {
    if (typeof data !== 'string') throw Error('协作数据无效');
    return Buffer.from(data, 'base64');
};
const removedMessage = '房主已移除这台设备。已同步的画布仍可在本机打开。';
const inviteError = '邀请已使用或已更换，请向房主要一份新邀请。';
const pendingMessage = '首次加入需要房主在线。获准加入后会自动保存访问权限。';

function createCollaboration({ directory, changed = () => {}, address, vault, legacyVault, profileVault } = {}) {
    const rooms = new Map();
    let selected, device, nickname = '', accountName = '', initialized, starting, closing, listener, discovery, ticker, preferredPort = 0;
    let mutation = Promise.resolve(), announcedHosts = '';
    const displayName = () => nickname || accountName || '协作者 ' + device.id.slice(0, 4);
    const serial = action => { const next = mutation.then(action); mutation = next.catch(() => {}); return next; };
    const member = (room, publicKey = device.publicKey) => room.roster?.members.find(entry => entry.key === publicKey);
    const allowed = (room, publicKey) => member(room, publicKey)?.revoked === false;
    const isOwner = room => room.owner === device.publicKey;
    const localHosts = () => address ? [address] : interfaces();
    const localPort = () => listener?.address()?.port;
    const rosterVersion = room => room.roster?.signature;
    const snapshot = room => encode(Y.encodeStateAsUpdate(room.doc));
    const presenceRecord = (room, entry, online) => {
        const id = wire.memberId(entry.key);
        const peer = room.peers.get(entry.key);
        return { id, name: entry.key === device.publicKey ? displayName() : peer?.memberName || room.contacts.get(entry.key)?.name || entry.name,
            color: entry.color, role: entry.key === room.owner ? 'host' : 'guest', online };
    };
    const connected = room => [...room.peers.values()].filter(peer => !room.rosterPending && peer.version === rosterVersion(room) &&
        !peer.superseded && peer.readyState === WebSocket.OPEN && allowed(room, device.publicKey) && allowed(room, peer.device));
    const state = room => {
        const identity = device && { id: device.id, name: displayName(), color: 0 };
        if (!room) return { status: 'offline', members: 0, self: identity, nickname };
        if (room.revoked) return { status: 'revoked', projectId: room.projectId, roomId: room.id, members: 0, self: identity, nickname };
        const local = member(room), active = new Set(connected(room).map(peer => peer.device));
        const people = (room.roster?.members || []).filter(entry => !entry.revoked).map(entry => presenceRecord(room, entry, entry.key === device.publicKey || active.has(entry.key)));
        const invitations = isOwner(room) && room.inviteSecret && localPort() ? localHosts().map(host => ({ address: host,
            invite: wire.makeInvite({ host, port: localPort(), room: room.id, owner: room.owner, secret: room.inviteSecret }) })) : [];
        const status = local && (active.size || isOwner(room) && people.length === 1) && !room.restarting ? 'online' : 'reconnecting';
        return { status, role: isOwner(room) ? 'host' : 'guest', projectId: room.projectId, roomId: room.id,
            invite: invitations[0]?.invite, invitations, members: local ? active.size + 1 : 0, roster: people,
            pending: !local, connectionMessage: !local ? room.joinFailed ? inviteError : pendingMessage : undefined,
            self: local ? presenceRecord(room, local, true) : identity, nickname };
    };
    const emit = room => {
        if (room === selected) changed({ kind: 'state', ...state(room) });
    };
    const notify = (room, event) => {
        if (room === selected) changed({ ...event, projectId: room.projectId, roomId: room.id });
    };
    const report = room => notify(room, { kind: 'error', message: '协作数据未能保存或同步，请检查本机存储与局域网。' });
    const showPresence = room => notify(room, { kind: 'presence', peers: connected(room).map(peer => ({
        ...presenceRecord(room, member(room, peer.device), true), ...peer.presence,
    })) });
    const saveIndex = () => vault?.write(JSON.stringify({ version: 2, port: localPort() || preferredPort, rooms: [...rooms.values()].map(room => room.id) }));
    const saveProfile = () => profileVault?.write(JSON.stringify({ privateKey: device.exportPrivate(), nickname }));
    function saveRoom(room) {
        if (!room.vault) return Promise.resolve();
        room.dirty = true;
        if (!room.saving) {
            room.saving = (async () => {
                while (room.dirty) {
                    room.dirty = false;
                    await room.vault.write(JSON.stringify({ id: room.id, owner: room.owner, projectId: room.projectId,
                        roster: room.roster, inviteSecret: room.inviteSecret, pendingInvite: room.pendingInvite, receivedCanvas: room.receivedCanvas,
                        contacts: [...room.contacts], data: snapshot(room) }));
                }
            })().finally(() => { room.saving = undefined; });
            void room.saving.catch(() => report(room));
        }
        return room.saving;
    }
    const send = (peer, value) => peer.secure && peer.readyState === WebSocket.OPEN && !peer.superseded
        ? peer.secure.send(value) : Promise.reject(Error('协作连接已断开'));
    const deliver = (peer, value) => send(peer, value).catch(() => peer.terminate());
    const broadcast = (room, message, except) => {
        for (const peer of connected(room)) if (peer !== except) void deliver(peer, message);
    };
    function prefetch(room) {
        if (selected === room) notify(room, { kind: 'assets' });
        room.assets.prefetch(room.doc.getMap('assets'));
    }
    function makeRoom(record) {
        const doc = new Y.Doc();
        if (record.data) Y.applyUpdate(doc, decode(record.data));
        const roster = record.roster && wire.readRoster(record.roster, record.id, record.owner);
        const room = { id: record.id, owner: record.owner, projectId: record.projectId, doc, roster, receivedCanvas: Boolean(record.receivedCanvas || record.owner === device.publicKey),
            pendingInvite: record.pendingInvite, inviteSecret: record.inviteSecret, contacts: new Map(record.contacts),
            peers: new Map(), sockets: new Set(), dialing: new Map(), presence: wire.blankPresence(),
            vault: vault && createVault(directory, 'collaboration-room-' + record.id) };
        room.revoked = member(room)?.revoked === true;
        room.assets = createRoomAssets({ directory: join(directory, record.id, 'assets'), peers: () => connected(room),
            send: (peer, message) => {
                if (!connected(room).includes(peer)) return Promise.reject(Error('协作连接已断开'));
                return send(peer, message);
            },
            changed: () => notify(room, { kind: 'assets' }), report: () => report(room),
        });
        doc.on('update', (data, origin) => {
            if (room.revoked || closing) return;
            void saveRoom(room);
            if (origin !== 'renderer') notify(room, { kind: 'update', data: encode(data) });
            broadcast(room, { type: 'update', data: encode(data) }, origin);
        });
        doc.getMap('assets').observe(() => prefetch(room));
        return room;
    }
    function remember(room, key, address, name, direct = false) {
        if (key === device.publicKey || !allowed(room, key) && !(key === room.owner && !room.roster)) return;
        const endpoint = wire.endpoint(address);
        if (!endpoint) return;
        const known = room.contacts.get(key);
        if (!direct && known && room.peers.has(key)) return;
        const contact = { ...endpoint, proof: address.proof, name: name || known?.name };
        if (known?.host === contact.host && known.port === contact.port && known.proof === contact.proof && known.name === contact.name) return;
        room.contacts.set(key, contact);
        const dialing = room.dialing.get(key);
        if (dialing && !dialing.secure && (dialing.endpoint.host !== contact.host || dialing.endpoint.port !== contact.port)) dialing.terminate();
        void saveRoom(room);
    }
    const advertise = (room, host) => ({ host, port: localPort(), proof: wire.sign(device, 'address', room.id, host, localPort()) });
    const signedAddress = (room, key, contact) => wire.endpoint(contact) && wire.verify(key, contact.proof, 'address', room.id, contact.host, contact.port);
    const addresses = room => [...room.contacts].filter(([key, contact]) => allowed(room, key) && contact.proof)
        .map(([key, { host, port, proof }]) => [key, { host, port, proof }]);
    const announce = () => discovery?.announce(host => [...rooms.values()].filter(room => !room.revoked && allowed(room, device.publicKey)).map(room => ({
        room: room.id, device: device.publicKey, ...advertise(room, host),
    })));
    function discovered(message, remote) {
        const room = rooms.get(message?.room);
        if (closing || !room || room.revoked || message.device === device.publicKey || room.joinFailed || room.restarting ||
            message.host !== remote || !allowed(room, message.device) && !(message.device === room.owner && !room.roster) ||
            !signedAddress(room, message.device, message)) return;
        remember(room, message.device, message, undefined, true);
        connect(room, message.device);
    }
    function tick() {
        if (closing) return;
        const hosts = localHosts().join(',');
        if (hosts !== announcedHosts) {
            if (announcedHosts) {
                for (const room of rooms.values()) for (const peer of room.sockets) peer.terminate();
            }
            announcedHosts = hosts;
            if (selected && isOwner(selected)) emit(selected);
        }
        announce();
        for (const room of rooms.values()) {
            if (room.revoked || room.joinFailed) continue;
            const reconnecting = room.restarting;
            room.restarting = false;
            for (const key of room.contacts.keys()) connect(room, key);
            if (reconnecting) emit(room);
        }
    }
    async function startNetwork() {
        if (starting) return starting;
        async function listen(port) {
            const server = new WebSocketServer({ host: address || '0.0.0.0', port, perMessageDeflate: false, maxPayload: 0,
                verifyClient(info) {
                    const id = info.req.url?.match(/^\/canvas\/([a-f0-9]{32})$/)?.[1];
                    return !closing && !info.origin && !info.req.headers.origin && wire.lanAddress(info.req.socket.remoteAddress) &&
                        rooms.has(id) && !rooms.get(id).revoked && !rooms.get(id).restarting;
                } });
            server.on('connection', (peer, request) => handshake(rooms.get(request.url.split('/').at(-1)), peer, request.socket.remoteAddress));
            try {
                await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
            } catch (error) {
                server.close(); throw error;
            }
            server.on('error', () => {});
            return server;
        }
        starting = (async () => {
            try { listener = await listen(preferredPort); }
            catch (error) {
                if (!preferredPort || error.code !== 'EADDRINUSE') throw error;
                listener = await listen(0);
            }
            if (preferredPort !== localPort()) {
                preferredPort = localPort();
                if (rooms.size) await saveIndex();
            }
            discovery = createDiscovery(address, discovered);
            ticker = setInterval(tick, RECONNECT_MS);
            ticker.unref();
        })().catch(error => { starting = undefined; throw error; });
        return starting;
    }
    async function initialize() {
        return initialized ||= (async () => {
            const profile = JSON.parse(await profileVault?.read() || '{}');
            device = wire.deviceKeys(profile.privateKey);
            nickname = wire.cleanName(profile.nickname || '');
            if (!profile.privateKey) await saveProfile();
            const text = await vault?.read();
            if (!text) return;
            const index = JSON.parse(text);
            if (index.version !== 2 || !Array.isArray(index.rooms) || index.rooms.some(id => !wire.roomPattern.test(id))) throw Error('协作房间索引无法读取，已保留原文件');
            preferredPort = Number.isInteger(index.port) && index.port > 0 && index.port <= 65535 ? index.port : 0;
            const records = await Promise.all(index.rooms.map(async id => {
                const record = JSON.parse(await createVault(directory, 'collaboration-room-' + id).read() || 'null');
                if (record?.id !== id || typeof record.projectId !== 'string') throw Error('协作房间无法读取，已保留原文件');
                return makeRoom(record);
            }));
            for (const room of records) rooms.set(room.id, room);
            if (records.some(room => !room.revoked)) { await startNetwork(); tick(); }
        })().catch(error => {
            initialized = undefined; throw error;
        });
    }

    function postRoster(room, peer) {
        if (room.rosterPending || !room.roster || peer.sentRoster === rosterVersion(room) || !member(room, peer.device)) return;
        peer.sentRoster = rosterVersion(room);
        void deliver(peer, { type: 'roster', value: room.roster });
    }
    function sync(room, peer) {
        if (room.rosterPending || room.revoked || !allowed(room, device.publicKey) || !allowed(room, peer.device) ||
            peer.remoteRoster !== rosterVersion(room) || peer.sentSync === rosterVersion(room)) return;
        peer.sentSync = rosterVersion(room);
        const paths = new Set([...localHosts(), peer._socket?.localAddress].filter(wire.lanAddress));
        void deliver(peer, { type: 'sync', version: peer.sentSync, vector: encode(Y.encodeStateVector(room.doc)),
            name: displayName(), presence: room.presence, addresses: [...paths].map(host => advertise(room, host)) });
    }
    function acceptRoster(room, roster, inviteSecret = room.inviteSecret) {
        const operation = (room.rosterChanges || Promise.resolve()).then(async () => {
            if (closing || room.roster && roster.revision <= room.roster.revision) return;
            room.rosterPending = true;
            const previous = { roster: room.roster, revoked: room.revoked, inviteSecret: room.inviteSecret, pendingInvite: room.pendingInvite };
            room.roster = roster;
            room.revoked = member(room)?.revoked === true;
            room.inviteSecret = inviteSecret;
            if (member(room)) room.pendingInvite = undefined;
            try {
                await saveRoom(room);
                await Promise.allSettled([...room.sockets].map(socket => room.assets.disconnect(socket)));
            }
            catch (error) { Object.assign(room, previous); throw error; }
            finally { room.rosterPending = false; }
            room.joinFailed = false;
            if (room.revoked) {
                for (const socket of room.sockets) socket.terminate();
                await room.assets.close();
                notify(room, { kind: 'removed', message: removedMessage });
            } else {
                for (const socket of room.sockets) {
                    if (!socket.secure) continue;
                    postRoster(room, socket);
                    if (member(room, socket.device)?.revoked) {
                        socket.close();
                        continue;
                    }
                    sync(room, socket);
                }
                announce();
            }
            showPresence(room);
            emit(room);
        });
        room.rosterChanges = operation.catch(() => {});
        return operation;
    }
    function changeMembers(room, entries) {
        return acceptRoster(room, wire.signRoster(device, room.id, room.roster.revision + 1, entries), wire.random());
    }
    async function register(room, peer, transcript, proof) {
        if (member(room, peer.device)) { postRoster(room, peer); return; }
        if (!proof || !isOwner(room)) return;
        await serial(async () => {
            if (member(room, peer.device)) { postRoster(room, peer); return; }
            if (!wire.validAdmission(room.inviteSecret, transcript, proof)) {
                await deliver(peer, { type: 'join-denied' }); peer.close(); return;
            }
            const entries = [...room.roster.members, { key: peer.device, name: '协作者 ' + wire.memberId(peer.device).slice(0, 4), color: room.roster.members.length, revoked: false }];
            await changeMembers(room, entries);
        });
    }
    function track(room, peer, remote) {
        room.sockets.add(peer);
        peer.presence = wire.blankPresence();
        peer.remoteHost = remote;
        peer.on('error', () => {});
        peer.on('close', () => {
            room.sockets.delete(peer);
            if (room.dialing.get(peer.device || peer.expected) === peer) room.dialing.delete(peer.device || peer.expected);
            if (room.peers.get(peer.device) === peer) room.peers.delete(peer.device);
            void room.assets.disconnect(peer).catch(() => report(room));
            if (!closing) { showPresence(room); emit(room); }
        });
    }
    function handshake(room, peer, remote, expected) {
        if (!room || room.revoked || !wire.lanAddress(remote)) { peer.terminate(); return; }
        const initiator = Boolean(expected), own = wire.makeHello(device, localPort());
        track(room, peer, remote);
        let client, server, transcript;
        const text = value => peer.send(JSON.stringify(value));
        if (initiator) {
            client = own.fields;
            peer.once('open', () => text({ type: 'hello', ...client }));
        }
        const hello = raw => {
            try {
                if (closing || room.revoked || room.restarting) throw Error();
                const value = JSON.parse(String(raw));
                if (value.type === 'hello' && !transcript) {
                    if (value.device === device.publicKey || initiator && value.device !== expected) throw Error();
                    client = initiator ? client : value;
                    server = initiator ? value : own.fields;
                    transcript = ['session', room.id, room.owner, ...wire.helloFields(client), ...wire.helloFields(server)];
                    if (!initiator) {
                        text({ type: 'hello', ...server, signature: wire.sign(device, 'server', ...transcript) });
                        return;
                    }
                    if (!wire.verify(expected, value.signature, 'server', ...transcript)) throw Error();
                    const proof = room.pendingInvite && expected === room.owner ? wire.admissionProof(room.pendingInvite.secret, transcript) : undefined;
                    text({ type: 'auth', signature: wire.sign(device, 'client', ...transcript), proof });
                    secure(value);
                } else if (!initiator && transcript && value.type === 'auth' && wire.verify(client.device, value.signature, 'client', ...transcript)) {
                    secure(client);
                    void register(room, peer, transcript, value.proof).catch(() => peer.terminate());
                } else throw Error();
            } catch { peer.terminate(); }
        };
        function secure(other) {
            peer.removeListener('message', hello);
            peer.device = other.device;
            peer.listenPort = other.port;
            peer.rank = (client.device < server.device ? '0' : '1') + client.nonce;
            peer.secure = wire.channel(peer, own, other, transcript, !initiator);
            let control = Promise.resolve(), files = Promise.resolve();
            peer.on('message', raw => {
                try {
                    if (closing || room.revoked || peer.superseded) return;
                    const value = peer.secure.read(raw);
                    if (value.type === 'roster' || value.type === 'sync' || value.type === 'join-denied') {
                        control = control.then(() => receive(room, peer, value)).catch(() => peer.terminate());
                    } else if (value.type === 'asset-get') {
                        void control.then(() => receive(room, peer, value)).catch(() => peer.terminate());
                    } else if (value.type.startsWith('asset-')) {
                        files = Promise.all([files, control]).then(() => receive(room, peer, value)).catch(() => peer.terminate());
                    } else {
                        void control.then(() => receive(room, peer, value)).catch(() => peer.terminate());
                    }
                } catch { peer.terminate(); }
            });
            if (initiator) postRoster(room, peer);
        }
        peer.on('message', hello);
    }
    function connect(room, key) {
        if (closing || !localPort() || room.revoked || room.restarting || room.joinFailed || room.peers.has(key) || room.dialing.has(key) ||
            !(allowed(room, key) || key === room.owner && !room.roster)) return;
        const endpoint = wire.endpoint(room.contacts.get(key));
        if (!endpoint) return;
        const peer = new WebSocket('ws://' + endpoint.host + ':' + endpoint.port + '/canvas/' + room.id, { perMessageDeflate: false, maxPayload: 0 });
        peer.expected = key;
        peer.endpoint = endpoint;
        room.dialing.set(key, peer);
        handshake(room, peer, endpoint.host, key);
    }
    async function receive(room, peer, value) {
        if (closing || room.revoked || peer.superseded) return;
        if (value.type === 'roster') {
            if (!value.value || !Number.isSafeInteger(value.value.revision)) throw Error('协作成员记录无效');
            const current = room.roster;
            const next = value.value.signature === current?.signature ? current : wire.readRoster(value.value, room.id, room.owner);
            if (!next.members.some(entry => entry.key === peer.device)) throw Error('协作设备未经授权');
            peer.remoteRoster = next.signature;
            if (!current || next.revision > current.revision) await acceptRoster(room, next);
            if (room.revoked) return;
            postRoster(room, peer);
            if (member(room, peer.device)?.revoked) { peer.close(); return; }
            sync(room, peer);
            return;
        }
        if (value.type === 'join-denied') {
            if (room.pendingInvite && peer.device === room.owner) {
                room.joinFailed = true;
                emit(room);
            }
            return;
        }
        if (room.rosterPending) await room.rosterChanges;
        if (room.revoked || peer.superseded) return;
        if (value.type === 'sync') {
            if (peer.readyState !== WebSocket.OPEN) return;
            if (!allowed(room, device.publicKey) || !allowed(room, peer.device) || peer.remoteRoster !== rosterVersion(room) || value.version !== rosterVersion(room)) return;
            const previous = room.peers.get(peer.device);
            if (previous && previous !== peer && previous.readyState === WebSocket.OPEN) {
                if (previous.rank < peer.rank) { peer.superseded = true; peer.terminate(); return; }
                previous.superseded = true;
                previous.terminate();
            }
            const contact = Array.isArray(value.addresses) && value.addresses.find(item => item?.host === peer.remoteHost && item.port === peer.listenPort && signedAddress(room, peer.device, item));
            peer.memberName = wire.cleanName(value.name);
            peer.presence = wire.readPresence(value.presence);
            peer.version = value.version;
            room.peers.set(peer.device, peer);
            remember(room, peer.device, contact || { host: peer.remoteHost, port: peer.listenPort }, peer.memberName, true);
            void deliver(peer, { type: 'update', data: encode(Y.encodeStateAsUpdate(room.doc, decode(value.vector))) });
            broadcast(room, { type: 'addresses', peers: addresses(room) });
            prefetch(room);
            emit(room);
            showPresence(room);
            return;
        }
        if (peer.version !== rosterVersion(room) || !allowed(room, peer.device) || !allowed(room, device.publicKey)) return;
        if (value.type !== 'update' && (peer.readyState !== WebSocket.OPEN || room.peers.get(peer.device) !== peer)) return;
        if (value.type === 'update') {
            if (room.receivedCanvas) Y.applyUpdate(room.doc, decode(value.data), peer);
            else {
                const first = decode(value.data);
                Y.applyUpdate(room.doc, first, peer);
                room.receivedCanvas = true;
                void saveRoom(room);
                // Even an empty first document marks admission complete in the renderer.
                notify(room, { kind: 'update', data: snapshot(room) });
            }
        } else if (value.type === 'profile') {
            peer.memberName = wire.cleanName(value.name);
            remember(room, peer.device, room.contacts.get(peer.device) || { host: peer.remoteHost, port: peer.listenPort }, peer.memberName, true);
            emit(room); showPresence(room);
        } else if (value.type === 'presence') {
            peer.presence = wire.readPresence(value.presence);
            showPresence(room);
        } else if (value.type === 'addresses') {
            if (!Array.isArray(value.peers)) throw Error('协作设备地址无效');
            for (const entry of value.peers) {
                if (!Array.isArray(entry)) throw Error('协作设备地址无效');
                const [key, endpoint] = entry;
                if (allowed(room, key) && signedAddress(room, key, endpoint)) {
                    remember(room, key, endpoint);
                    connect(room, key);
                }
            }
        } else if (value.type.startsWith('asset-')) {
            await room.assets.receive(peer, value);
        } else throw Error('不支持的协作消息');
    }

    const byProject = id => [...rooms.values()].find(room => room.projectId === id);
    const select = room => {
        if (selected && selected !== room) {
            selected.presence = wire.blankPresence();
            broadcast(selected, { type: 'presence', presence: selected.presence });
        }
        selected = room;
        emit(room);
        if (room) showPresence(room);
        return { ...state(room), ...(room && !room.revoked ? { data: snapshot(room), admitted: room.receivedCanvas } : {}) };
    };
    async function add(record) {
        const room = makeRoom(record);
        rooms.set(room.id, room);
        try {
            await saveRoom(room);
            await saveIndex();
        } catch (error) {
            rooms.delete(room.id);
            room.doc.destroy();
            throw error;
        }
        return room;
    }
    const inviteRoom = (invite, room) => {
        if (room && room.owner !== invite.owner) throw Error('邀请所属的房间身份不匹配');
        return room;
    };
    const activeRoom = args => args.projectId === undefined ? selected : byProject(args.projectId);

    return {
        initialize,
        state: () => state(selected),
        async call(operation, args = {}) {
            await closing;
            await initialize();
            if (operation === 'state') return state(selected);
            if (operation === 'profile') {
                if (args.name !== undefined) accountName = wire.cleanName(args.name);
                if (args.nickname !== undefined) {
                    const previous = nickname;
                    nickname = wire.cleanName(args.nickname);
                    try { await saveProfile(); } catch (error) { nickname = previous; throw error; }
                }
                for (const room of rooms.values()) {
                    broadcast(room, { type: 'profile', name: displayName() });
                    emit(room);
                }
                return state(selected);
            }
            if (operation === 'saved' || operation === 'activate') {
                const room = byProject(args.projectId);
                if (room) return operation === 'activate' ? select(room) : { ...state(room), ...(!room.revoked && { data: snapshot(room), admitted: room.receivedCanvas }) };
                if (operation === 'activate') select(undefined);
                const legacy = JSON.parse(await legacyVault?.read() || 'null');
                return legacy && legacy.projectId === args.projectId ? { legacy: true } : {};
            }
            if (operation === 'detach') {
                if (!args.projectId || args.projectId === selected?.projectId) select(undefined);
                return state(selected);
            }
            if (operation === 'find') {
                const invite = wire.parseInvite(args.invite);
                const room = inviteRoom(invite, rooms.get(invite.room));
                if (room?.revoked) throw Error(removedMessage);
                if (room && !member(room)) {
                    room.joinFailed = false;
                    room.pendingInvite = invite;
                    remember(room, room.owner, invite, undefined, true);
                    await saveRoom(room);
                    emit(room);
                    connect(room, room.owner);
                }
                return room ? { projectId: room.projectId } : {};
            }
            if (operation === 'reconnect') {
                for (const room of rooms.values()) {
                    if (room.revoked || room.joinFailed) continue;
                    room.restarting = true;
                    for (const peer of room.sockets) peer.terminate();
                    room.presence = wire.blankPresence();
                    showPresence(room); emit(room);
                }
                return state(selected);
            }
            if (operation === 'host' || operation === 'join') return serial(async () => {
                const existing = byProject(args.projectId);
                if (operation === 'host') {
                    if (existing) return select(existing);
                    if (!localHosts().length) throw Error('未找到局域网地址，请连接 Wi-Fi 或网线后重试。');
                    await startNetwork();
                    const id = crypto.randomBytes(16).toString('hex');
                    const room = await add({ id, owner: device.publicKey, projectId: args.projectId,
                        inviteSecret: wire.random(), data: args.data, roster: wire.signRoster(device, id, 1, [
                            { key: device.publicKey, name: displayName(), color: 0, revoked: false },
                        ]) });
                    announce();
                    return select(room);
                }
                const invite = wire.parseInvite(args.invite);
                const found = inviteRoom(invite, rooms.get(invite.room));
                if (found?.revoked) throw Error(removedMessage);
                if (found) return select(found);
                if (existing) throw Error('此画布已关联协作房间');
                await startNetwork();
                const room = await add({ id: invite.room, owner: invite.owner, projectId: args.projectId, pendingInvite: invite, contacts: [[invite.owner, invite]] });
                connect(room, invite.owner);
                return select(room);
            });
            const room = activeRoom(args);
            if (operation === 'snapshot') return { data: room ? snapshot(room) : '' };
            if (operation === 'remove-member') return serial(async () => {
                if (!room || !isOwner(room)) throw Error('仅房主可以移除成员');
                const entry = room.roster.members.find(item => wire.memberId(item.key) === args.memberId);
                if (!entry || entry.key === room.owner || entry.revoked) throw Error('该成员已无法移除');
                await changeMembers(room, room.roster.members.map(item => item === entry ? { ...item, revoked: true } : item));
                return state(room);
            });
            if (operation === 'cancel-join') return serial(async () => {
                if (!room || !room.pendingInvite || member(room)) throw Error('只有等待首次加入的画布可以取消');
                for (const peer of room.sockets) peer.terminate();
                await room.assets.close();
                await room.saving;
                rooms.delete(room.id);
                await saveIndex();
                await room.vault?.remove();
                room.doc.destroy();
                if (room === selected) select(undefined);
                return state(selected);
            });
            if (operation === 'presence') {
                if (!room || room !== selected || room.revoked || !allowed(room, device.publicKey)) return state(room);
                room.presence = wire.readPresence(args.presence);
                broadcast(room, { type: 'presence', presence: room.presence });
                return state(room);
            }
            if (operation === 'update') {
                if (!room || room.revoked || !allowed(room, device.publicKey)) throw Error(room?.revoked ? removedMessage : '协作画布尚未连接');
                Y.applyUpdate(room.doc, decode(args.data), 'renderer');
                await (room.saving || saveRoom(room));
                return state(room);
            }
            throw Error('不支持的协作操作');
        },
        async request(request) {
            const url = new URL(request.url);
            const requested = url.searchParams.get('room');
            const room = requested ? rooms.get(requested) : selected;
            if (!room || room !== selected || room.revoked || !allowed(room, device.publicKey)) return new Response(null, { status: 409 });
            try { return await room.assets.request(request); }
            catch { return new Response('本机协作素材暂时无法读取或保存', { status: 409 }); }
        },
        async close() {
            if (closing) return closing;
            closing = (async () => {
                await initialized;
                await mutation;
                clearInterval(ticker);
                discovery?.close();
                if (listener) {
                    for (const room of rooms.values()) for (const peer of room.sockets) peer.terminate();
                    for (const peer of listener.clients) peer.terminate();
                    await new Promise(resolve => listener.close(resolve));
                }
                await Promise.all([...rooms.values()].map(async room => {
                    await room.assets.close();
                    await room.rosterChanges;
                    await room.saving;
                    room.doc.destroy();
                }));
                rooms.clear();
                selected = listener = discovery = starting = initialized = undefined;
            })();
            try { await closing; } finally { closing = undefined; }
        },
    };
}
module.exports = { createCollaboration, parseInvite: wire.parseInvite, lanAddress: wire.lanAddress };
