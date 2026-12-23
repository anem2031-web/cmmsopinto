import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { materialStockUnitApproval } from "../../shared/maintenance-team-tickets/material-routing";
import { receiptConversionPreview, receiptInOrderUnits } from "../../shared/receipt-conversion";
import {
  applyIssueUnitRequests,
  convertOpenIssueQuantity,
  planIssueUnitRequests,
} from "../services/inventory/issue-unit-request-conversion";

const input = { inventoryId: 11, catalogItemId: 4, warehouseId: 2, fromUnit: "كرتون", toUnit: "حبة", factor: 20 };
const dialect = new MySqlDialect();

function fixture({ archived = false, conflicting = false, purchase = {} } = {}) {
  const writes: { statement: string; params: unknown[] }[] = [];
  const execute = async (query: SQL) => {
    const { sql: statement, params } = dialect.sqlToQuery(query);
    if (statement.startsWith("UPDATE")) {
      writes.push({ statement, params });
      return [{ affectedRows: 1 }];
    }
    if (statement.includes("FROM inventory i LEFT JOIN warehouses")) return [[
      { id: 11, warehouseId: 2, warehouseType: "main", unit: input.fromUnit, quantity: "3.000" },
      ...(conflicting ? [{ id: 12, warehouseId: 2, warehouseType: "main", unit: input.fromUnit, quantity: "1.000" }] : []),
    ]];
    if (statement.includes("FROM ticket_team_material_needs n JOIN")) return [[
      { id: 16, assignmentId: 5, warehouseId: 2, materialRound: 1, originalItemName: "صنف", reference: "MT-1", requestedQuantity: 3, usedQuantity: null },
    ]];
    if (statement.includes("FROM ticket_team_supply_links")) return [[
      { id: 90, needId: 16, sourceKind: "purchase", sourceId: 100, linkedQuantity: 2, status: "pending" },
    ]];
    if (statement.includes("FROM ticket_team_actions")) return [[
      { id: 30, assignmentId: 5, note: JSON.stringify({ type: "ticket_material_need", round: 1, originalName: "صنف", catalogItemId: 4, shortage: 2 }) },
    ]];
    if (statement.includes("FROM ticket_team_delivery_links")) return [[
      { id: 50, needId: 16, inventoryId: 11, issuedQuantity: 1, returnedQuantity: 0, unit: input.fromUnit },
    ]];
    if (statement.includes("FROM pmv2_item_actions") || statement.includes("FROM information_schema.COLUMNS")) return [[]];
    if (statement.includes("SELECT DISTINCT purchaseOrderItemId")) return [[{ purchaseOrderItemId: 100 }]];
    if (statement.includes("FROM purchase_order_items")) {
      expect(params).toEqual([11, 11, 100]);
      return [[{
        id: 100, reference: "PR-1", quantity: 3, unit: input.fromUnit, status: "delivered_to_warehouse",
        batchId: archived ? 4 : null, orderStatus: archived ? "received" : "partial_purchase",
        accountingApprovedAt: archived ? "2026-11-01" : null, managementApprovedAt: null,
        receivedQuantity: archived ? 3 : 1, receivedAt: "2026-11-01", deliveredQuantity: 0, returnedQuantity: 0,
        estimatedUnitCost: "20.00", actualUnitCost: "40.00", catalogItemId: 4, hasOtherInventoryReceipt: 0, hasSupplierReturn: 0, hasPricingBundle: 0,
        ...purchase,
      }]];
    }
    throw new Error(`Unexpected fixture query ${statement}`);
  };
  return { db: { execute }, writes };
}

function operationalFixture(overrides = {}) {
  const writes: { statement: string; params: unknown[] }[] = [];
  const db = { execute: async (query: SQL) => {
    const { sql: statement, params } = dialect.sqlToQuery(query);
    if (statement.startsWith("UPDATE")) { writes.push({ statement, params }); return [{ affectedRows: 1 }]; }
    if (statement.includes("FROM inventory i LEFT JOIN warehouses")) return [[
      { id: 11, warehouseId: 2, warehouseType: "main", unit: "برميل", quantity: "3.000" },
    ]];
    if (statement.includes("FROM information_schema.COLUMNS")) return [[
      { TABLE_NAME: "operational_issue_items", COLUMN_NAME: "dispatchContext" },
      { TABLE_NAME: "operational_issue_purchase_links", COLUMN_NAME: "orderItemId" },
    ]];
    if (statement.includes("FROM operational_issue_items i")) return [[
      { id: 70, orderId: 7, reference: "OPR-2026-000007", quantity: "1.000", issued: "0.000", dispatchContext: { warehouseId: 2 } },
    ]];
    if (statement.includes("FROM operational_issue_purchase_links")) return [[
      { orderItemId: 70, purchaseOrderId: 5, purchaseOrderItemId: 51, quantity: 1, unit: "برميل" },
    ]];
    if (statement.includes("FROM purchase_order_items")) return [[{
      id: 51, purchaseOrderId: 5, reference: "PR-2026-60506", quantity: 1, unit: "برميل", catalogItemId: 4,
      hasPricingBundle: 1, receivedQuantity: 0, estimatedUnitCost: "12.99", ...overrides,
    }]];
    if (/FROM ticket_team_material_needs|FROM pmv2_item_actions|SELECT DISTINCT purchaseOrderItemId/.test(statement)) return [[]];
    throw Error(statement);
  } };
  return { db, writes, correction: { ...input, fromUnit: "برميل", toUnit: "جالون", factor: 1 } };
}

describe("warehouse issue unit conversion of linked requests", () => {
  it("changes only the operational need and revision, preserving the priced item and its purchase snapshot", async () => {
    const { db, writes, correction } = operationalFixture();
    const plan = await planIssueUnitRequests(db, correction, { lock: true });
    expect(plan.blockers).toEqual([]);
    expect(plan.affected).toMatchObject([
      { kind: "operational", reference: "OPR-2026-000007", beforeQuantity: 1, afterQuantity: 1, fromUnit: "برميل", toUnit: "جالون" },
      { kind: "purchase", reference: "PR-2026-60506", beforeQuantity: 1, afterQuantity: 1, fromUnit: "برميل", toUnit: "برميل", preservePurchaseUnit: true },
    ]);
    expect(writes).toEqual([]);
    await applyIssueUnitRequests(db, plan);
    expect(writes).toEqual([
      { statement: expect.stringContaining("UPDATE operational_issue_items"), params: [1, "جالون", 70] },
      { statement: expect.stringContaining("UPDATE operational_issue_orders"), params: [7] },
    ]);
    const receipt = { orderUnit: plan.affected[1].toUnit, receivedUnit: "برميل", issueUnit: plan.affected[0].toUnit,
      factor: correction.factor, quantity: 1, unitCost: 12.99 };
    expect(receiptInOrderUnits(receipt)).toEqual({ quantity: 1, unitCost: 12.99 });
    expect(receiptConversionPreview(receipt.quantity, receipt.unitCost, receipt.factor)).toEqual({ stockQuantity: 1, issueUnitCost: 12.99 });
    expect(receiptInOrderUnits({ ...receipt, receivedUnit: "عبوة" })).toBeNull();
  });

  it.each([{ purchaseOrderId: 8 }, { quantity: 2 }, { catalogItemId: 8 }, { unit: "علبة" },
    { hasSupplierReturn: 1 }, { hasOtherInventoryReceipt: 1 }, { deliveredQuantity: 1 }, { returnedQuantity: 1 },
  ])("rejects a conflicting priced purchase without writing the operational need %j", async overrides => {
    const { db, writes, correction } = operationalFixture(overrides);
    const plan = await planIssueUnitRequests(db, correction);
    expect(plan.blockers[0]).toContain("PR-2026-60506");
    await expect(applyIssueUnitRequests(db, plan)).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  it.each([{ batchId: 5 }, { hasPricingBundle: 1 }, { accountingApprovedAt: "2026-12-01" },
    { managementApprovedAt: "2026-12-02" }])("keeps partially received purchase units for a 1:1 correction only %j", async purchase => {
    const { db, writes } = fixture({ purchase });
    const blocked = await planIssueUnitRequests(db, input);
    expect(blocked.blockers[0]).toContain("معامل 1");
    await expect(applyIssueUnitRequests(db, blocked)).rejects.toThrow();
    expect(writes).toEqual([]);
    const plan = await planIssueUnitRequests(db, { ...input, factor: 1 });
    expect(plan.blockers).toEqual([]);
    expect(plan.affected[1]).toMatchObject({ preservePurchaseUnit: true, beforeQuantity: 2, afterQuantity: 2, toUnit: input.fromUnit });
    await applyIssueUnitRequests(db, plan);
    expect(writes.some(w => /purchase|supply_links|pricing|receipt|delivery/.test(w.statement))).toBe(false);
    expect(writes[0].params).toEqual([3, input.toUnit, 16]);
  });

  it("preserves the relationship between fulfilled and remaining quantities at exact supported precision", () => {
    expect(convertOpenIssueQuantity(3, 1, 20, true)).toEqual({ before: 2, after: 40, convertedTotal: 60, convertedFulfilled: 20 });
    expect(convertOpenIssueQuantity("0.300", "0.100", 0.5, false)).toEqual({ before: 0.2, after: 0.1, convertedTotal: 0.15, convertedFulfilled: 0.05 });
    expect(() => convertOpenIssueQuantity(3, 1, 0.5, true)).toThrow();
    expect(() => convertOpenIssueQuantity(1, 2, 20, true)).toThrow();
  });

  it("rebases partial linked ticket and purchase balances while keeping their source deliveries and finance totals", async () => {
    const { db, writes } = fixture();
    const plan = await planIssueUnitRequests(db, input);
    expect(plan.blockers).toEqual([]);
    expect(plan.affected).toMatchObject([
      { kind: "ticket", id: 16, beforeQuantity: 2, afterQuantity: 40 },
      { kind: "purchase", id: 100, beforeQuantity: 2, afterQuantity: 40 },
    ]);
    expect(writes).toEqual([]);
    await applyIssueUnitRequests(db, plan);
    const ticket = writes.find(write => write.statement.includes("UPDATE ticket_team_material_needs"));
    const purchase = writes.find(write => write.statement.includes("UPDATE purchase_order_items"));
    const action = writes.find(write => write.statement.includes("UPDATE ticket_team_actions"));
    expect(ticket?.params).toEqual([60, input.toUnit, 16]);
    expect(purchase?.params).toEqual([60, input.toUnit, 20, "1.00", "2.00", 100]);
    expect(purchase?.statement).not.toMatch(/TotalCost|status|batchId/);
    expect(writes.some(write => /UPDATE (ticket_team_delivery_links|inventory_transactions|warehouse_receipt_items)/.test(write.statement))).toBe(false);
    expect(materialStockUnitApproval(
      [{ assignmentId: 5, kind: "needs_material", note: String(action?.params[0]) }],
      { id: 16, assignmentId: 5, unit: input.toUnit },
    )).toMatchObject({ deliveryIds: [50], priorIssued: 1, factor: 20, fromUnit: input.fromUnit });
  });

  it("preserves the fully received and archived purchase, rebasing only operational ticket coverage", async () => {
    const { db, writes } = fixture({ archived: true });
    const plan = await planIssueUnitRequests(db, input, { lock: true });
    expect(plan.blockers).toEqual([]);
    await applyIssueUnitRequests(db, plan);
    expect(writes.some(write => write.statement.includes("UPDATE purchase_order_items"))).toBe(false);
    expect(writes.find(write => write.statement.includes("UPDATE ticket_team_supply_links"))?.params).toEqual([40, 90]);
  });

  it("prevents every write when a request may be fulfilled from another same-unit record", async () => {
    const { db, writes } = fixture({ conflicting: true });
    const plan = await planIssueUnitRequests(db, input);
    expect(plan.blockers[0]).toContain("MT-1");
    await expect(applyIssueUnitRequests(db, plan)).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  it.each([{ priced: false, factor: 20, expected: 60 }, { priced: true, factor: 1, expected: 3 }])(
    "binds a PMV2 shortage to main stock and preserves any priced purchase (priced=$priced)", async ({ priced, factor, expected }) => {
    const writes: unknown[][] = [];
    const db = { execute: async (query: SQL) => {
      const { sql: statement, params } = dialect.sqlToQuery(query);
      if (statement.startsWith("UPDATE")) { writes.push(params); return [{ affectedRows: 1 }]; }
      if (statement.includes("FROM inventory i LEFT JOIN warehouses")) return [[
        { id: 11, warehouseId: 2, warehouseType: "main", unit: input.fromUnit, quantity: "1.000" },
      ]];
      if (statement.includes("FROM pmv2_item_actions a JOIN")) return [[
        { id: 30, taskItemId: 21, reference: "PM-1", warehouseId: 5, note: JSON.stringify({
          version: 1, route: "material_request", catalogItemId: 4, teamWarehouseId: 5, materialRequestItemId: 44,
          requestedQuantity: 3, shortageQuantity: 3, availableQuantity: 0, unit: input.fromUnit,
        }) },
      ]];
      if (statement.includes("FROM pmv2_material_request_items")) return [[
        { id: 44, status: "waiting_warehouse", requestedQuantity: "3.000", receivedWarehouseQuantity: "0.000", issuedToTeamQuantity: "0.000" },
      ]];
      if (priced && statement.includes("FROM pmv2_material_purchase_links")) return [[
        { id: 81, materialRequestItemId: 44, purchaseOrderItemId: 82, linkedQuantity: "3.000" },
      ]];
      if (priced && statement.includes("FROM purchase_order_items")) return [[
        { id: 82, reference: "PR-82", quantity: 3, unit: input.fromUnit, catalogItemId: 4, hasPricingBundle: 1 },
      ]];
      return [[]];
    } };
    const plan = await planIssueUnitRequests(db, { ...input, factor });
    expect(plan.blockers).toEqual([]);
    expect(plan.affected).toMatchObject([{ kind: "pmv2", id: 44, beforeQuantity: 3, afterQuantity: expected },
      ...(priced ? [{ kind: "purchase", id: 82, preservePurchaseUnit: true, toUnit: input.fromUnit }] : [])]);
    await applyIssueUnitRequests(db, plan);
    expect(writes).toHaveLength(2);
    expect(JSON.parse(String(writes[0][0]))).toMatchObject({ materialRequestItemId: 44, unit: input.toUnit,
      approvedStockUnit: { inventoryId: 11, warehouseId: 2, unit: input.toUnit } });
    expect(writes[1]).toEqual([expected, 0, input.toUnit, 44]);
  });
});
