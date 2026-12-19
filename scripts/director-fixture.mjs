import { copyFile, cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

// Use real Vite HTML entries so each fixture only loads its own scripts and styles.
export async function compileFixtures({ build, react, builtinPlugins, fixtures, outDir }) {
    const entries = Object.fromEntries(fixtures.map(name => [
        resolve('web', name + '.html').replaceAll('\\', '/'),
        '<div id="root"></div><script type="module" src="/test/' + name + '.tsx"></script>',
    ]));
    await build({ configFile: false, root: resolve('web'), logLevel: 'error',
        resolve: { alias: { '@': resolve('web/src') } }, define: { __APP_VERSION__: JSON.stringify('test') },
        plugins: [react(), builtinPlugins(), {
            name: 'canvas-test-pages', enforce: 'pre',
            resolveId(id) { if (Object.hasOwn(entries, id)) return id; },
            load(id) { if (Object.hasOwn(entries, id)) return entries[id]; },
        }],
        worker: { format: 'es' },
        build: { target: 'esnext', outDir, emptyOutDir: false, reportCompressedSize: false,
            rollupOptions: { input: Object.keys(entries) } },
    });
}

export async function prepareUIBundle(options) {
    // Require a fresh directory for this invocation. Never use an older checkout's bundle.
    await mkdir(options.outDir);
    await compileFixtures(options);
}

export async function directorFixture({ build, react, builtinPlugins, fixture = 'director', bundle }) {
    const root = await mkdtemp(join(tmpdir(), 'canvas-director-fixture-'));
    const close = () => rm(root, { recursive: true, force: true });
    try {
        // Fixture assets, user data and restart receipts must remain private to each run.
        if (bundle) await cp(bundle, root, { recursive: true });
        else await compileFixtures({ build, react, builtinPlugins, fixtures: [fixture], outDir: root });
        await copyFile(join(root, fixture + '.html'), join(root, 'index.html'));
        return { root, url: 'oneyes-canvas://app/', listen: async () => {}, close };
    } catch (error) { await close(); throw error; }
}
