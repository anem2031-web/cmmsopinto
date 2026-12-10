import {
  AUTH_TEMPORARILY_UNAVAILABLE_ERR_MSG,
  NOT_ADMIN_ERR_MSG,
  UNAUTHED_ERR_MSG,
} from "@shared/const";
import { initTRPC, TRPCError } from "@trpc/server";
import { pscmDraftPricingRpcAllowed } from "../../shared/pscm-draft-pricing";
import superjson from "superjson";
import type { TrpcContext } from "./context";
import { assertObserverRpc } from "./authz/observer-guard";
import { isObserver, redactObserverValue } from "../../shared/observer-policy";
import { runObserverRead } from "./authz/observer-read-scope";
import { assertTechnicianRpc } from "./authz/technician-guard";
import { assertBusinessRpc } from "./authz/business-guard";
import { isBusinessGuardedRole } from "../../shared/business-role-policy";
import { redactUserSecrets } from "../../shared/user-response";
import { assertDelegateDirectoryRpc } from "./authz/delegate-directory-guard";
import { assertGateSecurityRpc, assertGateSecurityResourceAccess } from "./authz/gate-security-guard";
import { canReadAchievementTickets, isAchievementTicketReadRpc, isOwnerAdminOnlyRpc, isOwnerOrAdminRole } from "../../shared/restricted-module-policy";
import { approvedPricingDocumentRpcAllowed } from "../../shared/approved-pricing-documents";
import { externalDelegateRpcAllowed } from "../../shared/external-delegate-access";
import { isDelegateRole, delegateManagerAssignmentRpcAllowed, delegateDocumentCenterRpcAllowed } from "../../shared/delegate-role";
import { externalFollowupRpcAllowed } from "../../shared/external-maintenance-followup";
import { yourWorkRpcAllowed } from "../../shared/your-work";
import { supplyWaitRpcAllowed } from "../../shared/purchase-supply-wait";
import { systemUsageRpcAllowed } from "../../shared/system-usage";

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
});

export const router = t.router;
const roleScopeGuard = t.middleware(async opts => {
  const user = opts.ctx.authenticatedUser ?? opts.ctx.user;
  if (!pscmDraftPricingRpcAllowed(user, opts.type, opts.path)) throw new TRPCError({ code: "FORBIDDEN" });
  if (!yourWorkRpcAllowed(user, opts.type, opts.path)) throw new TRPCError({ code: "FORBIDDEN", message: "صفحة أعمالك غير متاحة لهذا الحساب" });
  if (!delegateDocumentCenterRpcAllowed(user?.role, opts.path)) throw new TRPCError({ code: "FORBIDDEN", message: "مركز المستندات غير متاح لهذا الدور" });
  if (!supplyWaitRpcAllowed(user, opts.type, opts.path)) throw new TRPCError({ code: "FORBIDDEN", message: "غير مصرح بإجراء توضيح انتظار التوريد" });
  if (!externalFollowupRpcAllowed(user, opts.type, opts.path)) throw new TRPCError({ code: "FORBIDDEN", message: "ليس لديك صلاحية لمتابعة الصيانة الخارجية" });
  if (!delegateManagerAssignmentRpcAllowed(user, opts.type, opts.path, opts.path === "purchaseOrders.delegateAssignmentOptions" && opts.type === "query" ? await opts.getRawInput() : undefined)) throw new TRPCError({ code: "FORBIDDEN", message: "تعيين الصنف لمسئول المناديب فقط" });
  if (!externalDelegateRpcAllowed(user, opts.type, opts.path)) throw new TRPCError({ code: "FORBIDDEN", message: "الإجراء للمندوب المسند إليه الأصل فقط" });
  if (isDelegateRole(user?.role)) {
    assertDelegateDirectoryRpc(user, opts.path, await opts.getRawInput());
    return opts.next({ ctx: { ...opts.ctx, user: user! } });
  }
  if (user?.role === "gate_security") {
    assertGateSecurityRpc(user, opts.type, opts.path);
    await assertGateSecurityResourceAccess(user, opts.type, opts.path, await opts.getRawInput());
    return opts.next({ ctx: { ...opts.ctx, user } });
  }
  return opts.next();
});
const restrictedModuleGuard = t.middleware(async opts => {
  const user = opts.ctx.authenticatedUser ?? opts.ctx.user;
  if (isAchievementTicketReadRpc(opts.path) && (opts.type !== "query" || !canReadAchievementTickets(user))) {
    throw new TRPCError({ code: "FORBIDDEN", message: "ليس لديك صلاحية استعراض تقرير البلاغات" });
  }
  if ((opts.path === "systemUsage" || opts.path.startsWith("systemUsage.")) && !systemUsageRpcAllowed(user, opts.type, opts.path)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "متابعة استخدام النظام متاحة للمالك ومدير النظام فقط" });
  }
  if (isOwnerAdminOnlyRpc(opts.path) && !isOwnerOrAdminRole(user?.role)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "هذه الوحدة متاحة للمالك ومدير النظام فقط",
    });
  }
  return opts.next();
});
const responseGuard = t.middleware(async opts => {
  const result = await opts.next();
  return result.ok ? { ...result, data: redactUserSecrets(result.data) } : result;
});
const mediaInputGuard = t.middleware(async opts => {
  const user = opts.ctx.authenticatedUser ?? opts.ctx.user;
  if (user && opts.type === "mutation") {
    const { assertMediaMutationAccess } = await import("./authz/media-access");
    await assertMediaMutationAccess(user, opts.path, await opts.getRawInput());
  }
  return opts.next();
});
const businessGuard = t.middleware(async opts => {
  const user = opts.ctx.authenticatedUser ?? opts.ctx.user;
  if (!isBusinessGuardedRole(user?.role)) return opts.next();
  assertBusinessRpc(user, opts.type, opts.path, await opts.getRawInput());
  let businessProjectIds: number[] | undefined;
  if (opts.path.startsWith("construction.")) {
    const { assertBusinessProjectAccess } = await import("./authz/business-projects");
    businessProjectIds = await assertBusinessProjectAccess(user!, opts.type, opts.path, await opts.getRawInput());
  }
  if (opts.path === "translation.getEntityTranslations" || opts.path === "translation.getBatchTranslations") {
    const { assertBusinessTranslationAccess } = await import("./authz/business-resources");
    await assertBusinessTranslationAccess(user!, await opts.getRawInput(), opts.path === "translation.getBatchTranslations" ? "batch" : "single");
  }
  return opts.next({ ctx: { ...opts.ctx, user: user!, businessProjectIds } });
});
const observerGuard = t.middleware(async opts => {
  const originalUser = opts.ctx.authenticatedUser ?? opts.ctx.user;
  assertObserverRpc(originalUser, opts.type, opts.path);
  if (!isObserver(originalUser?.role)) return opts.next();
  const authenticatedUser = originalUser!;
  const work = () => opts.next({ ctx: {
    ...opts.ctx,
    authenticatedUser,
    // Existing read guards/UI scopes get admin visibility only after the
    // actual role, active status, type and explicit path pass the outer gate.
    user: opts.path === "auth.me" || opts.path === "auth.logout"
      ? authenticatedUser : { ...authenticatedUser, role: "admin" as const },
  } });
  const result = await runObserverRead(authenticatedUser.id, work);
  if (result.ok) return { ...result, data: redactObserverValue(result.data, 0, opts.path === "backups.list") };
  return result;
});
const technicianGuard = t.middleware(async opts => {
  const user = opts.ctx.authenticatedUser ?? opts.ctx.user;
  if (user?.role === "technician") {
    // Reject the capability before parsing or loading any resource data.
    assertTechnicianRpc(user, opts.type, opts.path, await opts.getRawInput());
    if (opts.path === "translation.getEntityTranslations" || opts.path === "translation.getBatchTranslations") {
      const { assertTechnicianTranslationAccess } = await import("./authz/technician-resources");
      await assertTechnicianTranslationAccess(user, await opts.getRawInput(), opts.path === "translation.getBatchTranslations" ? "batch" : "single");
    }
    return opts.next({ ctx: { ...opts.ctx, user } });
  }
  return opts.next();
});
// Observe only an RPC name and its outcome, never business inputs, response contents or errors.
// Existing authorization runs unchanged before this hook; recording cannot change an RPC result.
const systemUsageOperation = t.middleware(async opts => {
  const result = await opts.next();
  const actor = opts.ctx.authenticatedUser ?? opts.ctx.user;
  const usageHeaders = opts.ctx.req?.headers;
  if (process.env.SYSTEM_USAGE_TRACKING_ENABLED === "true" && actor && opts.type === "mutation"
      && usageHeaders?.["x-system-usage-intent"] === "1"
      && !/^(?:auth|systemUsage|notifications|translation|push|ai|image|llm)\./.test(opts.path)) {
    const data = result.ok ? result.data as { success?: boolean; confirmationRequired?: boolean } : undefined;
    const outcome = !result.ok ? "failure" : data?.success === false || data?.confirmationRequired === true ? "not_completed" : "success";
    void import("../services/system-usage/recorder").then(({ recordSystemUsageOperation }) =>
      recordSystemUsageOperation({ id: actor.id, role: actor.role, isActive: actor.isActive }, {
        rpcPath: opts.path, outcome,
        pagePath: typeof usageHeaders?.["x-system-usage-page"] === "string" ? usageHeaders["x-system-usage-page"] : undefined,
      })
    ).catch(() => console.warn("[SystemUsage] Activity could not be queued"));
  }
  return result;
});
const baseProcedure = t.procedure.use(responseGuard).use(restrictedModuleGuard).use(roleScopeGuard).use(businessGuard).use(technicianGuard).use(observerGuard).use(mediaInputGuard).use(systemUsageOperation);
export const publicProcedure = baseProcedure;

const requireUser = t.middleware(async opts => {
  const { ctx, next } = opts;

  if (!ctx.user) {
    if (ctx.authFailure === "dependency") {
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: AUTH_TEMPORARILY_UNAVAILABLE_ERR_MSG,
      });
    }
    throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  }

  return next({
    ctx: {
      ...ctx,
      user: ctx.user,
    },
  });
});

export const protectedProcedure = baseProcedure.use(requireUser);

/** Closed exception: active accounts record their own bounded interface metadata only. */
export const systemUsageRecordProcedure = t.procedure.use(responseGuard).use(requireUser).use(t.middleware(opts => {
  const actor = opts.ctx.authenticatedUser ?? opts.ctx.user;
  if (opts.path !== "systemUsage.record" || !systemUsageRpcAllowed(actor, opts.type, opts.path)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "غير مصرح بتسجيل هذا النشاط" });
  }
  return opts.next({ ctx: { ...opts.ctx, user: actor! } });
}));

/** Separate closed capability for the two named accounts and owner/admin.
 * It grants only the final-document reader, never a purchasing role/projection.
 * The document service rechecks the current account and full approval scope. */
export const approvedPricingDocumentProcedure = t.procedure.use(responseGuard).use(requireUser).use(t.middleware(opts => {
  const actor = opts.ctx.authenticatedUser ?? opts.ctx.user;
  if (!approvedPricingDocumentRpcAllowed(actor, opts.type, opts.path)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "ليس لديك صلاحية حزم التسعير المعتمدة" });
  }
  return opts.next({ ctx: { ...opts.ctx, user: actor! } });
}));

export const adminProcedure = baseProcedure.use(
  t.middleware(async opts => {
    const { ctx, next } = opts;

    if (!ctx.user) {
      if (ctx.authFailure === "dependency") {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: AUTH_TEMPORARILY_UNAVAILABLE_ERR_MSG,
        });
      }
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }
    if (ctx.user.role !== "admin") {
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    }

    return next({
      ctx: {
        ...ctx,
        user: ctx.user,
      },
    });
  })
);
