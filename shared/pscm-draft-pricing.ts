export const PSCM_PRICING_PATH = "/pscm-draft-pricing";
export function canManagePscmDraftPricing(
  actor: { id?: number; role?: string; isActive?: number } | null | undefined
) {
  return (
    !!actor &&
    Number.isSafeInteger(actor.id) &&
    Number(actor.id) > 0 &&
    actor.isActive === 1 &&
    ["delegate_manager", "admin", "owner"].includes(actor.role ?? "")
  );
}
export function pscmDraftPricingRpcAllowed(
  actor: Parameters<typeof canManagePscmDraftPricing>[0],
  type: string,
  path: string
) {
  if (!path.startsWith("pscmDraftPricing.")) return true;
  return (
    canManagePscmDraftPricing(actor) &&
    ((type === "query" &&
      ["pscmDraftPricing.list", "pscmDraftPricing.detail"].includes(path)) ||
      (type === "mutation" && path === "pscmDraftPricing.price"))
  );
}
