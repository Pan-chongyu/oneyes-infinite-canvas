#!/usr/bin/env node
const desktop = process.env.ONEYES_DESKTOP_AGENT === "1";
// Desktop owns the bridge, including while modules and config are loading.
if (desktop) process.once("disconnect", () => process.exit(0));

async function fail(error: unknown) {
    const value = error instanceof Error ? error as NodeJS.ErrnoException : new Error("Agent startup failed");
    if (desktop && process.connected && process.send) {
        try {
            // A missing runtime can also prevent the formatter itself from loading.
            const safe = await import('./utils/diagnostic-error.js').then(({ diagnosticError }) => diagnosticError(value, 'agent-initialize'))
                .catch(() => ({ code: (value as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND' ? 'ERR_MODULE_NOT_FOUND' : 'ERR_AGENT_STARTUP' }));
            process.send({ type: "startup-error", error: safe }, () => process.exit(1));
            return;
        } catch {}
    }
    if (!desktop) console.error(value);
    process.exit(1);
}

try {
    if (process.argv[2] === "mcp") await (await import("./server/mcp.js")).startMcpServer();
    else (await import("./server/http.js")).startHttpServer().once("error", fail);
} catch (error) { fail(error); }
