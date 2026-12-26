// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import express, { type Express } from "express";
import { z } from "zod";
import { authMiddleware, identify, issueSession, sameOrigin, sessionCookie, validateAuthOptions, verifyToken, type AuthOptions } from "./auth.js";
import type { LlmClient } from "./llm.js";
import { formatReport, runAgent, type Limits, type ToolPort } from "./loop.js";

// HTTP API used by the observability console. One question at a time per
// pod: a small local model cannot serve parallel investigations anyway.

const AskBody = z.object({ question: z.string().trim().min(3).max(500) });
const SessionBody = z.object({ token: z.string().min(20).max(8192) });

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

  validateAuthOptions(deps.auth);
  const hasRole = (roles: string[]) => roles.includes(deps.auth.requiredRole) || roles.includes(`ROLE_${deps.auth.requiredRole}`);

  // ── Session (one login) ────────────────────────────────────────────────────
  // Exchange a NexaRank access token (from the console's NexaRank login) for an
  // agent session cookie. The NexaRank password never reaches this service.
  app.post("/auth/session", async (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "cross-site request refused" }); return; }
    if (deps.auth.mode === "off") { res.json({ user: "anonymous", expiresAt: null, auth: "off" }); return; }
    const body = SessionBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: "token required" }); return; }
    let v: { sub: string; roles: string[] };
    try { v = await verifyToken(body.data.token, deps.auth); } catch { res.status(401).json({ error: "invalid or expired NexaRank token" }); return; }
    if (!hasRole(v.roles)) {
      console.log(JSON.stringify({ event: "session_refused", user: v.sub, reason: "missing role" }));
      res.status(403).json({ error: `this account does not have the ${deps.auth.requiredRole} role` });
      return;
    }
    const { token, expiresAt } = await issueSession(v.sub, v.roles, deps.auth);
    res.setHeader("Set-Cookie", sessionCookie(token, deps.auth, Math.floor((expiresAt.getTime() - Date.now()) / 1000)));
    console.log(JSON.stringify({ event: "session_started", user: v.sub, expiresAt: expiresAt.toISOString() }));
    res.json({ user: v.sub, expiresAt: expiresAt.toISOString() });
  });

  app.get("/auth/me", async (req, res) => {
    try {
      const id = await identify(req, deps.auth, false);
      res.json({ user: id.sub, expiresAt: id.expiresAt ?? null, auth: deps.auth.mode });
    } catch {
      res.status(401).json({ error: "not logged in" });
    }
  });

  // nginx auth-url target: 2xx lets the request through to the MCP server, 401 blocks it.
  app.get("/auth/check", async (req, res) => {
    try {
      const id = await identify(req, deps.auth, false);
      res.setHeader("X-Auth-User", id.sub);
      res.status(204).end();
    } catch {
      res.status(401).end();
    }
  });

  app.post("/auth/logout", (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "cross-site request refused" }); return; }
    res.setHeader("Set-Cookie", sessionCookie("", deps.auth, 0));
    res.status(204).end();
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
