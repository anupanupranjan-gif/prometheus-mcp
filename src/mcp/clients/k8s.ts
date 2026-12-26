// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { readFile } from "node:fs/promises";
import { config } from "../../config.js";
import { getJson } from "./http.js";

// Read-only Kubernetes access: the only call is "list pods" in an allowlisted
// namespace. The service account is bound to get/list on pods and nothing
// else (no Secrets). The cluster CA is trusted via NODE_EXTRA_CA_CERTS.

interface ContainerStatus {
  name: string;
  ready: boolean;
  restartCount: number;
  state?: { waiting?: { reason?: string }; running?: object; terminated?: { reason?: string } };
  lastState?: { terminated?: { reason?: string; finishedAt?: string; exitCode?: number } };
}
interface PodList {
  items: Array<{
    metadata: { name: string };
    status: { phase?: string; containerStatuses?: ContainerStatus[] };
  }>;
}

export interface PodSummary {
  name: string;
  phase: string;
  ready: boolean;
  restartsTotal: number;
  restartsRecent: number;      // container restarts that finished within the window
  waitingReason?: string;      // e.g. CrashLoopBackOff, ImagePullBackOff
  lastTerminationReason?: string;
}

let cachedToken: string | undefined;
async function token(): Promise<string> {
  if (!cachedToken) cachedToken = (await readFile(config.k8sTokenPath, "utf8")).trim();
  return cachedToken;
}

export async function listPods(namespace: string, labelSelector: string, recentWindowMin = 60): Promise<PodSummary[]> {
  const url = `${config.k8sApiUrl}/api/v1/namespaces/${encodeURIComponent(namespace)}/pods?labelSelector=${encodeURIComponent(labelSelector)}`;
  const body = await getJson<PodList>(url, { headers: { Authorization: `Bearer ${await token()}` } });
  const cutoff = Date.now() - recentWindowMin * 60_000;
  return body.items.map((p) => {
    const cs = p.status.containerStatuses ?? [];
    const waiting = cs.map((c) => c.state?.waiting?.reason).find((r) => !!r);
    const lastTerm = cs.map((c) => c.lastState?.terminated).find((t) => !!t);
    const recent = cs.filter((c) => {
      const f = c.lastState?.terminated?.finishedAt;
      return f !== undefined && Date.parse(f) >= cutoff;
    }).length;
    const s: PodSummary = {
      name: p.metadata.name,
      phase: p.status.phase ?? "Unknown",
      ready: cs.length > 0 && cs.every((c) => c.ready),
      restartsTotal: cs.reduce((n, c) => n + c.restartCount, 0),
      restartsRecent: recent,
    };
    if (waiting) s.waitingReason = waiting;
    if (lastTerm?.reason) s.lastTerminationReason = lastTerm.reason;
    return s;
  });
}
