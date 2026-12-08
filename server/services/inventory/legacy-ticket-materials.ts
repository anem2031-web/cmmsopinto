import { sql, type SQL } from "drizzle-orm";
import { loadEmergencyHolds, specificationAvailableSql } from "../purchase-specification-guards";

type Database = { execute(query: SQL): Promise<unknown> };

const cases = [
  { ticketId: 1860297, ticket: "MT-2026-00381-01", poId: 3600179, po: "PR-2026-0455", item: 3570460,
    catalogId: 1500025, lotId: 240240, lot: "LOT-2026-01249", inventoryId: 480157, quantity: 1 },
  { ticketId: 1860333, ticket: "MT-2026-00401-01", poId: 3600196, po: "PR-2026-0482", item: 3570492,
    catalogId: 1290055, lotId: 60013, lot: "LOT-2026-00613", inventoryId: 300009, quantity: 3, missingOrderUnit: true },
  { ticketId: 1920017, ticket: "MT-2026-00441-01", poId: 3660013, po: "PR-2026-60484", item: 3630031,
    catalogId: 1440037, lotId: 30151, lot: "LOT-2026-00580", inventoryId: 270107, quantity: 1 },
  { ticketId: 2010069, ticket: "MT-2026-00551-01", poId: 3750022, po: "PR-2026-150491", item: 3720080,
    catalogId: 1200061, lotId: 90060, lot: "LOT-2026-00688", inventoryId: 270078, quantity: 1 },
  { ticketId: 2010094, ticket: "MT-2026-00565-01", poId: 3750041, po: "PR-2026-150511", item: 3720123,
    catalogId: 1290083, lotId: 90113, lot: "LOT-2026-00741", inventoryId: 330079, quantity: 1, missingOrderUnit: true },
] as const;

export interface LegacyMaterialRow {
  purchaseItemId: number;
  purchaseOrderId: number;
  purchaseTicketItemId: number | null;
  ticketId: number;
  ticketItemId: number | null;
  ticketNumber: string;
  poNumber: string;
  lotId: number;
  lotCode: string;
  inventoryId: number;
  itemName: string;
  quantity: number;
  unit: string;
  assignedTechnicianId: number;
  assignedTechnicianName: string | null;
  siteId: number | null;
  sectionId: number | null;
  assetId: number | null;
  issueUnitCost: number;
  /** Server only. The issue command resolves this again inside its transaction. */
  lotTrackingToken: string;
}

/** One batch for the entire exception. A locked read is limited to the item being issued. */
export async function listLegacyTicketMaterials(
  db: Database, purchaseItemId?: number, lock = false,
): Promise<LegacyMaterialRow[]> {
  if (lock && purchaseItemId === undefined) throw new Error("يلزم تحديد بند الشراء قبل تأكيد الصرف");
  const selected = cases.filter(c => purchaseItemId === undefined || c.item === purchaseItemId);
  if (!selected.length) return [];
  const expected = sql.join(selected.map(c => sql`SELECT ${c.item} AS itemId, ${c.ticketId} AS ticketId,
    ${c.ticket} AS ticketNumber, ${c.poId} AS poId, ${c.po} AS poNumber, ${c.lotId} AS lotId,
    ${c.lot} AS lotCode, ${c.catalogId} AS catalogId, ${c.inventoryId} AS inventoryId,
    ${c.quantity} AS requiredQuantity, ${"missingOrderUnit" in c ? 1 : 0} AS missingOrderUnit`), sql` UNION ALL `);
  const current = lock ? sql`FOR UPDATE` : sql``;
  const result = await db.execute(sql`
    SELECT i.id AS purchaseItemId, p.id AS purchaseOrderId, p.ticketItemId AS purchaseTicketItemId,
      t.id AS ticketId, ti.id AS ticketItemId, t.ticketNumber, p.poNumber,
      l.id AS lotId, l.lotCode, l.trackingToken AS lotTrackingToken, v.id AS inventoryId,
      COALESCE(NULLIF(TRIM(c.nameAr),''),i.itemName) AS itemName,
      e.requiredQuantity AS quantity, l.issueUnit AS unit, u.id AS assignedTechnicianId,
      u.name AS assignedTechnicianName, t.siteId, t.sectionId, t.assetId, l.issueUnitCost
    FROM (${expected}) e
    JOIN purchase_order_items i ON i.id=e.itemId AND i.status='delivered_to_warehouse'
      AND i.quantity=e.requiredQuantity AND i.catalogItemId=e.catalogId
      AND (TRIM(i.unit)='قطعة' OR (i.unit IS NULL AND e.missingOrderUnit=1))
    JOIN catalog_items c ON c.id=i.catalogItemId
    JOIN purchase_orders p ON p.id=i.purchaseOrderId AND p.id=e.poId AND p.poNumber=e.poNumber AND p.status='received'
    JOIN tickets t ON t.id=p.ticketId AND t.id=e.ticketId AND t.ticketNumber=e.ticketNumber AND t.workflowModel='sub_ticket'
      AND t.parentTicketId IS NOT NULL AND t.maintenancePath='B' AND t.status='purchased' AND t.closedAt IS NULL
    JOIN users u ON u.id=t.assignedToId
    LEFT JOIN ticket_items ti ON ti.ticketId=t.id
    JOIN inventory_lots l ON l.id=e.lotId AND l.lotCode=e.lotCode AND l.catalogItemId=e.catalogId
      AND l.purchaseOrderId=p.id AND l.purchaseOrderItemId=i.id
      AND l.sourceType='receipt' AND TRIM(l.trackingToken)<>'' AND l.issueUnit='قطعة'
    JOIN warehouse_receipts r ON r.id=l.receiptId AND r.purchaseOrderId=p.id AND r.status='confirmed'
    JOIN warehouse_receipt_items ri ON ri.id=l.receiptItemId AND ri.receiptId=r.id
      AND ri.purchaseOrderItemId=i.id AND ri.receivedQuantity>0 AND l.conversionFactor>0
      AND ROUND(ri.receivedQuantity*l.conversionFactor,3)>=e.requiredQuantity
    JOIN inventory v ON v.id=ri.inventoryId AND v.id=e.inventoryId AND v.linkedItemId=e.catalogId
      AND v.quantity>=e.requiredQuantity AND v.isFrozen=0
      AND COALESCE(NULLIF(TRIM(v.issueUnit),''),v.unit)=l.issueUnit
    JOIN warehouses w ON w.id=v.warehouseId AND w.id=1 AND w.type='main' AND w.isActive=1
    JOIN inventory_lot_balances b ON b.lotId=l.id AND b.inventoryId=v.id
    WHERE (p.ticketItemId IS NULL OR (p.ticketItemId=ti.id AND ti.maintenancePath='B' AND ti.status='purchased' AND ti.itemNumber=1))
      AND (ti.maintenancePath IS NULL OR ti.maintenancePath='B') AND ti.closedAt IS NULL
      AND (ti.id IS NULL OR ti.status NOT IN ('closed','requester_confirmed','verified','repaired','ready_for_closure','in_progress'))
      AND (ti.assignedToId IS NULL OR ti.assignedToId=u.id)
      AND p.sourceSystem IS NULL AND p.sourceRequestId IS NULL AND p.sourceReference IS NULL
      AND (ri.catalogItemId IS NULL OR ri.catalogItemId=e.catalogId)
      AND COALESCE(i.deliveredQuantity,0)=0 AND i.deliveredAt IS NULL AND COALESCE(TRIM(i.deliveryNumber),'')=''
      AND i.deliveredById IS NULL AND i.deliveredToId IS NULL
      AND l.originalQuantity>=e.requiredQuantity
      AND ${specificationAvailableSql("l", sql`v.id`, sql`b.quantity`)}>=e.requiredQuantity
      AND NOT EXISTS (SELECT 1 FROM ticket_items sibling WHERE sibling.ticketId=t.id AND sibling.id<>ti.id ${current})
      AND NOT EXISTS (SELECT 1 FROM ticket_team_assignments a WHERE a.ticketId=t.id OR a.ticketItemId=ti.id ${current})
      AND NOT EXISTS (SELECT 1 FROM ticket_team_supply_links s WHERE s.sourceKind='purchase' AND s.sourceId=i.id ${current})
      AND NOT EXISTS (SELECT 1 FROM pmv2_material_purchase_links k WHERE k.purchaseOrderItemId=i.id ${current})
      AND NOT EXISTS (SELECT 1 FROM delivery_documents d WHERE d.poItemId=i.id OR d.lotId=l.id ${current})
      AND NOT EXISTS (SELECT 1 FROM inventory_transactions x WHERE x.type='out'
        AND (x.purchaseOrderItemId=i.id OR x.lotId=l.id) ${current})
      AND NOT EXISTS (SELECT 1 FROM inventory_lots held JOIN inventory_lot_balances hb ON hb.lotId=held.id
        WHERE held.purchaseOrderItemId=i.id AND hb.quantity>0 AND (held.specificationStatus IN ('pending','rejected')
          OR (held.specificationStatus='partial' AND held.specificationRejectedRemainingQuantity>0)) ${current})
    ORDER BY i.id ${current}`);
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("تعذر التحقق من مواد البلاغات القديمة");
  const rows = result[0] as LegacyMaterialRow[];
  const holds = await loadEmergencyHolds(db, rows.map(row => Number(row.purchaseItemId)));
  // Compare human-readable identifiers exactly even on case/accent-insensitive database collations.
  return rows.filter(row => !holds.has(Number(row.purchaseItemId)) && row.unit === "قطعة" &&
    selected.some(c => c.item === Number(row.purchaseItemId) && c.ticket === row.ticketNumber &&
      c.po === row.poNumber && c.lot === row.lotCode && c.quantity === Number(row.quantity)))
    .map(row => ({ ...row, quantity: Number(row.quantity), issueUnitCost: Number(row.issueUnitCost) }));
}
