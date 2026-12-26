// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import { randomUUID } from "node:crypto";

// Provider-neutral LLM client. The model and provider are configuration
// (LLM_PROVIDER, LLM_BASE_URL, LLM_MODEL); nothing in the agent names one.
// Two wire formats cover the free/local and the hosted options:
//  - "ollama":            POST {base}/api/chat with native `tools`
//  - "openai-compatible": POST {base}/chat/completions with `tools`

export interface ToolSpec { name: string; description: string; parameters: Record<string, unknown> }
export interface ToolCall { id: string; name: string; arguments: Record<string, unknown>; argumentsInvalid?: boolean }

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolSpec[];
  jsonSchema?: Record<string, unknown>;   // ask for a JSON reply matching this schema
  maxOutputTokens?: number;
  signal: AbortSignal;
}
export interface ChatResponse { content: string; toolCalls: ToolCall[]; usage: { promptTokens: number; completionTokens: number } }

export interface LlmClient {
  readonly provider: string;
  readonly model: string;
  chat(req: ChatRequest): Promise<ChatResponse>;
}

async function postJson(url: string, body: unknown, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 200);
    throw new Error(`LLM HTTP ${res.status}: ${text}`);
  }
  return res.json();
}

// ── Ollama ──────────────────────────────────────────────────────────────────
interface OllamaChatResponse {
  message?: { content?: string; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: unknown } }> };
  prompt_eval_count?: number;
  eval_count?: number;
}

export class OllamaClient implements LlmClient {
  readonly provider = "ollama";
  constructor(private readonly baseUrl: string, readonly model: string, private readonly think: boolean) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const messages = req.messages.map((m) => {
      if (m.role === "assistant") {
        return {
          role: "assistant", content: m.content,
          ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) } : {}),
        };
      }
      if (m.role === "tool") return { role: "tool", tool_name: m.name, content: m.content };
      return { role: m.role, content: m.content };
    });
    const body: Record<string, unknown> = {
      model: this.model, messages, stream: false, think: this.think, keep_alive: "30m",
      options: { temperature: 0.2, num_predict: req.maxOutputTokens ?? 800 },
    };
    if (req.tools?.length) body["tools"] = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    if (req.jsonSchema) body["format"] = req.jsonSchema;
    const r = (await postJson(`${this.baseUrl}/api/chat`, body, {}, req.signal)) as OllamaChatResponse;
    const toolCalls: ToolCall[] = (r.message?.tool_calls ?? []).map((c) => {
      const args = c.function?.arguments;
      const ok = args !== null && typeof args === "object" && !Array.isArray(args);
      const call: ToolCall = { id: c.id ?? randomUUID(), name: c.function?.name ?? "", arguments: ok ? (args as Record<string, unknown>) : {} };
      if (!ok && args !== undefined) call.argumentsInvalid = true;
      return call;
    });
    return {
      content: stripThinking(r.message?.content ?? ""),
      toolCalls,
      usage: { promptTokens: r.prompt_eval_count ?? 0, completionTokens: r.eval_count ?? 0 },
    };
  }
}

// ── OpenAI-compatible ───────────────────────────────────────────────────────
interface OpenAiResponse {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export class OpenAiCompatibleClient implements LlmClient {
  readonly provider = "openai-compatible";
  constructor(private readonly baseUrl: string, readonly model: string, private readonly apiKey: string) {}

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const messages = req.messages.map((m) => {
      if (m.role === "assistant") {
        return {
          role: "assistant", content: m.content,
          ...(m.toolCalls?.length
            ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) }
            : {}),
        };
      }
      if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
      return { role: m.role, content: m.content };
    });
    const body: Record<string, unknown> = { model: this.model, messages, temperature: 0.2, max_tokens: req.maxOutputTokens ?? 800 };
    if (req.tools?.length) body["tools"] = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    if (req.jsonSchema) body["response_format"] = { type: "json_schema", json_schema: { name: "ops_report", schema: req.jsonSchema } };
    const headers: Record<string, string> = this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {};
    const r = (await postJson(`${this.baseUrl}/chat/completions`, body, headers, req.signal)) as OpenAiResponse;
    const msg = r.choices?.[0]?.message;
    const toolCalls: ToolCall[] = (msg?.tool_calls ?? []).map((c) => {
      let args: Record<string, unknown> = {};
      let invalid = false;
      try {
        const parsed: unknown = JSON.parse(c.function?.arguments ?? "{}");
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
        else invalid = true;
      } catch {
        invalid = true;
      }
      const call: ToolCall = { id: c.id ?? randomUUID(), name: c.function?.name ?? "", arguments: args };
      if (invalid) call.argumentsInvalid = true;
      return call;
    });
    return {
      content: stripThinking(msg?.content ?? ""),
      toolCalls,
      usage: { promptTokens: r.usage?.prompt_tokens ?? 0, completionTokens: r.usage?.completion_tokens ?? 0 },
    };
  }
}

/** Some models (e.g. qwen3) can emit <think>…</think> blocks in content; never show them as the answer. */
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

export function createLlmClient(cfg: { llmProvider: string; llmBaseUrl: string; llmModel: string; llmApiKey: string; llmThink: boolean }): LlmClient {
  if (cfg.llmProvider === "ollama") return new OllamaClient(cfg.llmBaseUrl, cfg.llmModel, cfg.llmThink);
  if (cfg.llmProvider === "openai-compatible") return new OpenAiCompatibleClient(cfg.llmBaseUrl, cfg.llmModel, cfg.llmApiKey);
  throw new Error(`unknown LLM_PROVIDER "${cfg.llmProvider}" (expected "ollama" or "openai-compatible")`);
}
