import { describe, expect, it, vi } from "vitest";
import type { AchievementTicketJourney } from "../../shared/achievement-ticket";
import { generateAchievementTicketPdf, renderAchievementTicketHtml } from "../services/pdf/achievementTicketPdf";
import { htmlToPdf } from "../services/pdf/htmlToPdfService";

vi.mock("../services/pdf/htmlToPdfService", () => ({ htmlToPdf: vi.fn(async () => Buffer.from("PDF")) }));

const printedAt = new Date("2026-12-06T21:10:23Z");
const eventTime = "2026-12-06T21:01:00Z";
const reference = "MT-TEST-1";
const journey: AchievementTicketJourney = {
  ticket: { id: 1, ticketNumber: reference, title: "إصلاح <المضخة>", createdAt: "2026-12-06T18:01:00Z" },
  description: "ملاحظة A & B", isClosed: false, closedAt: null, statusLabel: "قيد التنفيذ",
  statusNote: "في انتظار الفريق", asOf: eventTime,
  activeFridays: [],
  currentStages: [
    { ticketNumber: reference + "-01", action: "بانتظار الفحص", responsible: "فريق <الكهرباء>", since: "2026-12-06T20:01:00Z", elapsedMs: 3600000 },
    { ticketNumber: reference + "-02", action: "بانتظار المواد", responsible: "المستودع", since: null, elapsedMs: null },
  ],
  events: [
    { ticketNumber: reference, at: eventTime, actorName: "الفني", username: "TECH", title: "زيارة", detail: "فحص أول" },
    { ticketNumber: reference + "-01", at: "2026-12-06T21:05:00Z", actorName: null, username: null, title: "تنفيذ", detail: "<img src=x>" },
    { ticketNumber: reference, at: "2026-12-07T23:05:00Z", actorName: "سالم", username: "S", title: "مراجعة", detail: null },
  ],
  longestWait: { ticketNumber: reference, from: "زيارة", to: "مراجعة", durationMs: 3600000 },
};

describe("تقرير متابعة البلاغ", () => {
  it("prints the recorded information, child reference and independent Riyadh print timestamp", async () => {
    const html = renderAchievementTicketHtml(journey, printedAt);
    expect(html).toContain('lang="ar" dir="rtl"');
    expect(html).toContain("ملاحظة A &amp; B");
    expect(html).toContain("إصلاح &lt;المضخة&gt;");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).not.toContain("<img");
    expect(html).toContain("2026-12-07 00:10:23");
    expect(html).toContain("00:01:00");
    expect(html).toContain("TECH");
    expect(html).toContain(reference + "-01");
    expect(html).toContain(reference + "-02");
    expect(html).toContain("الحالة الآن");
    expect(html).toContain("فريق &lt;الكهرباء&gt;");
    expect(html).toContain("منذ ساعة");
    expect(html).not.toContain("المستودع، منذ");
    expect(html.match(/class="day"/g)).toHaveLength(2);
    expect(html).toContain("تم إنشاء هذا التقرير بواسطة برنامج");
    expect(html).toContain("أطول فترة انتظار");
    expect(await generateAchievementTicketPdf(journey, printedAt)).toEqual(Buffer.from("PDF"));
    expect(htmlToPdf).toHaveBeenCalledWith(html);
  });

  it("preserves unknowns when a closed ticket lacks a closure time and no dated evidence is available", () => {
    const html = renderAchievementTicketHtml({
      ...journey, isClosed: true, statusLabel: "مغلق", description: null, statusNote: null, events: [], longestWait: null, currentStages: [],
    }, printedAt);
    expect(html).toContain("من إنشاء البلاغ إلى إغلاقه");
    expect(html).toContain("<strong>غير مسجل</strong>");
    expect(html).toContain("لا توجد إجراءات مؤرخة");
    expect(html).toContain("تفاصيل المرحلة غير متاحة");
    expect(html).not.toContain("أطول فترة انتظار");
  });
});
