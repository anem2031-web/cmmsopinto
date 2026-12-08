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

export function isOwnerAdminOnlyPage(rawPath: string): boolean {
  const path = rawPath.split(/[?#]/, 1)[0] || "/";
  return path === "/system-usage" || path.startsWith("/system-usage/")
    || path === "/achievement" || path.startsWith("/achievement/")
    || path === "/construction" || path.startsWith("/construction/")
    || path === "/preventive" || path.startsWith("/preventive/")
    || path === "/predictive" || path.startsWith("/predictive/")
    || path === "/reports/preventive" || path.startsWith("/reports/preventive/")
    || path === "/inventory/receive" || path === "/inventory/receive/";
}

export function isOwnerAdminOnlyRpc(path: string): boolean {
  return path === "systemUsage.summary" || path === "systemUsage.timeline"
    || path === "achievement" || path.startsWith("achievement.")
    || path === "warehouseReceiptsV2.receiveStandaloneV2"
    || path === "pmv2.simplified.deletePlan"
    || path === "catalogIntegrationTokens" || path.startsWith("catalogIntegrationTokens.")
    || path === "construction" || path.startsWith("construction.")
    || path === "preventive" || path.startsWith("preventive.");
}

export function isOwnerAdminOnlyHttpPath(rawPath: string): boolean {
  const path = rawPath.split(/[?#]/, 1)[0] || "/";
  return path === "/api/export/preventive-plans"
    || /^\/api\/achievement\/tickets\/[1-9]\d*\/pdf$/.test(path)
    || path === "/api/export/pm-work-orders"
    || /^\/api\/export\/pm-work-order\/[1-9]\d*$/.test(path);
}
