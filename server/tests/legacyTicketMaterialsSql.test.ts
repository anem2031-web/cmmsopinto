import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { SQLInputValue } from "node:sqlite";
import { getTableColumns, getTableName, type SQL } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  catalogItems, deliveryDocuments, inventory, inventoryLotBalances, inventoryLots, inventoryTransactions,
  pmv2MaterialPurchaseLinks, purchaseOrderItems, purchaseOrders, ticketItems, tickets, users,
  warehouseReceiptItems, warehouseReceipts, warehouses,
} from "../../drizzle/schema";
import { listLegacyTicketMaterials } from "../services/inventory/legacy-ticket-materials";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

// The final row is a complete but unauthorized sixth receipt.
const expected = [
  [1860297, "MT-2026-00381-01", 3600179, "PR-2026-0455", 3570460, 1500025, 240240, "LOT-2026-01249", 480157, 1],
  [1860333, "MT-2026-00401-01", 3600196, "PR-2026-0482", 3570492, 1290055, 60013, "LOT-2026-00613", 300009, 3],
  [1920017, "MT-2026-00441-01", 3660013, "PR-2026-60484", 3630031, 1440037, 30151, "LOT-2026-00580", 270107, 1],
  [2010069, "MT-2026-00551-01", 3750022, "PR-2026-150491", 3720080, 1200061, 90060, "LOT-2026-00688", 270078, 1],
  [2010094, "MT-2026-00565-01", 3750041, "PR-2026-150511", 3720123, 1290083, 90113, "LOT-2026-00741", 330079, 1],
  [999, "MT-2026-99999-01", 999, "PR-2026-9999", 999, 999, 999, "LOT-2026-99999", 999, 1],
] as const;

function fixture() {
  const memory = new DatabaseSync(":memory:");
  for (const table of [tickets, users, purchaseOrders, purchaseOrderItems, ticketItems, inventoryLots, catalogItems,
    warehouseReceiptItems, warehouseReceipts, warehouses, inventory, inventoryLotBalances,
    pmv2MaterialPurchaseLinks, inventoryTransactions, deliveryDocuments]) {
    const columns = Object.values(getTableColumns(table)).map(col => `\`${col.name}\``);
    memory.exec(`CREATE TABLE ${getTableName(table)} (${columns.join(",")})`);
  }
  for (const name of ["03_create_ticket_team_assignments", "06_create_ticket_team_supply_links"]) {
    const ddl = readFileSync(new URL(`../../docs/maintenance-team-tickets/sql/${name}.sql`, import.meta.url), "utf8");
    const [, table] = /CREATE TABLE (\w+)/.exec(ddl)!;
    const columns = Array.from(ddl.matchAll(/^\s*(\w+)\s+(?:INT|VARCHAR|TINYINT|ENUM|TIMESTAMP|TEXT)\b/gmi), match => match[1]);
    memory.exec(`CREATE TABLE ${table} (${columns.join(",")})`);
  }
  memory.function("GREATEST", { varargs: true }, (...args) => Math.max(...args.map(Number)));
  memory.function("LEAST", { varargs: true }, (...args) => Math.min(...args.map(Number)));
  memory.function("DATABASE", () => "main");
  memory.exec("ATTACH DATABASE ':memory:' AS information_schema; CREATE TABLE information_schema.TABLES (TABLE_SCHEMA,TABLE_NAME)");
  function insert(table: string, row: Record<string, SQLInputValue>) {
    memory.prepare(`INSERT INTO ${table} (${Object.keys(row).join(",")}) VALUES (${Object.keys(row).map(() => "?").join(",")})`)
      .run(...Object.values(row));
  }
  insert("warehouses", { id: 1, type: "main", isActive: 1 });
  // The legacy assignee can be inactive. The actual recipient is checked independently at issue time.
  insert("users", { id: 55, name: "الفني المسند", isActive: 0 });
  for (const [ticketId, ticketNumber, poId, poNumber, item, catalog, lot, lotCode, stock, qty] of expected) {
    insert("tickets", { id: ticketId, ticketNumber, status: "purchased", workflowModel: "sub_ticket",
      parentTicketId: 101, maintenancePath: "B", assignedToId: 55 });
    insert("ticket_items", { id: ticketId, ticketId, itemNumber: 1, status: "purchased", maintenancePath: "B", assignedToId: 55 });
    insert("purchase_orders", { id: poId, poNumber, ticketId, ticketItemId: null, status: "received" });
    insert("catalog_items", { id: catalog, nameAr: "صنف الكتالوج " + catalog });
    insert("purchase_order_items", { id: item, purchaseOrderId: poId, status: "delivered_to_warehouse",
      catalogItemId: catalog, quantity: qty, unit: item === 3570492 || item === 3720123 ? null : "قطعة",
      itemName: "صنف " + item });
    insert("warehouse_receipts", { id: item, purchaseOrderId: poId, status: "confirmed" });
    insert("warehouse_receipt_items", { id: item, receiptId: item, purchaseOrderItemId: item, catalogItemId: catalog,
      receivedQuantity: qty, inventoryId: stock });
    insert("inventory_lots", { id: lot, lotCode, trackingToken: "internal-" + lot, sourceType: "receipt",
      purchaseOrderId: poId, purchaseOrderItemId: item, catalogItemId: catalog, receiptId: item, receiptItemId: item,
      originalQuantity: qty, remainingQuantity: qty, conversionFactor: 1, issueUnit: "قطعة", issueUnitCost: 2.25 });
    insert("inventory", { id: stock, warehouseId: 1, linkedItemId: catalog, quantity: qty, isFrozen: 0, issueUnit: "قطعة" });
    insert("inventory_lot_balances", { lotId: lot, inventoryId: stock, quantity: qty });
  }
  const queries: string[] = [];
  const dialect = new MySqlDialect();
  const db = { execute: async (query: SQL) => {
    const { sql, params } = dialect.sqlToQuery(query);
    queries.push(sql);
    return [memory.prepare(sql.replace(/\bFOR UPDATE\b/g, "")).all(...params as SQLInputValue[]), []];
  } };
  return { db, memory, queries };
}

describe("five verified legacy ticket material issues", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(() => { f.memory.close(); });

  it("selects exactly the five tuples (seven pieces), using two read-only queries for all five", async () => {
    f.memory.exec("PRAGMA query_only=ON");
    const rows = await listLegacyTicketMaterials(f.db);
    expect(rows.map(row => [row.ticketId, row.ticketNumber, row.purchaseOrderId, row.poNumber,
      row.purchaseItemId, row.lotId, row.lotCode, row.inventoryId, row.quantity, row.unit]))
      .toEqual(expected.slice(0, 5).map(([ticketId, number, poId, po, item, , lot, code, stock, qty]) =>
        [ticketId, number, poId, po, item, lot, code, stock, qty, "قطعة"]));
    expect(rows.reduce((total, row) => total + row.quantity, 0)).toBe(7);
    expect(rows[0]).toMatchObject({ assignedTechnicianId: 55, assignedTechnicianName: "الفني المسند", issueUnitCost: 2.25 });
    expect(f.queries).toHaveLength(2);
    expect(f.queries.every(query => !query.includes("FOR UPDATE"))).toBe(true);
  });

  it("checks current tuple and conflicts under lock for one item; outside identifiers cause no scan", async () => {
    expect(await listLegacyTicketMaterials(f.db, 999, true)).toEqual([]);
    await expect(listLegacyTicketMaterials(f.db, undefined, true)).rejects.toThrow();
    expect(f.queries).toHaveLength(0);
    expect(await listLegacyTicketMaterials(f.db, 3570492, true)).toHaveLength(1);
    expect(f.queries[0]).toMatch(/ORDER BY i\.id FOR UPDATE$/);
    expect(f.queries[0].match(/NOT EXISTS/g)?.length).toBe(f.queries[0].match(/FOR UPDATE\)/g)?.length);
    f.memory.exec("INSERT INTO delivery_documents(poItemId) VALUES(3570492)");
    expect(await listLegacyTicketMaterials(f.db, 3570492, true)).toEqual([]);
  });

  it("allows a historical header-only purchase only when there is no conflicting work item", async () => {
    f.memory.exec("UPDATE ticket_items SET maintenancePath=NULL WHERE ticketId=1860333; UPDATE warehouse_receipt_items SET catalogItemId=NULL WHERE id=3570492");
    expect(await listLegacyTicketMaterials(f.db, 3570492)).toHaveLength(1);
    f.memory.exec("INSERT INTO ticket_items(id,ticketId) VALUES(18,1860333)");
    expect(await listLegacyTicketMaterials(f.db, 3570492)).toEqual([]);
    f.memory.exec("DELETE FROM ticket_items WHERE ticketId=1860333");
    expect((await listLegacyTicketMaterials(f.db, 3570492))[0]).toMatchObject({ ticketItemId: null, purchaseTicketItemId: null });
  });

  it("distinguishes a valid named purchase work item from a stale or wrongly linked one", async () => {
    f.memory.exec("UPDATE purchase_orders SET ticketItemId=1860333 WHERE id=3600196");
    expect((await listLegacyTicketMaterials(f.db, 3570492))[0]).toMatchObject({ ticketItemId: 1860333, purchaseTicketItemId: 1860333 });
    f.memory.exec("UPDATE ticket_items SET maintenancePath=NULL WHERE id=1860333");
    expect(await listLegacyTicketMaterials(f.db, 3570492)).toEqual([]);
    f.memory.exec("UPDATE ticket_items SET maintenancePath='B',status='received_warehouse' WHERE id=1860333");
    expect(await listLegacyTicketMaterials(f.db, 3570492)).toEqual([]);
  });

  it("ignores other lots on the same ticket and incoming movements for the selected receipt", async () => {
    f.memory.exec(`INSERT INTO delivery_documents(id,ticketId,inventoryId,lotId,poItemId) VALUES(77,1860333,300009,4,5);
      INSERT INTO inventory_transactions(id,ticketId,inventoryId,type,lotId,purchaseOrderItemId)
      VALUES(78,1860333,300009,'out',4,5),(79,1860333,300009,'in',60013,3570492)`);
    expect(await listLegacyTicketMaterials(f.db, 3570492)).toHaveLength(1);
  });

  it.each([
    ["open ticket", "UPDATE tickets SET status='closed' WHERE id=1860333"],
    ["assigned user", "UPDATE tickets SET assignedToId=NULL WHERE id=1860333"],
    ["sub-ticket", "UPDATE tickets SET workflowModel='legacy' WHERE id=1860333"],
    ["path", "UPDATE tickets SET maintenancePath='A' WHERE id=1860333"],
    ["ticket work item", "UPDATE purchase_orders SET ticketItemId=1860297 WHERE id=3600196"],
    ["open work item", "UPDATE ticket_items SET status='closed' WHERE id=1860333"],
    ["order identity", "UPDATE purchase_orders SET poNumber='PR-2026-0455' WHERE id=3600196"],
    ["order status", "UPDATE purchase_orders SET status='draft' WHERE id=3600196"],
    ["ticket identity", "UPDATE purchase_orders SET ticketId=1860297 WHERE id=3600196"],
    ["outside request", "UPDATE purchase_orders SET sourceRequestId=18 WHERE id=3600196"],
    ["item membership", "UPDATE purchase_order_items SET purchaseOrderId=3600179 WHERE id=3570492"],
    ["item status", "UPDATE purchase_order_items SET status='delivered_to_requester' WHERE id=3570492"],
    ["requested quantity", "UPDATE purchase_order_items SET quantity=4 WHERE id=3570492"],
    ["order unit", "UPDATE purchase_order_items SET unit='صندوق' WHERE id=3570492"],
    ["purchase catalog identity", "UPDATE purchase_order_items SET catalogItemId=NULL WHERE id=3570492"],
    ["repair in progress", "UPDATE ticket_items SET status='in_progress' WHERE id=1860333"],
    ["receipt header", "UPDATE warehouse_receipts SET purchaseOrderId=3600179 WHERE id=3570492"],
    ["receipt decision", "UPDATE warehouse_receipts SET status='draft' WHERE id=3570492"],
    ["receipt line", "UPDATE warehouse_receipt_items SET purchaseOrderItemId=3570460 WHERE id=3570492"],
    ["normalized receipt quantity", "UPDATE warehouse_receipt_items SET receivedQuantity=2 WHERE id=3570492"],
    ["receipt catalog", "UPDATE warehouse_receipt_items SET catalogItemId=9 WHERE id=3570492"],
    ["receipt lot origin", "UPDATE inventory_lots SET receiptItemId=3570460 WHERE id=60013"],
    ["lot identity", "UPDATE inventory_lots SET lotCode='LOT-2026-01249' WHERE id=60013"],
    ["lot source", "UPDATE inventory_lots SET sourceType='opening_balance' WHERE id=60013"],
    ["lot on hand", "UPDATE inventory_lots SET remainingQuantity=2 WHERE id=60013"],
    ["missing token", "UPDATE inventory_lots SET trackingToken='' WHERE id=60013"],
    ["issue unit", "UPDATE inventory_lots SET issueUnit='علبة' WHERE id=60013"],
    ["other inventory", "UPDATE warehouse_receipt_items SET inventoryId=480157 WHERE id=3570492"],
    ["other warehouse", "UPDATE inventory SET warehouseId=2 WHERE id=300009"],
    ["catalog identity", "UPDATE inventory SET linkedItemId=16 WHERE id=300009"],
    ["frozen inventory", "UPDATE inventory SET isFrozen=1 WHERE id=300009"],
    ["aggregate stock", "UPDATE inventory SET quantity=2 WHERE id=300009"],
    ["lot balance", "UPDATE inventory_lot_balances SET quantity=2 WHERE lotId=60013"],
    ["specification hold", "UPDATE inventory_lots SET specificationStatus='pending' WHERE id=60013"],
    ["partial hold", "UPDATE inventory_lots SET specificationStatus='partial',specificationRejectedRemainingQuantity=1 WHERE id=60013"],
    ["team assignment", "INSERT INTO ticket_team_assignments(id,ticketId) VALUES(7,1860333)"],
    ["team purchase", "INSERT INTO ticket_team_supply_links(id,sourceKind,sourceId) VALUES(7,'purchase',3570492)"],
    ["PMV2 purchase", "INSERT INTO pmv2_material_purchase_links(id,purchaseOrderItemId) VALUES(7,3570492)"],
    ["DLV by item", "INSERT INTO delivery_documents(id,poItemId) VALUES(7,3570492)"],
    ["DLV by lot", "INSERT INTO delivery_documents(id,lotId) VALUES(7,60013)"],
    ["outgoing lot", "INSERT INTO inventory_transactions(id,type,lotId) VALUES(7,'out',60013)"],
    ["outgoing item", "INSERT INTO inventory_transactions(id,type,purchaseOrderItemId) VALUES(7,'out',3570492)"],
  ])("revalidates %s independently on each read", async (_reason, change) => {
    f.memory.exec(change);
    expect(await listLegacyTicketMaterials(f.db, 3570492, true)).toEqual([]);
    expect((await listLegacyTicketMaterials(f.db)).map(row => row.purchaseItemId)).toEqual([3570460, 3630031, 3720080, 3720123]);
  });

  it("propagates inability to verify evidence", async () => {
    f.memory.exec("DROP TABLE pmv2_material_purchase_links");
    await expect(listLegacyTicketMaterials(f.db)).rejects.toThrow();
  });
});
