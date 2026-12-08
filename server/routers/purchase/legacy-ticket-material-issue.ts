import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { auditLogs, users } from "../../../drizzle/schema";
import { APP_ROLE } from "../../../shared/roles";
import * as db from "../../_core/db";
import { isInventoryLotsEnabled } from "../../_core/inventory-lots";
import { assertCanPerformItemStatusPOAction } from "../../_core/authz/guard";
import { listLegacyTicketMaterials } from "../../services/inventory/legacy-ticket-materials";
import { issueCostAllocationsSchema } from "../inventory/issue-cost-allocation.schema";
import { syncPathBTicketFromPurchaseOrder } from "./ticket-purchase-workflow";

type Actor = { id: number; role: string; isActive?: number | null };
const writers = new Set<string>([APP_ROLE.WAREHOUSE, APP_ROLE.ADMIN, APP_ROLE.OWNER]);

export const legacyTicketIssueInput = z.object({
  purchaseItemId: z.number().int().positive(),
  deliveredToId: z.number().int().positive(),
  costAllocations: issueCostAllocationsSchema.optional(),
  notes: z.string().trim().max(2000).optional(),
}).strict();

export async function warehouseLegacyMaterials(actor: Actor) {
  if (Number(actor.isActive) !== 1 || !(writers.has(actor.role) || actor.role === APP_ROLE.SENIOR_MANAGEMENT)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "طلبات مواد التذاكر للمستودع فقط" });
  }
  const database = await db.getDb();
  if (!database) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذر الاتصال بقاعدة البيانات" });
  const current = await db.getUserById(actor.id, database);
  if (Number(current?.isActive) !== 1 || current?.role !== actor.role) {
    throw new TRPCError({ code: "FORBIDDEN", message: "تغيّرت صلاحية المستخدم" });
  }
  if (!isInventoryLotsEnabled()) return [];
  return (await listLegacyTicketMaterials(database)).map(({ lotTrackingToken, ...material }) => material);
}

export interface DeliveryNotification {
  actorId: number;
  actualRecipientId: number;
  actualRecipientName: string;
}

export async function issueLegacyTicketMaterial(
  input: z.infer<typeof legacyTicketIssueInput>,
  actor: Actor,
  validateRecipient: (id: number, ticket: any, tx: any) => Promise<{ name: string | null }>,
  notify: (ticket: any, params: DeliveryNotification) => Promise<void>,
) {
  if (Number(actor.isActive) !== 1 || !writers.has(actor.role)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "تسليم مواد البلاغ لأمين المستودع فقط" });
  }
  if (!isInventoryLotsEnabled()) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "يتطلب تسليم مواد البلاغ تفعيل تتبع الدفعات" });
  }
  const committed = await db.withTransaction(async tx => {
    const [current] = await tx.select({ id: users.id, role: users.role, isActive: users.isActive })
      .from(users).where(eq(users.id, actor.id)).for("update");
    if (Number(current?.isActive) !== 1 || current?.role !== actor.role) {
      throw new TRPCError({ code: "FORBIDDEN", message: "تغيّرت صلاحية مستخدم المستودع" });
    }
    const [material] = await listLegacyTicketMaterials(tx, input.purchaseItemId, true);
    if (!material) {
      throw new TRPCError({ code: "CONFLICT", message: "لم يعد هذا الاحتياج القديم جاهزًا للصرف؛ حدّث القائمة" });
    }
    const line = await db.getPOItemById(material.purchaseItemId, tx);
    if (!line || line.purchaseOrderId !== material.purchaseOrderId || line.status !== "delivered_to_warehouse") {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّرت حالة بند الشراء؛ حدّث القائمة" });
    }
    assertCanPerformItemStatusPOAction("confirmDeliveryToRequester", current, line.status);
    const ticket = await db.getTicketById(material.ticketId, tx);
    if (!ticket || ticket.assignedToId !== material.assignedTechnicianId) {
      throw new TRPCError({ code: "CONFLICT", message: "تغيّر إسناد البلاغ؛ حدّث القائمة" });
    }
    const recipient = await validateRecipient(input.deliveredToId, ticket, tx);
    const allocation = input.costAllocations?.[0];
    if (!allocation || allocation.quantity !== material.quantity ||
      (allocation.ticketItemId != null && allocation.ticketItemId !== material.ticketItemId) ||
      (material.siteId != null && allocation.beneficiarySiteId !== material.siteId) ||
      (material.sectionId != null && allocation.beneficiarySectionId !== material.sectionId) ||
      (material.assetId != null && allocation.beneficiaryAssetId !== material.assetId)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "جهة تحميل التكلفة وكمية الصرف يجب أن تطابقا احتياج البلاغ" });
    }
    const delivery = await db.issueDelivery({
      inventoryId: material.inventoryId,
      quantity: material.quantity,
      unit: material.unit,
      performedById: current.id,
      deliveredToId: input.deliveredToId,
      purchaseOrderItemId: material.purchaseItemId,
      ticketId: material.ticketId,
      ticketItemId: material.ticketItemId ?? undefined,
      ticketNumber: material.ticketNumber,
      assignedTechnicianId: material.assignedTechnicianId,
      assignedTechnicianName: material.assignedTechnicianName ?? undefined,
      lotTrackingToken: material.lotTrackingToken,
      requiredReceiptLotId: material.lotId,
      markPurchaseOrderItemDelivered: true,
      costAllocations: [{ beneficiarySiteId: allocation.beneficiarySiteId, beneficiarySectionId: allocation.beneficiarySectionId,
        beneficiaryAssetId: allocation.beneficiaryAssetId, quantity: material.quantity }],
      warehousePhotoUrl: line.warehousePhotoUrl ?? undefined,
      notes: input.notes || "تسليم مادة مرتبطة ببلاغ — مسار الشراء القديم",
    }, tx);
    if (!delivery.deliveryDocumentId || !delivery.inventoryTransactionId || delivery.lotId !== material.lotId) {
      throw new Error("تعذر توثيق تسليم مادة البلاغ من دفعة الاستلام المحددة");
    }

    await syncPathBTicketFromPurchaseOrder(material.purchaseOrderId, current.id, "تم تسليم مادة مرتبطة بالبلاغ من المخزون", tx);
    const after = await db.getTicketById(material.ticketId, tx);
    if (!after) throw new Error("تعذرت قراءة البلاغ بعد مزامنة التسليم");
    await tx.insert(auditLogs).values({
      userId: current.id, action: "deliver_legacy_ticket_material", entityType: "purchase_order_item", entityId: material.purchaseItemId,
      newValues: { ticketId: material.ticketId, ticketItemId: material.ticketItemId, inventoryId: material.inventoryId,
        lotId: material.lotId, quantity: material.quantity, unit: material.unit, assignedTechnicianId: material.assignedTechnicianId,
        deliveredToId: input.deliveredToId, deliveryNumber: delivery.deliveryNumber, deliveryDocumentId: delivery.deliveryDocumentId,
        inventoryTransactionId: delivery.inventoryTransactionId, costAllocationCount: delivery.costAllocationCount,
        allocatedCostTotal: delivery.allocatedCostTotal },
    });
    return {
      result: { success: true, deliveryNumber: delivery.deliveryNumber, deliveryDocumentId: delivery.deliveryDocumentId, ticketStatus: String(after.status) },
      unlockedTicket: ticket.status !== "received_warehouse" && after.status === "received_warehouse" ? after : null,
      recipientName: recipient.name || "فني",
    };
  });

  let notificationWarning = false;
  if (committed.unlockedTicket) {
    try {
      await notify(committed.unlockedTicket, { actorId: actor.id, actualRecipientId: input.deliveredToId, actualRecipientName: committed.recipientName });
    } catch (error) {
      notificationWarning = true;
      console.error("[LegacyTicketMaterial] Delivery committed; notification failed", committed.result.deliveryNumber, error);
    }
  }
  return { ...committed.result, notificationWarning };
}
