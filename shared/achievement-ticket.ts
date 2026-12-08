import { ticketElapsedMs } from "./achievement-ticket-time";

export type AchievementTicketRow = {
  id: number;
  ticketNumber: string;
  title: string;
  createdAt: string;
};

export type AchievementTicketEvent = {
  ticketNumber: string;
  at: string;
  actorName: string | null;
  username: string | null;
  title: string;
  detail: string | null;
};

export type AchievementTicketCurrentStage = {
  ticketNumber: string;
  action: string;
  responsible: string | null;
  since: string | null;
  elapsedMs: number | null;
};

export type AchievementTicketListRow = AchievementTicketRow & {
  currentStages: AchievementTicketCurrentStage[];
};

export type AchievementTicketJourney = {
  ticket: AchievementTicketRow;
  description: string | null;
  statusLabel: string;
  statusNote: string | null;
  isClosed: boolean;
  closedAt: string | null;
  asOf: string;
  activeFridays: string[];
  currentStages: AchievementTicketCurrentStage[];
  events: AchievementTicketEvent[];
  longestWait: { ticketNumber: string; from: string; to: string; durationMs: number } | null;
};

const riyadh = { timeZone: "Asia/Riyadh" };
const dateFormat = new Intl.DateTimeFormat("ar-SA-u-ca-gregory-nu-latn", {
  ...riyadh, weekday: "long", year: "numeric", month: "long", day: "numeric",
});
const clock = new Intl.DateTimeFormat("en-GB", {
  ...riyadh, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const stampDate = new Intl.DateTimeFormat("en-CA", {
  ...riyadh, year: "numeric", month: "2-digit", day: "2-digit",
});
const unitFormat = (unit: string) => new Intl.NumberFormat("ar-SA-u-nu-latn", {
  style: "unit", unit, unitDisplay: "long", useGrouping: false,
});
const secondsFormat = unitFormat("second"), minutesFormat = unitFormat("minute"), hoursFormat = unitFormat("hour");

export function ticketReportDate(iso: string): string {
  return dateFormat.format(new Date(iso));
}

export function ticketReportTime(iso: string): string {
  return clock.format(new Date(iso));
}

export function ticketPrintStamp(date: Date): string {
  return `${stampDate.format(date)} ${clock.format(date)}`;
}

export function ticketReportAge(report: AchievementTicketJourney): number | null {
  const end = report.isClosed ? report.closedAt : report.asOf;
  if (!end) return null;
  const elapsed = ticketElapsedMs(report.ticket.createdAt, end, new Set(report.activeFridays));
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

export function ticketReportDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return "غير مسجل";
  if (ms < 60_000) return secondsFormat.format(Math.floor(ms / 1_000));
  const minutes = Math.round(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  if (!hours) return minutesFormat.format(minutes);
  return minutes % 60 ? `${hoursFormat.format(hours)} و${minutesFormat.format(minutes % 60)}` : hoursFormat.format(hours);
}

export function ticketCurrentStageText(stage: AchievementTicketCurrentStage): string {
  const assignee = stage.responsible ? ` — ${stage.responsible}` : "";
  const text = `${stage.action}${assignee}`;
  if (stage.elapsedMs !== null) return `${text}، منذ ${ticketReportDuration(stage.elapsedMs)}`;
  return stage.responsible ? `${text}، مدة الانتظار غير متاحة` : text;
}
