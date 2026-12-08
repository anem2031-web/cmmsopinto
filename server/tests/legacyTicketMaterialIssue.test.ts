import { beforeEach, describe, expect, it, vi } from "vitest";
import { router } from "../_core/trpc";
import { purchaseOrdersRouter } from "../routers/purchase/purchase-orders.router";
import { listLegacyTicketMaterials } from "../services/inventory/legacy-ticket-materials";
import * as db from "../_core/db";

vi.mock("../_core/env", () => ({ ENV: {} }));
vi.mock("../_core/db/client", () => ({ getDb: () => { throw Error("unexpected external connection"); } }));
vi.mock("../_core/db", () => ({
  getDb: vi.fn(), getUserById: vi.fn(), withTransaction: vi.fn(), getPOItemById: vi.fn(), getTicketById: vi.fn(),
  issueDelivery: vi.fn(), getPurchaseOrderById: vi.fn(), getPurchaseOrdersByTicketId: vi.fn(), getPurchaseOrdersByTicketItemId: vi.fn(),
  getTicketItemById: vi.fn(), getPOItems: vi.fn(), updateTicket: vi.fn(), updateTicketItem: vi.fn(), syncSingleTicketItem: vi.fn(),
  addTicketStatusHistory: vi.fn(), createNotification: vi.fn(), getTicketWorkflowManagerUsers: vi.fn(),
}));
vi.mock("../services/inventory/legacy-ticket-materials", () => ({ listLegacyTicketMaterials: vi.fn() }));
vi.mock("../_core/inventory-lots", () => ({ isInventoryLotsEnabled: () => true }));

const app = router({ purchaseOrders: purchaseOrdersRouter });
const material = {
  purchaseItemId: 3570492, purchaseOrderId: 3600196, purchaseTicketItemId: null, ticketId: 1860333,
  ticketItemId: 4, ticketNumber: "MT-2026-00401-01", poNumber: "PR-2026-0482",
  lotId: 60013, inventoryId: 300009, itemName: "مادة", lotCode: "LOT-2026-00613",
  quantity: 3, unit: "قطعة", lotTrackingToken: "private-token", assignedTechnicianId: 20,
  assignedTechnicianName: "Original", siteId: 3, sectionId: 4, assetId: null, issueUnitCost: 12,
};
const actor = { id: 1, role: "warehouse", isActive: 1 };
const receiver = { id: 2, role: "technician", name: "Actual", isActive: 1 };
const input = { purchaseItemId: material.purchaseItemId, deliveredToId: receiver.id,
  costAllocations: [{ beneficiarySiteId: 3, beneficiarySectionId: 4, quantity: 3 }] };
const caller = (user = actor) => app.createCaller({ user, req: { headers: {} }, res: {} } as any).purchaseOrders;
const initial = () => ({ stock: 8, lineStatus: "delivered_to_warehouse", ticketStatus: "purchased", itemStatus: "purchased", audits: [] as any[] });
let saved = initial();
let liveActor = actor;
let liveReceiver = receiver;
let purchaseTicketItemId: number | null;
let siblingPending: boolean;
let failOnAudit: boolean;
let failOnHistory: boolean;
let lock = Promise.resolve();
let tx: any;
const mocks = db as any;

beforeEach(() => {
  vi.resetAllMocks();
  saved = initial(); liveActor = actor; liveReceiver = receiver;
  purchaseTicketItemId = null; siblingPending = false; failOnAudit = false; failOnHistory = false;
  lock = Promise.resolve();
  mocks.getDb.mockResolvedValue({});
  mocks.getUserById.mockImplementation(async () => liveActor);
  mocks.withTransaction.mockImplementation(async (write: (tx: any) => Promise<unknown>) => {
    const previous = lock;
    let release!: () => void;
    lock = new Promise<void>(resolve => { release = resolve; });
    await previous;
    const draft = structuredClone(saved);
    tx = { draft, execute: async () => [[]],
      select: (columns?: unknown) => ({ from: () => ({ where: () => ({ for: () => [columns ? liveActor : liveReceiver] }) }) }),
      insert: () => ({ values: (audit: unknown) => {
        if (failOnAudit) throw new Error("audit unavailable");
        draft.audits.push(audit);
      } }),
    };
    try { const value = await write(tx); saved = draft; return value; } finally { release(); }
  });
  vi.mocked(listLegacyTicketMaterials).mockImplementation(async (connection, id, locked) => {
    if (id === undefined) return saved.lineStatus === "delivered_to_warehouse" ? [material] : [];
    expect(connection).toBe(tx); expect(locked).toBe(true);
    return id === material.purchaseItemId && tx.draft.lineStatus === "delivered_to_warehouse" ? [material] : [];
  });
  mocks.getPOItemById.mockImplementation(async (_id: number, connection: any) => {
    expect(connection).toBe(tx);
    return { id: material.purchaseItemId, purchaseOrderId: material.purchaseOrderId, status: tx.draft.lineStatus };
  });
  mocks.getTicketById.mockImplementation(async (_id: number, connection: any) => {
    expect(connection).toBe(tx);
    return { id: material.ticketId, maintenancePath: "B", workflowModel: "sub_ticket",
      status: tx.draft.ticketStatus, assignedToId: material.assignedTechnicianId, ticketNumber: material.ticketNumber };
  });
  mocks.getTicketItemById.mockImplementation(async (_id: number, connection: any) => {
    expect(connection).toBe(tx);
    return { id: material.ticketItemId, ticketId: material.ticketId, itemNumber: 1, maintenancePath: "B", status: tx.draft.itemStatus };
  });
  mocks.issueDelivery.mockImplementation(async (data: any, connection: any) => {
    expect(connection).toBe(tx);
    expect(data).toMatchObject({ inventoryId: material.inventoryId, quantity: 3, unit: material.unit, performedById: actor.id,
      deliveredToId: receiver.id, purchaseOrderItemId: material.purchaseItemId, ticketId: material.ticketId, ticketItemId: material.ticketItemId,
      assignedTechnicianId: material.assignedTechnicianId, assignedTechnicianName: "Original", ticketNumber: material.ticketNumber,
      lotTrackingToken: material.lotTrackingToken, requiredReceiptLotId: material.lotId, costAllocations: input.costAllocations,
      markPurchaseOrderItemDelivered: true });
    tx.draft.stock -= data.quantity; tx.draft.lineStatus = "delivered_to_requester";
    return { deliveryDocumentId: 9, inventoryTransactionId: 7, lotId: material.lotId, deliveryNumber: "DEL-001", costAllocationCount: 1, allocatedCostTotal: 36 };
  });
  const po = () => ({ id: material.purchaseOrderId, ticketId: material.ticketId, ticketItemId: purchaseTicketItemId, status: "received" });
  mocks.getPurchaseOrderById.mockImplementation(async (_id: number, connection: any) => { expect(connection).toBe(tx); return po(); });
  for (const reader of [mocks.getPurchaseOrdersByTicketId, mocks.getPurchaseOrdersByTicketItemId]) {
    reader.mockImplementation(async (_id: number, connection: any) => { expect(connection).toBe(tx); return [po()]; });
  }
  mocks.getPOItems.mockImplementation(async (_id: number, connection: any) => {
    expect(connection).toBe(tx);
    return [tx.draft.lineStatus, ...(siblingPending ? ["delivered_to_warehouse"] : [])].map((status, i) =>
      ({ id: material.purchaseItemId + i, purchaseOrderId: material.purchaseOrderId, status }));
  });
  mocks.updateTicket.mockImplementation(async (_id: number, patch: any, connection: any) => { expect(connection).toBe(tx); tx.draft.ticketStatus = patch.status; });
  for (const write of [mocks.syncSingleTicketItem, mocks.updateTicketItem]) {
    write.mockImplementation(async (_id: number, patch: any, connection: any) => { expect(connection).toBe(tx); tx.draft.itemStatus = patch.status; });
  }
  mocks.addTicketStatusHistory.mockImplementation(async (_history: any, connection: any) => {
    expect(connection).toBe(tx); if (failOnHistory) throw Error("stage unavailable");
  });
  mocks.getTicketWorkflowManagerUsers.mockResolvedValue([]);
});

describe("legacy Path B warehouse delivery RPC", () => {
  it.each(["warehouse", "admin", "owner", "senior_management"])("limits the pending list to active %s and strips the QR token", async role => {
    liveActor = { ...actor, role };
    const rows = await caller(liveActor).legacyTicketMaterials();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: 3, ticketNumber: material.ticketNumber });
    expect(rows[0]).not.toHaveProperty("lotTrackingToken");
    liveActor = { ...liveActor, isActive: 0 };
    await expect(caller({ ...actor, role }).legacyTicketMaterials()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it.each([false, true])("uses the existing Path B progression and preserves the separate actual recipient (PO item-linked = %s)", async linked => {
    purchaseTicketItemId = linked ? material.ticketItemId : null;
    expect(await caller().issueLegacyTicketMaterial(input)).toEqual({
      success: true, deliveryDocumentId: 9, deliveryNumber: "DEL-001", ticketStatus: "received_warehouse", notificationWarning: false,
    });
    expect(saved).toMatchObject({ stock: 5, ticketStatus: "received_warehouse", itemStatus: "received_warehouse", lineStatus: "delivered_to_requester" });
    expect(saved.audits[0].newValues).toMatchObject({ deliveredToId: 2, assignedTechnicianId: 20, inventoryTransactionId: 7, lotId: material.lotId });
    expect(mocks.createNotification.mock.calls.map(([row]: any[]) => row.userId)).toEqual([20, 2]);
    expect(await caller().legacyTicketMaterials()).toEqual([]);
  });
  it("keeps repair locked when another active purchase item is still pending", async () => {
    siblingPending = true;
    await expect(caller().issueLegacyTicketMaterial(input)).resolves.toMatchObject({ ticketStatus: "purchased" });
    expect(mocks.createNotification).not.toHaveBeenCalled();
  });
  it("locks the source again for simultaneous submissions, then rejects a later replay", async () => {
    const results = await Promise.allSettled([caller().issueLegacyTicketMaterial(input), caller().issueLegacyTicketMaterial(input)]);
    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await expect(caller().issueLegacyTicketMaterial(input)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(saved.stock).toBe(5); expect(saved.audits).toHaveLength(1); expect(mocks.issueDelivery).toHaveBeenCalledTimes(1);
  });
  it.each(["senior_management", "technician", "purchase_requester"])("rejects direct issue by %s", async role => {
    await expect(caller({ ...actor, role }).issueLegacyTicketMaterial(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mocks.issueDelivery).not.toHaveBeenCalled();
  });
  it("rejects a revoked warehouse actor, stale source, invalid recipient, changed destination and forged lot or quantity", async () => {
    liveActor = { ...actor, isActive: 0 };
    await expect(caller().issueLegacyTicketMaterial(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    liveActor = actor;
    await expect(caller().issueLegacyTicketMaterial({ ...input, purchaseItemId: 999 })).rejects.toMatchObject({ code: "CONFLICT" });
    for (const recipient of [{ ...receiver, role: "warehouse" }, { ...receiver, isActive: 0 }]) {
      liveReceiver = recipient;
      await expect(caller().issueLegacyTicketMaterial(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    liveReceiver = receiver;
    for (const changes of [{ quantity: 5 }, { beneficiarySectionId: 111 }, { ticketItemId: 66 }]) {
      await expect(caller().issueLegacyTicketMaterial({ ...input, costAllocations: [{ ...input.costAllocations[0], ...changes }] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    await expect(caller().issueLegacyTicketMaterial({ ...input, lotTrackingToken: "other", quantity: 2 } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.issueDelivery).not.toHaveBeenCalled(); expect(saved).toEqual(initial());
  });
  it.each(["history", "audit"])("rolls stock, PO, ticket and document back if %s fails; retry can finish", async fail => {
    failOnAudit = fail === "audit"; failOnHistory = fail === "history";
    await expect(caller().issueLegacyTicketMaterial(input)).rejects.toThrow(/unavailable/);
    expect(saved).toEqual(initial()); expect(mocks.createNotification).not.toHaveBeenCalled();
    failOnHistory = failOnAudit = false;
    await expect(caller().issueLegacyTicketMaterial(input)).resolves.toHaveProperty("deliveryNumber", "DEL-001");
  });
});
