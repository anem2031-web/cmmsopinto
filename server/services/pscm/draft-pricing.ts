import { and, desc, eq, gt, lt, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import { pscmDraftPricing as table } from "../../../drizzle/pscm-draft-pricing";
import { auditLogs } from "../../../drizzle/schema";
import type { PricingPayload } from "../../../shared/draft-pricing-contract";
import { canManagePscmDraftPricing } from "../../../shared/pscm-draft-pricing";
type Actor = { id: number; name: string; role: string; isActive?: number };
async function database() {
  const db = await (await import("../../_core/db/client")).getDb();
  if (!db) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
  return db;
}
export function assertPricingManager(actor: Actor) {
  if (!canManagePscmDraftPricing(actor))
    throw new TRPCError({ code: "FORBIDDEN" });
}
export function mergePricingRequest(
  old: typeof table.$inferSelect | undefined,
  payload: PricingPayload,
  now = new Date()
) {
  if (old && payload.revision < old.revision)
    throw new TRPCError({ code: "CONFLICT" });
  // Arrival metadata is CMMS-owned, never part of the incoming revision.
  if (old && payload.revision === old.revision) {
    const { arrivals: _arrivals, ...original } = old.payload;
    if (!isDeepStrictEqual(original, payload))
      throw new TRPCError({ code: "CONFLICT" });
  }
  const previous = new Map(
    old?.payload.arrivals?.map(entry => [entry.key, entry.receivedAt])
  );
  const priorKeys = new Set(old?.payload.items.map(item => item.key));
  const arrivals = payload.items.map(({ key }) => ({
    key,
    // Never use the most recent poll as the start time for a legacy item.
    receivedAt: priorKeys.has(key)
      ? (previous.get(key) ?? null)
      : now.toISOString(),
  }));
  const quotes = (old?.quotes ?? []).filter(quote =>
    payload.items.some(item => item.key === quote.key)
  );
  return {
    payload: { ...payload, arrivals },
    quotes,
    revision: payload.revision,
    pendingCount: payload.cancelled
      ? 0
      : payload.items.filter(
          item => !quotes.some(quote => quote.key === item.key)
        ).length,
    updatedAt: now,
  };
}
export async function receiveDraftPricing(payload: PricingPayload) {
  const db = await database();
  return db.transaction(async tx => {
    // Serialize first submissions too; the unique source key prevents duplicate drafts.
    await tx
      .insert(table)
      .values({
        instanceId: payload.instanceId,
        requisitionId: payload.requisitionId,
        number: payload.number,
        ...mergePricingRequest(undefined, payload),
      })
      .onDuplicateKeyUpdate({ set: { id: sql`${table.id}` } });
    const [old] = await tx
      .select()
      .from(table)
      .where(
        and(
          eq(table.instanceId, payload.instanceId),
          eq(table.requisitionId, payload.requisitionId)
        )
      )
      .for("update");
    if (!old || old.number !== payload.number)
      throw new TRPCError({ code: "CONFLICT" });
    const next = mergePricingRequest(old, payload);
    await tx.update(table).set(next).where(eq(table.id, old.id));
    return {
      revision: payload.revision,
      arrivals: next.payload.arrivals,
      items: next.quotes,
    };
  });
}
export async function listDraftPricing(actor: Actor, beforeId?: number) {
  assertPricingManager(actor);
  const rows = await (
    await database()
  )
    .select({
      id: table.id,
      number: table.number,
      pendingCount: table.pendingCount,
      updatedAt: table.updatedAt,
    })
    .from(table)
    .where(
      and(
        gt(table.pendingCount, 0),
        beforeId ? lt(table.id, beforeId) : undefined
      )
    )
    .orderBy(desc(table.id))
    .limit(51);
  return {
    rows: rows.slice(0, 50),
    nextId: rows.length > 50 ? rows[49].id : null,
  };
}
export async function detailDraftPricing(actor: Actor, id: number) {
  assertPricingManager(actor);
  const [row] = await (await database())
    .select()
    .from(table)
    .where(eq(table.id, id));
  if (!row) throw new TRPCError({ code: "NOT_FOUND" });
  return {
    id: row.id,
    number: row.number,
    revision: row.revision,
    projectName: row.payload.projectName,
    taskName: row.payload.taskName,
    items: row.payload.cancelled
      ? []
      : row.payload.items.filter(
          item => !row.quotes.some(quote => quote.key === item.key)
        ),
  };
}
export async function priceDraftItem(
  actor: Actor,
  input: { id: number; revision: number; key: string; unitCost: number }
) {
  assertPricingManager(actor);
  return (await database()).transaction(async tx => {
    const [row] = await tx
      .select()
      .from(table)
      .where(eq(table.id, input.id))
      .for("update");
    if (!row) throw new TRPCError({ code: "NOT_FOUND" });
    if (
      row.revision !== input.revision ||
      row.payload.cancelled ||
      !row.payload.items.some(item => item.key === input.key)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "تغيّرت المسودة في PSCM. حدّث القائمة.",
      });
    const existing = row.quotes.find(quote => quote.key === input.key);
    if (existing) {
      if (existing.unitCost !== input.unitCost)
        throw new TRPCError({ code: "CONFLICT" });
      return { saved: true };
    }
    const quote = {
      key: input.key,
      unitCost: input.unitCost,
      pricedBy: actor.name,
      pricedAt: new Date().toISOString(),
    };
    const quotes = [...row.quotes, quote];
    await tx
      .update(table)
      .set({
        quotes,
        pendingCount: row.payload.items.length - quotes.length,
        updatedAt: new Date(),
      })
      .where(eq(table.id, row.id));
    await tx.insert(auditLogs).values({
      userId: actor.id,
      action: "pscm.draft.priced",
      entityType: "pscm_draft_pricing",
      entityId: row.id,
      newValues: {
        number: row.number,
        revision: row.revision,
        item: row.payload.items.find(item => item.key === input.key),
        receivedAt:
          row.payload.arrivals?.find(entry => entry.key === input.key)
            ?.receivedAt ?? null,
        ...quote,
      },
    });
    return { saved: true };
  });
}
