import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
const paths = {
  unified: "client/src/components/purchase/UnifiedBundleApproval.tsx",
  batch: "client/src/pages/purchase/PurchaseBatchDetail.tsx",
  senior: "client/src/components/purchase/SeniorLinkedPurchaseOrder.tsx",
  team: "client/src/pages/maintenance-teams/TicketExecutionDetail.tsx",
  warehouse: "client/src/pages/inventory/WarehouseReceiveV2.tsx",
  ideas: "client/src/pages/improvement/ImprovementIdeas.tsx",
  warehouseTicket: "client/src/pages/maintenance-teams/WarehouseMaterialTicketView.tsx",
};
function source(path: string) { return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX); }
function handlers(path: string, property: string) {
  const file = source(path), results: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && node.name.getText(file) === property && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) results.push(node.initializer.expression.getText(file));
    ts.forEachChild(node, visit);
  };
  visit(file); return results;
}
const evaluate = (expression: string, context: Record<string, unknown>) => vm.runInNewContext(ts.transpileModule(`(${expression})`, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText, context);
function declaration(path: string, name: string) {
  const file = source(path), node = file.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
  expect(node).toBeTruthy(); return node!.getText(file).replace(/^export\s+/, "");
}

describe("Scoped Your Work destination Back handlers", () => {
  it.each([
    ["unified", "returnTo", "/purchase-orders?reviewStage=management"],
    ["batch", '"/purchase-orders"', "/purchase-orders"],
    ["ideas", '"/improvement-ideas"', "/improvement-ideas"],
  ] as const)("%s returns to Your Work only when its validated context handles the return", (kind, match, fallback) => {
    const property = kind === "ideas" ? "onClose" : "onClick";
    const fn = handlers(paths[kind], property).find(value => value.includes("backToYourWork") && value.includes(match));
    expect(fn).toBeTruthy();
    for (const origin of [true, false]) {
      const navigate = vi.fn(), back = vi.fn(() => origin);
      evaluate(fn!, { setLocation: navigate, returnTo: fallback, backToYourWork: back })();
      expect(back).toHaveBeenCalledTimes(1);
      expect(navigate.mock.calls).toEqual(origin ? [] : [[fallback]]);
    }
  });
  it("keeps all three warehouse page-exit fallbacks and does not hijack wizard-step Back or success navigation", () => {
    const callbacks = handlers(paths.warehouse, "onClick").filter(value => value.includes("backToYourWork"));
    expect(callbacks).toHaveLength(3);
    for (const fn of callbacks) for (const origin of [true, false]) for (const fromInventoryEntry of [true, false]) {
      const navigate = vi.fn(), back = vi.fn();
      const backToInventoryEntry = evaluate(declaration(paths.warehouse, "backToInventoryEntry"), {
        window: { history: { state: { fromInventoryEntry }, length: 2, back } },
      });
      evaluate(fn, { navigate, backToYourWork: () => origin, backToInventoryEntry })();
      expect(back).toHaveBeenCalledTimes(!origin && fromInventoryEntry ? 1 : 0);
      expect(navigate.mock.calls).toEqual(origin || fromInventoryEntry ? [] : [[fn.includes("/purchase-cycle") ? "/purchase-cycle" : "/inventory"]]);
    }
    const stepBacks = handlers(paths.warehouse, "onClick").filter(value => /setStep\("(?:upload|review|items)"\)/.test(value));
    const setStep = vi.fn();
    for (const fn of stepBacks) evaluate(fn, { setStep })();
    // Includes the separate Edit invoice button in the item table.
    expect(setStep.mock.calls).toEqual([["upload"], ["review"], ["review"], ["items"]]);
    expect(handlers(paths.warehouse, "onDone")).toContain('() => navigate("/inventory")');
  });
  it("preserves the senior purchase link's normal href and prevents its default only after an origin return succeeds", () => {
    const fn = handlers(paths.senior, "onClick").find(value => value.includes("backToYourWork")); expect(fn).toBeTruthy();
    for (const origin of [true, false]) {
      const back = vi.fn(() => origin), event = { preventDefault: vi.fn() };
      evaluate(fn!, { isFromYourWork: origin, backToYourWork: back })(event);
      expect(back).toHaveBeenCalledTimes(origin ? 1 : 0); expect(event.preventDefault).toHaveBeenCalledTimes(origin ? 1 : 0);
    }
    expect(readFileSync(paths.senior, "utf8")).toContain('href="/purchase-orders"');
  });
  it("prioritizes Your Work over the team-list marker, retaining both original team-list return paths otherwise", () => {
    const fn = declaration(paths.team, "useReturnToTicketTasks");
    for (const origin of [true, false]) for (const fromList of [true, false]) {
      const navigate = vi.fn(), nativeBack = vi.fn(), toWork = vi.fn(() => origin);
      const back = evaluate(fn, { useYourWorkReturn: () => ({ backToYourWork: toWork }), useLocation: () => ["/maintenance-team-tickets", navigate], useSearch: () => "teamExecution=7&department=construction", URLSearchParams, window: { history: { state: fromList ? { fromTeamTicketList: true } : {}, back: nativeBack } } })();
      back(); expect(toWork).toHaveBeenCalledTimes(1);
      expect(nativeBack).toHaveBeenCalledTimes(!origin && fromList ? 1 : 0);
      expect(navigate.mock.calls).toEqual(!origin && !fromList ? [["/maintenance-team-tickets?department=construction"]] : []);
    }
  });
  it("returns the warehouse's read-only ticket variant to Your Work, otherwise preserving embedded onBack and its material-request fallback", () => {
    const fn = handlers(paths.warehouseTicket, "onClick").find(value => value.includes("backToYourWork")); expect(fn).toBeTruthy();
    for (const origin of [true, false]) for (const embedded of [true, false]) {
      const onBack = embedded ? vi.fn() : undefined;
      const location = { href: "unchanged" }, back = vi.fn(() => origin);
      evaluate(fn!, { backToYourWork: back, onBack, ticketId: 55, window: { location } })();
      expect(back).toHaveBeenCalledTimes(1);
      if (onBack) expect(onBack).toHaveBeenCalledTimes(!origin ? 1 : 0);
      expect(location.href).toBe(!origin && !embedded ? "/scheduled-maintenance/warehouse-requests?source=tickets&ticketId=55" : "unchanged");
    }
    expect(readFileSync(paths.warehouseTicket, "utf8")).toContain("{isFromYourWork ? backLabel : l(");
  });
  it("does not bypass the execution leave guard for a Your Work return", () => {
    const callback = handlers(paths.team, "onClick").find(value => value.includes("canLeave")); expect(callback).toBeTruthy();
    for (const permitted of [true, false]) {
      const back = vi.fn(); evaluate(callback!, { canLeave: () => permitted, back })(); expect(back).toHaveBeenCalledTimes(permitted ? 1 : 0);
    }
  });
  it("changes only focused Your Work idea close; normal source-details close remains on the ideas page", () => {
    const closes = handlers(paths.ideas, "onClose");
    expect(closes).toContain('() => setLocation("/improvement-ideas")');
    expect(closes.filter(value => value.includes("backToYourWork"))).toHaveLength(1);
    // Approval success is a workflow transition, not a Back action.
    expect(readFileSync(paths.unified, "utf8")).toContain('if (selectedOnly) setLocation(returnTo)');
  });
});
