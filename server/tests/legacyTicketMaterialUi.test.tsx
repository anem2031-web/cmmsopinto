import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import ar from "../../client/src/i18n/ar";
import en from "../../client/src/i18n/en";
import ur from "../../client/src/i18n/ur";

const f = vi.hoisted(() => ({
  language: "en" as "ar" | "en" | "ur", section: "ready", role: "warehouse", active: 1,
  rows: [] as any[], queryError: false, hooks: [] as any[], cursor: 0, buttons: new Map<string, any>(),
  openDialog: vi.fn(), picker: null as any, selects: [] as any[], onSuccess: vi.fn(),
  mutate: vi.fn(), list: vi.fn(), refetch: vi.fn(), normalRefresh: vi.fn(), recipientQuery: vi.fn(), targets: vi.fn(),
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: (initial: any) => {
    const index = f.cursor++;
    if (!(index in f.hooks)) f.hooks[index] = initial === "waiting" ? f.section : typeof initial === "function" ? initial() : initial;
    return [f.hooks[index], (value: any) => { f.hooks[index] = typeof value === "function" ? value(f.hooks[index]) : value; }];
  },
}));
vi.mock("../../client/src/_core/hooks/useAuth", () => ({ useAuth: () => ({
  user: { id: 1, role: "owner", isActive: 1 }, authenticatedUser: { id: 7, role: f.role, isActive: f.active }, loading: false,
}) }));
vi.mock("../../client/src/contexts/LanguageContext", () => ({ useTranslation: () => ({
  language: f.language, dir: f.language === "en" ? "ltr" : "rtl", t: { ar, en, ur }[f.language],
}) }));
vi.mock("../../client/src/components/ui/button", () => ({ Button: (props: any) => {
  f.buttons.set(String(props.children), props);
  return <button disabled={props.disabled}>{props.children}</button>;
} }));
vi.mock("../../client/src/components/ui/dialog", async original => {
  const part = ({ children }: any) => <div>{children}</div>;
  return { ...await original<typeof import("../../client/src/components/ui/dialog")>(), Dialog: (props: any) => { f.openDialog = props.onOpenChange; return part(props); },
    DialogContent: part, DialogFooter: part, DialogHeader: part, DialogTitle: part, DialogDescription: part, DialogTrigger: part };
});
vi.mock("../../client/src/components/tickets/TechnicianCombobox", () => ({ TechnicianCombobox: (props: any) => {
  f.picker = props; return <div>{props.options.map((o: any) => o.label).join(", ")}</div>;
} }));
vi.mock("../../client/src/components/ui/select", () => {
  const part = ({ children }: any) => <div>{children}</div>;
  return { Select: (props: any) => { f.selects.push(props); return part(props); },
    SelectContent: part, SelectItem: part, SelectTrigger: part, SelectValue: part };
});
vi.mock("../../client/src/pages/maintenance-teams/ExecutionPanel", () => ({ ExecutionPanel: () => <p>Team material</p> }));
vi.mock("../../client/src/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      ticketTeamExecution: { balances: { invalidate: vi.fn() }, details: { invalidate: vi.fn() } },
      purchaseOrders: { legacyTicketMaterials: { setData: (_: unknown, update: any) => { f.rows = update(f.rows); } } },
    }),
    ticketTeamAssignments: { warehouseRequests: { useQuery: () => ({ data: [{ assignmentId: 1, ticketId: 100, materialNeeds: [{ section: "ready", needId: 7, name: "Team" }] }], refetch: f.normalRefresh }) } },
    purchaseOrders: {
      legacyTicketMaterials: { useQuery: (_: unknown, options: any) => { f.list(options); return { data: f.rows, error: f.queryError ? { message: "SQL details" } : null, refetch: f.refetch }; } },
      issueLegacyTicketMaterial: { useMutation: (opts: any) => { f.onSuccess = opts.onSuccess; return { mutate: f.mutate, reset: vi.fn(), isPending: false }; } },
    },
    users: { listTechnicians: { useQuery: () => {
      f.recipientQuery();
      return { data: [{ id: 60, role: "technician", name: "Former assignee", isActive: 0 },
        { id: 80, role: "warehouse", name: "Warehouse user", isActive: 1 }, { id: 91, role: "technician", name: "Active technician", isActive: 1 }] };
    } } },
    materialCosts: { status: { useQuery: () => ({ data: { enabled: true } }) }, issueTargets: { useQuery: (_: unknown, options: any) => { f.targets(options); return { data: [] }; } } },
    sites: { list: { useQuery: () => ({ data: [{ id: 10, name: "Site" }] }) } },
    sections: { list: { useQuery: () => ({ data: [{ id: 20, siteId: 10, name: "Section" }] }) } },
    assets: { list: { useQuery: () => ({ data: [] }) } },
  },
}));
import TicketWarehouseRequests from "../../client/src/pages/maintenance-teams/TicketWarehouseRequests";

const material = { purchaseItemId: 45, ticketId: 32, ticketNumber: "MT-381", poNumber: "PR-455", lotCode: "LOT-1249",
  itemName: "Filter", assignedTechnicianName: "Former assignee", quantity: 3, unit: "piece", issueUnitCost: 5, siteId: 10, sectionId: null, assetId: null };
function render(search = "") {
  f.cursor = 0; f.buttons.clear(); f.selects = [];
  return renderToStaticMarkup(<TicketWarehouseRequests search={search} />);
}
beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(f, { language: "en", role: "warehouse", active: 1, section: "ready", queryError: false, rows: [{ ...material }], hooks: [], picker: null });
});
it("counts both sources, searches ticket/PR/lot/material/assignee, and refreshes both readers", () => {
  expect(render()).toContain(">2</span>"); expect(render()).toContain("Team material");
  expect(f.recipientQuery).not.toHaveBeenCalled();
  for (const term of ["mt-381", "pr-45", "lot-12", "filt", "former"]) {
    const html = render(term);
    expect(html).toContain("MT-381"); expect(html).toContain(">1</span>"); expect(html).not.toContain("Team material");
  }
  expect(render("another ticket")).not.toContain("LOT-1249");
  f.buttons.get("Refresh").onClick();
  expect(f.refetch).toHaveBeenCalledOnce(); expect(f.normalRefresh).toHaveBeenCalledOnce();
});
it.each([["ar", "صرف للبلاغ"], ["en", "Issue to ticket"], ["ur", "ٹکٹ کے لیے اجرا"]] as const)("renders the action in %s and keeps senior management read-only", (language, action) => {
  f.language = language; expect(render()).toContain(action);
  f.role = "senior_management"; const html = render(); expect(html).toContain("LOT-1249"); expect(html).not.toContain(action);
  expect(f.recipientQuery).not.toHaveBeenCalled();
});
it.each([["warehouse", 0], ["technician", 1]])("denies the queue to %s with active flag %i", (role, active) => {
  f.role = String(role); f.active = Number(active);
  expect(render()).not.toContain("LOT-1249"); expect(f.list).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
});
it("keeps purchases off the waiting and return tabs and exposes retriable list failures", () => {
  for (const section of ["waiting", "returns"]) {
    f.section = section; f.hooks = []; expect(render()).not.toContain("LOT-1249");
  }
  f.section = "ready"; f.rows = []; f.hooks = []; f.queryError = true;
  const html = render("no-match"); expect(html).toContain("Refresh the list to retry"); expect(html).not.toContain("SQL details");
  expect(html).not.toContain("No maintenance ticket material requests");
});
it("requires an active recipient and the missing section, preserves the original ticket and submits its full quantity once", () => {
  render(); f.openDialog(true); render();
  expect(f.picker.options).toEqual([{ value: "91", label: "Active technician" }]);
  expect(f.buttons.get("Confirm delivery to technician").disabled).toBe(true);
  expect(f.targets).toHaveBeenCalledWith({ enabled: false });
  expect(f.selects.map(s => [s.value, s.disabled])).toEqual([["10", true], [undefined, false], ["__none__", true]]);
  f.picker.onValueChange("91"); render(); expect(f.buttons.get("Confirm delivery to technician").disabled).toBe(true);
  f.selects[1].onValueChange("20"); render();
  const button = f.buttons.get("Confirm delivery to technician"); expect(button.disabled).toBe(false); button.onClick();
  expect(f.mutate.mock.calls).toEqual([[{ purchaseItemId: 45, deliveredToId: 91,
    costAllocations: [{ beneficiarySiteId: 10, beneficiarySectionId: 20, beneficiaryAssetId: null, quantity: 3 }] }]]);
  f.onSuccess({ deliveryNumber: "DLV-55", notificationWarning: false });
  expect(f.rows).toEqual([]); expect(f.refetch).toHaveBeenCalledOnce(); expect(render()).not.toContain("LOT-1249");
});
