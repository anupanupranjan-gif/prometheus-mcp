// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SignJWT } from "jose";
import { createAgentApp } from "../src/agent/server.js";
import { issueSession, validateAuthOptions, type AuthOptions } from "../src/agent/auth.js";
import type { LlmClient } from "../src/agent/llm.js";

// One-login session: NexaRank token → agent session cookie → cookie on every call.
const NEXARANK_SECRET = "nexarank-test-secret-nexarank-test-secret!!";
const SESSION_SECRET = "agent-session-secret-agent-session-secret!!";
const AUTH: AuthOptions = { mode: "jwt", requiredRole: "SUPER_ADMIN", jwtSecret: NEXARANK_SECRET, sessionSecret: SESSION_SECRET, sessionHours: 8 };

const llm: LlmClient = {
  provider: "fake", model: "fake",
  chat: async (req) => req.jsonSchema
    ? { content: JSON.stringify({ status: "unknown", what_broke: "n/a", likely_cause: "unknown", confidence: "low", evidence: [], next_step: "n/a" }), toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } }
    : { content: "done", toolCalls: [], usage: { promptTokens: 1, completionTokens: 1 } },
};
const tools = async () => ({ list: async () => [], call: async () => ({ text: "{}", isError: false }), close: async () => undefined });

let server: Server;
let base = "";
let host = "";
beforeAll(async () => {
  server = createServer(createAgentApp({ llm, connectTools: tools, limits: { maxToolCalls: 2, maxSeconds: 10, maxTokens: 1000, toolTimeoutMs: 1000, baselineHealth: false }, serviceNames: [], auth: AUTH }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
});
afterAll(() => server.close());

const nexarankToken = (roles: string[], secret = NEXARANK_SECRET, exp = "5m") =>
  new SignJWT({ roles, tenantId: "default" }).setProtectedHeader({ alg: "HS256" }).setSubject("opsadmin").setExpirationTime(exp).sign(new TextEncoder().encode(secret));

async function login(roles = ["SUPER_ADMIN"]): Promise<{ res: Response; cookie: string }> {
  const res = await fetch(`${base}/auth/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: await nexarankToken(roles) }) });
  return { res, cookie: (res.headers.get("set-cookie") ?? "").split(";")[0]! };
}
const ask = (headers: Record<string, string>) =>
  fetch(`${base}/agent/ask`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ question: "is search healthy?" }) });

describe("session exchange", () => {
  it("issues an 8-hour HttpOnly, SameSite=Strict cookie for a SUPER_ADMIN token", async () => {
    const { res } = await login();
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toMatch(/^ops_session=/);
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    expect(setCookie).toMatch(/Path=\//);
    const maxAge = Number(/Max-Age=(\d+)/.exec(setCookie)?.[1]);
    expect(maxAge).toBeGreaterThan(8 * 3600 - 10);
    expect(maxAge).toBeLessThanOrEqual(8 * 3600);
    const body = await res.json() as { user: string; expiresAt: string };
    expect(body.user).toBe("opsadmin");
  });
  it("refuses accounts without the role, forged tokens and cross-site requests", async () => {
    expect((await login(["ADMIN"])).res.status).toBe(403);
    const forged = await fetch(`${base}/auth/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: await nexarankToken(["SUPER_ADMIN"], "x".repeat(40)) }) });
    expect(forged.status).toBe(401);
    const cross = await fetch(`${base}/auth/session`, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: JSON.stringify({ token: await nexarankToken(["SUPER_ADMIN"]) }) });
    expect(cross.status).toBe(403);
  });
});

describe("using the session", () => {
  it("lets the cookie through /auth/check (nginx) and /agent/ask, and reports who is logged in", async () => {
    const { cookie } = await login();
    expect((await fetch(`${base}/auth/check`, { headers: { cookie } })).status).toBe(204);
    expect((await ask({ cookie })).status).toBe(200);
    const me = await (await fetch(`${base}/auth/me`, { headers: { cookie } })).json() as { user: string; expiresAt: string };
    expect(me.user).toBe("opsadmin");
    expect(Date.parse(me.expiresAt) - Date.now()).toBeGreaterThan(7.9 * 3600_000);
  });
  it("keeps working after the NexaRank token would have expired (no NexaRank call needed)", async () => {
    // A session issued now is checked locally with the agent's own secret only.
    const { token } = await issueSession("opsadmin", ["SUPER_ADMIN"], AUTH);
    expect((await fetch(`${base}/auth/check`, { headers: { cookie: `ops_session=${token}` } })).status).toBe(204);
  });
  it("blocks missing, tampered, wrongly-signed and expired sessions", async () => {
    expect((await fetch(`${base}/auth/check`)).status).toBe(401);
    const { cookie } = await login();
    expect((await fetch(`${base}/auth/check`, { headers: { cookie: cookie.slice(0, -3) + "abc" } })).status).toBe(401);
    // A NexaRank token is not a session, even though it is a valid JWT.
    expect((await fetch(`${base}/auth/check`, { headers: { cookie: `ops_session=${await nexarankToken(["SUPER_ADMIN"])}` } })).status).toBe(401);
    const expired = await issueSession("opsadmin", ["SUPER_ADMIN"], { ...AUTH, sessionHours: -1 });
    expect((await fetch(`${base}/auth/check`, { headers: { cookie: `ops_session=${expired.token}` } })).status).toBe(401);
    expect((await ask({})).status).toBe(401);
  });
  it("refuses a cross-site POST that carries the cookie", async () => {
    const { cookie } = await login();
    expect((await ask({ cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await ask({ cookie, origin: `http://${host}` })).status).toBe(200);
  });
  it("still accepts a NexaRank token header for scripted use", async () => {
    expect((await ask({ "x-ops-token": await nexarankToken(["SUPER_ADMIN"]) })).status).toBe(200);
  });
  it("logout clears the cookie", async () => {
    const res = await fetch(`${base}/auth/logout`, { method: "POST" });
    expect(res.status).toBe(204);
    expect(res.headers.get("set-cookie")).toMatch(/ops_session=;.*Max-Age=0/);
  });
});

describe("configuration checks", () => {
  it("requires a separate, long session secret", () => {
    expect(() => validateAuthOptions({ ...AUTH, sessionSecret: undefined })).toThrow(/OPS_SESSION_SECRET/);
    expect(() => validateAuthOptions({ ...AUTH, sessionSecret: "short" })).toThrow(/at least 32/);
    expect(() => validateAuthOptions({ ...AUTH, sessionSecret: NEXARANK_SECRET })).toThrow(/must differ/);
  });
});
