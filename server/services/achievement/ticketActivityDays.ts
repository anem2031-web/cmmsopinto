import { sql, type SQL } from "drizzle-orm";
import { readScopeChunks } from "../../_core/authz/read-batch";
import type { getDb } from "../../_core/db/client";
import { ticketFridayKey } from "../../../shared/achievement-ticket-time";

type Reader = Pick<NonNullable<Awaited<ReturnType<typeof getDb>>>, "execute">;
type Activity = { ticketId: number; at: number };

// Only explicit user actions can turn a Friday into a working day. Generic
// updatedAt, page views, PDF generation and automatic translation are excluded.
export function readAdditionalTicketActions(db: Reader, ids: number[]): Promise<Activity[]> {
  return readScopeChunks(ids, async chunk => {
    const list = sql.join(chunk.map(id => sql`${id}`), sql`,`);
    async function dates(query: SQL): Promise<Activity[]> {
      const [result] = await db.execute(query);
      if (!Array.isArray(result)) throw new Error("تعذرت قراءة أوقات إجراءات البلاغ");
      const activity: Activity[] = [];
      for (const { ticketId, ...timestamps } of result as unknown as { ticketId: number; [field: string]: number | string | null }[]) {
        for (const value of Object.values(timestamps)) {
          if (value == null) continue;
          const at = Number(value);
          if (Number.isFinite(at) && ticketFridayKey(new Date(at * 1000))) activity.push({ ticketId: Number(ticketId), at });
        }
      }
      return activity;
    }
    const [audited, items] = await Promise.all([
      dates(sql`SELECT entityId AS ticketId, UNIX_TIMESTAMP(createdAt) AS at FROM audit_logs
        WHERE entityType='ticket' AND entityId IN (${list}) AND userId IS NOT NULL
        AND action IN ('create_ticket','update_ticket','add_attachment','delete_attachment','assign_ticket_technician',
          'reassign_ticket_technician','route_maintenance_ticket','route_maintenance_ticket_departments','create_ticket_department_task',
          'promote_ticket_task_to_subticket','transfer_it_ticket_department','prepare_external_maintenance_asset',
          'claim_it_ticket','handover_it_ticket','record_and_approve_ticket_inspection','submit_ticket_inspection',
          'save_ticket_inspection_draft','approve_ticket_inspection','return_ticket_inspection',
          'close_ticket','close_parent_ticket','confirm_ticket_completion')
        UNION ALL SELECT i.ticketId, UNIX_TIMESTAMP(a.createdAt) FROM ticket_items i
          JOIN audit_logs a ON a.entityType='ticket_item' AND a.entityId=i.id
          WHERE i.ticketId IN (${list}) AND a.userId IS NOT NULL
          AND a.action IN ('close_ticket_item','external_route_returned','external_route_decided','add_attachment','delete_attachment')
        UNION ALL SELECT entityId, UNIX_TIMESTAMP(createdAt) FROM attachments
          WHERE entityType='ticket' AND entityId IN (${list}) AND uploadedById IS NOT NULL`),
      dates(sql`SELECT ticketId, UNIX_TIMESTAMP(CASE WHEN createdById IS NOT NULL THEN createdAt END) AS created,
        UNIX_TIMESTAMP(routedAt) AS routed, UNIX_TIMESTAMP(approvedAt) AS approved,
        UNIX_TIMESTAMP(assignedAt) AS assigned, UNIX_TIMESTAMP(closedAt) AS closed
        FROM ticket_items WHERE ticketId IN (${list})`),
    ]);
    return [...audited, ...items];
  });
}
