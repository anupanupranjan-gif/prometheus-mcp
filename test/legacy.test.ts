// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import { registerLegacyRoutes } from "../src/mcp/legacy.js";

// The console's metric-card endpoints, with Prometheus faked at the fetch level.
let server: Server;
let base = "";
const realFetch = globalThis.fetch;
const queries: string[] = [];

beforeAll(async () => {
  const app = express();
  registerLegacyRoutes(app);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());
afterEach(() => { vi.unstubAllGlobals(); queries.length = 0; });

function fakePrometheus(value: (q: string) => string | null) {
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (!u.includes("/api/v1/query")) return realFetch(url, init); // calls to the test server itself
    const q = decodeURIComponent(new URL(u).searchParams.get("query") ?? "");
    queries.push(q);
    const v = value(q);
    const result = v === null ? [] : [{ metric: { pod: "p1", instance: "i1" }, value: [0, v] }];
    return new Response(JSON.stringify({ status: "success", data: { resultType: "vector", result } }), { headers: { "content-type": "application/json" } });
  }));
}

describe("product switch", () => {
  it("defaults to SearchX (search-api, /api/v1/search)", async () => {
    fakePrometheus(() => "1");
    const r = await (await fetch(`${base}/tools/summary`)).json() as { product: string; search_rate: { label: string } };
    expect(r.product).toBe("searchx");
    expect(r.search_rate.label).toBe("Search rate");
    expect(queries.every((q) => q.includes('job="search-api"'))).toBe(true);
    expect(queries.some((q) => q.includes('uri="/api/v1/search"'))).toBe(true);
  });

  it("queries nexarank-api and its enrich endpoint for product=nexarank", async () => {
    fakePrometheus(() => "1");
    const r = await (await fetch(`${base}/tools/summary?product=nexarank`)).json() as { product_name: string; latency: { label: string }; pod_health: { description: string } };
    expect(r.product_name).toBe("NexaRank");
    expect(r.latency.label).toBe("Enrich latency");
    expect(r.pod_health.description).toMatch(/nexarank-api pods/);
    expect(queries.every((q) => q.includes('job="nexarank-api"'))).toBe(true);
    expect(queries.some((q) => q.includes('uri="/api/v1/rules/enrich"'))).toBe(true);
  });

  it("rejects unknown products instead of guessing", async () => {
    const res = await fetch(`${base}/tools/summary?product=evil"}`);
    expect(res.status).toBe(400);
  });

  it("excludes /actuator traffic from the error rate", async () => {
    fakePrometheus((q) => (q.includes("SERVER_ERROR") ? "1" : "10"));
    const r = await (await fetch(`${base}/tools/error_rate?product=nexarank`)).json() as { value: number };
    expect(r.value).toBe(10);
    expect(queries.every((q) => q.includes('uri!~"/actuator.*"'))).toBe(true);
  });

  it("reports unknown, not healthy, when Prometheus is down", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/api/v1/query")) throw new TypeError("fetch failed");
      return realFetch(url, init);
    }));
    const r = await (await fetch(`${base}/tools/summary?product=nexarank`)).json() as { overall_status: string };
    expect(r.overall_status).toBe("unknown");
  });
});
