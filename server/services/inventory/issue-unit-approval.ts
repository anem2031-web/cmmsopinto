import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { eq, sql, type SQL } from "drizzle-orm";
import { auditLogs, catalogAuditLogs, inventory, inventoryLotBalances, inventoryLots } from "../../../drizzle/schema";
import { getActiveCatalogUnitCanonicalName } from "../../_core/catalog-unit-governance";
import { catalogAuditJson } from "../../_core/catalog-audit";
import { isInventoryLotsEnabled } from "../../_core/inventory-lots";
import { applyIssueUnitRequests, planIssueUnitRequests } from "./issue-unit-request-conversion";

import { groupReadRows, readScopeChunks, READ_SCOPE_CHUNK_SIZE } from "../../_core/authz/read-batch";
import { loadSharedUnits, type SharedUnitScope } from "./issue-unit-shared";
import { checkIssueUnitReturns } from "./issue-unit-returns";

type UnitApprovalInput = { inventoryId: number; issueUnit: string; factor: number };
export type InventoryRow = Pick<typeof inventory.$inferSelect,
  "id" | "unit" | "issueUnit" | "issueUnitApprovedAt" | "quantity" | "averageCost" |
  "totalCostValue" | "minQuantity" | "conversionFactor" | "isFrozen" | "linkedItemId" | "warehouseId">;
export type LotRow = {
  balanceId: number; lotId: number; lotCode: string | null; catalogItemId: number | null; quantity: string;
  originalQuantity: string; remainingQuantity: string; issueUnit: string | null;
  issueUnitCost: string; conversionFactor: string;
  specificationStatus?: string | null; specificationRejectedQuantity?: string | null; specificationRejectedRemainingQuantity?: string | null;
};
const zero = BigInt(0);
const fourDecimalScale = BigInt(10_000);
const quantityCostToCents = BigInt(100_000);

async function read<Row>(db: { execute: (query: SQL) => Promise<unknown> }, query: SQL): Promise<Row[]> {
  const result = await db.execute(query);
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw Error("تعذر قراءة بيانات تحويل الوحدة");
  return result[0];
}

function scaled(value: string | number, digits: number) {
  const [whole, fraction = ""] = String(value).split(".");
  return BigInt(whole + fraction.padEnd(digits, "0"));
}

function roundedDivision(value: bigint, divisor: bigint) {
  return (value + divisor / BigInt(2)) / divisor;
}

// A label correction keeps the existing balances and cost basis intact.
// Check the extended values before rounding once to the ledger's precision.
function correctionBlocker(row: InventoryRow, lots: LotRow[]): string | null {
  let lotValue = zero;
  for (const lot of lots) {
    if (row.linkedItemId != null && lot.catalogItemId != null && lot.catalogItemId !== row.linkedItemId)
      return "الصنف المرتبط باللوت لا يطابق صنف المخزون. راجع الربط قبل تصحيح الوحدة.";
    const quantity = scaled(lot.quantity, 3);
    const cost = scaled(lot.issueUnitCost, 4);
    if (quantity < zero || quantity > scaled(lot.originalQuantity, 3) || cost < zero)
      return "راجع كمية اللوت وتكلفته قبل تصحيح وحدة المخزون.";
    lotValue += quantity * cost;
  }
  const average = scaled(row.averageCost, 4);
  const total = scaled(row.totalCostValue, 2);
  if (average < zero || total < zero ||
      roundedDivision(average * scaled(row.quantity, 3), quantityCostToCents) !== total ||
      roundedDivision(lotValue, quantityCostToCents) !== total)
    return "قيمة الرصيد لا تتطابق مع متوسط التكلفة أو قيمة اللوتات. راجع التكاليف قبل تصحيح الوحدة.";
  return null;
}

function convertIssueQuantity(quantity: number | string, factor: number): number {
  const quantityMillis = scaled(quantity, 3);
  const product = quantityMillis * scaled(factor, 4);
  if (product < zero || product % fourDecimalScale !== zero || product / fourDecimalScale > BigInt(999_999_999_999)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "الكمية بعد التحويل خارج الدقة المدعومة (ثلاث منازل عشرية)" });
  }
  return Number(product / fourDecimalScale) / 1000;
}

function convertCost(cost: string, factor: number, before: string | number, after: number): string {
  const oldCost = scaled(cost, 4);
  const newCost = roundedDivision(oldCost * fourDecimalScale, scaled(factor, 4));
  const beforeCents = roundedDivision(oldCost * scaled(before, 3), quantityCostToCents);
  const afterCents = roundedDivision(newCost * scaled(after, 3), quantityCostToCents);
  if (oldCost < zero || newCost > BigInt(999_999_999_999) || beforeCents !== afterCents) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "دقة تكلفة الوحدة الحالية لا تسمح بهذا المعامل مع الحفاظ على قيمة الرصيد" });
  }
  return (Number(newCost) / 10_000).toFixed(4);
}

function combinedFactor(existing: string, factor: number) {
  const result = scaled(existing, 4) * scaled(factor, 4);
  if (result <= zero || result % fourDecimalScale !== zero || result / fourDecimalScale > BigInt(9_999_999_999)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "معامل الاستلام بعد التحويل خارج الدقة المدعومة" });
  }
  return (Number(result / fourDecimalScale) / 10_000).toFixed(4);
}

async function readInventory(tx: any, id: number, lock: boolean) {
  const lockSql = lock ? sql`FOR UPDATE` : sql``;
  const statement = sql`SELECT id,unit,issueUnit,issueUnitApprovedAt,quantity,averageCost,totalCostValue,minQuantity,
    conversionFactor,isFrozen,linkedItemId,warehouseId FROM inventory WHERE id=${id}`;
  if (lock) {
    const [identity] = await read<InventoryRow>(tx, statement);
    if (identity?.linkedItemId) await read(tx, sql`SELECT id FROM catalog_items WHERE id=${identity.linkedItemId} FOR UPDATE`);
    const [row] = await read<InventoryRow>(tx, sql`${statement} ${lockSql}`);
    if (row?.linkedItemId !== identity?.linkedItemId) throw new TRPCError({ code: "CONFLICT", message: "تغير ربط الصنف، أعد تحميل المخزون" });
    return row;
  }
  const [row] = await read<InventoryRow>(tx, statement);
  return row;
}

function sharedChecks(group: SharedUnitScope, blockers: string[]) {
  const byRow = groupReadRows(group.balances, b => b.inventoryId);
  for (const member of group.members) {
    const balances = byRow.get(member.id) ?? [];
    const total = balances.reduce((n, b) => n + scaled(b.quantity, 3), zero);
    if (!balances.length || total !== scaled(member.quantity, 3))
      blockers.push(`رصيد ${member.warehouseName} لا يطابق مجموع أرصدة دفعاته.`);
    const reason = correctionBlocker(member, balances);
    if (reason) blockers.push(`${member.warehouseName} — ${reason}`);
  }
  if (new Set(group.balances.map(b => b.issueUnit?.trim())).size > 1)
    blockers.push("وحدات الدفعات المرتبطة مختلفة. راجعها قبل الاعتماد.");
  for (const balances of Array.from(groupReadRows(group.balances, b => b.lotId).values())) {
    const total = balances.reduce((n, b) => n + scaled(b.quantity, 3), zero);
    if (balances.some(b => total !== scaled(b.remainingQuantity, 3)))
      blockers.push(`مجموع أرصدة اللوت ${balances[0].lotCode} في المستودعات لا يطابق الكمية المتبقية.`);
  }
  if (group.balances.some(partiallyRejected))
    blockers.push("توجد دفعة مرتبطة سبق رفض جزء منها في مطابقة المواصفات.");
}

const numberList = (ids: number[]) => sql.join(ids.map(id => sql`${id}`), sql`,`);
const partiallyRejected = (lot: LotRow) => lot.specificationStatus === "partial" ||
  Number(lot.specificationRejectedQuantity || 0) > 0 || Number(lot.specificationRejectedRemainingQuantity || 0) > 0;

async function makePlan(tx: any, input: UnitApprovalInput, lock: boolean) {
  const row = await readInventory(tx, input.inventoryId, lock);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "الصنف غير موجود في المخزون" });
  if (Number(row.isFrozen)) throw new TRPCError({ code: "BAD_REQUEST", message: "السجل التاريخي المجمّد لا يقبل تحويل الوحدة" });
  if (row.issueUnitApprovedAt) throw new TRPCError({ code: "CONFLICT", message: "سبق اعتماد وحدة الصرف لهذا الصنف" });

  const fromUnit = (row.issueUnit || "").trim() || (row.unit || "").trim();
  const toUnit = await getActiveCatalogUnitCanonicalName(input.issueUnit, tx);
  if (!toUnit) throw new TRPCError({ code: "BAD_REQUEST", message: "اختر وحدة صرف فعّالة" });
  const sourceCanonical = await getActiveCatalogUnitCanonicalName(fromUnit, tx) || fromUnit;
  if (sourceCanonical === toUnit && input.factor !== 1) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "معامل التحويل لنفس الوحدة يجب أن يكون 1" });
  }
  const changed = fromUnit !== toUnit || input.factor !== 1;
  const after = { quantity: convertIssueQuantity(row.quantity, input.factor), unit: toUnit };
  const before = { quantity: Number(row.quantity), unit: fromUnit };
  const blockers: string[] = [];
  const lockSql = lock ? sql`FOR UPDATE` : sql``;
  const balances = await read<LotRow>(tx, sql`SELECT b.id AS balanceId,b.lotId,b.quantity,l.lotCode,l.catalogItemId,
    l.originalQuantity,l.remainingQuantity,l.issueUnit,l.issueUnitCost,l.conversionFactor,
    l.specificationStatus,l.specificationRejectedQuantity,l.specificationRejectedRemainingQuantity
    FROM inventory_lot_balances b LEFT JOIN inventory_lots l ON l.id=b.lotId
    WHERE b.inventoryId=${row.id} ORDER BY b.lotId,b.id ${lockSql}`);
  const lots = balances.filter(lot => lot.lotCode != null);
  const lotIds = lots.map(lot => Number(lot.lotId));

  let shared: SharedUnitScope | undefined;
  let history: Awaited<ReturnType<typeof checkIssueUnitReturns>>["history"] = [];
  let correctUnitOnly = false;
  if (changed) {
    if (lots.some(partiallyRejected)) {
      blockers.push("لا يمكن تحويل وحدة دفعة سبق رفض جزء منها في مطابقة المواصفات؛ يجب حفظ كمية الرفض بوحدتها الأصلية.");
    }
    if (!fromUnit && before.quantity > 0) blockers.push("وحدة الرصيد الحالي غير معروفة. راجع سجل الصنف قبل تحويله.");
    const lotQuantity = lots.reduce((total, lot) => total + scaled(lot.quantity, 3), zero);
    if ((balances.length || isInventoryLotsEnabled()) && lotQuantity !== scaled(row.quantity, 3)) {
      blockers.push(`رصيد الصنف ${before.quantity}، ومجموع أرصدة اللوتات ${Number(lotQuantity) / 1000}. راجع الفرق قبل التحويل.`);
    }
    if (lots.length !== balances.length || new Set(lotIds).size !== lotIds.length) {
      blockers.push("توجد روابط لوتات مفقودة أو مكررة لهذا الصنف.");
    }
    const otherUnits = Array.from(new Set(lots.map(lot => lot.issueUnit?.trim()).filter((unit): unit is string => !!unit && unit !== fromUnit)));
    const compatibleUnits = await Promise.all(otherUnits.map(async unit =>
      [unit, await getActiveCatalogUnitCanonicalName(unit, tx) || unit] as const));
    const lotUnits = new Map(compatibleUnits);
    const mixed = lots.find(lot => {
      const unit = lot.issueUnit?.trim();
      return !!unit && unit !== fromUnit && lotUnits.get(unit) !== sourceCanonical;
    });
    // Never relabel a mix of units or infer the basis of an unlabelled lot.
    correctUnitOnly = !!mixed && !!fromUnit && input.factor === 1 && lots.length > 0 &&
      lots.every(lot => lot.issueUnit?.trim() === toUnit);
    if (correctUnitOnly) {
      const blocker = correctionBlocker(row, lots);
      if (blocker) blockers.push(blocker);
    } else if (mixed) {
      blockers.push(`وحدة اللوت ${mixed.lotCode} هي «${mixed.issueUnit}». راجع معامل هذا اللوت قبل التحويل.`);
    }
    if (lotIds.length) {
      const otherBalances = await readScopeChunks(lotIds, ids => read(tx, sql`SELECT id FROM inventory_lot_balances
        WHERE lotId IN (${numberList(ids)}) AND inventoryId<>${row.id} LIMIT 1 ${lockSql}`));
      if (otherBalances.length) {
        if (input.factor !== 1 || blockers.length) {
          blockers.push("أحد اللوتات مرتبط بسجل مخزون آخر. يلزم تطابق الأرصدة ومعامل 1 لتصحيح الوحدة معًا.");
        } else {
          const scope = await loadSharedUnits(tx, row, fromUnit, toUnit, lock);
          if (typeof scope === "string") blockers.push(scope);
          else {
            shared = scope;
            sharedChecks(shared, blockers);
          }
        }
      }
      if (!otherBalances.length && lots.some(lot => scaled(lot.remainingQuantity, 3) !== scaled(lot.quantity, 3))) {
        blockers.push("المتبقي المسجل لأحد اللوتات لا يطابق رصيده في المخزون.");
      }
      const checked = await checkIssueUnitReturns(tx,
        shared?.balances ?? lots.map(lot => ({ ...lot, inventoryId: row.id })), input.factor, lock);
      blockers.push(...checked.blockers);
      history = checked.history;
      if (history.length && !shared && !correctUnitOnly) {
        const reason = correctionBlocker(row, lots);
        if (reason) blockers.push(reason);
      }
    }
    const [count] = await readScopeChunks(shared?.members.map(m => m.id) ?? [row.id], ids =>
      read<{ operationNumber: string }>(tx, sql`SELECT o.operationNumber
      FROM inventory_count_operations o
      WHERE (o.status='in_progress' AND (
        EXISTS (SELECT 1 FROM inventory_count_snapshots s WHERE s.operationId=o.id AND s.inventoryId IN (${numberList(ids)}))
        OR EXISTS (SELECT 1 FROM inventory_count_items c WHERE c.operationId=o.id AND c.inventoryId IN (${numberList(ids)}))
      )) OR (o.status='completed' AND EXISTS (
        SELECT 1 FROM inventory_count_items c
        WHERE c.operationId=o.id AND c.inventoryId IN (${numberList(ids)}) AND c.diffQuantity<>0
        AND NOT EXISTS (SELECT 1 FROM inventory_settlement_items si JOIN inventory_settlements a ON a.id=si.settlementId
          WHERE a.sourceCountOperationId=o.id AND a.status='applied' AND si.inventoryId=c.inventoryId AND si.lotId<=>c.lotId)
        AND NOT EXISTS (SELECT 1 FROM inventory_settlement_drafts sd WHERE sd.sourceCountOperationId=o.id AND sd.status='no_adjustment')
      )) LIMIT 1 ${lockSql}`));
    if (count) blockers.push(`أكمل الجرد أو تسويته (${count.operationNumber}) قبل تغيير وحدة الصنف.`);
  }

  const source = shared?.members.find(m => m.warehouseType === "main") ?? row;
  const requestPlan = changed ? await planIssueUnitRequests(tx, {
    inventoryId: source.id, catalogItemId: row.linkedItemId, warehouseId: source.warehouseId,
    sharedInventoryIds: shared?.members.map(m => m.id),
    fromUnit, toUnit, factor: input.factor,
  }, { lock }) : null;
  if (requestPlan) blockers.push(...requestPlan.blockers);

  const stock = changed && !shared && !correctUnitOnly && !history.length && blockers.length === 0 ? {
    averageCost: convertCost(row.averageCost, input.factor, row.quantity, after.quantity),
    minQuantity: row.minQuantity == null ? null : convertIssueQuantity(row.minQuantity, input.factor),
    conversionFactor: combinedFactor(row.conversionFactor, input.factor),
    lots: lots.map(lot => {
      const remainingQuantity = convertIssueQuantity(lot.remainingQuantity, input.factor);
      const issueUnitCost = convertCost(lot.issueUnitCost, input.factor, lot.remainingQuantity, remainingQuantity);
      return { ...lot, remainingQuantity, issueUnitCost,
        quantity: convertIssueQuantity(lot.quantity, input.factor),
        originalQuantity: convertIssueQuantity(lot.originalQuantity, input.factor),
        conversionFactor: combinedFactor(lot.conversionFactor, input.factor) };
    }),
  } : null;
  const requestState = requestPlan?.changes.map(({ effect, oldValues }) => ({ effect, oldValues }));
  const confirmationToken = createHash("sha256").update(JSON.stringify({ row, toUnit, factor: input.factor, balances, shared, correctUnitOnly, requestState, history, blockers })).digest("hex");
  const preservedReturns = history.map(({ row, unit }) => ({ returnNumber: row.returnNumber, lotId: row.lotId,
    inventoryId: row.inventoryId, quantity: row.returnedQuantity, unit }));
  return { row, before, after, stock, shared, correctUnitOnly, lotIds, requestPlan, preservedReturns, blockers, confirmationToken };
}

function previewResult(plan: Awaited<ReturnType<typeof makePlan>>) {
  return { before: plan.before, after: plan.after, requests: plan.requestPlan?.affected || [],
    ...(plan.preservedReturns.length ? { preservedReturns: plan.preservedReturns } : {}),
    ...(plan.shared ? { linkedStock: plan.shared.members.map(m => ({
      id: m.id, warehouse: m.warehouseName, quantity: Number(m.quantity), unit: plan.before.unit,
    })) } : {}),
    ...(plan.correctUnitOnly && !plan.blockers.length ? { correctUnitOnly: true } : {}),
    blockers: plan.blockers, confirmationToken: plan.confirmationToken };
}

export async function previewIssueUnitConversion(db: any, input: UnitApprovalInput) {
  return previewResult(await makePlan(db, input, false));
}

async function updateAll(tx: any, ids: number[], statement: (part: number[]) => SQL) {
  for (let i = 0; i < ids.length; i += READ_SCOPE_CHUNK_SIZE) {
    const part = ids.slice(i, i + READ_SCOPE_CHUNK_SIZE);
    const [header] = await tx.execute(statement(part));
    if (header?.affectedRows !== part.length)
      throw new TRPCError({ code: "CONFLICT", message: "تغيّر أحد السجلات المرتبطة. أعد معاينة الوحدة." });
  }
}

// The router already wraps approval in one transaction. Save unit snapshots
// across the entire group before changing even one shared lot.
async function approveShared(
  tx: any, plan: Awaited<ReturnType<typeof makePlan>>, group: SharedUnitScope, actorId: number,
) {
  const memberIds = group.members.map(m => m.id);
  const last = await readScopeChunks(memberIds, ids => read<{ inventoryId: number; id: number }>(tx,
    sql`SELECT t.inventoryId,t.id FROM inventory_transactions t
      WHERE t.inventoryId IN (${numberList(ids)}) AND NOT EXISTS (
        SELECT 1 FROM inventory_transactions newer WHERE newer.inventoryId=t.inventoryId AND newer.id>t.id
      ) ORDER BY t.inventoryId FOR UPDATE`));
  const movementIds = new Map(last.map(m => [m.inventoryId, m.id]));
  const capture = async (table: string, field: "inventoryId" | "lotId", ids: number[]) => {
    for (let i = 0; i < ids.length; i += READ_SCOPE_CHUNK_SIZE) {
      const part = ids.slice(i, i + READ_SCOPE_CHUNK_SIZE);
      await tx.execute(sql`UPDATE ${sql.identifier(table)} t JOIN inventory i ON i.id=t.inventoryId
        LEFT JOIN inventory_lots l ON l.id=t.lotId
        SET t.unitSnapshot=COALESCE(NULLIF(TRIM(l.issueUnit),''),NULLIF(TRIM(i.issueUnit),''),i.unit,'')
        WHERE t.unitSnapshot IS NULL AND t.${sql.identifier(field)} IN (${numberList(part)})`);
    }
  };
  for (const table of ["inventory_transactions", "inventory_count_snapshots", "inventory_count_items", "inventory_settlement_items"])
    await capture(table, "inventoryId", memberIds);
  await capture("inventory_transactions", "lotId", group.lotIds);

  const toUnit = plan.after.unit;
  const uniqueLots = groupReadRows(group.balances, b => b.lotId);
  const changedLots = group.lotIds.filter(id => uniqueLots.get(id)![0].issueUnit?.trim() !== toUnit);
  await updateAll(tx, changedLots, ids => sql`UPDATE inventory_lots SET issueUnit=${toUnit} WHERE id IN (${numberList(ids)})`);
  if (plan.requestPlan) await applyIssueUnitRequests(tx, plan.requestPlan);
  await updateAll(tx, memberIds, ids => sql`UPDATE inventory SET unit=${toUnit},issueUnit=${toUnit},issueUnitApprovedAt=CURRENT_TIMESTAMP(3)
    WHERE id IN (${numberList(ids)}) AND issueUnitApprovedAt IS NULL AND COALESCE(isFrozen,0)=0`);
  const byInventory = groupReadRows(group.balances, b => b.inventoryId);
  const returnsByInventory = groupReadRows(plan.preservedReturns, r => r.inventoryId);
  const audit = group.members.map(m => {
    const values = { quantity: Number(m.quantity), averageCost: m.averageCost, totalCostValue: m.totalCostValue };
    return { userId: actorId, action: "approve_inventory_issue_unit", entityType: "inventory", entityId: m.id,
      oldValues: { ...values, unit: plan.before.unit },
      newValues: { ...values, unit: toUnit, factor: 1, lastMovementId: movementIds.get(m.id) ?? 0,
        lotIds: byInventory.get(m.id)!.map(b => b.lotId), sharedRootId: plan.row.id,
        ...(returnsByInventory.has(m.id) ? { preservedReturns: returnsByInventory.get(m.id) } : {}),
        ...(m.id === plan.row.id ? { memberIds, requests: plan.requestPlan?.affected ?? [] } : {}) } };
  });
  for (let i = 0; i < audit.length; i += READ_SCOPE_CHUNK_SIZE)
    await tx.insert(auditLogs).values(audit.slice(i, i + READ_SCOPE_CHUNK_SIZE));
}

export async function approveIssueUnitConversion(tx: any, input: UnitApprovalInput & { confirmationToken: string; confirmShared?: true }, actorId: number) {
  const plan = await makePlan(tx, input, true);
  if (plan.confirmationToken !== input.confirmationToken) {
    throw new TRPCError({ code: "CONFLICT", message: "تغير الرصيد أو الطلبات منذ المعاينة. أعد المعاينة قبل الاعتماد." });
  }
  if (plan.blockers.length) throw new TRPCError({ code: "CONFLICT", message: plan.blockers[0] });

  if (plan.shared) {
    // Earlier clients only offered confirmation for a single record.
    if (input.confirmShared !== true)
      throw new TRPCError({ code: "CONFLICT", message: "حدّث الصفحة وراجع جميع المخازن المرتبطة قبل تأكيد الاعتماد الجماعي." });
    await approveShared(tx, plan, plan.shared, actorId);
    return previewResult(plan);
  }

  const { row, before, after, stock, lotIds } = plan;
  const [lastMovement] = await read<{ id: number }>(tx, sql`SELECT id FROM inventory_transactions
    WHERE inventoryId=${row.id} ORDER BY id DESC LIMIT 1 FOR UPDATE`);
  if (stock || row.unit !== after.unit || row.issueUnit !== after.unit) {
    const priorUnit = sql`COALESCE(NULLIF(TRIM(l.issueUnit),''),NULLIF(TRIM(i.issueUnit),''),i.unit,'')`;
    const historicalLots = stock && lotIds.length
      ? sql`OR t.lotId IN (${sql.join(lotIds.map(id => sql`${id}`), sql`, `)})` : sql``;
    await tx.execute(sql`UPDATE inventory_transactions t JOIN inventory i ON i.id=t.inventoryId
      LEFT JOIN inventory_lots l ON l.id=t.lotId SET t.unitSnapshot=${priorUnit}
      WHERE t.unitSnapshot IS NULL AND (t.inventoryId=${row.id} ${historicalLots})`);
    for (const table of ["inventory_count_snapshots", "inventory_count_items", "inventory_settlement_items"]) {
      await tx.execute(sql`UPDATE ${sql.identifier(table)} t JOIN inventory i ON i.id=t.inventoryId
        LEFT JOIN inventory_lots l ON l.id=t.lotId SET t.unitSnapshot=${priorUnit}
        WHERE t.unitSnapshot IS NULL AND t.inventoryId=${row.id}`);
    }
    if (plan.preservedReturns.length && !plan.correctUnitOnly) {
      await updateAll(tx, lotIds, ids => sql`UPDATE inventory_lots SET issueUnit=${after.unit} WHERE id IN (${numberList(ids)})`);
    }
    for (const lot of stock?.lots ?? []) {
      await tx.update(inventoryLots).set({ issueUnit: after.unit, issueUnitCost: lot.issueUnitCost,
        originalQuantity: lot.originalQuantity.toFixed(3), remainingQuantity: lot.remainingQuantity.toFixed(3),
        conversionFactor: lot.conversionFactor }).where(eq(inventoryLots.id, lot.lotId));
      await tx.update(inventoryLotBalances).set({ quantity: lot.quantity.toFixed(3) })
        .where(eq(inventoryLotBalances.id, lot.balanceId));
    }
  }
  if (plan.requestPlan) await applyIssueUnitRequests(tx, plan.requestPlan);
  await tx.update(inventory).set({ unit: after.unit, issueUnit: after.unit, issueUnitApprovedAt: sql`CURRENT_TIMESTAMP(3)`,
    ...(stock && { quantity: after.quantity, averageCost: stock.averageCost, minQuantity: stock.minQuantity,
      conversionFactor: stock.conversionFactor }) }).where(eq(inventory.id, row.id));
  await tx.insert(auditLogs).values({ userId: actorId, action: "approve_inventory_issue_unit", entityType: "inventory", entityId: row.id,
    oldValues: { ...before, averageCost: row.averageCost, totalCostValue: row.totalCostValue },
    newValues: { ...after, factor: input.factor, averageCost: stock?.averageCost ?? row.averageCost,
      totalCostValue: row.totalCostValue, lastMovementId: lastMovement?.id ?? 0,
      ...(plan.preservedReturns.length ? { preservedReturns: plan.preservedReturns } : {}),
      ...(plan.correctUnitOnly ? { correctUnitOnly: true } : {}), lotIds, requests: plan.requestPlan?.affected || [] } });
  return previewResult(plan);
}

export async function matchCatalogIssueUnit(tx: any, input: { inventoryId: number; expectedCatalogUnit: string | null }, actorId: number) {
  const row = await readInventory(tx, input.inventoryId, true);
  if (!row?.linkedItemId || Number(row.isFrozen)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "اختر سجل مخزون تشغيليًا مرتبطًا بالكتالوج" });
  }
  const [catalog] = await read<{ unit: string | null }>(tx, sql`SELECT unit FROM catalog_items WHERE id=${row.linkedItemId} FOR UPDATE`);
  if (!catalog) throw new TRPCError({ code: "NOT_FOUND", message: "صنف الكتالوج غير موجود" });
  const unit = await getActiveCatalogUnitCanonicalName(row.issueUnit?.trim() || row.unit, tx);
  if (!unit) throw new TRPCError({ code: "BAD_REQUEST", message: "وحدة الصرف المخزنية غير فعّالة" });
  if (catalog.unit === unit) return { catalogItemId: row.linkedItemId, unit };
  if (catalog.unit !== input.expectedCatalogUnit) {
    throw new TRPCError({ code: "CONFLICT", message: "تغيرت وحدة الكتالوج، أعد تحميل الصنف قبل التأكيد" });
  }
  await tx.execute(sql`UPDATE catalog_items SET unit=${unit} WHERE id=${row.linkedItemId}`);
  await tx.insert(catalogAuditLogs).values({ userId: actorId, action: "update", entityType: "item", entityId: row.linkedItemId,
    oldValues: catalogAuditJson({ unit: catalog.unit }), newValues: catalogAuditJson({ unit }) });
  return { catalogItemId: row.linkedItemId, unit };
}
