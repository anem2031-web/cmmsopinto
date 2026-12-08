import type { AchievementTicketCurrentStage } from "../../../shared/achievement-ticket";
import { ticketElapsedMs, ticketFridayKey } from "../../../shared/achievement-ticket-time";
import { STATUS_LABELS } from "../../../shared/types";
import { groupReadRows } from "../../_core/authz/read-batch";
import type { Evidence, Person, Ticket, Time } from "./ticketJourney";

export function ticketTimeIso(value: Time | undefined): string | null {
  if (value == null || value === "") return null;
  const date = new Date(Number(value) * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

const isClosed = (status: string | null) => status === "closed" || status === "requester_confirmed";
const isItemHistory = (note: string | null) => /^بند\s+\d+/.test(note ?? "");

export function closureEvidence(ticket: Ticket, log: Evidence["history"], audits: Evidence["audits"], receipts: Evidence["confirmations"]) {
  const reopened = log.filter(h => isClosed(h.previous) && !isClosed(h.status) && !isItemHistory(h.note)).at(-1);
  const thisCycle = (at: Time) => at != null && (!reopened || Number(at) >= Number(reopened.at));
  const ticketClosure = log.filter(h => h.status === "closed" && !isItemHistory(h.note) && thisCycle(h.at)).at(-1);
  const audit = audits.filter(a => ["close_ticket","close_parent_ticket"].includes(a.action) && thisCycle(a.at)).at(-1);
  const closed = isClosed(ticket.status);
  const closeAt = closed ? (thisCycle(ticket.closed) ? ticket.closed : ticketClosure?.at ?? audit?.at ?? null) : null;
  const confirmed = closed && (ticket.status === "requester_confirmed" || receipts.some(c => thisCycle(c.at)) ||
    log.some(h => h.status === "requester_confirmed" && !isItemHistory(h.note) && thisCycle(h.at)));
  return { ticketClosure, audit, closed, closeAt, confirmed };
}

// All input dates are recorded workflow evidence for ONE root and its children.
// Adding a synthetic "now" or the generic updatedAt here would activate idle Fridays.
function actionFridays(family: Ticket[], data: Evidence, now: Date) {
  const days = new Set<string>();
  function mark(...values: (Time | undefined)[]) {
    for (const value of values) {
      const stamp = ticketTimeIso(value);
      if (!stamp || Date.parse(stamp) > now.getTime()) continue;
      const key = ticketFridayKey(stamp);
      if (key) days.add(key);
    }
  }
  for (const t of family) mark(t.created,t.routed,t.closed,t.assigned,t.inspectionSubmitted,t.inspectionApproved,t.inspectionReturned,
    t.legacyGateExit,t.legacyGateEntry,t.legacyRepairCompleted);
  for (const r of data.departments) mark(r.at,r.claimed);
  for (const i of data.inspections) mark(i.at,i.submitted,i.approved,i.returned);
  for (const rows of [data.history,data.tasks,data.assignees,data.assignments,data.actions,data.confirmations,data.audits,data.additionalActions ?? []]) {
    for (const row of rows) mark(row.at);
  }
  return days;
}

type StageInput = { action: string; responsible: string | null; at?: Time; finished?: boolean };
type PersonName = (id: number | null | undefined) => string | null;

function teamStage(ticket: Ticket, team: Evidence["assignments"][number], actions: Evidence["actions"], person: PersonName): StageInput {
  const last = (...kinds: string[]) => actions.filter(a => kinds.includes(a.kind)).at(-1);
  const manager = person(team.manager ?? ticket.manager);
  const stage = (action: string, responsible: string | null, ...kinds: string[]): StageInput => ({
    action, responsible, at: team.entered ?? last(...kinds)?.at,
  });
  const lastWork = last("execution_started","execution_resumed","visit_ended","fixed","ok","external","blocked","materials_started","needs_material","return_to_team","external_handover","external_route_decided");
  if (["action_required","ready_to_repair","reinstall_required"].includes(team.stage) &&
      lastWork && ["execution_started","execution_resumed"].includes(lastWork.kind) && Number(lastWork.at) >= Number(team.entered ?? team.at)) {
    return { action:"بانتظار تسجيل نتيجة التنفيذ", responsible:person(lastWork.actor) ?? team.name, at:lastWork.at };
  }
  switch (team.stage) {
    case "action_required":
      return { action:"بانتظار بدء تنفيذ الفريق", responsible:team.name, at:team.entered ?? last("return_to_team","external_route_decided")?.at ?? team.at };
    case "awaiting_review": return stage("بانتظار اعتماد نتيجة الفريق", manager, "fixed","ok");
    case "blocked": {
      const route = last("external_route_returned","external_route_decided");
      if (route?.kind === "external_route_returned") return { action:"بانتظار مراجعة مسار الصيانة الخارجية", responsible:null, at:route.at };
      return stage("بانتظار معالجة العائق", manager, "blocked");
    }
    case "external_requested": return stage("بانتظار مراجعة طلب الصيانة الخارجية", manager, "external");
    case "external_in_progress": return stage("بانتظار استكمال الصيانة الخارجية", null, "approve_external");
    case "ready_to_repair": return stage("بانتظار استكمال الإصلاح بعد استلام المواد", team.name, "warehouse_issue","material_received","needs_material","return_to_team");
    case "reinstall_required": return stage("بانتظار إعادة التركيب", team.name, "external_handover");
    case "waiting_material": {
      // Adding another item while waiting is not a fresh entry into this stage.
      const previousCycle = last("return_to_team","execution_resumed","execution_started","external_route_decided");
      const start = actions.find(a => a.revision > (previousCycle?.revision ?? -1) && ["materials_started","needs_material"].includes(a.kind));
      return { action:"بانتظار توفير المواد", responsible:null, at:team.entered ?? (previousCycle?.kind === "return_to_team" ? previousCycle.at : start?.at) };
    }
    case "closed": return stage("اكتمل تنفيذ الفريق", null, "approve_result");
  }
}

const departmentNames: Record<string,string> = {
  maintenance_report_department_general:"الصيانة العامة", maintenance_report_department_it:"تقنية المعلومات", maintenance_report_department_construction:"الإنشاءات",
};

function ticketStage(ticket: Ticket, history: Evidence["history"], person: PersonName): StageInput {
  const latest = history.filter(h => !isItemHistory(h.note) && h.previous !== h.status).at(-1);
  const entered = latest?.status === ticket.status ? latest.at : null;
  const manager = person(ticket.manager), tech = person(ticket.technician);
  switch (ticket.status) {
    case "pending_triage":
    case "new":
      return { action:"بانتظار الفرز والتصنيف", responsible:"جهة الفرز", at:entered ?? ticket.created };
    case "ready_for_closure":
    case "verified":
    case "repaired":
      if (ticket.status !== "ready_for_closure" && ticket.path) return { action:STATUS_LABELS[ticket.status],responsible:null,at:entered };
      return { action:"بانتظار إغلاق " + (ticket.parentTicketId ? "التذكرة الفرعية" : "البلاغ"),
        responsible:ticket.path === "A" ? person(ticket.supervisor) ?? manager : manager, at:entered };
    case "under_inspection":
      if (ticket.inspectionState === "maintenance_inspection_submitted_for_review") return { action:"بانتظار اعتماد نتيجة الفحص", responsible:manager, at:ticket.inspectionSubmitted };
      if (ticket.inspectionState === "maintenance_inspection_approved") return { action:"بانتظار تحديد مسار الصيانة", responsible:manager, at:ticket.inspectionApproved };
      if (ticket.inspectionState === "maintenance_inspection_returned_for_correction") return { action:"بانتظار تصحيح نتيجة الفحص", responsible:tech, at:ticket.inspectionReturned };
      return { action:"بانتظار نتيجة الفحص", responsible:tech, at:entered ?? ticket.assigned };
    case "assigned": return { action:"بانتظار بدء التنفيذ", responsible:tech, at:entered ?? ticket.assigned };
    case "in_progress": return { action:"بانتظار استكمال التنفيذ", responsible:tech, at:entered };
    case "out_for_repair": return { action:"بانتظار استكمال الصيانة الخارجية", responsible:null, at:entered };
    case "work_approved": return { action:"تم اعتماد العمل", responsible:null, at:entered };
    case "department_planning": return { action:"بانتظار إعداد المهام وإسنادها", responsible:manager, at:entered ?? ticket.routed };
    default: return { action:STATUS_LABELS[ticket.status] ?? "قيد متابعة البلاغ", responsible:null, at:entered };
  }
}

export function currentTicketReport(root: Ticket, children: Ticket[], data: Evidence, people: Person[], now: Date) {
  const activeFridays = actionFridays([root,...children],data,now);
  const currentStages: AchievementTicketCurrentStage[] = [];
  const users = new Map(people.map(u => [Number(u.id),u.name || u.username]));
  const person: PersonName = id => id == null ? null : users.get(Number(id)) ?? null;
  const byTicket = <T extends {ticketId:number}>(list:T[]) => groupReadRows(list,r => Number(r.ticketId));
  const log = byTicket(data.history), audits = byTicket(data.audits), confirmations = byTicket(data.confirmations);
  const assignedTeams = byTicket(data.assignments.filter(a => a.stage !== "closed"));
  const teamActions = groupReadRows(data.actions,a => Number(a.assignmentId));
  function add(ticket: Ticket, stage: StageInput) {
    const recorded = ticketTimeIso(stage.at);
    const since = recorded && Date.parse(recorded) <= now.getTime() ? recorded : null;
    currentStages.push({ ticketNumber:ticket.ticketNumber, action:stage.action,
      responsible:stage.responsible ?? (stage.finished ? null : "المسؤول غير محدد في سجل البلاغ"),
      since, elapsedMs:since ? ticketElapsedMs(since,now,activeFridays) : null });
  }
  const closure = (ticket: Ticket) => closureEvidence(ticket,log.get(ticket.id) ?? [],audits.get(ticket.id) ?? [],confirmations.get(ticket.id) ?? []);
  if (isClosed(root.status)) {
    const {confirmed,closeAt} = closure(root);
    if (confirmed) add(root,{action:"تم تأكيد إتمام العمل",responsible:null,finished:true});
    else add(root,{action:"بانتظار تأكيد مقدم البلاغ إتمام الإصلاح",responsible:person(root.reportedById),at:closeAt});
    return { activeFridays, currentStages };
  }
  for (const ticket of [root,...children]) {
    if (isClosed(ticket.status)) continue;
    const teams = assignedTeams.get(ticket.id) ?? [];
    for (const team of teams) add(ticket,teamStage(ticket,team,teamActions.get(team.id) ?? [],person));
    if (!teams.length && ticket !== root) add(ticket,ticketStage(ticket,log.get(ticket.id) ?? [],person));
  }
  const routes = data.departments.filter(r => r.ticketId === root.id);
  const tasks = data.tasks.filter(t => t.ticketId === root.id);
  const pending = tasks.filter(t => t.status !== "cancelled" && !t.convertedTicketId);
  for (const route of routes) {
    // An unplanned department can run alongside already assigned departments.
    if (route.status === "completed" || tasks.some(t => t.departmentId === route.id && t.status !== "cancelled")) continue;
    if (children.length && !pending.length && children.every(t => isClosed(t.status))) continue;
    const it = route.department === "maintenance_report_department_it";
    add(root,{action:it && !route.claimant ? "بانتظار استلام بلاغ تقنية المعلومات" : "بانتظار إنشاء مهام الجهة",
      responsible:it && !route.claimant ? departmentNames[route.department] : person(route.claimant ?? route.manager) ?? departmentNames[route.department],
      at:route.claimed ?? route.at});
  }
  for (const task of pending) {
    const route = routes.find(r => r.id === task.departmentId);
    const assignees = data.assignees.filter(a => a.ticketId === root.id && a.taskId === task.id);
    const it = route?.department === "maintenance_report_department_it";
    const responsible = it && assignees.length ? assignees.map(a => person(a.assignee)).filter(Boolean).join("، ") :
      person(route?.claimant ?? route?.manager ?? root.manager);
    add(root,{action:assignees.length ? "بانتظار تحويل المهمة إلى تذكرة تنفيذ" : "بانتظار إسناد المهمة",responsible:responsible || null,
      at:assignees.length ? assignees.at(-1)?.at : task.at});
  }
  if (!currentStages.length && children.length) {
    const closes = children.map(t => closure(t).closeAt);
    const known = closes.every(v => v != null) && !tasks.some(t => t.status === "cancelled" && !t.convertedTicketId);
    add(root,{action:"بانتظار إغلاق البلاغ الرئيسي",responsible:person(root.manager),at:known ? Math.max(...closes.map(Number)) : null});
  }
  if (!currentStages.length) add(root,ticketStage(root,log.get(root.id) ?? [],person));
  return { activeFridays, currentStages };
}
