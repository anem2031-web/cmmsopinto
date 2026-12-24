import { beforeEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { lineWithVat, purchaseLineTotals, purchaseReceiptError, purchaseReceiptReview, roundItemVat, suggestedInvoiceAmounts } from "../../shared/purchase-receipt-totals";
import { router } from "../routers/_shared/procedures";

const f = vi.hoisted(() => ({
  orders: [] as any[], items: [] as any[], receipts: [] as any[], lines: [] as any[],
  lots: [] as any[], movements: [] as any[], inventory: [] as any[], reads: [] as any[],
  suppliers: [] as any[], failVatRead: false,
  failLot: false, changeAtLock: false, lotsEnabled: true, tx: null as any,
}));
// No environment, connection pool, OCR, network or live DB is loaded.
vi.mock("../_core/db/client", () => ({ getDb: async () => { throw Error("live database forbidden"); } }));
vi.mock("../_core/llm", () => ({ invokeLLM: vi.fn() }));
vi.mock("../_core/ai-response-cache", () => ({ withAiResponseCache: vi.fn() }));
vi.mock("../services/ocr/invoiceOcr.service", () => ({ analyzeInvoiceFromUrl: vi.fn(), analyzeInvoiceFromBase64: vi.fn() }));
vi.mock("../_core/catalog-unit-governance", () => ({ getActiveCatalogUnitCanonicalName: async (unit: string) => unit }));
vi.mock("../_core/inventory-lots", () => ({
  isInventoryLotsEnabled: () => f.lotsEnabled,
  createReceiptInventoryLot: async (data: any) => {
    if (f.failLot && f.lots.length === 1) throw Error("second lot failed");
    f.lots.push(data);
    return { lotId: f.lots.length, lotCode: `LOT-${f.lots.length}`, trackingToken: `TOKEN-${f.lots.length}` };
  },
}));
vi.mock("../_core/db", () => ({
  getDb: async () => f.tx,
  getPurchaseOrderById: async (id: number) => f.orders.find(order => order.id === id),
  getPOItems: async (id: number) => f.items.filter(item => item.purchaseOrderId === id),
  checkDuplicateInvoice: async () => f.receipts.length ? f.receipts[0] : null,
  withTransaction: async (work: any) => {
    const before = structuredClone({ orders:f.orders,items:f.items,receipts:f.receipts,lines:f.lines,lots:f.lots,movements:f.movements,inventory:f.inventory });
    try { return await work(f.tx); } catch (error) { Object.assign(f, before); throw error; }
  },
  getNextReceiptNumber: async () => "RCV-TEST-1",
  createWarehouseReceiptV2: async (data: any) => { f.receipts.push({ ...data, id: 1 }); return 1; },
  createWarehouseReceiptItem: async (data: any) => { f.lines.push(data); return f.lines.length; },
  getInventoryMatchesByCatalogItemAndWarehouse: async () => [],
  getNextInventoryCode: async () => `INV-${f.inventory.length + 1}`,
  createInventoryItemV2: async (data: any) => { const id=f.inventory.length+1; f.inventory.push({...data,id}); return id; },
  addInventoryTransactionV2: async (data: any) => { f.movements.push(data); },
  updatePOItem: async (id: number, data: any) => { Object.assign(f.items.find(item => item.id === id), data); },
  updatePurchaseOrder: async (id: number, data: any) => { Object.assign(f.orders.find(order => order.id === id), data); },
  getManagerUsers: async () => [], createAuditLog: async () => 1,
  getInventoryItemById: async (id: number) => f.inventory.find(item => item.id === id),
  updateInventoryItemV2: async (id: number, patch: any) => Object.assign(f.inventory.find(item => item.id === id), patch),
}));
import { receiptsV2Router } from "../routers/inventory/receipts.v2.router";
const dialect = new MySqlDialect();
function txFixture() {
  return {
    // The existing supplier-return gate probes the database name even for an
    // ordinary receipt. Keep this fixture outside that unrelated workflow.
    execute: async (query:any) => {
      const statement = dialect.sqlToQuery(query);
      if(statement.sql.includes("SELECT DATABASE()")) return [[{databaseName:"isolated_receipt_fixture"}]];
      if(statement.sql.includes("SELECT id FROM inventory WHERE id")) return [[{id:statement.params[0]}],[]];
      // Optional emergency tables are absent in this ordinary receipt fixture.
      if (statement.sql.includes("information_schema.TABLES")) return [[], []];
      if (/SELECT id FROM purchase_order_items/.test(statement.sql) && statement.sql.includes("reviewRole=")) {
        return [f.items.filter(item => statement.params.includes(item.id) && item.reviewRole === "construction_procurement_manager").slice(0, 1).map(item => ({ id: item.id })), []];
      }
      throw Error("unexpected raw query in isolated grouped receipt fixture");
    },
    select(fields: any) {
      const keys=Object.keys(fields); const read:any={keys,params:[],locked:false}; f.reads.push(read);
      const q:any={ from:()=>q, innerJoin:()=>q, orderBy:()=>q, limit:()=>q,
        where:(sql:any)=>{ read.params=dialect.sqlToQuery(sql).params; return q; },
        for:()=>{read.locked=true; if(f.changeAtLock && keys.includes('purchaseOrderId')) f.items[1].supplierInvoiceNumber='CHANGED-AFTER-READ'; return q;},
        then:(resolve:any,reject:any)=>Promise.resolve().then(()=>{
          if (keys.includes("taxNumber")) {
            if (f.failVatRead) throw Error("VAT lookup unavailable");
            const pattern = new RegExp(read.params.at(-1));
            return f.suppliers.filter(s => s.id === read.params[0] || pattern.test((s.taxNumber ?? "").trim()));
          }
          if (keys.includes("confirmationCount")) return [];
          if (keys.includes("poNumber")) return f.orders.filter(order=>read.params.includes(order.id));
          if (keys.includes("itemId")) return f.lines.filter(line=>f.receipts.some(receipt=>receipt.status==='confirmed' && receipt.id===line.receiptId)).map(line=>({itemId:line.purchaseOrderItemId}));
          if (keys.includes("purchaseOrderId")) return f.items.filter(item=> read.locked
            ? read.params.includes(item.id) && read.params.includes(item.purchaseOrderId)
            : read.params.includes(item.purchaseOrderId) && item.status==='delivered_to_warehouse');
          if (keys.includes("isActive")) return [{id:100,isActive:1}];
          if (keys.includes("unit")) return [{unit:"قطعة"}];
          if (keys.join(',')==='id') return [{id:1}];
          throw Error(`unexpected read ${keys}`);
        }).then(resolve,reject),
      }; return q;
    },
    insert:()=>({values:async()=>[{insertId:1}]}),
    update:()=>({set:()=>({where:async()=>[]})}),
  };
}
const api=router({warehouseReceiptsV2:receiptsV2Router});
const caller=(role='warehouse',isActive=1)=>api.createCaller({user:{id:50,role,isActive,name:'UAT'}} as any);
const input=()=>({purchaseOrderId:1,purchaseOrderIds:[1,2],sourceInvoiceNumber:'SAME-INVOICE',invoiceNumber:'SAME-INVOICE',vendorName:'UAT supplier',isNewSupplier:true,
  vendorTaxNumber:"310000000000003", invoiceDate:"2026-12-24", subtotal:2,taxAmount:0.30,grandTotal:2.30,
  items:[11,22].map(id=>({purchaseOrderItemId:id,linkedItemId:100,itemName:`item-${id}`,receivedQuantity:1,purchaseUnit:'قطعة',issueUnit:'قطعة',conversionFactor:1,unitCost:'1',taxRate:15,taxAmount:'0.15',lineTotal:'1.15'}))});
beforeEach(()=>{
  f.suppliers=[];f.failVatRead=false;
  f.orders=[{id:1,poNumber:'PR-A',status:'received'},{id:2,poNumber:'PR-B',status:'received'}];
  f.items=[{id:11,purchaseOrderId:1,status:'delivered_to_warehouse',supplierInvoiceNumber:'SAME-INVOICE',catalogItemId:100,unit:'قطعة',quantity:1},{id:22,purchaseOrderId:2,status:'delivered_to_warehouse',supplierInvoiceNumber:'SAME-INVOICE',catalogItemId:100,unit:'قطعة',quantity:1}];
  f.receipts=[];f.lines=[];f.lots=[];f.movements=[];f.inventory=[];f.reads=[];f.failLot=false;f.changeAtLock=false;f.lotsEnabled=true;f.tx=txFixture();
});
describe("purchase supplier VAT in receipt review and at write time", () => {
  const vat = { vendorTaxNumber:"310000000000003" };
  const selected = { ...vat, catalogSupplierId:7 };
  const supplier = {id:7, nameAr:"UAT supplier", nameEn:"UAT supplier", taxNumber:vat.vendorTaxNumber, isActive:1};
  const stored = () => ({...input(),...selected,isNewSupplier:false});
  it.each(["warehouse","admin","owner"])("allows %s to review a unique match without counting itself",async role=>{
    f.suppliers=[supplier,{...supplier,id:8,taxNumber:"320000000000003"}];
    expect(await caller(role).warehouseReceiptsV2.checkSupplierVat(selected)).toEqual({error:null});
    await caller(role).warehouseReceiptsV2.receiveFromPurchaseV2(stored());
    expect(f.receipts[0]).toMatchObject(selected);
    expect(f.reads.filter(r=>r.keys.includes("taxNumber"))).toHaveLength(2);
  });
  it.each(["delegate","accountant","senior_management","technician","food_warehouse_manager","food_warehouse_assistant"])("denies %s before supplier lookup",async role=>{
    await expect(caller(role).warehouseReceiptsV2.checkSupplierVat(vat)).rejects.toMatchObject({code:"FORBIDDEN"});
    expect(f.reads).toHaveLength(0);
  });
  it("rejects inactive actors and malformed numbers before lookup",async()=>{
    await expect(caller("warehouse",0).warehouseReceiptsV2.checkSupplierVat(vat)).rejects.toMatchObject({code:"FORBIDDEN"});
    await expect(caller().warehouseReceiptsV2.checkSupplierVat({vendorTaxNumber:"123"})).rejects.toMatchObject({code:"BAD_REQUEST"});
    expect(f.reads).toHaveLength(0);
  });
  it("prevents a new supplier from using an inactive record's VAT",async()=>{
    f.suppliers=[{...supplier,isActive:0}];
    expect((await caller().warehouseReceiptsV2.checkSupplierVat(vat)).error).toContain("غير نشط");
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toThrow("UAT supplier");
    expect(f.receipts).toHaveLength(0);
  });
  it("checks again on write, returns all duplicate names beyond suggestions, and rechecks after correction",async()=>{
    const api=caller().warehouseReceiptsV2;
    f.suppliers=[supplier];
    expect((await api.checkSupplierVat(selected)).error).toBeNull();
    f.suppliers.push(...Array.from({length:7},(_,i)=>({...supplier,id:10+i,nameAr:"duplicate-"+i,isActive:i%2,taxNumber:" ٣1۰000000000003 "})));
    const result=await api.checkSupplierVat(selected);
    expect(result.error).toContain("UAT supplier");
    expect(result.error).toContain("duplicate-6");
    expect(result.error).toContain("غير نشط");
    await expect(api.receiveFromPurchaseV2(stored())).rejects.toThrow("duplicate-6");
    expect(f.receipts).toHaveLength(0);
    expect(f.movements).toHaveLength(0);
    f.suppliers=[supplier];
    expect((await api.checkSupplierVat(selected)).error).toBeNull();
    expect(f.reads.filter(r=>r.keys.includes("taxNumber"))).toHaveLength(4);
  });
  it.each([null,{taxNumber:null},{taxNumber:"000"},{taxNumber:"320000000000003"},{isActive:0}])("blocks missing, invalid, changed or disabled supplier %j",async patch=>{
    f.suppliers=patch ? [{...supplier,...patch}]:[];
    expect((await caller().warehouseReceiptsV2.checkSupplierVat(selected)).error).toBeTruthy();
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(stored())).rejects.toMatchObject({code:"BAD_REQUEST"});
    expect(f.receipts).toHaveLength(0);
  });
  it("does not interpret a failed supplier query as a free number",async()=>{
    f.failVatRead=true;
    await expect(caller().warehouseReceiptsV2.checkSupplierVat(vat)).rejects.toThrow("VAT lookup unavailable");
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toThrow("VAT lookup unavailable");
    expect(f.receipts).toHaveLength(0);
  });
});
describe("purchase invoice arithmetic", () => {
  it.each([["15.234","15.23"],["15.235","15.24"],["١٥٫٢٣٥","15.24"],["1.005","1.01"],["0","0.00"],["9.999","10.00"],["-1",null],["",null]])("normalizes item VAT %s once", (value, expected) => {
    expect(roundItemVat(value!)).toBe(expected);
  });
  it("keeps invoice amounts and detects opposite header differences even when totals agree", () => {
    const data = input();
    const header = Object.freeze({ subtotal:1.99,taxAmount:0.31,grandTotal:2.30 });
    expect(purchaseReceiptReview(header,data.items).rows.map(row=>row.gap)).toEqual(["+0.01","-0.01","0.00"]);
    const first = data.items[0];
    Object.assign(first,lineWithVat(first,"0.755"));
    expect(purchaseReceiptReview(header,data.items)).toMatchObject({used:"0.61",remaining:"0.39"});
    Object.assign(first,lineWithVat(first,"0.15"));
    expect(purchaseReceiptReview(header,data.items)).toMatchObject({used:"0.00",remaining:"1.00"});
  });
  it("uses decimal half-up rounding and allows an explicit zero tax", () => {
    expect(suggestedInvoiceAmounts(291.30)).toEqual({taxAmount:43.70, grandTotal:335});
    expect(suggestedInvoiceAmounts(291.30, 0)).toEqual({taxAmount:0, grandTotal:291.30});
    expect(suggestedInvoiceAmounts(0)).toEqual({taxAmount:0, grandTotal:0});
    expect(purchaseLineTotals({receivedQuantity:0.5,unitCost:"2.0100",taxRate:0}))
      .toEqual({taxAmount:"0.00",lineTotal:"1.01"});
  });
  it("sums rounded line tax without an invoice-level tolerance", () => {
    const line = {receivedQuantity:1,unitCost:"0.10",taxRate:15,taxAmount:"0.02",lineTotal:"0.12"};
    expect(purchaseReceiptError({subtotal:0.20,taxAmount:0.04,grandTotal:0.24},[line,line])).toBeNull();
    expect(purchaseReceiptError({subtotal:0.20,taxAmount:0.03,grandTotal:0.23},[line,line])).toContain("0.01");
  });
  it.each([{unitCost:"1.00001"},{receivedQuantity:1.0001},{taxRate:15.001},{taxAmount:"0.151"},
    {lineTotal:"1.149"},{unitCost:""},{unitCost:"-1"}])("rejects invalid or unstorable line precision %j", patch=>{
    const data=input();
    Object.assign(data.items[0],patch);
    expect(purchaseReceiptError(data,data.items)).toContain("البند 1");
  });
});
describe('real grouped receipt writer on disposable transactional data',()=>{
  it("posts only the new pack's eight pieces without reconverting the older lot", async () => {
    f.inventory.push({id:77,warehouseId:1,linkedItemId:100,unit:"قطعة",issueUnit:"قطعة",purchaseUnit:"كرتون",conversionFactor:"12",quantity:30,averageCost:"1",internalCode:"A"});
    f.lots.push({inventoryId:77,conversionFactor:12,remainingQuantity:30});
    f.items[0].unit="كرتون";
    const data=input();
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2({
      ...data,purchaseOrderIds:undefined,sourceInvoiceNumber:undefined,subtotal:1,taxAmount:0.15,grandTotal:1.15,
      items:[{...data.items[0],inventoryId:77,purchaseUnit:"كرتون",conversionFactor:8}],
    });
    expect(f.lots).toHaveLength(2);
    expect(f.lots[0]).toEqual({inventoryId:77,conversionFactor:12,remainingQuantity:30});
    expect(f.lots[1]).toMatchObject({inventoryId:77,issueQuantity:8,conversionFactor:8});
    expect(f.movements).toHaveLength(1);
    expect(f.movements[0]).toMatchObject({inventoryId:77,quantity:8});
    expect(f.inventory[0].conversionFactor).toBe("12");
  });
  it.each(["000000000000000", "31000000000003", "3100000000000003", "210000000000003", "310000000000002", "31a000000000003"])("rejects malformed supplier VAT %s before any reads", async vendorTaxNumber => {
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2({...input(),vendorTaxNumber}))
      .rejects.toMatchObject({code:"BAD_REQUEST", message:expect.stringContaining("15 رقمًا")});
    expect(f.reads).toHaveLength(0);
    expect(f.receipts).toHaveLength(0);
  });
  it.each([" ٣١٠٠٠٠٠٠٠٠٠٠٠٠٣ ", "۳۱۰۰۰۰۰۰۰۰۰۰۰۰۳"])("normalizes supplier VAT %s on purchase receipts", async vendorTaxNumber => {
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2({...input(),vendorTaxNumber});
    expect(f.receipts[0].vendorTaxNumber).toBe(input().vendorTaxNumber);
  });
  it.each([{vendorName:" "},{vendorTaxNumber:""},{invoiceNumber:" "},{invoiceDate:""},{invoiceDate:"2026-02-30"},{isNewSupplier:false}])("requires invoice details before DB work %j",async patch=>{
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2({...input(),...patch})).rejects.toMatchObject({code:"BAD_REQUEST"});
    expect(f.reads).toHaveLength(0);
    expect(f.receipts).toHaveLength(0);
  });
  it("shares exactly 1.00 across two POs, stores adjusted tax and preserves net inventory costs",async()=>{
    const data=input();
    Object.assign(data.items[0],lineWithVat(data.items[0],"0.75"));
    Object.assign(data.items[1],lineWithVat(data.items[1],"0.55"));
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2({...data,taxAmount:1.30,grandTotal:3.30});
    expect(f.lines.map(line=>line.taxAmount)).toEqual(["0.75","0.55"]);
    expect(f.movements.map(m=>m.totalCost)).toEqual(["1.00","1.00"]);
  });
  it.each([["0.75","0.56",1.31,3.31],["1.05","0.04",1.09,3.09],["1.16","0.15",1.31,3.31]] as const)("rejects cumulative changes over 1.00 despite matching totals %s %s",async(first,second,taxAmount,grandTotal)=>{
    const data=input();
    Object.assign(data.items[0],lineWithVat(data.items[0],first));
    Object.assign(data.items[1],lineWithVat(data.items[1],second));
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2({...data,taxAmount,grandTotal})).rejects.toThrow("1.00");
    expect([f.receipts,f.lines,f.movements,f.lots,f.reads]).toEqual([[],[],[],[],[]]);
  });
  it.each([
    {grandTotal:2.29}, {grandTotal:2.31}, {subtotal:2.01}, {taxAmount:0.29},
    {subtotal:1.99,taxAmount:0.31},
  ])('blocks even one halala difference before inventory work %j', async changes=>{
    const data = {...input(), ...changes};
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(data))
      .rejects.toMatchObject({code:'BAD_REQUEST',message:expect.stringContaining('0.01')});
    expect([f.receipts,f.lines,f.lots,f.movements,f.inventory,f.reads]).toEqual([[],[],[],[],[],[]]);
  });
  it.each(['grandTotal','subtotal','taxAmount'] as const)('does not bypass validation by omitting %s', async field=>{
    const data = {...input(), [field]:undefined};
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(data)).rejects.toMatchObject({code:'BAD_REQUEST'});
    expect(f.receipts).toHaveLength(0);
  });
  it('rejects inconsistent details even when the invoice matches their sum',async()=>{
    const data=input();
    data.items[0].lineTotal='1.16';
    data.items[1].lineTotal='1.14';
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(data))
      .rejects.toMatchObject({code:'BAD_REQUEST', message:expect.stringContaining('البند 1')});
    expect(f.receipts).toHaveLength(0);
    expect(f.movements).toHaveLength(0);
  });
  it('supports zero tax, decimal quantities and four-decimal invoice unit prices',async()=>{
    const data=input();
    Object.assign(data.items[0],{receivedQuantity:0.5,unitCost:'2.0100',taxRate:0,taxAmount:'0.00',lineTotal:'1.01'});
    Object.assign(data.items[1],{receivedQuantity:40,unitCost:'7.2825',taxAmount:'43.70',lineTotal:'335.00'});
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2({...data,subtotal:292.31,taxAmount:43.70,grandTotal:336.01});
    expect(f.receipts).toHaveLength(1);
    expect(f.lines.map(x=>x.lineTotal)).toEqual(['1.01','335.00']);
  });
  it('refuses a construction receipt before any stock/header write if lot tracking is disabled',async()=>{
    f.lotsEnabled=false;
    f.items[1].reviewRole='construction_procurement_manager';
    const items=structuredClone(f.items),orders=structuredClone(f.orders);
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toMatchObject({code:'BAD_REQUEST'});
    expect([f.receipts.length,f.lines.length,f.lots.length,f.movements.length,f.inventory.length]).toEqual([0,0,0,0,0]);
    expect(f.items).toEqual(items); expect(f.orders).toEqual(orders);
  });
  it('preserves ordinary grouped receipt behavior when optional lot tracking is disabled',async()=>{
    f.lotsEnabled=false;
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2(input());
    expect(f.receipts).toHaveLength(1); expect(f.lines).toHaveLength(2);
    expect(f.movements).toHaveLength(2); expect(f.lots).toEqual([]);
  });
  it('saves both source links, lots and movements in one invoice without rewriting their parent',async()=>{
    const saved=await caller().warehouseReceiptsV2.receiveFromPurchaseV2(input());
    expect(saved.lotLabels).toHaveLength(2);
    expect(f.receipts).toHaveLength(1);
    expect(f.lines.map(line=>line.purchaseOrderItemId)).toEqual([11,22]);
    expect(f.lots.map(lot=>[lot.purchaseOrderId,lot.purchaseOrderItemId,lot.issueQuantity,lot.issueUnitCost])).toEqual([[1,11,1,1],[2,22,1,1]]);
    expect(f.movements.map(move=>[move.purchaseOrderItemId,move.lotId,move.totalCost])).toEqual([[11,1,'1.00'],[22,2,'1.00']]);
    expect(f.movements.map(move=>move.reason)).toEqual([expect.stringContaining('PR-A'),expect.stringContaining('PR-B')]);
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toMatchObject({code:'CONFLICT'});
    expect(f.receipts).toHaveLength(1);
  });
  it('rolls back every receipt, item and movement when the second lot fails',async()=>{
    f.failLot=true;
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toThrow('second lot failed');
    expect([f.receipts.length,f.lines.length,f.lots.length,f.movements.length,f.inventory.length]).toEqual([0,0,0,0,0]);
  });
  it('posts invoice quantities and keeps a per-lot conversion despite a different catalog unit', async () => {
    const data = input();
    const line = {
      ...data.items[0],
      receivedQuantity: 3,
      purchaseUnit: "كرتون",
      issueUnit: "حبة",
      conversionFactor: 8,
      unitCost: "80",
      taxAmount: "36",
      lineTotal: "276",
    };
    f.items[0].unit = "كرتون";
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2({
      ...data,
      subtotal:240,taxAmount:36,grandTotal:276,
      purchaseOrderIds: undefined,
      sourceInvoiceNumber: undefined,
      items: [line],
    });

    expect(f.lines[0]).toMatchObject({ purchaseUnit: "كرتون", receivedQuantity: "3" });
    expect(f.items[0].receivedQuantity).toBe(3);
    expect(f.inventory[0]).toMatchObject({
      unit: "حبة", issueUnit: "حبة", issueUnitApprovedAt: expect.any(String),
    });
    expect(f.lots[0]).toMatchObject({
      purchaseUnit: "كرتون", issueUnit: "حبة", issueQuantity: 24, conversionFactor: 8, issueUnitCost: 10,
    });
    expect(f.movements[0]).toMatchObject({ quantity: 24, totalCost: "240.00" });
  });
  it('rolls back when neither receiving unit maps to the linked order unit', async () => {
    const data = input();
    f.items[0].unit = "علبة";
    const line = { ...data.items[0], purchaseUnit: "كرتون", issueUnit: "حبة", conversionFactor: 8 };
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2({
      ...data, subtotal:1,taxAmount:0.15,grandTotal:1.15, purchaseOrderIds: undefined, sourceInvoiceNumber: undefined, items: [line],
    })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("علبة") });
    expect([f.receipts.length, f.lines.length, f.lots.length, f.inventory.length]).toEqual([0, 0, 0, 0]);
  });

  it('keeps optional legacy order unit blank while preserving the incoming lot units', async () => {
    const data = input();
    f.items[0].unit = null;
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2({
      ...data, subtotal:1,taxAmount:0.15,grandTotal:1.15, purchaseOrderIds: undefined, sourceInvoiceNumber: undefined, items: [data.items[0]],
    });
    expect(f.lots[0]).toMatchObject({ purchaseUnit: "قطعة", issueUnit: "قطعة", issueQuantity: 1 });
    expect(f.items[0].receivedQuantity).toBeUndefined();
  });
  it('retains single-PO receipt behavior and conversion costing',async()=>{
    const data=input();
    const single:any={...data,purchaseOrderIds:undefined,sourceInvoiceNumber:undefined,
      subtotal:300,taxAmount:45,grandTotal:345,
      items:[{...data.items[0],purchaseUnit:'كرتون',conversionFactor:10,unitCost:'300',taxAmount:'45',lineTotal:'345'}]};
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2(single);
    expect(f.lots[0]).toMatchObject({purchaseOrderId:1,purchaseOrderItemId:11,issueQuantity:10,issueUnitCost:30,purchaseUnitCost:300});
    expect(f.movements[0]).toMatchObject({quantity:10,unitCost:'30.0000',totalCost:'300.00'});
  });
  it('does not use the receipt header to overwrite an extra item source',async()=>{
    const data=input();
    const extra={...data.items[0],purchaseOrderItemId:undefined,itemName:'invoice extra'};
    await caller().warehouseReceiptsV2.receiveFromPurchaseV2({...data,subtotal:3,taxAmount:0.45,grandTotal:3.45,items:[...data.items,extra]} as any);
    expect(f.lines[2].purchaseOrderItemId).toBeUndefined();
    expect(f.lots[1]).toMatchObject({purchaseOrderId:2,purchaseOrderItemId:22});
  });
  it.each(['delegate','accountant','senior_management','technician','food_warehouse_manager','food_warehouse_assistant'])('%s cannot bypass the receipt API',async role=>{
    await expect(caller(role).warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toMatchObject({code:'FORBIDDEN'});
    expect(f.receipts).toHaveLength(0);
  });
  it.each(['admin','owner'])('%s retains existing receipt access',async role=>{
    await caller(role).warehouseReceiptsV2.receiveFromPurchaseV2(input());
    expect(f.lines).toHaveLength(2);
  });
  it('disabled warehouse cannot write',async()=>{
    await expect(caller('warehouse',0).warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toMatchObject({code:'FORBIDDEN'});
    expect(f.reads).toHaveLength(0);
  });
  it('rechecks the invoice under lock after the earlier read has succeeded',async()=>{
    f.changeAtLock=true;
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toMatchObject({code:'BAD_REQUEST'});
    expect(f.receipts).toHaveLength(0);
    expect(f.movements).toHaveLength(0);
  });
  it.each(['parent','invoice','status'])('rejects changed %s membership before inventory writes',async change=>{
    if(change==='parent') f.items[1].purchaseOrderId=3;
    if(change==='invoice') f.items[1].supplierInvoiceNumber='FOREIGN';
    if(change==='status') f.items[1].status='approved';
    await expect(caller().warehouseReceiptsV2.receiveFromPurchaseV2(input())).rejects.toMatchObject({code:'BAD_REQUEST'});
    expect(f.receipts).toHaveLength(0);
  });
});
