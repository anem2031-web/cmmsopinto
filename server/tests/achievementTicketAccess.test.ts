import { beforeEach, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { TRPCError } from "@trpc/server";
import { ticketPrintStamp, ticketReportAge, ticketReportDate, ticketReportDuration, ticketReportTime, type AchievementTicketJourney } from "../../shared/achievement-ticket";
import { isOwnerAdminOnlyHttpPath, isOwnerAdminOnlyRpc } from "../../shared/restricted-module-policy";
import { canRoleAccessPath } from "../../shared/roles";

const mock = vi.hoisted(() => ({ list: vi.fn(), journey: vi.fn(), pdf: vi.fn() }));
vi.mock("../services/achievement/ticketJourney", () => ({
  listAchievementTickets: mock.list, getAchievementTicketJourney: mock.journey,
}));
vi.mock("../services/pdf/achievementTicketPdf", () => ({ generateAchievementTicketPdf: mock.pdf }));
vi.mock("../routers/index", async () => {
  const { router } = await import("../_core/trpc");
  const { achievementRouter } = await import("../routers/achievement.router");
  return { appRouter: router({ achievement: achievementRouter }) };
});
import { appRouter } from "../routers/index";
import { downloadAchievementTicketPdf } from "../routers/achievement-ticket-download";

const report: AchievementTicketJourney = {
  ticket: { id: 4, ticketNumber: "MT-4", title: "فحص", createdAt: "2026-12-05T21:06:57Z" },
  asOf: "2026-12-09T00:00:00Z", isClosed: true, closedAt: "2026-12-08T03:58:34Z",
  activeFridays: [], currentStages: [],
  statusLabel: "مغلق", statusNote: null, description: null, events: [], longestWait: null,
};
const identity = (role: string, isActive = 1) => ({ id: 7, role, isActive });
function caller(role: string, isActive = 1, viewedRole = role) {
  return appRouter.createCaller({ user: identity(viewedRole), authenticatedUser: identity(role, isActive) } as any).achievement;
}
async function download(role: string, id = "4", isActive = 1) {
  const req = { params: { id }, authenticatedUser: identity(role, isActive) } as unknown as Request;
  const res = { status: vi.fn().mockReturnThis(), setHeader: vi.fn(), json: vi.fn(), send: vi.fn() };
  await downloadAchievementTicketPdf(req, res as unknown as Response);
  return res;
}
beforeEach(() => {
  vi.resetAllMocks();
  mock.list.mockResolvedValue({ items: [report.ticket], nextCursor: null });
  mock.journey.mockResolvedValue(report);
  mock.pdf.mockResolvedValue(Buffer.from("%PDF"));
});

it.each(["owner", "admin", "general_maintenance_manager"])("allows the active %s to list, expand and download after a fresh read", async role => {
  expect(canRoleAccessPath(role, "/achievement")).toBe(true);
  expect((await caller(role).tickets({})).items).toEqual([report.ticket]);
  await caller(role).ticketJourney({ id: 4 });
  const response = await download(role);
  expect(mock.journey).toHaveBeenCalledTimes(2);
  expect(mock.list).toHaveBeenCalledWith({}, expect.objectContaining(identity(role)));
  expect(mock.journey).toHaveBeenLastCalledWith(4, expect.objectContaining(identity(role)));
  expect(mock.pdf).toHaveBeenCalledWith(report);
  expect(response.setHeader).toHaveBeenCalledWith("Content-Type", "application/pdf");
  expect(response.setHeader).toHaveBeenCalledWith("Cache-Control", "private, no-store");
  expect(response.setHeader).toHaveBeenCalledWith("Content-Disposition", 'attachment; filename="ticket-MT-4.pdf"');
  expect(response.send).toHaveBeenCalledWith(Buffer.from("%PDF"));
});
it.each([["owner", 0], ["admin", 0], ["general_maintenance_manager", 0], ["maintenance_manager", 1],
  ["construction_procurement_manager", 1], ["warehouse", 1], ["senior_management", 1], ["observer", 1], ["technician", 1]])(
  "denies an unauthorized identity (%s, active %i) on all entry points", async (role, active) => {
    const api = caller(String(role), Number(active), "admin");
    await expect(api.tickets({})).rejects.toThrow();
    await expect(api.ticketJourney({ id: 4 })).rejects.toThrow();
    expect((await download(String(role), "4", Number(active))).status).toHaveBeenCalledWith(403);
    if (Number(active) === 1) expect(canRoleAccessPath(String(role), "/achievement")).toBe(false);
    expect(mock.list).not.toHaveBeenCalled();
    expect(mock.journey).not.toHaveBeenCalled();
    expect(mock.pdf).not.toHaveBeenCalled();
  },
);
it("returns a safe error for invalid IDs and missing records, without rendering", async () => {
  expect(isOwnerAdminOnlyHttpPath("/api/achievement/tickets/4/pdf")).toBe(false);
  expect((await download("owner", "4x")).status).toHaveBeenCalledWith(400);
  expect(mock.journey).not.toHaveBeenCalled();
  mock.journey.mockRejectedValueOnce(new TRPCError({ code: "NOT_FOUND" }));
  expect((await download("owner")).status).toHaveBeenCalledWith(404);
  expect(mock.pdf).not.toHaveBeenCalled();
});
it("does not reuse the list grant when the manager becomes inactive before downloading", async () => {
  await caller("general_maintenance_manager").tickets({});
  expect((await download("general_maintenance_manager", "4", 0)).status).toHaveBeenCalledWith(403);
  expect(mock.journey).not.toHaveBeenCalled();
  expect(mock.pdf).not.toHaveBeenCalled();
});
it("limits the exception to the two current ticket queries", () => {
  expect(isOwnerAdminOnlyRpc("achievement.purchaseItems")).toBe(true);
  expect(isOwnerAdminOnlyRpc("achievement.purchaseItem")).toBe(true);
  expect(isOwnerAdminOnlyRpc("achievement.futureReport")).toBe(true);
});
it("uses the same Riyadh date boundary, report lifetime and precision in both views", () => {
  expect(ticketReportDate(report.ticket.createdAt)).toContain("الأحد");
  expect(ticketReportTime(report.ticket.createdAt)).toBe("00:06:57");
  expect(ticketPrintStamp(new Date(report.ticket.createdAt))).toBe("2026-12-06 00:06:57");
  expect(ticketReportDuration(ticketReportAge(report))).toBe("54 ساعة و52 دقيقة");
  expect(ticketReportDuration(6000)).toBe("6 ثوانٍ");
  expect(ticketReportAge({ ...report, closedAt: null })).toBeNull();
  expect(ticketReportAge({ ...report, closedAt: null, isClosed: false })).toBe(Date.parse(report.asOf) - Date.parse(report.ticket.createdAt));
});

it("counts a Riyadh Friday in the report age only when the ticket family had activity that Friday", () => {
  const example = { ...report, ticket: { ...report.ticket, createdAt: "2026-12-03T22:00:00+03:00" },
    closedAt: "2026-12-05T01:00:00+03:00" };
  expect(ticketReportAge(example)).toBe(3 * 3_600_000);
  expect(ticketReportAge({ ...example, activeFridays: ["2026-12-04"] })).toBe(27 * 3_600_000);
});
