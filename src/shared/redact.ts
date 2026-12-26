// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

// Redaction runs on every tool result before it leaves the MCP server, and
// again in the agent before anything is sent to a model (defence in depth).
// It is pattern-based, so it is best-effort: it removes the secret and
// identifier shapes we know appear in this platform's logs.

const RULES: ReadonlyArray<[RegExp, string]> = [
  // JWTs (header.payload.signature, base64url)
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
  // Authorization headers
  [/\b(authorization\s*[:=]\s*)(bearer|basic)\s+[^\s,;"']+/gi, "$1$2 [REDACTED]"],
  [/\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]"],
  // key=value style secrets: api keys, tokens, passwords, secrets
  [
    /\b((?:x-)?api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|password|passwd|pwd|secret|client[_-]?secret)(["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi,
    "$1$2[REDACTED]",
  ],
  // Session identifiers in key=value form (sessionId=..., session=...)
  [/\b(session[_-]?id|session)(["']?\s*[:=]\s*["']?)([^\s"',;&}]+)/gi, "$1$2[REDACTED_SESSION]"],
  // Email addresses
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]"],
  // UUIDs (browser session ids are UUIDs)
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[REDACTED_ID]"],
];

export function redactText(input: string): string {
  let out = input;
  for (const [re, replacement] of RULES) out = out.replace(re, replacement);
  return out;
}

/** Redacts every string inside a JSON-like value. Keys are kept as-is. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}
