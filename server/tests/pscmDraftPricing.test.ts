import { describe, expect, it, beforeEach, vi } from "vitest";
import {
  mergePricingRequest,
  priceDraftItem,
  listDraftPricing,
} from "../services/pscm/draft-pricing";
import {
  pricingPayload,
  draftPrice,
} from "../../shared/draft-pricing-contract";
import {
  canManagePscmDraftPricing,
  pscmDraftPricingRpcAllowed,
} from "../../shared/pscm-draft-pricing";
import { pscmDraftPricing } from "../../drizzle/pscm-draft-pricing";
import { MySqlDialect } from "drizzle-orm/mysql-core";
const f = vi.hoisted(() => ({ db: vi.fn() }));
vi.mock("../_core/db/client", () => ({ getDb: f.db }));
const actor = { id: 8, role: "delegate_manager", name: "Manager", isActive: 1 };
const line = {
  key: "a".repeat(64),
  sequence: 1,
  catalogItemId: "1",
  catalogCode: "C1",
  itemName: "Valve",
  quantity: "2",
  unit: { code: "PCS", nameAr: "قطعة", nameEn: "Piece", nameUr: "عدد" },
  specifications: "",
  notes: "",
};
const payload = pricingPayload.parse({
  instanceId: "pscm",
  requisitionId: 7,
  number: "MR-26-12-27",
  revision: 1,
  cancelled: false,
  projectName: "P",
  taskName: "T",
  items: [line],
});
function fixture() {
  const record = {
    id: 1,
    instanceId: "pscm",
    requisitionId: 7,
    number: payload.number,
    ...mergePricingRequest(undefined, payload),
  };
  const audit = vi.fn();
  const update = vi.fn();
  const reads = vi.fn();
  const db = {
    select: () => ({
      from: (table: unknown) => ({
        where: (where: Parameters<MySqlDialect["sqlToQuery"]>[0]) => {
          reads(table);
          const params = new MySqlDialect().sqlToQuery(where).params;
          const result =
            table === pscmDraftPricing && params[0] === record.id
              ? [record]
              : [];
          return {
            for: async () => result,
            then: (resolve: (v: unknown) => unknown) =>
              Promise.resolve(result).then(resolve),
            orderBy: () => ({
              limit: async (size: number) => {
                expect(size).toBe(51);
                return Array.from({ length: 51 }, (_, i) => ({
                  id: 100 - i,
                  number: "MR-" + i,
                  pendingCount: 1,
                }));
              },
            }),
          };
        },
      }),
    }),
    update: () => ({
      set: (fields: object) => ({
        where: async () => {
          update(fields);
          Object.assign(record, fields);
        },
      }),
    }),
    insert: () => ({ values: audit }),
    transaction: async (run: (tx: unknown) => unknown) => run(db),
  };
  f.db.mockResolvedValue(db);
  return { record, audit, update, reads };
}
beforeEach(() => vi.clearAllMocks());
describe("PSCM draft pricing", () => {
  it("allows the delegate manager and denies ordinary delegates and unrelated roles, inactive users and unknown RPCs", () => {
    expect(canManagePscmDraftPricing(actor)).toBe(true);
    for (const role of [
      "delegate",
      "technician",
      "warehouse",
      "accountant",
      "construction_procurement_manager",
      "observer",
    ])
      expect(canManagePscmDraftPricing({ ...actor, role })).toBe(false);
    expect(canManagePscmDraftPricing({ ...actor, isActive: 0 })).toBe(false);
    expect(
      pscmDraftPricingRpcAllowed(actor, "query", "pscmDraftPricing.list")
    ).toBe(true);
    expect(
      pscmDraftPricingRpcAllowed(actor, "mutation", "pscmDraftPricing.price")
    ).toBe(true);
    expect(
      pscmDraftPricingRpcAllowed(actor, "mutation", "pscmDraftPricing.delete")
    ).toBe(false);
    expect(
      pscmDraftPricingRpcAllowed(
        { ...actor, role: "delegate" },
        "mutation",
        "pscmDraftPricing.price"
      )
    ).toBe(false);
  });
  it("preserves quotes on exact retries regardless of JSON property ordering, and rejects conflicting or old snapshots", () => {
    const { record } = fixture();
    record.quotes = [
      {
        key: line.key,
        unitCost: 12,
        pricedBy: "M",
        pricedAt: new Date().toISOString(),
      },
    ];
    const reordered = Object.fromEntries(
      Object.entries(payload).reverse()
    ) as typeof payload;
    expect(mergePricingRequest(record, reordered).quotes).toHaveLength(1);
    expect(() =>
      mergePricingRequest(record, { ...payload, projectName: "Changed" })
    ).toThrow();
    expect(() =>
      mergePricingRequest(record, { ...payload, revision: 0 })
    ).toThrow();
    expect(
      mergePricingRequest(record, { ...payload, revision: 2, items: [] }).quotes
    ).toHaveLength(0);
    expect(
      mergePricingRequest(record, { ...payload, revision: 2, cancelled: true })
        .pendingCount
    ).toBe(0);
  });
  it("prices each item once, records its actor, and refuses a foreign line or stale revision", async () => {
    const { record, audit, update } = fixture();
    const command = { id: 1, key: line.key, revision: 1, unitCost: 12.8 };
    await priceDraftItem(actor, command);
    await priceDraftItem(actor, command);
    expect(record.pendingCount).toBe(0);
    expect(record.quotes[0].pricedBy).toBe("Manager");
    expect(audit).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    await expect(
      priceDraftItem(actor, { ...command, key: "b".repeat(64) })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      priceDraftItem(actor, { ...command, revision: 2 })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      priceDraftItem(actor, { ...command, id: 9 })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("does not price a cancelled draft or access storage for unauthorized callers", async () => {
    const { record, update } = fixture();
    record.payload = { ...payload, cancelled: true };
    await expect(
      priceDraftItem(actor, { id: 1, key: line.key, revision: 1, unitCost: 10 })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(update).not.toHaveBeenCalled();
    f.db.mockClear();
    await expect(
      priceDraftItem(
        { ...actor, role: "delegate" },
        { id: 1, key: line.key, revision: 1, unitCost: 10 }
      )
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(f.db).not.toHaveBeenCalled();
  });
  it("paginates the queue before enrichment using one bounded query", async () => {
    const { reads } = fixture();
    const page = await listDraftPricing(actor);
    expect(page.rows).toHaveLength(50);
    expect(page.nextId).toBe(51);
    expect(reads).toHaveBeenCalledOnce();
  });
  it("rejects nonfinite, negative, oversized and overprecise prices while accepting zero", () => {
    for (const cost of [NaN, Infinity, -1, 1_000_000_001, 1.123456])
      expect(draftPrice.safeParse(cost).success).toBe(false);
    expect(draftPrice.safeParse(0).success).toBe(true);
  });
});
