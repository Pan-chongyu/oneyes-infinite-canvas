// This module is opened only in the desktop storage worker. No SQL or paths cross the renderer bridge.
const { DatabaseSync } = require('node:sqlite');
const { createHash, randomUUID } = require('node:crypto');
const { parentPort, workerData } = require('node:worker_threads');
const { join } = require('node:path');
const { mkdirSync, existsSync, lstatSync, readdirSync, writeFileSync } = require('node:fs');

const hash = value => createHash('sha256').update(value).digest('hex');
const validKey = key => typeof key === 'string' && key.length > 0 && !key.includes('\0');
function check(condition) { if (!condition) throw Error('Invalid library record'); }
function openDatabase(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'library.sqlite');
    const marker = join(directory, 'library.initialized');
    const existing = existsSync(marker);
    // Never accept an empty replacement as authoritative after index loss.
    if (existsSync(file)) check(lstatSync(file).isFile());
    else check(!existing && !existsSync(file + '-wal') && !existsSync(file + '-shm'));
    const db = new DatabaseSync(file);
    const get = (sql, ...args) => db.prepare(sql).get(...args);
    const all = (sql, ...args) => db.prepare(sql).all(...args);
    const run = (sql, ...args) => db.prepare(sql).run(...args);
    function transaction(fn) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            db.exec('COMMIT');
            return result;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }
    try {
        const { user_version: version } = get('PRAGMA user_version');
        check(version === 1 || (version === 0 && !existing));
        if (version === 0) {
            const folder = join(directory, 'originals');
            check(!existsSync(folder) || readdirSync(folder).length === 0);
        }
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
        if (version === 0) transaction(() => db.exec(`
            CREATE TABLE workspace (id INTEGER PRIMARY KEY CHECK (id = 1), revision TEXT NOT NULL,
                sequence TEXT NOT NULL, deleted TEXT NOT NULL) STRICT;
            CREATE TABLE projects (id TEXT PRIMARY KEY, document TEXT NOT NULL, digest TEXT NOT NULL) STRICT;
            CREATE TABLE originals (store TEXT NOT NULL, key TEXT NOT NULL, file TEXT, mime TEXT,
                bytes INTEGER, digest TEXT, PRIMARY KEY(store, key)) STRICT;
            CREATE UNIQUE INDEX file_id ON originals(file);
            PRAGMA user_version=1;
        `));
        if (!existing) writeFileSync(marker, '1', { flag: 'wx', mode: 0o600, flush: true });
    } catch (error) { db.close(); throw error; }
    const current = () => get('SELECT * FROM workspace WHERE id=1');
    function load() {
        const row = current();
        if (!row) return null;
        const projects = new Map(all('SELECT * FROM projects').map(item => {
            check(hash(item.document) === item.digest);
            return [item.id, item.document];
        }));
        const sequence = JSON.parse(row.sequence);
        check(sequence.length === projects.size);
        const documents = sequence.map(id => {
            const value = projects.get(id);
            check(projects.delete(id));
            return value;
        });
        return { revision: row.revision, documents, deleted: row.deleted };
    }
    function commit({ revision, documents, order, deleted }) {
        return transaction(() => {
            const previous = current();
            check((previous?.revision ?? null) === revision);
            check(Array.isArray(documents) && (previous || (order && deleted)));
            const sequence = order ?? JSON.parse(previous.sequence);
            check(Array.isArray(sequence) && sequence.every(validKey) && new Set(sequence).size === sequence.length);
            const keep = new Set(sequence);
            const removed = deleted ?? previous.deleted;
            const tombstones = JSON.parse(removed);
            check(Array.isArray(tombstones) && tombstones.every(item => validKey(item?.id) && typeof item.deletedAt === 'string'));
            const seen = new Set();
            const upsert = db.prepare('INSERT INTO projects VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET document=excluded.document, digest=excluded.digest');
            for (const value of documents) {
                const project = JSON.parse(value);
                check(keep.has(project?.id) && !seen.has(project.id) && Array.isArray(project.nodes) && Array.isArray(project.connections));
                seen.add(project.id);
                upsert.run(project.id, value, hash(value));
                check(get('SELECT document FROM projects WHERE id=?', project.id).document === value);
            }
            if (order && previous) for (const id of JSON.parse(previous.sequence)) {
                if (!keep.has(id)) run('DELETE FROM projects WHERE id=?', id);
            }
            check(get('SELECT count(*) AS count FROM projects').count === sequence.length);
            const next = randomUUID();
            run('INSERT OR REPLACE INTO workspace VALUES(1,?,?,?)', next, JSON.stringify(sequence), removed);
            return { revision: next, changed: seen.size };
        });
    }
    const original = ({ store, key }) => get('SELECT * FROM originals WHERE store=? AND key=?', store, key);
    function link(item) {
        return transaction(() => {
            const old = original(item);
            if (item.adopt && old) return { conflict: true };
            run('INSERT OR REPLACE INTO originals VALUES(?,?,?,?,?,?)',
                item.store, item.key, item.file, item.mime, item.bytes, item.digest);
            return { replaced: old?.file };
        });
    }
    function remove(item) {
        return transaction(() => {
            const old = original(item);
            // Tombstones prevent deleted originals reappearing from a pre-migration backup.
            run('INSERT OR REPLACE INTO originals(store,key) VALUES(?,?)', item.store, item.key);
            return old?.file;
        });
    }
    // A ZIP must not publish a partial set of originals, or replace a file
    // changed by another operation while the package was being verified.
    function linkPackage(items) {
        return transaction(() => {
            for (const item of items) if (original(item)?.file !== item.previous) return { conflict: true };
            for (const item of items) run('INSERT OR REPLACE INTO originals VALUES(?,?,?,?,?,?)',
                item.store, item.key, item.file, item.mime, item.bytes, item.digest);
            return { conflict: false };
        });
    }
    function stats() {
        return {
            projects: get('SELECT count(*) AS count FROM projects').count,
            ...get('SELECT count(*) AS files, coalesce(sum(bytes),0) AS bytes FROM originals WHERE file IS NOT NULL'),
        };
    }
    return { load, commit, original, link, linkPackage, remove, stats,
        keys: ({ store }) => all('SELECT key, file IS NOT NULL AS present FROM originals WHERE store=?', store),
        close: () => db.close() };
}

if (parentPort && workerData?.canvasLibrary) {
    const db = openDatabase(workerData.canvasLibrary);
    parentPort.on('message', ({ id, op, args }) => {
        try {
            if (!Object.hasOwn(db, op)) throw Error();
            const result = db[op](args);
            parentPort.postMessage({ id, result });
            if (op === 'close') parentPort.close();
        } catch {
            parentPort.postMessage({ id, error: true });
        }
    });
}
module.exports = { openDatabase };
