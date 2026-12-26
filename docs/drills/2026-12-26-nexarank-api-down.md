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
