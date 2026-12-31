// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { config } from "../../config.js";

export class UpstreamError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "UpstreamError";
  }
}

/** GET a URL and parse JSON, with a hard timeout. Never returns response bodies in errors. */
export async function getJson<T>(url: string, init: { headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<T> {
  const res = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(init.timeoutMs ?? config.upstreamTimeoutMs),
  });
  if (!res.ok) throw new UpstreamError(`HTTP ${res.status} from ${new URL(url).host}`, res.status);
  return (await res.json()) as T;
}

/** Probe an HTTP endpoint; returns status code and, for JSON bodies, a top-level `status` field. */
export async function probe(url: string, timeoutMs = 3000): Promise<{ httpStatus: number; bodyStatus?: string; ms: number }> {
  const started = Date.now();
  const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  let bodyStatus: string | undefined;
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("json")) {
    try {
      const body = (await res.json()) as { status?: unknown };
      if (typeof body.status === "string") bodyStatus = body.status;
    } catch {
      // ignore unparsable body; the HTTP status is what matters
    }
  } else {
    await res.body?.cancel();
  }
  const out: { httpStatus: number; bodyStatus?: string; ms: number } = { httpStatus: res.status, ms: Date.now() - started };
  if (bodyStatus !== undefined) out.bodyStatus = bodyStatus;
  return out;
}
