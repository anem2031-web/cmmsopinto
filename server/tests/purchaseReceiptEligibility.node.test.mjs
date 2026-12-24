// Run: node --import tsx --test server/tests/purchaseReceiptEligibility.node.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { router } from '../routers/_shared/procedures.ts';
import { createPurchaseReceiptContextProcedure } from '../routers/inventory/purchaseReceiptContext.procedure.ts';
import { eligiblePurchaseReceiptItems, getPurchaseReceiptContext, validatePurchaseReceiptSelection, lockAndValidatePurchaseReceiptItems } from '../services/inventory/purchaseReceiptEligibility.ts';
import { isPOVisible } from '../_core/authz/engine.ts';
import { receiptDecimalText, receiptFactorDifferences } from '../../shared/receipt-conversion.ts';

const poId = 3600147;
const wood = { id: 3570419, purchaseOrderId: poId, itemName: 'خشب ماهوجني', status: 'delivered_to_warehouse', supplierInvoiceNumber: '328652', quantity: 5 };
const lock = { id: 3570398, purchaseOrderId: poId, itemName: 'قفل', status: 'approved' };
const dialect = new MySqlDialect();
function database(responses) {
  const calls = [];
  return {
    calls,
    select(fields) {
      const result = responses[calls.length];
      const call = { fields: Object.keys(fields), locks: [], where: null, joins: [] }; calls.push(call);
      const q = {
        from() { return q; },
        innerJoin(table, condition) { call.joins.push(dialect.sqlToQuery(condition)); return q; },
        where(condition) { call.where = dialect.sqlToQuery(condition); return q; },
        limit() { return q; }, orderBy() { return q; },
        for(mode) { call.locks.push(mode); return q; },
        then(resolve, reject) { return Promise.resolve(typeof result === 'function' ? result(call) : result).then(resolve, reject); },
      };
      return q;
    },
  };
}
function api(db) { return router({ warehouseReceiptsV2: router({ purchaseReceiptContext: createPurchaseReceiptContextProcedure(async () => db, () => true) }) }); }
function caller(db, role) {
  const actual = api(db).createCaller({ user: role ? { id: 9090247, role, isActive: 1 } : null });
  return { context: actual.warehouseReceiptsV2.purchaseReceiptContext };
}

test('conversion review keeps invoice scope, deduplicates, chunks and reads again for the next review', async () => {
  const rows = Array.from({length:501}, (_,i)=>({...wood,id:i+1,catalogItemId:i+1}));
  rows.push({...wood,id:502,catalogItemId:1}, {...wood,id:503,catalogItemId:510,supplierInvoiceNumber:'OTHER'});
  const fixture = [[{id:poId}],rows,[{itemId:502}]];
  const db = database([...fixture,...fixture]);
  const queries = [];
  db.execute = async query => {
    const statement = dialect.sqlToQuery(query);
    assert.match(statement.sql,/ROW_NUMBER\(\) OVER/i);
    assert.match(statement.sql,/r.receivedAt DESC, r.id DESC, l.id DESC/);
    assert.match(statement.sql,/sourceType = 'receipt'/);
    assert.match(statement.sql,/r.status IN \('confirmed','approved'\)/);
    queries.push(statement.params);
    return [statement.params.includes(1) ? [{catalogItemId:1,purchaseUnit:'كرتون',issueUnit:'قطعة',conversionFactor:queries.length===1?'12.0000':'8.0000'}] : []];
  };
  const w=caller(db,'warehouse');
  for (const factor of [12,8]) {
    const result=await w.context({purchaseOrderId:poId,invoiceNumber:'328652',reviewAdditionalCatalogIds:[]});
    assert.equal(result.receiptFactors[0].conversionFactor,factor);
  }
  assert.deepEqual(queries.map(ids=>ids.length),[500,1,500,1]);
  assert.equal(queries.flat().includes(510),false);
});

test('unit defaults and factor reviews never bypass the original receipt guard',async()=>{
  const input={purchaseOrderId:poId,includeCatalogUnits:true};
  const db=database([[{id:poId}],[{...wood,catalogItemId:42}],[],[{id:42,unit:'كرتون'}]]);
  await assert.rejects(caller(db,'technician').context({...input,reviewAdditionalCatalogIds:[42]}),e=>e.code==='FORBIDDEN');
  assert.equal(db.calls.length,0);
  const result=await caller(db,'warehouse').context(input);
  assert.deepEqual(result.catalogUnits,[{id:42,unit:'كرتون'}]);
  assert.deepEqual(db.calls[3].where.params,[42]);
  await assert.rejects(caller(database([[]]),'owner').context({...input,reviewAdditionalCatalogIds:[]}),e=>e.code==='NOT_FOUND');
  const broken=database([[{id:poId}],[{...wood,catalogItemId:42}],[]]);
  broken.execute=async()=>{throw Error('read failed')};
  await assert.rejects(caller(broken,'admin').context({...input,reviewAdditionalCatalogIds:[]}),/read failed/);
});

test('only differences for the exact catalog item and unit pair identify the affected rows',()=>{
  const original={linkedItemId:12,purchaseUnit:'كرتون',issueUnit:'قطعة',conversionFactor:12};
  const changed={...original,conversionFactor:8};
  const history=[{catalogItemId:12,purchaseUnit:'كرتون',issueUnit:'قطعة',conversionFactor:12}];
  assert.deepEqual(receiptFactorDifferences([original,changed,{...changed,linkedItemId:13},{...changed,purchaseUnit:'علبة'},
    {...changed,issueUnit:'كيس'},changed],history),[{index:1,previous:12},{index:5,previous:12}]);
  assert.deepEqual(receiptFactorDifferences([changed],[]),[]);
  assert.equal(receiptDecimalText('١٢٫۳۴'),'12.34');
});

test('448: warehouse opens receipt context while general PO visibility still denies approved', async () => {
  assert.equal(isPOVisible({ role: 'warehouse', userId: 9090247 }, { id: poId, status: 'approved', requestedById: 3390036 }), false);
  const db = database([[{ id: poId, poNumber: 'PR-2026-0448' }], [wood], []]);
  const result = await caller(db, 'warehouse').context({ purchaseOrderId: poId, invoiceNumber: '328652' });
  assert.deepEqual(result.items, [wood]);
  assert.deepEqual(Object.keys(result).sort(), ['id', 'items', 'poNumber']);
  assert.deepEqual(db.calls[1].where.params, [poId, 'delivered_to_warehouse']);
  assert.deepEqual(db.calls[2].where.params, [poId, 'confirmed']);
  assert.ok(!db.calls[0].fields.includes('managementNotes'));
  assert.ok(!db.calls[1].fields.includes('notes'));
});
for (const role of ['admin', 'owner']) test(`${role} retains operational receipt access`, async () => {
  const result = await caller(database([[{ id: poId, poNumber: 'PR-2026-0448' }], [wood], []]), role).context({ purchaseOrderId: poId });
  assert.equal(result.items.length, 1);
});
for (const role of ['delegate', 'accountant', 'technician', null]) test(`${role ?? 'anonymous'} cannot call receipt context`, async () => {
  const db = database([]);
  await assert.rejects(caller(db, role).context({ purchaseOrderId: poId }), e => e.code === (role ? 'FORBIDDEN' : 'UNAUTHORIZED'));
  assert.equal(db.calls.length, 0);
});
test('unknown order and database failure are explicit errors', async () => {
  await assert.rejects(caller(database([[]]), 'warehouse').context({ purchaseOrderId: poId }), e => e.code === 'NOT_FOUND');
  await assert.rejects(caller(null, 'warehouse').context({ purchaseOrderId: poId }), e => e.code === 'INTERNAL_SERVER_ERROR');
});
test('invalid PO ids are rejected before database access', async () => {
  const db = database([]);
  for (const id of [0, -1, 1.5]) await assert.rejects(caller(db, 'warehouse').context({ purchaseOrderId: id }), e => e.code === 'BAD_REQUEST');
  assert.equal(db.calls.length, 0);
});
test('only delivered, unconfirmed items for the chosen invoice are returned', () => {
  const otherInvoice = { ...wood, id: 3, supplierInvoiceNumber: 'other' };
  const completed = { ...wood, id: 4 };
  const cancelled = { ...wood, id: 5, status: 'cancelled' };
  assert.deepEqual(eligiblePurchaseReceiptItems([wood, lock, otherInvoice, completed, cancelled], [4], '328652'), [wood]);
});
test('258: confirmed receipt excludes old wood; draft/rejected receipts do not count as confirmed', async () => {
  const old = { ...wood, id: 3510056, purchaseOrderId: 3540022 };
  const db = database([[{ id: 3540022, poNumber: 'PR-2026-0258' }], [old], [{ itemId: old.id }]]);
  assert.deepEqual((await getPurchaseReceiptContext(db, 3540022)).items, []);
  assert.ok(db.calls[2].where.params.includes('confirmed'));
  assert.deepEqual(eligiblePurchaseReceiptItems([old], []), [old]);
});
test('488 eligibility remains unchanged when a later batch changes only parent status', () => {
  const first = { ...wood, id: 3570520, purchaseOrderId: 3600202, supplierInvoiceNumber: '0030' };
  const second = { ...lock, id: 3570521, purchaseOrderId: 3600202 };
  for (const parentStatus of ['partial_purchase', 'pending_accounting', 'pending_management', 'approved']) {
    assert.deepEqual(eligiblePurchaseReceiptItems([first, second], [], '0030'), [first], parentStatus);
  }
});
test('empty and missing-invoice scopes end as an empty result, not an error or pending promise', async () => {
  assert.deepEqual((await getPurchaseReceiptContext(database([[{ id: poId }], [], []]), poId)).items, []);
  assert.deepEqual(eligiblePurchaseReceiptItems([wood], [], 'missing'), []);
  assert.equal(eligiblePurchaseReceiptItems([{ ...wood, supplierInvoiceNumber: null }], [], 'بدون رقم فاتورة').length, 1);
});
test('save rejects wrong-order, non-delivered, completed, duplicate and unlinked-only selections', () => {
  for (const current of [[], [lock], [{ ...wood, purchaseOrderId: 1 }], [{ ...wood, status: 'cancelled' }]]) {
    assert.throws(() => validatePurchaseReceiptSelection(poId, [wood.id], current, []), e => e.code === 'BAD_REQUEST');
  }
  assert.throws(() => validatePurchaseReceiptSelection(poId, [wood.id], [wood], [wood.id]), e => e.code === 'CONFLICT');
  assert.throws(() => validatePurchaseReceiptSelection(poId, [wood.id, wood.id], [wood], []), e => e.code === 'BAD_REQUEST');
  assert.throws(() => validatePurchaseReceiptSelection(poId, [], [wood], []), e => e.code === 'BAD_REQUEST');
});
test('save uses current row locks, rechecks eligibility and keeps invoice extras with a valid PO item', async () => {
  const db = database([[wood], []]);
  await lockAndValidatePurchaseReceiptItems(db, poId, [{ purchaseOrderItemId: wood.id }, {}]);
  assert.deepEqual(db.calls.map(c => c.locks), [['update'], ['update']]);
  assert.deepEqual(db.calls[0].where.params, [poId, wood.id]);
  assert.deepEqual(db.calls[1].where.params, [wood.id, 'confirmed']);
  await assert.rejects(lockAndValidatePurchaseReceiptItems(database([[wood], [{ itemId: wood.id }]]), poId, [{ purchaseOrderItemId: wood.id }]), e => e.code === 'CONFLICT');
  await assert.rejects(lockAndValidatePurchaseReceiptItems(database([[{ ...wood, status: 'cancelled' }], []]), poId, [{ purchaseOrderItemId: wood.id }]), e => e.code === 'BAD_REQUEST');
});
test('production save guard runs inside the transaction before receipt/inventory writes', () => {
  const source = readFileSync(new URL('../routers/inventory/receipts.v2.router.ts', import.meta.url), 'utf8').split('  receiveFromPurchaseV2:')[1];
  const transaction = source.indexOf('db.withTransaction(async (tx) => {');
  const guard = source.indexOf('await lockAndValidatePurchaseReceiptItems(tx, input.purchaseOrderId, input.items,');
  const write = source.indexOf('await db.createWarehouseReceiptV2(');
  assert.ok(transaction < guard && guard < write);
});
test('screen calls scoped endpoint and renders error/retry before loading or empty states', () => {
  const source = readFileSync(new URL('../../client/src/pages/inventory/WarehouseReceiveV2.tsx', import.meta.url), 'utf8');
  assert.ok(!source.includes('trpc.purchaseOrders.getById.useQuery'));
  assert.ok(source.includes('trpc.warehouseReceiptsV2.purchaseReceiptContext.useQuery'));
  assert.ok(source.indexOf('if (isPoError) return') < source.indexOf('if (isPoLoading || !initialized) return'));
  assert.ok(source.includes('refetchPo()'));
  assert.ok(source.includes('key={`${poId}:${invoiceNumberParam}:${orderIdsParam}`}'));
});

test('one invoice across two POs loads all parent/item scopes with three bounded reads', async () => {
  const second = { ...wood, id: 99, purchaseOrderId: 42 };
  const db = database([[{ id: poId, poNumber: 'PR-A' }, { id: 42, poNumber: 'PR-B' }], [wood, second], []]);
  const result = await caller(db, 'warehouse').context({ purchaseOrderId: poId, purchaseOrderIds: [poId, 42, poId], invoiceNumber: '328652' });
  assert.deepEqual(result.items, [wood, second]);
  assert.equal(result.purchaseOrders.length, 2);
  assert.equal(db.calls.length, 3);
  assert.deepEqual(db.calls[1].where.params, [42, poId, 'delivered_to_warehouse']);
});
test('large scope uses three reads rather than one read per PO and rejects >500', async () => {
  const orders = Array.from({ length: 500 }, (_, i) => ({ id: i + 1, poNumber: `PR-${i}` }));
  const db = database([orders, [], []]);
  await caller(db, 'warehouse').context({ purchaseOrderId: 1, purchaseOrderIds: orders.map(p => p.id), invoiceNumber: 'I' });
  assert.equal(db.calls.length, 3);
  const empty = database([]);
  await assert.rejects(caller(empty, 'warehouse').context({ purchaseOrderId: 1, purchaseOrderIds: Array.from({length:501}, (_,i)=>i+1), invoiceNumber:'I' }), e=>e.code==='BAD_REQUEST');
  assert.equal(empty.calls.length, 0);
});
test('a thousand displayed items with repeated parents still use only three reads',async()=>{
  const items=Array.from({length:1000},(_,i)=>({...wood,id:i+1,purchaseOrderId:i%2?poId:42}));
  const db=database([[{id:poId},{id:42}],items,[]]);
  const result=await caller(db,'warehouse').context({purchaseOrderId:poId,purchaseOrderIds:[42,poId,42],invoiceNumber:'328652'});
  assert.equal(result.items.length,1000);
  assert.equal(db.calls.length,3);
});
test('mixed parent scope denies a missing parent and propagates infrastructure failure', async () => {
  await assert.rejects(caller(database([[{id:poId}]]), 'warehouse').context({ purchaseOrderId: poId, purchaseOrderIds:[42], invoiceNumber:'I' }), e=>e.code==='NOT_FOUND');
  await assert.rejects(getPurchaseReceiptContext(database([()=>{throw Error('offline');}]), poId), /offline/);
});
test('no shared invoice identity means no cross-PO receipt scope', async () => {
  for (const invoice of [undefined, '', 'بدون رقم فاتورة']) {
    const db = database([]);
    await assert.rejects(caller(db,'warehouse').context({purchaseOrderId:poId,purchaseOrderIds:[42],invoiceNumber:invoice}), e=>e.code==='BAD_REQUEST');
    assert.equal(db.calls.length,0);
  }
});
test('multi-PO write rechecks exact membership/invoice and duplicate receipt under row locks', async () => {
  const second = {...wood,id:99,purchaseOrderId:42};
  const selected = [{purchaseOrderItemId:wood.id},{purchaseOrderItemId:99}];
  const db=database([[second,wood],[]]);
  await lockAndValidatePurchaseReceiptItems(db,poId,selected,[poId,42],'328652');
  assert.deepEqual(db.calls.map(c=>c.locks),[['update'],['update']]);
  for (const changed of [{...second,purchaseOrderId:77},{...second,supplierInvoiceNumber:'OTHER'},{...second,status:'approved'}]) {
    await assert.rejects(lockAndValidatePurchaseReceiptItems(database([[wood,changed],[]]),poId,selected,[poId,42],'328652'),e=>e.code==='BAD_REQUEST');
  }
  await assert.rejects(lockAndValidatePurchaseReceiptItems(database([[wood,second],[{itemId:99}]]),poId,selected,[poId,42],'328652'),e=>e.code==='CONFLICT');
});
test('consecutive receipt context calls never reuse confirmed-item eligibility', async()=>{
  const db=database([[{id:poId}], [wood], [], [{id:poId}], [wood], [{itemId:wood.id}]]);
  assert.equal((await getPurchaseReceiptContext(db,poId)).items.length,1);
  assert.equal((await getPurchaseReceiptContext(db,poId)).items.length,0);
});
