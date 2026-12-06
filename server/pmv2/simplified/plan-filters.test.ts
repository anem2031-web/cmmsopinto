import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { router } from "../../_core/trpc";
import { createPmv2SimplifiedRouter } from "../../routers/pmv2/simplified";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const openDatabases: InstanceType<typeof DatabaseSync>[] = [];
afterEach(() => { for (const db of openDatabases.splice(0)) db.close(); });

function fixture() {
  const db = new DatabaseSync(":memory:");
  openDatabases.push(db);
  db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY,role TEXT,isActive INTEGER);
    CREATE TABLE sites(id INTEGER PRIMARY KEY,name TEXT,isActive INTEGER);
    CREATE TABLE sections(id INTEGER PRIMARY KEY,siteId INTEGER,name TEXT,isActive INTEGER);
    CREATE TABLE maintenance_teams(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE pmv2_unified_team_links(pmv2TeamId INTEGER PRIMARY KEY,maintenanceTeamId INTEGER);
    CREATE TABLE pmv2_programs(id INTEGER PRIMARY KEY,title TEXT,teamId INTEGER,checklistId INTEGER);
    CREATE TABLE pmv2_simplified_plans(programId INTEGER PRIMARY KEY,siteId INTEGER,sectionId INTEGER,state TEXT);
    CREATE TABLE pmv2_simplified_plan_revisions(planId INTEGER,programId INTEGER,revisionNumber INTEGER);
    CREATE TABLE entity_translations(id INTEGER PRIMARY KEY,entityType TEXT,entityId INTEGER,fieldName TEXT,languageCode TEXT,translatedText TEXT,translationStatus TEXT);
    INSERT INTO users VALUES(7,'owner',1);
    INSERT INTO sites VALUES(1,'المطاعم',1),(2,'الحديقة',1),(3,'بلا مهام',1);
    INSERT INTO sections VALUES(11,1,'فودوزو',1),(12,1,'البيتزاليا',1),(21,2,'البوابة',1),(22,2,'قسم محذوف',1),(31,3,'بلا مهام',1);
    INSERT INTO maintenance_teams VALUES(3,'فريق السباكة');
    INSERT INTO pmv2_unified_team_links VALUES(100,3),(200,999);
  `);
  const dialect = new MySqlDialect();
  const queries: { sql: string; params: unknown[] }[] = [];
  const database = {
    async execute(statement: Parameters<MySqlDialect["sqlToQuery"]>[0]) {
      const query = dialect.sqlToQuery(statement);
      queries.push({ sql: query.sql, params: query.params });
      // Preserve the production TiDB restriction in this isolated SQL fixture.
      if (/\bON\s+\w+\.\w+\s*=\s*COALESCE\s*\(\s*\(\s*SELECT\b/i.test(query.sql)) {
        throw new Error("TiDB: ON condition does not support scalar subqueries");
      }
      return [db.prepare(query.sql).all(...query.params as any[])];
    },
    async transaction<T>(work: (tx: any) => Promise<T>) { return work(database); },
  };
  const api = router({ pmv2: router({ simplified: createPmv2SimplifiedRouter({
    enabled: () => true, db: async () => database, service: {} as any,
  }) }) });
  const user = { id: 7, role: "owner", isActive: 1 };
  const caller = api.createCaller({ user, authenticatedUser: user } as any).pmv2.simplified;
  function add(id: number, siteId: number, sectionId: number, state = "active", teamId = 100) {
    db.prepare("INSERT INTO pmv2_programs VALUES(?,?,?,?)").run(id, `خطة ${id}`, teamId, id);
    db.prepare("INSERT INTO pmv2_simplified_plans VALUES(?,?,?,?)").run(id, siteId, sectionId, state);
  }
  return { db, queries, caller, add };
}

describe("simplified plan location and section filters", () => {
  it("refreshes linked options after plan creation, location changes and retirement", async () => {
    const f = fixture();
    const noOptions = { sites: [], sections: [] };
    expect((await f.caller.list()).filterOptions).toEqual(noOptions);

    f.add(1, 3, 31);
    // Even an empty cursor page must discover the newly linked references.
    const created = await f.caller.list({ beforeId: 1 });
    expect(created.items).toEqual([]);
    expect(created.filterOptions).toEqual({
      sites: [{ id: 3, name: "بلا مهام" }],
      sections: [{ id: 31, siteId: 3, name: "بلا مهام" }],
    });

    f.db.exec("UPDATE pmv2_simplified_plans SET siteId=2,sectionId=21 WHERE programId=1");
    const moved = await f.caller.list({ beforeId: 1 });
    expect(moved.items).toEqual([]);
    expect(moved.filterOptions).toEqual({
      sites: [{ id: 2, name: "الحديقة" }],
      sections: [{ id: 21, siteId: 2, name: "البوابة" }],
    });

    f.db.exec("UPDATE pmv2_simplified_plans SET state='retired' WHERE programId=1");
    expect((await f.caller.list()).filterOptions).toEqual(noOptions);
  });

  it("filters by site, section, both or neither while retaining states, ordering and saved translations", async () => {
    const f = fixture();
    f.add(1, 1, 11, "draft"); f.add(2, 1, 12, "paused"); f.add(3, 2, 21);
    f.db.exec("INSERT INTO entity_translations VALUES(1,'PMV2_PROGRAM',2,'title','en','Pizzalia inspection','completed'),(2,'PMV2_PROGRAM',2,'title','ur','معائنہ','approved')");
    const all = await f.caller.list();
    expect(all.items.map(x => [x.id, x.state])).toEqual([[3, "active"], [2, "paused"], [1, "draft"]]);
    expect((await f.caller.list({ siteId: 1 })).items.map(x => x.id)).toEqual([2, 1]);
    expect((await f.caller.list({ sectionId: 12 })).items).toMatchObject([{ id: 2, titleEn: "Pizzalia inspection", titleUr: "معائنہ" }]);
    expect((await f.caller.list({ siteId: 1, sectionId: 11 })).items.map(x => x.id)).toEqual([1]);
    expect((await f.caller.list({ siteId: 2, sectionId: 11 })).items).toEqual([]);
    expect((await f.caller.list({ siteId: 999 })).items).toEqual([]);
  });

  it("discovers options beyond the first 50 plans and applies filters before cursor pagination", async () => {
    const f = fixture();
    f.add(1, 2, 21);
    for (let id = 2; id <= 61; id++) f.add(id, 1, 11);
    const first = await f.caller.list();
    expect(first.items).toHaveLength(50);
    expect(first.nextId).toBe(12);
    expect(first.filterOptions.sites.map(x => x.id).sort()).toEqual([1, 2]);
    expect(first.filterOptions.sections.map(x => x.id).sort()).toEqual([11, 21]);
    const older = await f.caller.list({ beforeId: first.nextId! });
    expect(older.items.map(x => x.id)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(older.nextId).toBeNull();
    expect(older.filterOptions).toEqual(first.filterOptions);
    const filtered = await f.caller.list({ siteId: 2, sectionId: 21 });
    expect(filtered.items.map(x => x.id)).toEqual([1]);
    expect(filtered.filterOptions).toEqual(first.filterOptions);
    expect(filtered.nextId).toBeNull();
    expect((await f.caller.list({ siteId: 1, beforeId: 12 })).items.map(x => x.id)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  });

  it("deduplicates linked options, excludes retired and unrenderable plans and resolves the latest program revision", async () => {
    const f = fixture();
    f.add(1, 1, 11, "draft"); f.add(2, 1, 11, "paused");
    f.add(3, 2, 22, "retired"); f.add(4, 3, 31, "active", 200);
    f.add(5, 2, 21, "active", 999);
    f.db.exec("INSERT INTO pmv2_programs VALUES(1005,'الخطة الحالية',100,5); INSERT INTO pmv2_simplified_plan_revisions VALUES(5,1005,1)");
    // A later invalid revision must hide the old valid program from options as well.
    f.add(6, 3, 31);
    f.db.exec("INSERT INTO pmv2_programs VALUES(1006,'رابط مفقود',999,6); INSERT INTO pmv2_simplified_plan_revisions VALUES(6,1006,1)");
    const result = await f.caller.list();
    expect(result.items.map(x => x.id)).toEqual([5, 2, 1]);
    expect(result.filterOptions.sites.map(x => x.id).sort()).toEqual([1, 2]);
    expect(result.filterOptions.sections.map(x => x.id).sort()).toEqual([11, 21]);
    expect(result.filterOptions.sections.find(x => x.id === 21)).toEqual({ id: 21, siteId: 2, name: "البوابة" });
    // Existing plans remain discoverable even after a reference is made inactive.
    f.db.exec("UPDATE sites SET isActive=0 WHERE id=2; UPDATE sections SET isActive=0 WHERE id=21");
    expect((await f.caller.list()).filterOptions).toEqual(result.filterOptions);
  });

  it("keeps query count bounded for large and repeated-parent lists and does not write data", async () => {
    const f = fixture();
    f.add(1, 1, 11);
    await f.caller.list();
    expect(f.queries).toHaveLength(4);
    f.queries.length = 0;
    for (let id = 2; id <= 1001; id++) f.add(id, 1, 11);
    const result = await f.caller.list();
    expect(result.items).toHaveLength(50);
    expect(result.filterOptions).toEqual({ sites: [{ id: 1, name: "المطاعم" }], sections: [{ id: 11, siteId: 1, name: "فودوزو" }] });
    expect(f.queries).toHaveLength(4);
    expect(f.queries.find(q => q.sql.includes("entity_translations"))?.params).toHaveLength(50);
    for (const query of f.queries) expect(query.sql.trim()).toMatch(/^(SELECT|WITH)\b/i);
    f.queries.length = 0;
    const empty = await f.caller.list({ siteId: 999 });
    expect(empty.items).toEqual([]);
    expect(empty.filterOptions).toEqual(result.filterOptions);
    expect(f.queries).toHaveLength(3);
  });
});
