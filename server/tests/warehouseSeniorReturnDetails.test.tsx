import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createRequire } from "node:module";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SqlTicketTeamAssignmentRepository } from "../routers/maintenance-teams/assignment.repository";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const view = vi.hoisted(() => ({ role: "senior_management", language: "en", rows: [] as any[], queryCalls: [] as any[] }));
vi.mock("../../client/src/_core/hooks/useAuth", () => ({ useAuth: () => ({ authenticatedUser: { id: 37, role: view.role, isActive: 1 }, user: { id: 1, role: "admin", isActive: 1 }, loading: false }) }));
vi.mock("../../client/src/contexts/LanguageContext", () => ({ useTranslation: () => ({ language: view.language, dir: view.language === "en" ? "ltr" : "rtl", t: { common: { loading: "Loading", refresh: "Refresh" } } }) }));
vi.mock("../../client/src/pages/maintenance-teams/ExecutionPanel", () => ({ ExecutionPanel: () => <p>UNCHANGED-WAREHOUSE-EXECUTION</p> }));
vi.mock("../../client/src/lib/trpc", () => ({ trpc: {
  purchaseOrders: { legacyTicketMaterials: { useQuery: () => ({ data: [] }) } },
  useUtils: () => ({ ticketTeamExecution: { details: { invalidate: vi.fn() }, balances: { invalidate: vi.fn() } } }),
  ticketTeamAssignments: { warehouseRequests: { useQuery: (input: any, options: any) => { view.queryCalls.push({ input, options }); return { data: view.rows, isLoading: false, isFetching: false, refetch: vi.fn() }; } } },
} }));
import TicketWarehouseRequests from "../../client/src/pages/maintenance-teams/TicketWarehouseRequests";

const actor = { id: 37, role: "senior_management", active: true };
function fixture(count = 1, converted = false) {
  const memory = new DatabaseSync(":memory:");
  memory.exec(`
    CREATE TABLE ticket_team_material_needs(id INTEGER PRIMARY KEY,assignmentId INTEGER);
    CREATE TABLE ticket_team_delivery_links(id INTEGER PRIMARY KEY,needId INTEGER,deliveryDocumentId INTEGER,deliveryNumber TEXT,lotId INTEGER,issuedQuantity INTEGER,receivedById INTEGER,usedQuantity INTEGER,returnedQuantity INTEGER);
    CREATE TABLE delivery_documents(id INTEGER PRIMARY KEY,unit TEXT,itemName TEXT);
    CREATE TABLE inventory_lots(id INTEGER PRIMARY KEY,lotCode TEXT);
    CREATE TABLE users(id INTEGER PRIMARY KEY,name TEXT);
    INSERT INTO users VALUES(50,'Actual recipient');
    INSERT INTO ticket_team_material_needs VALUES(999999,999);
    INSERT INTO ticket_team_delivery_links VALUES(999999,999999,999999,'FOREIGN-DELIVERY',999999,100,50,0,0);
    INSERT INTO delivery_documents VALUES(999999,'FOREIGN-UNIT','FOREIGN-MATERIAL');
  `);
  const needs = Array.from({ length: count }, (_, index) => ({ id: index + 1, assignmentId: 1, itemNameSnapshot: "Requested material", unitSnapshot: "piece", requestedQuantity: converted ? 10 : 5, usedQuantity: converted ? null : 3, issued: converted ? 1 : 5, returned: converted ? 0 : 1, available: 4, currentRound: 1, materialRound: 1 }));
  const insertNeed = memory.prepare("INSERT INTO ticket_team_material_needs VALUES(?,1)");
  const insertDelivery = memory.prepare("INSERT INTO ticket_team_delivery_links VALUES(?,?,?, ?, ?, ?,50,?,?)");
  const insertDocument = memory.prepare("INSERT INTO delivery_documents VALUES(?,?,?)");
  const insertLot = memory.prepare("INSERT INTO inventory_lots VALUES(?,?)");
  for (const need of needs) {
    insertNeed.run(need.id); insertDelivery.run(need.id, need.id, need.id, `DLV-${need.id}`, need.id, converted ? 1 : 5, converted ? 0 : null, converted ? 0 : 1);
    insertDocument.run(need.id, converted ? "box" : "piece", `Actual material ${need.id}`); insertLot.run(need.id, `LOT-${need.id}`);
  }
  const parents = [{ assignmentId: 1, ticketId: 7, teamId: 2, ticketNumber: "MT-7", title: "Ticket", stage: "waiting_material" }];
  const queries: Array<{ sql: string; params: any[] }> = [];
  let visible = true;
  const db = { execute: async (statement: any) => {
    const query = new MySqlDialect().sqlToQuery(statement); queries.push(query);
    if (query.sql.includes("SELECT a.id AS assignmentId")) return [visible ? parents : []];
    if (query.sql.includes("SELECT n.id,n.assignmentId")) return [needs];
    if (query.sql.includes("doc.unit AS documentUnit")) return [memory.prepare(query.sql).all(...query.params)];
    if (query.sql.includes("SELECT id,needId,issuedQuantity")) return [[{ id: 1, needId: 1, issuedQuantity: 1, returnedQuantity: 0, usedQuantity: 0 }]];
    if (query.sql.includes("FROM ticket_team_actions")) return [converted ? [{ assignmentId: 1, kind: "material_resolved", revision: 1, note: JSON.stringify({ approvedStockUnit: { needId: 1, unit: "piece", fromUnit: "box", factor: 10, priorIssued: 1, priorReturned: 0, deliveryIds: [1] } }) }] : []];
    if (query.sql.includes("FROM ticket_team_supply_links")) return [[]];
    throw Error(`Unexpected query: ${query.sql}`);
  } } as any;
  const repository = new SqlTicketTeamAssignmentRepository(async () => ({ db, tickets: {} as any }));
  return { repository, queries, close: () => memory.close(), hide: () => { visible = false; } };
}

beforeEach(() => Object.assign(view, { role: "senior_management", language: "en", rows: [], queryCalls: [] }));
describe("Senior ticket return details are bounded physical read projections", () => {
  it("executes the delivery projection SQL and preserves exact source quantities, units and recipient", async () => {
    const f = fixture();
    try {
      const rows = await f.repository.queue(actor, { materialsOnly: true });
      expect(rows[0].materialNeeds?.[0].returnDeliveries).toEqual([{ id: 1, deliveryNumber: "DLV-1", lotId: 1, lotCode: "LOT-1", itemName: "Actual material 1", quantity: 5, unit: "piece", recipientId: 50, recipientName: "Actual recipient", usedQuantity: null, returnedQuantity: 1 }]);
      expect(JSON.stringify(rows)).not.toContain("FOREIGN-");
      expect(f.queries).toHaveLength(5);
      expect(f.queries.find(query => query.sql.includes("doc.unit AS documentUnit"))!.params).toEqual([1]);
    } finally { f.close(); }
  });
  it("uses distinct authorized need IDs in chunks of 500 without per-card reads", async () => {
    const f = fixture(1201);
    try {
      const rows = await f.repository.queue(actor, { materialsOnly: true });
      const batches = f.queries.filter(query => query.sql.includes("doc.unit AS documentUnit"));
      expect(batches.map(query => query.params.length)).toEqual([500, 500, 201]);
      expect(batches.flatMap(query => query.params)).toEqual(Array.from({ length: 1201 }, (_, index) => index + 1));
      expect(rows[0].materialNeeds).toHaveLength(1201); expect(f.queries).toHaveLength(7);
    } finally { f.close(); }
  });
  it("does not enrich warehouse payloads or reuse an earlier authorized queue on a consecutive call", async () => {
    const f = fixture();
    try {
      const rows = await f.repository.queue({ ...actor, role: "warehouse" }, { materialsOnly: true });
      expect(rows[0].materialNeeds?.[0]).not.toHaveProperty("returnDeliveries"); expect(f.queries).toHaveLength(4);
      f.hide(); f.queries.length = 0;
      expect(await f.repository.queue(actor, { materialsOnly: true })).toEqual([]);
      expect(f.queries).toHaveLength(1);
    } finally { f.close(); }
  });
  it("keeps pre-conversion physical delivery facts in boxes alongside the need in pieces", async () => {
    const f = fixture(1, true);
    try {
      const [ticket] = await f.repository.queue(actor, { materialsOnly: true });
      expect(ticket.materialNeeds?.[0]).toMatchObject({ unit: "piece", issuedQuantity: 10, returnDeliveries: [{ quantity: 1, unit: "box", usedQuantity: 0, returnedQuantity: 0 }] });
    } finally { f.close(); }
  });
  it.each(["ar", "en", "ur"])("renders return details in %s without mounting execution or a return form", async language => {
    const f = fixture();
    try {
      view.language = language; view.rows = await f.repository.queue(actor, { materialsOnly: true });
      const html = renderToStaticMarkup(<TicketWarehouseRequests section="returns" embedded />);
      for (const value of ["DLV-1", "LOT-1", "Actual recipient", "Actual material 1"]) expect(html).toContain(value);
      expect(html).toContain("<details"); expect(html).not.toContain("UNCHANGED-WAREHOUSE-EXECUTION");
      expect(html).not.toContain('type="number"'); expect(html).not.toContain("Confirm physical return");
      expect(view.queryCalls).toHaveLength(1);
      view.role = "warehouse";
      const warehouse = renderToStaticMarkup(<TicketWarehouseRequests section="returns" embedded />);
      expect(warehouse).toContain("UNCHANGED-WAREHOUSE-EXECUTION"); expect(warehouse).not.toContain("Actual material 1");
    } finally { f.close(); }
  });
});
