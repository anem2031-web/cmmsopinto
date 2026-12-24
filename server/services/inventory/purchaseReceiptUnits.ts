import { and, eq, inArray, sql } from "drizzle-orm";
import { catalogItems } from "../../../drizzle/schema";
import { readScopeChunks } from "../../_core/authz/read-batch";
import type { ReceiptFactor } from "../../../shared/receipt-conversion";

export function purchaseCatalogUnits(db: any, ids: number[], activeOnly = false) {
  return readScopeChunks<{ id: number; unit: string | null }>(ids, part =>
    db.select({ id: catalogItems.id, unit: catalogItems.unit }).from(catalogItems)
      .where(and(inArray(catalogItems.id, part), activeOnly ? eq(catalogItems.isActive, 1) : undefined)));
}

// A stock record's initial conversion is not necessarily the latest pack size.
// Include exhausted lots, exclude opening counts, and rank before returning rows.
export function lastReceiptFactors(db: any, ids: number[]) {
  return readScopeChunks<ReceiptFactor>(ids, async part => {
    const result = await db.execute(sql`
      SELECT catalogItemId, purchaseUnit, issueUnit, conversionFactor
      FROM (
        SELECT l.catalogItemId, TRIM(l.purchaseUnit) AS purchaseUnit, TRIM(l.issueUnit) AS issueUnit,
          l.conversionFactor,
          ROW_NUMBER() OVER (
            PARTITION BY l.catalogItemId, TRIM(l.purchaseUnit), TRIM(l.issueUnit)
            ORDER BY r.receivedAt DESC, r.id DESC, l.id DESC
          ) AS positionInHistory
        FROM inventory_lots l
        INNER JOIN warehouse_receipts r ON r.id = l.receiptId
        WHERE l.sourceType = 'receipt' AND r.status IN ('confirmed','approved')
          AND l.catalogItemId IN (${sql.join(part.map(id => sql`${id}`), sql`, `)})
          AND TRIM(l.purchaseUnit) <> '' AND TRIM(l.issueUnit) <> ''
      ) ranked WHERE positionInHistory = 1`);
    if (!Array.isArray(result?.[0])) throw new Error("تعذرت قراءة معاملات الاستلام السابقة");
    return result[0].map((row: ReceiptFactor) => ({
      catalogItemId: Number(row.catalogItemId), purchaseUnit: row.purchaseUnit,
      issueUnit: row.issueUnit, conversionFactor: Number(row.conversionFactor),
    }));
  });
}
