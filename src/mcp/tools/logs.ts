// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { findService, type LogFormat } from "../catalog.js";
import { logqlString, queryRange, type LogLine } from "../clients/loki.js";
import { redactText } from "../../shared/redact.js";
import { describeError, result, type ToolResult } from "../../shared/result.js";

// Loki has no `level` label in this cluster, so level is filtered from the
// line text: Spring Boot lines look like "2026-12-26T16:12:41.658Z  INFO 1 --- [...]".
// Repeated lines are grouped into templates so the model sees counts, not floods.

export const LEVELS = ["error", "warn", "any"] as const;
export type Level = (typeof LEVELS)[number];

const FETCH_LIMIT = 500;
const SAMPLE_CHARS = 300;

export function buildLogql(lokiJob: string, format: LogFormat, level: Level, contains?: string): string {
  let q = `{job=${logqlString(lokiJob)}}`;
  if (level !== "any") {
    if (format === "spring") q += level === "error" ? " |~ `^\\S+\\s+ERROR\\s`" : " |~ `^\\S+\\s+(ERROR|WARN)\\s`";
    else q += level === "error" ? " |~ `(?i)(error|exception|fatal|panic)`" : " |~ `(?i)(warn|error|exception|fatal|panic)`";
  }
  if (contains) q += ` |= ${logqlString(contains)}`;
  return q;
}

/** Turn a log line into a grouping key: drop timestamps, numbers, ids and quoted values. */
export function template(line: string): string {
  return line
    .replace(/^\S*\d{4}-\d{2}-\d{2}[T ][\d:.,]+Z?\s*/, "")
    .replace(/\[[^\]]*exec-\d+\]/g, "[thread]")
    .replace(/'[^']*'/g, "'<text>'")
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, "<id>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export interface LogGroup { count: number; firstSeen: string; lastSeen: string; pods: string[]; template: string; sample: string }

export function groupLines(lines: LogLine[], maxGroups: number): LogGroup[] {
  const groups = new Map<string, LogGroup>();
  for (const l of lines) {
    const key = template(l.line);
    const g = groups.get(key);
    if (g) {
      g.count++;
      if (l.ts < g.firstSeen) g.firstSeen = l.ts;
      if (l.ts > g.lastSeen) g.lastSeen = l.ts;
      if (l.pod && !g.pods.includes(l.pod)) g.pods.push(l.pod);
    } else {
      groups.set(key, {
        count: 1, firstSeen: l.ts, lastSeen: l.ts, pods: l.pod ? [l.pod] : [], template: key,
        sample: redactText(l.line).slice(0, SAMPLE_CHARS),
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, maxGroups);
}

export async function queryLogs(input: {
  service: string; minutes?: number | undefined; level?: Level | undefined; contains?: string | undefined; maxGroups?: number | undefined;
}): Promise<ToolResult> {
  const svc = findService(input.service);
  if (!svc) return result("query_logs", "error", undefined, [`unknown service "${input.service}"`]);
  if (!svc.lokiJob) return result("query_logs", "no_data", { service: svc.name }, undefined, `${svc.name} runs outside the cluster; its logs are not in Loki`);
  const minutes = Math.min(60, Math.max(1, Math.round(input.minutes ?? 15)));
  const level: Level = input.level ?? "error";
  const maxGroups = Math.min(20, Math.max(1, Math.round(input.maxGroups ?? 10)));
  const contains = input.contains?.trim() || undefined;
  const logql = buildLogql(svc.lokiJob, svc.logFormat, level, contains);
  try {
    const lines = await queryRange(logql, minutes, FETCH_LIMIT);
    const data = {
      service: svc.name, windowMinutes: minutes, level, contains: contains ?? null,
      totalLines: lines.length, truncated: lines.length >= FETCH_LIMIT,
      groups: groupLines(lines, maxGroups),
      logql,
    };
    if (lines.length === 0) return result("query_logs", "no_data", data, undefined, `no ${level === "any" ? "" : level + " "}log lines in the last ${minutes} min`);
    return result("query_logs", "ok", data);
  } catch (e) {
    return result("query_logs", "error", { service: svc.name, logql }, [`Loki query failed: ${describeError(e)}`]);
  }
}
