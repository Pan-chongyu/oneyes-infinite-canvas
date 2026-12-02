const crypto = require('node:crypto');
const { isIPv4 } = require('node:net');

const prefix = 'ONEYESCANVAS2.';
const roomPattern = /^[a-f0-9]{32}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const keyPattern = /^[A-Za-z0-9_-]{59}$/;
const signaturePattern = /^[A-Za-z0-9_-]{86}$/;
const random = () => crypto.randomBytes(32).toString('base64url');
const memberId = key => crypto.createHash('sha256').update(key).digest('hex');
const blankPresence = () => ({ cursor: null, selected: [], action: null, connection: null });
const portNumber = port => Number.isInteger(port) && port > 0 && port <= 65535;

const cleanName = value => {
    if (typeof value !== 'string') throw Error('协作昵称无效');
    return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ').trim();
};
function readPresence(value) {
    if (!value || (value.cursor !== null && (!value.cursor || !Number.isFinite(value.cursor.x) || !Number.isFinite(value.cursor.y))) ||
        !Array.isArray(value.selected) || value.selected.some(id => typeof id !== 'string') || ![null, 'move', 'resize', 'connect', 'edit'].includes(value.action)) {
        throw Error('无效协作状态');
    }
    if (value.connection != null && (typeof value.connection.nodeId !== 'string' || !['source', 'target'].includes(value.connection.handleType))) throw Error('无效协作连线预览');
    return { cursor: value.cursor && { x: value.cursor.x, y: value.cursor.y }, selected: [...new Set(value.selected)], action: value.action,
        connection: value.connection ? { nodeId: value.connection.nodeId, handleType: value.connection.handleType } : null };
}
function lanAddress(host) {
    if (typeof host !== 'string' || !isIPv4(host)) return false;
    const [a, b] = host.split('.').map(Number);
    return a === 10 || a === 127 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31 || a === 169 && b === 254;
}
function endpoint(value) {
    return value && lanAddress(value.host) && portNumber(value.port) ? { host: value.host, port: value.port } : undefined;
}
function parseInvite(input) {
    const code = typeof input === 'string' ? input.trim() : '';
    if (code.startsWith('ONEYESCANVAS1.')) throw Error('这是旧版局域网邀请，请让房主更新 Canvas 后重新共享这张画布。');
    try {
        if (!code.startsWith(prefix)) throw Error();
        const value = JSON.parse(Buffer.from(code.slice(prefix.length), 'base64url'));
        const address = endpoint(value);
        if (!address || !roomPattern.test(value.room) || !tokenPattern.test(value.secret)) throw Error();
        importKey(value.owner, 'ed25519');
        return { ...address, room: value.room, owner: value.owner, secret: value.secret };
    } catch {
        throw Error('邀请无效，请粘贴房主的完整邀请。');
    }
}
function makeInvite(value) {
    return prefix + Buffer.from(JSON.stringify(value)).toString('base64url');
}
const exportKey = key => key.export({ format: 'der', type: 'spki' }).toString('base64url');
function importKey(value, type) {
    if (typeof value !== 'string' || !keyPattern.test(value)) throw Error('协作公钥无效');
    const key = crypto.createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== type || exportKey(key) !== value) throw Error('协作公钥无效');
    return key;
}
function deviceKeys(saved) {
    const privateKey = saved
        ? crypto.createPrivateKey({ key: Buffer.from(saved, 'base64url'), format: 'der', type: 'pkcs8' })
        : crypto.generateKeyPairSync('ed25519').privateKey;
    if (privateKey.asymmetricKeyType !== 'ed25519') throw Error('协作身份无效');
    const publicKey = exportKey(crypto.createPublicKey(privateKey));
    return { privateKey, publicKey, id: memberId(publicKey),
        exportPrivate: () => privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url') };
}
const payload = values => Buffer.from(JSON.stringify([prefix, ...values]));
const sign = (keys, ...values) => crypto.sign(null, payload(values), keys.privateKey).toString('base64url');
function verify(key, signature, ...values) {
    if (typeof signature !== 'string' || !signaturePattern.test(signature)) return false;
    try { return crypto.verify(null, payload(values), importKey(key, 'ed25519'), Buffer.from(signature, 'base64url')); }
    catch { return false; }
}
const rosterFields = roster => ['members', roster.room, roster.revision, roster.members.map(member => [member.key, member.name, member.color, member.revoked])];
function signRoster(keys, room, revision, members) {
    const roster = { room, revision, members };
    return { ...roster, signature: sign(keys, ...rosterFields(roster)) };
}
function readRoster(value, room, owner) {
    if (!value || value.room !== room || !Number.isSafeInteger(value.revision) || value.revision < 1 || !Array.isArray(value.members)) throw Error('协作成员记录无效');
    const keys = new Set();
    const members = value.members.map(item => {
        importKey(item.key, 'ed25519');
        if (keys.has(item.key) || !Number.isSafeInteger(item.color) || item.color < 0 || typeof item.revoked !== 'boolean') throw Error('协作成员记录无效');
        keys.add(item.key);
        return { key: item.key, name: cleanName(item.name), color: item.color, revoked: item.revoked };
    });
    const roster = { room, revision: value.revision, members, signature: value.signature };
    if (members[0]?.key !== owner || members[0].revoked || !verify(owner, value.signature, ...rosterFields(roster))) throw Error('协作成员签名无效');
    return roster;
}

function makeHello(device, port) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
    return { privateKey, fields: { device: device.publicKey, exchange: exportKey(publicKey), nonce: random(), port } };
}
function helloFields(value) {
    if (!tokenPattern.test(value?.nonce) || !portNumber(value?.port)) throw Error('协作握手无效');
    importKey(value.device, 'ed25519');
    importKey(value.exchange, 'x25519');
    return [value.device, value.exchange, value.nonce, value.port];
}
function admissionProof(secret, transcript) {
    return crypto.createHmac('sha256', Buffer.from(secret, 'base64url')).update(payload(['join', ...transcript])).digest('base64url');
}
function validAdmission(secret, transcript, proof) {
    return Boolean(secret && typeof proof === 'string' && tokenPattern.test(proof) &&
        crypto.timingSafeEqual(Buffer.from(proof), Buffer.from(admissionProof(secret, transcript))));
}

// Ephemeral X25519 keys are signed by the persistent device keys. Preserve the
// existing directional AES-GCM sequencing with keys scoped to this handshake.
function channel(ws, hello, remote, transcript, server) {
    const secret = crypto.diffieHellman({ privateKey: hello.privateKey, publicKey: importKey(remote.exchange, 'x25519') });
    const context = crypto.createHash('sha256').update(payload(transcript)).digest();
    const derive = label => Buffer.from(crypto.hkdfSync('sha256', secret, context, Buffer.from(label), 32));
    const outgoing = derive(server ? 'server' : 'client'), incoming = derive(server ? 'client' : 'server');
    let sent = 0, received = 0;
    return {
        send(value) {
            const seq = ++sent, iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', outgoing, iv);
            cipher.setAAD(Buffer.from(String(seq)));
            const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
            return new Promise((resolve, reject) => ws.send(JSON.stringify({
                seq, iv: iv.toString('base64url'), tag: cipher.getAuthTag().toString('base64url'), data: data.toString('base64url'),
            }), error => error ? reject(error) : resolve()));
        },
        read(raw) {
            const frame = JSON.parse(String(raw));
            if (!Number.isSafeInteger(frame.seq) || frame.seq !== received + 1) throw Error('协作帧顺序无效');
            const decipher = crypto.createDecipheriv('aes-256-gcm', incoming, Buffer.from(frame.iv, 'base64url'));
            decipher.setAAD(Buffer.from(String(frame.seq)));
            decipher.setAuthTag(Buffer.from(frame.tag, 'base64url'));
            const value = JSON.parse(Buffer.concat([decipher.update(Buffer.from(frame.data, 'base64url')), decipher.final()]));
            received = frame.seq;
            return value;
        },
    };
}

module.exports = { roomPattern, hashPattern, random, memberId, cleanName, blankPresence, readPresence, lanAddress, endpoint,
    parseInvite, makeInvite, deviceKeys, signRoster, readRoster, sign, verify, makeHello, helloFields, admissionProof, validAdmission, channel };
