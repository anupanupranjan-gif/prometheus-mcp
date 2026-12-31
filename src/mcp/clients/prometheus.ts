// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { config } from "../../config.js";
import { getJson, UpstreamError } from "./http.js";

interface PromVector {
  status: string;
  data: { resultType: string; result: Array<{ metric: Record<string, string>; value: [number, string] }> };
}
interface PromMatrix {
  status: string;
  data: { resultType: string; result: Array<{ metric: Record<string, string>; values: Array<[number, string]> }> };
}

export interface Sample { labels: Record<string, string>; value: number }

export async function instantQuery(promql: string): Promise<Sample[]> {
  const url = `${config.prometheusUrl}/api/v1/query?query=${encodeURIComponent(promql)}`;
  const body = await getJson<PromVector>(url);
  if (body.status !== "success") throw new UpstreamError("Prometheus query failed");
  return body.data.result.map((r) => ({ labels: r.metric, value: Number.parseFloat(r.value[1]) }));
}

export async function rangeQuery(promql: string, startSec: number, endSec: number, stepSec: number): Promise<Array<{ ts: number; value: number }>> {
  const url = `${config.prometheusUrl}/api/v1/query_range?query=${encodeURIComponent(promql)}&start=${startSec}&end=${endSec}&step=${stepSec}`;
  const body = await getJson<PromMatrix>(url);
  if (body.status !== "success") throw new UpstreamError("Prometheus range query failed");
  const first = body.data.result[0];
  return first ? first.values.map(([ts, v]) => ({ ts, value: Number.parseFloat(v) })) : [];
}

/** First value of a vector result, or null when Prometheus returned no series. NaN is treated as no data. */
export function firstValue(samples: Sample[]): number | null {
  const v = samples[0]?.value;
  return v === undefined || Number.isNaN(v) ? null : v;
}
