// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import type { Express, Request, Response } from "express";
import { firstValue, instantQuery, rangeQuery } from "./clients/prometheus.js";
import { describeError } from "../shared/result.js";

// The REST endpoints the observability-console metric cards poll. Same
// response shapes as the original server.js, with fixes:
//  - Prometheus is reached under its /prometheus prefix (every query 404'd before)
//  - /tools/summary reports "unknown", never "healthy", when its checks fail
//  - error rate excludes /actuator traffic (health probes diluted the percentage)
//  - ?product=searchx|nexarank selects which product's API the cards describe

export interface Product {
  id: string;
  name: string;
  job: string;           // Prometheus job label of the product's API
  primaryUri: string;    // the endpoint that represents "real work" for this product
  primaryLabel: string;  // what to call that traffic in the UI
}

export const PRODUCTS: Record<string, Product> = {
  searchx: { id: "searchx", name: "SearchX", job: "search-api", primaryUri: "/api/v1/search", primaryLabel: "Search" },
  nexarank: { id: "nexarank", name: "NexaRank", job: "nexarank-api", primaryUri: "/api/v1/rules/enrich", primaryLabel: "Enrich" },
};

/** Resolve ?product=; defaults to SearchX (the console's original behaviour). Unknown values are rejected. */
export function productFrom(req: Request): Product | undefined {
  const raw = req.query["product"];
  if (raw === undefined) return PRODUCTS["searchx"];
  return typeof raw === "string" ? PRODUCTS[raw] : undefined;
}

const sel = (p: Product) => ({
  job: `job="${p.job}"`,
  app: `job="${p.job}", uri!~"/actuator.*"`,
  primary: `job="${p.job}", uri="${p.primaryUri}"`,
});

async function primaryRate(p: Product) {
  const rpm = firstValue(await instantQuery(`sum(rate(http_server_requests_seconds_count{${sel(p).primary}}[5m])) * 60`));
  return {
    tool: "search_rate", label: `${p.primaryLabel} rate`, product: p.id,
    value: rpm !== null ? Math.round(rpm * 100) / 100 : 0, unit: "requests/minute",
    description: rpm !== null ? `${p.job} is handling ${rpm.toFixed(2)} ${p.primaryLabel.toLowerCase()} requests per minute` : `No ${p.primaryLabel.toLowerCase()} traffic in the last 5 minutes`,
  };
}

async function errorRate(p: Product) {
  const s = sel(p);
  const [total, errors] = await Promise.all([
    instantQuery(`sum(rate(http_server_requests_seconds_count{${s.app}}[5m]))`),
    instantQuery(`sum(rate(http_server_requests_seconds_count{${s.app}, outcome="SERVER_ERROR"}[5m]))`),
  ]);
  const t = firstValue(total) ?? 0;
  const e = firstValue(errors) ?? 0;
  const pct = t > 0 ? (e / t) * 100 : 0;
  return {
    tool: "error_rate", product: p.id, value: Math.round(pct * 100) / 100, unit: "percent",
    description: t === 0 ? "No API traffic in the last 5 minutes" : pct < 1 ? `Server error rate is healthy at ${pct.toFixed(2)}%` : `Elevated server error rate: ${pct.toFixed(2)}%`,
    status: pct < 1 ? "healthy" : pct < 5 ? "warning" : "critical",
  };
}

async function latency(p: Product) {
  const s = sel(p).primary;
  const [avg, max] = await Promise.all([
    instantQuery(`sum(rate(http_server_requests_seconds_sum{${s}}[5m])) / sum(rate(http_server_requests_seconds_count{${s}}[5m])) * 1000`),
    instantQuery(`max(http_server_requests_seconds_max{${s}}) * 1000`),
  ]);
  const a = firstValue(avg);
  const m = firstValue(max);
  return {
    tool: "latency", label: `${p.primaryLabel} latency`, product: p.id,
    avg_ms: a !== null ? Math.round(a * 10) / 10 : null, max_ms: m !== null ? Math.round(m * 10) / 10 : null, unit: "milliseconds",
    description: a !== null ? `${p.primaryLabel} latency: avg=${a.toFixed(0)}ms, max=${m !== null ? m.toFixed(0) + "ms" : "N/A"}` : `No latency data available — no recent ${p.primaryLabel.toLowerCase()} traffic`,
    status: m === null ? "unknown" : m < 500 ? "healthy" : m < 1500 ? "warning" : "critical",
  };
}

async function podHealth(p: Product) {
  const samples = await instantQuery(`up{${sel(p).job}}`);
  const pods = samples.map((s) => ({ pod: s.labels["pod"], instance: s.labels["instance"], status: s.value === 1 ? "up" : "down" }));
  const up = pods.filter((x) => x.status === "up").length;
  return {
    tool: "pod_health", product: p.id, pods, up, total: pods.length, description: `${up}/${pods.length} ${p.job} pods are healthy`,
    status: pods.length === 0 ? "unknown" : up === pods.length ? "healthy" : up > 0 ? "degraded" : "critical",
  };
}

async function send(req: Request, res: Response, tool: string, run: (p: Product) => Promise<object>) {
  const p = productFrom(req);
  if (!p) { res.status(400).json({ tool, error: `product must be one of ${Object.keys(PRODUCTS).join(", ")}` }); return; }
  try {
    res.json(await run(p));
  } catch (e) {
    res.status(502).json({ tool, product: p.id, error: describeError(e), status: "unknown" });
  }
}

export function registerLegacyRoutes(app: Express): void {
  app.get("/tools/products", (_q, res) => { res.json(Object.values(PRODUCTS).map(({ id, name, job }) => ({ id, name, job }))); });
  app.get("/tools/search_rate", (q, res) => send(q, res, "search_rate", primaryRate));
  app.get("/tools/error_rate", (q, res) => send(q, res, "error_rate", errorRate));
  app.get("/tools/latency", (q, res) => send(q, res, "latency", latency));
  app.get("/tools/pod_health", (q, res) => send(q, res, "pod_health", podHealth));
  app.get("/tools/throughput_trend", (q, res) =>
    send(q, res, "throughput_trend", async (p) => {
      const end = Math.floor(Date.now() / 1000);
      const pts = await rangeQuery(`sum(rate(http_server_requests_seconds_count{${sel(p).app}}[2m])) * 60`, end - 1800, end, 120);
      const points = pts.map((x) => ({ timestamp: new Date(x.ts * 1000).toISOString(), rpm: Math.round(x.value * 100) / 100 }));
      return { tool: "throughput_trend", product: p.id, points, description: `${p.job} throughput over the last 30 minutes (${points.length} data points)` };
    }),
  );
  app.get("/tools/summary", (q, res) =>
    send(q, res, "summary", async (p) => {
      const settle = async (fn: (p: Product) => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> =>
        fn(p).catch((e: unknown) => ({ error: describeError(e) }));
      const [search_rate, error_rate, lat, pod_health] = await Promise.all([settle(primaryRate), settle(errorRate), settle(latency), settle(podHealth)]);
      const parts = [error_rate, lat, pod_health];
      const statuses = parts.map((x) => (typeof x["status"] === "string" ? x["status"] : undefined));
      let overall = "healthy";
      if (parts.some((x) => "error" in x) || statuses.includes("unknown")) overall = "unknown";
      if (statuses.includes("critical")) overall = "critical";
      else if (overall === "healthy" && (statuses.includes("warning") || statuses.includes("degraded"))) overall = "warning";
      return {
        tool: "summary", product: p.id, product_name: p.name, timestamp: new Date().toISOString(),
        search_rate, error_rate, latency: lat, pod_health, overall_status: overall,
      };
    }),
  );
  app.get("/tools", (_q, res) => {
    res.json({
      note: "Legacy REST endpoints for the console metric cards (?product=searchx|nexarank). Agents should use the MCP endpoint at POST /mcp.",
      tools: ["products", "search_rate", "error_rate", "latency", "pod_health", "throughput_trend", "summary"].map((n) => ({ name: n, path: `/tools/${n}` })),
    });
  });
}
