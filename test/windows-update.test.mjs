import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
const require = createRequire(import.meta.url), run = promisify(execFile);
const { prepareInstall } = require('../desktop/update-install.cjs');
const { downloadBlocks, readBlockmap } = require('../desktop/update-blockmap.cjs');

test('Windows helper waits for its parent, installs real NSIS in Unicode paths, verifies the version and reopens', { skip: process.platform !== 'win32' }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'canvas-win-ota-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const compiler = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe');
    const { getMakeNsisPath } = require('app-builder-lib/out/toolsets/windows.js');
    const nsis = await getMakeNsisPath();
    const source = join(root, 'app.cs'), next = join(root, 'next.exe'), old = join(root, 'old.exe');
    const program = version => `using System.IO; using System.Reflection; [assembly: AssemblyInformationalVersion("${version}.0")] class App { static void Main(string[] args) { var root=System.AppDomain.CurrentDomain.BaseDirectory; File.WriteAllText(Path.Combine(root,"opened.txt"),string.Join(" ",args)); if(args.Length>0&&args[0]=="--oneyes-updated") { if(File.Exists(Path.Combine(root,"fail-launch")))return; while(!File.Exists(Path.Combine(root,"allow-ready")))System.Threading.Thread.Sleep(10); File.WriteAllText(File.ReadAllText(Path.Combine(root,"ack-path.txt")),"ready"); } } }`;
    for (const [file, version] of [[old, '0.20.0'], [next, '0.21.0']]) {
        await writeFile(source, program(version));
        await run(compiler, ['/nologo', '/target:winexe', '/out:' + file, source], { windowsHide: true });
    }
    const childScript = join(root, 'apply.cjs');
    await writeFile(childScript, `const fs=require('node:fs/promises');const {prepareInstall}=require(${JSON.stringify(resolve('desktop/update-install.cjs'))});(async()=>{const plan=JSON.parse(await fs.readFile(process.argv[2],'utf8'));const apply=await prepareInstall(plan);await apply();console.log('HANDOFF');await fs.writeFile(plan.root+'/handoff','ready');setInterval(async()=>{if(await fs.access(plan.root+'/exit').then(()=>true,()=>false))process.exit(0)},10)})().catch(e=>{console.error(e.message);process.exit(1)});`);
    const inspect = join(root, 'inspect.ps1');
    await writeFile(inspect, `param([long]$Handle,[string]$Action,[string]$Capture)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public class WindowProbe {
  public delegate bool Visitor(IntPtr hwnd, IntPtr param);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hwnd, Visitor visitor, IntPtr param);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr size, StringBuilder text);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder name, int size);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr a, IntPtr b);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, int flags);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hwnd, int msg, IntPtr a, IntPtr b);
  public static string Text(IntPtr hwnd) { var text=new StringBuilder(2048);SendMessage(hwnd,13,(IntPtr)text.Capacity,text);return text.ToString(); }
  public static string[] Children(IntPtr hwnd) { var result=new List<string>();EnumChildWindows(hwnd,(h,p)=>{result.Add(Text(h));return true;},IntPtr.Zero);return result.ToArray(); }
  public static bool Marquee(IntPtr hwnd) { bool result=false;EnumChildWindows(hwnd,(h,p)=>{var name=new StringBuilder(256);GetClassName(h,name,256);if(name.ToString().Contains("msctls_progress32"))result=(GetWindowLong(h,-16)&8)!=0;return true;},IntPtr.Zero);return result; }
  public static int HitHeader(IntPtr hwnd) { Rect r; GetWindowRect(hwnd,out r);return (int)SendMessage(hwnd,0x84,IntPtr.Zero,(IntPtr)(((r.Top+12)<<16)|((r.Left+180)&0xffff))); }
  public static void Button(IntPtr hwnd, string text) { EnumChildWindows(hwnd,(h,p)=>{if(Text(h)==text)PostMessage(h,0xF5,IntPtr.Zero,IntPtr.Zero);return true;},IntPtr.Zero); }
  public static object[] Controls(IntPtr hwnd) {
    var result=new List<object>(); Rect window;GetWindowRect(hwnd,out window);
    EnumChildWindows(hwnd,(h,p)=>{var text=Text(h);if(text.Length==1&&(text[0]==0xE8BB||text[0]==0xE921||text[0]==0xE922)) {
      Rect r;GetWindowRect(h,out r);var hit=SendMessage(hwnd,0x84,IntPtr.Zero,(IntPtr)((((r.Top+r.Bottom)/2)<<16)|(((r.Left+r.Right)/2)&0xffff)));
      result.Add(new {text,left=r.Left-window.Left,top=r.Top-window.Top,width=r.Right-r.Left,enabled=IsWindowEnabled(h),hit=(int)hit});
    }return true;},IntPtr.Zero);return result.ToArray();
  }
  public static void Capture(IntPtr hwnd, string path) {
    Rect r;GetWindowRect(hwnd,out r);
    using(var image=new System.Drawing.Bitmap(r.Right-r.Left,r.Bottom-r.Top))using(var graphics=System.Drawing.Graphics.FromImage(image)) {
      var dc=graphics.GetHdc();try { PrintWindow(hwnd,dc,2); } finally { graphics.ReleaseHdc(dc); }image.Save(path,System.Drawing.Imaging.ImageFormat.Png);
    }
  }
}
'@
if($Action -eq 'close'){[void][WindowProbe]::PostMessage([IntPtr]$Handle,16,[IntPtr]::Zero,[IntPtr]::Zero)}
if($Action -eq 'restore'){[void][WindowProbe]::ShowWindow([IntPtr]$Handle,9)}
if($Action -eq 'minimize-button'){[WindowProbe]::Button([IntPtr]$Handle,[string][char]0xE921)}
if($Action -eq 'close-button'){[WindowProbe]::Button([IntPtr]$Handle,[string][char]0xE8BB)}
if($Action.StartsWith('button:')){[WindowProbe]::Button([IntPtr]$Handle,$Action.Substring(7))}
if($Capture){[WindowProbe]::Capture([IntPtr]$Handle,$Capture)}
@{visible=[WindowProbe]::IsWindowVisible([IntPtr]$Handle);minimized=[WindowProbe]::IsIconic([IntPtr]$Handle);title=[WindowProbe]::Text([IntPtr]$Handle);text=[WindowProbe]::Children([IntPtr]$Handle);buttons=[WindowProbe]::Controls([IntPtr]$Handle);marquee=[WindowProbe]::Marquee([IntPtr]$Handle);caption=([WindowProbe]::GetWindowLong([IntPtr]$Handle,-16)-band 0xC00000)-ne 0;headerHit=[WindowProbe]::HitHeader([IntPtr]$Handle)}|ConvertTo-Json -Depth 4 -Compress
`);
    const probe = async (ready, action = '', capture = '') => {
        const { stdout, stderr } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', inspect, '-Handle', String(ready.window), '-Action', action, '-Capture', capture], { windowsHide: true, encoding: 'utf8' });
        assert.ok(stdout.trim(), 'Native window inspection failed: ' + stderr);
        return JSON.parse(stdout);
    };
    const quote = value => '"' + value.replaceAll('$', '$$').replaceAll('"', '$\\"') + '"';
    for (const scenario of ['success', 'installer', 'version', 'integrity', 'launch', 'space', 'locked', 'prepare']) {
        const folder = join(root, '更新 缓存 ' + scenario), destination = join(root, '安装 目录 ' + scenario), executable = join(destination, 'OneYes Canvas.exe');
        await mkdir(folder); await mkdir(destination); await copyFile(old, executable);
        const file = join(folder, 'setup.exe'), nsi = join(folder, 'fixture.nsi');
        const iconHook = ['success', 'space'].includes(scenario) ? `!define ESTIMATED_SIZE ${scenario === 'space' ? 2147483647 : 1}\n!define PROJECT_DIR ${quote(resolve('.'))}\n!define BUILD_RESOURCES_DIR ${quote(resolve('desktop/resources'))}\n!define APP_EXECUTABLE_FILENAME "OneYes Canvas.exe"\n!include ${quote(resolve(require('../package.json').build.nsis.include))}\n` : '';
        await writeFile(nsi, '\ufeff' + `Unicode true\nName "Canvas OTA isolated test"\nOutFile ${quote(file)}\nRequestExecutionLevel user\nSilentInstall silent\n${iconHook}${iconHook ? `Function .onInit\n!insertmacro customInit\nFunctionEnd\n` : ''}Section\n${scenario === 'success' ? `FileOpen $0 ${quote(join(folder, 'installer-running'))} w\nFileClose $0\nwaiting:\nIfFileExists ${quote(join(folder, 'allow-install'))} install\nSleep 10\nGoto waiting\ninstall:\n` : ''}${scenario === 'installer' ? 'SetErrorLevel 2' : scenario === 'version' ? '' : `SetOutPath "$INSTDIR"\nFile "/oname=OneYes Canvas.exe" ${quote(next)}`}\n${scenario === 'success' ? '!insertmacro customInstall\n' : ''}SectionEnd\n`);
        await run(nsis.path, ['/V2', nsi], { env: { ...process.env, ...nsis.env }, windowsHide: true });
        if (scenario === 'success') {
            const baseFile = join(folder, 'base-setup.exe'), baseNsi = join(folder, 'base.nsi');
            await writeFile(baseNsi, '\ufeff' + `Unicode true\nName "Canvas OTA base"\nOutFile ${quote(baseFile)}\nRequestExecutionLevel user\nSilentInstall silent\nSection\nSetOutPath "$INSTDIR"\nFile "/oname=OneYes Canvas.exe" ${quote(old)}\nSectionEnd\n`);
            await run(nsis.path, ['/V2', baseNsi], { env: { ...process.env, ...nsis.env }, windowsHide: true });
            const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
            for (const path of [baseFile, file]) await buildBlockMap(path, 'gzip', path + '.blockmap');
            const baseBytes = await readFile(baseFile), nextBytes = await readFile(file), outputFile = join(folder, 'reconstructed.exe');
            await readBlockmap(file + '.blockmap', nextBytes.length);
            const sha = bytes => createHash('sha256').update(bytes).digest('hex');
            const info = { size: nextBytes.length, sha256: sha(nextBytes), blockmap: { sha256: sha(await readFile(file + '.blockmap')) }, url: 'https://invalid.test/setup.exe' };
            const progress = [];
            await downloadBlocks({ baseFile, oldMapFile: baseFile + '.blockmap', newMapFile: file + '.blockmap', base: { size: baseBytes.length, sha256: sha(baseBytes), blockmap: { sha256: sha(await readFile(baseFile + '.blockmap')) } }, entry: info, outputFile,
                changed: state => progress.push(state), fetcher: async (_url, init) => {
                    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
                    return new Response(nextBytes.subarray(Number(start), Number(end) + 1), { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${nextBytes.length}` } });
                } });
            assert.ok(progress.at(-1).reused > 0, 'real NSIS and builder block maps must reuse bytes');
            assert.equal(sha(await readFile(outputFile)), info.sha256); await copyFile(outputFile, file);
        }
        const sha256 = scenario === 'integrity' ? 'a'.repeat(64) : createHash('sha256').update(await readFile(file)).digest('hex');
        const plan = { platform: 'win32', format: 'nsis', root: folder, folder, destination, executable, file, currentVersion: '0.20.0', version: '0.21.0', sha256 };
        await writeFile(join(destination, 'ack-path.txt'), join(folder, 'installed-0.21.0.ok'));
        if (scenario === 'launch') await writeFile(join(destination, 'fail-launch'), 'fail');
        if (scenario === 'prepare') plan.file = join(folder, 'missing.exe');
        const config = join(folder, 'fixture.json'); await writeFile(config, JSON.stringify(plan));
        const child = spawn(process.execPath, [childScript, config], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = ''; child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
        const finished = new Promise((resolve, reject) => { child.once('exit', resolve); child.once('error', reject); });
        const wait = async condition => { const end = Date.now() + 20000; while (!await condition()) { if (Date.now() > end) throw Error('Windows OTA fixture timed out: ' + scenario + ': ' + output + ': ' + await readFile(join(folder, 'install-error.txt'), 'utf8').catch(() => 'no failure marker')); await new Promise(resolve => setTimeout(resolve, 25)); } };
        const exists = path => access(path).then(() => true, () => false);
        let ready, lock;
        try {
            if (scenario === 'prepare') {
                assert.equal(await finished, 1); assert.match(output, /无法启动 Windows 更新助手/);
                assert.equal(await exists(join(destination, 'opened.txt')), false, 'failed startup must leave the old app running');
                continue;
            }
            await wait(() => exists(join(folder, 'handoff')));
            ready = JSON.parse(await readFile(join(folder, 'install-ready'), 'utf8'));
            let ui = await probe(ready);
            assert.equal(ui.visible, true, 'a visible native update window must exist before the parent exits');
            assert.match(ui.title, /正在关闭旧版/);
            assert.equal(ui.caption, false, 'update content and title bar must share one surface');
            assert.equal(ui.headerHit, 2, 'integrated header must retain native window dragging');
            const buttons = ['\uE8BB', '\uE921', '\uE922'].map(text => ui.buttons.find(button => button.text === text));
            assert.ok(buttons.every(Boolean), 'macOS-style close, minimize and disabled zoom controls must exist');
            assert.ok(buttons[0].left < buttons[1].left && buttons[1].left < buttons[2].left, 'traffic lights must be ordered at the left of the header');
            assert.ok(buttons[0].left + buttons[0].width <= buttons[1].left && buttons[1].left + buttons[1].width <= buttons[2].left, 'window button hit areas must not overlap');
            assert.ok(buttons.every(button => button.top >= 0 && button.left < 100 && button.hit === 1), 'window controls must not be swallowed by the draggable title area');
            assert.equal(buttons[2].enabled, false, 'fixed-size updater must not offer a working maximize action');
            assert.ok(ui.text.some(text => /v0\.20\.0\s+→\s+v0\.21\.0/.test(text)), 'previous and target versions must be visible');
            assert.ok(ui.text.some(text => /^已用 \d+:\d{2}$/.test(text)));
            if (scenario === 'success') {
                await probe(ready, 'minimize-button'); ui = await probe(ready);
                assert.equal(ui.minimized, true, 'custom minimize button must minimize the helper');
                await probe(ready, 'restore');
                await probe(ready, 'close-button'); ui = await probe(ready);
                assert.equal(ui.minimized, true, 'custom close button must preserve the running update');
                await probe(ready, 'restore');
                await probe(ready, 'close'); ui = await probe(ready);
                assert.equal(ui.minimized, true, 'closing the progress window minimizes it without cancelling the update');
                await probe(ready, 'restore');
            }
            assert.equal(await exists(join(destination, 'opened.txt')), false, 'installer must wait for the running app to exit');
            if (scenario === 'locked') {
                lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
                    "$f=[IO.File]::Open($env:LOCK_TARGET,'Open','Read','None');try{[Console]::WriteLine('held');[void][Console]::ReadLine()}finally{$f.Dispose()}"],
                    { windowsHide: true, env: { ...process.env, LOCK_TARGET: executable } });
                let held = ''; lock.stdout.on('data', chunk => { held += chunk; });
                await wait(() => held.includes('held'));
            }
            await writeFile(join(folder, 'exit'), 'exit'); assert.equal(await finished, 0);
            if (scenario === 'success') {
                await wait(() => exists(join(folder, 'installer-running')));
                ui = await probe(ready); assert.match(ui.title, /正在安装新版/); assert.equal(ui.marquee, true, 'installer progress must be honestly indeterminate');
                assert.ok(ui.text.some(text => text.includes('正在解压并替换')), 'NSIS started event must reach the assistant');
                if (process.env.ONEYES_TEST_UPDATE_ARTIFACTS) {
                    await mkdir(process.env.ONEYES_TEST_UPDATE_ARTIFACTS, { recursive: true });
                    await probe(ready, '', join(process.env.ONEYES_TEST_UPDATE_ARTIFACTS, 'windows-installing.png'));
                }
                if (process.env.ONEYES_TEST_UPDATE_WAIT === '1') {
                    const history = join(folder, 'install-diagnostic.txt');
                    await new Promise(resolve => setTimeout(resolve, 60_000));
                    await wait(() => readFile(history, 'utf8').then(log => log.includes('installer-waiting')));
                    const slow = await probe(ready, '', process.env.ONEYES_TEST_UPDATE_ARTIFACTS ? join(process.env.ONEYES_TEST_UPDATE_ARTIFACTS, 'windows-waiting.png') : '');
                    assert.ok(slow.text.some(text => text.includes('安装用时较长')));
                    assert.ok(slow.marquee && !await exists(join(destination, 'opened.txt')));
                }
                await writeFile(join(folder, 'allow-install'), 'continue');
            }
            // WriteAllText creates the file before filling it. Existence alone
            // can observe an empty file on ARM64 before the relaunch args land.
            if (scenario === 'success') {
                await wait(() => readFile(join(destination, 'opened.txt'), 'utf8').then(text => text === '--oneyes-updated', () => false));
                ui = await probe(ready); assert.equal(ui.visible, true); assert.match(ui.title, /正在打开新版/);
                assert.ok(!ui.text.some(text => text.includes('安装用时较长')), 'a new stage clears stale guidance');
                assert.equal(await exists(join(folder, 'installed-0.21.0.ok')), false, 'helper must wait for the new UI readiness, not just process creation');
                await writeFile(join(destination, 'allow-ready'), 'ready');
                await wait(() => exists(join(folder, 'installed-0.21.0.ok')));
                await wait(() => { try { process.kill(ready.pid, 0); return false; } catch { return true; } });
                const log = await readFile(join(folder, 'install-diagnostic.txt'), 'utf8');
                assert.match(log, /package-started[\s\S]*正在刷新快捷方式[\s\S]*更新完成/);
                assert.ok(!log.includes(folder) && !log.includes(destination));
                assert.equal(await readFile(join(folder, 'install-error.txt'), 'utf8').catch(() => ''), '', 'successful install must not use failure fallback');
                assert.equal(await readFile(join(destination, 'opened.txt'), 'utf8'), '--oneyes-updated');
                assert.deepEqual(await readFile(executable), await readFile(next));
                assert.equal(await exists(join(folder, 'install-error.txt')), false);
                const icon = await readFile('desktop/resources/icon.ico'), hash = createHash('sha256').update(icon).digest('hex');
                assert.deepEqual(await readFile(join(destination, 'resources', `oneyes-canvas-${hash}.ico`)), icon, 'real OTA installer must run the icon refresh hook');
                const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
                await run(require('electron'), [resolve('test/fixtures/windows-icons.cjs'), destination], { env, windowsHide: true });
                assert.equal(JSON.parse(await readFile(join(destination, 'icons-verified.json'), 'utf8')).verified, true);
            } else {
                const expectedFailure = 'windows-' + scenario;
                await wait(async () => {
                    const marker = await readFile(join(folder, 'install-error.txt'), 'utf8').catch(error => {
                        if (error.code === 'ENOENT' || error.code === 'EBUSY') return '';
                        throw error;
                    });
                    return marker.trim() === expectedFailure;
                });
                if (lock) {
                    lock.stdin.end('\n');
                    await wait(() => lock.exitCode !== null);
                }
                assert.deepEqual(await readFile(executable), await readFile(scenario === 'launch' ? next : old), 'failed installation must preserve the existing app');
                ui = await probe(ready); assert.equal(ui.visible, true); assert.match(ui.title, /更新未完成/);
                const action = scenario === 'integrity' ? '重新下载' : scenario === 'launch' ? '重新打开' : '重新安装';
                assert.ok(ui.text.includes(action) && ui.text.includes('复制诊断'));
                if (scenario !== 'launch') assert.equal(await exists(join(destination, 'opened.txt')), false, 'failure must not reopen the app before the user chooses');
                if (scenario === 'space') assert.ok(ui.text.some(text => text.includes('磁盘空间不足')));
                if (process.env.ONEYES_TEST_UPDATE_ARTIFACTS) await probe(ready, '', join(process.env.ONEYES_TEST_UPDATE_ARTIFACTS, `windows-failed-${scenario}.png`));
                if (scenario === 'locked') {
                    assert.ok(ui.text.some(text => text.includes('文件正在使用')));
                    await writeFile(join(destination, 'allow-ready'), 'ready');
                    await probe(ready, 'button:' + action);
                    await wait(() => exists(join(folder, 'installed-0.21.0.ok')));
                    assert.deepEqual(await readFile(executable), await readFile(next));
                    const history = await readFile(join(folder, 'install-diagnostic.txt'), 'utf8');
                    assert.match(history, /windows-locked[\s\S]*正在校验更新包[\s\S]*正在安装新版/);
                } else if (scenario === 'installer') {
                    await rm(file);
                    await probe(ready, 'button:' + action);
                    await wait(() => readFile(join(folder, 'install-error.txt'), 'utf8').then(text => text.trim() === 'windows-integrity', () => false));
                    assert.ok((await probe(ready)).text.includes('重新下载'), 'retry must recheck the installer before running it');
                    await probe(ready, 'close');
                } else if (scenario === 'launch') {
                    await rm(join(destination, 'fail-launch'));
                    await rm(file);
                    await rm(join(destination, 'opened.txt'));
                    await probe(ready, 'button:' + action);
                    await wait(() => exists(join(destination, 'opened.txt')));
                    assert.equal(await exists(join(folder, 'install-error.txt')), false, 'new process must not consume a previous failure marker on launch-only retry');
                    await writeFile(join(destination, 'allow-ready'), 'ready');
                    await wait(() => exists(join(folder, 'installed-0.21.0.ok')));
                } else if (scenario === 'integrity' || scenario === 'version') {
                    await probe(ready, 'button:' + (scenario === 'integrity' ? action : '返回应用'));
                    const expected = scenario === 'integrity' ? '--oneyes-recheck-update' : '--oneyes-update-failed';
                    await wait(() => readFile(join(destination, 'opened.txt'), 'utf8').then(text => text === expected, () => false));
                } else await probe(ready, 'close');
                await wait(() => { try { process.kill(ready.pid, 0); return false; } catch { return true; } });
            }
        } catch (error) {
            const trace = await readFile(join(folder, 'install-diagnostic.txt'), 'utf8').catch(() => '');
            error.message += '\n' + trace;
            throw error;
        } finally {
            if (lock && lock.exitCode === null) lock.kill();
            if (child.exitCode === null) { child.kill(); await finished; }
            if (ready) await run('taskkill.exe', ['/PID', String(ready.pid), '/T', '/F'], { windowsHide: true }).catch(() => {});
        }
    }
});
