import { TRPCError } from "@trpc/server";
import { sql, type SQL } from "drizzle-orm";
import type { AchievementTicketEvent, AchievementTicketJourney, AchievementTicketRow } from "../../../shared/achievement-ticket";
import { ticketElapsedMs } from "../../../shared/achievement-ticket-time";
import { currentTicketReport, closureEvidence, ticketTimeIso as iso } from "./ticketCurrentStage";
import { readAdditionalTicketActions } from "./ticketActivityDays";
import { materialActionMessage } from "../../../shared/maintenance-team-tickets/material-routing";
import { stageLabels, type Stage } from "../../../shared/maintenance-team-tickets/model";
import { PRIORITY_LABELS, STATUS_LABELS } from "../../../shared/types";
import { readScopeChunks, groupReadRows } from "../../_core/authz/read-batch";
import { getDb } from "../../_core/db/client";
import { loadTicketReadScope } from "../../_core/db/ticket-read-scope";
import { assertTicketReadable, type TicketAccessUser } from "../../routers/tickets/tickets.access";

type Database = Pick<NonNullable<Awaited<ReturnType<typeof getDb>>>, "execute" | "select">;
export type Person = { id: number; name: string | null; username: string | null };
// Times below are SQL UNIX_TIMESTAMP values. This avoids interpreting the DB session's
// local calendar strings a second time in Node or the browser.
export type Time = number | string | null;
export type Ticket = {
  id: number; parentTicketId: number | null; ticketNumber: string; title: string; description: string | null;
  status: string; priority: string; created: Time; closed: Time; reportedById: number;
  sourceTaskId: number | null; routed: Time; routedBy: number | null; routingNote: string | null;
  department: string | null; manager: number | null;
  technician?: number | null; assigned?: Time; inspectionState?: string | null;
  inspectionSubmitted?: Time; inspectionApproved?: Time; inspectionReturned?: Time;
  legacyGateExit?: Time; legacyGateEntry?: Time; legacyRepairCompleted?: Time;
  path?: string | null; supervisor?: number | null;
};
type History = { id: number; ticketId: number; previous: string | null; status: string; actor: number; at: Time; note: string | null };
type Department = { id: number; ticketId: number; department: string; manager: number; actor: number; at: Time; note: string | null; claimed: Time; claimant: number | null; status?: string };
type Task = { id: number; ticketId: number; departmentId?: number; number: number; name: string | null; description: string | null; actor: number; at: Time; status: string; convertedTicketId: number | null };
type Assignee = { id: number; ticketId: number; taskId: number; actor: number; assignee: number; at: Time };
type Assignment = { id: number; ticketId: number; name: string | null; actor: number; manager?: number | null; at: Time; stage: Stage; entered?: Time };
type Action = { id: number; ticketId: number; assignmentId: number; actor: number; at: Time; kind: string; note: string | null; revision: number };
type Confirmation = { id: number; ticketId: number; actor: number; at: Time; note: string | null };
type Inspection = { id: number; ticketId: number; recorder: number; performer: number | null; at: Time; submitted: Time; status: string; approved: Time; approver: number | null; returned: Time; reviewer: number | null; reason: string | null; note: string | null };
type TicketAudit = { ticketId: number; actor: number; at: Time; action: string; valuesJson: unknown };
export type Evidence = {
  history: History[]; departments: Department[]; tasks: Task[]; assignees: Assignee[];
  assignments: Assignment[]; actions: Action[]; confirmations: Confirmation[]; inspections: Inspection[];
  attachments: { ticketId: number; count: number }[];
  itemResults: { ticketId: number; itemNumber: number; note: string }[];
  audits: TicketAudit[]; teamTablesAvailable: boolean;
  additionalActions?: { ticketId: number; at: Time }[];
};

const rootFilter = sql`t.parentTicketId IS NULL AND t.workflowModel <> 'sub_ticket'`;
const displayTitle = sql`COALESCE(NULLIF(TRIM(t.title_ar),''),t.title)`;
const ticketFields = sql`t.id,t.parentTicketId,t.ticketNumber,${displayTitle} AS title,t.status,t.priority,t.sourceTaskId,t.reportedById,
  UNIX_TIMESTAMP(t.createdAt) AS created,UNIX_TIMESTAMP(t.closedAt) AS closed,
  COALESCE(t.assignedTechnicianId,t.assignedToId) AS technician,UNIX_TIMESTAMP(t.assignedAt) AS assigned,
  t.maintenancePath AS path,t.supervisorId AS supervisor,
  t.inspectionWorkflowStatus AS inspectionState,UNIX_TIMESTAMP(t.inspectionSubmittedAt) AS inspectionSubmitted,
  UNIX_TIMESTAMP(t.inspectionApprovedAt) AS inspectionApproved,UNIX_TIMESTAMP(t.inspectionReturnedAt) AS inspectionReturned,
  UNIX_TIMESTAMP(t.gateExitApprovedAt) AS legacyGateExit,UNIX_TIMESTAMP(t.gateEntryApprovedAt) AS legacyGateEntry,
  UNIX_TIMESTAMP(t.externalRepairCompletedAt) AS legacyRepairCompleted,
  UNIX_TIMESTAMP(t.maintenanceRoutedAt) AS routed,t.maintenanceRoutedById AS routedBy,
  t.maintenanceResponsibleDepartment AS department,t.maintenanceResponsibleManagerId AS manager`;
const detailFields = sql`${ticketFields},COALESCE(NULLIF(TRIM(t.description_ar),''),t.description) AS description,t.maintenanceRoutingNote AS routingNote`;

async function connection() {
  const database = await getDb();
  if (!database) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "تعذرت قراءة رحلة البلاغ" });
  return database;
}

async function rows<T>(db: Database, statement: SQL): Promise<T[]> {
  const [result] = await db.execute(statement);
  if (!Array.isArray(result)) throw new Error("تعذرت قراءة سجل البلاغات");
  return result as T[];
}

function idList(ids: number[]) {
  return sql.join(ids.map(id => sql`${id}`), sql`,`);
}

function ticketRow(ticket: Pick<Ticket, "id" | "ticketNumber" | "title" | "created">): AchievementTicketRow {
  const createdAt = iso(ticket.created);
  if (!createdAt) throw new Error("تعذر قراءة وقت إنشاء البلاغ");
  return { id: Number(ticket.id), ticketNumber: ticket.ticketNumber, title: ticket.title, createdAt };
}

async function assertFamilyReadable(actor: TicketAccessUser, ids: number[], db: Database) {
  const scope = await loadTicketReadScope(actor, ids, db);
  for (const id of ids) {
    const subject = scope.tickets.get(id);
    if (!subject) throw new TRPCError({ code: "NOT_FOUND", message: "البلاغ غير موجود" });
    await assertTicketReadable(actor, subject, undefined, scope.source);
  }
}

export async function listAchievementTickets(input: { search?: string; beforeId?: number }, actor: TicketAccessUser) {
  const db = await connection();
  return db.transaction(tx => readTicketPage(tx, input, actor));
}

async function readTicketPage(db: Database, input: { search?: string; beforeId?: number }, actor: TicketAccessUser) {
  const term = input.search?.trim();
  const pattern = `%${term}%`;
  const result = await rows<Ticket>(db, sql`
    SELECT ${ticketFields} FROM tickets t WHERE ${rootFilter}
    ${input.beforeId ? sql`AND t.id < ${input.beforeId}` : sql``}
    ${term ? sql`AND (t.ticketNumber LIKE ${pattern} OR t.title LIKE ${pattern} OR t.title_ar LIKE ${pattern}
      OR EXISTS (SELECT 1 FROM tickets c WHERE c.parentTicketId=t.id AND c.workflowModel='sub_ticket' AND c.ticketNumber LIKE ${pattern}))` : sql``}
    ORDER BY t.id DESC LIMIT 51`);
  const page = result.slice(0, 50);
  if (!page.length) return { items: [], nextCursor: null };
  const children = await rows<Ticket>(db, sql`SELECT ${ticketFields} FROM tickets t
    WHERE t.parentTicketId IN (${idList(page.map(t => Number(t.id)))}) AND t.workflowModel='sub_ticket'
    ORDER BY t.parentTicketId,t.subTicketSequence,t.id`);
  const family = [...page, ...children], ids = family.map(t => Number(t.id));
  await assertFamilyReadable(actor, ids, db);
  const data = await readEvidence(db, ids, true);
  const people = await readPeople(db, family, data, true);
  const parents = new Map(children.map(t => [Number(t.id), Number(t.parentTicketId)]));
  const byParent = <T extends {ticketId: number}>(list: T[]) => groupReadRows(list, row => parents.get(Number(row.ticketId)) ?? Number(row.ticketId));
  const groups = {
    history: byParent(data.history), departments: byParent(data.departments), tasks: byParent(data.tasks),
    assignees: byParent(data.assignees), assignments: byParent(data.assignments), actions: byParent(data.actions),
    confirmations: byParent(data.confirmations), inspections: byParent(data.inspections), audits: byParent(data.audits),
    additionalActions: byParent(data.additionalActions ?? []),
  };
  const childGroups = groupReadRows(children, row => Number(row.parentTicketId));
  const now = new Date();
  const items = page.map(ticket => {
    const id = Number(ticket.id);
    const evidence: Evidence = {
      history: groups.history.get(id) ?? [], departments: groups.departments.get(id) ?? [], tasks: groups.tasks.get(id) ?? [],
      assignees: groups.assignees.get(id) ?? [], assignments: groups.assignments.get(id) ?? [], actions: groups.actions.get(id) ?? [],
      confirmations: groups.confirmations.get(id) ?? [], inspections: groups.inspections.get(id) ?? [], audits: groups.audits.get(id) ?? [],
      additionalActions: groups.additionalActions.get(id) ?? [], attachments: [], itemResults: [], teamTablesAvailable: data.teamTablesAvailable,
    };
    const { currentStages } = currentTicketReport(ticket, childGroups.get(id) ?? [], evidence, people, now);
    return { ...ticketRow(ticket), currentStages };
  });
  return { items, nextCursor: result.length > 50 ? Number(page[49].id) : null };
}

async function readEvidence(db: Database, ids: number[], summary = false): Promise<Evidence> {
  const batch = <T>(query: (list: SQL) => SQL) => readScopeChunks(ids, chunk => rows<T>(db, query(idList(chunk))));
  const detail = (field: SQL) => summary ? sql`NULL` : field;
  const [history, departments, tasks, assignees, confirmations, inspections, attachments, itemResults, audits, tables, additionalActions] = await Promise.all([
    batch<History>(list => sql`SELECT id,ticketId,fromStatus AS previous,toStatus AS status,changedById AS actor,
      UNIX_TIMESTAMP(createdAt) AS at,${summary ? sql`SUBSTR(notes,1,20)` : sql`notes`} AS note FROM ticket_status_history WHERE ticketId IN (${list}) ORDER BY ticketId,createdAt,id`),
    batch<Department>(list => sql`SELECT id,ticketId,department,status,responsibleManagerId AS manager,routedById AS actor,
      UNIX_TIMESTAMP(routedAt) AS at,${detail(sql`routingNote`)} AS note,claimedById AS claimant,UNIX_TIMESTAMP(claimedAt) AS claimed
      FROM ticket_departments WHERE ticketId IN (${list}) ORDER BY id`),
    batch<Task>(list => sql`SELECT id,ticketId,ticketDepartmentId AS departmentId,taskNumber AS number,${detail(sql`title`)} AS name,${detail(sql`description`)} AS description,createdById AS actor,
      UNIX_TIMESTAMP(createdAt) AS at,status,convertedTicketId FROM ticket_tasks WHERE ticketId IN (${list}) ORDER BY id`),
    batch<Assignee>(list => sql`SELECT a.id,t.ticketId,a.taskId,a.assignedById AS actor,a.userId AS assignee,UNIX_TIMESTAMP(a.assignedAt) AS at
      FROM ticket_task_assignees a JOIN ticket_tasks t ON t.id=a.taskId WHERE t.ticketId IN (${list}) ORDER BY a.id`),
    batch<Confirmation>(list => sql`SELECT id,ticketId,confirmedById AS actor,UNIX_TIMESTAMP(createdAt) AS at,${detail(sql`note`)} AS note
      FROM ticket_confirmations WHERE ticketId IN (${list}) ORDER BY id`),
    batch<Inspection>(list => sql`SELECT id,ticketId,COALESCE(recordedById,inspectorId) AS recorder,performedById AS performer,
      UNIX_TIMESTAMP(createdAt) AS at,UNIX_TIMESTAMP(submittedAt) AS submitted,workflowStatus AS status,
      UNIX_TIMESTAMP(approvedAt) AS approved,approvedById AS approver,
      UNIX_TIMESTAMP(returnedAt) AS returned,returnedById AS reviewer,${detail(sql`returnReason`)} AS reason,
      ${detail(sql`COALESCE(NULLIF(findings,''),inspectionNotes,recommendedAction)`)} AS note FROM inspection_results WHERE ticketId IN (${list}) ORDER BY id`),
    summary ? [] : batch<{ ticketId: number; count: number }>(list => sql`SELECT entityId AS ticketId,COUNT(*) AS count FROM attachments
      WHERE entityType='ticket' AND entityId IN (${list}) GROUP BY entityId`),
    summary ? [] : batch<Evidence["itemResults"][number]>(list => sql`SELECT ticketId,itemNumber,repairNotes AS note FROM ticket_items
      WHERE ticketId IN (${list}) AND repairNotes IS NOT NULL AND repairNotes<>'' ORDER BY ticketId,itemNumber`),
    batch<TicketAudit>(list => sql`SELECT entityId AS ticketId,userId AS actor,UNIX_TIMESTAMP(createdAt) AS at,action,${detail(sql`newValues`)} AS valuesJson FROM audit_logs
      WHERE entityType='ticket' AND action IN ('close_ticket','close_parent_ticket','claim_it_ticket','handover_it_ticket')
      AND entityId IN (${list}) ORDER BY createdAt,id`),
    rows<{ name: string }>(db, sql`SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
      AND TABLE_NAME IN ('ticket_team_assignments','ticket_team_actions','maintenance_teams')`),
    readAdditionalTicketActions(db,ids),
  ]);
  const teamTablesAvailable = tables.length === 3;
  if (tables.length && !teamTablesAvailable) throw new Error("تعذرت قراءة سجل الفرق كاملًا");
  const [assignments, actions, transitions] = teamTablesAvailable ? await Promise.all([
    batch<Assignment>(list => sql`SELECT a.id,a.ticketId,t.name,a.responsibleManagerId AS manager,a.assignedById AS actor,UNIX_TIMESTAMP(a.createdAt) AS at,a.stage
      FROM ticket_team_assignments a JOIN ticket_items i ON i.id=a.ticketItemId AND i.ticketId=a.ticketId
      LEFT JOIN maintenance_teams t ON t.id=a.teamId WHERE a.ticketId IN (${list}) ORDER BY a.id`),
    batch<Action>(list => sql`SELECT h.id,a.ticketId,h.assignmentId,h.actorId AS actor,UNIX_TIMESTAMP(h.createdAt) AS at,h.kind,${detail(sql`h.note`)} AS note,h.revision
      FROM ticket_team_actions h JOIN ticket_team_assignments a ON a.id=h.assignmentId
      JOIN ticket_items i ON i.id=a.ticketItemId AND i.ticketId=a.ticketId WHERE a.ticketId IN (${list}) ORDER BY a.id,h.revision`),
    batch<{assignmentId:number; ticketId:number; stage:string; at:Time}>(list => sql`SELECT a.id AS assignmentId,a.ticketId,
      JSON_EXTRACT(h.newValues,'$.stage') AS stage, UNIX_TIMESTAMP(h.createdAt) AS at
      FROM ticket_team_assignments a JOIN ticket_items i ON i.id=a.ticketItemId AND i.ticketId=a.ticketId
      JOIN audit_logs h ON h.entityId=a.id AND h.entityType='ticket_team_assignment'
      WHERE a.ticketId IN (${list}) AND JSON_EXTRACT(h.newValues,'$.stage') IS NOT NULL
      AND COALESCE(JSON_EXTRACT(h.oldValues,'$.stage'),'') <> JSON_EXTRACT(h.newValues,'$.stage') ORDER BY h.createdAt,h.id`),
  ]) : [[], [], []];
  const assignmentById = new Map(assignments.map(a => [Number(a.id),a]));
  for (const transition of transitions) {
    const assignment = assignmentById.get(Number(transition.assignmentId));
    if (assignment && assignment.stage === String(transition.stage).replace(/^"|"$/g,"")) assignment.entered = transition.at;
    if (transition.at != null) additionalActions.push({ticketId:transition.ticketId,at:Number(transition.at)});
  }
  return { history, departments, tasks, assignees, assignments, actions, confirmations, inspections, attachments, itemResults, audits, teamTablesAvailable, additionalActions };
}

function auditValues(audit: TicketAudit): { from?: number; to?: number; reason?: string } {
  try {
    const value = typeof audit.valuesJson === "string" ? JSON.parse(audit.valuesJson) : audit.valuesJson;
    if (value && typeof value === "object") return value;
  } catch { /* Old rows may not have a structured set of values. */ }
  return {};
}

export async function getAchievementTicketJourney(id: number, actor: TicketAccessUser): Promise<AchievementTicketJourney> {
  const db = await connection();
  return db.transaction(tx => readJourney(tx,id,actor));
}

async function readJourney(db: Database, id: number, actor: TicketAccessUser) {
  const [root] = await rows<Ticket>(db, sql`SELECT ${detailFields} FROM tickets t WHERE t.id=${id} AND ${rootFilter} LIMIT 1`);
  if (!root) throw new TRPCError({ code: "NOT_FOUND", message: "البلاغ الرئيسي غير موجود" });
  const children = await rows<Ticket>(db, sql`SELECT ${detailFields} FROM tickets t
    WHERE t.parentTicketId=${id} AND t.workflowModel='sub_ticket' ORDER BY t.subTicketSequence,t.id`);
  const family = [root, ...children];
  const ids = family.map(ticket => Number(ticket.id));
  await assertFamilyReadable(actor, ids, db);
  const data = await readEvidence(db, ids);
  const people = await readPeople(db, family, data, false);
  return assembleJourney(root, children, data, people, new Date());
}

async function readPeople(db: Database, family: Ticket[], data: Evidence, summary: boolean) {
  const currentUsers = [
    ...family.flatMap(t => [t.reportedById,t.manager,t.technician,t.supervisor]),
    ...data.departments.flatMap(d => [d.claimant,d.manager]), ...data.assignments.map(a => a.manager),
    ...data.assignees.map(a => a.assignee), ...data.actions.filter(a => a.kind === "execution_started" || a.kind === "execution_resumed").map(a => a.actor),
  ];
  const userIds = [...currentUsers,...(summary ? [] : [
    ...family.map(t => t.routedBy), ...data.history.map(h => h.actor),
    ...data.departments.flatMap(d => [d.actor,d.claimant,d.manager]), ...data.tasks.map(t => t.actor),
    ...data.assignees.flatMap(a => [a.actor,a.assignee]), ...data.assignments.map(a => a.actor), ...data.actions.map(a => a.actor),
    ...data.inspections.flatMap(i => [i.recorder,i.performer,i.approver,i.reviewer]), ...data.confirmations.map(c => c.actor),
    ...data.audits.flatMap(a => { const values = auditValues(a); return [a.actor,values.from,values.to]; }),
  ])].map(Number).filter(n => Number.isSafeInteger(n) && n > 0);
  return readScopeChunks(userIds, chunk => rows<Person>(db, sql`SELECT id,name,username FROM users WHERE id IN (${idList(chunk)})`));
}

const statuses: Record<string, string> = { ...STATUS_LABELS,
  pending_triage: "بانتظار الفرز", under_inspection: "قيد الفحص", work_approved: "اعتماد العمل",
  ready_for_closure: "جاهز للإغلاق", out_for_repair: "خارج الموقع للإصلاح",
};
const departments: Record<string, string> = {
  maintenance_report_department_general: "الصيانة العامة", maintenance_report_department_it: "تقنية المعلومات",
  maintenance_report_department_construction: "الإنشاءات",
};
const actionTitles: Record<string, string> = {
  execution_started: "بدء التنفيذ", execution_resumed: "استئناف التنفيذ", execution_joined: "انضمام إلى الزيارة",
  visit_ended: "إنهاء الزيارة", fixed: "تسجيل الإصلاح", ok: "تسجيل نتيجة الفحص السليم",
  blocked: "تسجيل عائق", external: "طلب صيانة خارجية", approve_result: "اعتماد نتيجة الفريق",
  return_to_team: "إعادة النتيجة إلى الفريق", approve_external: "اعتماد الصيانة الخارجية",
  external_handover: "تسليم لإعادة التركيب", needs_material: "طلب مواد", materials_started: "تحديد احتياج المواد",
  material_received: "استلام مواد الفريق", warehouse_issue: "صرف المواد", transfer_confirmed: "تأكيد تحويل المواد",
  purchase_requested: "طلب شراء مواد", material_resolved: "مراجعة صنف المواد", purchase_received: "استلام المشتريات",
  return_received: "استلام مرتجع المواد",
};
const sessionActions = new Set(["execution_started","execution_resumed","execution_joined","visit_ended"]);
const isFinal = (status: string) => status === "closed" || status === "requester_confirmed";
const detailText = (...parts: (string | null | undefined)[]) => Array.from(new Set(parts.filter(Boolean))).join(" · ") || null;

function inspectionEstimate(action: Action | undefined): string | null {
  if (!action?.note) return null;
  try {
    const value = JSON.parse(action.note);
    return value?.version === 1 && Number.isSafeInteger(value.inspectionMinutes) && value.inspectionMinutes > 0 && value.inspectionMinutes <= 525600
      ? `مدة الفحص المقدرة ${value.inspectionMinutes} دقيقة` : null;
  } catch { return null; }
}

type Milestone = AchievementTicketEvent & { rank: number; timing: boolean };
type Point = { time: number; title: string };
type Period = { start: number; end: number | null };

function longestInterval(branches: { number: string; events: Milestone[]; until: string | null; unknownCurrentStart: boolean }[],
  rootNumber: string, busy: Period[], now: number, activeFridays: ReadonlySet<string>): AchievementTicketJourney["longestWait"] {
  let longest: AchievementTicketJourney["longestWait"] = null;
  for (const branch of branches) {
    const points: Point[] = branch.events.filter(e => e.timing).map(e => ({ time: Date.parse(e.at), title: e.title }));
    const finalTime = branch.until ? Date.parse(branch.until) : now;
    const blocked = branch.number === rootNumber ? busy : [];
    for (const period of blocked) {
      points.push({ time: period.start, title: "بدء العمل على البلاغ الفرعي" });
      if (period.end !== null) points.push({ time: period.end, title: "اكتمال البلاغات الفرعية الجارية" });
    }
    if (!branch.unknownCurrentStart && !branch.until) points.push({ time: now, title: "الآن (مرحلة مفتوحة)" });
    const sorted = points.filter(p => Number.isFinite(p.time) && p.time <= finalTime).sort((a,b) => a.time-b.time);
    for (let i = 1; i < sorted.length; i++) {
      const previous = sorted[i-1], current = sorted[i];
      if (blocked.some(p => previous.time < (p.end ?? Infinity) && current.time > p.start)) continue;
      const durationMs = ticketElapsedMs(new Date(previous.time),new Date(current.time),activeFridays);
      if (durationMs <= 0) continue;
      if (longest === null || durationMs > longest.durationMs) {
        longest = { ticketNumber: branch.number, from: previous.title, to: current.title, durationMs };
      }
    }
  }
  return longest;
}

// Coalesce overlapping child lifetimes. The parent's planning/closure intervals can be
// ranked, but simultaneous work already measured under the children must not be ranked again.
function mergePeriods(periods: Period[]): Period[] {
  const merged: Period[] = [];
  for (const p of periods.sort((a,b) => a.start-b.start)) {
    const last = merged.at(-1);
    if (!last || (last.end !== null && p.start > last.end)) merged.push({ ...p });
    else last.end = p.end === null || last.end === null ? null : Math.max(last.end,p.end);
  }
  return merged;
}

export function assembleJourney(root: Ticket, children: Ticket[], data: Evidence, people: Person[], now: Date): AchievementTicketJourney {
  const { currentStages, activeFridays } = currentTicketReport(root,children,data,people,now);
  const users = new Map(people.map(user => [Number(user.id), user]));
  const person = (id: number | null) => {
    const user = id == null ? undefined : users.get(Number(id));
    return user ? detailText(user.name, user.username && `@${user.username}`) : null;
  };
  const group = <T extends { ticketId: number }>(list: T[]) => groupReadRows(list, row => Number(row.ticketId));
  const history = group(data.history), routed = group(data.departments), tasks = group(data.tasks),
    named = group(data.assignees), teams = group(data.assignments), actions = group(data.actions),
    inspections = group(data.inspections), confirmations = group(data.confirmations), audits = group(data.audits);
  const fileCounts = new Map(data.attachments.map(row => [row.ticketId,Number(row.count)]));
  const protocols = new Map(data.actions.filter(a => a.kind === "execution_protocol").map(a => [a.assignmentId,a]));
  const teamById = new Map(data.assignments.map(a => [a.id,a]));
  const taskById = new Map(data.tasks.map(t => [t.id,t]));
  const closeTimes = new Map<number,string | null>();
  const events: Milestone[] = [];
  const clocks: Parameters<typeof longestInterval>[0] = [];
  const openBranches: string[] = [];
  const currentResults: string[] = [];
  const itemResults = group(data.itemResults);
  let currentConfirmation = false;

  for (const ticket of [root,...children]) {
    const id = ticket.id, main = id === root.id, log = history.get(id) ?? [];
    const assignments = teams.get(id) ?? [], teamActions = actions.get(id) ?? [];
    const routes = routed.get(id) ?? [], receipts = confirmations.get(id) ?? [];
    const ticketAudits = audits.get(id) ?? [];
    const itOwnership = ticketAudits.filter(a => a.action === "claim_it_ticket" || a.action === "handover_it_ticket");
    const branch: Milestone[] = [];
    const add = (at: Time, actorId: number | null, title: string, detail: string | null, rank: number, timing = true) => {
      const time = iso(at);
      if (!time) return;
      const actor = actorId == null ? undefined : users.get(Number(actorId));
      branch.push({ ticketNumber: ticket.ticketNumber, at: time, actorName: actor?.name || null,
        username: actor?.username || null, title, detail, rank, timing });
    };
    const first = log[0];
    const initial = first && (!first.previous || first.previous === "new") && ["new","pending_triage","under_inspection","in_progress","department_planning","assigned"].includes(first.status) ? first : null;
    const childTeamStart = !main && assignments.find(a => Number(a.at) === Number(ticket.created));
    if (!childTeamStart) {
      add(ticket.created, main ? ticket.reportedById : initial?.actor ?? null, main ? "إنشاء البلاغ" : "إنشاء التذكرة الفرعية",
        main ? detailText(PRIORITY_LABELS[ticket.priority] ? `أولوية البلاغ المسجلة: ${PRIORITY_LABELS[ticket.priority]}` : null,
          fileCounts.has(id) ? `المرفقات المسجلة للبلاغ: ${fileCounts.get(id)}` : null) :
          detailText(ticket.title, ticket.sourceTaskId ? taskById.get(ticket.sourceTaskId)?.name : null), 0);
    }

    const routeNote = (department: string | null, manager: number | null, note: string | null) =>
      detailText(department ? departments[department] || department : null, person(manager), note);
    for (const route of routes) {
      add(route.at, route.actor, "الفرز والتوجيه", routeNote(route.department,route.manager,route.note), 10);
      if (!itOwnership.length) {
        // The claimedById column also changes on a manager-initiated handover.
        add(route.claimed, null, "إسناد متابعة البلاغ", detailText(departments[route.department],person(route.claimant)), 11);
      }
    }
    for (const change of itOwnership) {
      const values = auditValues(change);
      const recipient = person(values.to ?? null);
      add(change.at,change.actor,change.action === "claim_it_ticket" ? "استلام بلاغ تقنية المعلومات" : "تسليم متابعة البلاغ",
        detailText(recipient ? `المستلم ${recipient}` : null,values.reason),11);
    }
    if (!routes.length && ticket.routed && (main || !ticket.sourceTaskId)) {
      add(ticket.routed, ticket.routedBy, "الفرز والتوجيه", routeNote(ticket.department,ticket.manager,ticket.routingNote), 10);
    }
    for (const task of tasks.get(id) ?? []) {
      add(task.at, task.actor, "إنشاء مهمة الإصلاح", detailText(`المهمة ${task.number}`,task.name,task.description), 20);
    }
    for (const entry of named.get(id) ?? []) {
      const task = taskById.get(entry.taskId);
      add(entry.at, entry.actor, "إسناد مهمة لفني", detailText(task?.name,person(entry.assignee)), 21);
    }
    for (const team of assignments) {
      const source = ticket.sourceTaskId ? taskById.get(ticket.sourceTaskId) : null;
      add(team.at, team.actor, team.name ? `الإسناد إلى ${team.name}` : "إسناد المهمة للفريق",
        detailText(ticket.title,source?.description,inspectionEstimate(protocols.get(team.id))), 22);
    }
    for (const a of teamActions) {
      if (a.kind === "execution_protocol" || a.kind === "assigned") continue;
      const note = sessionActions.has(a.kind) || !a.note ? null : materialActionMessage(a.note);
      add(a.at, a.actor, actionTitles[a.kind] || "إجراء مسجل للفريق", detailText(teamById.get(a.assignmentId)?.name,note),
        30 + (a.revision / (1+a.revision)), a.kind !== "execution_joined" && !!actionTitles[a.kind]);
    }
    for (const check of inspections.get(id) ?? []) {
      const performed = person(check.performer);
      const draft = !check.submitted && check.status === "maintenance_inspection_result_draft";
      add(check.submitted ?? check.at, check.recorder, draft ? "حفظ مسودة الفحص" : check.submitted ? "إرسال نتيجة الفحص" : "تسجيل الفحص",
        detailText(check.note,performed ? `أجرى الفحص ${performed}` : null), 31, !draft);
      add(check.returned, check.reviewer, "إعادة الفحص للتصحيح", check.reason, 32);
      add(check.approved, check.approver, "اعتماد الفحص", null, 33);
    }

    const { ticketClosure, audit, closed, closeAt, confirmed } = closureEvidence(ticket,log,ticketAudits,receipts);
    closeTimes.set(id,iso(closeAt));
    if (main) currentConfirmation = confirmed;
    for (const h of log) {
      if (h === initial && (!main || h.status === "pending_triage" || h.status === "new")) continue;
      if ((h === ticketClosure && closed) || (h.status === "requester_confirmed" &&
        receipts.some(c => c.actor === h.actor && Math.abs(Number(c.at) - Number(h.at)) < 60))) continue;
      // The writers emit these summaries in addition to their structured routing / team decisions.
      if ((routes.length || ticket.routed) && h.status === "department_planning" && /^تم اعتماد \d+ جهة|^تم توجيه البلاغ آليًا/.test(h.note ?? "")) continue;
      if (h.status === "ready_for_closure" && (h.note ?? "").startsWith("اعتماد تنفيذ الفريق:") &&
          teamActions.some(a => a.kind === "approve_result" && a.actor === h.actor && (h.note ?? "").endsWith(a.note ?? ""))) continue;
      const itemNumber = /^بند\s+(\d+)/.exec(h.note ?? "");
      const label = h.status === "closed" && itemNumber ? `اعتماد إغلاق البند ${itemNumber[1]}`
        : h.previous === h.status ? "إجراء مسجل على البلاغ" : statuses[h.status] || h.status;
      add(h.at, h.actor, label, h.note, 35, h.previous !== h.status && h.status !== "requester_confirmed");
    }
    if (closed) {
      add(closeAt, ticketClosure?.actor ?? audit?.actor ?? null, main ? "إغلاق البلاغ الرئيسي" : "إغلاق التذكرة الفرعية", ticketClosure?.note ?? null, 50);
    }
    for (const c of receipts) add(c.at,c.actor,"تأكيد مقدم البلاغ",c.note,60,false);
    // An item has a current repair note, not an author or event timestamp for each revision.
    // Only expose unrepresented notes as current state, never attribute them to an earlier repair.
    for (const item of itemResults.get(id) ?? []) {
      if (!branch.some(e => e.detail?.includes(item.note))) currentResults.push(`${ticket.ticketNumber}، البند ${item.itemNumber}، ملاحظة الإصلاح المسجلة: ${item.note}`);
    }
    branch.sort((a,b) => a.at.localeCompare(b.at) || a.rank-b.rank);
    events.push(...branch);
    // A terminal ticket missing any closure evidence must never keep accumulating age.
    clocks.push({ number: ticket.ticketNumber, events: branch, until: iso(closeAt),
      unknownCurrentStart: closed || (branch.filter(e => e.timing).length <= 1 && (!initial || initial.status !== ticket.status)) });
    if (!main && !closed) {
      const teamStates = assignments.filter(a => a.stage !== "closed").map(a => detailText(a.name,stageLabels[a.stage]));
      openBranches.push(`${ticket.ticketNumber} — ${teamStates.filter(Boolean).join("، ") || statuses[ticket.status] || ticket.status}`);
    }
  }
  const isClosed = isFinal(root.status);
  const pendingTasks = (tasks.get(root.id) ?? []).filter(t => t.status !== "cancelled" && !t.convertedTicketId);
  let statusLabel = statuses[root.status] || root.status;
  if (!isClosed && openBranches.length) statusLabel = "بانتظار استكمال البلاغات الفرعية";
  else if (!isClosed && pendingTasks.length) statusLabel = "بانتظار استكمال توزيع المهام";
  else if (!isClosed && children.length) statusLabel = "اكتملت البلاغات الفرعية، بانتظار إغلاق البلاغ الرئيسي";
  const notes = isClosed ? (currentConfirmation ? "سُجّل تأكيد إتمام العمل." : "بانتظار تأكيد مقدم البلاغ إتمام الإصلاح.") :
    detailText(...openBranches,pendingTasks.length ? `مهام لم تتحول إلى بلاغ فرعي: ${pendingTasks.length}` : null);
  const periods = children.flatMap(child => {
    const start = iso(child.created), end = closeTimes.get(child.id);
    return start ? [{ start: Date.parse(start), end: end ? Date.parse(end) : null }] : [];
  });
  return { ticket: ticketRow(root), description: root.description, isClosed, statusLabel,
    statusNote: detailText(notes,...currentResults,data.teamTablesAvailable ? null : "سجلات تنفيذ الفرق غير متاحة في هذه القاعدة."),
    closedAt: closeTimes.get(root.id) ?? null, asOf: now.toISOString(), activeFridays: Array.from(activeFridays).sort(), currentStages,
    events: events.sort((a,b) => a.at.localeCompare(b.at) || a.rank-b.rank || a.ticketNumber.localeCompare(b.ticketNumber))
      .map(({rank, timing, ...event}) => event),
    longestWait: longestInterval(clocks,root.ticketNumber,mergePeriods(periods),now.getTime(),activeFridays),
  };
}
