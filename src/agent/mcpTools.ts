// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ToolSpec } from "./llm.js";
import type { ToolPort } from "./loop.js";

// MCP client side: the agent discovers tools with tools/list and calls them
// with tools/call over Streamable HTTP. A new connection per question keeps
// it simple and matches the stateless server. Only tools that declare
// readOnlyHint are exposed to the model.

export async function connectMcp(url: string): Promise<ToolPort & { close(): Promise<void> }> {
  const client = new Client({ name: "ops-agent", version: "2.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return {
    async list(): Promise<ToolSpec[]> {
      const { tools } = await client.listTools();
      return tools
        .filter((t) => t.annotations?.readOnlyHint === true)
        .map((t) => ({ name: t.name, description: t.description ?? "", parameters: t.inputSchema as Record<string, unknown> }));
    },
    async call(name, args, signal) {
      const r = await client.callTool({ name, arguments: args }, undefined, { signal });
      const content = Array.isArray(r.content) ? r.content : [];
      const text = content.map((c) => (c && typeof c === "object" && "text" in c && typeof c.text === "string" ? c.text : "")).join("");
      return { text, isError: r.isError === true };
    },
    close: () => client.close(),
  };
}
