import { describe, expect, it } from "vitest";
import {
  API_RATE_LIMIT,
  API_QUOTA_LIMITS,
  ANONYMOUS_API_RATE_LIMIT,
  parseApiQuotaUserId,
  SESSION_CHECK_RATE_LIMIT,
  isDedicatedSessionCheckRequest,
} from "../_core/rate-limit-policy";

describe("session rate-limit policy", () => {
  it("recognizes only the standalone read-only auth.me probe", () => {
    expect(isDedicatedSessionCheckRequest("GET", "/api/trpc/auth.me?batch=1&input=x")).toBe(true);
    expect(isDedicatedSessionCheckRequest("GET", "/api/trpc/auth.me/")).toBe(true);
    expect(isDedicatedSessionCheckRequest("POST", "/api/trpc/auth.me")).toBe(false);
  });

  it("keeps mixed tRPC batches and lookalike paths under the general limiter", () => {
    expect(isDedicatedSessionCheckRequest("GET", "/api/trpc/auth.me,notifications.list?batch=1")).toBe(false);
    expect(isDedicatedSessionCheckRequest("GET", "/api/trpc/auth.me.extra")).toBe(false);
    expect(isDedicatedSessionCheckRequest("GET", "/api/trpc/notifications.list")).toBe(false);
  });

  it("retains finite abuse limits for both traffic classes", () => {
    expect(API_RATE_LIMIT).toEqual({ windowMs: 900_000, max: 5000 });
    expect(API_QUOTA_LIMITS).toEqual({ majed: 1000, accounting: 500, others: 3500 });
    expect(ANONYMOUS_API_RATE_LIMIT).toEqual({ windowMs: 900_000, max: 500 });
    expect(SESSION_CHECK_RATE_LIMIT.windowMs).toBe(API_RATE_LIMIT.windowMs);
    expect(SESSION_CHECK_RATE_LIMIT.max).toBeGreaterThan(0);
  });

  it("accepts only an explicit positive numeric ID for the reserved warehouse account", () => {
    expect(parseApiQuotaUserId(undefined)).toBeUndefined();
    expect(parseApiQuotaUserId("")).toBeUndefined();
    expect(parseApiQuotaUserId("101")).toBe(101);
    for (const value of ["0", "-1", "1.5", "1e3", "MAJID", "101x", " 101 ", "9007199254740992"]) {
      expect(() => parseApiQuotaUserId(value)).toThrow();
    }
  });
});
