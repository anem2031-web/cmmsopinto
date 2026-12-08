import { describe, expect, it } from "vitest";
import { businessRpcAllowed } from "../../shared/business-role-policy";

describe("legacy ticket material grants on the warehouse queue", () => {
  it.each([
    ["warehouse", true, true],
    ["senior_management", true, false],
    ["accountant", false, false],
    ["executive_director", false, false],
    ["food_warehouse_assistant", false, false],
  ] as const)("%s keeps the same queue and issue permissions", (role, canRead, canIssue) => {
    const actor = { id: 13, role, isActive: 1 };
    expect(businessRpcAllowed(actor, "query", "purchaseOrders.legacyTicketMaterials")).toBe(canRead);
    expect(businessRpcAllowed(actor, "mutation", "purchaseOrders.issueLegacyTicketMaterial")).toBe(canIssue);
    expect(businessRpcAllowed(actor, "query", "ticketTeamAssignments.warehouseRequests")).toBe(canRead);
    expect(businessRpcAllowed(actor, "mutation", "ticketTeamExecution.issue")).toBe(canIssue);
  });

  it("denies inactive warehouse accounts and mismatched procedure types", () => {
    const actor = { id: 13, role: "warehouse", isActive: 0 };
    expect(businessRpcAllowed(actor, "query", "purchaseOrders.legacyTicketMaterials")).toBe(false);
    expect(businessRpcAllowed(actor, "mutation", "purchaseOrders.issueLegacyTicketMaterial")).toBe(false);
    expect(businessRpcAllowed({ ...actor, isActive: 1 }, "query", "purchaseOrders.issueLegacyTicketMaterial")).toBe(false);
    expect(businessRpcAllowed({ ...actor, isActive: 1 }, "mutation", "purchaseOrders.legacyTicketMaterials")).toBe(false);
  });
});
