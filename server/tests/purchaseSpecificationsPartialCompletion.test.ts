import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { sql, and, eq, gte, notInArray } from "drizzle-orm";
import * as schema from "../../drizzle/schema";
import { captureDocumentSignature } from "../../shared/documentSignatureSnapshot";
import { calculateMovementTotal, normalizeInventoryQuantity, roundTo } from "../_core/inventory-costing";
import { consumeInventoryLotForIssue, resolveInventoryLotForIssue } from "../_core/inventory-lots";
import { assertSpecificationPurchaseItemCompletion } from "../services/purchase-specification-guards";
import { specificationFixture, seedSpecificationReceipt } from "./fixtures/purchaseSpecificationsSeed";

// Run the actual issue writer with disposable SQL; its module's live provider is
// deliberately not imported or initialized by these tests.
const source = ts.createSourceFile("delivery.ts", readFileSync("server/_core/db/warehouse-returns.ts", "utf8"), ts.ScriptTarget.Latest, true);
const node = source.statements.find(value => ts.isFunctionDeclaration(value) && value.name?.text === "issueDelivery");
if (!node) throw Error("Canonical issue writer missing");
const code = ts.transpileModule(`(${node.getText(source).replace(/^export /, "")})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

let f: ReturnType<typeof specificationFixture>;
let documents: any[];
beforeEach(() => {
  f = specificationFixture();
  documents = [];
  seedSpecificationReceipt(f, { quantity: 20, status: "partial" });
  f.memory.exec("UPDATE inventory_lots SET specificationRejectedQuantity=9,specificationRejectedRemainingQuantity=9 WHERE id=1");
  seedSpecificationReceipt(f, { id: 2, status: null });
});
afterEach(() => f.close());

function deliver(quantity: number, selectedId = 1, requiredReceiptLotId?: number) {
  const actual = vm.runInNewContext(code, {
    ...schema, sql, and, eq, gte, notInArray, captureDocumentSignature,
    calculateMovementTotal, normalizeInventoryQuantity, roundTo,
    getDb: async () => f.db, isInventoryLotsEnabled: () => true, materialExecutionCostsEnabled: () => false,
    getUserById: async (id: number) => f.get("users", id),
    getPOItemById: async (id: number) => f.get("purchase_order_items", id),
    getPurchaseOrderById: async (id: number) => f.get("purchase_orders", id),
    getInventoryItemById: async (id: number) => f.get("inventory", id),
    assertSpecificationPurchaseItemCompletion, resolveInventoryLotForIssue, consumeInventoryLotForIssue,
    assertOperationalIssueReference: async () => null,
    normalizeIssueCostAllocations: async () => [],
    getNextDeliveryNumber: async () => "DLV-PARTIAL-1",
    getPOItems: async (id: number) => f.memory.prepare("SELECT * FROM purchase_order_items WHERE purchaseOrderId=?").all(id),
    updatePurchaseOrder: async (id: number, data: any) => f.memory.prepare("UPDATE purchase_orders SET status=? WHERE id=?").run(data.status, id),
    createDeliveryDocument: async (data: any) => { documents.push(data); return { insertId: 1 }; },
  });
  const input = { inventoryId: 2000 + selectedId, quantity, unit: "قطعة", performedById: 32,
    purchaseOrderItemId: 1001, markPurchaseOrderItemDelivered: true, lotTrackingToken: `LOT-${selectedId}`, requiredReceiptLotId };
  return requiredReceiptLotId == null ? actual(input) : f.db.transaction((tx: any) => actual(input, tx));
}

describe("Accepted part of an inspected receipt does not complete its whole purchase line", () => {
  it("issues the accepted eleven from the exact lot, retaining nine rejected units and the incomplete PO state", async () => {
    const result = await deliver(11);
    expect(result).toMatchObject({ lotId: 1, quantity: 11, deliveryDocumentId: 1 });
    expect(f.get("inventory", 2001).quantity).toBe(9);
    expect(f.get("inventory_lots", 1)).toMatchObject({ originalQuantity: 20, remainingQuantity: 9,
      specificationRejectedQuantity: 9, specificationRejectedRemainingQuantity: 9, specificationStatus: "partial" });
    expect(f.get("purchase_order_items", 1001).status).toBe("received");
    expect(f.get("purchase_orders", 10).status).toBe("partially_received");
    expect(documents).toHaveLength(1);
    expect(documents[0]).toMatchObject({ poItemId: 1001, lotId: 1, quantity: 11, unit: "قطعة" });
    expect(f.memory.prepare("SELECT quantity,lotId FROM inventory_transactions").all()).toEqual([{ quantity: 11, lotId: 1 }]);
  });

  it("requires the whole PO line to clear specification review for a fixed legacy receipt", async () => {
    const before = f.snapshot();
    await expect(deliver(3, 1, 1)).rejects.toThrow(/دفعة الاستلام المحددة/);
    expect(f.snapshot()).toEqual(before);
    expect(f.get("inventory_lots", 1).remainingQuantity).toBe(20);
    expect(documents).toEqual([]);
  });

  it("requires the same authorized lot, item, and purchase order before consuming a fixed receipt", async () => {
    f.memory.exec("UPDATE inventory_lots SET specificationStatus='approved', specificationRejectedRemainingQuantity=0 WHERE id=1");
    for (const [selected, required] of [[1, 2], [2, 2]]) {
      const before = f.snapshot();
      await expect(deliver(3, selected, required)).rejects.toThrow(/دفعة الاستلام المحددة/);
      expect(f.snapshot()).toEqual(before);
      expect(f.get("inventory_lots", selected).remainingQuantity).toBe(selected === 1 ? 20 : 6);
    }
    await expect(deliver(3, 1, 1)).resolves.toMatchObject({ deliveryDocumentId: 1, lotId: 1, quantity: 3 });
    expect(f.get("inventory", 2001).quantity).toBe(17);
    expect(f.get("purchase_order_items", 1001).status).toBe("delivered_to_requester");
    const after = f.snapshot();
    await expect(deliver(3, 1, 1)).rejects.toThrow();
    expect(f.snapshot()).toEqual(after);
    expect(f.get("inventory_lots", 1).remainingQuantity).toBe(17);
    expect(documents).toHaveLength(1);
  });

  it("rejects twelve before any lot, stock, PO or document is changed", async () => {
    const before = f.snapshot();
    await expect(deliver(12)).rejects.toThrow();
    expect(f.snapshot()).toEqual(before);
    expect(f.get("inventory_lots", 1).remainingQuantity).toBe(20);
    expect(documents).toEqual([]);
  });

  it.each(["pending", "rejected"])("issues the accepted eleven while a sibling receipt for the same purchase item remains %s", async status => {
    f.memory.prepare("UPDATE inventory_lots SET purchaseOrderItemId=1001,specificationStatus=? WHERE id=2").run(status);
    f.memory.exec("UPDATE warehouse_receipt_items SET purchaseOrderItemId=1001 WHERE id=4002");
    const sibling = f.get("inventory_lots", 2);
    expect(await deliver(11)).toMatchObject({ lotId: 1, quantity: 11, deliveryDocumentId: 1 });
    expect(f.get("inventory", 2001).quantity).toBe(9);
    expect(f.get("inventory_lots", 1)).toMatchObject({ originalQuantity: 20, remainingQuantity: 9, specificationRejectedRemainingQuantity: 9 });
    expect(f.get("inventory_lots", 2)).toEqual(sibling);
    expect(f.get("inventory", 2002).quantity).toBe(6);
    expect(f.get("purchase_order_items", 1001).status).toBe("received");
    expect(f.get("purchase_orders", 10).status).toBe("partially_received");
    expect(documents).toHaveLength(1);
  });

  it("does not use another old lot to evade the partial receipt's outstanding rejection", async () => {
    const before = f.snapshot();
    await expect(deliver(2, 2)).rejects.toThrow();
    expect(f.snapshot()).toEqual(before);
    expect(f.get("inventory_lots", 2).remainingQuantity).toBe(6);
    expect(documents).toEqual([]);
  });

  it("does not use an ordinary old lot from the same purchase item to complete its partially held sibling", async () => {
    f.memory.exec("UPDATE inventory_lots SET purchaseOrderItemId=1001 WHERE id=2; UPDATE warehouse_receipt_items SET purchaseOrderItemId=1001 WHERE id=4002");
    const before = f.snapshot();
    await expect(deliver(2, 2)).rejects.toThrow(/مطابقة المواصفات/);
    expect(f.snapshot()).toEqual(before);
    expect(f.get("inventory_lots", 1)).toMatchObject({ remainingQuantity: 20, specificationRejectedRemainingQuantity: 9 });
    expect(documents).toEqual([]);
  });

  it("does not issue the rejected reserve on a repeat request after the eleven were delivered", async () => {
    await deliver(11);
    const before = f.snapshot();
    await expect(deliver(1)).rejects.toThrow();
    expect(f.snapshot()).toEqual(before);
    expect(documents).toHaveLength(1);
  });
});
