import { getTableName, type SQL } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { describe, expect, it, vi } from "vitest";
import { approveIssueUnitConversion, previewIssueUnitConversion } from "../services/inventory/issue-unit-approval";
import { loadSharedUnits } from "../services/inventory/issue-unit-shared";

vi.mock("../_core/catalog-unit-governance", () => ({ getActiveCatalogUnitCanonicalName: async (name: string) => name }));
vi.mock("../_core/inventory-lots", () => ({ isInventoryLotsEnabled: () => true }));
vi.mock("../_core/db/client", () => ({ getDb: () => { throw Error("Database access forbidden"); } }));

const input = { inventoryId: 10, issueUnit: "علبة", factor: 1 };
const dialect = new MySqlDialect();
const member = (id: number, quantity: number) => ({
  id, linkedItemId: 8, unit: "قطعة", issueUnit: "قطعة", isFrozen: 0, warehouseId: id, storeId: id,
  warehouseType: id === 10 ? "main" : "branch", warehouseName: "مخزن " + id,
  issueUnitApprovedAt: null as string | null, quantity, minQuantity: 0,
  conversionFactor: "1.0000", averageCost: "2.0000", totalCostValue: (quantity * 2).toFixed(2),
});
const balance = (id: number, inventoryId: number, lotId: number, n: number, total: number) => ({
  balanceId: id, inventoryId, lotId, lotCode: "LOT-" + lotId, quantity: n.toFixed(3), catalogItemId: 8,
  originalQuantity: total.toFixed(3), remainingQuantity: total.toFixed(3), issueUnit: "قطعة",
  issueUnitCost: "2.0000", conversionFactor: "1.0000", specificationStatus: "" as string,
});

function fixture() {
  const members = [member(10, 3), member(20, 8), member(30, 4), member(40, 1)];
  const balances = [balance(1, 10, 5, 3, 10), balance(2, 20, 5, 7, 10),
    balance(3, 20, 6, 1, 5), balance(4, 30, 6, 4, 5), balance(5, 40, 7, 1, 1)];
  const flags = { count: false, supplier: false, priced: false, shortWrite: false, external: false };
  const writes: { sql: string; params: unknown[] }[] = [];
  const readSql: string[] = [];
  const audit: any[] = [];
  const db = {
    async execute(query: SQL) {
      const { sql: s, params } = dialect.sqlToQuery(query);
      if (s.startsWith("UPDATE")) {
        writes.push({ sql: s, params });
        const n = s.startsWith("UPDATE inventory SET") ? (flags.shortWrite ? 1 : params.length - 2)
          : s.startsWith("UPDATE inventory_lots SET") ? params.length - 1 : 1;
        return [{ affectedRows: n }];
      }
      readSql.push(s);
      const result = (rows: unknown[]) => [rows, []];
      if (s.includes("SELECT id FROM catalog_items")) return result([{ id: 8 }]);
      if (s.includes("SELECT id,unit,issueUnit,")) return result(members.filter(m => m.id === params[0]));
      if (s.includes("b.id AS balanceId,b.lotId")) return result(balances.filter(b => b.inventoryId === params[0]));
      if (s.includes("SELECT id FROM inventory_lot_balances")) return result([{ id: 2 }]);
      if (s.includes("SELECT b.id,b.inventoryId,b.lotId")) return result(balances.map(b => ({ id: b.balanceId, ...b })));
      if (s.includes("w.nameAr AS warehouseName")) return result(members.filter(m => params.includes(m.id)));
      if (s.includes("SELECT b.id AS balanceId,b.inventoryId")) {
        const found = balances.filter(b => params.includes(b.lotId));
        if (flags.external) found.push(balance(100, 999, 5, 0, 10));
        return result(found);
      }
      if (s.includes("FROM warehouse_returns r")) return result([{
        returnId: 64, lotId: 6, documentId: 19, documentUnit: "قطعة", movementId: 99, movementUnit: "قطعة",
        receiptItemId: 21, originalQuantity: "6.000", issueUnit: "قطعة", purchaseUnit: "قطعة", conversionFactor: "1.0000",
        receiptPurchaseUnit: "قطعة", receiptQuantity: "6.000", invoiceUnitCost: "2.0000", invoiceTaxAmount: "0.00",
        invoiceLineTotal: "12.00", caseId: null,
      }]);
      if (s.includes("FROM warehouse_returns")) return result(flags.supplier && params.includes(6)
        ? [{ id: 64, returnNumber: "RTN-6", lotId: 6, inventoryId: 30, returnedQuantity: 1 }] : []);
      if (s.includes("FROM inventory_count_operations")) return result(flags.count && params.includes(30) ? [{ operationNumber: "CNT-30" }] : []);
      if (s.includes("FROM inventory i LEFT JOIN warehouses")) return result(members);
      if (s.includes("FROM ticket_team_material_needs n JOIN")) return result([{
        id: 16, assignmentId: 71, warehouseId: 20, materialRound: 1, originalItemName: "حبل", reference: "MT-16",
        requestedQuantity: 50, usedQuantity: null,
      }]);
      if (s.includes("FROM ticket_team_actions")) return result([{ id: 31, assignmentId: 71,
        note: JSON.stringify({ type: "ticket_material_need", round: 1, originalName: "حبل", catalogItemId: 8, shortage: 50 }) }]);
      if (s.includes("FROM ticket_team_supply_links") || s.includes("FROM ticket_team_delivery_links") ||
          s.includes("FROM pmv2_item_actions") || s.includes("FROM information_schema.COLUMNS")) return result([]);
      if (s.includes("SELECT DISTINCT purchaseOrderItemId")) return result(flags.priced && params.includes(10) ? [{purchaseOrderItemId: 92}] : []);
      if (s.includes("FROM purchase_order_items")) return result([{ id: 92, reference: "PR-92", unit: "قطعة",
        catalogItemId: 8, quantity: 4, receivedQuantity: 1, hasPricingBundle: 1, hasOtherInventoryReceipt: 0 }]);
      if (s.includes("SELECT t.inventoryId,t.id")) return result([{inventoryId: 20, id: 93}]);
      throw Error(s);
    },
    insert(table: any) {
      expect(getTableName(table)).toBe("audit_logs");
      return { values: (entries: any[]) => { audit.push(...entries); } };
    },
  };
  return { db, members, balances, flags, writes, readSql, audit };
}

describe("shared lot unit correction", () => {
  it("collects indirect stores, excludes unrelated stock, processes a shared need and each lot only once", async () => {
    const f = fixture();
    const preview = await previewIssueUnitConversion(f.db, input);
    expect(preview.blockers).toEqual([]);
    expect(preview.linkedStock?.map(m => [m.id, m.quantity])).toEqual([[10, 3], [20, 8], [30, 4]]);
    expect(preview.requests).toMatchObject([{ reference: "MT-16", beforeQuantity: 50, afterQuantity: 50 }]);
    expect(f.writes).toEqual([]);
    expect(f.readSql.some(s => s.includes("FOR UPDATE"))).toBe(false);
    f.readSql.length = 0;
    await approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken, confirmShared: true }, 11);
    expect(f.readSql.find(s => s.includes("w.nameAr AS warehouseName"))).toContain("FOR UPDATE");
    expect(f.readSql.find(s => s.includes("b.id AS balanceId,b.inventoryId"))).toContain("FOR UPDATE");
    expect(f.writes.filter(w => w.sql.startsWith("UPDATE inventory_lots SET")).map(w => w.params)).toEqual([["علبة", 5, 6]]);
    expect(f.writes.find(w => w.sql.startsWith("UPDATE inventory SET"))?.params).toEqual(["علبة", "علبة", 10, 20, 30]);
    expect(f.writes.some(w => /UPDATE inventory_lot_balances|SET quantity=|SET averageCost=/.test(w.sql))).toBe(false);
    expect(f.writes.filter(w => w.sql.startsWith("UPDATE ticket_team_material_needs"))).toHaveLength(1);
    expect(f.writes.filter(w => w.sql.includes("SET t.unitSnapshot=")).length).toBe(5);
    expect(f.audit.map(a => a.entityId)).toEqual([10, 20, 30]);
    expect(f.audit[1]).toMatchObject({ userId: 11, oldValues: { unit: "قطعة", quantity: 8, totalCostValue: "16.00" },
      newValues: { unit: "علبة", quantity: 8, totalCostValue: "16.00", lastMovementId: 93, factor: 1, lotIds: [5, 6] } });
  });

  it("allows a zero balance at a linked store and avoids rewriting lots already in the requested unit", async () => {
    const f = fixture();
    f.members[2] = member(30, 0);
    f.balances[2] = balance(3, 20, 6, 1, 1);
    f.balances[3] = balance(4, 30, 6, 0, 1);
    for (const b of f.balances) b.issueUnit = input.issueUnit;
    const preview = await previewIssueUnitConversion(f.db, input);
    expect(preview.blockers).toEqual([]);
    expect(preview.linkedStock?.[2].quantity).toBe(0);
    await approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken, confirmShared: true }, 11);
    expect(f.writes.some(w => w.sql.startsWith("UPDATE inventory_lots SET"))).toBe(false);
  });

  it("checks an indirect store's return once and records its original unit only on that member", async () => {
    const f = fixture();
    f.flags.supplier = true;
    for (const lot of f.balances.filter(b => b.lotId === 6)) lot.originalQuantity = "6.000";
    const preview = await previewIssueUnitConversion(f.db, input);
    expect(preview.blockers).toEqual([]);
    expect(preview.preservedReturns).toEqual([{ returnNumber: "RTN-6", lotId: 6, inventoryId: 30, quantity: 1, unit: "قطعة" }]);
    await approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken, confirmShared: true }, 11);
    expect(f.audit.map(a => a.newValues.preservedReturns)).toEqual([undefined, undefined, preview.preservedReturns]);
    expect(f.writes.some(w => /warehouse_returns|return_documents|supplier_return|warehouse_receipt|SET quantity=/.test(w.sql))).toBe(false);
  });

  const conflicts: [string, (f: ReturnType<typeof fixture>) => void][] = [
    ["CNT-30", f => { f.flags.count = true; }],
    ["RTN-6", f => { f.flags.supplier = true; }],
    ["روابط المخزون", f => { f.flags.external = true; }],
    ["روابط المخزون", f => { f.members[2].isFrozen = 1; }],
    ["روابط المخزون", f => { f.members[2].linkedItemId = 7; }],
    ["سبق اعتماد", f => { f.members[2].issueUnitApprovedAt = "2026-11-01"; }],
    ["وحدة سجل", f => { f.members[2].issueUnit = "كيس"; }],
    ["راجع وحدة", f => { f.balances[2].issueUnit = "كيس"; }],
    ["رفض جزء", f => { f.balances[2].specificationStatus = "partial"; }],
    ["مجموع أرصدة", f => { f.members[1].quantity = 7; }],
    ["الكمية المتبقية", f => { f.balances[2].remainingQuantity = "6.000"; }],
    ["قيمة الرصيد", f => { f.members[1].totalCostValue = "16.01"; }],
  ];
  it.each(conflicts)("denies the whole approval when a linked record conflicts (%s)", async (message, modify) => {
    const f = fixture();
    modify(f);
    const preview = await previewIssueUnitConversion(f.db, input);
    expect(preview.blockers.join(" ")).toContain(message);
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken, confirmShared: true }, 11))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toEqual([]);
  });

  it("includes a protected purchase in confirmation and audit without changing its unit", async () => {
    const f = fixture();
    const initial = await previewIssueUnitConversion(f.db, input);
    f.flags.priced = true;
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: initial.confirmationToken, confirmShared: true }, 11))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toEqual([]);
    const preview = await previewIssueUnitConversion(f.db, input);
    expect(preview.blockers).toEqual([]);
    expect(preview.requests).toContainEqual(expect.objectContaining({ reference: "PR-92", preservePurchaseUnit: true,
      beforeQuantity: 3, afterQuantity: 3, fromUnit: "قطعة", toUnit: "قطعة" }));
    await approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken, confirmShared: true }, 11);
    expect(f.writes.some(w => /purchase|pricing/.test(w.sql))).toBe(false);
    expect(f.audit[0].newValues.requests).toEqual(preview.requests);
  });

  it("rejects other factors and requires a new preview after any indirect row changes", async () => {
    const f = fixture();
    expect((await previewIssueUnitConversion(f.db, { ...input, factor: 2 })).blockers.join(" ")).toContain("معامل 1");
    const preview = await previewIssueUnitConversion(f.db, input);
    f.members[2].minQuantity = 1;
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken, confirmShared: true }, 11))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toEqual([]);
  });

  it("rejects single-record confirmation from a client that did not acknowledge the group", async () => {
    const f = fixture();
    const preview = await previewIssueUnitConversion(f.db, input);
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken }, 11))
      .rejects.toThrow("الاعتماد الجماعي");
    expect(f.writes).toEqual([]);
  });

  it("propagates any short stock write to the transaction boundary", async () => {
    const f = fixture();
    const preview = await previewIssueUnitConversion(f.db, input);
    f.flags.shortWrite = true;
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken, confirmShared: true }, 11))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.audit).toEqual([]);
  });

  it("loads by bounded sets, including more than 500 stores and repeated lot IDs", async () => {
    const f = fixture();
    f.members.length = f.balances.length = 0;
    for (let i = 1; i <= 501; i++) {
      f.members.push(member(i, 2));
      f.balances.push(balance(i, i, 1, 1, 501), balance(i+501, i, i+1, 1, 1));
    }
    const scope = await loadSharedUnits(f.db, f.members[0], "قطعة", "علبة", false);
    expect(scope).toMatchObject({ members: expect.any(Array) });
    expect(f.readSql).toHaveLength(5);
  });
});
