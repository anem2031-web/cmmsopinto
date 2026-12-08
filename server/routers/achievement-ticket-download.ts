import type { Request, Response } from "express";
import { TRPCError } from "@trpc/server";
import type { users } from "../../drizzle/schema";
import { appRouter } from "./index";
import { generateAchievementTicketPdf } from "../services/pdf/achievementTicketPdf";

export async function downloadAchievementTicketPdf(req: Request & { authenticatedUser?: typeof users.$inferSelect }, res: Response) {
  res.setHeader("Cache-Control", "private, no-store");
  const id = Number(req.params.id);
  if (!/^[1-9]\d*$/.test(String(req.params.id)) || !Number.isSafeInteger(id))
    return res.status(400).json({ error: "رقم البلاغ غير صحيح" });

  try {
    const user = req.authenticatedUser ?? null;
    const caller = appRouter.createCaller({ req, res, user, authenticatedUser: user });
    const report = await caller.achievement.ticketJourney({ id });
    const pdf = await generateAchievementTicketPdf(report);
    const reference = report.ticket.ticketNumber.replace(/[^a-zA-Z0-9_-]/g, "-") || String(id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="ticket-${reference}.pdf"`);
    return res.send(pdf);
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === "NOT_FOUND") return res.status(404).json({ error: "البلاغ الرئيسي غير موجود" });
      if (error.code === "FORBIDDEN") return res.status(403).json({ error: "ليس لديك صلاحية لتنزيل هذا التقرير" });
      if (error.code === "UNAUTHORIZED") return res.status(401).json({ error: "يرجى تسجيل الدخول" });
    }
    console.error("[Achievement ticket PDF]", id, error);
    return res.status(500).json({ error: "تعذر إنشاء تقرير البلاغ. يرجى المحاولة مجددًا." });
  }
}
