import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { SQLInputValue } from "node:sqlite";
import { getTableColumns, getTableName, type SQL } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { drizzle } from "drizzle-orm/mysql-proxy";
import { expect, it, vi } from "vitest";
import {
  attachments, auditLogs, inspectionResults, ticketConfirmations, ticketDepartments,
  ticketItems, ticketStatusHistory, ticketTaskAssignees, ticketTasks, tickets, users,
} from "../../drizzle/schema";
import { getAchievementTicketJourney, listAchievementTickets } from "../services/achievement/ticketJourney";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const { getDb } = vi.hoisted(() => ({ getDb: vi.fn() }));
vi.mock("../_core/db/client", () => ({ getDb }));
vi.mock("../_core/db", () => ({}));

it("executes the ticket search, access scope and chronological evidence queries against physical column names", async () => {
  const memory = new DatabaseSync(":memory:");
  try {
    const createTable = (name: string, columns: string[]) => {
      memory.exec(`CREATE TABLE ${name} (${columns.map(column => '`' + column + '`').join(",")})`);
    };
    for (const table of [tickets, users, ticketItems, ticketDepartments, ticketTasks, ticketTaskAssignees,
      ticketStatusHistory, ticketConfirmations, inspectionResults, attachments, auditLogs]) {
      createTable(getTableName(table), Object.values(getTableColumns(table)).map(column => column.name));
    }
    // These three tables are maintained in manual DDL, outside the main Drizzle schema.
    for (const file of ["01_create_maintenance_teams", "03_create_ticket_team_assignments", "04_create_ticket_team_actions"]) {
      const ddl = readFileSync(new URL(`../../docs/maintenance-team-tickets/sql/${file}.sql`, import.meta.url), "utf8");
      const [, table] = /CREATE TABLE (\w+)/.exec(ddl)!;
      const columns = [...ddl.matchAll(/^\s*(\w+)\s+(?:INT|VARCHAR|TINYINT|ENUM|TIMESTAMP|TEXT)\b/gmi)];
      createTable(table, columns.map(match => match[1]));
    }
    memory.function("DATABASE", () => "main");
    memory.function("UNIX_TIMESTAMP", value => value === null ? null : Date.parse(String(value)) / 1000);
    memory.exec(`
      ATTACH DATABASE ':memory:' AS information_schema;
      CREATE TABLE information_schema.TABLES (TABLE_NAME, TABLE_SCHEMA);
      INSERT INTO information_schema.TABLES SELECT name,'main' FROM main.sqlite_schema WHERE type='table';
      INSERT INTO users (id,name,username) VALUES (1,'المبلّغ','REPORTER'),(2,'مدير التنفيذ','MANAGER'),(3,'فني الصيانة','TECH');
      INSERT INTO tickets (id,parentTicketId,workflowModel,ticketNumber,title,reportedById,status,createdAt) VALUES
        (10,NULL,'department_tasks','MT-10','Pump fault',1,'department_planning','2026-12-01T05:00:00Z'),
        (11,10,'sub_ticket','MT-10-01','مهمة فحص',1,'under_inspection','2026-12-01T06:00:00Z'),
        (20,NULL,'legacy','MT-20','عطل إنارة',1,'new','2026-12-01T07:00:00Z');
      UPDATE tickets SET title_ar='عطل مضخة',description_ar='توقف محرك المضخة',priority='critical' WHERE id=10;
      INSERT INTO audit_logs (id,entityType,entityId,userId,action,newValues,createdAt)
        VALUES (1,'ticket',10,2,'handover_it_ticket','{"from":2,"to":3,"reason":"تسليم المناوبة"}','2026-12-01T05:10:00Z');
      INSERT INTO ticket_departments (id,ticketId,department,responsibleManagerId,routedById,routedAt)
        VALUES (1,10,'maintenance_report_department_general',2,2,'2026-12-01T05:15:00Z');
      INSERT INTO ticket_tasks (id,ticketId,taskNumber,title,createdById,createdAt,status,convertedTicketId)
        VALUES (51,10,1,'فحص المضخة',2,'2026-12-01T05:25:00Z','converted',11);
      INSERT INTO ticket_items (id,ticketId,itemNumber) VALUES (101,11,1),(201,20,1);
      INSERT INTO maintenance_teams (id,name) VALUES (30,'فريق المضخات');
      INSERT INTO ticket_team_assignments (id,ticketId,ticketItemId,teamId,assignedById,stage,createdAt) VALUES
        (31,11,101,30,2,'awaiting_review','2026-12-01T06:00:00Z'),
        (32,11,201,30,2,'closed','2026-12-01T06:00:00Z');
      INSERT INTO ticket_team_actions (id,assignmentId,revision,kind,actorId,note,createdAt) VALUES
        (41,31,1,'fixed',3,'تغيير صمام المضخة','2026-12-01T06:30:00Z'),
        (42,32,1,'fixed',3,'ملاحظة تخص بلاغًا آخر','2026-12-01T06:35:00Z');
      PRAGMA query_only = ON;
    `);
    const dialect = new MySqlDialect();
    const orm = drizzle(async (text, params) => {
      const statement = memory.prepare(text);
      statement.setReturnArrays(true);
      return { rows: statement.all(...params) };
    });
    const db = {
      select: orm.select.bind(orm),
      execute: async (query: SQL) => {
        const { sql, params } = dialect.sqlToQuery(query);
        return [memory.prepare(sql).all(...params as SQLInputValue[]), []];
      },
    };
    const transaction = vi.fn(async (read: (tx: typeof db) => Promise<unknown>) => {
      memory.exec("BEGIN");
      try { return await read(db); } finally { memory.exec("ROLLBACK"); }
    });
    getDb.mockResolvedValue({ ...db, transaction });
    const owner = { id: 1, role: "owner" };
    for (const search of ["عطل مضخة", "Pump", "MT-10", "MT-10-01"]) {
      const page = await listAchievementTickets({ search }, owner);
      expect(page.items.map(row => row.id)).toEqual([10]);
    }
    expect((await listAchievementTickets({ beforeId: 10 }, owner)).items).toEqual([]);
    await expect(getAchievementTicketJourney(11, owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const result = await getAchievementTicketJourney(10, owner);
    expect(result.ticket.title).toBe("عطل مضخة");
    expect(result.description).toBe("توقف محرك المضخة");
    expect(result.statusLabel).toContain("البلاغات الفرعية");
    expect(result.statusNote).toContain("فريق المضخات");
    expect(result.events).toContainEqual(expect.objectContaining({ ticketNumber: "MT-10", title: "الفرز والتوجيه", username: "MANAGER" }));
    expect(result.events).toContainEqual(expect.objectContaining({ title: "تسليم متابعة البلاغ", username: "MANAGER", detail: expect.stringContaining("تسليم المناوبة") }));
    const repairs = result.events.filter(event => event.title === "تسجيل الإصلاح");
    expect(repairs).toEqual([expect.objectContaining({ ticketNumber: "MT-10-01", username: "TECH",
      actorName: "فني الصيانة", detail: "فريق المضخات · تغيير صمام المضخة", at: "2026-12-01T06:30:00.000Z" })]);
    expect(transaction).toHaveBeenCalledTimes(2);
  } finally {
    memory.close();
  }
});
