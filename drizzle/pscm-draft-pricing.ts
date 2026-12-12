import {
  int,
  mysqlTable,
  varchar,
  json,
  timestamp,
  uniqueIndex,
  index,
} from "drizzle-orm/mysql-core";
import type {
  PricingPayload,
  PricingReply,
} from "../shared/draft-pricing-contract";
export const pscmDraftPricing = mysqlTable(
  "pscm_draft_pricing",
  {
    id: int("id").autoincrement().primaryKey(),
    instanceId: varchar("instance_id", { length: 64 }).notNull(),
    requisitionId: int("requisition_id").notNull(),
    number: varchar("number", { length: 50 }).notNull(),
    revision: int("revision").notNull(),
    payload: json("payload")
      .$type<
        PricingPayload & {
          arrivals?: PricingReply["arrivals"];
        }
      >()
      .notNull(),
    quotes: json("quotes").$type<PricingReply["items"]>().notNull(),
    pendingCount: int("pending_count").notNull(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  t => [
    uniqueIndex("pscm_draft_pricing_source_uq").on(
      t.instanceId,
      t.requisitionId
    ),
    index("pscm_draft_pricing_pending_idx").on(t.pendingCount, t.id),
  ]
);
