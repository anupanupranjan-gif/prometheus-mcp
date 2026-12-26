// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import type { ChatRequest, ChatResponse, LlmClient, ToolCall } from "../src/agent/llm.js";

// End to end over real HTTP: agent API → agent loop → MCP client →
// Streamable HTTP → MCP server → tools → fake Prometheus / Loki / Kubernetes.
// Only the model is scripted. The scenario: nexarank-api is down.

let upstream: Server;
let mcp: Server;
let agent: Server;
let agentUrl = "";
const SECRET = "integration-test-secret-integration-test-secret";

function listen(s: Server): Promise<number> {
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)));
}

class ScriptedLlm implements LlmClient {
  readonly provider = "fake";
  readonly model = "scripted";
  toolResults: string[] = [];
  private turn = 0;
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const usage = { promptTokens: 50, completionTokens: 5 };
    for (const m of req.messages) if (m.role === "tool" && !this.toolResults.includes(m.content)) this.toolResults.push(m.content);
    if (req.jsonSchema) {
      return {
        content: JSON.stringify({
          status: "down", what_broke: "nexarank-api has no ready pods", likely_cause: "nexarank-api scaled to zero", confidence: "high",
          evidence: [{ claim: "0 nexarank-api pods", evidence_ids: ["E1"] }, { claim: "search-api warns about enrich timeouts", evidence_ids: ["E2"] }],
          next_step: "Check the nexarank-api Deployment replica count.",
        }), toolCalls: [], usage,
      };
    }
    const script: ToolCall[][] = [
      [{ id: "1", name: "check_health", arguments: { service: "nexarank-api" } }],
      [{ id: "2", name: "query_logs", arguments: { service: "search-api", level: "warn", minutes: 15 } }],
    ];
    const next = script[this.turn++];
    return next ? { content: "", toolCalls: next, usage } : { content: "nexarank-api is down", toolCalls: [], usage };
  }
}
const llm = new ScriptedLlm();

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    res.setHeader("content-type", "application/json");
    if (url.pathname.startsWith("/api/v1/namespaces/default/pods")) {
      if (req.headers.authorization !== "Bearer test-sa-token") { res.statusCode = 401; res.end("{}"); return; }
      res.end(JSON.stringify({ items: [] })); // nexarank-api scaled to zero
      return;
    }
    if (url.pathname === "/loki/api/v1/query_range") {
      const ns = `${Date.now()}000000`;
      res.end(JSON.stringify({ status: "success", data: { resultType: "streams", result: [{
        stream: { pod: "search-api-1" },
        values: [[ns, "2026-12-26T10:00:00.000Z  WARN 1 --- [search-api] [io-8080-exec-1] c.s.NexaRankClient : enrich failed: Connection refused session=abc-123"]],
      }] } }));
      return;
    }
    if (url.pathname === "/health-down") { res.statusCode = 503; res.end(JSON.stringify({ status: "DOWN" })); return; }
    res.statusCode = 404;
    res.end("{}");
  });
  const upPort = await listen(upstream);
  const dir = mkdtempSync(join(tmpdir(), "ops-it-"));
  writeFileSync(join(dir, "token"), "test-sa-token");
  Object.assign(process.env, {
    K8S_API_URL: `http://127.0.0.1:${upPort}`, K8S_TOKEN_PATH: join(dir, "token"),
    LOKI_URL: `http://127.0.0.1:${upPort}`, PROMETHEUS_URL: `http://127.0.0.1:${upPort}/prometheus`,
  });

  const { createMcpApp } = await import("../src/mcp/server.js");
  const { SERVICES } = await import("../src/mcp/catalog.js");
  // Point nexarank-api's health check at the fake upstream instead of cluster DNS.
  const nr = SERVICES.find((s) => s.name === "nexarank-api")!;
  (nr as { healthUrl?: string }).healthUrl = `http://127.0.0.1:${upPort}/health-down`;
  mcp = createServer(createMcpApp());
  const mcpPort = await listen(mcp);

  const { createAgentApp } = await import("../src/agent/server.js");
  const { connectMcp } = await import("../src/agent/mcpTools.js");
  agent = createServer(createAgentApp({
    llm, connectTools: () => connectMcp(`http://127.0.0.1:${mcpPort}/mcp`),
    // Baseline off here: an all-services check would hit real cluster DNS; it is unit-tested in loop.test.ts.
    limits: { maxToolCalls: 8, maxSeconds: 30, maxTokens: 100000, toolTimeoutMs: 5000, baselineHealth: false },
    serviceNames: ["search-api", "nexarank-api"],
    auth: { mode: "jwt", requiredRole: "SUPER_ADMIN", jwtSecret: SECRET, sessionSecret: "integration-session-secret-0123456789abcdef" },
  }));
  agentUrl = `http://127.0.0.1:${await listen(agent)}`;
});

afterAll(() => { agent?.close(); mcp?.close(); upstream?.close(); });

const token = (roles: string[], secret = SECRET) =>
  new SignJWT({ roles, tenantId: "default" }).setProtectedHeader({ alg: "HS256" }).setSubject("ops").setExpirationTime("5m").sign(new TextEncoder().encode(secret));
const ask = (auth?: string) => fetch(`${agentUrl}/agent/ask`, {
  method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
  body: JSON.stringify({ question: "why are there errors in search-api?" }),
});

describe("agent API auth", () => {
  it("accepts the token in X-Ops-Token alongside an ingress Basic header", async () => {
    const res = await fetch(`${agentUrl}/agent/ask`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Basic b3BzOng=", "x-ops-token": await token(["ADMIN"]) },
      body: JSON.stringify({ question: "hi there" }),
    });
    expect(res.status).toBe(403); // token was read and verified; role check refused it
  });
  it("rejects missing, forged and under-privileged tokens", async () => {
    expect((await ask()).status).toBe(401);
    expect((await ask(await token(["SUPER_ADMIN"], "wrong-secret-wrong-secret-wrong-secret!!"))).status).toBe(401);
    expect((await ask(await token(["ADMIN"]))).status).toBe(403);
  });
});

describe("end-to-end investigation over MCP", () => {
  it("finds nexarank-api down, cites evidence and redacts log data", async () => {
    const res = await ask(await token(["SUPER_ADMIN"]));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      report: { status: string; evidence: Array<{ evidenceIds: string[] }>; blastRadius: string };
      evidence: Array<{ id: string; tool: string; status: string; result: { data?: { status?: string; reasons?: string[] } } }>;
      text: string; stoppedBy: string;
    };
    expect(body.stoppedBy).toBe("answer");
    expect(body.evidence.map((e) => `${e.id}:${e.tool}:${e.status}`)).toEqual(["E1:check_health:ok", "E2:query_logs:ok"]);
    expect(body.evidence[0]!.result.data?.status).toBe("down");
    expect(body.evidence[0]!.result.data?.reasons?.join(" ")).toMatch(/no pods found/);
    expect(body.report.status).toBe("down");
    expect(body.report.evidence.flatMap((e) => e.evidenceIds)).toEqual(["E1", "E2"]);
    expect(body.text).toContain("Blast radius: not available yet");
    // The session id in the log line never reaches the model or the response.
    expect(JSON.stringify(body)).not.toContain("abc-123");
    expect(llm.toolResults.join("")).not.toContain("abc-123");
  });
});
