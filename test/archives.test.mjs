import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { zipSync, unzipSync, strFromU8, Zip, ZipPassThrough } from '../web/node_modules/fflate/esm/index.mjs';
import { createWorkspace } from '../desktop/workspace.cjs';
import { createArchives } from '../desktop/archives.cjs';

const manifest = 'projects.json', key = 'image:test', ref = { store: 'image', key };
const first = { storageKey: key, path:'projects/a/files/原图.png', bytes:3, mimeType:'image/png' };
const other = { storageKey:'video:film', path:'projects/b/files/movie.mp4', bytes:5, mimeType:'video/mp4' };
const text = s => Buffer.from(s);
const manifestData = text('{"app":"infinite-canvas","version":3}');
const files = { [manifest]:manifestData, [first.path]:text('abc'), [other.path]:text('movie') };
const req = (id, i, body) => new Request('oneyes-canvas://app/archives/' + id + '/' + i, { method:'PUT', body });

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(),'canvas-archive-'));
    const path = join(directory,'结果.zip');
    let target = path, db, bridge;
    function start() {
        db = createWorkspace(join(directory,'lib'));
        bridge = createArchives({ directory, workspace:db, saveDialog: async () => target });
    }
    start();
    async function close() { await bridge.close(); await db.close(); }
    t.after(async () => { await close(); await rm(directory, { recursive:true, force:true }); });
    const call = (...args) => bridge.call(...args);
    const begin = mode => call('begin',{mode});
    const release = id => call('release',{id});
    const put = async (id,index,data) => assert.equal((await bridge.request(req(id,index,data))).status,204);
    async function open(bytes) {
        const id = await begin('read');
        try {
            await put(id,0,bytes);
            return {id,...await call('inspect',{id,manifest})};
        } catch (error) { await release(id); throw error; }
    }
    async function save(data) {
        const token = await db.call('write',{...ref,bytes:data.length,mime:'image/png'});
        const res = await db.request(new Request('oneyes-canvas://app/workspace/'+token,{method:'PUT',body:data}));
        assert.equal(res.status,204);
    }
    async function read(item=ref) {
        const stream = await db.original(item);
        const data = [];
        for await (const chunk of stream) data.push(chunk);
        return Buffer.concat(data);
    }
    return { directory, path, save, put, call, read, open, begin, release, get db() { return db; },
        get bridge() { return bridge; }, setTarget(v) { target=v; }, restart:async()=>{ await close(); start(); } };
}

test('native ZIP streams verified originals and text to an old reader, including empty files and a cancelled save',async t=>{
    const env = await fixture(t);
    const file = Buffer.alloc(3*1024*1024+71,0x63);
    await env.save(file);
    const item = await env.call('metadata',ref);
    assert.deepEqual(Object.keys(item).sort(),['digest','size','type']);
    const entries = [{name:manifest,size:manifestData.length},{name:first.path,ref:{...ref,digest:item.digest},size:item.size},{name:'空.txt',size:0}];
    const id = await env.begin('write');
    await env.put(id,0,manifestData);
    await env.put(id,2,Buffer.alloc(0));
    assert.equal((await env.bridge.request(req(id,0,manifestData))).status,400);
    assert.equal(await env.call('save',{id,filename:'demo.zip',entries}),true);
    await env.release(id);
    const data = await readFile(env.path);
    const unpacked = unzipSync(data);
    assert.equal(strFromU8(unpacked[manifest]),manifestData.toString());
    assert.ok(file.equals(unpacked[first.path]));
    assert.equal(unpacked['空.txt'].length,0);
    env.setTarget(undefined);
    const cancelled = await env.begin('write');
    assert.equal(await env.call('save',{id:cancelled,filename:'test.zip',entries:[]}),false);
    await env.release(cancelled);
    assert.ok(data.equals(await readFile(env.path)));
    assert.deepEqual(await readdir(join(env.directory,'archive-work')),[]);
});

test('native ZIP imports deflate and stored files in one transaction, reopens them and rejects stale revisions',async t=>{
    const env = await fixture(t);
    const shared = {...first,path:'projects/b/files/原图.png'};
    const {id,json,entries} = await env.open(zipSync({...files,'projects/':new Uint8Array(),[shared.path]:text('abc')}));
    assert.equal(json,manifestData.toString());
    assert.equal(entries.length,4);
    assert.equal(await env.call('commit',{id,files:[first,other,shared]}),true);
    await env.release(id);
    await env.restart();
    assert.equal((await env.read()).toString(),'abc');
    assert.equal((await env.read({store:'media',key:other.storageKey})).toString(),'movie');
    assert.equal((await env.db.call('stats')).files,2);
    assert.equal((await readdir(join(env.directory,'lib','originals'))).length,2);
    await assert.rejects(env.db.importFiles([first],async()=> {
        await env.save(text('new'));
        return [text('old')];
    },new AbortController().signal));
    assert.equal((await env.read()).toString(),'new');
});

test('ZIP path rules, malformed CRC, undeclared media and a conflicting shared original cannot change the library',async t=>{
    const env = await fixture(t);
    await env.save(text('old'));
    for (const name of ['../wrong','foo/%2e%2e/file','a//b','C:/file','a\\b']) {
        await assert.rejects(env.open(zipSync({...files,[name]:text('bad')})));
    }
    const chunks = [];
    const writer = new Zip((error, data) => { if(error) throw error; chunks.push(data); });
    for (let i=0;i<2;i++) {
        const entry = new ZipPassThrough(manifest);
        writer.add(entry); entry.push(manifestData,true);
    }
    writer.end();
    await assert.rejects(env.open(Buffer.concat(chunks)));
    const bad = Buffer.from(zipSync(files, {level:0}));
    const pos = bad.indexOf(text('movie'),bad.indexOf(text(other.path))+Buffer.byteLength(other.path));
    assert.ok(pos>0); bad[pos] ^= 1;
    const conflict = {...first, path:'projects/b/files/shared.png'};
    for (const [data,list] of [[bad,[first,other]], [zipSync(files),[first]],
        [zipSync(files),[first,{...other,bytes:8}]],
        [zipSync({...files,[conflict.path]:text('xyz')}),[first,other,conflict]]]) {
        const {id} = await env.open(data);
        await assert.rejects(env.call('commit',{id,files:list}));
        await env.release(id);
        assert.equal((await env.read()).toString(),'old');
        assert.equal((await env.db.call('stats')).files,1);
        assert.equal((await readdir(join(env.directory,'lib','originals'))).length,1);
    }
    assert.deepEqual(await readdir(join(env.directory,'archive-work')),[]);
});

test('failure to read an original during streaming export cannot replace an existing destination ZIP',async t=>{
    const env = await fixture(t);
    await writeFile(env.path,text('previous'));
    await env.save(text('old'));
    const {digest} = await env.call('metadata',ref);
    const entries = [{name:'安全.png',size:3,ref:{...ref,digest}}];
    await env.save(text('new'));
    for (const items of [entries,[{...entries[0],name:'bad/../file'}]]) {
        const id = await env.begin('write');
        await assert.rejects(env.call('save',{ id,filename:'safe.zip',entries:items }));
        await env.release(id);
    }
    const info = await env.call('metadata',ref);
    const folder = join(env.directory,'lib','originals');
    await writeFile(join(folder,(await readdir(folder))[0]),text('bad'));
    const id = await env.begin('write');
    await assert.rejects(env.call('save',{id,filename:'safe.zip',entries:[{name:'a',size:3,ref:{...ref,digest:info.digest}}]}));
    await env.release(id);
    assert.equal(await readFile(env.path,'utf8'),'previous');
    assert.equal((await readdir(env.directory)).some(n=>n.endsWith('.part')),false);
    assert.deepEqual(await readdir(join(env.directory,'archive-work')),[]);
});
