/**
 * Central role codes and role families used by both client and server.
 *
 * The two split maintenance roles intentionally start from the legacy
 * maintenance_manager capability set, then exclude only the modules defined
 * below. Keep module-specific allow/deny decisions here instead of scattering
 * string comparisons across the application.
 */
import { canAccessYourWork, YOUR_WORK_PATH } from "./your-work";
import { canManageTicketTeams } from "./maintenance-team-tickets/team-management";
import { canReadTicketTeamExecution } from "./maintenance-team-tickets/execution-permissions";
import { OBSERVER_ROLE, isObserver } from "./observer-policy";
import { technicianPageAllowed } from "./technician-policy";
import { businessPageAllowed, isBusinessGuardedRole } from "./business-role-policy";
import { gateSecurityPageAllowed } from "./gate-security-policy";
import { delegateDirectoryPageAllowed } from "./delegate-directory-policy";
import { isAchievementPage, isAchievementTicketReaderRole, isOwnerAdminOnlyPage, isOwnerOrAdminRole } from "./restricted-module-policy";
import { isDelegateRole } from "./delegate-role";
import { canAccessReturnsCenter, RETURNS_CENTER_PATH } from "./returns-center";
export { isDelegateRole } from "./delegate-role";

export const APP_ROLE = {
  USER: "user",
  OBSERVER: OBSERVER_ROLE,
  ADMIN: "admin",
  OWNER: "owner",
  OPERATOR: "operator",
  TECHNICIAN: "technician",
  IT_MANAGER: "it_manager",
  IT_MEMBER: "it_member",
  MAINTENANCE_MANAGER: "maintenance_manager",
  GENERAL_MAINTENANCE_MANAGER: "general_maintenance_manager",
  CONSTRUCTION_PROCUREMENT_MANAGER: "construction_procurement_manager",
  SUPERVISOR: "supervisor",
  PURCHASE_MANAGER: "purchase_manager",
  PURCHASE_REQUESTER: "purchase_requester",
  DELEGATE: "delegate",
  DELEGATE_MANAGER: "delegate_manager",
  ACCOUNTANT: "accountant",
  SENIOR_MANAGEMENT: "senior_management",
  EXECUTIVE_DIRECTOR: "executive_director",
  WAREHOUSE: "warehouse",
  GATE_SECURITY: "gate_security",
  FOOD_WAREHOUSE_MANAGER: "food_warehouse_manager",
  FOOD_WAREHOUSE_ASSISTANT: "food_warehouse_assistant",
} as const;

export type AppRole = (typeof APP_ROLE)[keyof typeof APP_ROLE];

/** Purchase requesters also report maintenance tickets, within their own reporter scope. */
export function isTicketReporterRole(role?: string | null): boolean {
  return role === APP_ROLE.OPERATOR || role === APP_ROLE.PURCHASE_REQUESTER;
}

/** PM V2 scoped roles. Keep technician execution separate from management. */
export const PMV2_MANAGEMENT_ROLES = [
  APP_ROLE.OWNER,
  APP_ROLE.ADMIN,
  APP_ROLE.MAINTENANCE_MANAGER,
  APP_ROLE.GENERAL_MAINTENANCE_MANAGER,
] as const;

export const PMV2_TECHNICIAN_EXECUTION_ROLES = [
  APP_ROLE.TECHNICIAN,
  APP_ROLE.IT_MANAGER,
  APP_ROLE.IT_MEMBER,
] as const;

/** Execution across all PM V2 teams; does not grant management or warehouse authority. */
export const PMV2_ALL_TEAM_EXECUTION_ROLES = [
  APP_ROLE.OWNER,
  APP_ROLE.ADMIN,
  APP_ROLE.MAINTENANCE_MANAGER,
  APP_ROLE.GENERAL_MAINTENANCE_MANAGER,
  APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER,
] as const;

export function canRoleExecuteAllPmv2Teams(role?: string | null): boolean {
  return !!role && (PMV2_ALL_TEAM_EXECUTION_ROLES as readonly string[]).includes(role);
}

/** Phase 4 warehouse queue is separate from PM V2 management and technician execution. */
export const PMV2_WAREHOUSE_ROLES = [
  APP_ROLE.WAREHOUSE,
  APP_ROLE.OWNER,
  APP_ROLE.ADMIN,
] as const;

export function canRoleManagePmv2(role?: string | null): boolean {
  return !!role && (PMV2_MANAGEMENT_ROLES as readonly string[]).includes(role);
}

export function canRoleExecutePmv2Technician(role?: string | null): boolean {
  return canRoleExecuteAllPmv2Teams(role) ||
    (!!role && (PMV2_TECHNICIAN_EXECUTION_ROLES as readonly string[]).includes(role));
}

export function canRoleAccessPmv2Warehouse(role?: string | null): boolean {
  return !!role && (PMV2_WAREHOUSE_ROLES as readonly string[]).includes(role);
}

/** Standalone Catalog module access approved in 2B-10. */
export const CATALOG_MODULE_ROLES = [
  APP_ROLE.OWNER,
  APP_ROLE.ADMIN,
  APP_ROLE.MAINTENANCE_MANAGER,
  APP_ROLE.GENERAL_MAINTENANCE_MANAGER,
  APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER,
  APP_ROLE.WAREHOUSE,
  APP_ROLE.IT_MANAGER,
  APP_ROLE.SENIOR_MANAGEMENT,
] as const;

export function canRoleAccessCatalogModule(role?: string | null): boolean {
  return !!role && (CATALOG_MODULE_ROLES as readonly string[]).includes(role);
}

export function isCatalogAdminRole(role?: string | null): boolean {
  return role === APP_ROLE.OWNER || role === APP_ROLE.ADMIN || role === APP_ROLE.SENIOR_MANAGEMENT;
}

/** Catalog item creation, including the explicitly granted senior Catalog role. */
export function canCreateCatalogItem(role?: string | null): boolean {
  return !!role && ([
    APP_ROLE.OWNER,
    APP_ROLE.ADMIN,
    APP_ROLE.MAINTENANCE_MANAGER,
    APP_ROLE.GENERAL_MAINTENANCE_MANAGER,
    APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER,
    APP_ROLE.WAREHOUSE,
    APP_ROLE.IT_MANAGER,
    APP_ROLE.SENIOR_MANAGEMENT,
  ] as readonly string[]).includes(role);
}

/** Purchase-order shortcut only; the existing Catalog creation grant is unchanged. */
export function canCreateCatalogItemFromPurchaseOrder(actor?: {
  role?: string | null;
  isActive?: number | boolean | null;
} | null): boolean {
  return Number(actor?.isActive) === 1 && !!actor?.role && ([
    APP_ROLE.OWNER,
    APP_ROLE.ADMIN,
    APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER,
  ] as readonly string[]).includes(actor.role);
}

export function canUpdateCatalogItem(role?: string | null): boolean {
  return role === APP_ROLE.SENIOR_MANAGEMENT || canCreateCatalogItem(role);
}

/** Import/export follows the Catalog administration grant, not a global admin role. */
export function canImportExportCatalog(role?: string | null): boolean {
  return role === APP_ROLE.SENIOR_MANAGEMENT || isCatalogAdminRole(role);
}

/** Item lifecycle grants. Senior Catalog administration does not widen the other roles. */
export const CATALOG_ITEM_LIFECYCLE_ROLES = [
  APP_ROLE.OWNER,
  APP_ROLE.ADMIN,
  APP_ROLE.MAINTENANCE_MANAGER,
  APP_ROLE.WAREHOUSE,
  APP_ROLE.SENIOR_MANAGEMENT,
] as const;

export function canManageCatalogItemLifecycle(role?: string | null): boolean {
  return !!role && (CATALOG_ITEM_LIFECYCLE_ROLES as readonly string[]).includes(role);
}

/** Item deactivation is separate from reactivation and other Catalog administration. */
export function canDeactivateCatalogItem(role?: string | null): boolean {
  return role === APP_ROLE.IT_MANAGER
    || role === APP_ROLE.SENIOR_MANAGEMENT
    || role === APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER
    || canManageCatalogItemLifecycle(role);
}

/**
 * Stable, globally distinctive values stored on maintenance tickets.
 * The long names intentionally avoid collisions with generic department/type enums.
 */
export const MAINTENANCE_RESPONSIBLE_DEPARTMENT = {
  GENERAL: "maintenance_report_department_general",
  CONSTRUCTION: "maintenance_report_department_construction",
  IT: "maintenance_report_department_it",
} as const;

export type MaintenanceResponsibleDepartment =
  (typeof MAINTENANCE_RESPONSIBLE_DEPARTMENT)[keyof typeof MAINTENANCE_RESPONSIBLE_DEPARTMENT];


/** Distinct workflow values for the ticket inspection stage. */
export const MAINTENANCE_INSPECTION_WORKFLOW_STATUS = {
  PENDING_SUBMISSION: "maintenance_inspection_pending_submission",
  SUBMITTED_FOR_REVIEW: "maintenance_inspection_submitted_for_review",
  RETURNED_FOR_CORRECTION: "maintenance_inspection_returned_for_correction",
  APPROVED: "maintenance_inspection_approved",
} as const;

export type MaintenanceInspectionWorkflowStatus =
  (typeof MAINTENANCE_INSPECTION_WORKFLOW_STATUS)[keyof typeof MAINTENANCE_INSPECTION_WORKFLOW_STATUS];

/** Per-revision status stored on inspection_results. */
export const MAINTENANCE_INSPECTION_RESULT_STATUS = {
  DRAFT: "maintenance_inspection_result_draft",
  SUBMITTED: "maintenance_inspection_result_submitted",
  RETURNED: "maintenance_inspection_result_returned",
  APPROVED: "maintenance_inspection_result_approved",
  SUPERSEDED: "maintenance_inspection_result_superseded",
} as const;

export type MaintenanceInspectionResultStatus =
  (typeof MAINTENANCE_INSPECTION_RESULT_STATUS)[keyof typeof MAINTENANCE_INSPECTION_RESULT_STATUS];

/** Legacy manager + both derived manager roles. */
export const MAINTENANCE_MANAGER_FAMILY = [
  APP_ROLE.MAINTENANCE_MANAGER,
  APP_ROLE.GENERAL_MAINTENANCE_MANAGER,
  APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER,
] as const;

/** Roles that retain the reports/tickets/triage module. */
export const TICKET_MAINTENANCE_MANAGER_ROLES = [
  APP_ROLE.MAINTENANCE_MANAGER,
  APP_ROLE.GENERAL_MAINTENANCE_MANAGER,
] as const;

/** Legacy construction-workflow family; standalone Catalog access is defined separately above. */
export const CONSTRUCTION_MAINTENANCE_MANAGER_ROLES = [
  APP_ROLE.MAINTENANCE_MANAGER,
  APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER,
] as const;

/** Both derived roles retain purchase-order manager behavior. */
export const PURCHASE_MAINTENANCE_MANAGER_ROLES = MAINTENANCE_MANAGER_FAMILY;

/**
 * Supply tracking is a focused procurement follow-up view. Managers see every
 * non-draft purchase item, while delegates are restricted to their own items.
 */
export const PURCHASE_SUPPLY_TRACKING_MANAGER_ROLES = [
  APP_ROLE.OWNER,
  APP_ROLE.ADMIN,
  APP_ROLE.SENIOR_MANAGEMENT,
  APP_ROLE.WAREHOUSE,
  APP_ROLE.MAINTENANCE_MANAGER,
  APP_ROLE.GENERAL_MAINTENANCE_MANAGER,
  APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER,
] as const;

export const PURCHASE_SUPPLY_TRACKING_ROLES = [
  ...PURCHASE_SUPPLY_TRACKING_MANAGER_ROLES,
  APP_ROLE.DELEGATE,
  APP_ROLE.DELEGATE_MANAGER,
] as const;

export function canRoleAccessPurchaseSupplyTracking(role?: string | null): boolean {
  return !!role && (PURCHASE_SUPPLY_TRACKING_ROLES as readonly string[]).includes(role);
}

export function canRoleViewAllPurchaseSupplyTracking(role?: string | null): boolean {
  return !!role && (PURCHASE_SUPPLY_TRACKING_MANAGER_ROLES as readonly string[]).includes(role);
}

export function isMaintenanceManagerFamily(role?: string | null): boolean {
  return !!role && (MAINTENANCE_MANAGER_FAMILY as readonly string[]).includes(role);
}

export function isTicketMaintenanceManager(role?: string | null): boolean {
  return !!role && (TICKET_MAINTENANCE_MANAGER_ROLES as readonly string[]).includes(role);
}

export function isConstructionMaintenanceManager(role?: string | null): boolean {
  return !!role && (CONSTRUCTION_MAINTENANCE_MANAGER_ROLES as readonly string[]).includes(role);
}

/**
 * Client route exclusions for the two derived roles.
 * This is a UI guard; sensitive server routers also enforce the same split.
 */
const GENERAL_MANAGER_DENIED_PREFIXES = [
  "/inventory",
  "/inventory-operations",
  "/warehouse",
  "/documents",
  "/item-tracker",
  "/construction",
  "/purchase-cycle",
  "/external-maintenance",
] as const;

const CONSTRUCTION_MANAGER_DENIED_PREFIXES = [
  "/scan-asset",
  "/tag",
  // ⚠️ 2026-08-13: أُزيلت "/tickets/inbox" من هذه القائمة عمدًا — قرار صريح من
  // صاحب المشروع بتمكين مدير الإنشاءات والمشتريات من استعراض صندوق البلاغات
  // العام وكل البلاغات (بلا اقتصار على جهته)، على أن يبقى استعراضًا فقط خارج
  // نطاقه. "/triage" يبقى محجوبًا عمدًا — لم يُطلب منح صلاحية الفرز/التصنيف
  // لبلاغات خارج جهته، هذا قرار منفصل لم يُحسم بعد. راجع
  // docs/CONSTRUCTION_MANAGER_TICKET_READ_ACCESS.md.
  "/triage",
  "/inventory",
  "/inventory-operations",
  "/warehouse",
  "/documents",
  "/item-tracker",
  "/purchase-cycle",
  "/external-maintenance",
] as const;

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

export function canRoleAccessPath(role: string | null | undefined, path: string): boolean {
  if (!role) return false;
  const normalizedPath = path.split(/[?#]/, 1)[0] || "/";
  if (normalizedPath === "/pscm-draft-pricing") return ["delegate_manager", "owner", "admin"].includes(role);
  if (isAchievementPage(normalizedPath)) return isAchievementTicketReaderRole(role);
  if (matchesPrefix(normalizedPath, YOUR_WORK_PATH)) return normalizedPath === YOUR_WORK_PATH && canAccessYourWork(role);
  if (isDelegateRole(role) && matchesPrefix(normalizedPath, "/documents")) return false;
  if (normalizedPath === RETURNS_CENTER_PATH) return canAccessReturnsCenter(role);
  // Construction and legacy preventive maintenance are explicitly restricted
  // to the authenticated owner/admin identity. Observer projection must not
  // turn an observer into an admin for these modules.
  if (isOwnerAdminOnlyPage(normalizedPath)) return isOwnerOrAdminRole(role);
  if (normalizedPath === "/warehouse-returns-followup") return isDelegateRole(role) || role === APP_ROLE.OWNER || role === APP_ROLE.ADMIN;
  if (isObserver(role)) return canRoleAccessPath(APP_ROLE.ADMIN, path);
  if (role === APP_ROLE.GATE_SECURITY) return gateSecurityPageAllowed(normalizedPath);
  if (!delegateDirectoryPageAllowed(role, normalizedPath)) return false;
  if (isBusinessGuardedRole(role)) return businessPageAllowed(role, normalizedPath);
  if (matchesPrefix(normalizedPath, "/inventory-settlement-review")) return role === APP_ROLE.OWNER || role === APP_ROLE.ADMIN;
  if (matchesPrefix(normalizedPath, "/delegate-pricing-bundles")) return isDelegateRole(role) || ["owner", "admin", "accountant"].includes(role);
  if (matchesPrefix(normalizedPath, "/operational-issues")) return ["owner", "admin", "warehouse", "maintenance_manager", "general_maintenance_manager", "construction_procurement_manager", "it_manager"].includes(role);
  if (role === APP_ROLE.TECHNICIAN) return technicianPageAllowed(normalizedPath);
  if (matchesPrefix(normalizedPath, "/maintenance-team-tickets")) {
    return canReadTicketTeamExecution(role);
  }
  if (matchesPrefix(normalizedPath, "/maintenance-teams")) {
    return canManageTicketTeams(role);
  }
  if (matchesPrefix(normalizedPath, "/catalog")) {
    return canRoleAccessCatalogModule(role);
  }
  if (matchesPrefix(normalizedPath, "/scheduled-maintenance/my-tasks")) {
    return canRoleExecutePmv2Technician(role);
  }
  if (matchesPrefix(normalizedPath, "/scheduled-maintenance/warehouse-requests")) {
    return canRoleAccessPmv2Warehouse(role) || role === APP_ROLE.SENIOR_MANAGEMENT;
  }
  if (matchesPrefix(normalizedPath, "/scheduled-maintenance")) {
    return canRoleManagePmv2(role);
  }
  if (isItTeamRole(role)) {
    // فريق IT: تنفيذ البلاغات ضمن نطاق الفريق؛ مدير IT وحده يدخل طلبات الشراء.
    // تنفيذ PM V2 لأعضاء الفريق يعالج في حارس المسار أعلاه.
    // Inventory and purchase-cycle management remain closed; Catalog items are gated separately above.
    if (normalizedPath === "/" || normalizedPath === "/tickets" || normalizedPath === "/tickets/inbox" || normalizedPath === "/tickets/new") return true;
    if (normalizedPath === "/notifications") return true;
    if (/^\/tickets\/\d+$/.test(normalizedPath)) return true;
    if (matchesPrefix(normalizedPath, "/purchase-orders")) return role === APP_ROLE.IT_MANAGER;
    return false;
  }
  if (role === APP_ROLE.GENERAL_MAINTENANCE_MANAGER) {
    return !GENERAL_MANAGER_DENIED_PREFIXES.some((prefix) => matchesPrefix(normalizedPath, prefix));
  }
  if (role === APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER) {
    // القائمة والتفاصيل الرقمية متاحة بنطاق الخادم، وإنشاء بلاغ جديد متاح
    // حتى يستطيع مدير الإنشاءات إنشاء بلاغه الشخصي ثم تعديله قبل الفرز.
    // الفرز العام وبقية مسارات /tickets/* تبقى محجوبة.
    if (normalizedPath === "/tickets" || normalizedPath === "/tickets/inbox" || normalizedPath === "/tickets/new") return true;
    if (/^\/tickets\/\d+$/.test(normalizedPath)) return true;
    if (normalizedPath.startsWith("/tickets/")) return false;
    return !CONSTRUCTION_MANAGER_DENIED_PREFIXES.some((prefix) => matchesPrefix(normalizedPath, prefix));
  }
  return true;
}

/** Purchase-form quantity reference; does not grant inventory page or movement access. */
export function canRoleReadPurchaseCatalogStock(role?: string | null): boolean {
  return role === APP_ROLE.CONSTRUCTION_PROCUREMENT_MANAGER || canRoleAccessPath(role, "/inventory");
}

/** One IT team; roles retain separate procurement authority. */
export function isItTeamRole(role?: string | null): boolean {
  return role === APP_ROLE.IT_MANAGER || role === APP_ROLE.IT_MEMBER;
}
