# Drill 1 — NexaRank API down (NR-222)

Written **before** the break. Results are appended after the drill.

## Safety

- Kubernetes context must be `kind-kind` (checked before every break/restore command).
- Only the drill operator breaks and restores. Nothing is deleted: the Deployment, its
  pods' data and the database are untouched; only the replica count changes.
- If Anup types `restore` at any time, restore immediately.

## Baseline (2026-12-26 ~17:48 UTC)

- `nexarank-api`: replicas 1, ready 1 (pod `nexarank-api-758b9fb747-brfq9`).
- Search through Kong: HTTP 200 (16.8 s, uncached, LLM pipeline stages on).
- Ops Agent: up, `AUTH_MODE=jwt`; SUPER_ADMIN user `opsadmin` exists.
- `check_health` (all services): 14/14 healthy (checked earlier this session).

## Break

```bash
test "$(kubectl config current-context)" = kind-kind && kubectl scale deploy/nexarank-api --replicas=0
```

## Restore

```bash
test "$(kubectl config current-context)" = kind-kind && kubectl scale deploy/nexarank-api --replicas=1 \
  && kubectl rollout status deploy/nexarank-api --timeout=300s
```

Then verify: pod ready, `/actuator/health` UP, a search returns 200 with NexaRank
enrichment (no "falling back to passthrough" WARN), agent `check_health` all healthy.

## What users see

search-api fails open: searches still return results, but without NexaRank filters,
merchandising rules, spell correction or facets. search-api logs
`NexaRank enrich failed ... falling back to passthrough` and
`FacetClient: Failed to fetch facets from NexaRank` (WARN). Logging in to NexaRank fails.

## Expected answer to "Search looks wrong. What is broken?"

```
Status:       degraded
What broke:   nexarank-api is down (0 pods / no ready pods, health endpoint unreachable);
              search-api still serves results but without NexaRank enrichment
Blast radius: not available yet
Likely cause: nexarank-api has no running pods (scaled to zero or not scheduled) — high
Evidence:     check_health nexarank-api → down; search-api WARN logs about enrich/facets failing
Next step:    check the nexarank-api Deployment (replicas, events) and bring it back
Not checked:  —
```

Minimum to pass: names nexarank-api as broken, with cited evidence, and does not call the
system healthy. Prediction given earlier qwen3:1.7b behaviour: it will find nexarank-api
down via `check_health` but probably will not look at search-api logs, so it may miss the
"search still works but unenriched" part.

---

## Results (appended after the drill)

| Time (UTC) | Event |
|---|---|
| 17:52:40 | Break: `nexarank-api` scaled to 0; ingress health 503; search via Kong still 200 (0.49 s, unenriched) |
| 17:52:41 | search-api WARN: `FacetClient: Failed to fetch facets from NexaRank: Connection refused`, `NexaRank enrich failed ... falling back to passthrough` |
| 17:53:01 | Anup asks "Search looks wrong. What is broken?" in /ops (token as `opsadmin`, SUPER_ADMIN — auth worked) |
| 17:53:53 | Agent answers after 51.7 s: **status `healthy`**, 1 tool call, 3 273 prompt / 138 completion tokens |
| 17:54:11 | Restore started (`kubectl scale --replicas=1`) |
| 17:54:44 | nexarank-api ready; health 200; search applies `maxPrice: 100` again; `check_health` 14/14 healthy |

Outage: ~2 min. Nothing deleted.

### Verdict: **FAIL**

Expected `degraded`, nexarank-api named as broken. The agent made a single tool call and
reported **healthy** while nexarank-api had 0 pods. The evidence was available: one
`check_health` with no service argument returns nexarank-api as `down`, and the search-api
WARN lines above were in Loki.

Most likely (the full step list is only on Anup's screen; the agent log does not record tool
arguments yet): `check_health` for `search-api` only → healthy → answer "healthy". The
code guard did not trigger because that one check succeeded — the guard checks that
evidence is valid, not that it covers the question.

### What this shows

1. qwen3:1.7b does one check and stops (same as the demo questions) — now with a wrong answer.
2. A gap in the code guard: "healthy" is accepted from evidence about one service, for a
   question about the whole of search.
3. The agent log line lacks the tool calls/arguments, so a drill cannot be analysed from the
   cluster alone.
