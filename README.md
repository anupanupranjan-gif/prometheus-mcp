# prometheus-mcp — Ops MCP server + read-only Ops Agent

Two processes from one image, for the SearchX + NexaRank platform on Kubernetes:

- **MCP server** (`dist/bin/mcp-server.js`, port 3001): a real
  [Model Context Protocol](https://modelcontextprotocol.io) server over Streamable HTTP
  (`POST /mcp`), built on the official TypeScript SDK. Every tool is read-only.
- **Ops Agent** (`dist/bin/ops-agent.js`, port 3002): an MCP client plus a bounded
  tool-calling loop around a local LLM. It investigates incidents and answers in a fixed
  report format with cited evidence. It never changes anything: it suggests, a person acts.

```
console (/ops) ──► ops-agent ──MCP──► mcp-server ──► Prometheus / Loki / Kubernetes API (read-only)
                      │
                      └──► LLM (Ollama qwen3:1.7b by default; provider is configuration)
```

## MCP tools

| Tool | What it reads |
|---|---|
| `check_health` | Pod readiness, container restarts in the last hour, HTTP health endpoint — one service or all |
| `query_metrics` | Allowlisted PromQL only: `request_rate`, `error_rate` (5xx and 4xx), `latency`, `up` |
| `query_logs` | Loki, filtered by level / window / literal text; repeated lines grouped with counts |

Rules the tools follow:
- Services come from an allowlist (`src/mcp/catalog.ts`); anything else is rejected.
- Every result says `ok`, `no_data` (the check ran and found nothing) or `error` (the check
  could not run). A failed check is never reported as healthy.
- Every upstream call has a timeout. Output is compact and redacted (tokens, keys,
  passwords, emails, session IDs, UUIDs).

The legacy REST endpoints (`GET /tools/summary`, `/tools/latency`, …) are kept for the
console's metric cards.

## Agent limits and answer format

Limits (env): `AGENT_MAX_TOOL_CALLS` (8), `AGENT_MAX_SECONDS` (60), `AGENT_MAX_TOKENS` (24000).

```
Status:       healthy | degraded | down | unknown
What broke:   service and symptom
Blast radius: not available yet (Phase 3)
Likely cause: hypothesis (confidence: high | medium | low)
Evidence:     claims, each citing tool results (E1, E2, …) — uncited claims are dropped
Next step:    a suggestion for a person
Not checked:  checks that failed or were skipped
```

Access: one sign-in on `/ops` with a NexaRank user that has `SUPER_ADMIN`; the agent then issues
its own 8-hour session cookie, which also guards `/mcp` (nginx `auth-url`). Scripts can send a
NexaRank token in `X-Ops-Token` instead.

## Develop

```bash
npm ci
npm run typecheck
npm test            # unit + integration tests (fake LLM, real MCP over HTTP)
npm run build
```

Settings: see `.env.example`. Deployment manifests live in `search-infra/k8s-configs/prometheus-mcp/`.

Design: [data flow and diagrams](docs/architecture/ops-agent-dataflow.md) ·
[ADR 0001](docs/adr/0001-ops-agent-architecture.md) · drills in `docs/drills/` · rebuild in `RECOVERY.md`.

## License

Apache 2.0.
