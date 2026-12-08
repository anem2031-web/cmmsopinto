import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { ticketCurrentStageText, type AchievementTicketJourney } from "../../shared/achievement-ticket";

const api = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn(), purchase: vi.fn(), auth: vi.fn() }));
vi.mock("../../client/src/_core/hooks/useAuth", () => ({ useAuth: api.auth }));
vi.mock("../../client/src/lib/trpc", () => ({ trpc: { achievement: {
  tickets: { useQuery: api.list }, ticketJourney: { useQuery: api.detail }, purchaseItems: { useQuery: api.purchase },
} } }));

import Achievement from "../../client/src/pages/achievement/Achievement";
import { AchievementTickets, TicketJourneyReport } from "../../client/src/pages/achievement/AchievementTickets";

const stage = { ticketNumber: "MT-0018", action: "بانتظار تأكيد مقدم البلاغ", responsible: "سالم", since: "2026-12-06T21:30:05Z", elapsedMs: 3_600_000 };
const ticket = { id: 18, ticketNumber: "MT-0018", title: "عطل المضخة", createdAt: "2026-12-06T20:00:00Z", currentStages: [stage] };
const journey: AchievementTicketJourney = {
  ticket, description: "صوت مرتفع", statusLabel: "مغلق", statusNote: "بانتظار تأكيد مقدم البلاغ", isClosed: true,
  closedAt: "2026-12-06T21:30:05Z", asOf: "2026-12-08T00:00:00Z",
  currentStages: [stage], activeFridays: [],
  events: [
    { ticketNumber: ticket.ticketNumber, at: ticket.createdAt, actorName: "سالم", username: "SALIM", title: "إنشاء البلاغ", detail: null },
    { ticketNumber: "MT-0018-01", at: "2026-12-06T21:00:05Z", actorName: "علي", username: "ALI", title: "تم الإصلاح", detail: "إصلاح مفتاح التشغيل" },
  ],
  longestWait: { ticketNumber: "MT-0018-01", from: "بدء الفحص", to: "تسجيل الإصلاح", durationMs: 3_600_000 },
};

beforeEach(() => {
  vi.clearAllMocks();
  api.auth.mockReturnValue({ authenticatedUser: { role: "admin", isActive: 1 } });
  api.list.mockReturnValue({ data: { items: [ticket], nextCursor: null } });
  api.purchase.mockReturnValue({ data: { items: [] } });
});

it("defaults to purchases and does not fetch ticket rows or details when opening Achievement", () => {
  const html = renderToStaticMarkup(React.createElement(Achievement));
  expect(html).toContain("البلاغات");
  expect(api.purchase).toHaveBeenCalledOnce();
  expect(api.list).not.toHaveBeenCalled();
  expect(api.detail).not.toHaveBeenCalled();
});

it("lists a main ticket with its download action even when its history has not been requested", () => {
  api.list.mockReturnValue({ data: { items: [ticket], nextCursor: null } });
  const html = renderToStaticMarkup(React.createElement(AchievementTickets));
  expect(api.list).toHaveBeenCalledWith({ search: "", beforeId: undefined });
  expect(api.detail).not.toHaveBeenCalled();
  for (const value of [ticket.title, ticket.ticketNumber, "تنزيل PDF", "الحالة الآن", ticketCurrentStageText(stage), 'aria-expanded="false"']) expect(html).toContain(value);
  expect(html).not.toContain(journey.events[1].title);
});

it("summarizes parallel stages in the row and identifies each branch when opened", () => {
  const stages = [
    { ...stage, ticketNumber: "MT-0018-01", action: "بانتظار الفحص", responsible: "فريق الكهرباء" },
    { ...stage, ticketNumber: "MT-0018-02", action: "بانتظار المواد", responsible: "المستودع", since: null, elapsedMs: null },
  ];
  api.list.mockReturnValue({ data: { items: [{ ...ticket, currentStages: stages }], nextCursor: null } });
  const row = renderToStaticMarkup(React.createElement(AchievementTickets));
  expect(row).toContain("إجراءات أخرى (1)");
  expect(row).toContain(stages[0].ticketNumber);
  expect(row).toContain(ticketCurrentStageText(stages[0]));
  expect(row).not.toContain(stages[1].ticketNumber);
  expect(api.detail).not.toHaveBeenCalled();
  const detail = renderToStaticMarkup(React.createElement(TicketJourneyReport, { journey: { ...journey, currentStages: stages } }));
  for (const branch of stages) {
    expect(detail).toContain(branch.ticketNumber);
    expect(detail).toContain(ticketCurrentStageText(branch));
  }
  expect(detail).not.toContain("المستودع، منذ");
});

it("handles a cached list row without current stages and a report with no available stage", () => {
  api.list.mockReturnValue({ data: { items: [{ ...ticket, currentStages: undefined }], nextCursor: null } });
  expect(renderToStaticMarkup(React.createElement(AchievementTickets))).toContain("تفاصيل المرحلة غير متاحة");
  const detail = renderToStaticMarkup(React.createElement(TicketJourneyReport, { journey: { ...journey, currentStages: [] } }));
  expect(detail).toContain("تفاصيل المرحلة غير متاحة");
});

it("opens directly on tickets for the active maintenance and operations manager", () => {
  api.auth.mockReturnValue({ authenticatedUser: { role: "general_maintenance_manager", isActive: 1 } });
  const html = renderToStaticMarkup(React.createElement(Achievement));
  expect(html).toContain(ticket.ticketNumber);
  expect(html).toContain("تنزيل PDF");
  expect(html).not.toContain("طلبات الشراء");
  expect(api.list).toHaveBeenCalledOnce();
  expect(api.purchase).not.toHaveBeenCalled();
  expect(api.detail).not.toHaveBeenCalled();
});

it.each([null, { role: "observer", isActive: 1 }, { role: "general_maintenance_manager", isActive: 0 },
  {role: "maintenance_manager", isActive: 1}])("does not mount report data for an unauthorized identity", authenticatedUser => {
  api.auth.mockReturnValue({ authenticatedUser, user: { role: "admin", isActive: 1 } });
  expect(renderToStaticMarkup(React.createElement(Achievement))).toBe("");
  expect(api.list).not.toHaveBeenCalled();
  expect(api.purchase).not.toHaveBeenCalled();
});

it("shows recorded actors, child references, dated actions in Riyadh and status separately from closure", () => {
  const html = renderToStaticMarkup(React.createElement(TicketJourneyReport, { journey }));
  for (const value of ["SALIM", "علي", "ALI", "إصلاح مفتاح التشغيل", "MT-0018-01", "مغلق", "بانتظار تأكيد مقدم البلاغ", "أطول فترة انتظار", "23:00:00", "00:00:05"]) {
    expect(html).toContain(value);
  }
  expect(html.indexOf("إنشاء البلاغ")).toBeLessThan(html.indexOf("تم الإصلاح"));
});
