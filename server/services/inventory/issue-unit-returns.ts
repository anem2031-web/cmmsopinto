import { sql, type SQL } from "drizzle-orm";
import { groupReadRows, readScopeChunks } from "../../_core/authz/read-batch";
import { valueReturnedQuantity, type InvoiceLotSource } from "../../supplier-return-followup/valuation";
import type { LotRow } from "./issue-unit-approval";

type Returned = {
  id: number; returnNumber: string; inventoryId: number; lotId: number; returnedQuantity: number;
  receiptId: number | null; purchaseOrderId: number | null; purchaseOrderItemId: number | null;
};
type Evidence = InvoiceLotSource & {
  returnId: number; documentId: number | null; documentUnit: string | null;
  movementId: number | null; movementUnit: string | null; caseId: number | null;
  closedAt: string | null; refundId: number | null; replacementId: number | null;
  parentReplacementPlanId: number | null; originalPurchaseValue: string | null;
};
const list = (ids: number[]) => sql.join(ids.map(id => sql`${id}`), sql`,`);

// Return valuation accumulates stock quantities per lot. A label correction
// must not rebase any of those quantities, including fully returned lots.
export async function checkIssueUnitReturns(
  db: { execute(query: SQL): Promise<unknown> },
  balances: Array<LotRow & { inventoryId: number }>, factor: number, lock: boolean,
) {
  const suffix = lock ? sql` FOR UPDATE` : sql``;
  async function read<T>(query: SQL): Promise<T[]> {
    const result = await db.execute(query);
    if (!Array.isArray(result) || !Array.isArray(result[0])) throw Error("تعذّر التحقق من مرتجعات المورد");
    return result[0];
  }
  const stock = new Map(balances.map(b => [`${b.inventoryId}/${b.lotId}`, b]));
  const returns = await readScopeChunks(balances.map(b => b.lotId), ids => read<Returned>(sql`
    SELECT id,returnNumber,inventoryId,lotId,returnedQuantity,receiptId,purchaseOrderId,purchaseOrderItemId FROM warehouse_returns
    WHERE lotId IN (${list(ids)}) AND sourceDeliveryDocumentId IS NULL ORDER BY lotId,id${suffix}`));
  if (!returns.length) return { history: [], blockers: [] };
  const fail = (row: Returned, reason: string) => ({
    history: [], blockers: [`مرتجع المورد (${row.returnNumber}) — ${reason}`],
  });
  if (factor !== 1) return fail(returns[0], "تغيير الكمية يؤثر على حسابات المرتجع. يُسمح بتصحيح التسمية فقط بمعامل 1.");
  const missing = returns.find(r => !Number.isSafeInteger(r.id) || r.id <= 0 || !stock.has(`${r.inventoryId}/${r.lotId}`));
  if (missing) return fail(missing, "تعذّر ربط المرتجع بسجل المخزون الأصلي.");
  const evidence = await readScopeChunks(returns.map(r => r.id), ids => read<Evidence>(sql`
    SELECT r.id AS returnId,d.id AS documentId,
      CASE WHEN d.returnNumber=r.returnNumber AND d.returnedQuantity=r.returnedQuantity THEN d.unit END AS documentUnit,
      CASE WHEN t.inventoryId=r.inventoryId AND t.type='out' AND t.transactionType='return' AND t.quantity=r.returnedQuantity
        AND t.receiptId=r.receiptId AND t.purchaseOrderItemId <=> r.purchaseOrderItemId THEN t.id END AS movementId,
      t.unitSnapshot AS movementUnit,l.id AS lotId,l.receiptItemId,
      l.originalQuantity,l.conversionFactor,l.purchaseUnit,l.issueUnit,
      i.receivedQuantity AS receiptQuantity,i.purchaseUnit AS receiptPurchaseUnit,
      i.unitCost AS invoiceUnitCost,i.taxAmount AS invoiceTaxAmount,i.lineTotal AS invoiceLineTotal,
      c.id AS caseId,c.closedAt,c.originalPurchaseValue,c.parentReplacementPlanId,
      p.id AS replacementId,s.id AS refundId
    FROM warehouse_returns r
    JOIN inventory_lots l ON l.id=r.lotId AND l.sourceType='receipt' AND l.receiptId=r.receiptId
      AND l.purchaseOrderId <=> r.purchaseOrderId AND l.purchaseOrderItemId <=> r.purchaseOrderItemId
    JOIN warehouse_receipts h ON h.id=l.receiptId AND h.status='confirmed' AND h.purchaseOrderId <=> r.purchaseOrderId
    JOIN warehouse_receipt_items i ON i.id=l.receiptItemId AND i.receiptId=h.id
      AND i.purchaseOrderItemId <=> r.purchaseOrderItemId
      AND (l.catalogItemId IS NULL OR i.catalogItemId IS NULL OR l.catalogItemId=i.catalogItemId)
    LEFT JOIN return_documents d ON d.returnId=r.id
    LEFT JOIN inventory_transactions t ON t.lotId=r.lotId AND t.returnId=r.id
    LEFT JOIN supplier_return_cases c ON c.returnId=r.id
    LEFT JOIN supplier_return_replacement_plans p ON p.caseId=c.id
    LEFT JOIN supplier_return_settlements s ON s.caseId=c.id AND s.type='cash_refund' AND s.status='completed'
      AND s.operationKey=CONCAT('cash-refund:',c.id) AND s.amount=c.originalPurchaseValue
      AND s.currency='SAR' AND s.valuationBasis='tax_inclusive'
      AND c.handoverStatus='accepted' AND c.resolution='refund' AND c.creatorDecision='cancel'
      AND c.currency='SAR' AND c.valuationBasis='tax_inclusive'
      AND c.creatorId IS NOT NULL AND c.returnedQuantity=r.returnedQuantity AND TRIM(c.returnedUnit)=TRIM(l.issueUnit)
      AND c.lotId=l.id AND c.inventoryId=r.inventoryId AND c.receiptId=h.id AND c.receiptItemId=i.id
      AND c.purchaseOrderId <=> r.purchaseOrderId AND c.purchaseOrderItemId <=> r.purchaseOrderItemId
    WHERE r.id IN (${list(ids)}) AND r.sourceDeliveryDocumentId IS NULL ORDER BY r.id${suffix}`));
  const details = groupReadRows(evidence, e => e.returnId);
  const totals = new Map<number, number>();
  const history = [];
  for (const row of returns) {
    const lot = stock.get(`${row.inventoryId}/${row.lotId}`);
    const matches = details.get(row.id);
    const e = matches?.[0];
    const unit = lot?.issueUnit?.trim();
    if (!lot || !unit || !e || matches?.length !== 1 || e.lotId !== row.lotId ||
        !e.documentId || !e.movementId || e.documentUnit?.trim() !== unit || e.issueUnit?.trim() !== unit ||
        (e.movementUnit != null && e.movementUnit.trim() !== unit))
      return fail(row, "راجع تطابق سند المرتجع وحركة المخزون ودفعة الاستلام قبل تغيير الوحدة.");
    if (e.caseId != null && (!e.closedAt || !e.refundId || e.replacementId != null || e.parentReplacementPlanId != null))
      return fail(row, "المرتجع قيد المتابعة أو مرتبط ببديل أو لم يثبت إغلاق تسويته المالية.");
    const prior = totals.get(row.lotId) ?? 0;
    const total = prior + Number(row.returnedQuantity);
    if (Number(e.originalQuantity) !== Number(lot.originalQuantity) || Number(e.conversionFactor) !== Number(lot.conversionFactor) ||
        !Number.isSafeInteger(row.returnedQuantity) || row.returnedQuantity <= 0 ||
        total * 1000 + Math.round(Number(lot.remainingQuantity) * 1000) > Math.round(Number(lot.originalQuantity) * 1000))
      return fail(row, "مجموع المرتجعات والرصيد المتبقي لا يتوافق مع كمية الدفعة الأصلية.");
    const value = valueReturnedQuantity(e, String(row.returnedQuantity), String(prior));
    if (value.originalPurchaseValue == null || (e.caseId != null &&
        (e.originalPurchaseValue == null || Number(e.originalPurchaseValue) !== Number(value.originalPurchaseValue))))
      return fail(row, "راجع كمية الفاتورة ومعامل التحويل وقيمة المرتجع قبل اعتماد الوحدة.");
    totals.set(row.lotId, total);
    history.push({ row, evidence: e, unit });
  }
  return { history, blockers: [] };
}
