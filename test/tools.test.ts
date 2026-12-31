// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLogql, groupLines, queryLogs, template } from "../src/mcp/tools/logs.js";
import { queriesFor, queryMetrics } from "../src/mcp/tools/metrics.js";
import { checkHealth, checkOne } from "../src/mcp/tools/health.js";
import { findService } from "../src/mcp/catalog.js";
import * as k8s from "../src/mcp/clients/k8s.js";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}
const vector = (v: string | null) => ({ status: "success", data: { resultType: "vector", result: v === null ? [] : [{ metric: {}, value: [0, v] }] } });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("input validation", () => {
  it("rejects unknown services in every tool", async () => {
    expect((await queryMetrics({ service: "evil", metric: "up" })).status).toBe("error");
    expect((await queryLogs({ service: "evil" })).status).toBe("error");
    expect((await checkHealth({ service: "evil" })).status).toBe("error");
  });
  it("escapes user text inside LogQL", () => {
    const q = buildLogql("default/search-api", "spring", "any", 'a"} |= "x');
    expect(q).toBe('{job="default/search-api"} |= "a\\"} |= \\"x"');
  });
  it("only builds allowlisted PromQL", () => {
    expect(queriesFor("elasticsearch", "latency", 5)).toBeUndefined();
    const q = queriesFor("search-api", "error_rate", 5);
    expect(q?.every((x) => x.promql.includes('job="search-api"'))).toBe(true);
  });
});

describe("no data vs failure", () => {
  it("reports no_data for a service Prometheus does not scrape", async () => {
    const r = await queryMetrics({ service: "kafka", metric: "error_rate" });
    expect(r.status).toBe("no_data");
    expect(r.note).toMatch(/no metrics/);
  });
  it("reports no_data when Prometheus returns no series", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(vector(null))));
    expect((await queryMetrics({ service: "search-api", metric: "latency" })).status).toBe("no_data");
  });
  it("reports error, not no_data, when Prometheus is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    const r = await queryMetrics({ service: "search-api", metric: "latency" });
    expect(r.status).toBe("error");
    expect(r.errors?.length).toBeGreaterThan(0);
  });
  it("reports error when Prometheus answers 404 (the old missing-prefix bug)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not found", { status: 404 })));
    expect((await queryMetrics({ service: "nexarank-api", metric: "request_rate" })).status).toBe("error");
  });
  it("computes server error percent", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const q = decodeURIComponent(url);
      return jsonResponse(vector(q.includes('status=~"5..') ? "5" : q.includes('status=~"4..') ? "1" : "50"));
    }));
    const r = await queryMetrics({ service: "search-api", metric: "error_rate" });
    expect(r.status).toBe("ok");
    expect((r.data as { server_error_percent: number }).server_error_percent).toBe(10);
  });
  it("reports Loki failure as error and empty logs as no_data", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    expect((await queryLogs({ service: "search-api" })).status).toBe("error");
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ status: "success", data: { resultType: "streams", result: [] } })));
    expect((await queryLogs({ service: "search-api" })).status).toBe("no_data");
  });
});

describe("timeouts", () => {
  it("turns a hung upstream into an error within the timeout", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_res, rej) => {
      init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "TimeoutError" })));
    })));
    const started = Date.now();
    const r = await queryMetrics({ service: "search-api", metric: "up" });
    expect(r.status).toBe("error");
    expect(r.errors?.[0]).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(8000);
  });
});

describe("health", () => {
  const svc = findService("nexarank-api")!;
  it("is down when no pods exist and the endpoint is unreachable", async () => {
    vi.spyOn(k8s, "listPods").mockResolvedValue([]);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
    const h = await checkOne(svc);
    expect(h.status).toBe("down");
    expect(h.reasons.join(" ")).toMatch(/no pods/);
  });
  it("is degraded on recent restarts", async () => {
    vi.spyOn(k8s, "listPods").mockResolvedValue([{ name: "p", phase: "Running", ready: true, restartsTotal: 3, restartsRecent: 2 }]);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ status: "UP" })));
    expect((await checkOne(svc)).status).toBe("degraded");
  });
  it("is unknown — never healthy — when every check fails", async () => {
    vi.spyOn(k8s, "listPods").mockRejectedValue(new Error("forbidden"));
    const noEndpoint = { ...svc, healthUrl: undefined };
    const h = await checkOne(noEndpoint);
    expect(h.status).toBe("unknown");
  });
  it("is healthy only with ready pods and an UP endpoint", async () => {
    vi.spyOn(k8s, "listPods").mockResolvedValue([{ name: "p", phase: "Running", ready: true, restartsTotal: 0, restartsRecent: 0 }]);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ status: "UP" })));
    expect((await checkOne(svc)).status).toBe("healthy");
  });
});

describe("log grouping", () => {
  it("groups repeated lines and redacts samples", () => {
    const lines = [1, 2, 3].map((i) => ({
      ts: `2026-12-26T10:00:0${i}Z`, pod: "p1",
      line: `2026-12-26T10:00:0${i}.000Z ERROR 1 --- [x] [io-8080-exec-${i}] C : failed for session=abc${i} after ${i * 10}ms`,
    }));
    const g = groupLines(lines, 10);
    expect(g).toHaveLength(1);
    expect(g[0]!.count).toBe(3);
    expect(g[0]!.sample).not.toContain("abc");
    expect(template(lines[0]!.line)).not.toMatch(/\d/);
  });
});
