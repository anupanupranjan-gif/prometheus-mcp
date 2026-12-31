# RECOVERY — prometheus-mcp / Ops Agent

How to rebuild this component from Git after losing the VM or cluster, and which secrets
are **not** in Git and must be recreated by hand.

## Secrets to recreate (never committed)

| Secret | Where | How to recreate |
|---|---|---|
| `ops-agent-session` (k8s Secret, ns `default`, key `secret`) | Signs the Ops Agent's 8-hour session cookies (one login for `/ops`) | `kubectl create secret generic ops-agent-session -n default --from-literal=secret="$(openssl rand -base64 48 \| tr -d '\n')"` — any new value logs everyone out, nothing else breaks |
| `nexarank-credentials` key `jwt-secret` | Agent verifies the NexaRank access token once, at login | Same secret nexarank-api uses (`JWT_SECRET`); recreate together with nexarank-api's credentials |
| `LLM_API_KEY` (optional) | Only if a hosted OpenAI-compatible model is configured | Provider console; needs Anup's approval before use |

## Things outside Git

- Ollama on the VM host (systemd user unit, `OLLAMA_HOST=0.0.0.0:11434`) with model
  `qwen3:1.7b` (`ollama pull qwen3:1.7b`).
- Images are built locally and loaded into kind (no registry):
  `prometheus-mcp:nr222-dev7`, `observability-console:nr222-dev4`.
  Rollback images kept in kind: `prometheus-mcp:latest` (old REST server),
  `observability-console:pre-nr222`.

## Rebuild

```bash
git clone git@github.com:anupanupranjan-gif/prometheus-mcp.git && cd prometheus-mcp
git checkout feature/ops-agent-nr-222
npm ci && npm run typecheck && npm test
docker build -t prometheus-mcp:nr222-dev7 . && kind load docker-image prometheus-mcp:nr222-dev7
# (create ops-agent-session first — see above)
kubectl apply -f ../search-infra/k8s-configs/prometheus-mcp/
kubectl apply -f ../search-infra/k8s-configs/observability-console/
```

Check: `curl localhost/ops-agent/agent/info` → `"readOnly":true`; `curl -o /dev/null -w '%{http_code}' localhost/mcp/tools/summary` → `401`
(protected); then sign in at `http://localhost/ops/` with a NexaRank user that has `SUPER_ADMIN`
(promote one with `nexarank-api/scripts/ops/promote-super-admin.sql`).
