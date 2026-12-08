import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { toolDescriptions, toolInputSchemas, toolNames, type ToolName } from "../canvas/schemas.js";

export function registerCanvasTools(server: McpServer, call: (name: ToolName, input: unknown) => Promise<unknown>) {
    for (const name of toolNames) {
        const schema = toolInputSchemas[name];
        server.registerTool(name, { description: toolDescriptions[name], inputSchema: schema.shape }, async (input: unknown) => {
            const result = await call(name, schema.parse(input));
            return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        });
    }
}
