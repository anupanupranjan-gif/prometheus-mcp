// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { config } from "../config.js";
import { createLlmClient } from "../agent/llm.js";
import { connectMcp } from "../agent/mcpTools.js";
import { createAgentApp } from "../agent/server.js";
import { SERVICE_NAMES } from "../mcp/catalog.js";

const llm = createLlmClient(config);
const app = createAgentApp({
  llm,
  connectTools: () => connectMcp(config.mcpUrl),
  limits: { maxToolCalls: config.maxToolCalls, maxSeconds: config.maxSeconds, maxTokens: config.maxTokens, toolTimeoutMs: config.toolTimeoutMs, baselineHealth: config.baselineHealth },
  serviceNames: SERVICE_NAMES,
  auth: {
    mode: config.authMode, requiredRole: config.authRequiredRole, jwtSecret: config.jwtSecret,
    sessionSecret: config.sessionSecret, sessionHours: config.sessionHours, cookieSecure: config.cookieSecure,
  },
});

const server = app.listen(config.agentPort, () => {
  console.log(`ops-agent listening on :${config.agentPort} — llm=${llm.provider}/${llm.model} mcp=${config.mcpUrl} auth=${config.authMode}`);
  if (config.authMode === "off") console.log("WARNING: AUTH_MODE=off — the agent API has no app-level access check");
});

function shutdown(signal: string) {
  console.log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
