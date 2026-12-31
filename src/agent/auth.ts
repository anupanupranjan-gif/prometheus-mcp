// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import type { NextFunction, Request, Response } from "express";
import { jwtVerify, SignJWT } from "jose";

// Access to the Ops Agent and its tools.
//
// One login: the console logs in to NexaRank (the password never reaches the
// agent), then hands the agent the short-lived NexaRank access token once.
// The agent checks it carries the required role (SUPER_ADMIN) and issues its
// OWN session cookie, signed with a separate secret. From then on nothing
// depends on nexarank-api until the session expires — so the ops console keeps
// working during a NexaRank outage, which is when it is needed most.
//
// nginx asks GET /auth/check (auth-url) before letting a request through to the
// MCP server, so the same cookie protects /mcp and /prometheus-mcp.
//
// A NexaRank token in X-Ops-Token (or Authorization: Bearer) is still accepted
// on /agent/ask for scripted use.

export const SESSION_COOKIE = "ops_session";
const SESSION_ISSUER = "ops-agent";
const SESSION_AUDIENCE = "ops-console";

export interface AuthOptions {
  mode: string;                // "jwt" (default) | "off" (local development only)
  requiredRole: string;
  jwtSecret: string;           // NexaRank's HS256 secret, to verify its access tokens
  sessionSecret?: string;      // the agent's own secret for session cookies
  sessionHours?: number;
  cookieSecure?: boolean;      // set Secure on the cookie (needs HTTPS, or localhost)
}

export interface Identity { sub: string; roles: string[]; via: "session" | "token" | "off"; expiresAt?: string }

const enc = (s: string) => new TextEncoder().encode(s);

function hasRole(roles: string[], required: string): boolean {
  return roles.includes(required) || roles.includes(`ROLE_${required}`);
}

export async function verifyToken(token: string, opts: AuthOptions): Promise<{ sub: string; roles: string[] }> {
  if (!opts.jwtSecret) throw new Error("server has no JWT secret configured");
  const { payload } = await jwtVerify(token, enc(opts.jwtSecret), { algorithms: ["HS256"] });
  const roles = Array.isArray(payload["roles"]) ? payload["roles"].filter((r): r is string => typeof r === "string") : [];
  return { sub: typeof payload.sub === "string" ? payload.sub : "", roles };
}

export async function issueSession(sub: string, roles: string[], opts: AuthOptions): Promise<{ token: string; expiresAt: Date }> {
  if (!opts.sessionSecret) throw new Error("server has no session secret configured");
  const hours = opts.sessionHours ?? 8;
  const expiresAt = new Date(Date.now() + hours * 3_600_000);
  const token = await new SignJWT({ roles })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(sub).setIssuer(SESSION_ISSUER).setAudience(SESSION_AUDIENCE)
    .setIssuedAt().setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .sign(enc(opts.sessionSecret));
  return { token, expiresAt };
}

export async function verifySession(token: string, opts: AuthOptions): Promise<Identity> {
  if (!opts.sessionSecret) throw new Error("server has no session secret configured");
  const { payload } = await jwtVerify(token, enc(opts.sessionSecret), { algorithms: ["HS256"], issuer: SESSION_ISSUER, audience: SESSION_AUDIENCE });
  const roles = Array.isArray(payload["roles"]) ? payload["roles"].filter((r): r is string => typeof r === "string") : [];
  const out: Identity = { sub: typeof payload.sub === "string" ? payload.sub : "", roles, via: "session" };
  if (typeof payload.exp === "number") out.expiresAt = new Date(payload.exp * 1000).toISOString();
  return out;
}

export function readCookie(req: Request, name: string): string | undefined {
  for (const part of (req.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export function sessionCookie(value: string, opts: AuthOptions, maxAgeSec: number): string {
  return [
    `${SESSION_COOKIE}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeSec}`,
    ...(opts.cookieSecure ? ["Secure"] : []),
  ].join("; ");
}

/** Who is calling: a valid session cookie, else a NexaRank token header. Throws with an HTTP status on failure. */
export async function identify(req: Request, opts: AuthOptions, allowToken: boolean): Promise<Identity> {
  if (opts.mode === "off") return { sub: "anonymous", roles: [], via: "off" };
  const cookie = readCookie(req, SESSION_COOKIE);
  if (cookie) {
    try {
      const id = await verifySession(cookie, opts);
      if (hasRole(id.roles, opts.requiredRole)) return id;
    } catch {
      // fall through to the token, or fail below
    }
  }
  if (allowToken) {
    const token = req.get("x-ops-token")?.trim() || /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    if (token) {
      let v: { sub: string; roles: string[] };
      try { v = await verifyToken(token, opts); } catch { throw Object.assign(new Error("invalid or expired token"), { status: 401 }); }
      if (!hasRole(v.roles, opts.requiredRole)) throw Object.assign(new Error(`requires role ${opts.requiredRole}`), { status: 403 });
      return { ...v, via: "token" };
    }
  }
  throw Object.assign(new Error("not logged in"), { status: 401 });
}

/**
 * Cookie-authenticated POSTs must come from this site. SameSite=Strict already
 * stops other sites sending the cookie; this is a second check.
 */
export function sameOrigin(req: Request): boolean {
  const origin = req.get("origin");
  if (!origin) return true; // non-browser clients (curl, the console's same-origin fetch on some browsers)
  try { return new URL(origin).host === req.get("host"); } catch { return false; }
}

export function validateAuthOptions(opts: AuthOptions): void {
  if (opts.mode !== "jwt" && opts.mode !== "off") throw new Error(`unknown AUTH_MODE "${opts.mode}"`);
  if (opts.mode === "jwt" && !opts.jwtSecret) throw new Error("AUTH_MODE=jwt needs JWT_SECRET");
  if (opts.mode === "jwt" && (!opts.sessionSecret || opts.sessionSecret.length < 32)) throw new Error("AUTH_MODE=jwt needs OPS_SESSION_SECRET (at least 32 characters)");
  if (opts.sessionSecret && opts.sessionSecret === opts.jwtSecret) throw new Error("OPS_SESSION_SECRET must differ from JWT_SECRET");
}

export function authMiddleware(opts: AuthOptions, allowToken = true) {
  validateAuthOptions(opts);
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = await identify(req, opts, allowToken);
      if (id.via === "session" && req.method !== "GET" && !sameOrigin(req)) { res.status(403).json({ error: "cross-site request refused" }); return; }
      res.locals["user"] = id.sub;
      res.locals["identity"] = id;
      next();
    } catch (e) {
      const status = (e as { status?: number }).status ?? 401;
      res.status(status).json({ error: e instanceof Error ? e.message : "not authorized" });
    }
  };
}
