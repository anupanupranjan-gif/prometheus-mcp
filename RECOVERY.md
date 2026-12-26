# RECOVERY — prometheus-mcp / Ops Agent

How to rebuild this component from Git after losing the VM or cluster, and which secrets
are **not** in Git and must be recreated by hand.

## Secrets to recreate (never committed)

| Secret | Where | How to recreate |
|---|---|---|
| `ops-basic-auth` (k8s Secret, ns `default`, key `auth`) | nginx basic auth on `/ops`, `/mcp`, `/ops-agent`, `/prometheus-mcp` | Choose a password, store it in `~/.config/ops-agent/basic-auth` (mode 600, lines `user=ops` / `password=…`), then: `kubectl create secret generic ops-basic-auth -n default --from-literal=auth="ops:$(openssl passwd -apr1 '<password>')"` |
| `nexarank-credentials` key `jwt-secret` | Agent verifies NexaRank access tokens | Same secret nexarank-api uses (`JWT_SECRET`); recreate together with nexarank-api's credentials |
| `LLM_API_KEY` (optional) | Only if a hosted OpenAI-compatible model is configured | Provider console; needs Anup's approval before use |

## Things outside Git

- Ollama on the VM host (systemd user unit, `OLLAMA_HOST=0.0.0.0:11434`) with model
  `qwen3:1.7b` (`ollama pull qwen3:1.7b`).
- Images are built locally and loaded into kind (no registry):
  `prometheus-mcp:nr222-dev4`, `observability-console:nr222-dev1`.
  Rollback images kept in kind: `prometheus-mcp:latest` (old REST server),
  `observability-console:pre-nr222`.

## Rebuild

```bash
git clone git@github.com:anupanupranjan-gif/prometheus-mcp.git && cd prometheus-mcp
git checkout feature/ops-agent-nr-222
npm ci && npm run typecheck && npm test
docker build -t prometheus-mcp:nr222-dev4 . && kind load docker-image prometheus-mcp:nr222-dev4
# (create ops-basic-auth first — see above)
kubectl apply -f ../search-infra/k8s-configs/prometheus-mcp/
kubectl apply -f ../search-infra/k8s-configs/observability-console/
```

Check: `curl -u ops:<password> localhost/ops-agent/agent/info` → `"readOnly":true`.
