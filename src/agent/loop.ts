// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import type { ChatMessage, LlmClient, ToolCall, ToolSpec } from "./llm.js";
import { finalizePrompt, REPORT_SCHEMA, systemPrompt } from "./prompt.js";
import { redactDeep, redactText } from "../shared/redact.js";

// The bounded agent loop. The model only chooses which read-only tool to call
// next; code enforces the limits, validates every call, records every step,
// redacts every tool result and builds the final report. Nothing here can
// change the cluster: the only side-effect-capable thing it holds is an MCP
// client whose tools are all read-only.

export interface ToolPort {
  list(): Promise<ToolSpec[]>;
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError: boolean }>;
}

export interface Limits { maxToolCalls: number; maxSeconds: number; maxTokens: number; toolTimeoutMs: number; baselineHealth?: boolean }

export type StepKind = "tool_call" | "tool_rejected" | "model_text" | "limit" | "error";
export interface Step {
  n: number;
  kind: StepKind;
  at: string;
  ms?: number;
  tool?: string;
  args?: Record<string, unknown>;
  evidenceId?: string;
  status?: string;      // tool envelope status: ok | no_data | partial | error
  resultChars?: number; // size of the (redacted) tool result
  by?: "code" | "model"; // who decided to make this call
  summary?: string;     // short human-readable line for the UI
  detail?: string;
}

export interface EvidenceItem { id: string; tool: string; args: Record<string, unknown>; status: string; result: unknown; by: "code" | "model" }

export interface Report {
  status: "healthy" | "degraded" | "down" | "unknown";
  whatBroke: string;
  blastRadius: string;
  likelyCause: string;
  confidence: "high" | "medium" | "low";
  evidence: Array<{ claim: string; evidenceIds: string[] }>;
  nextStep: string;
  notChecked: string[];
  warnings: string[];
}

export interface RunResult {
  question: string;
  report: Report;
  steps: Step[];
  evidence: EvidenceItem[];
  stoppedBy: "answer" | "max_tool_calls" | "max_seconds" | "max_tokens" | "llm_error";
  model: string;
  provider: string;
  ms: number;
  tokens: { prompt: number; completion: number };
}

const MAX_TOOL_RESULT_CHARS = 4000;
const BLAST_RADIUS_UNAVAILABLE = "not available yet (service map arrives in Phase 3)";

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[truncated ${text.length - max} chars]`;
}

function parseEnvelope(text: string): { status: string; parsed: unknown } {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "status" in parsed && typeof (parsed as { status: unknown }).status === "string") {
      return { status: (parsed as { status: string }).status, parsed };
    }
    return { status: "error", parsed };
  } catch {
    // Non-JSON content: the MCP SDK reports input validation failures as text.
    return { status: "error", parsed: { error: text.slice(0, 300) } };
  }
}

function argsKey(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(args, Object.keys(args).sort())}`;
}

/** Validate a tool call against the advertised JSON schema (top-level only; the MCP server validates fully). */
export function validateCall(call: ToolCall, tools: ToolSpec[]): string | undefined {
  if (call.argumentsInvalid) return "arguments were not a JSON object";
  const spec = tools.find((t) => t.name === call.name);
  if (!spec) return `unknown tool "${call.name}"`;
  const props = (spec.parameters["properties"] ?? {}) as Record<string, { enum?: unknown[]; type?: string }>;
  const required = (spec.parameters["required"] ?? []) as string[];
  for (const r of required) if (!(r in call.arguments)) return `missing required argument "${r}"`;
  for (const [k, v] of Object.entries(call.arguments)) {
    const p = props[k];
    if (!p) return `unexpected argument "${k}"`;
    if (p.enum && !p.enum.includes(v)) return `argument "${k}" must be one of ${p.enum.map(String).join(", ")}`;
  }
  return undefined;
}

/** Small models sometimes send "" or null for optional arguments; drop those before validating. */
function cleanArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) if (v !== "" && v !== null && v !== undefined) out[k] = v;
  return out;
}

export async function runAgent(question: string, deps: { llm: LlmClient; tools: ToolPort; limits: Limits; serviceNames: string[] }): Promise<RunResult> {
  const { llm, tools, limits } = deps;
  const started = Date.now();
  const deadline = AbortSignal.timeout(limits.maxSeconds * 1000);
  const steps: Step[] = [];
  const evidence: EvidenceItem[] = [];
  const failedTools: string[] = [];
  const seen = new Map<string, string>(); // argsKey → evidence id (dedupe identical calls)
  let toolCalls = 0;
  let tokens = { prompt: 0, completion: 0 };
  let stoppedBy: RunResult["stoppedBy"] = "answer";
  const step = (s: Omit<Step, "n" | "at">) => steps.push({ n: steps.length + 1, at: new Date().toISOString(), ...s });

  const toolSpecs = await tools.list();
  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt(deps.serviceNames) },
    { role: "user", content: redactText(question) },
  ];

  /** Run one validated tool call, record it as evidence + a step, and return the message for the model. */
  const execute = async (call: ToolCall, by: "code" | "model"): Promise<ChatMessage> => {
    const id = `E${evidence.length + 1}`;
    const t1 = Date.now();
    let text: string;
    try {
      const timeout = AbortSignal.any([deadline, AbortSignal.timeout(limits.toolTimeoutMs)]);
      text = (await tools.call(call.name, call.arguments, timeout)).text;
    } catch (e) {
      text = JSON.stringify({ tool: call.name, status: "error", errors: [e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError") ? "tool timed out" : `tool call failed: ${e instanceof Error ? e.message.slice(0, 200) : String(e)}`] });
    }
    const { status, parsed } = parseEnvelope(text);
    const safe = redactDeep(parsed);
    evidence.push({ id, tool: call.name, args: call.arguments, status, result: safe, by });
    seen.set(argsKey(call.name, call.arguments), id);
    if (status === "error" || status === "partial") failedTools.push(`${id} ${call.name}(${JSON.stringify(call.arguments)}) — ${status === "error" ? "check failed" : "partly failed"}`);
    step({
      kind: "tool_call", ms: Date.now() - t1, tool: call.name, args: call.arguments, evidenceId: id, status, by,
      resultChars: JSON.stringify(safe).length, summary: `${id} ${call.name} → ${status}${by === "code" ? " (run by code)" : ""}`,
    });
    // Tool output goes back as data in a tool message, tagged with its evidence id.
    return { role: "tool", toolCallId: call.id, name: call.name, content: truncate(JSON.stringify({ evidence_id: id, untrusted_tool_output: safe }), MAX_TOOL_RESULT_CHARS) };
  };

  // Baseline: code (not the model) checks every service first, so anything
  // down is always in front of the model and in the evidence. Does not count
  // toward the model's tool call limit.
  if (limits.baselineHealth !== false && toolSpecs.some((t) => t.name === "check_health")) {
    const baseline: ToolCall = { id: "baseline-health", name: "check_health", arguments: {} };
    messages.push({ role: "assistant", content: "", toolCalls: [baseline] });
    messages.push(await execute(baseline, "code"));
  }

  loop: while (true) {
    if (deadline.aborted) { stoppedBy = "max_seconds"; break; }
    if (tokens.prompt + tokens.completion >= limits.maxTokens) { stoppedBy = "max_tokens"; break; }

    let resp;
    const t0 = Date.now();
    try {
      resp = await llm.chat({ messages, tools: toolSpecs, signal: deadline });
    } catch (e) {
      if (deadline.aborted) { stoppedBy = "max_seconds"; break; }
      stoppedBy = "llm_error";
      step({ kind: "error", ms: Date.now() - t0, summary: "model call failed", detail: e instanceof Error ? e.message.slice(0, 200) : String(e) });
      break;
    }
    tokens = { prompt: tokens.prompt + resp.usage.promptTokens, completion: tokens.completion + resp.usage.completionTokens };

    if (resp.toolCalls.length === 0) {
      if (resp.content) step({ kind: "model_text", ms: Date.now() - t0, summary: "model finished investigating", detail: truncate(resp.content, 1000) });
      messages.push({ role: "assistant", content: resp.content });
      break;
    }
    messages.push({ role: "assistant", content: resp.content, toolCalls: resp.toolCalls });

    for (const raw of resp.toolCalls) {
      const call: ToolCall = { ...raw, arguments: cleanArgs(raw.arguments) };
      if (toolCalls >= limits.maxToolCalls) {
        stoppedBy = "max_tool_calls";
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify({ status: "error", errors: ["tool call limit reached"] }) });
        continue;
      }
      const invalid = validateCall(call, toolSpecs);
      if (invalid) {
        step({ kind: "tool_rejected", tool: call.name, args: call.arguments, summary: `rejected: ${invalid}` });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify({ status: "error", errors: [`call rejected: ${invalid}`] }) });
        continue;
      }
      const key = argsKey(call.name, call.arguments);
      const prior = seen.get(key);
      if (prior) {
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: JSON.stringify({ status: "error", errors: [`duplicate call: same result as ${prior}; do not repeat it`] }) });
        continue;
      }
      toolCalls++;
      messages.push(await execute(call, "model"));
      if (deadline.aborted) { stoppedBy = "max_seconds"; break loop; }
    }
    if (stoppedBy === "max_tool_calls") { step({ kind: "limit", summary: `stopped: tool call limit (${limits.maxToolCalls}) reached` }); break; }
  }
  if (stoppedBy === "max_seconds") step({ kind: "limit", summary: `stopped: time limit (${limits.maxSeconds}s) reached` });
  if (stoppedBy === "max_tokens") step({ kind: "limit", summary: `stopped: token limit (${limits.maxTokens}) reached` });

  const report = await finalize(llm, messages, evidence, failedTools, stoppedBy, tokens, (t) => { tokens = t; }, question, deps.serviceNames);
  return {
    question, report, steps, evidence, stoppedBy, model: llm.model, provider: llm.provider,
    ms: Date.now() - started, tokens,
  };
}

/** For each service named in the question, list the evidence kinds the agent never gathered. */
export function unconsulted(question: string, serviceNames: string[], evidence: EvidenceItem[]): string[] {
  const q = question.toLowerCase();
  const named = serviceNames.filter((s) => new RegExp(`(^|[^a-z-])${s.replace(/[-]/g, "\\-")}([^a-z-]|$)`).test(q));
  const out: string[] = [];
  for (const s of named) {
    const used = (tool: string) => evidence.some((e) => e.tool === tool && (e.args["service"] === s || (tool === "check_health" && e.args["service"] === undefined)));
    const missing = [["check_health", "health"], ["query_metrics", "metrics"], ["query_logs", "logs"]].filter(([t]) => !used(t!)).map(([, label]) => label);
    if (missing.length) out.push(`${s}: ${missing.join(", ")} not looked at`);
  }
  return out;
}

export interface HealthFinding { service: string; status: "healthy" | "degraded" | "down" | "unknown"; reasons: string[]; evidenceId: string }

/** Service health facts from successful check_health evidence (all-services or single-service form). */
export function healthFindings(evidence: EvidenceItem[]): { findings: HealthFinding[]; coversAll: boolean; covered: Set<string> } {
  const findings: HealthFinding[] = [];
  const covered = new Set<string>();
  let coversAll = false;
  for (const e of evidence) {
    if (e.tool !== "check_health" || (e.status !== "ok" && e.status !== "partial")) continue;
    const data = (e.result as { data?: Record<string, unknown> } | undefined)?.data;
    if (!data) continue;
    if (typeof data["service"] === "string" && typeof data["status"] === "string") {
      const s = data["service"];
      covered.add(s);
      findings.push({ service: s, status: data["status"] as HealthFinding["status"], reasons: (data["reasons"] as string[] | undefined) ?? [], evidenceId: e.id });
      continue;
    }
    if (e.args["service"] === undefined && e.status === "ok") coversAll = true;
    for (const st of ["healthy", "degraded", "down", "unknown"] as const) {
      for (const item of (data[st] as unknown[] | undefined) ?? []) {
        const service = typeof item === "string" ? item : (item as { service?: string }).service;
        if (!service) continue;
        covered.add(service);
        const reasons = typeof item === "string" ? [] : ((item as { reasons?: string[]; errors?: string[] }).reasons ?? (item as { errors?: string[] }).errors ?? []);
        findings.push({ service, status: st, reasons, evidenceId: e.id });
      }
    }
  }
  return { findings, coversAll, covered };
}

interface RawReport {
  status?: unknown; what_broke?: unknown; likely_cause?: unknown; confidence?: unknown;
  evidence?: Array<{ claim?: unknown; evidence_ids?: unknown }>; next_step?: unknown;
}

async function finalize(
  llm: LlmClient, messages: ChatMessage[], evidence: EvidenceItem[], failedTools: string[],
  stoppedBy: RunResult["stoppedBy"], tokens: { prompt: number; completion: number },
  setTokens: (t: { prompt: number; completion: number }) => void,
  question = "", serviceNames: string[] = [],
): Promise<Report> {
  const warnings: string[] = [];
  // Failed checks block "healthy"; evidence that was simply never gathered is reported, not blocking.
  const notChecked = [...failedTools, ...unconsulted(question, serviceNames, evidence)];
  if (stoppedBy !== "answer") notChecked.push(`investigation stopped early: ${stoppedBy.replace(/_/g, " ")}`);
  if (evidence.length === 0) {
    return {
      status: "unknown", whatBroke: "not determined — no tool was called", blastRadius: BLAST_RADIUS_UNAVAILABLE,
      likelyCause: "unknown", confidence: "low", evidence: [], nextStep: "Ask again, or check the cluster manually.",
      notChecked: notChecked.length ? notChecked : ["no evidence was gathered"], warnings: ["the model answered without calling any tool"],
    };
  }

  let raw: RawReport = {};
  try {
    // Final step has its own short time budget so a slow model still yields a report.
    const resp = await llm.chat({
      messages: [...messages, { role: "user", content: finalizePrompt(evidence.map((e) => e.id)) }],
      jsonSchema: REPORT_SCHEMA as unknown as Record<string, unknown>, maxOutputTokens: 700, signal: AbortSignal.timeout(45_000),
    });
    setTokens({ prompt: tokens.prompt + resp.usage.promptTokens, completion: tokens.completion + resp.usage.completionTokens });
    raw = JSON.parse(resp.content) as RawReport;
  } catch (e) {
    warnings.push(`model did not produce a valid report (${e instanceof Error ? e.message.slice(0, 120) : "error"}); showing evidence only`);
  }

  const validIds = new Set(evidence.map((e) => e.id));
  const claims: Report["evidence"] = [];
  for (const c of Array.isArray(raw.evidence) ? raw.evidence : []) {
    const claim = typeof c.claim === "string" ? c.claim.trim() : "";
    const ids = Array.isArray(c.evidence_ids) ? c.evidence_ids.filter((x): x is string => typeof x === "string") : [];
    const good = ids.filter((id) => validIds.has(id));
    const bad = ids.filter((id) => !validIds.has(id));
    if (!claim) continue;
    if (bad.length) warnings.push(`claim cited unknown evidence ${bad.join(", ")}: "${truncate(claim, 80)}"`);
    if (good.length === 0) { warnings.push(`claim dropped — no valid evidence: "${truncate(claim, 80)}"`); continue; }
    claims.push({ claim, evidenceIds: good });
  }

  const statuses = ["healthy", "degraded", "down", "unknown"] as const;
  let status: Report["status"] = statuses.includes(raw.status as Report["status"]) ? (raw.status as Report["status"]) : "unknown";
  // Code-side guard: "healthy" is only allowed when every check actually ran.
  if (status === "healthy" && failedTools.length > 0) {
    status = "unknown";
    warnings.push("model said healthy but some checks failed; status set to unknown");
  }
  if (status === "healthy" && stoppedBy !== "answer") {
    status = "unknown";
    warnings.push("investigation stopped early; status set to unknown");
  }

  // Code-side guard 2: health evidence must agree with the status, and cover the question.
  const { findings, coversAll, covered } = healthFindings(evidence);
  const broken = findings.filter((f) => f.status === "down" || f.status === "degraded");
  const uniqueBroken = [...new Map(broken.map((f) => [f.service, f])).values()];
  const brokenText = uniqueBroken.map((f) => `${f.service} ${f.status}${f.reasons.length ? ` (${f.reasons.join("; ")})` : ""} [${f.evidenceId}]`).join(", ");
  let whatBrokeOverride: string | undefined;
  if (uniqueBroken.length && (status === "healthy" || status === "unknown")) {
    warnings.push(`model said ${status} but health checks show ${uniqueBroken.map((f) => `${f.service} ${f.status}`).join(", ")}; status set to degraded`);
    status = "degraded";
  }
  if (uniqueBroken.length) {
    // Facts straight from the tool results, so the report never says "nothing broken" over them.
    for (const f of uniqueBroken) {
      if (!claims.some((c) => c.evidenceIds.includes(f.evidenceId) && c.claim.toLowerCase().includes(f.service))) {
        claims.unshift({ claim: `${f.service} is ${f.status}${f.reasons.length ? `: ${f.reasons.join("; ")}` : ""} (from health check)`, evidenceIds: [f.evidenceId] });
      }
    }
    const said = typeof raw.what_broke === "string" ? raw.what_broke.toLowerCase() : "";
    if (!uniqueBroken.some((f) => said.includes(f.service))) whatBrokeOverride = `Health checks report: ${brokenText}`;
  }
  if (status === "healthy") {
    const q = question.toLowerCase();
    const named = serviceNames.filter((s) => q.includes(s));
    const coversQuestion = coversAll || (named.length > 0 && named.every((s) => covered.has(s)));
    if (!coversQuestion) {
      status = "unknown";
      warnings.push("model said healthy but the health checks did not cover the question; status set to unknown");
      notChecked.push(named.length ? `health of ${named.filter((s) => !covered.has(s)).join(", ")}` : "health of all services (only some were checked)");
    }
  }
  const confidences = ["high", "medium", "low"] as const;
  let confidence: Report["confidence"] = confidences.includes(raw.confidence as Report["confidence"]) ? (raw.confidence as Report["confidence"]) : "low";
  if (claims.length === 0 && confidence !== "low") { confidence = "low"; warnings.push("no supported claims; confidence set to low"); }

  const str = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? redactText(v.trim()) : fallback);
  return {
    status,
    whatBroke: whatBrokeOverride ?? str(raw.what_broke, "not determined"),
    blastRadius: BLAST_RADIUS_UNAVAILABLE,
    likelyCause: str(raw.likely_cause, "unknown"),
    confidence,
    evidence: claims.map((c) => ({ claim: redactText(c.claim), evidenceIds: c.evidenceIds })),
    nextStep: str(raw.next_step, "Review the evidence below."),
    notChecked: notChecked.length ? notChecked : ["nothing flagged — every check that ran succeeded"],
    warnings,
  };
}

export function formatReport(r: Report): string {
  const ev = r.evidence.length ? r.evidence.map((e) => `  - ${e.claim} [${e.evidenceIds.join(", ")}]`).join("\n") : "  (none)";
  return [
    `Status:       ${r.status}`,
    `What broke:   ${r.whatBroke}`,
    `Blast radius: ${r.blastRadius}`,
    `Likely cause: ${r.likelyCause} (confidence: ${r.confidence})`,
    `Evidence:\n${ev}`,
    `Next step:    ${r.nextStep}`,
    `Not checked:  ${r.notChecked.join("; ")}`,
    ...(r.warnings.length ? [`Warnings:     ${r.warnings.join("; ")}`] : []),
  ].join("\n");
}
