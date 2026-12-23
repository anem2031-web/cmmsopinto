import { sql, type SQL } from "drizzle-orm";
import { groupReadRows, readScopeChunks } from "../../_core/authz/read-batch";
import type { InventoryRow, LotRow } from "./issue-unit-approval";

type Member = InventoryRow & {
  storeId: number | null; warehouseName: string | null; warehouseType: string | null;
};
type Balance = LotRow & { inventoryId: number };
type Edge = { id: number; inventoryId: number; lotId: number };
const ids = (values: number[]) => sql.join(values.map(id => sql`${id}`), sql`,`);
const sorted = (values: Iterable<number>) => Array.from(values).sort((a, b) => a - b);

export type SharedUnitScope = {
  members: Member[];
  balances: Balance[];
  lotIds: number[];
};

// Only follow actual balance links, including zero balances. A second lot in
// the destination can in turn reach another store. Never match by item name.
export async function loadSharedUnits(
  db: { execute(query: SQL): Promise<unknown> }, root: InventoryRow,
  fromUnit: string, toUnit: string, lock: boolean,
): Promise<SharedUnitScope | string> {
  if (!root.linkedItemId || !fromUnit)
    return "لا يمكن التحقق من هوية الصنف ووحدته في السجلات المشتركة.";
  const locking = lock ? sql` FOR UPDATE` : sql``;
  async function rows<T>(query: SQL): Promise<T[]> {
    const result = await db.execute(query);
    if (!Array.isArray(result) || !Array.isArray(result[0])) throw Error("تعذّر التحقق من أرصدة الدفعات المشتركة");
    return result[0];
  }

  const edges = await rows<Edge>(sql`SELECT b.id,b.inventoryId,b.lotId FROM inventory_lot_balances b
    JOIN inventory i ON i.id=b.inventoryId WHERE i.linkedItemId=${root.linkedItemId}
    ORDER BY b.inventoryId,b.lotId,b.id${locking}`);
  const byInventory = groupReadRows(edges, b => b.inventoryId);
  const byLot = groupReadRows(edges, b => b.lotId);
  const connected = new Set([root.id]);
  const lots = new Set<number>();
  // Set iteration visits new members once, including cycles in the graph.
  connected.forEach(id => {
    for (const edge of byInventory.get(id) ?? []) {
      if (lots.has(edge.lotId)) continue;
      lots.add(edge.lotId);
      for (const peer of byLot.get(edge.lotId) ?? []) connected.add(peer.inventoryId);
    }
  });
  const invalid = "تعذّر مطابقة كل سجلات اللوت المشترك مع الصنف نفسه. راجع روابط المخزون قبل الاعتماد.";
  if (connected.size < 2) return invalid;
  const members = await readScopeChunks(sorted(connected), part => rows<Member>(sql`SELECT i.id,i.unit,i.issueUnit,i.issueUnitApprovedAt,
    i.quantity,i.averageCost,i.totalCostValue,i.minQuantity,i.conversionFactor,i.isFrozen,i.linkedItemId,i.warehouseId,
    w.id AS storeId,w.nameAr AS warehouseName,w.type AS warehouseType
    FROM inventory i LEFT JOIN warehouses w ON w.id=COALESCE(i.warehouseId,
      (SELECT MIN(m.id) FROM warehouses m WHERE m.type='main' AND m.isActive=1)) AND w.isActive=1
    WHERE i.id IN (${ids(part)}) ORDER BY i.id${locking}`));
  if (members.length !== connected.size || members.some(m => !connected.has(m.id) || !m.storeId ||
    m.linkedItemId !== root.linkedItemId || Number(m.isFrozen))) return invalid;
  if (new Set(members.map(m => m.storeId)).size !== members.length ||
      members.filter(m => m.warehouseType === "main").length > 1)
    return "يوجد أكثر من سجل مرتبط في المستودع نفسه أو أكثر من مستودع رئيسي. راجع السجلات قبل الاعتماد.";
  for (const m of members) {
    if (m.issueUnitApprovedAt)
      return `سبق اعتماد وحدة سجل المخزون رقم ${m.id} في ${m.warehouseName}. راجع الاعتماد السابق.`;
    if ((m.issueUnit?.trim() || m.unit?.trim()) !== fromUnit)
      return `وحدة سجل المخزون رقم ${m.id} في ${m.warehouseName} تختلف عن وحدة المصدر. راجع الوحدات قبل الاعتماد.`;
  }

  // Re-read by lot without filtering by catalog. This also detects a dangling
  // or foreign balance that the first join could not safely include.
  const lotIds = sorted(lots);
  const balances = await readScopeChunks(lotIds, part => rows<Balance>(sql`SELECT b.id AS balanceId,b.inventoryId,b.lotId,b.quantity,
    l.lotCode,l.catalogItemId,l.originalQuantity,l.remainingQuantity,l.issueUnit,l.issueUnitCost,l.conversionFactor,
    l.specificationStatus,l.specificationRejectedQuantity,l.specificationRejectedRemainingQuantity
    FROM inventory_lot_balances b LEFT JOIN inventory_lots l ON l.id=b.lotId
    WHERE b.lotId IN (${ids(part)}) ORDER BY b.lotId,b.inventoryId,b.id${locking}`));
  const known = new Map(edges.filter(e => connected.has(e.inventoryId)).map(e => [e.id, e]));
  const pairs = new Set<string>();
  for (const b of balances) {
    const edge = known.get(b.balanceId);
    const pair = b.inventoryId + "/" + b.lotId;
    if (!b.lotCode || !edge || edge.inventoryId !== b.inventoryId || edge.lotId !== b.lotId ||
        pairs.has(pair) || (b.catalogItemId != null && b.catalogItemId !== root.linkedItemId)) return invalid;
    pairs.add(pair);
    known.delete(b.balanceId);
    const unit = b.issueUnit?.trim();
    if (unit !== fromUnit && unit !== toUnit)
      return `راجع وحدة اللوت ${b.lotCode} قبل اعتماد الوحدة في المستودعات المرتبطة.`;
  }
  if (known.size) return invalid;
  return { members, balances, lotIds };
}
