// Copyright (c) 2026 Anup Ranjan. Licensed under Apache 2.0 (https://www.apache.org/licenses/LICENSE-2.0)
import { describe, expect, it } from "vitest";
import { redactDeep, redactText } from "../src/shared/redact.js";

describe("redaction", () => {
  it("removes JWTs", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiIsInJvbGVzIjpbIkFETUlOIl19.abcdefghijklmnopqrstuvwxyz012345";
    expect(redactText(`token ${jwt} end`)).not.toContain("eyJ");
  });
  it("removes bearer tokens and authorization headers", () => {
    expect(redactText("Authorization: Bearer abc.def-123456789xyz")).toBe("Authorization: Bearer [REDACTED]");
    expect(redactText("sent bearer abcdefghijklmnop1234")).toBe("sent Bearer [REDACTED]");
  });
  it("removes key=value secrets in several shapes", () => {
    const out = redactText(`X-Api-Key=s3cr3tvalue password: hunter22 "apiKey":"k-123" client_secret=zzz token=abc`);
    for (const secret of ["s3cr3tvalue", "hunter22", "k-123", "zzz", "abc"]) expect(out).not.toContain(secret);
  });
  it("removes emails, session ids and UUIDs", () => {
    const out = redactText("user jane.doe@example.com session=xyz-77 sid 0b9c6a7e-1d2f-4e3a-9b8c-7d6e5f4a3b2c");
    expect(out).not.toContain("jane.doe@example.com");
    expect(out).not.toContain("xyz-77");
    expect(out).not.toContain("0b9c6a7e");
  });
  it("keeps ordinary operational text", () => {
    const line = "Search [hybrid] query='boots' results=8 took=6105ms nexarank_rules=0";
    expect(redactText(line)).toBe(line);
  });
  it("redacts nested values but keeps keys", () => {
    const out = redactDeep({ a: ["mail me@x.io"], b: { password: "password=abc123" }, n: 5 });
    expect(out).toEqual({ a: ["mail [REDACTED_EMAIL]"], b: { password: "password=[REDACTED]" }, n: 5 });
  });
});
