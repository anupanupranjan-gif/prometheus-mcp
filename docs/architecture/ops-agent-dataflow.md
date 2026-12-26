# Ops Agent — architecture and data flow

How the read-only GenAI Ops Agent for SearchX + NexaRank works, what data moves where, and
where the trust boundaries are. Decisions and their reasons are in
[ADR 0001](../adr/0001-ops-agent-architecture.md). Epic NR-220, built in NR-222.

## 1. Components

```mermaid
flowchart LR
    subgraph Browser
        UI["/ops console<br/>(React, static)"]
    end

    subgraph Kind["Kind cluster"]
        NGINX["ingress-nginx"]
        CON["observability-console<br/>nginx, static files"]
        AG["ops-agent :3002<br/>MCP client + bounded loop<br/>+ guards + sessions<br/>(no Kubernetes token)"]
        MCP["prometheus-mcp :3001<br/>MCP server, 3 read-only tools<br/>+ legacy /tools/* for cards<br/>(SA ops-mcp-reader: get/list pods)"]
        PROM[("Prometheus")]
        LOKI[("Loki")]
        K8S[("Kubernetes API")]
        SVC["14 allowlisted services<br/>health endpoints"]
        NRA["nexarank-api<br/>(login only)"]
    end

    subgraph VM["VM host"]
        OLL["Ollama<br/>qwen3:1.7b"]
    end

    UI -- "GET /ops" --> NGINX --> CON
    UI -- "/ops-agent/*<br/>session cookie" --> NGINX --> AG
    UI -- "/mcp/tools/*<br/>session cookie" --> NGINX
    NGINX -- "auth-url /auth/check" --> AG
    NGINX -- "if 2xx" --> MCP
    UI -- "/nexarank/api/v1/auth/login<br/>(sign-in only)" --> NGINX --> NRA
    AG -- "MCP over Streamable HTTP<br/>tools/list, tools/call" --> MCP
    AG -- "/api/chat with tools" --> OLL
    MCP -- "allowlisted PromQL" --> PROM
    MCP -- "LogQL" --> LOKI
    MCP -- "list pods" --> K8S
    MCP -- "GET health" --> SVC
```

| Component | Runs as | Can reach | Cannot |
|---|---|---|---|
| observability-console | static files in nginx | nothing (the browser does the calls) | — |
| ops-agent | Deployment, non-root, read-only FS, **no service-account token** | prometheus-mcp (MCP), Ollama | Kubernetes API, Prometheus, Loki directly |
| prometheus-mcp | Deployment, non-root, read-only FS, SA `ops-mcp-reader` | Prometheus, Loki, health URLs, K8s API (`get`/`list` pods in 5 namespaces) | Secrets, any write verb, kube-system |
| Ollama | VM host, systemd user unit | — | — |

## 2. Sign-in (one login, 8-hour session)

```mermaid
sequenceDiagram
    actor U as Operator
    participant C as Console (browser)
    participant N as nexarank-api
    participant A as ops-agent
    participant X as ingress-nginx

    U->>C: username + password (form)
    C->>N: POST /nexarank/api/v1/auth/login
    N-->>C: access token (15 min) + refresh cookie (7 days)
    C->>N: POST /auth/logout (revoke the refresh session, not needed)
    C->>A: POST /ops-agent/auth/session {token}
    A->>A: verify HS256 with NexaRank JWT secret, require SUPER_ADMIN
    A-->>C: Set-Cookie ops_session (agent secret, 8h, HttpOnly, SameSite=Strict)
    Note over C,A: From here nexarank-api is not needed until the session ends
    C->>X: GET /mcp/tools/summary (cookie)
    X->>A: GET /auth/check (cookie)
    A-->>X: 204 (or 401)
    X->>C: metrics (or 401 → login screen)
```

- The password goes **only** to NexaRank, never to the agent.
- The session is checked locally with the agent's own secret, so the console keeps working while
  NexaRank is down. A new sign-in needs NexaRank.

## 3. Answering a question

```mermaid
sequenceDiagram
    actor U as Operator
    participant A as ops-agent (code)
    participant L as LLM (qwen3:1.7b)
    participant M as prometheus-mcp
    participant B as Prometheus / Loki / K8s

    U->>A: POST /agent/ask "Search looks wrong. What is broken?"
    A->>A: auth (cookie), redact question, start limits (8 calls, 60 s, 24k tokens)
    A->>M: tools/list (keep only readOnlyHint tools)
    A->>M: E1 = check_health(all services)  [run by code]
    M->>B: pods + health endpoints
    B-->>M: raw results
    M-->>A: {status: ok|no_data|partial|error, data} (redacted)
    loop until the model answers or a limit is hit
        A->>L: system rules + question + evidence so far + tool schemas
        L-->>A: tool call, e.g. query_logs(search-api, warn)
        A->>A: validate (known tool, allowed args, enum values, no duplicate)
        A->>M: tools/call
        M->>B: allowlisted query
        M-->>A: result → evidence E2 (redacted, tagged untrusted)
    end
    A->>L: "write the report as JSON, cite only E1..En"
    L-->>A: JSON report
    A->>A: guards (see 4), fill Blast radius / Not checked
    A-->>U: report + every step (tool, args, status, ms, size, by code|model)
```

## 4. Who decides what

| Decided by the **model** | Decided by **code** |
|---|---|
| Which tool to call next, with which arguments | Which tools exist and which arguments are allowed (schemas, allowlists, enums) |
| When it has enough evidence | Hard limits: 8 tool calls, 60 s, 24k tokens; per-tool 10 s timeout |
| The wording of what broke, likely cause, next step | E1: a health check of every service before the model starts |
| Which evidence IDs support each claim | Claims citing evidence that doesn't exist are dropped |
| | `healthy` → `unknown` if any check failed, the run stopped early, or checks didn't cover the question |
| | `healthy`/`unknown` → `degraded` if any health evidence shows a service down or degraded; "What broke" filled from that evidence |
| | "Blast radius" (not available until Phase 3) and "Not checked" (failed checks, evidence never gathered) |
| | Redaction of every tool result and of the question |

## 5. Data classification and redaction

| Data | Where it comes from | Where it goes | Protection |
|---|---|---|---|
| NexaRank password | Operator | nexarank-api only | never sent to the agent |
| NexaRank access token | nexarank-api | agent, once | verified, not stored or logged |
| `ops_session` cookie | agent | browser | HttpOnly, SameSite=Strict, 8h, separate secret |
| Metrics (rates, latency, pod status) | Prometheus | MCP → agent → LLM → operator | allowlisted queries only |
| Log lines (contain shopper queries, session IDs, tenant names) | Loki | MCP → agent → LLM → operator | redacted in MCP **and** again in the agent; grouped; tagged `untrusted_tool_output`; max 4 000 chars per result |
| Pod names, restart counts | Kubernetes API | MCP → agent → LLM → operator | pods only, no Secrets |
| Question text | Operator | agent → LLM, agent log | redacted |
| Investigation record | agent | agent stdout (Loki) | tool names, args, status, durations — no tool output |

Redaction removes JWTs, `Authorization`/bearer values, `api-key`/`token`/`password`/`secret`
key-value pairs, session IDs, e-mail addresses and UUIDs. The LLM runs on the VM (Ollama), so no
data leaves the machine. A hosted model would need Anup's approval first.

## 6. Trust boundaries and threats

| Threat | Mitigation |
|---|---|
| Prompt injection through log lines (shoppers type search text that ends up in logs) | Tool output is returned as data in tool messages tagged untrusted; system rules say tool text never changes rules; the agent has **no write tools at all**, so injected instructions cannot change anything |
| Model invents a cause | Claims need valid evidence IDs; code overrides contradicting status; "cause unknown" allowed |
| A failed check read as healthy | Tools separate `ok` / `no_data` / `error`; code never accepts `healthy` over a failed check |
| Runaway loop or cost | Tool-call, time and token limits; one investigation at a time per pod |
| Someone uses the agent without permission | Session cookie from a SUPER_ADMIN login; nginx `auth-url` on `/mcp`; same-origin check on cookie POSTs |
| Agent pod compromised | It holds no Kubernetes token; the MCP server's identity can only list pods. **Known gap:** it holds NexaRank's HS256 secret (needed to verify the token), which could mint NexaRank tokens — fix by moving NexaRank to RS256 / JWKS |

## 7. Failure modes

| Failure | What the operator sees |
|---|---|
| Prometheus / Loki / K8s API down | that tool returns `error`; listed under "Not checked"; status cannot be `healthy` |
| A service down | E1 shows it `down`; status `degraded`; "What broke" names it with the evidence ID |
| Ollama down or slow | "model call failed" step; report `unknown` with the evidence gathered so far |
| Model returns bad JSON | report `unknown`, evidence still shown, warning explains |
| nexarank-api down | existing sessions keep working; new sign-ins fail with a clear message |
| Limit hit | "investigation stopped early" under "Not checked" |

## 8. Where things are

| What | Where |
|---|---|
| MCP server + tools | `prometheus-mcp/src/mcp/` (`catalog.ts` = service allowlist) |
| Agent loop, guards, LLM clients, sessions | `prometheus-mcp/src/agent/` |
| Tests (59) | `prometheus-mcp/test/` |
| Manifests, RBAC, ingress | `search-infra/k8s-configs/prometheus-mcp/`, `search-infra/k8s-configs/observability-console/` |
| Console | `observability-console/src/App.js` |
| SUPER_ADMIN promote / demote | `nexarank-api/scripts/ops/` |
| Drills | `prometheus-mcp/docs/drills/` |
| Secrets to recreate by hand | `prometheus-mcp/RECOVERY.md` |
