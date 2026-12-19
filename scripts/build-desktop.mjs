import { spawn } from 'node:child_process';
import { access, mkdtemp, rename, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildEditor } from './build-editor.mjs';

function compile(project) {
    return new Promise((done, fail) => {
        const child = spawn(process.execPath, [process.env.npm_execpath, '--prefix', project, 'run', 'build'], {
            stdio: 'inherit', windowsHide: true,
        });
        child.once('error', fail);
        child.once('exit', (code, signal) => code === 0 ? done() : fail(new Error(project + ' build failed: ' + (signal || code))));
    });
}

const rendererOnly = process.argv.includes('--renderer-only');
if (rendererOnly) await access(resolve('canvas-agent/dist/index.js'));

// Vite cleans web/dist at startup. Keep the editor separate until all compilers finish.
const stage = await mkdtemp(resolve('web/.canvas-editor-'));
try {
    const jobs = [compile('web')];
    if (!rendererOnly) jobs.push(compile('canvas-agent'));
    jobs.push(buildEditor(stage));
    const results = await Promise.allSettled(jobs);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    await rename(stage, resolve('web/dist/editor'));
} finally {
    await rm(stage, { recursive: true, force: true });
}
