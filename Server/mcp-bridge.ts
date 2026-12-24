import { randomUUID } from "node:crypto";
import type { McpServerEntry } from "./agent-adapter.ts";
import type { McpTool, McpToolResult } from "./mcp-server.ts";

type Tool = Omit<McpTool, "call">;

// The loopback servers in mcp-server.ts return JSON or a single SSE result
// preceded by keep-alive comments. No sessions, pagination or GET stream.
export async function connectThreadServer(config: McpServerEntry) {
  const lifetime = new AbortController();
  const protocolVersion = "2025-11-25";
  async function request<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
    const id = randomUUID();
    const response = await fetch(config.url, {
      method: "POST", redirect: "error",
      headers: { ...config.headers, "content-type": "application/json", accept: "application/json, text/event-stream",
        "mcp-protocol-version": protocolVersion },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.any([lifetime.signal, signal ?? AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error("HiveVibe Code tool server failed.");
    const body = await response.text();
    const data = response.headers.get("content-type") === "text/event-stream"
      ? body.split("\n").find(line => line.startsWith("data: "))?.slice(6) : body;
    const reply = JSON.parse(data ?? "");
    if (reply.id !== id || reply.jsonrpc !== "2.0") throw new Error("Invalid tool response.");
    if (reply.error) throw new Error(reply.error.message);
    return reply.result;
  }
  const info = await request<{ serverInfo: { name: string }; instructions?: string }>("initialize", {
    protocolVersion, capabilities: {}, clientInfo: { name: "hvc", version: "1.0.0" },
  });
  return {
    ...info,
    listTools: async () => (await request<{ tools: Tool[] }>("tools/list", {})).tools,
    // A card can remain open for the whole turn.
    callTool: (name: string, args: Record<string, unknown>, { signal }: { signal?: AbortSignal } = {}) =>
      request<McpToolResult>("tools/call", { name, arguments: args }, signal ?? lifetime.signal),
    close: async () => lifetime.abort(),
  };
}

export async function connectMcpTools({ server, config }: { server: string; config: McpServerEntry }) {
  const client = await connectThreadServer(config);
  const tools = await client.listTools();
  return {
    server, instructions: client.instructions, close: client.close,
    tools: tools.map(tool => ({
      name: `mcp__${server}__${tool.name}`,
      label: tool.title ?? `${server}/${tool.name}`,
      description: tool.description,
      parameters: tool.inputSchema,
      annotations: tool.annotations,
      ...(tool.annotations?.readOnlyHint !== true && { executionMode: "sequential" as const }),
      async execute(_id: string, params: Record<string, unknown> = {}, signal?: AbortSignal) {
        const result = await client.callTool(tool.name, params, { signal });
        return { ...result, details: { server, tool: tool.name } };
      },
    })),
  };
}
