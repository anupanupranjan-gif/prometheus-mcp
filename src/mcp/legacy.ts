// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import type { Express, Response } from "express";
import { firstValue, instantQuery, rangeQuery } from "./clients/prometheus.js";
import { describeError } from "../shared/result.js";

// The REST endpoints the observability-console metric cards poll. Same
// response shapes as the original server.js, with two fixes:
//  - Prometheus is reached under its /prometheus prefix (every query 404'd before)
//  - /tools/summary reports "unknown", never "healthy", when its checks fail

const JOB = `job="search-api"`;
const SEARCH = `${JOB}, uri="/api/v1/search"`;

async function searchRate() {
  const rpm = firstValue(await instantQuery(`sum(rate(http_server_requests_seconds_count{${SEARCH}}[5m])) * 60`));
  return {
    tool: "search_rate", value: rpm !== null ? Math.round(rpm * 100) / 100 : 0, unit: "requests/minute",
    description: rpm !== null ? `Search API is handling ${rpm.toFixed(2)} requests per minute` : "No search traffic in the last 5 minutes",
  };
}

async function errorRate() {
  const [total, errors] = await Promise.all([
    instantQuery(`sum(rate(http_server_requests_seconds_count{${JOB}}[5m]))`),
    instantQuery(`sum(rate(http_server_requests_seconds_count{${JOB}, outcome="SERVER_ERROR"}[5m]))`),
  ]);
  const t = firstValue(total) ?? 0;
  const e = firstValue(errors) ?? 0;
  const pct = t > 0 ? (e / t) * 100 : 0;
  return {
    tool: "error_rate", value: Math.round(pct * 100) / 100, unit: "percent",
    description: pct < 1 ? `Server error rate is healthy at ${pct.toFixed(2)}%` : `Elevated server error rate: ${pct.toFixed(2)}%`,
    status: pct < 1 ? "healthy" : pct < 5 ? "warning" : "critical",
  };
}

async function latency() {
  const [avg, max] = await Promise.all([
    instantQuery(`sum(rate(http_server_requests_seconds_sum{${SEARCH}}[5m])) / sum(rate(http_server_requests_seconds_count{${SEARCH}}[5m])) * 1000`),
    instantQuery(`max(http_server_requests_seconds_max{${SEARCH}}) * 1000`),
  ]);
  const a = firstValue(avg);
  const m = firstValue(max);
  return {
    tool: "latency", avg_ms: a !== null ? Math.round(a * 10) / 10 : null, max_ms: m !== null ? Math.round(m * 10) / 10 : null, unit: "milliseconds",
    description: a !== null ? `Search latency: avg=${a.toFixed(0)}ms, max=${m !== null ? m.toFixed(0) + "ms" : "N/A"}` : "No latency data available — no recent search traffic",
    status: m === null ? "unknown" : m < 500 ? "healthy" : m < 1500 ? "warning" : "critical",
  };
}

async function podHealth() {
  const samples = await instantQuery(`up{${JOB}}`);
  const pods = samples.map((s) => ({ pod: s.labels["pod"], instance: s.labels["instance"], status: s.value === 1 ? "up" : "down" }));
  const up = pods.filter((p) => p.status === "up").length;
  return {
    tool: "pod_health", pods, up, total: pods.length, description: `${up}/${pods.length} search-api pods are healthy`,
    status: pods.length === 0 ? "unknown" : up === pods.length ? "healthy" : up > 0 ? "degraded" : "critical",
  };
}

async function send(res: Response, tool: string, run: () => Promise<object>) {
  try {
    res.json(await run());
  } catch (e) {
    res.status(502).json({ tool, error: describeError(e), status: "unknown" });
  }
}

export function registerLegacyRoutes(app: Express): void {
  app.get("/tools/search_rate", (_q, res) => send(res, "search_rate", searchRate));
  app.get("/tools/error_rate", (_q, res) => send(res, "error_rate", errorRate));
  app.get("/tools/latency", (_q, res) => send(res, "latency", latency));
  app.get("/tools/pod_health", (_q, res) => send(res, "pod_health", podHealth));
  app.get("/tools/throughput_trend", (_q, res) =>
    send(res, "throughput_trend", async () => {
      const end = Math.floor(Date.now() / 1000);
      const pts = await rangeQuery(`sum(rate(http_server_requests_seconds_count{${JOB}}[2m])) * 60`, end - 1800, end, 120);
      const points = pts.map((p) => ({ timestamp: new Date(p.ts * 1000).toISOString(), rpm: Math.round(p.value * 100) / 100 }));
      return { tool: "throughput_trend", points, description: `Throughput trend over last 30 minutes (${points.length} data points)` };
    }),
  );
  app.get("/tools/summary", (_q, res) =>
    send(res, "summary", async () => {
      const settle = async (fn: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> =>
        fn().catch((e: unknown) => ({ error: describeError(e) }));
      const [search_rate, error_rate, lat, pod_health] = await Promise.all([settle(searchRate), settle(errorRate), settle(latency), settle(podHealth)]);
      const parts = [error_rate, lat, pod_health];
      const statuses = parts.map((p) => (typeof p["status"] === "string" ? p["status"] : undefined));
      let overall = "healthy";
      if (parts.some((p) => "error" in p) || statuses.includes("unknown")) overall = "unknown";
      if (statuses.includes("critical")) overall = "critical";
      else if (overall === "healthy" && (statuses.includes("warning") || statuses.includes("degraded"))) overall = "warning";
      return { tool: "summary", timestamp: new Date().toISOString(), search_rate, error_rate, latency: lat, pod_health, overall_status: overall };
    }),
  );
  app.get("/tools", (_q, res) => {
    res.json({
      note: "Legacy REST endpoints for the console metric cards. Agents should use the MCP endpoint at POST /mcp.",
      tools: ["search_rate", "error_rate", "latency", "pod_health", "throughput_trend", "summary"].map((n) => ({ name: n, path: `/tools/${n}` })),
    });
  });
}
