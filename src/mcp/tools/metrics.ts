// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { findService } from "../catalog.js";
import { firstValue, instantQuery } from "../clients/prometheus.js";
import { describeError, result, type ToolResult } from "../../shared/result.js";

// Named, allowlisted PromQL only — the model never writes PromQL. Every
// metric name and label below exists in this cluster's Prometheus (checked
// 2026-12-26). Services with no scraped metrics say so instead of guessing.

export const METRICS = ["request_rate", "error_rate", "latency", "up"] as const;
export type MetricName = (typeof METRICS)[number];

type Query = { label: string; promql: string; scale?: number; unit: string };

function springQueries(job: string, metric: MetricName, w: string): Query[] {
  const base = `http_server_requests_seconds_count{job="${job}",uri!~"/actuator.*"}`;
  switch (metric) {
    case "request_rate":
      return [{ label: "requests_per_minute", promql: `sum(rate(${base}[${w}])) * 60`, unit: "req/min" }];
    case "error_rate":
      return [
        { label: "total_per_minute", promql: `sum(rate(${base}[${w}])) * 60`, unit: "req/min" },
        { label: "server_errors_5xx_per_minute", promql: `sum(rate(http_server_requests_seconds_count{job="${job}",uri!~"/actuator.*",status=~"5.."}[${w}])) * 60`, unit: "req/min" },
        { label: "client_errors_4xx_per_minute", promql: `sum(rate(http_server_requests_seconds_count{job="${job}",uri!~"/actuator.*",status=~"4.."}[${w}])) * 60`, unit: "req/min" },
      ];
    case "latency":
      return [
        { label: "avg_ms", promql: `sum(rate(http_server_requests_seconds_sum{job="${job}",uri!~"/actuator.*"}[${w}])) / sum(rate(${base}[${w}])) * 1000`, unit: "ms" },
        { label: "max_ms", promql: `max(max_over_time(http_server_requests_seconds_max{job="${job}",uri!~"/actuator.*"}[${w}])) * 1000`, unit: "ms" },
      ];
    case "up":
      return [{ label: "targets_up", promql: `sum(up{job="${job}"})`, unit: "targets" }, { label: "targets_total", promql: `count(up{job="${job}"})`, unit: "targets" }];
  }
}

function kongQueries(metric: MetricName, w: string): Query[] {
  switch (metric) {
    case "request_rate":
      return [{ label: "requests_per_minute", promql: `sum(rate(kong_http_requests_total[${w}])) * 60`, unit: "req/min" }];
    case "error_rate":
      return [
        { label: "total_per_minute", promql: `sum(rate(kong_http_requests_total[${w}])) * 60`, unit: "req/min" },
        { label: "server_errors_5xx_per_minute", promql: `sum(rate(kong_http_requests_total{code=~"5.."}[${w}])) * 60`, unit: "req/min" },
        { label: "client_errors_4xx_per_minute", promql: `sum(rate(kong_http_requests_total{code=~"4.."}[${w}])) * 60`, unit: "req/min" },
      ];
    case "latency":
      return [{ label: "upstream_avg_ms", promql: `sum(rate(kong_upstream_latency_ms_sum[${w}])) / sum(rate(kong_upstream_latency_ms_count[${w}]))`, unit: "ms" }];
    case "up":
      return [{ label: "targets_up", promql: `sum(up{job="kong-kong-status"})`, unit: "targets" }];
  }
}

function redisQueries(metric: MetricName): Query[] | undefined {
  if (metric === "up") {
    return [
      { label: "redis_up", promql: `max(redis_up{job="redis-metrics"})`, unit: "1=up" },
      { label: "exporter_target_up", promql: `max(up{job="redis-metrics"})`, unit: "1=up" },
    ];
  }
  return undefined;
}

export function queriesFor(service: string, metric: MetricName, minutes: number): Query[] | undefined {
  const svc = findService(service);
  if (!svc?.metricsJob) return undefined;
  const w = `${minutes}m`;
  if (service === "search-api" || service === "nexarank-api") return springQueries(svc.metricsJob, metric, w);
  if (service === "kong") return kongQueries(metric, w);
  if (service === "redis") return redisQueries(metric);
  return undefined;
}

export async function queryMetrics(input: { service: string; metric: MetricName; minutes?: number | undefined }): Promise<ToolResult> {
  const minutes = Math.min(60, Math.max(1, Math.round(input.minutes ?? 5)));
  const svc = findService(input.service);
  if (!svc) return result("query_metrics", "error", undefined, [`unknown service "${input.service}"`]);
  const queries = queriesFor(input.service, input.metric, minutes);
  if (!queries) {
    const why = svc.metricsJob ? `metric "${input.metric}" is not available for ${svc.name}` : `Prometheus scrapes no metrics for ${svc.name}`;
    return result("query_metrics", "no_data", { service: svc.name, metric: input.metric }, undefined, why);
  }
  const values: Record<string, number | null> = {};
  const errors: string[] = [];
  await Promise.all(
    queries.map(async (q) => {
      try {
        const v = firstValue(await instantQuery(q.promql));
        values[q.label] = v === null ? null : Math.round(v * 100) / 100;
      } catch (e) {
        errors.push(`${q.label}: ${describeError(e)}`);
      }
    }),
  );
  const data: Record<string, unknown> = {
    service: svc.name, metric: input.metric, windowMinutes: minutes, values,
    units: Object.fromEntries(queries.map((q) => [q.label, q.unit])),
    promql: queries.map((q) => q.promql),
  };
  if (input.metric === "error_rate") {
    const total = values["total_per_minute"];
    const s5 = values["server_errors_5xx_per_minute"];
    if (typeof total === "number" && total > 0) data["server_error_percent"] = Math.round(((s5 ?? 0) / total) * 10000) / 100;
  }
  if (errors.length === queries.length) return result("query_metrics", "error", data, errors);
  const allNull = Object.values(values).every((v) => v === null);
  if (allNull && errors.length === 0) {
    return result("query_metrics", "no_data", data, undefined, "Prometheus returned no series (no traffic in the window, or the target is not reporting)");
  }
  return result("query_metrics", errors.length ? "partial" : "ok", data, errors);
}
