import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chief, other, setup, vendor } from './setup.js';
import type { Harness } from './setup.js';
import { checkSales, settlementSales } from '../src/sales/queries.js';
import { draftMerchantBill, merchantStatement, reconcileMerchants } from '../src/finance/merchant.js';
import { orderTrace, replacementDesk, replacementSuggestions } from '../src/fulfillment/replacement.js';
import { recallDesk } from '../src/fulfillment/recall.js';
import { lotTimeline } from '../src/market/audit-item.js';

/** 两种烘焙品：cake 批次被召回，bun 始终有效；另备合规/不合规替代批次。 */
function bakery(h: Harness) {
  h.send('add-product', { productId: 'cake', stationId: 'vendor-a', name: '黄油蛋糕', cents: 500,
    cupKind: null, tags: ['小麦', '鸡蛋', '黄油'] }, 1, vendor);
  h.send('add-product', { productId: 'bun', stationId: 'vendor-a', name: '原味餐包', cents: 700,
    cupKind: null, tags: ['小麦'] }, 1, vendor);
  h.send('add-product', { productId: 'cake-alt', stationId: 'vendor-a', name: '无黄油蛋糕', cents: 600,
    cupKind: null, tags: ['小麦', '鸡蛋'] }, 1, vendor);
  h.send('add-product', { productId: 'nut-cake', stationId: 'vendor-a', name: '坚果蛋糕', cents: 520,
    cupKind: null, tags: ['小麦', '坚果'] }, 1, vendor);
  h.send('receive-lot', { lotId: 'cake-a', productId: 'cake', quantity: 3, expiresAt: 120 }, 2, vendor);
  h.send('receive-lot', { lotId: 'bun-a', productId: 'bun', quantity: 6, expiresAt: 120 }, 2, vendor);
  h.send('receive-lot', { lotId: 'cake-alt-a', productId: 'cake-alt', quantity: 4, expiresAt: 120 }, 3, vendor);
  h.send('receive-lot', { lotId: 'cake-alt-x', productId: 'cake-alt', quantity: 2, expiresAt: 120 }, 3, vendor);
  h.send('receive-lot', { lotId: 'cake-alt-y', productId: 'cake-alt', quantity: 2, expiresAt: 120 }, 3, vendor);
  h.send('receive-lot', { lotId: 'nut-lot', productId: 'nut-cake', quantity: 2, expiresAt: 120 }, 3, vendor);
}

function combo(orderId: string) {
  return {
    orderId, stationId: 'vendor-a', customerRef: 'customer-' + orderId, saleRef: 'sale-' + orderId,
    paidCents: 1200,
    lines: [
      { productId: 'cake', revision: 1, quantity: 1 },
      { productId: 'bun', revision: 1, quantity: 1 }
    ],
    cups: [], restrictions: ['坚果']
  };
}

function lotRevision(h: Harness, lotId: string): number {
  return h.store.snapshot().lots[lotId].revision;
}

function value(h: Harness, action: string, data: Record<string, unknown>, at: number, actor = vendor, id?: string): any {
  return h.send(action, data, at, actor, id).value;
}

test('替换建议核对原配料限制，接受后只记报价差额，按实际替代批次取货且原账单可重核', t => {
  const h = setup();
  t.after(() => h.store.close());
  bakery(h);
  h.send('pay-order', combo('combo1'), 12, vendor, 'pay-combo1');
  // 原成交在召回前已签入本期经营方账单。
  h.send('issue-merchant-bill', { billId: 'bill-orig', stationId: 'vendor-a', from: 0, until: 20,
    references: ['sale-combo1'], expectedPayable: 1170 }, 20, chief);
  h.send('recall-lot', { recallId: 'recall-cake', lotId: 'cake-a', revision: lotRevision(h, 'cake-a'),
    reason: '蛋糕批次召回' }, 20, chief);

  // 含顾客声明限制配料的替代品必须被拒，且不产生任何建议记录。
  assert.throws(() => h.send('propose-replacement', {
    offerId: 'offer-bad', orderId: 'combo1', recallId: 'recall-cake',
    substituteProductId: 'nut-cake', substituteLotId: 'nut-lot', cents: 520
  }, 21, vendor), { code: 'restriction_conflict' });
  assert.equal(Object.keys(h.store.snapshot().replacements).length, 0);
  const suggestions = replacementSuggestions(h.store.snapshot(), vendor, 'combo1');
  const altCandidate = suggestions.candidates.find(c => c.productId === 'cake-alt');
  assert.ok(altCandidate?.compliant && altCandidate.stockLots.some(l => l.lotId === 'cake-alt-a'));
  assert.equal(suggestions.candidates.find(c => c.productId === 'nut-cake')?.compliant, false);

  // 建议报价 600，原蛋糕成交 500，报价差额 +100；提议阶段不锁定库存。
  const proposed = value(h, 'propose-replacement', {
    offerId: 'offer-1', orderId: 'combo1', recallId: 'recall-cake',
    substituteProductId: 'cake-alt', substituteLotId: 'cake-alt-a', cents: 600,
    customerRef: 'customer-combo1', reason: '换无黄油配方'
  }, 22);
  assert.equal(proposed.status, 'proposed');
  assert.equal(proposed.quoteAmount, 600);
  assert.equal(proposed.deltaCents, 100);
  assert.equal(h.store.snapshot().lots['cake-alt-a'].remaining, 4);

  // 顾客明确接受报价并登记实际补缴凭据，差额才入账。
  const accepted = value(h, 'accept-replacement', {
    offerId: 'offer-1', revision: 1, customerRef: 'customer-combo1', paymentRef: 'surcharge-combo1'
  }, 23);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.adjustment.kind, 'surcharge');
  assert.equal(accepted.adjustment.amount, 100);
  let s = h.store.snapshot();
  assert.equal(s.lots['cake-alt-a'].remaining, 3);
  assert.equal(s.lots['cake-a'].withdrawn, 3);
  assert.equal(checkSales(s, chief, 'market').consistent, true);
  // 原订单承诺与成交价快照原样保留。
  assert.equal(s.orders.combo1.total, 1200);
  assert.equal(s.orders.combo1.lines[0].cents, 500);
  assert.equal(s.orders.combo1.lines[1].cents, 700);

  // 凭原取货凭证取货：已了结的召回份额不阻挡，替代批次有效，另一商品同单交付。
  h.send('collect-order', { orderId: 'combo1', revision: 1, customerRef: 'customer-combo1' }, 30, vendor);
  s = h.store.snapshot();
  assert.equal(s.orders.combo1.status, 'collected');
  assert.equal(s.replacements['offer-1'].status, 'delivered');
  assert.equal(s.replacements['offer-1'].deliveredLotId, 'cake-alt-a');

  // 差额补缴落在原账单之后的期间，形成独立交易行与账单；原账单不变。
  const draft = draftMerchantBill(s, chief, 'vendor-a', 20, 30);
  assert.deepEqual(draft.lines.map(x => x.reference), ['surcharge-combo1']);
  assert.equal(draft.payable, 98);
  h.send('issue-merchant-bill', { billId: 'bill-adj', stationId: 'vendor-a', from: 20, until: 30,
    references: ['surcharge-combo1'], expectedPayable: 98 }, 31, chief);
  const stmt = merchantStatement(h.store.snapshot(), chief, 'vendor-a');
  const orig = stmt.bills.find(b => b.id === 'bill-orig')!;
  assert.deepEqual([orig.gross, orig.commission, orig.payable, orig.lines.map(l => l.reference)],
    [1200, 30, 1170, ['sale-combo1']]);
  assert.deepEqual(reconcileMerchants(h.store.snapshot(), 'market'), []);
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);

  // 经办人从原订单回查：原限制、原承诺、替代链、批次去向与下一步。
  const trace = orderTrace(h.store.snapshot(), vendor, 'combo1', 'customer-combo1');
  assert.deepEqual(trace.restrictions, ['坚果']);
  assert.equal(trace.originalCommitment.total, 1200);
  assert.equal(trace.portions.find(p => p.lotId === 'cake-a')!.disposition, 'replaced');
  const altDestination = trace.batches.find(b => b.lotId === 'cake-alt-a')!;
  assert.ok(altDestination.destinations.some(d => d.role === 'replacement' && d.offerId === 'offer-1'));
  assert.equal(trace.recallCases[0].cases[0].complete, true);
  assert.ok(trace.nextActions.some(a => a.action === 'close-recall'));
  assert.equal(trace.responsible.stationId, 'vendor-a');
  const desk = replacementDesk(h.store.snapshot(), vendor, 'vendor-a');
  assert.equal(desk.counts.delivered, 1);

  h.send('close-recall', { recallId: 'recall-cake', revision: 1 }, 41, chief);
  assert.equal(h.store.snapshot().recalls['recall-cake'].state, 'closed');

  assert.throws(() => orderTrace(h.store.snapshot(), other, 'combo1'), { code: 'forbidden' });
  assert.throws(() => orderTrace(h.store.snapshot(), vendor, 'combo1', 'wrong-customer'),
    { code: 'wrong_customer' });
});

test('退掉受影响部分按原成交单价退款，另一商品凭证、成交价与取货继续有效', t => {
  const h = setup();
  t.after(() => h.store.close());
  bakery(h);
  h.send('pay-order', combo('combo2'), 12, vendor, 'pay-combo2');
  h.send('issue-merchant-bill', { billId: 'bill-orig2', stationId: 'vendor-a', from: 0, until: 20,
    references: ['sale-combo2'], expectedPayable: 1170 }, 20, chief);
  h.send('recall-lot', { recallId: 'recall-cake', lotId: 'cake-a', revision: lotRevision(h, 'cake-a'),
    reason: '蛋糕批次召回' }, 20, chief);

  const refund = value(h, 'refund-affected', {
    refundId: 'raf-combo2', orderId: 'combo2', revision: 1, recallId: 'recall-cake',
    refundRef: 'refund-cake-combo2', reason: '顾客选择退掉受影响部分'
  }, 22);
  assert.equal(refund.amount, 500);
  assert.equal(refund.kind, 'refund');
  assert.equal(refund.scope, 'affected');
  let s = h.store.snapshot();
  assert.equal(checkSales(s, chief, 'market').consistent, true);
  assert.equal(s.orders.combo2.total, 1200);
  assert.equal(s.orders.combo2.lines[0].cents, 500);

  // 未受影响的餐包仍可凭原凭证取货。
  h.send('collect-order', { orderId: 'combo2', revision: 1, customerRef: 'customer-combo2' }, 30, vendor);
  s = h.store.snapshot();
  assert.equal(s.orders.combo2.status, 'collected');
  assert.equal(s.orders.combo2.collectedAt, 30);

  // 召回单的未取货个案已由部分退款了结，可以闭合。
  h.send('close-recall', { recallId: 'recall-cake', revision: 1 }, 31, chief);

  // 退款发生在下一期间，形成负数经营账单；原账单不受影响。
  const draft = draftMerchantBill(h.store.snapshot(), chief, 'vendor-a', 20, 31);
  assert.deepEqual(draft.lines.map(x => [x.reference, x.kind, x.amount]),
    [['refund-cake-combo2', 'refund', 500]]);
  assert.deepEqual([draft.refunded, draft.commission, draft.payable], [500, -12, -488]);
  h.send('issue-merchant-bill', { billId: 'bill-ref2', stationId: 'vendor-a', from: 20, until: 31,
    references: ['refund-cake-combo2'], expectedPayable: -488 }, 32, chief);
  assert.deepEqual(reconcileMerchants(h.store.snapshot(), 'market'), []);
  const sales = settlementSales(h.store.snapshot(), chief, 'market', 20, 32);
  assert.deepEqual([sales.vendors[0].received, sales.vendors[0].refunded, sales.vendors[0].net],
    [0, 500, -500]);
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);
});

test('已接受的替代批次再被召回时重新提供可用替代，过时答复不算取货且联络义务不被消除', t => {
  const h = setup();
  t.after(() => h.store.close());
  bakery(h);
  // 同一召回批次上：一单已交到顾客手里（仍须联络），一单待替换。
  h.send('pay-order', combo('delivered'), 12, vendor, 'pay-delivered');
  h.send('pay-order', combo('stale'), 13, vendor, 'pay-stale');
  h.send('collect-order', { orderId: 'delivered', revision: 1, customerRef: 'customer-delivered' }, 14, vendor);
  h.send('recall-lot', { recallId: 'recall-cake', lotId: 'cake-a', revision: lotRevision(h, 'cake-a'),
    reason: '蛋糕批次召回' }, 20, chief);

  h.send('propose-replacement', { offerId: 'offer-x', orderId: 'stale', recallId: 'recall-cake',
    substituteProductId: 'cake-alt', substituteLotId: 'cake-alt-x', cents: 600 }, 22, vendor);
  h.send('accept-replacement', { offerId: 'offer-x', revision: 1, paymentRef: 'pay-x' }, 23, vendor);

  // 同意前/后的替代批次 x 被召回。
  h.send('recall-lot', { recallId: 'recall-alt-x', lotId: 'cake-alt-x',
    revision: lotRevision(h, 'cake-alt-x'), reason: '替代批次复检不合格召回' }, 25, chief);

  // 取货必须被拒：旧接受不得算作已取，订单与建议状态不变。
  assert.throws(() => h.send('collect-order', { orderId: 'stale', revision: 1, customerRef: 'customer-stale' },
    26, vendor), { code: 'replacement_recalled' });
  let s = h.store.snapshot();
  assert.equal(s.orders.stale.status, 'paid');
  assert.equal(s.replacements['offer-x'].status, 'accepted');
  const altDesk = recallDesk(s, vendor, 'vendor-a').recalls.find(r => r.id === 'recall-alt-x')!;
  assert.equal(altDesk.cases[0].source, 'replacement');
  assert.equal(altDesk.cases[0].complete, false);
  const staleTrace = orderTrace(s, vendor, 'stale');
  assert.ok(staleTrace.nextActions.some(a => a.code === 'replacement_stale' && a.action === 'propose-replacement'));

  // 经办人重新提供 y 批次并显式取代过时建议；旧锁定批次按召回撤下释放。
  h.send('propose-replacement', { offerId: 'offer-y', orderId: 'stale', recallId: 'recall-cake',
    substituteProductId: 'cake-alt', substituteLotId: 'cake-alt-y', cents: 600,
    supersedeOfferId: 'offer-x' }, 27, vendor);
  s = h.store.snapshot();
  assert.equal(s.replacements['offer-x'].status, 'superseded');
  assert.equal(s.lots['cake-alt-x'].withdrawn, 2);
  assert.equal(s.lots['cake-alt-y'].remaining, 2);

  h.send('accept-replacement', { offerId: 'offer-y', revision: 1, paymentRef: 'pay-y' }, 28, vendor);
  s = h.store.snapshot();
  assert.equal(s.replacements['offer-y'].status, 'accepted');
  assert.equal(s.lots['cake-alt-y'].remaining, 1);
  // 同报价延续：沿用首次明确接受的差额凭据，不重复记差额。
  assert.equal(Object.keys(s.adjustments).length, 1);
  assert.equal(s.replacements['offer-y'].adjustmentId, 'adj-offer-x');
  assert.equal(checkSales(s, chief, 'market').consistent, true);

  // 新可用批次交付，以实际批次 y 为准。
  h.send('collect-order', { orderId: 'stale', revision: 1, customerRef: 'customer-stale' }, 30, vendor);
  s = h.store.snapshot();
  assert.equal(s.replacements['offer-y'].status, 'delivered');
  assert.equal(s.replacements['offer-y'].deliveredLotId, 'cake-alt-y');
  assert.equal(s.replacements['offer-x'].status, 'superseded');

  // 替代批次召回单的个案随旧建议被取代而完结。
  h.send('close-recall', { recallId: 'recall-alt-x', revision: 1 }, 31, chief);

  // 原召回中先前已交付的 delivered 订单仍需联络；新批次不能消去已开始的义务。
  assert.throws(() => h.send('close-recall', { recallId: 'recall-cake', revision: 1 }, 32, chief),
    { code: 'recall_pending' });
  h.send('acknowledge-contact', { recallId: 'recall-cake', revision: 1, orderId: 'delivered',
    note: '已告知召回范围与替换/退款办法' }, 33, vendor);
  h.send('close-recall', { recallId: 'recall-cake', revision: 2 }, 34, chief);
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);
  // 批次时间线同样按替换去向闭合：原召回批次、失效替代批次、实际交付批次余额均为 0。
  const finalState = h.store.snapshot();
  assert.equal(lotTimeline(finalState, chief, 'cake-a').balance, 0);
  assert.equal(lotTimeline(finalState, chief, 'cake-alt-x').balance, 0);
  const yTimeline = lotTimeline(finalState, chief, 'cake-alt-y');
  assert.equal(yTimeline.balance, 0);
  assert.equal(yTimeline.replacementRows[0]?.offerId, 'offer-y');
  const finalTrace = orderTrace(finalState, vendor, 'stale');
  const cakeCase = finalTrace.recallCases.find(r => r.recallId === 'recall-cake')!;
  assert.ok(cakeCase.cases.every(c => c.complete));
  const desk = replacementDesk(h.store.snapshot(), vendor, 'vendor-a');
  assert.equal(desk.counts.delivered, 1);
  assert.equal(desk.counts.superseded, 1);
});

test('接受时替代批次已过期则拒绝锁定，随后可改提可用批次', t => {
  const h = setup();
  t.after(() => h.store.close());
  bakery(h);
  h.send('pay-order', combo('exp'), 12, vendor, 'pay-exp');
  h.send('recall-lot', { recallId: 'recall-cake', lotId: 'cake-a', revision: lotRevision(h, 'cake-a'),
    reason: '召回' }, 20, chief);
  // cake-alt-a 有效期 120；把办理时刻推到过期之后：提议用一个会在接受前失效的批次。
  // 这里直接构造过期批次：另收一个 expiresAt=25 的替代批次。
  h.send('receive-lot', { lotId: 'cake-alt-old', productId: 'cake-alt', quantity: 2, expiresAt: 24 }, 21, vendor);
  h.send('propose-replacement', { offerId: 'offer-old', orderId: 'exp', recallId: 'recall-cake',
    substituteProductId: 'cake-alt', substituteLotId: 'cake-alt-old', cents: 600 }, 22, vendor);
  assert.throws(() => h.send('accept-replacement', { offerId: 'offer-old', revision: 1 }, 25, vendor),
    { code: 'substitute_expired' });
  let s = h.store.snapshot();
  assert.equal(s.replacements['offer-old'].status, 'proposed');
  assert.equal(s.lots['cake-alt-old'].remaining, 2);
  assert.equal(Object.keys(s.adjustments).length, 0);
  // 改提仍在保质期的批次并完成接受与取货。
  h.send('propose-replacement', { offerId: 'offer-new', orderId: 'exp', recallId: 'recall-cake',
    substituteProductId: 'cake-alt', substituteLotId: 'cake-alt-a', cents: 600,
    supersedeOfferId: 'offer-old' }, 26, vendor);
  h.send('accept-replacement', { offerId: 'offer-new', revision: 1 }, 27, vendor);
  h.send('collect-order', { orderId: 'exp', revision: 1, customerRef: 'customer-exp' }, 28, vendor);
  s = h.store.snapshot();
  assert.equal(s.orders.exp.status, 'collected');
  assert.equal(s.replacements['offer-new'].status, 'delivered');
  assert.equal(checkSales(s, chief, 'market').consistent, true);
});

test('替换办结并签清各期账单后市集可以闭场，全账核对一致', t => {
  const h = setup();
  t.after(() => h.store.close());
  bakery(h);
  h.send('pay-order', combo('full'), 12, vendor, 'pay-full');
  h.send('issue-merchant-bill', { billId: 'bill-full-orig', stationId: 'vendor-a', from: 0, until: 20,
    references: ['sale-full'], expectedPayable: 1170 }, 20, chief);
  h.send('recall-lot', { recallId: 'recall-full', lotId: 'cake-a', revision: lotRevision(h, 'cake-a'),
    reason: '召回' }, 20, chief);
  h.send('propose-replacement', { offerId: 'offer-full', orderId: 'full', recallId: 'recall-full',
    substituteProductId: 'cake-alt', substituteLotId: 'cake-alt-a', cents: 600 }, 22, vendor);
  h.send('accept-replacement', { offerId: 'offer-full', revision: 1, paymentRef: 'pay-full' }, 23, vendor);
  h.send('collect-order', { orderId: 'full', revision: 1, customerRef: 'customer-full' }, 30, vendor);
  h.send('issue-merchant-bill', { billId: 'bill-full-adj', stationId: 'vendor-a', from: 20, until: 30,
    references: ['pay-full'], expectedPayable: 98 }, 31, chief);
  h.send('close-recall', { recallId: 'recall-full', revision: 1 }, 32, chief);
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);
  assert.deepEqual(reconcileMerchants(h.store.snapshot(), 'market'), []);
  h.send('close-market', { marketId: 'market' }, 101, chief);
  assert.equal(h.store.snapshot().markets.market.status, 'closed');
});

test('替换办理单号重放返回同一回执，拒绝建议后可改走退款', t => {
  const h = setup();
  t.after(() => h.store.close());
  bakery(h);
  h.send('pay-order', combo('alias'), 12, vendor, 'pay-alias');
  h.send('recall-lot', { recallId: 'recall-cake', lotId: 'cake-a', revision: lotRevision(h, 'cake-a'),
    reason: '召回' }, 20, chief);
  const data = { offerId: 'offer-alias', orderId: 'alias', recallId: 'recall-cake',
    substituteProductId: 'cake-alt', substituteLotId: 'cake-alt-a', cents: 600 };
  const first = h.send('offer-replacement', data, 22, vendor, 'cmd-offer-alias');
  const replay = h.send('offer-replacement', data, 22, vendor, 'cmd-offer-alias');
  assert.deepEqual(replay, first);
  assert.equal(h.store.snapshot().replacements['offer-alias'].revision, 1);
  // 顾客拒绝该建议。
  h.send('decline-replacement', { offerId: 'offer-alias', revision: 1, reason: '想要原口味退款' }, 23, vendor);
  assert.equal(h.store.snapshot().replacements['offer-alias'].status, 'declined');
  // 随后选择退受影响部分。
  const refund = value(h, 'refund-affected', { orderId: 'alias', revision: 1, recallId: 'recall-cake',
    refundRef: 'refund-alias' }, 24);
  assert.equal(refund.amount, 500);
  assert.equal(checkSales(h.store.snapshot(), chief, 'market').consistent, true);
});
