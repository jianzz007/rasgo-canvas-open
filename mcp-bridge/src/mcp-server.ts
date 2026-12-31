import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { TOOLS } from "./tools.js";

export async function startMcpServer(
    serverInfo: { name: string; version: string },
    execute: (name: string, input: unknown) => Promise<unknown>,
): Promise<void> {
    const server = new Server(serverInfo, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const name = request.params.name;
        const args = request.params.arguments ?? {};
        try {
            const result = await execute(name, args);
            return { content: [{ type: "text", text: JSON.stringify(result ?? null) }] };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { content: [{ type: "text", text: message }], isError: true };
        }
    });
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
