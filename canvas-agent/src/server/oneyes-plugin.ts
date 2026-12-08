import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { registerCanvasTools } from "./mcp-tools.js";

declare const PLUGIN_VERSION: string;

const agentHome = process.env.ONEYES_CANVAS_AGENT_HOME || join(homedir(), ".infinite-canvas");
const openFirst = "请先在 Codex 中打开 OneYes Canvas，等画布窗口就绪后再试。";

async function readLocalJson(name: string) {
    const value: unknown = JSON.parse(await readFile(join(agentHome, name), "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("本机接入配置无效。");
    return value as Record<string, unknown>;
}

async function callDesktop(path: "status" | "tools", input?: unknown) {
    let address: URL;
    let token: string;
    try {
        const config = await readLocalJson("canvas-agent.json");
        if (typeof config.url !== "string" || typeof config.token !== "string" || !/^[A-Za-z0-9_-]{24,256}$/.test(config.token)) throw new Error();
        address = new URL(config.url);
        if (address.protocol !== "http:" || address.hostname !== "127.0.0.1" || address.username || address.password || address.pathname !== "/" || address.search || address.hash) throw new Error();
        token = config.token;
    } catch {
        throw new Error(openFirst);
    }
    const body = input === undefined ? undefined : JSON.stringify(input);
    // Use direct loopback HTTP so system proxies and redirects cannot receive the token.
    return await new Promise<unknown>((resolve, reject) => {
        const offline = () => reject(new Error(openFirst));
        const req = request(new URL(`/agent/oneyes-plugin/${path}`, address), {
            agent: false,
            method: body === undefined ? "GET" : "POST",
            headers: {
                "x-canvas-agent-token": token,
                ...(body === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(body) }),
            },
        }, (res) => {
            res.setEncoding("utf8");
            let text = "";
            res.on("data", (chunk: string) => { text += chunk; });
            res.once("error", offline);
            res.once("end", () => {
                if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 404 || res.statusCode === 409) return offline();
                try {
                    const reply = JSON.parse(text);
                    if (res.statusCode === 200 && reply.ok === true) return resolve(reply.result);
                    if (typeof reply.error === "string" && res.statusCode === 500) return reject(new Error(reply.error));
                } catch {}
                offline();
            });
        });
        req.once("error", offline);
        req.end(body);
    });
}

async function openCanvas(mode: "current" | "new" | "recent") {
    try {
        const { executable } = await readLocalJson("oneyes-canvas-launch.json");
        if (typeof executable !== "string" || !isAbsolute(executable) || !(await stat(executable)).isFile()) throw new Error();
        await new Promise<void>((resolve, reject) => {
            const env = { ...process.env };
            delete env.ELECTRON_RUN_AS_NODE;
            const child = spawn(executable, [`--oneyes-codex-open=${mode}`], { env, detached: true, stdio: "ignore" });
            child.once("error", reject);
            child.once("spawn", () => { child.unref(); resolve(); });
        });
    } catch {
        throw new Error("请安装或更新 OneYes Canvas 桌面版并手动启动一次，再从 Codex 打开。");
    }
}

async function main() {
    const server = new McpServer({ name: "oneyes-canvas", version: PLUGIN_VERSION }, {
        instructions: "使用 oneyes_canvas_open 打开 OneYes Canvas 桌面版。使用 oneyes_canvas_status 检查桌面连接，再用画布工具操作当前项目。",
    });
    const text = (result: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] });
    server.registerTool("oneyes_canvas_open", {
        description: "启动或唤起 OneYes Canvas。默认保留当前画布，明确要求新建或打开最近画布时才指定相应模式。",
        inputSchema: { mode: z.enum(["current", "new", "recent"]).default("current") },
    }, async ({ mode }) => {
        await openCanvas(mode);
        return text({ launchRequested: true, message: "已提交打开请求，使用 oneyes_canvas_status 确认应用就绪。" });
    });
    server.registerTool("oneyes_canvas_status", {
        description: "查看 OneYes Canvas 桌面版是否已连接及当前是否有打开的画布。",
        inputSchema: {},
        annotations: { readOnlyHint: true },
    }, async () => text(await callDesktop("status").catch(() => ({ connected: false, hasCanvas: false, message: openFirst }))));
    registerCanvasTools(server, (name, input) => callDesktop("tools", { name, input }));
    await server.connect(new StdioServerTransport());
}

void main().catch(() => {
    console.error("OneYes Canvas MCP 启动失败。");
    process.exitCode = 1;
});
