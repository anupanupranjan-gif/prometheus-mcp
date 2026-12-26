// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import express, { type Express } from "express";
import { z } from "zod";
import { authMiddleware, type AuthOptions } from "./auth.js";
import type { LlmClient } from "./llm.js";
import { formatReport, runAgent, type Limits, type ToolPort } from "./loop.js";

// HTTP API used by the observability console. One question at a time per
// pod: a small local model cannot serve parallel investigations anyway.

const AskBody = z.object({ question: z.string().trim().min(3).max(500) });

export interface AgentDeps {
  llm: LlmClient;
  connectTools: () => Promise<ToolPort & { close(): Promise<void> }>;
  limits: Limits;
  serviceNames: string[];
  auth: AuthOptions;
}

export function createAgentApp(deps: AgentDeps): Express {
  const app = express();
  app.use(express.json({ limit: "16kb" }));
  let busy = false;

  app.get("/health", (_req, res) => { res.json({ status: "ok" }); });
  app.get("/agent/info", (_req, res) => {
    res.json({ provider: deps.llm.provider, model: deps.llm.model, limits: deps.limits, auth: deps.auth.mode, readOnly: true });
  });

  app.post("/agent/ask", authMiddleware(deps.auth), async (req, res) => {
    const parsed = AskBody.safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "question must be 3-500 characters" }); return; }
    if (busy) { res.status(429).json({ error: "an investigation is already running; try again shortly" }); return; }
    busy = true;
    let tools: (ToolPort & { close(): Promise<void> }) | undefined;
    try {
      tools = await deps.connectTools();
      const result = await runAgent(parsed.data.question, { llm: deps.llm, tools, limits: deps.limits, serviceNames: deps.serviceNames });
      console.log(JSON.stringify({
        event: "investigation", user: res.locals["user"], stoppedBy: result.stoppedBy, status: result.report.status,
        toolCalls: result.evidence.length, ms: result.ms, tokens: result.tokens,
        whatBroke: result.report.whatBroke.slice(0, 200),
        steps: result.steps.map((st) => ({ n: st.n, kind: st.kind, tool: st.tool, args: st.args, status: st.status, by: st.by, ms: st.ms, ev: st.evidenceId })),
        warnings: result.report.warnings,
      }));
      res.json({ ...result, text: formatReport(result.report) });
    } catch (e) {
      const msg = e instanceof Error ? e.message.slice(0, 200) : "agent failed";
      console.log(JSON.stringify({ event: "investigation_failed", error: msg }));
      res.status(502).json({ error: `investigation failed: ${msg}` });
    } finally {
      busy = false;
      await tools?.close().catch(() => undefined);
    }
  });
  return app;
}
