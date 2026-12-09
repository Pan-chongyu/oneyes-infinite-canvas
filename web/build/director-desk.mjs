import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = new URL("../src/vendor/director-desk/", import.meta.url);
const moduleId = "virtual:director-desk";

// The upstream editor and its styles run in a separate, sandboxed document.
export function directorDesk() {
    return {
        name: "director-desk",
        resolveId(id) { if (id === moduleId) return "\0" + id; },
        async load(id) {
            if (id !== "\0" + moduleId) return;
            const result = await build({
                absWorkingDir: fileURLToPath(source), entryPoints: ["src/studio/main.tsx"], outfile: "studio.js",
                bundle: true, write: false, metafile: true, minify: true, jsx: "automatic", format: "iife",
                define: { "process.env.NODE_ENV": '"production"' },
            });
            for (const path of Object.keys(result.metafile.inputs)) this.addWatchFile(fileURLToPath(source) + path);
            const script = result.outputFiles.find(file => file.path.endsWith(".js")).text.replace(/<(\/script|script|!--)/gi, "\\x3C$1");
            const styles = result.outputFiles.find(file => file.path.endsWith(".css")).text;
            const hash = createHash("sha256").update(script).digest("base64");
            const license = await readFile(new URL("LICENSE", source), "utf8");
            const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data: blob:; connect-src data: blob:; worker-src blob:">
<meta name="viewport" content="width=device-width, initial-scale=1"><!--${license}--><style>${styles}</style>
<body><div id="root">正在打开导演台…</div><script>${script}</script></body></html>`;
            return `export default ${JSON.stringify(html)};`;
        },
    };
}
