// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)

import type { NextFunction, Request, Response } from "express";
import { jwtVerify } from "jose";

// App-level access check for the agent API. NexaRank issues HS256 access
// tokens (claims: sub, roles[], tenantId). The agent verifies them locally
// with the shared JWT secret, so a running investigation does not depend on
// nexarank-api being up. Only callers holding the required role
// (SUPER_ADMIN by default) may ask questions.

export interface AuthOptions { mode: string; requiredRole: string; jwtSecret: string }

export async function verifyToken(token: string, opts: AuthOptions): Promise<{ sub: string; roles: string[] }> {
  if (!opts.jwtSecret) throw new Error("server has no JWT secret configured");
  const { payload } = await jwtVerify(token, new TextEncoder().encode(opts.jwtSecret), { algorithms: ["HS256"] });
  const roles = Array.isArray(payload["roles"]) ? payload["roles"].filter((r): r is string => typeof r === "string") : [];
  return { sub: typeof payload.sub === "string" ? payload.sub : "", roles };
}

export function authMiddleware(opts: AuthOptions) {
  if (opts.mode !== "jwt" && opts.mode !== "off") throw new Error(`unknown AUTH_MODE "${opts.mode}"`);
  if (opts.mode === "jwt" && !opts.jwtSecret) throw new Error("AUTH_MODE=jwt needs JWT_SECRET");
  return async (req: Request, res: Response, next: NextFunction) => {
    if (opts.mode === "off") { res.locals["user"] = "anonymous"; next(); return; }
    const header = req.get("authorization") ?? "";
    const m = /^Bearer\s+(\S+)$/i.exec(header);
    if (!m?.[1]) { res.status(401).json({ error: "missing bearer token" }); return; }
    try {
      const { sub, roles } = await verifyToken(m[1], opts);
      if (!roles.includes(opts.requiredRole) && !roles.includes(`ROLE_${opts.requiredRole}`)) {
        res.status(403).json({ error: `requires role ${opts.requiredRole}` });
        return;
      }
      res.locals["user"] = sub;
      next();
    } catch {
      res.status(401).json({ error: "invalid or expired token" });
    }
  };
}
