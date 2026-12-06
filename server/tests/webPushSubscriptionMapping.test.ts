import { readFileSync } from "node:fs";
import vm from "node:vm";
import { eq, getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pushSubscriptions } from "../../drizzle/schema";

const transport = vi.hoisted(() => ({ sendNotification: vi.fn(async () => ({ statusCode: 201 })) }));
const readers = vi.hoisted(() => ({ getPushSubscriptionsByUser: vi.fn(), getAllPushSubscriptions: vi.fn(), deletePushSubscription: vi.fn() }));
vi.mock("web-push", () => ({ default: {
  sendNotification: transport.sendNotification,
  // Never capture or print private VAPID arguments from module initialization.
  setVapidDetails: () => {},
} }));
vi.mock("../_core/config", () => ({ env: {} }));
vi.mock("../_core/db", () => readers);
import { sendPushToAll, sendPushToUser } from "../services/notifications/webPush";

// Extract the actual repository functions without importing db/client or a live
// environment. Their SQL and row mapping still run through real Drizzle/mysql2.
const source = ts.createSourceFile("notifications.ts", readFileSync("server/_core/db/notifications.ts", "utf8"), ts.ScriptTarget.Latest, true);
const functions = new Map(source.statements
  .filter(ts.isFunctionDeclaration)
  .filter(node => node.name)
  .map(node => [node.name!.text, node.getText(source).replace(/^export\s+/, "")]));
function repository(name: string, database: ReturnType<typeof drizzle>) {
  const code = functions.get(name);
  if (!code) throw new Error(`Missing repository function: ${name}`);
  return vm.runInNewContext(ts.transpileModule(`(${code})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, { getDb: async () => database, pushSubscriptions, eq }) as (...args: any[]) => Promise<any>;
}

const keyA = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
const keyB = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 9)]).toString("base64url");
const authA = Buffer.alloc(16, 11).toString("base64url");
const authB = Buffer.alloc(16, 13).toString("base64url");
const endpointA = "https://push.invalid/fixture-user-3";
const endpointB = "https://push.invalid/fixture-user-8";
const storedRows = [
  { id: 11, userId: 3, endpoint: endpointA, p256Dh: keyA, auth: authA, userAgent: "fixture A", createdAt: "2026-12-05 08:00:00", updatedAt: "2026-12-05 08:00:00" },
  { id: 12, userId: 8, endpoint: endpointB, p256Dh: keyB, auth: authB, userAgent: "fixture B", createdAt: "2026-12-05 08:01:00", updatedAt: "2026-12-05 08:01:00" },
];
function fixture(rows = storedRows) {
  const commands: Array<{ sql: string; params: unknown[] }> = [];
  const columns = Object.values(getTableColumns(pushSubscriptions));
  const query = vi.fn(async (options: string | { sql: string }, params: unknown[] = []) => {
    const sql = typeof options === "string" ? options : options.sql;
    commands.push({ sql, params });
    if (/^select\b/i.test(sql)) {
      let result = rows;
      if (/where[\s\S]*`userId`\s*=/i.test(sql)) result = rows.filter(row => row.userId === params[0]);
      else if (/where[\s\S]*`endpoint`\s*=/i.test(sql)) result = rows.filter(row => row.endpoint === params[0]);
      // mysql2's real Drizzle adapter requests rowsAsArray, then maps physical
      // column positions back to the actual schema's JavaScript property names.
      return [result.map(row => columns.map(column => (row as Record<string, unknown>)[column.name])), []];
    }
    return [{ insertId: 91, affectedRows: 1 }, []];
  });
  // A supplied client object prevents drizzle() from creating any pool/socket.
  const database = drizzle({ client: { query } as any });
  return { database, commands };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("WEB_PUSH_ENABLED", "true");
});
afterEach(() => vi.unstubAllEnvs());

describe("Actual WebPush subscription schema/repository/transport contract without DB or network", () => {
  it("keeps the physical SQL column name while exposing the standard lowercase JavaScript key", () => {
    const columns = getTableColumns(pushSubscriptions);
    expect(columns).toHaveProperty("p256dh");
    expect(columns).not.toHaveProperty("p256Dh");
    expect(columns.p256dh.name).toBe("p256Dh");
  });

  it("includes the encryption key when creating a subscription through the real ORM", async () => {
    const test = fixture([]);
    const id = await repository("savePushSubscription", test.database)({ userId: 3, endpoint: endpointA, p256dh: keyA, auth: authA, userAgent: "fixture A" });
    expect(id).toBe(91);
    const insert = test.commands.find(command => /^insert\b/i.test(command.sql))!;
    expect(insert.sql).toContain("`push_subscriptions`");
    expect(insert.sql).toContain("`p256Dh`");
    expect(insert.params).toEqual([3, endpointA, keyA, authA, "fixture A"]);
  });

  it("updates an existing endpoint's encryption key and auth without creating another subscription", async () => {
    const test = fixture();
    const id = await repository("savePushSubscription", test.database)({ userId: 3, endpoint: endpointA, p256dh: keyB, auth: authB });
    expect(id).toBe(11);
    const update = test.commands.find(command => /^update\b/i.test(command.sql))!;
    expect(update.sql).toContain("`p256Dh` = ?");
    expect(update.sql).toMatch(/where[\s\S]*`endpoint`\s*=\s*\?/i);
    expect(update.params).toEqual([3, keyB, authB, endpointA]);
    expect(test.commands.some(command => /^insert\b/i.test(command.sql))).toBe(false);
  });

  it("returns the expected lowercase key while preserving the target user's read filter", async () => {
    const test = fixture();
    const rows = await repository("getPushSubscriptionsByUser", test.database)(3);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 11, userId: 3, endpoint: endpointA, p256dh: keyA, auth: authA });
    expect(rows[0]).not.toHaveProperty("p256Dh");
    expect(test.commands[0].sql).toMatch(/where[\s\S]*`userId`\s*=\s*\?/i);
    expect(test.commands[0].params).toEqual([3]);
  });

  it("preserves all subscribers' identities, endpoints, auth and mapped keys in the broadcast reader", async () => {
    const test = fixture();
    const rows = await repository("getAllPushSubscriptions", test.database)();
    expect(rows).toMatchObject([
      { userId: 3, endpoint: endpointA, p256dh: keyA, auth: authA },
      { userId: 8, endpoint: endpointB, p256dh: keyB, auth: authB },
    ]);
    expect(rows).toHaveLength(2);
    expect(rows.every((row: any) => !("p256Dh" in row))).toBe(true);
  });

  it("sends actual ORM-mapped rows with complete keys for user delivery and broadcast", async () => {
    const test = fixture();
    readers.getPushSubscriptionsByUser.mockImplementation(repository("getPushSubscriptionsByUser", test.database));
    readers.getAllPushSubscriptions.mockImplementation(repository("getAllPushSubscriptions", test.database));
    const payload = { title: "fixture notification", body: "isolated delivery" };
    expect(await sendPushToUser(3, payload)).toEqual({ sent: 1, failed: 0 });
    expect(readers.getPushSubscriptionsByUser).toHaveBeenCalledWith(3);
    expect(transport.sendNotification).toHaveBeenCalledWith(
      { endpoint: endpointA, keys: { p256dh: keyA, auth: authA } }, JSON.stringify(payload), expect.any(Object),
    );
    transport.sendNotification.mockClear();
    expect(await sendPushToAll(payload)).toEqual({ sent: 2, failed: 0 });
    expect(transport.sendNotification).toHaveBeenCalledTimes(2);
    expect(transport.sendNotification).toHaveBeenCalledWith(
      { endpoint: endpointB, keys: { p256dh: keyB, auth: authB } }, JSON.stringify(payload), expect.any(Object),
    );
    expect(readers.deletePushSubscription).not.toHaveBeenCalled();
  });
});
