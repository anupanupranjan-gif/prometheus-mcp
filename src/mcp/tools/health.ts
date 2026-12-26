// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { SERVICES, findService, type ServiceDef } from "../catalog.js";
import { probe } from "../clients/http.js";
import { listPods, type PodSummary } from "../clients/k8s.js";
import { describeError, result, type ToolResult } from "../../shared/result.js";

export type HealthStatus = "healthy" | "degraded" | "down" | "unknown";
type CheckState = "ok" | "error" | "not_applicable";

export interface ServiceHealth {
  service: string;
  status: HealthStatus;
  reasons: string[];
  pods?: { total: number; ready: number; restartsLastHour: number; waiting?: string[]; lastTermination?: string[] };
  endpoint?: { httpStatus: number; bodyStatus?: string; ms: number };
  checks: { pods: CheckState; endpoint: CheckState };
  errors?: string[];
}

const RESTART_WINDOW_MIN = 60;

export async function checkOne(svc: ServiceDef): Promise<ServiceHealth> {
  const errors: string[] = [];
  const reasons: string[] = [];
  let pods: PodSummary[] | undefined;
  let endpoint: ServiceHealth["endpoint"];
  // Assigned inside the async callbacks below; `as` stops TypeScript from
  // narrowing them to their initial literal value.
  let podsCheck = "not_applicable" as CheckState;
  let endpointCheck = "not_applicable" as CheckState;
  let endpointFailed = false as boolean;

  const tasks: Array<Promise<void>> = [];
  if (svc.namespace && svc.podSelector) {
    tasks.push(
      listPods(svc.namespace, svc.podSelector, RESTART_WINDOW_MIN)
        .then((p) => { pods = p; podsCheck = "ok"; })
        .catch((e: unknown) => { podsCheck = "error"; errors.push(`pod check failed: ${describeError(e)}`); }),
    );
  }
  if (svc.healthUrl) {
    tasks.push(
      probe(svc.healthUrl)
        .then((p) => {
          endpoint = p;
          endpointCheck = "ok";
          const bad = p.httpStatus >= 500 || (p.bodyStatus !== undefined && p.bodyStatus.toUpperCase() !== "UP" && p.bodyStatus !== "ok");
          if (bad) { endpointFailed = true; reasons.push(`health endpoint returned HTTP ${p.httpStatus}${p.bodyStatus ? ` status=${p.bodyStatus}` : ""}`); }
        })
        .catch((e: unknown) => {
          // The endpoint itself could not be reached. That is evidence about the
          // service (connection refused / timeout), not a failure of our tooling.
          endpointCheck = "ok";
          endpointFailed = true;
          reasons.push(`health endpoint unreachable: ${describeError(e)}`);
        }),
    );
  }
  await Promise.all(tasks);

  let podInfo: ServiceHealth["pods"];
  let podsDown = false;
  let podsDegraded = false;
  if (pods) {
    const ready = pods.filter((p) => p.ready).length;
    const restarts = pods.reduce((n, p) => n + p.restartsRecent, 0);
    const waiting = pods.map((p) => p.waitingReason).filter((r): r is string => !!r);
    const lastTerm = pods.map((p) => p.lastTerminationReason).filter((r): r is string => !!r);
    podInfo = { total: pods.length, ready, restartsLastHour: restarts };
    if (waiting.length) podInfo.waiting = waiting;
    if (lastTerm.length && restarts > 0) podInfo.lastTermination = lastTerm;
    if (pods.length === 0) { podsDown = true; reasons.push("no pods found (scaled to zero or not running)"); }
    else if (ready === 0) { podsDown = true; reasons.push(`0 of ${pods.length} pods ready`); }
    else if (ready < pods.length) { podsDegraded = true; reasons.push(`${ready} of ${pods.length} pods ready`); }
    if (restarts > 0) { podsDegraded = true; reasons.push(`${restarts} container restart(s) in the last ${RESTART_WINDOW_MIN} min`); }
    if (waiting.length) { podsDegraded = true; reasons.push(`waiting: ${waiting.join(", ")}`); }
  }

  let status: HealthStatus;
  const podsKnown = podsCheck === "ok";
  const endpointKnown = endpointCheck === "ok";
  if (!podsKnown && !endpointKnown) status = "unknown";
  else if (podsDown || (endpointFailed && (!podsKnown || podInfo?.ready === 0))) status = "down";
  else if (endpointFailed || podsDegraded) status = "degraded";
  else status = "healthy";
  if (status === "healthy" && podsCheck === "error") reasons.push("pods not checked (pod check failed)");

  const out: ServiceHealth = { service: svc.name, status, reasons, checks: { pods: podsCheck, endpoint: endpointCheck } };
  if (podInfo) out.pods = podInfo;
  if (endpoint) out.endpoint = endpoint;
  if (errors.length) out.errors = errors;
  return out;
}

export async function checkHealth(input: { service?: string | undefined }): Promise<ToolResult> {
  if (input.service !== undefined) {
    const svc = findService(input.service);
    if (!svc) return result("check_health", "error", undefined, [`unknown service "${input.service}"`]);
    const h = await checkOne(svc);
    const toolStatus = h.status === "unknown" ? "error" : h.errors ? "partial" : "ok";
    return result("check_health", toolStatus, h, h.errors);
  }
  const all = await Promise.all(SERVICES.map((s) => checkOne(s)));
  const failedChecks = all.filter((h) => h.errors).length;
  const unknown = all.filter((h) => h.status === "unknown").length;
  const toolStatus = unknown === all.length ? "error" : failedChecks > 0 ? "partial" : "ok";
  const summary = {
    healthy: all.filter((h) => h.status === "healthy").map((h) => h.service),
    degraded: all.filter((h) => h.status === "degraded").map((h) => ({ service: h.service, reasons: h.reasons })),
    down: all.filter((h) => h.status === "down").map((h) => ({ service: h.service, reasons: h.reasons })),
    unknown: all.filter((h) => h.status === "unknown").map((h) => ({ service: h.service, errors: h.errors ?? [] })),
  };
  return result("check_health", toolStatus, summary, all.flatMap((h) => (h.errors ?? []).map((e) => `${h.service}: ${e}`)));
}
