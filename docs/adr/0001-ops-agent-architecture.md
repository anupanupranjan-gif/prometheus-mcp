# ADR 0001 — Read-only Ops Agent: real MCP server + separate agent process

- Status: accepted (decisions by Anup Ranjan, 2026-12-26; implemented in NR-222)
- Epic: NR-220 · Discovery: NR-221

## Context

The /ops console needed an assistant that investigates incidents with real data. Before
this change:

- `prometheus-mcp` was plain Express REST (`GET /tools/*`), not the MCP protocol, on Node 20
  (EOL). Its Prometheus URL lacked the `/prometheus` route prefix, so every query returned 404
  — and `/tools/summary` still reported `overall_status: "healthy"`.
- The console called Ollama **from the browser** (`localhost:11434`, `gemma3:1b`) with a
  fixed prompt. No tool loop; it only worked on the VM itself.
- `gemma3:1b` and `gemma3:latest` do not support tool calling (Ollama returns HTTP 400).
- `/ops`, `/mcp`, `/prometheus-mcp` had no authentication; kind listens on `0.0.0.0:80`.

## Decisions

1. **Real MCP protocol.** The MCP server uses the official TypeScript SDK
   (`@modelcontextprotocol/sdk`) over Streamable HTTP in stateless mode. Tools: `check_health`,
   `query_metrics`, `query_logs`. All declare `readOnlyHint`.
2. **Separate agent process, same repo, same image, two Deployments.** `mcp-server` holds the
   read-only Kubernetes identity (get/list pods in allowlisted namespaces, no Secrets).
   `ops-agent` has no Kubernetes token at all; it can only see the cluster through MCP tools.
   TypeScript rather than a new Java service: the MCP SDK and the existing code are Node, and a
   Java service would need its own new repo.
3. **Model: small, free, local, tool-capable** — `qwen3:1.7b` (Apache-2.0, 1.4 GB), `think:false`.
   Provider and model are configuration (`LLM_PROVIDER` = `ollama` | `openai-compatible`), so a
   stronger model can be swapped in without code changes. Sending data to a hosted model needs
   Anup's approval first.
4. **Code, not the model, owns safety and truth.**
   - Hard limits: tool calls (8), seconds (60), tokens (24 000).
   - Every call validated against the tool schema; unknown tools/args rejected; duplicates blocked.
   - Tool results are redacted, tagged with evidence IDs (E1…) and returned as untrusted data.
   - Claims citing non-existent evidence are dropped; "healthy" is overridden to "unknown" when a
     check failed or the run stopped early; "Not checked" and "Blast radius" are filled by code.
   - Tools separate `no_data` from `error`; a failed check is never healthy.
5. **Access: one login with an agent-owned session** (revised 2026-12-26; replaced the first
   version, which was nginx basic auth plus pasting a 15-minute NexaRank token).
   - `/ops` shows a login form. The console logs in to NexaRank directly (the password never
     reaches the agent), revokes NexaRank's 7-day refresh session it doesn't need, and hands the
     agent the access token once.
   - The agent checks the token carries `SUPER_ADMIN` and sets its own cookie `ops_session`
     (HS256 with a separate secret, 8 hours, HttpOnly, SameSite=Strict). After that nothing
     depends on nexarank-api, so the console keeps working during a NexaRank outage — the ops
     tool must not depend on the system it diagnoses.
   - nginx `auth-url` asks the agent's `/auth/check` before `/mcp` and `/prometheus-mcp`; the agent
     checks the cookie itself on `/agent/ask` (plus a same-origin check on cookie POSTs). A
     NexaRank token in `X-Ops-Token` still works for scripts.
   - Trade-offs: a demoted user keeps an existing session until it expires; new logins need
     NexaRank up; no TLS yet, so the cookie is not `Secure` (browsers treat `http://localhost` as
     secure anyway).
6. **Tracing (Phase 2):** Tempo (AGPL-3.0) accepted — self-hosted and unmodified. OTel Java agent
   and Collector are Apache-2.0.
7. **Repo visibility:** prometheus-mcp and observability-console stay public. No secrets in Git;
   staged diff scanned before every push.

## Consequences

- The console's metric cards still use the legacy REST endpoints (fixed, kept).
- With `qwen3:1.7b` the agent picks sensible first tools but stops early (usually one
  `check_health` call) even when told to check metrics and logs. Measured honestly, not hidden:
  "Not checked" lists what was never looked at. Proper evaluation is Phase 4.
- The ops login depends on NexaRank users and its JWT secret. Decoupling (customer identity
  provider via OIDC, NexaRank on RS256/JWKS) is proposed as a later story.
