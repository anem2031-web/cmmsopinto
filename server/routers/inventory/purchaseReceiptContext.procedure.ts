import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { warehouseProcedure } from "../_shared/procedures";
import { getPurchaseReceiptContext } from "../../services/inventory/purchaseReceiptEligibility";
import { lastReceiptFactors, purchaseCatalogUnits } from "../../services/inventory/purchaseReceiptUnits";

// Dependency injection keeps the actual auth/input boundary executable in tests
// without opening a production database connection.
export function createPurchaseReceiptContextProcedure(getDatabase: () => Promise<any>, lotsEnabled: () => boolean = () => false) {
  return warehouseProcedure
    .input(z.object({
      purchaseOrderId: z.number().int().positive(),
      invoiceNumber: z.string().max(100).optional(),
      purchaseOrderIds: z.array(z.number().int().positive()).min(1).max(500).optional(),
      includeCatalogUnits: z.boolean().optional(),
      // Present only on review. PO-linked IDs are derived from the current eligible rows.
      reviewAdditionalCatalogIds: z.array(z.number().int().positive()).max(500).optional(),
    }))
    .query(async ({ input }) => {
      const database = await getDatabase();
      if (!database) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذر الاتصال بقاعدة البيانات" });
      const context = await getPurchaseReceiptContext(database, input.purchaseOrderId, input.invoiceNumber, input.purchaseOrderIds);
      if (!input.includeCatalogUnits && !input.reviewAdditionalCatalogIds) return context;
      const ids = context.items.map((i: any) => Number(i.catalogItemId)).filter((id: number) => id > 0);
      if (input.reviewAdditionalCatalogIds) {
        if (!context.items.length || !lotsEnabled()) return { ...context, receiptFactors: [] };
        // As at receipt, additional catalog links (e.g. OCR) must be active.
        const extra = await purchaseCatalogUnits(database, input.reviewAdditionalCatalogIds, true);
        return { ...context, receiptFactors: await lastReceiptFactors(database, [...ids, ...extra.map(row => row.id)]) };
      }
      const units = await purchaseCatalogUnits(database, ids);
      return { ...context, catalogUnits: units };
    });
}
