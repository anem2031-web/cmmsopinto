import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import type { Store } from "express-rate-limit";
import { createTRPCUntypedClient } from "@trpc/client";
import { describe, expect, it, vi } from "vitest";
import { createReadTransport } from "../../client/src/lib/read-transport";
import { createApiQuotaMiddleware } from "../_core/api-quota";
import {
  API_QUOTA_LIMITS,
  API_RATE_LIMIT,
  getApiQuotaGroup,
} from "../_core/rate-limit-policy";

type User = { id: number; username: string | null; role: string; isActive: number };
const profiles: Record<string, User> = {
  "signed-majid": { id: 101, username: "MAJID", role: "warehouse", isActive: 1 },
  "signed-accountant-a": { id: 21, username: "ACCOUNT-A", role: "accountant", isActive: 1 },
  "signed-accountant-b": { id: 22, username: "ACCOUNT-B", role: "accountant", isActive: 1 },
  "signed-other-a": { id: 31, username: "OTHER-A", role: "warehouse", isActive: 1 },
  "signed-other-b": { id: 32, username: "OTHER-B", role: "owner", isActive: 1 },
};
class SessionError extends Error {}
class DependencyError extends Error {}
const tokenOf = (req: Request) => /(?:^|;\s*)app_session_id=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];

/** Real rate-limit middleware, deterministic isolated stores; no Redis or DB. */
class RecordingStore implements Store {
  localKeys = true;
  windowMs = 900_000;
  calls: string[] = [];
  hits = new Map<string, { totalHits: number; resetTime: Date }>();
  init(options: { windowMs: number }) { this.windowMs = options.windowMs; }
  async increment(key: string) {
    this.calls.push(key);
    let entry = this.hits.get(key);
    if (!entry || entry.resetTime.getTime() <= Date.now()) {
      entry = { totalHits: 0, resetTime: new Date(Date.now() + this.windowMs) };
      this.hits.set(key, entry);
    }
    entry.totalHits += 1;
    return { ...entry };
  }
  async decrement(key: string) {
    const entry = this.hits.get(key);
    if (entry) entry.totalHits = Math.max(0, entry.totalHits - 1);
  }
  async resetKey(key: string) { this.hits.delete(key); }
  async resetAll() { this.hits.clear(); }
}
const smallLimits = { anonymous: 2, subject: 20, majed: 2, accounting: 2, others: 3 };
type FixtureOptions = { limits?: Partial<typeof smallLimits>; groupStore?: RecordingStore };

async function withServer(
  run: (f: {
    origin: string;
    request: (path?: string, token?: string, options?: RequestInit) => Promise<Response>;
    verifySession: ReturnType<typeof vi.fn>;
    authenticate: ReturnType<typeof vi.fn>;
    stores: { anonymous: RecordingStore; subject: RecordingStore; groups: RecordingStore };
    handled: { count: number };
  }) => Promise<void>,
  options: FixtureOptions = {},
) {
  const stores = {
    anonymous: new RecordingStore(),
    subject: new RecordingStore(),
    groups: options.groupStore ?? new RecordingStore(),
  };
  // The injected provider represents server verification, never a claimed user ID.
  const verifySession = vi.fn(async (req: Request) => {
    const token = tokenOf(req);
    if (!token) return null;
    if (profiles[token] || token === "dependency") return { openId: "subject:" + token };
    throw new SessionError("Invalid or expired fixture session");
  });
  const dependencyFailures = new WeakMap<Request, Error>();
  const authenticate = vi.fn(async (req: Request) => {
    const token = tokenOf(req);
    if (token === "dependency") {
      const error = new DependencyError("Fixture identity database unavailable");
      dependencyFailures.set(req, error);
      throw error;
    }
    const user = token ? profiles[token] : null;
    if (!user) throw new SessionError("No authenticated fixture identity");
    return user;
  });
  const handled = { count: 0 };
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.use(createApiQuotaMiddleware({
    majedUserId: 101,
    verifySession,
    authenticate,
    isSessionAuthenticationError: (error) => error instanceof SessionError,
    stores,
    limits: { ...smallLimits, ...options.limits },
  }));
  app.use((req, res, next) => {
    // Existing context must still report a dependency failure rather than login loss.
    const error = dependencyFailures.get(req);
    if (error) { next(error); return; }
    handled.count += 1;
    res.json({ ok: true });
  });
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(503).json({ error: "Temporary dependency failure" });
  });
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    listener.once("error", reject);
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  try {
    await run({
      origin,
      request: (path = "/api/trpc/inventory.list", token, init = {}) => {
        const headers = new Headers(init.headers);
        if (token) headers.set("Cookie", "app_session_id=" + token);
        return fetch(origin + path, { ...init, headers });
      },
      verifySession, authenticate, stores, handled,
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

describe("reserved API quota policy", () => {
  it("allocates the approved 5000 requests without making the old 500-IP cap another shared ceiling", () => {
    expect(API_RATE_LIMIT).toEqual({ windowMs: 900_000, max: 5000 });
    expect(API_QUOTA_LIMITS).toEqual({ majed: 1000, accounting: 500, others: 3500 });
    expect(Object.values(API_QUOTA_LIMITS).reduce((sum, n) => sum + n, 0)).toBe(API_RATE_LIMIT.max);
  });

  it("reserves Majed only for the configured verified numeric ID and active warehouse role", () => {
    expect(getApiQuotaGroup(profiles["signed-majid"], 101)).toBe("majed");
    expect(getApiQuotaGroup({ ...profiles["signed-majid"], username: "RENAMED" }, 101)).toBe("majed");
    expect(getApiQuotaGroup({ ...profiles["signed-majid"], username: null }, 101)).toBe("majed");
    expect(getApiQuotaGroup(profiles["signed-accountant-a"], 101)).toBe("accounting");
    expect(getApiQuotaGroup(profiles["signed-majid"])).toBe("others");
    expect(getApiQuotaGroup(profiles["signed-majid"], 0)).toBe("others");
    for (const user of [
      { ...profiles["signed-majid"], id: 102 },
      { ...profiles["signed-majid"], role: "owner" },
      { ...profiles["signed-majid"], isActive: 0 },
      { ...profiles["signed-majid"], id: 0 },
      { ...profiles["signed-accountant-a"], isActive: 0 },
    ]) expect(getApiQuotaGroup(user, 101)).toBe("others");
  });
});

describe("reserved API quota middleware", () => {
  it("keeps all three group budgets independent even behind the same public IP", async () => {
    await withServer(async f => {
      for (let n = 0; n < 3; n++) expect((await f.request(undefined, "signed-other-a")).status).toBe(200);
      expect((await f.request(undefined, "signed-other-b")).status).toBe(429);

      expect((await f.request(undefined, "signed-majid")).status).toBe(200);
      expect((await f.request(undefined, "signed-majid")).status).toBe(200);
      expect((await f.request(undefined, "signed-majid")).status).toBe(429);

      expect((await f.request(undefined, "signed-accountant-a")).status).toBe(200);
      expect((await f.request(undefined, "signed-accountant-b")).status).toBe(200);
      expect((await f.request(undefined, "signed-accountant-a")).status).toBe(429);
      expect(new Set(f.stores.groups.calls).size).toBe(3);
      expect(f.handled.count).toBe(7);
    });
  });

  it("aggregates Majed devices and the collective others group across IP addresses", async () => {
    await withServer(async f => {
      const from = (ip: string) => ({ headers: { "X-Forwarded-For": ip } });
      expect((await f.request(undefined, "signed-majid", from("192.0.2.10"))).status).toBe(200);
      expect((await f.request(undefined, "signed-majid", from("192.0.2.11"))).status).toBe(429);
      expect((await f.request(undefined, "signed-other-a", from("192.0.2.10"))).status).toBe(200);
      expect((await f.request(undefined, "signed-other-b", from("192.0.2.11"))).status).toBe(429);
      expect(f.handled.count).toBe(2);
    }, { limits: { majed: 1, others: 1 } });
  });

  it("does not let body, query or identity headers claim a reserved account", async () => {
    await withServer(async f => {
      const forged = {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-User-Id": "101", "X-User-Role": "warehouse" },
        body: JSON.stringify({ id: 101, username: "MAJID", role: "warehouse", isActive: 1 }),
      };
      expect((await f.request("/api/upload?username=MAJID&userId=101", undefined, forged)).status).toBe(200);
      expect((await f.request("/api/upload?username=MAJID&userId=101", undefined, forged)).status).toBe(429);
      expect(f.authenticate).not.toHaveBeenCalled();
      expect(f.stores.groups.calls).toHaveLength(0);
      expect((await f.request("/api/upload?userId=101", "signed-other-a", forged)).status).toBe(200);
      expect((await f.request("/api/upload?userId=101", "signed-other-b", forged)).status).toBe(429);
      expect((await f.request(undefined, "signed-majid")).status).toBe(200);
    }, { limits: { anonymous: 1, others: 1 } });
  });

  it("uses the anonymous allowance for invalid and expired sessions without consuming reservations", async () => {
    await withServer(async f => {
      expect((await f.request(undefined, "invalid")).status).toBe(200);
      expect((await f.request(undefined, "expired")).status).toBe(429);
      expect(f.authenticate).not.toHaveBeenCalled();
      expect(f.stores.subject.calls).toHaveLength(0);
      expect(f.stores.groups.calls).toHaveLength(0);
      expect((await f.request(undefined, "signed-majid")).status).toBe(200);
    }, { limits: { anonymous: 1 } });
  });

  it("bounds valid-subject lookup work before authentication and does not conflate two subjects on one IP", async () => {
    await withServer(async f => {
      expect((await f.request(undefined, "signed-other-a")).status).toBe(200);
      expect((await f.request(undefined, "signed-other-a")).status).toBe(429);
      expect(f.authenticate).toHaveBeenCalledTimes(1);
      expect(f.stores.groups.calls).toHaveLength(1);
      expect((await f.request(undefined, "signed-other-b")).status).toBe(200);
      expect(f.authenticate).toHaveBeenCalledTimes(2);
    }, { limits: { subject: 1 } });
  });

  it("counts a mixed tRPC batch once and authenticates the HTTP request once", async () => {
    await withServer(async f => {
      expect((await f.request("/api/trpc/auth.me,inventory.list,warehouse.list?batch=1", "signed-majid")).status).toBe(200);
      expect(f.verifySession).toHaveBeenCalledTimes(1);
      expect(f.authenticate).toHaveBeenCalledTimes(1);
      expect(f.stores.subject.calls).toHaveLength(1);
      expect(f.stores.groups.calls).toHaveLength(1);
    });
  });

  it("preserves the standalone session-probe exemption but not mixed batches, POST or lookalikes", async () => {
    await withServer(async f => {
      expect((await f.request(undefined, "signed-other-a")).status).toBe(200);
      for (const path of ["/api/trpc/auth.me?batch=1", "/api/trpc/auth.me/"]) {
        expect((await f.request(path, "signed-other-a")).status).toBe(200);
      }
      expect(f.verifySession).toHaveBeenCalledTimes(1);
      expect(f.stores.groups.calls).toHaveLength(1);
      for (const [path, options] of [
        ["/api/trpc/auth.me,inventory.list?batch=1", {}],
        ["/api/trpc/auth.me.extra", {}],
        ["/api/trpc/auth.me", { method: "POST" }],
      ] as const) expect((await f.request(path, "signed-other-a", options)).status).toBe(429);
    }, { limits: { others: 1 } });
  });

  it("returns a bounded retry interval and prevents the blocked write from reaching its handler", async () => {
    await withServer(async f => {
      expect((await f.request("/api/upload", "signed-majid", { method: "POST" })).status).toBe(200);
      const denied = await f.request("/api/trpc/purchaseOrders.saveDraft", "signed-majid", { method: "POST" });
      expect(denied.status).toBe(429);
      expect(Number(denied.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(Number(denied.headers.get("Retry-After"))).toBeLessThanOrEqual(900);
      expect(await denied.json()).toMatchObject({ error: { json: {
        message: expect.any(String),
        data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 },
      } } });
      const uploadDenied = await f.request("/api/upload", "signed-majid", { method: "POST" });
      expect(uploadDenied.status).toBe(429);
      expect(await uploadDenied.json()).toEqual(expect.objectContaining({ error: expect.any(String) }));
      expect(f.handled.count).toBe(1);
    }, { limits: { majed: 1 } });
  });

  it("delivers usable Arabic 429 errors through the production client transport for independent and batched calls", async () => {
    await withServer(async f => {
      expect((await f.request("/api/upload", "signed-majid", { method: "POST" })).status).toBe(200);
      const fetches: string[] = [];
      const client = createTRPCUntypedClient({
        links: [createReadTransport(f.origin + "/api/trpc", async (input, init) => {
          fetches.push(String(input));
          const headers = new Headers(init?.headers);
          headers.set("Cookie", "app_session_id=signed-majid");
          return fetch(input, { ...init, headers });
        })],
      });
      const expectQuotaError = (error: unknown) => {
        expect(error).toMatchObject({ data: { code: "TOO_MANY_REQUESTS", httpStatus: 429 } });
        expect((error as Error).message).toContain("تم تجاوز الحد الأقصى للطلبات");
        expect((error as Error).message).not.toContain("Unable to transform response");
      };
      const independent = await Promise.allSettled([
        client.query("inventory.list", undefined, { context: { independentRead: true } }),
      ]);
      expect(independent[0].status).toBe("rejected");
      if (independent[0].status === "rejected") expectQuotaError(independent[0].reason);
      expect(fetches).toHaveLength(1);
      expect(new URL(fetches[0]).searchParams.get("batch")).toBeNull();

      const oneMember = await Promise.allSettled([client.query("inventory.list")]);
      expect(oneMember[0].status).toBe("rejected");
      if (oneMember[0].status === "rejected") expectQuotaError(oneMember[0].reason);
      expect(fetches).toHaveLength(2);
      expect(new URL(fetches[1]).searchParams.get("batch")).toBe("1");

      const twoMembers = await Promise.allSettled([
        client.query("inventory.list"), client.query("warehouse.list"),
      ]);
      expect(twoMembers.map(result => result.status)).toEqual(["rejected", "rejected"]);
      for (const result of twoMembers) if (result.status === "rejected") expectQuotaError(result.reason);
      expect(fetches).toHaveLength(3);
      expect(new URL(fetches[2]).pathname).toBe("/api/trpc/inventory.list,warehouse.list");
      expect(f.stores.groups.calls).toHaveLength(4); // Initial upload + three HTTP calls, not four RPC members.
      expect(f.authenticate).toHaveBeenCalledTimes(4);
      expect(f.handled.count).toBe(1);
    }, { limits: { majed: 1 } });
  });

  it("preserves downstream dependency errors and guards their requests without granting a group quota", async () => {
    await withServer(async f => {
      expect((await f.request(undefined, "dependency")).status).toBe(503);
      expect(f.stores.anonymous.calls).toHaveLength(1);
      expect(f.stores.groups.calls).toHaveLength(0);
      expect((await f.request(undefined, "dependency")).status).toBe(429);
      expect(f.handled.count).toBe(0);
      expect((await f.request(undefined, "signed-majid")).status).toBe(200);
    }, { limits: { anonymous: 1 } });
  });

  it("fails closed if the quota store is unavailable", async () => {
    class UnavailableStore extends RecordingStore {
      override async increment(_key: string): Promise<{ totalHits: number; resetTime: Date }> {
        throw new DependencyError("Fixture quota store unavailable");
      }
    }
    await withServer(async f => {
      expect((await f.request(undefined, "signed-majid")).status).toBe(503);
      expect(f.handled.count).toBe(0);
    }, { groupStore: new UnavailableStore() });
  });
});
