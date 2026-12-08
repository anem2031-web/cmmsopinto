import {
  ticketCurrentStageText,
  ticketPrintStamp,
  ticketReportAge,
  ticketReportDate,
  ticketReportDuration,
  ticketReportTime,
  type AchievementTicketJourney,
} from "../../../shared/achievement-ticket";
import { htmlToPdf } from "./htmlToPdfService";

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const styles = `
  :root { --teal: #006281; --ink: #101722; --subtle: #394253; --muted: #5f6878; --rule: #dce0e5; --wash: #f7f8fa; }
  * { box-sizing: border-box; }
  body { margin: 0; color: var(--ink); font: 13px/1.55 Tahoma, "Noto Sans Arabic", Arial, sans-serif;
    overflow-wrap: anywhere; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  header { display: flex; align-items: baseline; justify-content: space-between; gap: 12px;
    padding: 6px 0 9px; border-bottom: 1px solid var(--rule); color: var(--teal); font-size: 13.5px; font-weight: bold; }
  header bdi { font: bold 17px/1.3 "Segoe UI", Arial, sans-serif; }
  h1 { font-size: 27px; line-height: 1.4; margin: 12px 0 3px; }
  p { margin: 0; }
  .description, .detail { color: var(--subtle); white-space: pre-line; }
  .summary { display: grid; grid-template-columns: 1fr 1fr; margin: 16px 0 12px;
    background: var(--wash); border: 1px solid var(--rule); border-inline-start: 4px solid var(--teal);
    padding: 11px 0; break-inside: avoid; }
  .summary > div { min-width: 0; padding: 0 16px; }
  .summary > div + div { border-inline-start: 1px solid var(--rule); }
  .summary-label { color: var(--muted); font-size: 11.5px; }
  .summary strong { display: block; margin: 2px 0; color: var(--teal); font-size: 17px; }
  .summary-note { font-size: 11.3px; color: var(--subtle); }
  h2 { margin: 0 0 7px; font-size: 17px; break-after: avoid; }
  .current { margin: 0 0 12px; }
  .current ul { list-style: none; padding: 0; margin: 0; }
  .current li { padding: 3px 0; break-inside: avoid; }
  .current li + li { border-top: 1px solid var(--rule); }
  .current .child-number { margin: 0; margin-inline-end: 6px; color: var(--teal); }
  table { border-collapse: collapse; width: 100%; table-layout: fixed; text-align: start; }
  col.time { width: 14%; } col.actor { width: 21%; }
  thead { display: table-header-group; }
  th, td { text-align: start; padding: 5px 9px; vertical-align: middle; font-size: 12px; }
  thead th { background: var(--teal); color: white; font-weight: normal; }
  tbody th, td { border-bottom: 1px solid var(--rule); }
  tr { break-inside: avoid; }
  .day { break-after: avoid; }
  .day th { color: var(--teal); background: var(--wash); }
  .event td { padding-block: 6px; }
  .time-cell { text-align: center; font-variant-numeric: tabular-nums; }
  td.time-cell { font: 600 13px "Segoe UI", Arial, sans-serif; }
  .username, .child-number { font: 10.5px/1.35 "Segoe UI", Arial, sans-serif; color: var(--muted); }
  .username { display: block; text-align: right; } .child-number { display: inline-block; margin-right: 6px; }
  .action { font-size: 13px; } .detail { margin-top: 1px; }
  .wait { margin: 12px 0 0; padding-inline-start: 12px; border-inline-start: 3px solid var(--teal); break-inside: avoid; }
  .wait strong { color: var(--teal); }
`;

function pageMargins(printedAt: Date, asOf: string): string {
  // Chrome's page margin boxes reserve the footer independently of the table on every printed page.
  const stamp = ticketPrintStamp(printedAt);
  const checked = ticketPrintStamp(new Date(asOf));
  const band = 'content: ""; border-top: 2.4mm solid #006281;';
  const footer = 'border-top: 1px solid #dce0e5; padding-top: 2mm; vertical-align: top; direction: rtl; font: 11px/1.65 Tahoma, "Noto Sans Arabic", Arial, sans-serif;';
  return `@page {
    size: A4; margin: 12mm 14mm 23mm;
    @top-left-corner { ${band} }
    @top-left { ${band} width: 50%; }
    @top-right { ${band} width: 50%; }
    @top-right-corner { ${band} }
    @bottom-right { ${footer} width: 43%; font-weight: bold; color: #394253; text-align: right;
      content: "تم إنشاء هذا التقرير بواسطة برنامج CMMS"; }
    @bottom-left { ${footer} width: 57%; color: #5f6878; text-align: left; white-space: pre-line;
      content: "تاريخ ووقت الطباعة \u2066${stamp}\u2069 بتوقيت الرياض\\a آخر تحقق من السجل \u2066${checked}\u2069"; }
  }`;
}

function renderTimeline(journey: AchievementTicketJourney): string {
  const rows: string[] = [];
  let previousDay = "";
  for (const event of journey.events) {
    const day = ticketReportDate(event.at);
    if (previousDay !== day) {
      rows.push(`<tr class="day"><th colspan="3">${escapeHtml(day)}</th></tr>`);
      previousDay = day;
    }
    const child = event.ticketNumber && event.ticketNumber !== journey.ticket.ticketNumber
      ? `<bdi class="child-number" dir="ltr">${escapeHtml(event.ticketNumber)}</bdi>` : "";
    rows.push(`<tr class="event">
      <td class="time-cell"><bdi dir="ltr">${escapeHtml(ticketReportTime(event.at))}</bdi></td>
      <td>${escapeHtml(event.actorName || "غير مسجل")}${event.username ? `<bdi class="username" dir="auto">${escapeHtml(event.username)}</bdi>` : ""}</td>
      <td><strong class="action">${escapeHtml(event.title)}</strong>${child}${event.detail ? `<p class="detail">${escapeHtml(event.detail)}</p>` : ""}</td>
    </tr>`);
  }
  return rows.length ? rows.join("") : '<tr><td colspan="3">لا توجد إجراءات مؤرخة في السجل المتاح.</td></tr>';
}

export function renderAchievementTicketHtml(journey: AchievementTicketJourney, printedAt: Date): string {
  const { ticket, longestWait, statusNote, description } = journey;
  const age = ticketReportAge(journey);
  const waitTicket = longestWait && longestWait.ticketNumber !== ticket.ticketNumber
    ? ` للبلاغ الفرعي <bdi dir="ltr">${escapeHtml(longestWait.ticketNumber)}</bdi>` : "";
  const caption = longestWait ? `<p class="wait"><strong>أطول فترة انتظار</strong>${waitTicket}
    كانت بين ${escapeHtml(longestWait.from)} و${escapeHtml(longestWait.to)}، وبلغت <b>${escapeHtml(ticketReportDuration(longestWait.durationMs))}</b>.</p>` : "";
  return `<!doctype html>
  <html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>تقرير متابعة البلاغ ${escapeHtml(ticket.ticketNumber)}</title><style>${styles}${pageMargins(printedAt, journey.asOf)}</style></head>
  <body><header><span>تقرير متابعة بلاغ صيانة</span><bdi dir="ltr">${escapeHtml(ticket.ticketNumber)}</bdi></header>
    <main><h1>${escapeHtml(ticket.title)}</h1>${description ? `<p class="description">${escapeHtml(description)}</p>` : ""}
      <section class="summary">
        <div><p class="summary-label">حالة البلاغ الرئيسي</p><strong>${escapeHtml(journey.statusLabel)}</strong>${statusNote ? `<p class="summary-note">${escapeHtml(statusNote)}</p>` : ""}</div>
        <div><p class="summary-label">${journey.isClosed ? "من إنشاء البلاغ إلى إغلاقه" : "من إنشاء البلاغ إلى وقت التقرير"}</p><strong>${escapeHtml(ticketReportDuration(age))}</strong></div>
      </section>
      <section class="current"><h2>الحالة الآن</h2><ul>${journey.currentStages?.length ? journey.currentStages.map(stage => {
        const number = stage.ticketNumber !== ticket.ticketNumber
          ? `<span class="child-number"><bdi dir="ltr">${escapeHtml(stage.ticketNumber)}</bdi></span>` : "";
        return `<li>${number}<bdi>${escapeHtml(ticketCurrentStageText(stage))}</bdi></li>`;
      }).join("") : "<li>تفاصيل المرحلة غير متاحة</li>"}</ul></section>
      <h2>مراحل البلاغ والمسؤول عن كل إجراء</h2>
      <table><colgroup><col class="time"><col class="actor"><col></colgroup>
        <thead><tr><th class="time-cell" scope="col">الوقت</th><th scope="col">المستخدم</th><th scope="col">الإجراء المسجّل</th></tr></thead>
        <tbody>${renderTimeline(journey)}</tbody>
      </table>${caption}
    </main>
  </body></html>`;
}

export function generateAchievementTicketPdf(journey: AchievementTicketJourney, printedAt = new Date()): Promise<Buffer> {
  return htmlToPdf(renderAchievementTicketHtml(journey, printedAt));
}
