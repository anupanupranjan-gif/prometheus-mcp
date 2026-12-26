// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

// All runtime settings come from environment variables. Defaults match the
// local kind cluster; nothing here is a secret (secrets arrive via env from
// Kubernetes Secrets and are never logged).

function str(name: string, fallback: string): string {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : fallback;
}

function int(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export const config = {
  // ── MCP server ──────────────────────────────────────────────────────────
  mcpPort: int("MCP_PORT", 3001, 1, 65535),
  // Prometheus is served under the /prometheus route prefix in this cluster.
  prometheusUrl: str("PROMETHEUS_URL", "http://prometheus-operated.monitoring.svc.cluster.local:9090/prometheus"),
  lokiUrl: str("LOKI_URL", "http://loki-stack.monitoring.svc.cluster.local:3100"),
  grafanaUrl: str("GRAFANA_URL", "http://kube-prometheus-stack-grafana.monitoring.svc.cluster.local"),
  ollamaUrl: str("OLLAMA_URL", "http://172.18.0.1:11434"),
  k8sApiUrl: str("K8S_API_URL", "https://kubernetes.default.svc"),
  k8sTokenPath: str("K8S_TOKEN_PATH", "/var/run/secrets/kubernetes.io/serviceaccount/token"),
  upstreamTimeoutMs: int("UPSTREAM_TIMEOUT_MS", 5000, 500, 30000),

  // ── Agent ───────────────────────────────────────────────────────────────
  agentPort: int("AGENT_PORT", 3002, 1, 65535),
  mcpUrl: str("MCP_URL", "http://prometheus-mcp.default.svc.cluster.local:3001/mcp"),
  llmProvider: str("LLM_PROVIDER", "ollama"), // "ollama" | "openai-compatible"
  llmBaseUrl: str("LLM_BASE_URL", "http://172.18.0.1:11434"),
  llmModel: str("LLM_MODEL", "qwen3:1.7b"),
  llmApiKey: process.env["LLM_API_KEY"] ?? "",
  llmThink: str("LLM_THINK", "false") === "true",
  maxToolCalls: int("AGENT_MAX_TOOL_CALLS", 8, 1, 30),
  maxSeconds: int("AGENT_MAX_SECONDS", 60, 10, 600),
  maxTokens: int("AGENT_MAX_TOKENS", 24000, 1000, 500000),
  toolTimeoutMs: int("AGENT_TOOL_TIMEOUT_MS", 10000, 1000, 60000),
  baselineHealth: str("AGENT_BASELINE_HEALTH", "true") !== "false",

  // ── Agent auth ──────────────────────────────────────────────────────────
  // "jwt": require a NexaRank access token carrying AUTH_REQUIRED_ROLE.
  // "off": no app-level check (only for local development and tests).
  authMode: str("AUTH_MODE", "jwt"),
  authRequiredRole: str("AUTH_REQUIRED_ROLE", "SUPER_ADMIN"),
  jwtSecret: process.env["JWT_SECRET"] ?? "",
  sessionSecret: process.env["OPS_SESSION_SECRET"] ?? "",
  sessionHours: int("OPS_SESSION_HOURS", 8, 1, 24),
  cookieSecure: str("OPS_COOKIE_SECURE", "false") === "true",
} as const;

export type Config = typeof config;
