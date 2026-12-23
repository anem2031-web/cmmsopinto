import { describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { getTableName } from "drizzle-orm";
import { approveIssueUnitConversion, matchCatalogIssueUnit, previewIssueUnitConversion } from "../services/inventory/issue-unit-approval";
import { checkIssueUnitReturns } from "../services/inventory/issue-unit-returns";
import { businessRpcAllowed } from "../../shared/business-role-policy";

vi.mock("../_core/catalog-unit-governance", () => ({ getActiveCatalogUnitCanonicalName: async (name: string) => name }));
vi.mock("../_core/inventory-lots", () => ({ isInventoryLotsEnabled: () => true }));
vi.mock("../services/inventory/issue-unit-request-conversion", () => ({
  planIssueUnitRequests: async () => ({ affected: [], changes: [], blockers: [] }),
  applyIssueUnitRequests: async () => {},
}));

const input = { inventoryId: 10, issueUnit: "حبة", factor: 20 };
const dialect = new MySqlDialect();

function fixture(options: { shared?: boolean; counting?: boolean; supplierReturnNumber?: string; specificationStatus?: string; rejectedQuantity?: string; rejectedRemainingQuantity?: string } = {}) {
  const item = { id: 10, unit: "كرتون", issueUnit: "كرتون", issueUnitApprovedAt: null as string | null,
    quantity: "3.000", averageCost: "100.0000", totalCostValue: "300.00", minQuantity: "1.000",
    conversionFactor: "1.0000", isFrozen: 0, linkedItemId: 21, warehouseId: 1 };
  const lots = [{ balanceId: 1, lotId: 55, lotCode: "LOT-55", catalogItemId: 21, quantity: "3.000", remainingQuantity: "3.000",
    originalQuantity: "4.000", issueUnit: "كرتون", issueUnitCost: "100.0000", conversionFactor: "1.0000",
    specificationStatus: options.specificationStatus ?? null, specificationRejectedQuantity: options.rejectedQuantity ?? null,
    specificationRejectedRemainingQuantity: options.rejectedRemainingQuantity ?? null }];
  const writes: Array<{ table: string; values?: any }> = [];
  const returns: Array<Record<string, unknown>> = [];
  const evidence: Array<Record<string, unknown>> = [];
  const db = {
    execute: vi.fn(async statement => {
      const { sql } = dialect.sqlToQuery(statement);
      if (sql.includes("SELECT id,unit,issueUnit,")) return [[{ ...item }], []];
      if (sql.includes("b.id AS balanceId")) return [lots, []];
      if (sql.includes("FROM inventory_lot_balances") && options.shared) return [[{ id: 12 }], []];
      if (sql.includes("FROM inventory_count_operations") && options.counting) return [[{ operationNumber: "CNT-22" }], []];
      if (sql.includes("FROM warehouse_returns r")) return [evidence, []];
      if (sql.includes("FROM warehouse_returns") && options.supplierReturnNumber) {
        return [[{ returnNumber: options.supplierReturnNumber }], []];
      }
      if (sql.includes("FROM warehouse_returns")) return [returns, []];
      if (sql.includes("SELECT unit FROM catalog_items")) return [[{ unit: "كرتون" }], []];
      if (sql.startsWith("UPDATE")) writes.push({ table: sql });
      if (sql.startsWith("UPDATE inventory_lots SET")) return [{ affectedRows: 1 }];
      return [[], []];
    }),
    update: (table: any) => ({ set: (values: any) => ({ where: async () => {
      writes.push({ table: getTableName(table), values });
      if (getTableName(table) === "inventory") item.issueUnitApprovedAt = "2026-11-11 10:00:00.000";
    } }) }),
    insert: (table: any) => ({ values: async (values: any) => { writes.push({ table: getTableName(table), values }); } }),
  };
  return { item, lots, db, writes, returns, evidence };
}

describe("supplier returns during warehouse unit correction", () => {
  const correction = { inventoryId: 10, issueUnit: "علبة", factor: 1 };
  function returned() {
    const f = fixture();
    Object.assign(f.item, { unit: "قطعة", issueUnit: "قطعة" });
    f.lots[0].issueUnit = "قطعة";
    f.lots[0].conversionFactor = "2.0000";
    f.returns.push({ id: 90, returnNumber: "RTN-90", lotId: 55, inventoryId: 10, returnedQuantity: 1 });
    f.evidence.push({ returnId: 90, lotId: 55, documentId: 11, documentUnit: "قطعة", movementId: 51,
      movementUnit: null, receiptItemId: 61, originalQuantity: "4.000", issueUnit: "قطعة", purchaseUnit: "صندوق",
      conversionFactor: "2.0000", receiptPurchaseUnit: "صندوق", receiptQuantity: "2.000",
      invoiceUnitCost: "180.0000", invoiceTaxAmount: "40.00", invoiceLineTotal: "400.00", caseId: null });
    return f;
  }

  it("keeps a legacy supplier document and its original invoice and lot quantities intact", async () => {
    const f = returned();
    const preview = await previewIssueUnitConversion(f.db, correction);
    expect(preview.blockers).toEqual([]);
    expect(preview.preservedReturns).toEqual([{ returnNumber: "RTN-90", lotId: 55, inventoryId: 10, quantity: 1, unit: "قطعة" }]);
    expect(JSON.stringify(preview)).not.toMatch(/invoiceUnitCost|invoiceLineTotal|originalPurchaseValue/);
    expect(f.writes).toEqual([]);
    await approveIssueUnitConversion(f.db, { ...correction, confirmationToken: preview.confirmationToken }, 9);
    expect(f.writes.filter(w => w.table.startsWith("UPDATE inventory_lots"))).toEqual([
      { table: "UPDATE inventory_lots SET issueUnit=? WHERE id IN (?)" },
    ]);
    expect(f.writes.some(w => /warehouse_returns|return_documents|supplier_return|purchase_order|warehouse_receipt|inventory_lot_balances/.test(w.table))).toBe(false);
    expect(Object.keys(f.writes.find(w => w.table === "inventory")!.values)).toEqual(["unit", "issueUnit", "issueUnitApprovedAt"]);
    expect(f.writes.find(w => w.table === "audit_logs")?.values.newValues.preservedReturns).toEqual(preview.preservedReturns);
    const reads = f.db.execute.mock.calls.map(([q]) => dialect.sqlToQuery(q).sql).filter(s => s.includes("FROM warehouse_returns"));
    expect(reads.map(s => s.includes("FOR UPDATE"))).toEqual([false, false, true, true]);
  });

  it("accepts a fully returned lot at zero stock after a documented cash refund", async () => {
    const f = returned();
    Object.assign(f.item, { quantity: "0.000", totalCostValue: "0.00" });
    Object.assign(f.lots[0], { quantity: "0.000", remainingQuantity: "0.000" });
    f.returns[0].returnedQuantity = 4;
    Object.assign(f.evidence[0], { caseId: 44, closedAt: "2026-11-01", refundId: 81, originalPurchaseValue: "400.0000" });
    const preview = await previewIssueUnitConversion(f.db, correction);
    expect(preview).toMatchObject({ blockers: [], after: { unit: "علبة", quantity: 0 } });
    await approveIssueUnitConversion(f.db, { ...correction, confirmationToken: preview.confirmationToken }, 9);
    expect(f.writes.find(w => w.table === "audit_logs")?.values.newValues.totalCostValue).toBe("0.00");
  });

  it.each([{ caseId: 1 }, { caseId: 1, closedAt: "2026-11-01" },
    { caseId: 1, closedAt: "2026-11-01", refundId: 4, originalPurchaseValue: "100.0000", replacementId: 1 },
    { caseId: 1, closedAt: "2026-11-01", refundId: 4, originalPurchaseValue: "100.0000", parentReplacementPlanId: 1 },
    { caseId: 1, closedAt: "2026-11-01", refundId: 4, originalPurchaseValue: "101.0000" },
    { movementId: null }, { movementUnit: "علبة" }, { documentUnit: "كيس" }, { documentId: null },
    { invoiceLineTotal: "500.00" }, { conversionFactor: "1.0000" }, { receiptPurchaseUnit: "قطعة" },
  ])("blocks incompatible evidence %j", async changes => {
    const f = returned();
    Object.assign(f.evidence[0], changes);
    const preview = await previewIssueUnitConversion(f.db, correction);
    expect(preview.blockers[0]).toContain("RTN-90");
    await expect(approveIssueUnitConversion(f.db, { ...correction, confirmationToken: preview.confirmationToken }, 9))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toEqual([]);
  });

  it("sums prior returns per lot, rejects changed evidence and prevents overcounting", async () => {
    const f = returned();
    Object.assign(f.item, { quantity: "2.000", totalCostValue: "200.00" });
    Object.assign(f.lots[0], { quantity: "2.000", remainingQuantity: "2.000" });
    f.returns.push({ ...f.returns[0], id: 91, returnNumber: "RTN-91" });
    f.evidence.push({ ...f.evidence[0], returnId: 91, documentId: 12, movementId: 52 });
    const preview = await previewIssueUnitConversion(f.db, correction);
    expect(preview.blockers).toEqual([]);
    expect(preview.preservedReturns).toHaveLength(2);
    f.evidence[1].documentId = 13;
    await expect(approveIssueUnitConversion(f.db, { ...correction, confirmationToken: preview.confirmationToken }, 9))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toEqual([]);
    f.returns[1].returnedQuantity = 2;
    expect((await previewIssueUnitConversion(f.db, correction)).blockers[0]).toContain("مجموع المرتجعات");
    f.evidence.push(f.evidence[0]);
    expect((await previewIssueUnitConversion(f.db, correction)).blockers[0]).toContain("RTN-90");
  });

  it("loads distinct lots and their evidence in bounded chunks without reading one document per row", async () => {
    const f = returned();
    const lots = Array.from({ length: 501 }, (_, i) => ({ ...f.lots[0], lotId: i + 1, inventoryId: 10 }));
    const sizes: number[] = [];
    const db = { execute: async (statement: Parameters<typeof dialect.sqlToQuery>[0]) => {
      const { sql, params } = dialect.sqlToQuery(statement);
      sizes.push(params.length);
      expect(sql).toContain("sourceDeliveryDocumentId IS NULL");
      return [params.map(id => sql.includes("AS documentId")
        ? { ...f.evidence[0], returnId: id, lotId: id }
        : { ...f.returns[0], id, lotId: id })];
    } };
    const result = await checkIssueUnitReturns(db, [...lots, ...lots], 1, false);
    expect(result.history).toHaveLength(501);
    expect(sizes).toEqual([500, 1, 500, 1]);
  });
});

describe("warehouse issue unit approval", () => {
  it("previews without writes, converts stock and lot values on confirmation, and rejects repetition", async () => {
    const f = fixture();
    const preview = await previewIssueUnitConversion(f.db, input);
    expect(preview).toMatchObject({ before: { quantity: 3, unit: "كرتون" }, after: { quantity: 60, unit: "حبة" }, blockers: [] });
    expect(f.writes).toHaveLength(0);
    const confirmed = { ...input, confirmationToken: preview.confirmationToken };
    await approveIssueUnitConversion(f.db, confirmed, 9);
    expect(f.writes).toContainEqual(expect.objectContaining({ table: expect.stringContaining("SET t.unitSnapshot=") }));
    expect(f.writes).toContainEqual({ table: "inventory_lot_balances", values: { quantity: "60.000" } });
    expect(f.writes).toContainEqual({ table: "inventory_lots", values: expect.objectContaining({ issueUnit: "حبة", issueUnitCost: "5.0000", originalQuantity: "80.000" }) });
    expect(f.writes).toContainEqual({ table: "inventory", values: expect.objectContaining({ quantity: 60, averageCost: "5.0000", minQuantity: 20 }) });
    expect(f.writes).toContainEqual({ table: "audit_logs", values: expect.objectContaining({ userId: 9, newValues: expect.objectContaining({ totalCostValue: "300.00", factor: 20 }) }) });
    await expect(approveIssueUnitConversion(f.db, confirmed, 9)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  describe("correction to the existing lot unit", () => {
    const correction = { inventoryId: 10, issueUnit: "كيس", factor: 1 };
    function example(options: Parameters<typeof fixture>[0] = {}) {
      const f = fixture(options);
      Object.assign(f.item, { unit: "قطعة", issueUnit: "قطعة", quantity: "2.000", totalCostValue: "200.00" });
      Object.assign(f.lots[0], { lotCode: "LOT-2026-00417", issueUnit: "كيس", quantity: "2.000", remainingQuantity: "2.000" });
      return f;
    }

    it("only corrects the inventory label and keeps previously correct lot and monetary data", async () => {
      const f = example();
      const preview = await previewIssueUnitConversion(f.db, correction);
      expect(preview).toMatchObject({ correctUnitOnly: true, blockers: [],
        before: { quantity: 2, unit: "قطعة" }, after: { quantity: 2, unit: "كيس" } });
      expect(f.writes).toEqual([]);
      const confirmed = { ...correction, confirmationToken: preview.confirmationToken };
      await approveIssueUnitConversion(f.db, confirmed, 9);
      expect(f.writes.filter(w => w.table === "inventory")).toEqual([{
        table: "inventory", values: { unit: "كيس", issueUnit: "كيس", issueUnitApprovedAt: expect.anything() },
      }]);
      expect(f.writes.some(w => /^(?:UPDATE )?(?:inventory_lots|inventory_lot_balances|catalog_items)\b/i.test(w.table))).toBe(false);
      expect(f.writes.find(w => w.table === "audit_logs")?.values).toMatchObject({
        userId: 9, entityId: 10, oldValues: { unit: "قطعة", quantity: 2, totalCostValue: "200.00" },
        newValues: { unit: "كيس", quantity: 2, totalCostValue: "200.00", factor: 1, correctUnitOnly: true, lotIds: [55] },
      });
      await expect(approveIssueUnitConversion(f.db, confirmed, 9)).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("reconciles all matching lots together, rounding only the final sum to cents", async () => {
      const f = example();
      Object.assign(f.lots[0], { quantity: "1.000", remainingQuantity: "1.000", issueUnitCost: "80.0050" });
      f.lots.push({ ...f.lots[0], balanceId: 2, lotId: 56, lotCode: "LOT-56", issueUnitCost: "119.9950" });
      expect(await previewIssueUnitConversion(f.db, correction)).toMatchObject({ correctUnitOnly: true, blockers: [] });
      f.lots[1].issueUnit = "قطعة";
      expect((await previewIssueUnitConversion(f.db, correction)).blockers).toHaveLength(1);
      f.lots[1].issueUnit = "";
      expect((await previewIssueUnitConversion(f.db, correction)).blockers).toHaveLength(1);
    });

    it.each([
      ["قيمة الرصيد", { totalCostValue: "200.01" }, {}],
      ["قيمة الرصيد", { averageCost: "80.0000" }, {}],
      ["قيمة الرصيد", {}, { issueUnitCost: "100.0100" }],
      ["مجموع أرصدة", { quantity: "4.000" }, {}],
      ["المتبقي المسجل", {}, { remainingQuantity: "1.000" }],
      ["راجع كمية", {}, { originalQuantity: "1.000" }],
      ["راجع الربط", {}, { catalogItemId: 99 }],
      ["وحدة اللوت", {}, { issueUnit: "علبة" }],
    ] as const)("blocks inconsistent stock or lot data (%s)", async (reason, row, lot) => {
      const f = example();
      Object.assign(f.item, row);
      Object.assign(f.lots[0], lot);
      const preview = await previewIssueUnitConversion(f.db, correction);
      expect(preview.blockers).toContainEqual(expect.stringContaining(reason));
      expect(preview.correctUnitOnly).toBeUndefined();
      await expect(approveIssueUnitConversion(f.db, { ...correction, confirmationToken: preview.confirmationToken }, 9))
        .rejects.toMatchObject({ code: "CONFLICT" });
      expect(f.writes).toEqual([]);
    });

    it("keeps the conversion and same-unit factor guards", async () => {
      const f = example();
      const preview = await previewIssueUnitConversion(f.db, { ...correction, factor: 5 });
      expect(preview.blockers[0]).toContain("وحدة اللوت");
      await expect(previewIssueUnitConversion(f.db, { ...correction, issueUnit: "قطعة", factor: 5 }))
        .rejects.toThrow("معامل التحويل لنفس الوحدة");
    });

    it("preserves the shared lot, supplier return, inspection and inventory count guards", async () => {
      const f = example({ shared: true, counting: true, supplierReturnNumber: "RTN-55", specificationStatus: "partial" });
      const preview = await previewIssueUnitConversion(f.db, correction);
      for (const reason of ["سجل مخزون آخر", "RTN-55", "رفض جزء منها", "CNT-22"])
        expect(preview.blockers).toContainEqual(expect.stringContaining(reason));
      expect(preview.correctUnitOnly).toBeUndefined();
      await expect(approveIssueUnitConversion(f.db, { ...correction, confirmationToken: preview.confirmationToken }, 9))
        .rejects.toMatchObject({ code: "CONFLICT" });
      expect(f.writes).toEqual([]);
    });

    it("requires a fresh preview when any matched lot changes even if values still reconcile", async () => {
      const f = example();
      const preview = await previewIssueUnitConversion(f.db, correction);
      f.lots[0].originalQuantity = "5.000";
      await expect(approveIssueUnitConversion(f.db, { ...correction, confirmationToken: preview.confirmationToken }, 9))
        .rejects.toThrow("تغير الرصيد");
      expect(f.writes).toEqual([]);
    });
  });

  it("blocks inconsistent lots and requires a new preview after stock changes", async () => {
    const f = fixture();
    const preview = await previewIssueUnitConversion(f.db, input);
    f.lots[0].quantity = "2.000";
    expect((await previewIssueUnitConversion(f.db, input)).blockers[0]).toContain("مجموع أرصدة اللوتات 2");
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken }, 9)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toHaveLength(0);
  });

  it("prevents mixing earlier supplier returns with a different lot unit", async () => {
    const f = fixture({ supplierReturnNumber: "RTN-55" });
    const preview = await previewIssueUnitConversion(f.db, input);
    expect(preview.blockers).toEqual([expect.stringContaining("RTN-55")]);
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken }, 9))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toHaveLength(0);
  });

  it("allows recording approval at factor one and makes matching the catalog a distinct action", async () => {
    const f = fixture();
    const sameUnit = { ...input, issueUnit: "كرتون", factor: 1 };
    const preview = await previewIssueUnitConversion(f.db, sameUnit);
    await approveIssueUnitConversion(f.db, { ...sameUnit, confirmationToken: preview.confirmationToken }, 9);
    expect(f.writes.some(write => write.table === "inventory_lot_balances")).toBe(false);
    expect(f.writes.some(write => write.table.includes("UPDATE catalog_items"))).toBe(false);
    f.item.issueUnit = "حبة";
    await expect(matchCatalogIssueUnit(f.db, { inventoryId: 10, expectedCatalogUnit: "علبة" }, 9)).rejects.toMatchObject({ code: "CONFLICT" });
    await matchCatalogIssueUnit(f.db, { inventoryId: 10, expectedCatalogUnit: "كرتون" }, 9);
    expect(f.writes).toContainEqual({ table: "catalog_audit_logs", values: expect.objectContaining({ entityId: 21 }) });
  });

  it.each(["9.000", "0.000"])("does not reinterpret a partial inspection's original rejected quantity when its reserve is %s", async rejectedRemainingQuantity => {
    const f = fixture({ specificationStatus: "partial", rejectedQuantity: "9.000", rejectedRemainingQuantity });
    const preview = await previewIssueUnitConversion(f.db, input);
    expect(preview.blockers).toContainEqual(expect.stringContaining("رفض جزء منها"));
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken }, 9))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toHaveLength(0);
  });

  it("rechecks the partial decision when confirming a preview made before the inspection", async () => {
    const f = fixture();
    const preview = await previewIssueUnitConversion(f.db, input);
    f.lots[0].specificationStatus = "partial";
    f.lots[0].specificationRejectedQuantity = "1.000";
    f.lots[0].specificationRejectedRemainingQuantity = "1.000";
    await expect(approveIssueUnitConversion(f.db, { ...input, confirmationToken: preview.confirmationToken }, 9))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.writes).toHaveLength(0);
  });

  it("grants the three endpoints to active warehouse accounts among guarded roles", () => {
    const endpoints = [
      ["query", "inventory.previewIssueUnitConversion"], ["mutation", "inventory.approveIssueUnitConversion"],
      ["mutation", "inventory.matchCatalogIssueUnit"],
    ] as const;
    for (const [type, path] of endpoints) {
      expect(businessRpcAllowed({ id: 9, role: "warehouse", isActive: 1 }, type, path)).toBe(true);
      expect(businessRpcAllowed({ id: 9, role: "warehouse", isActive: 0 }, type, path)).toBe(false);
      expect(businessRpcAllowed({ id: 9, role: "accountant", isActive: 1 }, type, path)).toBe(false);
    }
  });
});
