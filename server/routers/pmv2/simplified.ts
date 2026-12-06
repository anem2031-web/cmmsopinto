import { sql, type SQL } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { router } from "../_shared/procedures";
import { pmv2ManagementProcedure } from "../../pmv2/security/procedures";
import { canManagePmv2Foundation } from "../../pmv2/security/policy";
import { isOwnerOrAdminRole } from "@shared/restricted-module-policy";
import { isPmv2SimplifiedEnabled } from "../../pmv2/simplified/feature";
import { SimplifiedSetupService, type SetupActor } from "../../pmv2/simplified/setup-service";
import { SimplifiedSqlRepository } from "../../pmv2/simplified/setup-repository";
import { getRiyadhDateOnly } from "../../pmv2/scheduler/utils";
import type { SimplifiedScheduleInput } from "../../pmv2/checklists/simplified-recurrence";

type Db = { execute(query: SQL): Promise<unknown>; transaction<T>(work: (tx: any) => Promise<T>): Promise<T> };
type Deps = { enabled: () => boolean; db: () => Promise<Db>; service: SimplifiedSetupService };
function resultRows(result: unknown): any[] {
  if (!Array.isArray(result) || !Array.isArray(result[0])) throw new Error("تعذر قراءة بيانات المهام المجدولة");
  return result[0];
}
function auth(ctx: any): SetupActor {
  const user = ctx.authenticatedUser ?? ctx.user;
  if (!user || user.isActive !== 1 || !canManagePmv2Foundation(user.role)) throw new TRPCError({ code: "FORBIDDEN", message: "ليس لديك صلاحية إدارة الصيانة المجدولة" });
  return { id: Number(user.id), role: user.role, isActive: user.isActive };
}
async function liveDb(deps: Deps, actor: SetupActor): Promise<Db> {
  if (!deps.enabled()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "إعداد المهام المبسط غير مفعل" });
  const db = await deps.db();
  const active = resultRows(await db.execute(sql`SELECT id FROM users WHERE id=${actor.id} AND role=${actor.role} AND isActive=1 LIMIT 1`));
  if (!active.length) throw new TRPCError({ code: "FORBIDDEN", message: "ليس لديك صلاحية إدارة الصيانة المجدولة" });
  return db;
}
function taskRecurrence(row: any): SimplifiedScheduleInput {
  const kind = String(row.kind), startDate = String(row.anchorDate ?? "");
  if (kind === "daily") return { kind, startDate };
  if (kind === "weekly") return { kind, startDate, weekday: Number(row.weekday) };
  if (kind === "monthly") return { kind, startDate, monthDay: Number(row.monthDay) };
  const unit = row.frequency === "daily" ? "day" : row.frequency === "weekly" ? "week" : "month";
  return { kind: "custom", startDate, unit, interval: Number(row.frequencyValue ?? 1) };
}
const planTitle = z.string().trim().min(1).max(200);
const planFields = {
  title: planTitle,
  siteId: z.number().int().positive(),
  sectionId: z.number().int().positive(),
  teamId: z.number().int().positive(),
};
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const recurrence = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("daily"), startDate: date }).strict(),
  z.object({ kind: z.literal("weekly"), startDate: date, weekday: z.number().int().min(0).max(6) }).strict(),
  z.object({ kind: z.literal("monthly"), startDate: date, monthDay: z.number().int().min(1).max(31) }).strict(),
  z.object({ kind: z.literal("custom"), startDate: date, interval: z.number().int().min(1).max(3650), unit: z.enum(["day","week","month"]) }).strict(),
]);

const subtaskFields = {
  titleAr: z.string().trim().min(1).max(300),
  titleEn: z.string().trim().min(1, "أدخل عنوان المهمة بالإنجليزية").max(300),
  titleUr: z.string().trim().min(1, "أدخل عنوان المهمة بالأوردو").max(300),
  recurrence,
};

// TiDB rejects scalar subqueries in JOIN ... ON. Choose the latest revisions
// for just the requested page before joining to their program records.
function planRowsSql(condition: SQL, limit: 1 | 51) {
  return sql`
    WITH plan_page AS (
      SELECT programId,state,siteId,sectionId
      FROM pmv2_simplified_plans
      WHERE state<>'retired' ${condition}
      ORDER BY programId DESC LIMIT ${limit}
    ), latest_revisions AS (
      SELECT r.planId,MAX(r.revisionNumber) AS revisionNumber
      FROM pmv2_simplified_plan_revisions r
      INNER JOIN plan_page pp ON pp.programId=r.planId
      GROUP BY r.planId
    )
    SELECT s.programId AS id,p.id AS currentProgramId,p.title,s.state,s.siteId,s.sectionId,
      l.maintenanceTeamId AS teamId,p.checklistId,si.name AS siteName,se.name AS sectionName,t.name AS teamName
    FROM plan_page s
    LEFT JOIN latest_revisions latest ON latest.planId=s.programId
    LEFT JOIN pmv2_simplified_plan_revisions r
      ON r.planId=latest.planId AND r.revisionNumber=latest.revisionNumber
    INNER JOIN pmv2_programs p ON p.id=COALESCE(r.programId,s.programId)
    INNER JOIN pmv2_unified_team_links l ON l.pmv2TeamId=p.teamId
    INNER JOIN maintenance_teams t ON t.id=l.maintenanceTeamId
    LEFT JOIN sites si ON si.id=s.siteId
    LEFT JOIN sections se ON se.id=s.sectionId
    ORDER BY s.programId DESC`;
}

async function loadMainTitles(db: Db, ids: number[]) {
  const translations = new Map<string, string>();
  if (!ids.length) return translations;
  const rows = resultRows(await db.execute(sql`SELECT entityId,languageCode,translatedText FROM entity_translations
    WHERE entityType='PMV2_PROGRAM' AND fieldName='title' AND languageCode IN ('en','ur')
    AND translationStatus IN ('approved','completed') AND entityId IN (${sql.join(ids.map(id => sql`${id}`), sql`, `)})
    ORDER BY id DESC`));
  for (const row of rows) {
    const key = `${row.entityId}:${row.languageCode}`;
    if (!translations.has(key) && typeof row.translatedText === "string" && row.translatedText.trim()) {
      translations.set(key, row.translatedText.trim());
    }
  }
  return translations;
}

// Options cover all visible plans, independently of the current filters/cursor.
// Resolve the current revision with the same joins used by the plan list.
async function loadPlanFilterOptions(db: Db) {
  const rows = resultRows(await db.execute(sql`
    WITH latest_revisions AS (
      SELECT r.planId,MAX(r.revisionNumber) AS revisionNumber
      FROM pmv2_simplified_plan_revisions r
      INNER JOIN pmv2_simplified_plans s ON s.programId=r.planId
      WHERE s.state<>'retired'
      GROUP BY r.planId
    )
    SELECT DISTINCT s.siteId,si.name AS siteName,s.sectionId,se.name AS sectionName
    FROM pmv2_simplified_plans s
    LEFT JOIN latest_revisions latest ON latest.planId=s.programId
    LEFT JOIN pmv2_simplified_plan_revisions r
      ON r.planId=latest.planId AND r.revisionNumber=latest.revisionNumber
    INNER JOIN pmv2_programs p ON p.id=COALESCE(r.programId,s.programId)
    INNER JOIN pmv2_unified_team_links l ON l.pmv2TeamId=p.teamId
    INNER JOIN maintenance_teams t ON t.id=l.maintenanceTeamId
    LEFT JOIN sites si ON si.id=s.siteId
    LEFT JOIN sections se ON se.id=s.sectionId
    WHERE s.state<>'retired'
    ORDER BY si.name,s.siteId,se.name,s.sectionId`));
  const sites = new Map<number, { id: number; name: string }>();
  const sections = new Map<number, { id: number; siteId: number; name: string }>();
  for (const row of rows) {
    const siteId = Number(row.siteId), sectionId = Number(row.sectionId);
    if (siteId > 0 && typeof row.siteName === "string" && row.siteName.trim()) {
      sites.set(siteId, { id: siteId, name: row.siteName });
    }
    if (siteId > 0 && sectionId > 0 && typeof row.sectionName === "string" && row.sectionName.trim()) {
      sections.set(sectionId, { id: sectionId, siteId, name: row.sectionName });
    }
  }
  return { sites: Array.from(sites.values()), sections: Array.from(sections.values()) };
}

export function createPmv2SimplifiedRouter(deps: Deps) {
  const enabled = () => { if (!deps.enabled()) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "إعداد المهام المبسط غير مفعل" }); };
  const mutationError = () => new TRPCError({ code: "BAD_REQUEST", message: "تعذر حفظ المهمة. تحقق من البيانات وحالة الفريق ثم حاول مجددًا" });
  return router({
    status: pmv2ManagementProcedure.query(async ({ ctx }) => {
      const actor=auth(ctx);
      if (!deps.enabled()) return { enabled: false, legacyExists: false, canDelete: false };
      const db=await liveDb(deps,actor);
      const found=resultRows(await db.execute(sql`SELECT (
        EXISTS(SELECT 1 FROM pmv2_programs p WHERE NOT EXISTS (SELECT 1 FROM pmv2_simplified_plans s WHERE s.programId=p.id)
          AND NOT EXISTS (SELECT 1 FROM pmv2_simplified_plan_revisions r WHERE r.programId=p.id))
        OR EXISTS(SELECT 1 FROM pmv2_teams t WHERE NOT EXISTS (SELECT 1 FROM pmv2_unified_team_links l WHERE l.pmv2TeamId=t.id))
        OR EXISTS(SELECT 1 FROM pmv2_specialties sp WHERE NOT EXISTS (SELECT 1 FROM pmv2_teams t INNER JOIN pmv2_unified_team_links l ON l.pmv2TeamId=t.id WHERE t.specialtyId=sp.id))
        OR EXISTS(SELECT 1 FROM pmv2_checklists c WHERE NOT EXISTS (SELECT 1 FROM pmv2_programs p INNER JOIN pmv2_simplified_plans s ON s.programId=p.id WHERE p.checklistId=c.id))
      ) AS legacyExists`));
      return {
        enabled: true,
        legacyExists: Number(found[0]?.legacyExists ?? 0) === 1,
        canDelete: isOwnerOrAdminRole(actor.role) && isOwnerOrAdminRole(ctx.user.role),
      };
    }),
    teams: pmv2ManagementProcedure.query(async ({ ctx }) => {
      const db = await liveDb(deps, auth(ctx));
      return resultRows(await db.execute(sql`SELECT t.id,t.name FROM maintenance_teams t INNER JOIN warehouses w ON w.id=t.warehouseId
        WHERE t.isActive=1 AND w.type='branch' AND w.isActive=1 AND EXISTS (
          SELECT 1 FROM maintenance_team_members m INNER JOIN users u ON u.id=m.userId
          WHERE m.teamId=t.id AND m.isActive=1 AND u.isActive=1 AND u.role IN ('technician','it_manager','it_member')
        ) ORDER BY t.name,t.id`)).map(row => ({ id: Number(row.id), name: String(row.name) }));
    }),
    list: pmv2ManagementProcedure.input(z.object({
      beforeId: z.number().int().positive().optional(),
      siteId: z.number().int().positive().optional(),
      sectionId: z.number().int().positive().optional(),
    }).optional()).query(async ({ ctx, input }) => {
      const db = await liveDb(deps, auth(ctx));
      const before = input?.beforeId ? sql`AND programId < ${input.beforeId}` : sql``;
      const site = input?.siteId ? sql`AND siteId = ${input.siteId}` : sql``;
      const section = input?.sectionId ? sql`AND sectionId = ${input.sectionId}` : sql``;
      const data = resultRows(await db.execute(planRowsSql(sql`${before} ${site} ${section}`, 51)));
      const rows = data.slice(0, 50);
      const titles = await loadMainTitles(db, rows.map(row => Number(row.currentProgramId)));
      const page = rows.map(row => ({
        id: Number(row.id), title: String(row.title ?? ""), state: String(row.state),
        titleEn: titles.get(`${row.currentProgramId}:en`) ?? "",
        titleUr: titles.get(`${row.currentProgramId}:ur`) ?? "",
        siteName: row.siteName, sectionName: row.sectionName, teamName: row.teamName,
      }));
      const filterOptions = await loadPlanFilterOptions(db);
      return { items: page, nextId: data.length > 50 ? page[page.length - 1].id : null, filterOptions };
    }),
    get: pmv2ManagementProcedure.input(z.object({ id: z.number().int().positive() })).query(async ({ ctx, input }) => {
      const db = await liveDb(deps, auth(ctx));
      const plans = resultRows(await db.execute(planRowsSql(sql`AND programId=${input.id}`, 1)));
      if (!plans[0]) throw new TRPCError({ code: "NOT_FOUND", message: "المهمة الرئيسية غير موجودة" });
      const plan = plans[0];
      const items = resultRows(await db.execute(sql`SELECT i.id,i.title,i.isActive,m.kind,i.frequency,i.frequencyValue,i.weekday,i.monthDay,DATE_FORMAT(i.anchorDate,'%Y-%m-%d') AS anchorDate
        FROM pmv2_checklist_items i INNER JOIN pmv2_simplified_item_modes m ON m.checklistItemId=i.id
        WHERE i.checklistId=${Number(plan.checklistId)} ORDER BY i.sortOrder,i.id`));
      const ids = items.map(row => Number(row.id));
      const translations: any[] = [];
      for (let offset = 0; offset < ids.length; offset += 500) {
        const chunk = ids.slice(offset, offset + 500);
        translations.push(...resultRows(await db.execute(sql`SELECT entityId,languageCode,translatedText FROM entity_translations
          WHERE entityType='PMV2_CHECKLIST_ITEM' AND fieldName='title' AND languageCode IN ('en','ur')
          AND translationStatus IN ('approved','completed') AND entityId IN (${sql.join(chunk.map(id => sql`${id}`), sql`, `)}) ORDER BY id DESC`)));
      }
      const byItem = new Map<string,string>();
      for (const row of translations) { const key = `${Number(row.entityId)}:${row.languageCode}`; if (!byItem.has(key)) byItem.set(key, String(row.translatedText ?? "")); }
      const titles = await loadMainTitles(db, [Number(plan.currentProgramId)]);
      return {
        id: Number(plan.id), title: String(plan.title ?? ""),
        titleEn: titles.get(`${plan.currentProgramId}:en`) ?? "",
        titleUr: titles.get(`${plan.currentProgramId}:ur`) ?? "",
        state: plan.state as "draft" | "active" | "paused",
        siteId: Number(plan.siteId), sectionId: Number(plan.sectionId), teamId: Number(plan.teamId),
        items: items.map(row => ({
          id: Number(row.id), isActive: Number(row.isActive) === 1,
          titleAr: String(row.title), titleEn: byItem.get(`${row.id}:en`) ?? "",
          titleUr: byItem.get(`${row.id}:ur`) ?? "", recurrence: taskRecurrence(row),
        })),
      };
    }),
    create: pmv2ManagementProcedure.input(z.object({ ...planFields, titleEn: planTitle.optional(), titleUr: planTitle.optional() }).strict()).mutation(async ({ ctx, input }) => {
      const actor=auth(ctx); enabled(); try { return await deps.service.create(actor,input); } catch { throw mutationError(); }
    }),
    addItem: pmv2ManagementProcedure
      .input(z.object({
        planId: z.number().int().positive(),
        ...subtaskFields,
      }).strict())
      .mutation(async ({ ctx, input }) => {
        const actor = auth(ctx);
        enabled();
        const { planId, ...item } = input;
        try {
          return await deps.service.addItem(actor, planId, item);
        } catch {
          throw mutationError();
        }
      }),
    updatePlan: pmv2ManagementProcedure
      .input(z.object({ planId: z.number().int().positive(), ...planFields, titleEn: planTitle, titleUr: planTitle }).strict())
      .mutation(async ({ ctx, input }) => {
        const actor = auth(ctx);
        enabled();
        const { planId, ...plan } = input;
        try {
          return await deps.service.updatePlan(actor, planId, plan);
        } catch {
          throw mutationError();
        }
      }),
    updateItem: pmv2ManagementProcedure
      .input(z.object({ planId: z.number().int().positive(), itemId: z.number().int().positive(), ...subtaskFields }).strict())
      .mutation(async ({ ctx, input }) => {
        const actor = auth(ctx);
        enabled();
        const { planId, itemId, ...item } = input;
        try {
          return await deps.service.updateItem(actor, planId, itemId, item);
        } catch {
          throw mutationError();
        }
      }),
    disableItem: pmv2ManagementProcedure
      .input(z.object({ planId: z.number().int().positive(), itemId: z.number().int().positive() }).strict())
      .mutation(async ({ ctx, input }) => {
        const actor = auth(ctx);
        enabled();
        try {
          return await deps.service.disableItem(actor, input.planId, input.itemId);
        } catch {
          throw mutationError();
        }
      }),
    deletePlan: pmv2ManagementProcedure
      .input(z.object({ planId: z.number().int().positive() }).strict())
      .mutation(async ({ ctx, input }) => {
        const actor = auth(ctx);
        if (!isOwnerOrAdminRole(actor.role) || !isOwnerOrAdminRole(ctx.user.role)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "حذف الخطة متاح للمالك ومدير النظام فقط" });
        }
        enabled();
        try {
          return await deps.service.deletePlan(actor, input.planId);
        } catch {
          throw new TRPCError({ code: "BAD_REQUEST", message: "تعذر حذف المهمة الرئيسية. أعد تحميل القائمة وحاول مجددًا." });
        }
      }),
    activate: pmv2ManagementProcedure.input(z.object({ planId:z.number().int().positive() }).strict()).mutation(async ({ ctx,input }) => { const actor=auth(ctx);enabled();try{return await deps.service.activate(actor,input.planId)}catch{throw mutationError()} }),
    pause: pmv2ManagementProcedure.input(z.object({ planId:z.number().int().positive() }).strict()).mutation(async ({ ctx,input }) => { const actor=auth(ctx);enabled();try{return await deps.service.pause(actor,input.planId)}catch{throw mutationError()} }),
    resume: pmv2ManagementProcedure.input(z.object({ planId:z.number().int().positive() }).strict()).mutation(async ({ ctx,input }) => { const actor=auth(ctx);enabled();try{return await deps.service.resume(actor,input.planId)}catch{throw mutationError()} }),
  });
}

async function database(): Promise<Db> {
  const { getDb } = await import("../../_core/db/client"); const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "قاعدة البيانات غير متاحة" });
  return db as unknown as Db;
}
export const pmv2SimplifiedRouter = createPmv2SimplifiedRouter({ enabled: isPmv2SimplifiedEnabled, db: database, service: new SimplifiedSetupService(new SimplifiedSqlRepository(database), getRiyadhDateOnly) });
