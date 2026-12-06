import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT } from "jose";

const f = vi.hoisted(() => ({ lookup: vi.fn(), upsert: vi.fn() }));
vi.mock("../_core/env", () => ({
  ENV: {
    cookieSecret: "isolated-request-auth-memo-secret-only-for-tests",
    appId: "isolated",
    oAuthServerUrl: "https://invalid.example",
  },
}));
vi.mock("../_core/db", () => ({ getUserByOpenId: f.lookup, upsertUser: f.upsert }));
import { sdk, isSessionAuthenticationError, SessionAuthenticationError } from "../_core/sdk";

const user = {
  id: 17,
  openId: "isolated-warehouse-user",
  username: "MAJID",
  name: "Isolated warehouse user",
  role: "warehouse",
  isActive: 1,
};
const request = (value?: string): any => ({
  headers: value === undefined ? {} : { cookie: `app_session_id=${value}` },
});
const token = (expiresInMs?: number) => sdk.createSessionToken(user.openId, {
  name: user.name,
  ...(expiresInMs === undefined ? {} : { expiresInMs }),
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-06T08:00:00Z"));
  f.lookup.mockReset().mockResolvedValue(user);
  f.upsert.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("request-scoped session verification and authentication", () => {
  it("verifies a request's JWT once before quota classification without reading a user", async () => {
    const req = request(await token());
    const verify = vi.spyOn(sdk, "verifySession");
    const first = sdk.verifyRequestSession(req);
    const second = sdk.verifyRequestSession(req);
    expect(second).toBe(first);
    await expect(first).resolves.toMatchObject({ openId: user.openId });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(f.lookup).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
  });

  it("shares preverification and one user lookup between concurrent quota and route guards", async () => {
    const req = request(await token());
    const verify = vi.spyOn(sdk, "verifySession");
    const session = sdk.verifyRequestSession(req);
    const users = await Promise.all([
      sdk.authenticateRequest(req),
      sdk.authenticateRequest(req),
      sdk.authenticateRequest(req),
    ]);
    await expect(session).resolves.toMatchObject({ openId: user.openId });
    expect(users).toEqual([user, user, user]);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(f.lookup).toHaveBeenCalledTimes(1);
    expect(f.lookup).toHaveBeenCalledWith(user.openId);
    expect(f.upsert).not.toHaveBeenCalled();
  });

  it("does not share a verified user or session between distinct requests with the same cookie", async () => {
    const value = await token();
    const verify = vi.spyOn(sdk, "verifySession");
    const first = request(value), second = request(value);
    await expect(Promise.all([
      sdk.authenticateRequest(first), sdk.authenticateRequest(second),
    ])).resolves.toEqual([user, user]);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(f.lookup).toHaveBeenCalledTimes(2);
  });

  it("reads role changes on the next request rather than caching across requests", async () => {
    const value = await token();
    await expect(sdk.authenticateRequest(request(value))).resolves.toMatchObject({ role: "warehouse" });
    f.lookup.mockResolvedValue({ ...user, role: "accountant" });
    await expect(sdk.authenticateRequest(request(value))).resolves.toMatchObject({ role: "accountant" });
    expect(f.lookup).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, "not-a-signed-session"])("memoizes a missing or invalid session (%s) without a DB lookup", async value => {
    const req = request(value);
    const verify = vi.spyOn(sdk, "verifySession");
    await expect(sdk.verifyRequestSession(req)).resolves.toBeNull();
    await expect(sdk.verifyRequestSession(req)).resolves.toBeNull();
    const results = await Promise.allSettled([
      sdk.authenticateRequest(req), sdk.authenticateRequest(req),
    ]);
    for (const result of results) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") expect(result.reason).toBeInstanceOf(SessionAuthenticationError);
    }
    expect(verify).toHaveBeenCalledTimes(1);
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it("rejects a forged cookie even when body and headers claim another user's identity", async () => {
    const forged = await new SignJWT({ openId: user.openId, appId: "isolated", name: user.name })
      .setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h")
      .sign(new TextEncoder().encode("a-different-isolated-test-secret"));
    const req = request(forged);
    req.body = { userId: user.id, role: "warehouse", username: "MAJID" };
    req.headers["x-user-id"] = String(user.id);
    req.headers["x-role"] = "warehouse";
    await expect(sdk.verifyRequestSession(req)).resolves.toBeNull();
    await expect(sdk.authenticateRequest(req)).rejects.toBeInstanceOf(SessionAuthenticationError);
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it.each(["warehouse", "accountant"])("preserves inactive %s rejection and memoizes the rejection per request", async role => {
    const req = request(await token());
    f.lookup.mockResolvedValue({ ...user, role, isActive: 0 });
    const results = await Promise.allSettled([
      sdk.authenticateRequest(req), sdk.authenticateRequest(req),
    ]);
    expect(results[0].status).toBe("rejected");
    expect(results[1].status).toBe("rejected");
    if (results[0].status === "rejected" && results[1].status === "rejected") {
      expect(results[0].reason).toBe(results[1].reason);
      expect(results[0].reason).toBeInstanceOf(SessionAuthenticationError);
      expect(results[0].reason.message).toBe("Account disabled");
    }
    expect(f.lookup).toHaveBeenCalledTimes(1);
  });

  it("preserves DB dependency failures and does not hammer the DB on repeated guards", async () => {
    const req = request(await token());
    const unavailable = new Error("isolated DB dependency unavailable");
    f.lookup.mockRejectedValue(unavailable);
    await expect(sdk.authenticateRequest(req)).rejects.toBe(unavailable);
    await expect(sdk.authenticateRequest(req)).rejects.toBe(unavailable);
    expect(isSessionAuthenticationError(unavailable)).toBe(false);
    expect(f.lookup).toHaveBeenCalledTimes(1);
    f.lookup.mockResolvedValue(user);
    await expect(sdk.authenticateRequest(request(req.headers.cookie.split("=")[1]))).resolves.toEqual(user);
    expect(f.lookup).toHaveBeenCalledTimes(2);
  });

  it("memoizes an unexpected session-verification rejection without reclassifying it as invalid login", async () => {
    const req = request("isolated-value");
    const unavailable = new Error("isolated verification dependency failure");
    const verify = vi.spyOn(sdk, "verifySession").mockRejectedValue(unavailable);
    await expect(sdk.verifyRequestSession(req)).rejects.toBe(unavailable);
    await expect(sdk.verifyRequestSession(req)).rejects.toBe(unavailable);
    await expect(sdk.authenticateRequest(req)).rejects.toBe(unavailable);
    await expect(sdk.authenticateRequest(req)).rejects.toBe(unavailable);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it("retains OAuth synchronization once per request when a verified session has no local user", async () => {
    const value = await token(), req = request(value);
    f.lookup.mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(user);
    const oauth = vi.spyOn(sdk, "getUserInfoWithJwt").mockResolvedValue({
      openId: user.openId, name: user.name, email: null, loginMethod: "email",
    } as any);
    await expect(Promise.all([
      sdk.authenticateRequest(req), sdk.authenticateRequest(req),
    ])).resolves.toEqual([user, user]);
    expect(oauth).toHaveBeenCalledTimes(1);
    expect(oauth).toHaveBeenCalledWith(value);
    expect(f.upsert).toHaveBeenCalledTimes(1);
    expect(f.upsert).toHaveBeenCalledWith(expect.objectContaining({
      openId: user.openId, lastSignedIn: new Date("2026-12-06T08:00:00Z"),
    }));
    expect(f.lookup).toHaveBeenCalledTimes(2);
  });

  it("preserves OAuth dependency failures and caches their original rejection", async () => {
    const req = request(await token());
    const unavailable = new Error("isolated OAuth dependency unavailable");
    f.lookup.mockResolvedValue(null);
    const oauth = vi.spyOn(sdk, "getUserInfoWithJwt").mockRejectedValue(unavailable);
    await expect(sdk.authenticateRequest(req)).rejects.toBe(unavailable);
    await expect(sdk.authenticateRequest(req)).rejects.toBe(unavailable);
    expect(oauth).toHaveBeenCalledTimes(1);
    expect(f.lookup).toHaveBeenCalledTimes(1);
    expect(f.upsert).not.toHaveBeenCalled();
    expect(isSessionAuthenticationError(unavailable)).toBe(false);
  });

  it("preserves a definitive missing-user rejection after OAuth synchronization", async () => {
    const req = request(await token());
    f.lookup.mockResolvedValue(null);
    vi.spyOn(sdk, "getUserInfoWithJwt").mockResolvedValue({ openId: user.openId, name: user.name } as any);
    await expect(sdk.authenticateRequest(req)).rejects.toThrow("User not found");
    await expect(sdk.authenticateRequest(req)).rejects.toBeInstanceOf(SessionAuthenticationError);
    expect(f.upsert).toHaveBeenCalledTimes(1);
    expect(f.lookup).toHaveBeenCalledTimes(2);
  });

  it("revalidates short token expiration on a new request", async () => {
    const value = await token(5_000);
    await expect(sdk.authenticateRequest(request(value))).resolves.toEqual(user);
    f.lookup.mockClear();
    vi.advanceTimersByTime(5_000);
    await expect(sdk.authenticateRequest(request(value))).rejects.toBeInstanceOf(SessionAuthenticationError);
    expect(f.lookup).not.toHaveBeenCalled();
  });

  it("does not reuse a successful authentication on the same long request after short-token expiration", async () => {
    const req = request(await token(5_000));
    const verify = vi.spyOn(sdk, "verifySession");
    await expect(sdk.authenticateRequest(req)).resolves.toEqual(user);
    await expect(sdk.authenticateRequest(req)).resolves.toEqual(user);
    expect(f.lookup).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5_000);
    await expect(sdk.authenticateRequest(req)).rejects.toBeInstanceOf(SessionAuthenticationError);
    await expect(sdk.verifyRequestSession(req)).resolves.toBeNull();
    expect(verify).toHaveBeenCalledTimes(2);
    expect(f.lookup).toHaveBeenCalledTimes(1);
  });

  it("expires both memoized session and user on the same request at 03:00 Riyadh", async () => {
    vi.setSystemTime(new Date("2026-12-06T23:59:59Z"));
    const req = request(await token());
    const verify = vi.spyOn(sdk, "verifySession");
    await expect(sdk.verifyRequestSession(req)).resolves.toMatchObject({ openId: user.openId });
    await expect(sdk.authenticateRequest(req)).resolves.toEqual(user);
    vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
    await expect(sdk.verifyRequestSession(req)).resolves.toBeNull();
    await expect(sdk.authenticateRequest(req)).rejects.toBeInstanceOf(SessionAuthenticationError);
    expect(verify).toHaveBeenCalledTimes(2);
    expect(f.lookup).toHaveBeenCalledTimes(1);
  });

  it("requires a fresh session on requests arriving after 03:00 Riyadh", async () => {
    vi.setSystemTime(new Date("2026-12-06T23:59:59Z"));
    const old = await token();
    await expect(sdk.authenticateRequest(request(old))).resolves.toEqual(user);
    f.lookup.mockClear();
    vi.setSystemTime(new Date("2026-12-07T00:00:00Z"));
    await expect(sdk.verifyRequestSession(request(old))).resolves.toBeNull();
    await expect(sdk.authenticateRequest(request(old))).rejects.toBeInstanceOf(SessionAuthenticationError);
    expect(f.lookup).not.toHaveBeenCalled();
    await expect(sdk.authenticateRequest(request(await token()))).resolves.toEqual(user);
    expect(f.lookup).toHaveBeenCalledTimes(1);
  });
});
