import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { builtinPlugins } from '../web/build/builtin-plugins.mjs';
import { imageFixtureServer } from './image-fixture-server.mjs';
import { directorFixture, prepareUIBundle } from './director-fixture.mjs';
const webRequire = createRequire(resolve('web/package.json'));
const { createServer, build, preview } = await import(pathToFileURL(webRequire.resolve('vite')).href);
const { default: react } = await import(pathToFileURL(webRequire.resolve('@vitejs/plugin-react')).href);
const updates = process.argv.includes('--updates');
const images = process.argv.includes('--images');
const imageDetails = process.argv.includes('--image-details');
const webdav = process.argv.includes('--webdav');
const plugins = process.argv.includes('--plugins');
const videos = process.argv.includes('--videos');
const creators = process.argv.includes('--creators');
const director = process.argv.includes('--director');
const studio=process.argv.includes('--studio');
const collaboration = process.argv.includes('--collaboration');
const playback = process.argv.includes('--playback');
const videoWorkflow = process.argv.includes('--video-workflow');
const modelCatalog = process.argv.includes('--models');
const workspaceLibrary = process.argv.includes('--workspace-library');
const creation = process.argv.includes('--creation');
const audio = process.argv.includes('--audio');
const setup = process.argv.includes('--setup');
const builtinAgent = process.argv.includes('--builtin-agent');
const fixture = builtinAgent ? 'builtin-agent' : audio ? 'audio' : creation ? 'creation' : workspaceLibrary ? 'workspace-library' : setup ? 'oneyes-setup' : imageDetails?'image-details':modelCatalog?'model-catalog':videoWorkflow?'video-workflow':playback?'playback':collaboration?'collaboration':studio?'studio':director ? 'director' : creators ? 'creator-tools' : videos ? 'video-protocol' : plugins ? 'canvas-plugins' : images ? 'image-tasks' : updates ? 'desktop-update' : webdav ? 'webdav-sync' : 'agent-chat';
const nativeFixtures = ['builtin-agent', 'audio', 'creation', 'workspace-library', 'oneyes-setup', 'image-details',
    'video-workflow', 'playback', 'collaboration', 'studio', 'director', 'creator-tools'];
const bundle = process.env.CANVAS_UI_BUNDLE;
if (process.argv.includes('--prepare-ui')) {
    if (!bundle) throw Error('Missing CANVAS_UI_BUNDLE for desktop test preparation');
    await prepareUIBundle({ build, react, builtinPlugins, fixtures: nativeFixtures, outDir: bundle });
    console.log('Compiled ' + nativeFixtures.length + ' native UI fixtures in one Vite build');
    process.exit(0);
}
const server = nativeFixtures.includes(fixture) ? await directorFixture({ build, react, builtinPlugins, fixture, bundle }) : (images || videos) ? await imageFixtureServer({ build, preview, react, builtinPlugins, videos }) : await createServer({
    configFile: false, root: resolve('web'), logLevel: 'error',
    resolve: { alias: { '@': resolve('web/src') } }, define: { __APP_VERSION__: JSON.stringify('test') },
    plugins: [react(), builtinPlugins(), { name: 'chat-fixture', configureServer(server) {
        server.middlewares.use('/__agent-chat', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html');
            res.end(await server.transformIndexHtml('/__agent-chat', `<div id="root"></div><script type="module" src="/test/${fixture}.tsx"></script>`));
        });
    } }], server: { host: '127.0.0.1', port: 0 },
});
try {
    await server.listen();
    const require = createRequire(import.meta.url), electron = require('electron');
    const args = [resolve(`test/fixtures/${fixture}.cjs`), server.url || `http://127.0.0.1:${server.httpServer.address().port}/__agent-chat`];
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    if (creation) env.CANVAS_CREATION_TEST_ROOT = server.root;
    if (audio) env.CANVAS_AUDIO_TEST_ROOT = server.root;
    if (builtinAgent) env.CANVAS_BUILTIN_AGENT_TEST_ROOT = server.root;
    if (workspaceLibrary) env.CANVAS_WORKSPACE_LIBRARY_TEST_ROOT = server.root;
    if (setup) env.CANVAS_SETUP_TEST_ROOT = server.root;
    if (director) env.CANVAS_DIRECTOR_TEST_ROOT = server.root;
    if (creators) env.CANVAS_CREATOR_TEST_ROOT = server.root;
    if(studio)env.CANVAS_STUDIO_TEST_ROOT=server.root;
    if(collaboration)env.CANVAS_COLLABORATION_TEST_ROOT=server.root;
    if(playback)env.CANVAS_PLAYBACK_TEST_ROOT=server.root;
    if(imageDetails)env.CANVAS_IMAGE_DETAILS_TEST_ROOT=server.root;
    if(videoWorkflow)env.CANVAS_VIDEO_WORKFLOW_TEST_ROOT=server.root;
    const pluginProfile = videoWorkflow||studio||plugins || director ? await mkdtemp(join(tmpdir(), 'canvas-plugin-restart-')) : null;
    if (pluginProfile) env[videoWorkflow?'CANVAS_VIDEO_WORKFLOW_TEST_PROFILE':studio?'CANVAS_STUDIO_TEST_PROFILE':director ? 'CANVAS_DIRECTOR_TEST_PROFILE' : 'CANVAS_PLUGIN_TEST_PROFILE'] = pluginProfile;
    const child = process.platform === 'linux' ? spawn('xvfb-run', ['-a', electron, ...args, '--no-sandbox'], { env, stdio: 'inherit' }) : spawn(electron, args, { env, stdio: 'inherit', windowsHide: true });
    process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)); });
    if (workspaceLibrary && !process.exitCode) {
        for (const phase of ['legacy', 'migrate', 'restore', 'corrupt']) {
            const command = [resolve('test/fixtures/native-library.cjs')];
            const options = { env: { ...env, CANVAS_NATIVE_PHASE: phase }, stdio: 'inherit', windowsHide: true };
            const test = process.platform === 'linux'
                ? spawn('xvfb-run', ['-a', electron, ...command, '--no-sandbox'], options)
                : spawn(electron, command, options);
            process.exitCode = await new Promise((resolve, reject) => {
                test.once('error', reject);
                test.once('exit', code => resolve(code ?? 1));
            });
            if (process.exitCode) break;
            const verified = JSON.parse(await readFile(join(server.root, 'verified-' + phase + '.json'), 'utf8'));
            if (verified.phase !== phase) throw Error('Missing native library verification for ' + phase);
            console.log('Verified library phase ' + phase);
        }
    }
    if ((creation || audio || builtinAgent || creators) && !process.exitCode) {
        const restoreEnv = { ...env, [creators ? 'CANVAS_CREATOR_TEST_RESTORE' : builtinAgent ? 'CANVAS_BUILTIN_AGENT_TEST_RESTORE' : audio ? 'CANVAS_AUDIO_TEST_RESTORE' : 'CANVAS_CREATION_TEST_RESTORE']: '1' };
        const restore = process.platform === 'linux' ? spawn('xvfb-run', ['-a', electron, ...args, '--no-sandbox'], { env: restoreEnv, stdio: 'inherit' }) : spawn(electron, args, { env: restoreEnv, stdio: 'inherit', windowsHide: true });
        process.exitCode = await new Promise((resolve, reject) => { restore.once('error', reject); restore.once('exit', code => resolve(code ?? 1)); });
    }
    if(videoWorkflow)await rm(pluginProfile, { recursive: true, force: true });
    if (collaboration && !process.exitCode) {
        const result = JSON.parse(await readFile(join(server.root, 'collaboration-result.json'), 'utf8'));
        if (!result.passed) throw Error('Collaboration renderer verification did not finish');
        console.log('COLLABORATION_RENDERER_VERIFIED');
    }
    if (studio||plugins || director) {
        try {
            if (!process.exitCode) {
                const restartEnv = { ...env, [studio?'CANVAS_STUDIO_TEST_PHASE':director ? 'CANVAS_DIRECTOR_TEST_PHASE' : 'CANVAS_PLUGIN_TEST_PHASE']: 'restore' };
                const child = process.platform === 'linux' ? spawn('xvfb-run', ['-a', electron, ...args, '--no-sandbox'], { env: restartEnv, stdio: 'inherit' }) : spawn(electron, args, { env: restartEnv, stdio: 'inherit', windowsHide: true });
                process.exitCode = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)); });
            }
            if (director && !env.CANVAS_DIRECTOR_UPSTREAM_ONLY && !process.exitCode) {
                for (const phase of ['create', 'restore']) {
                    const deskEnv = { ...env, CANVAS_DIRECTOR_UPSTREAM_ONLY: '1', CANVAS_DIRECTOR_TEST_PHASE: phase };
                    const desk = process.platform === 'linux' ? spawn('xvfb-run', ['-a', electron, ...args, '--no-sandbox'], { env: deskEnv, stdio: 'inherit' }) : spawn(electron, args, { env: deskEnv, stdio: 'inherit', windowsHide: true });
                    process.exitCode = await new Promise((resolve, reject) => { desk.once('error', reject); desk.once('exit', code => resolve(code ?? 1)); });
                    if (process.exitCode) break;
                }
            }
        } finally { await rm(pluginProfile, { recursive: true, force: true }); }
    }
    if (images && !process.exitCode) {
        const deliveryArgs = [resolve('test/fixtures/image-delivery.cjs'), `http://127.0.0.1:${server.httpServer.address().port}`];
        const deliveryEnv = { ...env, CANVAS_IMAGE_DELIVERY_PROFILE: join(server.root, 'delivery-profile') };
        const deliveryChild = process.platform === 'linux' ? spawn('xvfb-run', ['-a', electron, ...deliveryArgs, '--no-sandbox'], { env: deliveryEnv, stdio: 'inherit' }) : spawn(electron, deliveryArgs, { env: deliveryEnv, stdio: 'inherit', windowsHide: true });
        process.exitCode = await new Promise((resolve, reject) => { deliveryChild.once('error', reject); deliveryChild.once('exit', code => resolve(code ?? 1)); });
    }
    if (images && !process.exitCode) {
        const profile = await mkdtemp(join(tmpdir(), 'canvas-image-restart-'));
        try {
            for (const phase of ['submit', 'partial', 'headless', 'restore', 'completed']) {
                const args = [resolve('test/fixtures/image-restart.cjs'), `http://127.0.0.1:${server.httpServer.address().port}`];
                const restartEnv = { ...env, CANVAS_IMAGE_TEST_PROFILE: profile, CANVAS_IMAGE_TEST_PHASE: phase };
                const child = process.platform === 'linux' ? spawn('xvfb-run', ['-a', electron, ...args, '--no-sandbox'], { env: restartEnv, stdio: 'inherit' }) : spawn(electron, args, { env: restartEnv, stdio: 'inherit', windowsHide: true });
                const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code ?? 1)); });
                if (code) { process.exitCode = code; break; }
            }
        } finally { await rm(profile, { recursive: true, force: true }); }
    }
} finally { await server.close(); }
