import { beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { assembleJourney, getAchievementTicketJourney, listAchievementTickets } from "../services/achievement/ticketJourney";

const mock = vi.hoisted(() => ({ execute: vi.fn(), scope: vi.fn(), transaction: vi.fn() }));
vi.mock("../_core/db/client", () => ({ getDb: async () => ({ execute: mock.execute, transaction: mock.transaction }) }));
vi.mock("../_core/db", () => ({}));
vi.mock("../_core/db/ticket-read-scope", () => ({ loadTicketReadScope: mock.scope }));
const base = 1700000000;
type Ticket = Parameters<typeof assembleJourney>[0];
type Evidence = Parameters<typeof assembleJourney>[2];
function ticket(id: number, from: number, until: number | null, status = until === null ? "under_inspection" : "closed"): Ticket {
  return { id, parentTicketId: id === 1 ? null : 1, ticketNumber: "MT-" + id, title: "صيانة الموقع",
    description: "فحص الإنارة", status, priority:"critical", created: base+from, closed: until === null ? null : base+until,
    reportedById: 1, sourceTaskId: id === 1 ? null : id, routed: null, routedBy: null, routingNote: null, department: null, manager: null };
}
function evidence(): Evidence {
  return { history: [], departments: [], tasks: [], assignees: [], assignments: [], actions: [], inspections: [],
    attachments: [], itemResults: [], audits: [], confirmations: [], teamTablesAvailable: true };
}
const people = ["مبلّغ","مدير","فني","مراجع"].map((name,index) => ({ id:index+1, name, username:"user"+(index+1) }));
const clock = (s: number) => new Date((base+s)*1000);
const owner = { id: 1, role:"owner" };

describe("family timeline", () => {
  it("keeps result, visit end, team approval and both real closures, without counting parallel child lifetimes twice", () => {
    const e = evidence(), root = ticket(1,0,800), a = ticket(2,30,780), b = ticket(3,200,600);
    e.departments.push({ id:1,ticketId:1,department:"maintenance_report_department_general",manager:2,actor:1,at:base+10,note:"الصيانة",claimed:null,claimant:null });
    e.tasks.push({ id:2,ticketId:1,number:1,name:"إنارة",description:"إصلاح المصباح",actor:2,at:base+20,status:"completed",convertedTicketId:2 });
    e.assignments.push({ id:11,ticketId:2,name:"فريق الكهرباء",actor:2,at:base+30,stage:"closed" });
    const action = (id: number, t: number, kind: string, actor: number, note: string) =>
      e.actions.push({ id,ticketId:2,assignmentId:11,actor,at:base+t,kind,note,revision:id });
    action(1,30,"execution_protocol",2,'{"version":1,"inspectionMinutes":25}');
    action(2,40,"execution_started",3,'{"version":1,"visitKey":"v"}');
    action(3,55,"fixed",3,"استُبدل المصباح");
    action(4,61,"visit_ended",3,'{"version":1,"visitKey":"v"}');
    action(5,750,"approve_result",4,"تم التحقق");
    e.history.push(
      {id:1,ticketId:1,previous:null,status:"pending_triage",actor:1,at:base,note:null},
      {id:2,ticketId:1,previous:"pending_triage",status:"department_planning",actor:1,at:base+11,note:"تم اعتماد 1 جهة وبدء مرحلة تحليل المهام"},
      {id:3,ticketId:2,previous:null,status:"under_inspection",actor:2,at:base+30,note:"إسناد الفريق"},
      {id:4,ticketId:2,previous:null,status:"ready_for_closure",actor:4,at:base+750,note:"اعتماد تنفيذ الفريق: تم التحقق"},
      {id:5,ticketId:2,previous:"ready_for_closure",status:"closed",actor:4,at:base+781,note:"أغلق الفرع"},
      {id:6,ticketId:1,previous:"department_planning",status:"closed",actor:2,at:base+801,note:"أغلق الرئيسي"});
    e.confirmations.push({ id:4,ticketId:2,actor:1,at:base+9999,note:"تم الاستلام" });
    const result = assembleJourney(root,[a,b],e,people,clock(10000));
    expect(result.events.filter(v => v.ticketNumber === "MT-2").map(v => v.title)).toEqual([
      "الإسناد إلى فريق الكهرباء","بدء التنفيذ","تسجيل الإصلاح","إنهاء الزيارة","اعتماد نتيجة الفريق","إغلاق التذكرة الفرعية","تأكيد مقدم البلاغ"]);
    expect(result.events.find(v => v.title === "تسجيل الإصلاح")).toMatchObject({ actorName:"فني",username:"user3",detail:"فريق الكهرباء · استُبدل المصباح" });
    expect(result.events.find(v => v.title.includes("الإسناد"))?.detail).toContain("25 دقيقة");
    expect(result.events.find(v => v.title === "إغلاق البلاغ الرئيسي")).toMatchObject({ actorName:"مدير",at:clock(800).toISOString() });
    expect(result.events.find(v => v.ticketNumber === "MT-3")?.actorName).toBeNull();
    expect(result.longestWait).toEqual({ticketNumber:"MT-2",from:"إنهاء الزيارة",to:"اعتماد نتيجة الفريق",durationMs:689000});
    expect(result.closedAt).toBe(clock(800).toISOString());
  });

  it("shows ongoing team review and unpromoted tasks, with an independently aging open interval", () => {
    const e = evidence(), root = ticket(1,0,null,"department_planning"), child = ticket(2,20,null);
    e.assignments.push({id:1,ticketId:2,name:"فريق الإنارة",actor:2,manager:4,at:base+20,stage:"awaiting_review"});
    e.actions.push({id:1,ticketId:2,assignmentId:1,actor:3,at:base+60,kind:"fixed",note:"أنجز الإصلاح",revision:1});
    e.tasks.push({id:3,ticketId:1,number:2,name:"بوابة",description:null,actor:2,at:base+80,status:"pending_assignment",convertedTicketId:null});
    const result = assembleJourney(root,[child],e,people,clock(500));
    expect(result.statusNote).toContain("بانتظار المسؤول");
    expect(result.statusNote).toContain("مهام لم تتحول إلى بلاغ فرعي: 1");
    expect(result.longestWait).toMatchObject({ticketNumber:"MT-2",from:"تسجيل الإصلاح",durationMs:440000});
    expect(result.currentStages).toContainEqual({ticketNumber:"MT-2",action:"بانتظار اعتماد نتيجة الفريق",responsible:"مراجع",since:clock(60).toISOString(),elapsedMs:440000});
    expect(result.currentStages).toContainEqual(expect.objectContaining({ticketNumber:"MT-1",action:"بانتظار إسناد المهمة"}));
    expect(result.closedAt).toBeNull();
  });

  it("does not mistake an item closure for ticket closure, invent an actor or accrue a terminal ticket without close time", () => {
    const root = ticket(1,0,null,"closed"), e = evidence();
    e.history.push({id:1,ticketId:1,previous:"ready_for_closure",status:"closed",actor:2,at:base+40,note:"بند 1 — تم اعتماد الإغلاق"});
    const result = assembleJourney(root,[],e,[],clock(900));
    expect(result.isClosed).toBe(true);
    expect(result.closedAt).toBeNull();
    expect(result.events.map(v => v.title)).toEqual(["إنشاء البلاغ","اعتماد إغلاق البند 1"]);
    expect(result.events[1].username).toBeNull();
    expect(result.longestWait?.durationMs).toBe(40000);
  });

  it("retains the recorded child creator independently of the inherited reporter; tie ordering is deterministic", () => {
    const root = ticket(1,0,null), child = ticket(2,20,null), e = evidence();
    e.history.push({id:1,ticketId:2,previous:null,status:"under_inspection",actor:2,at:base+20,note:"تم إنشاء البلاغ الفرعي من المهمة"});
    const result = assembleJourney(root,[child],e,people,clock(40));
    expect(result.events.find(v => v.title === "إنشاء التذكرة الفرعية")).toMatchObject({actorName:"مدير",username:"user2"});
  });

  it("distinguishes a draft, present item note and ticket-wide attachment count from specific historical actions", () => {
    const e = evidence();
    e.attachments.push({ticketId:1,count:2});
    e.itemResults.push({ticketId:1,itemNumber:1,note:"النتيجة الحالية"});
    e.inspections.push({id:7,ticketId:1,recorder:2,performer:3,at:base+10,submitted:null,status:"maintenance_inspection_result_draft",
      approved:null,approver:null,returned:null,reviewer:null,reason:null,note:"مبدئي"});
    e.history.push({id:1,ticketId:1,previous:"in_progress",status:"repaired",actor:4,at:base+20,note:null});
    const r = assembleJourney(ticket(1,0,null),[],e,people,clock(30));
    expect(r.events[0].detail).toContain("المرفقات المسجلة للبلاغ: 2");
    expect(r.events[0].detail).toContain("أولوية البلاغ المسجلة");
    expect(r.events.find(v => v.title === "حفظ مسودة الفحص")).toMatchObject({actorName:"مدير",detail:expect.stringContaining("فني")});
    expect(r.events.find(v => v.title === "تم الإصلاح")?.detail).toBeNull();
    expect(r.statusNote).toContain("ملاحظة الإصلاح المسجلة: النتيجة الحالية");
  });

  it("keeps an earlier confirmation on the timeline after reopening without using it to confirm the next closure", () => {
    const e = evidence();
    e.confirmations.push({id:1,ticketId:1,actor:1,at:base+10,note:"تأكيد قديم"});
    e.history.push({id:1,ticketId:1,previous:"requester_confirmed",status:"in_progress",actor:2,at:base+20,note:null});
    const r = assembleJourney(ticket(1,0,100),[],e,people,clock(130));
    expect(r.events.some(v => v.title === "تأكيد مقدم البلاغ")).toBe(true);
    expect(r.statusNote).toContain("بانتظار تأكيد مقدم البلاغ");
    expect(r.currentStages).toEqual([{ticketNumber:"MT-1",action:"بانتظار تأكيد مقدم البلاغ إتمام الإصلاح",responsible:"مبلّغ",since:clock(100).toISOString(),elapsedMs:30000}]);
  });

  it("shows parallel assignments independently and times an active visit from its start", () => {
    const e = evidence(), root = ticket(1,0,null), a=ticket(2,15,null), b=ticket(3,40,null);
    e.assignments.push({id:98,ticketId:2,name:"فريق الكهرباء",actor:1,manager:4,stage:"action_required",at:base+15},
      {id:99,ticketId:3,name:"فريق السباكة",actor:2,manager:4,stage:"action_required",at:base+40});
    e.actions.push({id:10,ticketId:2,assignmentId:98,actor:3,kind:"execution_started",note:null,at:base+60,revision:1},
      {id:11,ticketId:2,assignmentId:98,actor:1,kind:"execution_joined",note:null,at:base+75,revision:2});
    expect(assembleJourney(root,[a,b],e,people,clock(100)).currentStages).toEqual([
      {ticketNumber:"MT-2",action:"بانتظار تسجيل نتيجة التنفيذ",responsible:"فني",since:clock(60).toISOString(),elapsedMs:40000},
      {ticketNumber:"MT-3",action:"بانتظار بدء تنفيذ الفريق",responsible:"فريق السباكة",since:clock(40).toISOString(),elapsedMs:60000},
    ]);
  });

  it("uses the latest child's real closure to start parent closure, and stops waiting after confirmation", () => {
    const root=ticket(1,0,null,"department_planning"), e=evidence();
    root.manager=2;
    const children=[ticket(2,10,205),ticket(3,20,180)];
    expect(assembleJourney(root,children,e,people,clock(250)).currentStages).toEqual([{
      ticketNumber:"MT-1",action:"بانتظار إغلاق البلاغ الرئيسي",responsible:"مدير",since:clock(205).toISOString(),elapsedMs:45000,
    }]);
    root.closed=base+240; root.status="requester_confirmed";
    expect(assembleJourney(root,children,e,people,clock(500)).currentStages).toEqual([{
      ticketNumber:"MT-1",action:"تم تأكيد إتمام العمل",responsible:null,since:null,elapsedMs:null,
    }]);
  });

  it("ranks intervals after accounting for Friday and includes recorded writes that do not change stages", () => {
    const seconds=(date:string)=>Date.parse(date)/1000;
    const root=ticket(1,0,null,"pending_triage"), child=ticket(2,0,null,"in_progress"), e=evidence();
    root.created=seconds("2026-12-03T09:00:00+03:00");
    child.created=seconds("2026-12-05T03:00:00+03:00");
    const earlier=seconds("2026-12-03T22:00:00+03:00");
    e.history.push({id:1,ticketId:1,previous:"new",status:"pending_triage",actor:1,at:root.created,note:null},
      {id:2,ticketId:1,previous:"pending_triage",status:"under_inspection",actor:2,at:earlier,note:null});
    const now=new Date("2026-12-05T04:00:00+03:00");
    expect(assembleJourney(root,[child],e,people,now).longestWait?.durationMs).toBe(13*3600000);
    // Coalesced/non-transition Friday writes also activate the root's calendar day.
    e.additionalActions=[{ticketId:1,at:seconds("2026-12-04T21:30:00+03:00")}];
    expect(assembleJourney(root,[child],e,people,now).longestWait?.durationMs).toBe(29*3600000);
  });

  it("identifies the manager performing an IT handover separately from the recipient", () => {
    const e = evidence();
    e.departments.push({id:1,ticketId:1,manager:2,department:"maintenance_report_department_it",actor:1,at:base+10,note:null,claimed:base+40,claimant:3});
    e.audits.push({ticketId:1,action:"claim_it_ticket",actor:4,at:base+20,valuesJson:{claimedById:4}},
      {ticketId:1,action:"handover_it_ticket",actor:2,at:base+40,valuesJson:{from:4,to:3,reason:"تسليم المناوبة"}});
    const r = assembleJourney(ticket(1,0,null),[],e,people,clock(50));
    expect(r.events.find(v => v.title === "تسليم متابعة البلاغ")).toMatchObject({actorName:"مدير",username:"user2",detail:expect.stringContaining("@user3")});
    expect(r.events.filter(v => v.at === clock(40).toISOString())).toHaveLength(1);
  });
});

describe("read-only ticket lookup", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.scope.mockImplementation(async (_actor,ids) => ({tickets:new Map(ids.map((id: number) => [id,{ id,reportedById:1,assignedToId:null }])),source:{}}));
    mock.transaction.mockImplementation(async cb => cb({ execute:mock.execute }));
  });
  it("limits the SQL list before any enrichment, returns root records only and checks the whole page in one scope", async () => {
    const dialect = new MySqlDialect();
    mock.execute.mockImplementation(async q => {
      const {sql,params} = dialect.sqlToQuery(q);
      if (sql.includes("ORDER BY t.id DESC LIMIT 51")) {
        expect(sql).toContain("t.parentTicketId IS NULL");
        expect(sql).toContain("c.parentTicketId=t.id");
        expect(params).toContain(1001);
        expect(params).toContain("%-01%");
        return [Array.from({length:51},(_,i) => ({...ticket(1000-i,0,null,"pending_triage"),parentTicketId:null})),[]];
      }
      expect(sql.trim()).toMatch(/^SELECT/);
      expect(params).not.toContain(950); // Sentinel row beyond the current page.
      expect(sql).not.toContain("COUNT(*) AS count FROM attachments");
      return [[],[]];
    });
    const page = await listAchievementTickets({search:"-01",beforeId:1001},owner);
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).toBe(951);
    expect(mock.scope.mock.calls[0][1]).toHaveLength(50);
    expect(new Set(mock.execute.mock.calls.map(([statement]) => dialect.sqlToQuery(statement).sql)).size).toBe(mock.execute.mock.calls.length);
    expect(mock.execute.mock.calls.length).toBeLessThan(22);
    expect(page.items[0].currentStages[0].action).toBe("بانتظار الفرز والتصنيف");
  });
  it("rejects an absent parent or stale member before reading historical evidence", async () => {
    mock.execute.mockResolvedValueOnce([[],[]]);
    await expect(getAchievementTicketJourney(4,owner)).rejects.toMatchObject({code:"NOT_FOUND"});
    mock.execute.mockResolvedValueOnce([[ticket(1,0,null)],[]]).mockResolvedValueOnce([[ticket(2,5,null)],[]]);
    mock.scope.mockResolvedValueOnce({tickets:new Map([[1,{ id:1,reportedById:1 }]]),source:{}});
    await expect(getAchievementTicketJourney(1,owner)).rejects.toMatchObject({code:"NOT_FOUND"});
    expect(mock.execute).toHaveBeenCalledTimes(3);
    expect(mock.transaction).toHaveBeenCalledTimes(2);
  });

  it("propagates partial team schema failure and performs only bounded SELECTs within one read snapshot", async () => {
    const dialect = new MySqlDialect();
    mock.execute.mockImplementation(async q => {
      const {sql} = dialect.sqlToQuery(q);
      expect(sql.trim().startsWith("SELECT")).toBe(true);
      if (sql.includes("t.id=? AND")) return [[ticket(1,0,null)],[]];
      if (sql.includes("information_schema.TABLES")) return [[{name:"ticket_team_actions"}],[]];
      return [[],[]];
    });
    await expect(getAchievementTicketJourney(1,owner)).rejects.toThrow("تعذرت قراءة سجل الفرق كاملًا");
    expect(mock.transaction).toHaveBeenCalledTimes(1);
  });
});
