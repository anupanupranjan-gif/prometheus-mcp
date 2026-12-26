# ADR 0001 — Read-only GenAI Ops Agent for SearchX + NexaRank

- **Status:** accepted, implemented (NR-222, Phase 1). Drill 1 re-run with the fixes is pending.
- **Date:** 2026-12-26 · **Decided by:** Anup Ranjan · **Epic:** NR-220 · **Discovery:** NR-221
- **Data flow and diagrams:** [docs/architecture/ops-agent-dataflow.md](../architecture/ops-agent-dataflow.md)

## Context

The `/ops` console needed an assistant that investigates incidents with real data and says what
is broken, with evidence. What existed before:

- `prometheus-mcp` was a plain Express REST service (`GET /tools/*`), not the Model Context
  Protocol, on Node 20 (end of life). Its Prometheus URL lacked the `/prometheus` route prefix, so
  every query returned 404 — while `/tools/summary` still reported `overall_status: "healthy"`.
- The console called Ollama **from the browser** (`localhost:11434`, `gemma3:1b`) with a fixed
  prompt. No tools, no loop; it only worked on the VM itself.
- The installed models (`gemma3:1b`, `gemma3:latest`) do not support tool calling.
- `/ops`, `/mcp`, `/prometheus-mcp` had no authentication; kind listens on `0.0.0.0:80`.
- No tracing; no metrics for Elasticsearch, Postgres, Kafka, the click consumer or Ollama. Logs
  contain shopper queries, session IDs and tenant names.
- The VM has ~16 GB RAM, ~3 GB available, and has crashed before from large models.

## Decision drivers

1. **Read-only.** The agent never changes anything; it suggests, a person acts.
2. **Honest.** A failed check must never read as healthy; claims must trace to evidence; weak
   results are shown, not hidden.
3. **Free and self-hosted.** No paid APIs or hosted models without explicit approval.
4. **Safe with untrusted data.** Logs contain text typed by shoppers (prompt injection risk).
5. **Usable during an outage**, including an outage of NexaRank itself.
6. **Fits a small VM.**

## Decisions

### D1. Real MCP protocol, official TypeScript SDK

The tool server speaks the Model Context Protocol (`@modelcontextprotocol/sdk` 1.32.3) over
Streamable HTTP, stateless (a new server + transport per request). Three tools, all declaring
`readOnlyHint`: `check_health`, `query_metrics`, `query_logs`.

| Option | Why not / why |
|---|---|
| Keep the REST `/tools/*` endpoints | Not a standard; every client needs custom glue |
| **Real MCP (chosen)** | Standard tool discovery (`tools/list`) and calling; any MCP client (Claude Desktop, IDEs, other agents) can use the same tools |

### D2. Separate agent process; same repo, same image, two Deployments

`prometheus-mcp` (tools, holds the read-only Kubernetes identity) and `ops-agent` (MCP client,
loop, LLM client, sessions; **no Kubernetes token at all**). TypeScript, strict mode, Node 26.

| Option | Why not / why |
|---|---|
| Agent inside the MCP server | One process would hold both the cluster identity and the model's decisions |
| New Java service | Would need its own new repo; the MCP SDK and existing code are Node |
| **Two Deployments from one image (chosen)** | The agent can only see the cluster through the tools; one build, one version |

### D3. Tools are narrow and allowlisted

- Services come from an allowlist (`src/mcp/catalog.ts`, 14 services; selectors verified live).
- `query_metrics` runs **named** PromQL only (`request_rate`, `error_rate`, `latency`, `up`); the
  model never writes PromQL. `query_logs` builds LogQL from validated inputs (escaped literal
  text, capped window and result count); log level is parsed from the line text because Loki has
  no `level` label here; repeated lines are grouped.
- Every result is `ok` | `no_data` | `partial` | `error`. `no_data` (asked, nothing there) is
  never confused with `error` (could not ask).
- Every upstream call has a timeout; output is compact and redacted.
- The service account can `get`/`list` pods in 5 namespaces. No Secrets, no write verbs.

### D4. Small, free, local, tool-capable model; provider is configuration

`qwen3:1.7b` (Apache-2.0, 1.4 GB, `think: false`) on Ollama. `LLM_PROVIDER` = `ollama` |
`openai-compatible`, so a stronger model can be swapped in without code changes; a hosted model
needs approval first.

| Option | Why not / why |
|---|---|
| gemma3:1b / gemma3:latest (installed) | No tool-calling support (Ollama returns HTTP 400) |
| Larger local model (qwen3:4b, ~2.5 GB) | Memory risk on this VM; kept for Phase 4 evaluation |
| Hosted model | Cost and data leaving the machine; needs approval |
| **qwen3:1.7b (chosen)** | Smallest free model with native tool calling |

### D5. Code owns safety and truth; the model chooses and explains

- **Limits:** 8 tool calls, 60 s, 24 000 tokens, 10 s per tool; one investigation at a time.
- **Validation:** unknown tools, unexpected arguments, bad enum values and duplicate calls are
  rejected before anything runs.
- **Evidence:** every tool result gets an ID (E1, E2, …). Claims citing IDs that don't exist are
  dropped; "Not checked" and "Blast radius" are written by code.
- **Baseline (added after drill 1):** code runs `check_health` on all services as E1 before the
  model's first turn, outside its call limit.
- **Status guards:** `healthy` → `unknown` if a check failed, the run stopped early, or the health
  checks did not cover the question; `healthy`/`unknown` → `degraded` if any health evidence shows
  a service down or degraded, with "What broke" filled from that evidence.
- **Untrusted data:** tool output goes back as tool messages tagged `untrusted_tool_output`,
  truncated to 4 000 characters, redacted in the MCP server and again in the agent.
- **Answer format:** Status · What broke · Blast radius · Likely cause (confidence) · Evidence ·
  Next step · Not checked.

| Option | Why not / why |
|---|---|
| Let the model decide everything | A 1.7B model stops after one call and can say "healthy" during an outage (drill 1) |
| Fixed runbook, no model | Reliable but cannot follow a new question or explain |
| **Hybrid (chosen)** | Code guarantees the safety-critical basics; the model picks what to look at next and explains |

### D6. One login with an agent-owned session

`/ops` shows a sign-in form. The console logs in to NexaRank directly (the password never reaches
the agent), revokes NexaRank's 7-day refresh session it doesn't need, and hands the agent the
access token once. The agent requires `SUPER_ADMIN` and sets its own cookie `ops_session` (HS256
with a separate secret, 8 hours, HttpOnly, SameSite=Strict). nginx `auth-url` asks the agent's
`/auth/check` before `/mcp` and `/prometheus-mcp`.

| Option | Why not / why |
|---|---|
| nginx basic auth + paste a 15-minute NexaRank token (first version) | Two logins, a shell command every 15 minutes |
| Console refreshes through NexaRank (7-day refresh cookie) | Refresh fails during a NexaRank outage — the console would lock you out when it is needed most |
| **Agent-owned session after one NexaRank login (chosen)** | One login; works while NexaRank is down; password never reaches the agent |

A dedicated user holds `SUPER_ADMIN` (`opsadmin`), promoted with
`nexarank-api/scripts/ops/promote-super-admin.sql`, because `users.role` is single-valued and 61
NexaRank endpoints are ADMIN-only.

### D7. Other choices

- **Tracing (Phase 2):** Tempo (AGPL-3.0) accepted — self-hosted, unmodified. The OTel Java agent
  and Collector are Apache-2.0.
- **Repo visibility:** prometheus-mcp and observability-console stay public. No secrets in Git;
  the staged diff is scanned before every push; secrets are created by hand (`RECOVERY.md`).

## Results so far

| What | Result |
|---|---|
| Tests | 59 passing (unit, integration over real MCP HTTP with a scripted model, session flow) |
| Demo "is search healthy right now?" / "why are there errors in search-api?" | Correct answers (no errors existed) but on thin evidence: one `check_health` call |
| Drill 1 — nexarank-api scaled to 0 | **FAIL**: answered `healthy` after one call (51.7 s). Led to the baseline and status guards in D5 |
| Unplanned incident 18:02–18:07 UTC (VM memory pressure) | After the fixes, correctly reported the 8 restarted services as degraded (93 s) |
| Latency per question | 14–93 s on qwen3:1.7b |

## Consequences

- The agent is trustworthy on "is something down?" because code guarantees that part. Its
  *reasoning* beyond the first check is weak with a 1.7B model; Phase 4 measures this and decides
  whether a larger model is worth the memory.
- Answers take tens of seconds. Acceptable for investigation, not for alerting.
- The ops login still depends on NexaRank users, and the agent holds NexaRank's HS256 secret
  (which could mint NexaRank tokens). Decoupling — a customer identity provider via OIDC, NexaRank
  on RS256/JWKS — is a proposed later story. The agent also does not yet check the token's tenant.
- The console's metric cards still use the legacy REST endpoints (now with
  `?product=searchx|nexarank`); they are fixed and kept.
- Blast radius is not available until the service map (Phase 3).
