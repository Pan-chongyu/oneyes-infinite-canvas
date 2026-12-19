import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {generateKeyPairSync,verify,sign,createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {prepareBlockmaps} from '../scripts/prepare-ota-blockmaps.mjs';
const require=createRequire(import.meta.url),{filename,platformKey,RELEASE_ROOT,readManifest}=require('../desktop/update-policy.cjs');
const {readManifest:legacyManifest}=require('./fixtures/legacy-update.cjs').legacyUpdate('update-policy.cjs');

test('release source version, lock and tag file agree before building native packages',async()=>{
  const [pkg,lock,tag]=await Promise.all(['package.json','package-lock.json','VERSION'].map(file=>readFile(file,'utf8')));
  const version=JSON.parse(pkg).version;
  assert.equal(tag.trim(),'v'+version);
  assert.equal(JSON.parse(lock).version,version);
  assert.equal(JSON.parse(lock).packages[''].version,version);
});
test('release requires all twelve native installers and hashes RPM architecture aliases',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'canvas-release-'));
  try {
    const {version}=JSON.parse(await readFile('package.json','utf8'));
    const currentPayload=Buffer.from('shared installer fixture '.repeat(2000)+'new release');
    const files=[];
    // Actual electron-builder filenames, including target-specific Linux aliases.
    for(const suffix of ['Windows-x64-Setup.exe','Windows-arm64-Setup.exe','macOS-x64.dmg','macOS-x64.zip','macOS-arm64.dmg','macOS-arm64.zip','Linux-x86_64.AppImage','Linux-amd64.deb','Linux-x86_64.rpm','Linux-arm64.AppImage','Linux-arm64.deb','Linux-aarch64.rpm']) {
      const name=`OneYes-Canvas-${version}-${suffix}`;
      await writeFile(join(dir,name),currentPayload);files.push(name);
    }
    await prepareBlockmaps(dir);
    const keys=generateKeyPairSync('ed25519'),publicKey=keys.publicKey.export({format:'pem',type:'spki'}),privateKey=keys.privateKey.export({format:'pem',type:'pkcs8'});
    const run=()=>spawnSync(process.execPath,['scripts/verify-desktop-release.mjs',dir],{encoding:'utf8',env:{...process.env,CANVAS_OTA_PRIVATE_KEY:privateKey,CANVAS_OTA_TEST_PUBLIC_KEY:publicKey}});
    const result=run();assert.equal(result.status,0,result.stderr);
    const sums=await readFile(join(dir,'SHA256SUMS.txt'),'utf8');
    assert.equal(sums.trim().split('\n').length,12);assert.ok(sums.includes('Linux-aarch64.rpm'));
    const text=await readFile(join(dir,'canvas-latest.json'),'utf8'),signature=await readFile(join(dir,'canvas-latest.json.sig'),'utf8');
    assert.ok(verify(null,Buffer.from(text),publicKey,Buffer.from(signature.trim(),'base64')));
    assert.equal(Object.keys(JSON.parse(text).platforms).length,10);
    assert.equal(JSON.parse(text).platforms['win32-x64-nsis'].rangeBlockmap.file,filename(version,'win32','x64','nsis')+'.blockmap');
    assert.equal((await readFile(join(dir,'SHA256SUMS-blockmaps.txt'),'utf8')).trim().split('\n').length,10);
    for(const [key,entry] of Object.entries(JSON.parse(text).platforms)){
      const [platform,arch,format]=key.split('-');
      assert.equal(readManifest(text,signature,{platform,arch,format},publicKey).blockmap.file,entry.file+'.blockmap');
      const legacy=legacyManifest(text,signature,{platform,arch,format},publicKey);
      assert.equal(legacy.blockmap,undefined,'legacy clients must use the signed full package without per-range API calls');
      assert.equal(legacy.url,entry.url);assert.equal(legacy.sha256,entry.sha256);
      assert.equal(entry.blockmap,undefined,'publishing a legacy range map would reactivate the API storm');
    }
    assert.ok(JSON.parse(text).platforms['linux-arm64-rpm'].file.endsWith('Linux-aarch64.rpm'));
    const baseDir=await mkdtemp(join(tmpdir(),'canvas-release-base-'));
    try {
      const previous='0.20.20',basePayload=Buffer.from('shared installer fixture '.repeat(2000)+'previous release'),basePlatforms={};
      for(const platform of ['win32','darwin','linux'])for(const arch of ['x64','arm64'])for(const format of {win32:['nsis'],darwin:['zip'],linux:['AppImage','deb','rpm']}[platform]){
        const file=filename(previous,platform,arch,format);
        basePlatforms[platformKey({platform,arch,format})]={file,url:`${RELEASE_ROOT}/download/v${previous}/${file}`,size:basePayload.length,sha256:createHash('sha256').update(basePayload).digest('hex')};
        await writeFile(join(baseDir,file),basePayload);
      }
      const baseText=JSON.stringify({schema:1,version:previous,notes:'base',platforms:basePlatforms});
      await writeFile(join(baseDir,'canvas-latest.json'),baseText);
      await writeFile(join(baseDir,'canvas-latest.json.sig'),sign(null,Buffer.from(baseText),privateKey).toString('base64'));
      const reportsEnv={...process.env,CANVAS_OTA_PRIVATE_KEY:privateKey,CANVAS_OTA_TEST_PUBLIC_KEY:publicKey,CANVAS_OTA_BASE_DIR:baseDir,CANVAS_OTA_BLOCKMAP_REPORTS:'1'};
      assert.notEqual(spawnSync(process.execPath,['scripts/verify-desktop-release.mjs',dir],{encoding:'utf8',env:reportsEnv}).status,0,'a missing reconstruction report must block publishing');
      for(const key of Object.keys(basePlatforms)){
        const check=spawnSync(process.execPath,['scripts/verify-block-update.mjs',key,dir,baseDir],{encoding:'utf8',env:reportsEnv});
        assert.equal(check.status,0,check.stderr);
        const report=JSON.parse(await readFile(join(dir,`OTA-BLOCKS-${key}.json`),'utf8'));
        assert.ok(report.reusedBytes>0);assert.ok(report.downloadBytes<report.size);
      }
      const reportsRun=()=>spawnSync(process.execPath,['scripts/verify-desktop-release.mjs',dir],{encoding:'utf8',env:reportsEnv});
      assert.equal(reportsRun().status,0,'every report must be checked without downloading bases again');
      const reportPath=join(dir,'OTA-BLOCKS-linux-arm64-rpm.json'),reportText=await readFile(reportPath,'utf8');
      await writeFile(reportPath,reportText.replace(/"sha256": "[a-f0-9]+"/,`"sha256": "${'0'.repeat(64)}"`));
      assert.notEqual(reportsRun().status,0,'a report for different bytes must block signing');await writeFile(reportPath,reportText);
      const runDelta=()=>spawnSync(process.execPath,['scripts/verify-desktop-release.mjs',dir],{encoding:'utf8',env:{...process.env,CANVAS_OTA_PRIVATE_KEY:privateKey,CANVAS_OTA_TEST_PUBLIC_KEY:publicKey,CANVAS_OTA_BASE_DIR:baseDir,CANVAS_OTA_BSDIFF:''}});
      const deltaRun=runDelta();assert.equal(deltaRun.status,0,deltaRun.stderr);
      const deltaText=await readFile(join(dir,'canvas-latest.json'),'utf8'),deltaSignature=await readFile(join(dir,'canvas-latest.json.sig'),'utf8');
      const manifest=JSON.parse(deltaText);assert.equal(Object.keys(manifest.deltas).length,10);
      for(const key of Object.keys(manifest.deltas)){
        const [platform,arch,format]=key.split('-');
        const entry=readManifest(deltaText,deltaSignature,{platform,arch,format},publicKey,previous);
        assert.equal(entry.delta.from,previous);assert.equal(entry.delta.targetSha256,entry.sha256);
        assert.equal(createHash('sha256').update(await readFile(join(dir,entry.delta.file))).digest('hex'),entry.delta.sha256);
      }
      assert.equal((await readFile(join(dir,'SHA256SUMS.txt'),'utf8')).trim().split('\n').length,12);
      assert.equal((await readFile(join(dir,'SHA256SUMS-deltas.txt'),'utf8')).trim().split('\n').length,10);
      const independent=await mkdtemp(join(tmpdir(),'canvas-release-independent-'));
      try{
        const target={platform:'win32',arch:'x64',format:'nsis'},file=filename(version,target.platform,target.arch,target.format);
        await copyFile(join(dir,file),join(independent,file));
        await copyFile(join(dir,file+'.blockmap'),join(independent,file+'.blockmap'));
        const env={...process.env,CANVAS_OTA_PRIVATE_KEY:'',CANVAS_OTA_TEST_PUBLIC_KEY:publicKey,CANVAS_OTA_BASE_DIR:baseDir,CANVAS_OTA_BSDIFF:'',CANVAS_OTA_DELTA_TARGET:platformKey(target)};
        const generated=spawnSync(process.execPath,['scripts/verify-desktop-release.mjs',independent],{encoding:'utf8',env});
        assert.equal(generated.status,0,generated.stderr);
        await assert.rejects(readFile(join(independent,'canvas-latest.json')),'independent jobs must never sign or publish a partial manifest');
        const deltaFile=readManifest(deltaText,deltaSignature,target,publicKey,previous).delta.file;
        await copyFile(join(independent,deltaFile),join(dir,deltaFile));
        const aggregate=()=>spawnSync(process.execPath,['scripts/verify-desktop-release.mjs',dir],{encoding:'utf8',env:{...env,CANVAS_OTA_DELTA_TARGET:'',CANVAS_OTA_PRIVATE_KEY:privateKey,CANVAS_OTA_PREBUILT_DELTAS:'1',CANVAS_OTA_BSDIFF:'must-not-generate-during-aggregation'}});
        assert.equal(aggregate().status,0,'final aggregation must reconstruct the prebuilt deltas without rerunning bsdiff');
        await writeFile(join(dir,deltaFile),'tampered');assert.notEqual(aggregate().status,0,'tampered worker artifacts must block signing');
        await rm(join(dir,deltaFile));assert.equal(aggregate().status,0,'a skipped delta keeps the signed full package available');
        const aggregated=JSON.parse(await readFile(join(dir,'canvas-latest.json'),'utf8'));
        assert.equal(Object.keys(aggregated.platforms).length,10);assert.equal(Object.keys(aggregated.deltas).length,9);
        await copyFile(join(independent,deltaFile),join(dir,deltaFile));
        const pin=spawnSync(process.execPath,['scripts/prepare-ota-base.mjs',baseDir,'--pinned','--manifest-only'],{encoding:'utf8',env});
        assert.equal(pin.status,0,pin.stderr);
      }finally{await rm(independent,{recursive:true,force:true});}
      const skipped=spawnSync(process.execPath,['scripts/verify-desktop-release.mjs',dir],{encoding:'utf8',env:{...process.env,CANVAS_OTA_PRIVATE_KEY:privateKey,CANVAS_OTA_TEST_PUBLIC_KEY:publicKey,CANVAS_OTA_BASE_DIR:baseDir,CANVAS_OTA_BSDIFF:process.execPath,CANVAS_OTA_DELTA_TIMEOUT_MS:'1000'}});
      assert.equal(skipped.status,0,skipped.stderr);assert.equal(JSON.parse(await readFile(join(dir,'canvas-latest.json'),'utf8')).deltas,undefined);await assert.rejects(readFile(join(dir,'SHA256SUMS-deltas.txt')));
      await writeFile(join(baseDir,Object.values(basePlatforms)[0].file),'tampered');assert.notEqual(runDelta().status,0);
    } finally {await rm(baseDir,{recursive:true,force:true});}
    await rm(join(dir,files[0]));assert.notEqual(run().status,0);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('parallel release covers every OTA target and publishes only after all builds and delta jobs pass', async()=>{
  const {parse}=require('../canvas-agent/node_modules/yaml');
  const workflow=parse(await readFile('.github/workflows/desktop-release.yml','utf8'));
  const mac = workflow.jobs.build.strategy.matrix.include.filter(item=>item.platform==='macOS');
  assert.deepEqual(mac.map(item=>[item.arch,item.os]),[
    ['x64','macos-15-intel'],
    ['arm64',"${{ github.run_attempt == '1' && 'macos-26' || github.run_attempt == '2' && 'xcode-27' || 'macos-15' }}"],
  ]);
  assert.equal(workflow.jobs.build['runs-on'],'${{ matrix.os }}');
  assert.ok(workflow.jobs.build.steps.some(step=>step.name==='Validate version and architecture' && step.run.includes('process.arch')));
  assert.ok(workflow.jobs.build.steps.some(step=>step.name==='Smoke test macOS package' && step.run.includes('codesign --verify') && step.run.includes('--smoke-test')));
  assert.equal(workflow.jobs.build['timeout-minutes'],'${{ matrix.timeout || 35 }}');
  for(const target of workflow.jobs.build.strategy.matrix.include) assert.equal(target.timeout??35,target.platform==='Windows'&&target.arch==='arm64'?50:35,'only Windows ARM64 has the approved longer build deadline');
  for(const job of ['ota-base','delta','publish']) assert.equal(workflow.jobs[job]['runs-on'],'ubuntu-24.04');
  for(const job of ['build']) {
    const prepare=workflow.jobs[job].steps.findIndex(step=>step.uses==='./.github/actions/linux-network');
    const install = workflow.jobs[job].steps.findIndex(step => step.name === 'Install Linux packaging tools');
    assert.ok(prepare >= 0 && prepare < install);
    assert.equal(workflow.jobs[job].steps[install].run, 'sudo apt-get -o Acquire::Languages=none update -qq && sudo apt-get install -y rpm libfuse2t64 xvfb');
  }
  const expected=['win32','darwin','linux'].flatMap(platform=>['x64','arm64'].flatMap(arch=>({win32:['nsis'],darwin:['zip'],linux:['AppImage','deb','rpm']}[platform]).map(format=>platformKey({platform,arch,format}))));
  assert.deepEqual(workflow.jobs.delta.strategy.matrix.include.map(item=>item.target).sort(),expected.sort());
  assert.deepEqual(workflow.jobs.delta.needs,['build','desktop-ui','ota-base']);
  assert.deepEqual(workflow.jobs.publish.needs,['build','desktop-ui','ota-base','delta']);
  assert.ok(workflow.jobs.delta.steps.some(step=>step.run?.startsWith('node scripts/verify-block-update.mjs ')));
  assert.ok(!workflow.jobs.delta.steps.some(step=>step.env?.CANVAS_OTA_BSDIFF));
  assert.ok(workflow.jobs.build.steps.some(step=>step.run==='node scripts/prepare-ota-blockmaps.mjs desktop-dist'));
  assert.ok(workflow.jobs.build.steps.some(step=>step.with?.path?.includes('desktop-dist/*.blockmap')));
  assert.equal(workflow.jobs.publish.steps.find(step=>step.name==='Verify every platform and generate checksums').env.CANVAS_OTA_BLOCKMAP_REPORTS,'1');
  assert.ok(workflow.jobs.publish.steps.some(step=>step.run==='node scripts/prepare-ota-base.mjs release-base --pinned --manifest-only'));
  assert.equal(JSON.parse(await readFile('package.json','utf8')).build.nsis.differentialPackage,'store-asar');
});

test('native UI coverage is complete and unique even when installers run independently', async () => {
  const {parse} = require('../canvas-agent/node_modules/yaml');
  const {jobs} = parse(await readFile('.github/workflows/desktop-release.yml', 'utf8'));
  const ui = jobs['desktop-ui'], build = jobs.build;
  const path = './.github/actions/desktop-ui';
  const [prepare, ...suite] = parse(await readFile(path + '/action.yml', 'utf8')).runs.steps;
  const {scripts} = JSON.parse(await readFile('package.json', 'utf8'));
  const expected = Object.keys(scripts).filter(name => scripts[name].startsWith('node scripts/test-agent-chat.mjs')).sort();
  assert.equal(prepare.run, 'node scripts/test-agent-chat.mjs --prepare-ui');
  assert.deepEqual(suite.map(s => s.run.replace('npm run ', '')).sort(), expected);
  assert.ok([prepare, ...suite].every(s => s.shell === 'bash' && !s.if && !s['continue-on-error']));
  assert.equal(ui.if, build.if);
  assert.equal(ui['runs-on'], '${{ matrix.os }}');
  assert.equal(ui['timeout-minutes'], build['timeout-minutes']);
  assert.ok(!ui.needs && !build.needs, 'UI should not wait for packaging or vice versa');
  for (const job of [build, ui]) {
    assert.ok(job.steps.some(s => s.uses === 'actions/checkout@v4' && !s.with?.ref));
    const index = job.steps.findIndex(s => s.uses === path);
    assert.ok(index > 0 && !job.steps[index]['continue-on-error'] && !job['continue-on-error']);
    assert.equal(job.steps.filter(s => s.uses === path).length, 1);
    assert.match(job.steps[index].env.CANVAS_UI_BUNDLE, /runner\.temp.*github\.run_attempt/);
    for (const command of ['npm ci', 'npm ci --prefix web', 'npm ci --prefix canvas-agent --include=optional', 'npm run media:prepare', 'npm run native:prepare']) {
      assert.ok(job.steps.slice(0, index).some(s => s.run === command), command);
    }
    assert.ok(!job.steps.some(s => suite.some(t => s.run === t.run)));
    assert.ok(job.steps.some(s => s.if === 'always()' && s.run?.includes('build-resource-relay.mjs stop')));
  }
  assert.equal(build.steps.find(s => s.uses === path).if, "matrix.target == 'mac' && matrix.arch == 'arm64'");
  assert.ok(!ui.steps.find(s => s.uses === path).if);
  const targets = build.strategy.matrix.include;
  const bundled = targets.filter(t => t.target === 'mac' && t.arch === 'arm64');
  const ids = rows => rows.map(t => [t.os, t.platform, t.arch, t.timeout ?? 35].join('/')).sort();
  assert.equal(targets.length, 6);
  assert.deepEqual(ids([...ui.strategy.matrix.include, ...bundled]), ids(targets));
  assert.ok(ui.steps.some(s => s.run === 'npm --prefix canvas-agent run build'));
  assert.ok(ui.steps.some(s => s.run?.includes('process.arch') && s.run.includes('GITHUB_SHA')));
  assert.ok(ui.steps.some(s => s.run?.includes('xvfb') && s.if === "matrix.platform == 'Linux'"));
  const commands = build.steps.map(s => s.run);
  const built = commands.indexOf('npm run build -- --renderer-only'), packaged = commands.findIndex(s => s?.startsWith('npm run dist '));
  assert.equal(scripts.pretest, 'npm --prefix canvas-agent run build');
  assert.ok(commands.indexOf('npm test') >= 0 && commands.indexOf('npm test') < built);
  for (const command of ['npm run test:smart-edit', 'npm run test:codec', 'npm run test:creator-codec']) {
    assert.ok(commands.indexOf(command) > built && commands.indexOf(command) < packaged, command);
  }
  assert.ok(build.steps.some(s => s.run === 'npm run test:ota-package' && s.if === "matrix.target == 'win'"));
  for (const job of [jobs.delta, jobs.publish]) {
    assert.equal(job.if, "github.ref_type == 'tag'");
    assert.ok(job.needs.includes('desktop-ui') && job.needs.includes('build'));
  }
});

test('prepared UI pages share compiled assets but isolate writes, restarts and stale builds', async t => {
  const { directorFixture, prepareUIBundle } = await import('../scripts/director-fixture.mjs');
  const temp = await mkdtemp(join(tmpdir(), 'canvas-ui-build-'));
  t.after(() => rm(temp, {recursive:true, force:true}));
  const bundle = join(temp, 'pages');
  const options = {
    outDir: bundle, fixtures: ['creation', 'audio'], react: () => ({}), builtinPlugins: () => ({}),
    async build({build, plugins}) {
      for (const id of build.rollupOptions.input) {
        const html = plugins.at(-1).load(id);
        await writeFile(join(bundle, id.split('/').at(-1)), html);
      }
      await writeFile(join(bundle, 'common.js'), 'original');
    },
  };
  await prepareUIBundle(options);
  await assert.rejects(prepareUIBundle(options), { code: 'EEXIST' });
  const first = await directorFixture({ fixture: 'audio', bundle });
  t.after(first.close);
  await writeFile(join(first.root, 'common.js'), 'changed');
  await writeFile(join(first.root, 'receipt.json'), '{}');
  const second = await directorFixture({ fixture: 'creation', bundle });
  t.after(second.close);
  assert.match(await readFile(join(first.root,'index.html'),'utf8'), /audio\.tsx/);
  assert.match(await readFile(join(second.root,'index.html'),'utf8'), /creation\.tsx/);
  assert.equal(await readFile(join(second.root, 'common.js'),'utf8'), 'original');
  await assert.rejects(readFile(join(second.root, 'receipt.json')), { code:'ENOENT' });
  await assert.rejects(directorFixture({fixture:'director', bundle}), { code:'ENOENT' });
});
