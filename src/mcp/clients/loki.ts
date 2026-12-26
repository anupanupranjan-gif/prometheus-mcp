// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { config } from "../../config.js";
import { getJson, UpstreamError } from "./http.js";

interface LokiStreams {
  status: string;
  data: { resultType: string; result: Array<{ stream: Record<string, string>; values: Array<[string, string]> }> };
}

export interface LogLine { ts: string; pod: string; line: string }

/** Escape a value for use inside a LogQL double-quoted string literal. */
export function logqlString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export async function queryRange(logql: string, minutes: number, limit: number): Promise<LogLine[]> {
  const endNs = BigInt(Date.now()) * 1_000_000n;
  const startNs = endNs - BigInt(minutes) * 60n * 1_000_000_000n;
  const url =
    `${config.lokiUrl}/loki/api/v1/query_range?query=${encodeURIComponent(logql)}` +
    `&start=${startNs}&end=${endNs}&limit=${limit}&direction=backward`;
  const body = await getJson<LokiStreams>(url);
  if (body.status !== "success") throw new UpstreamError("Loki query failed");
  const lines: LogLine[] = [];
  for (const s of body.data.result) {
    for (const [ns, line] of s.values) {
      lines.push({ ts: new Date(Number(BigInt(ns) / 1_000_000n)).toISOString(), pod: s.stream["pod"] ?? "", line });
    }
  }
  lines.sort((a, b) => (a.ts < b.ts ? 1 : -1));
  return lines.slice(0, limit);
}
