// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

// Every tool returns this envelope. The key rule: "no_data" (we asked and the
// answer was empty) is different from "error" (we could not ask). A failed
// check must never be read as a healthy system.

export type ToolStatus = "ok" | "no_data" | "partial" | "error";

export interface ToolResult<D = unknown> {
  tool: string;
  status: ToolStatus;
  checkedAt: string;
  data?: D;
  errors?: string[];
  note?: string;
}

export function result<D>(tool: string, status: ToolStatus, data?: D, errors?: string[], note?: string): ToolResult<D> {
  const r: ToolResult<D> = { tool, status, checkedAt: new Date().toISOString() };
  if (data !== undefined) r.data = data;
  if (errors && errors.length > 0) r.errors = errors;
  if (note) r.note = note;
  return r;
}

/** A short, safe error description (no stack traces, no response bodies). */
export function describeError(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "TimeoutError" || e.name === "AbortError") return "timed out";
    const cause = (e as Error & { cause?: { code?: string } }).cause;
    if (cause?.code) return `${e.message} (${cause.code})`;
    return e.message.slice(0, 200);
  }
  return String(e).slice(0, 200);
}
