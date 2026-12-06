import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  save: vi.fn(), remove: vi.fn(), all: vi.fn(), byUser: vi.fn(),
  send: vi.fn(), initialize: vi.fn(),
}));
vi.mock("../_core/db", () => ({
  savePushSubscription: f.save,
  deletePushSubscription: f.remove,
  getAllPushSubscriptions: f.all,
  getPushSubscriptionsByUser: f.byUser,
}));
vi.mock("../_core/config", () => ({ env: {} }));
vi.mock("web-push", () => ({ default: { sendNotification: f.send, setVapidDetails: f.initialize } }));
// Push subscriptions contain no media references. Keep this unrelated dynamic
// boundary isolated so the real RPC guard never imports storage clients.
vi.mock("../_core/authz/media-access", () => ({ assertMediaMutationAccess: vi.fn(async () => {}) }));

import { router } from "../_core/trpc";
import { pushRouter } from "../routers/notifications/push.router";
import { sendPushToAll, sendPushToRoles, sendPushToUser } from "../services/notifications/webPush";

const api = router({ push: pushRouter });
const actor = { id: 301, role: "admin", isActive: 1 };
const caller = (user: typeof actor | null = actor) => api.createCaller({ user, req: { headers: {} }, res: {} } as any).push;
const subscription = (suffix = "one") => ({
  userId: actor.id,
  endpoint: `https://push.invalid/subscriptions/${suffix}`,
  p256dh: "test-public-key",
  auth: "test-auth-key",
});
const payload = { title: "Unit test", body: "No external transport" };

beforeEach(() => {
  vi.stubEnv("WEB_PUSH_ENABLED", "true");
  vi.stubEnv("SYSTEM_USAGE_TRACKING_ENABLED", "false");
  f.save.mockReset().mockResolvedValue(undefined);
  f.remove.mockReset().mockResolvedValue(undefined);
  f.all.mockReset().mockResolvedValue([]);
  f.byUser.mockReset().mockResolvedValue([]);
  f.send.mockReset().mockResolvedValue({ statusCode: 201 });
  f.initialize.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("push.subscribe input validation through the real RPC", () => {
  it("still requires an authenticated user and never saves an anonymous subscription", async () => {
    await expect(caller(null).subscribe(subscription())).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(f.save).not.toHaveBeenCalled();
  });

  it.each([
    ["missing public key", { p256dh: undefined }],
    ["empty public key", { p256dh: "" }],
    ["spaces in public key", { p256dh: "   " }],
    ["other whitespace in public key", { p256dh: "\t\r\n" }],
    ["null public key", { p256dh: null }],
    ["non-string public key", { p256dh: 123 }],
    ["missing auth key", { auth: undefined }],
    ["empty auth key", { auth: "" }],
    ["spaces in auth key", { auth: "   " }],
    ["other whitespace in auth key", { auth: "\t\r\n" }],
    ["null auth key", { auth: null }],
    ["non-string auth key", { auth: 123 }],
    ["missing endpoint", { endpoint: undefined }],
    ["empty endpoint", { endpoint: "" }],
    ["invalid endpoint URL", { endpoint: "not-a-url" }],
  ])("rejects %s without writing a subscription", async (_label, invalid) => {
    await expect(caller().subscribe({ ...subscription(), ...invalid } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(f.save).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("preserves valid input keys exactly and takes userId exclusively from the authenticated context", async () => {
    const input = {
      ...subscription(), userId: 999,
      p256dh: "  unchanged-public-key  ", auth: "\tunchanged-auth-key\n", userAgent: "test browser",
    };
    await expect(caller().subscribe(input)).resolves.toEqual({ success: true });
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.save).toHaveBeenCalledWith({
      userId: actor.id, endpoint: input.endpoint,
      p256dh: input.p256dh, auth: input.auth, userAgent: input.userAgent,
    });
    expect(f.send).not.toHaveBeenCalled();
  });
});

describe("web push sender validation before transport", () => {
  it.each([
    ["null row", null], ["missing row", undefined],
    ["missing endpoint", { ...subscription(), endpoint: undefined }],
    ["empty endpoint", { ...subscription(), endpoint: "" }],
    ["whitespace endpoint", { ...subscription(), endpoint: " \t\n" }],
    ["non-string endpoint", { ...subscription(), endpoint: 12 }],
    ["missing public key", { ...subscription(), p256dh: undefined }],
    ["null public key", { ...subscription(), p256dh: null }],
    ["empty public key", { ...subscription(), p256dh: "" }],
    ["whitespace public key", { ...subscription(), p256dh: " \t\n" }],
    ["non-string public key", { ...subscription(), p256dh: 12 }],
    ["missing auth key", { ...subscription(), auth: undefined }],
    ["null auth key", { ...subscription(), auth: null }],
    ["empty auth key", { ...subscription(), auth: "" }],
    ["whitespace auth key", { ...subscription(), auth: " \t\n" }],
    ["non-string auth key", { ...subscription(), auth: 12 }],
  ])("skips %s without transport or deletion and continues valid recipients", async (_label, invalid) => {
    const first = subscription("first"), last = subscription("last");
    await expect(sendPushToRoles([first, invalid, last] as any, payload)).resolves.toEqual({ sent: 2, failed: 1 });
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send).toHaveBeenNthCalledWith(1, {
      endpoint: first.endpoint, keys: { p256dh: first.p256dh, auth: first.auth },
    }, JSON.stringify(payload), { TTL: 3600 });
    expect(f.send).toHaveBeenNthCalledWith(2, {
      endpoint: last.endpoint, keys: { p256dh: last.p256dh, auth: last.auth },
    }, JSON.stringify(payload), { TTL: 3600 });
    expect(f.remove).not.toHaveBeenCalled();
  });

  it("keeps valid keys unchanged when constructing the transport subscription", async () => {
    const input = { ...subscription(), p256dh: "  preserved-key  ", auth: "\tpreserved-auth\n" };
    await expect(sendPushToRoles([input], payload)).resolves.toEqual({ sent: 1, failed: 0 });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledWith({
      endpoint: input.endpoint, keys: { p256dh: input.p256dh, auth: input.auth },
    }, JSON.stringify(payload), { TTL: 3600 });
    expect(f.remove).not.toHaveBeenCalled();
  });

  it("counts multiple invalid rows independently without aborting the recipient batch", async () => {
    const inputs = [null, { ...subscription(), p256dh: "" }, subscription(), { ...subscription(), auth: " " }];
    await expect(sendPushToRoles(inputs as any, payload)).resolves.toEqual({ sent: 1, failed: 3 });
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.remove).not.toHaveBeenCalled();
  });

  it("applies the same validation to subscriptions loaded for one user and for all users", async () => {
    const rows = [{ ...subscription(), auth: "" }, subscription("valid")];
    f.byUser.mockResolvedValue(rows);
    await expect(sendPushToUser(actor.id, payload)).resolves.toEqual({ sent: 1, failed: 1 });
    expect(f.byUser).toHaveBeenCalledOnce();
    expect(f.byUser).toHaveBeenCalledWith(actor.id);
    f.all.mockResolvedValue(rows);
    await expect(sendPushToAll(payload)).resolves.toEqual({ sent: 1, failed: 1 });
    expect(f.all).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.remove).not.toHaveBeenCalled();
  });

  it.each([404, 410])("retains deletion only for a transport response with expired status %i", async statusCode => {
    const expired = subscription("expired"), valid = subscription("valid");
    f.send.mockRejectedValueOnce({ statusCode });
    await expect(sendPushToRoles([expired, valid], payload)).resolves.toEqual({ sent: 1, failed: 1 });
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.remove).toHaveBeenCalledOnce();
    expect(f.remove).toHaveBeenCalledWith(expired.endpoint);
  });

  it.each([400, 401, 403, 429, 500, 503, undefined])("does not delete subscriptions on other transport errors (%s)", async statusCode => {
    f.send.mockRejectedValueOnce({ statusCode, message: "mock transport failure" });
    await expect(sendPushToRoles([subscription("failed"), subscription("valid")], payload)).resolves.toEqual({ sent: 1, failed: 1 });
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.remove).not.toHaveBeenCalled();
  });

  it("preserves the existing WEB_PUSH_ENABLED=false opt-out before validation or transport", async () => {
    vi.stubEnv("WEB_PUSH_ENABLED", "false");
    await expect(sendPushToRoles([null, { ...subscription(), p256dh: "" }, subscription()] as any, payload)).resolves.toEqual({ sent: 0, failed: 0 });
    expect(f.send).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
  });
});
