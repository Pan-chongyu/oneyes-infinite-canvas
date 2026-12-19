const { randomBytes, createCipheriv, createDecipheriv } = require('node:crypto');
const { readFile, rename, unlink, mkdir, open } = require('node:fs/promises');
const { join } = require('node:path');
// AES-GCM local files, without Keychain. A process running as the same OS user
// can also read the key; this protects files at rest, not a compromised account.
function createVault(directory, name = 'config') {
    if (!['config', 'account', 'diagnostics', 'collaboration', 'collaboration-rooms', 'collaboration-profile', 'video-tasks', 'image-tasks', 'realtime-voice'].includes(name) &&
        !/^collaboration-room-[a-f0-9]{32}$/.test(name)) throw new Error('不支持的存储');
    const keyPath = join(directory, name + '.key'), path = join(directory, name + '.enc');
    let queue = Promise.resolve();
    const serial = action => { const next = queue.then(action); queue = next.catch(() => {}); return next; };
    async function key(create = false) {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (create) {
            try {
                const handle = await open(keyPath, 'wx', 0o600);
                try { await handle.writeFile(randomBytes(32)); await handle.sync(); } finally { await handle.close(); }
            }
            catch (error) { if (error.code !== 'EEXIST') throw error; }
        }
        const bytes = await readFile(keyPath);
        if (bytes.length !== 32) throw new Error('配置加密密钥损坏，已保留原文件');
        return bytes;
    }
    return {
        read: () => serial(async () => {
            let bytes;
            try { bytes = await readFile(path); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
            const decipher = createDecipheriv('aes-256-gcm', await key(), bytes.subarray(0, 12));
            decipher.setAuthTag(bytes.subarray(12, 28));
            return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
        }),
        write: value => serial(async () => {
            if (typeof value !== 'string') throw new Error('配置格式无效');
            JSON.parse(value);
            const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', await key(true), iv);
            const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
            const temporary = path + '.tmp';
            const handle = await open(temporary, 'w', 0o600);
            try { await handle.writeFile(Buffer.concat([iv, cipher.getAuthTag(), data])); await handle.sync(); } finally { await handle.close(); }
            await rename(temporary, path);
            if (process.platform !== 'win32') {
                const directoryHandle = await open(directory, 'r');
                try { await directoryHandle.sync(); } finally { await directoryHandle.close(); }
            }
        }),
        remove: () => serial(async () => { try { await unlink(path); } catch(e) { if (e.code !== 'ENOENT') throw e; } }),
    };
}
module.exports = { createVault };
