// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { config } from "../config.js";
import { createMcpApp } from "../mcp/server.js";

const server = createMcpApp().listen(config.mcpPort, () => {
  console.log(`ops-mcp server listening on :${config.mcpPort} (MCP at POST /mcp)`);
  console.log(`prometheus=${config.prometheusUrl} loki=${config.lokiUrl}`);
});

function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
