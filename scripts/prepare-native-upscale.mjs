import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import extract from 'extract-zip';
import { createBuildDownloader } from './build-download.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const project = join(root, 'native', 'upscale');
const bin = join(root, 'desktop', 'media-bin');
const { platform, arch } = process;
const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
const target = { win32: 'pc-windows-msvc', darwin: 'apple-darwin', linux: 'unknown-linux-gnu' }[platform];
const rid = { win32: 'win', darwin: 'osx', linux: 'linux' }[platform];
if (!cpu || !target) throw Error(`Unsupported native upscale target: ${platform}-${arch}`);
const host = execFileSync('rustc', ['-vV'], { cwd: project, encoding: 'utf8' }).match(/^host: (\S+)/m)?.[1];
if (host !== `${cpu}-${target}` || (process.env.CARGO_BUILD_TARGET && process.env.CARGO_BUILD_TARGET !== host)) {
    throw Error(`Expected native Rust host ${cpu}-${target}, got ${host} (target ${process.env.CARGO_BUILD_TARGET || host})`);
}
async function sha256(file) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}
const model = join(root, 'web', 'public', 'models', 'espcn-3x.onnx');
if (await sha256(join(root, 'web', 'public', 'models', 'u2netp.onnx')) !== '309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8') {
    throw Error('Embedded U²-Netp model checksum mismatch');
}
if (await sha256(model) !== '85f36ff88cc504a24af5e0602148bc56a8aa09a58eca8c0da2756f3e8186035e') {
    throw Error('Embedded ESPCN model checksum mismatch');
}
const photoModel = join(root, 'web', 'public', 'models', 'realesr-general-wdn-x4v3.onnx');
if (await sha256(photoModel) !== '5e343d085933bfd29c8ad778221002ddadadbbec59311910c35d13f7404eacdd') {
    throw Error('Embedded Real-ESRGAN model checksum mismatch');
}
execFileSync('cargo', ['build', '--locked', '--release', '--manifest-path', join(project, 'Cargo.toml'), '--target-dir', join(project, 'target')], {
    cwd: project, stdio: 'inherit', windowsHide: true,
});

// Current Microsoft CPU packages no longer ship an Intel macOS runtime.
const [version, digest] = platform === 'darwin' && arch === 'x64'
    ? ['1.23.2', '25fe172f7fcdf34f2b5b02c8b997f6b88abc282956849d4af4335af23d0c4e4a']
    : ['1.31.1', '6871ccbc97f3d5bdb4095a1dcec33aa78d56f6ed8de5980ef5fa1d9f2e7c679a'];
const archive = join(bin, `ort-${version}.zip`);
const libs = {
    win32: ['onnxruntime.dll', 'onnxruntime_providers_shared.dll'],
    darwin: ['libonnxruntime.dylib'],
    linux: ['libonnxruntime.so', 'libonnxruntime_providers_shared.so'],
}[platform];
await mkdir(bin, { recursive: true });
const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1'], { cwd: project, encoding: 'utf8' }));
const notices = [];
for (const crate of metadata.packages.filter(pkg => pkg.source)) {
    const dir = dirname(crate.manifest_path);
    const names = await readdir(dir);
    const license = names.find(name => /^license-mit(\.(md|txt))?$/i.test(name)) || names.find(name => /^license(-apache)?(\.(md|txt))?$/i.test(name));
    if (!license) throw Error(`Missing third-party notice for ${crate.name}`);
    notices.push(`${crate.name} ${crate.version}\n${await readFile(join(dir, license), 'utf8')}`);
}
await writeFile(join(bin, 'oneyes-upscale.LICENSE'), notices.join('\n\n'));
const temp = await mkdtemp(join(bin, 'upscale-build-'));
try {
    if (await sha256(archive).catch(() => '') !== digest) {
        const url = `https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/${version}/microsoft.ml.onnxruntime.${version}.nupkg`;
        const response = await createBuildDownloader()(url, { credentials: 'omit', redirect: 'error' });
        const partial = join(temp, 'runtime.zip');
        await pipeline(response.body, createWriteStream(partial));
        if (await sha256(partial) !== digest) throw Error('ONNX Runtime archive checksum mismatch');
        await rename(partial, archive);
    }
    await extract(archive, { dir: temp });
    const runtime = join(temp, 'runtimes', `${rid}-${arch}`, 'native');
    for (const lib of libs) await copyFile(join(runtime, lib), join(bin, lib));
    await copyFile(join(temp, 'LICENSE'), join(bin, 'onnxruntime.LICENSE'));
    await copyFile(join(temp, 'ThirdPartyNotices.txt'), join(bin, 'onnxruntime.NOTICES'));
    const exe = platform === 'win32' ? 'oneyes-upscale.exe' : 'oneyes-upscale';
    // An explicit CARGO_BUILD_TARGET nests artifacts under the triple even for a native build.
    await copyFile(join(project, 'target', process.env.CARGO_BUILD_TARGET || '', 'release', exe), join(bin, exe));
    if (platform !== 'win32') await chmod(join(bin, exe), 0o755);
} finally {
    await rm(temp, { recursive: true, force: true });
}
console.log(`Prepared native upscale engine for ${host} with ONNX Runtime ${version}`);
