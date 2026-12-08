/**
 * Owner/admin-only modules and independent invoice receipt.
 *
 * PM V2 management retains its own role policy. Only simplified plan deletion
 * is owner/admin-only here. The independent receipt is distinct from purchase-order
 * receiving, which retains its existing warehouse permissions.
 */
export function isOwnerOrAdminRole(role?: string | null): boolean {
  return role === "owner" || role === "admin";
}

export function isAchievementTicketReaderRole(role?: string | null): boolean {
  return isOwnerOrAdminRole(role) || role === "general_maintenance_manager";
}

export function canReadAchievementTickets(user?: { role?: string | null; isActive?: number | boolean | null } | null): boolean {
  return Number(user?.isActive) === 1 && isAchievementTicketReaderRole(user?.role);
}

export function isAchievementPage(rawPath: string): boolean {
  const path = rawPath.split(/[?#]/, 1)[0];
  return path === "/achievement" || path === "/achievement/";
}

export function isAchievementTicketReadRpc(path: string): boolean {
  return path === "achievement.tickets" || path === "achievement.ticketJourney";
}

export function isOwnerAdminOnlyPage(rawPath: string): boolean {
  const path = rawPath.split(/[?#]/, 1)[0] || "/";
  return path === "/system-usage" || path.startsWith("/system-usage/")
    || (path.startsWith("/achievement/") && !isAchievementPage(path))
    || path === "/construction" || path.startsWith("/construction/")
    || path === "/preventive" || path.startsWith("/preventive/")
    || path === "/predictive" || path.startsWith("/predictive/")
    || path === "/reports/preventive" || path.startsWith("/reports/preventive/")
    || path === "/inventory/receive" || path === "/inventory/receive/";
}

export function isOwnerAdminOnlyRpc(path: string): boolean {
  return path === "systemUsage.summary" || path === "systemUsage.timeline"
    || path === "achievement" || (path.startsWith("achievement.") && !isAchievementTicketReadRpc(path))
    || path === "warehouseReceiptsV2.receiveStandaloneV2"
    || path === "pmv2.simplified.deletePlan"
    || path === "catalogIntegrationTokens" || path.startsWith("catalogIntegrationTokens.")
    || path === "construction" || path.startsWith("construction.")
    || path === "preventive" || path.startsWith("preventive.");
}

export function isOwnerAdminOnlyHttpPath(rawPath: string): boolean {
  const path = rawPath.split(/[?#]/, 1)[0] || "/";
  return path === "/api/export/preventive-plans"
    || path === "/api/export/pm-work-orders"
    || /^\/api\/export\/pm-work-order\/[1-9]\d*$/.test(path);
}
