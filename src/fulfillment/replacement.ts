import { result } from '../core/model.js';
import type { Actor, Command, Result, State } from '../core/model.js';
import { station } from '../core/access.js';
import {
  check, found, id, number, only, string, tagList, tagMatches, unused, version
} from '../core/validate.js';
import { recallFor } from './recall.js';
import { releaseAllocation } from '../sales/catalogue.js';

/**
 * 召回批次的替换办理。
 *
 * 原订单明细（承诺、成交价、原批次分配）永不覆盖；替换建议、接受答复、
 * 差额凭据、受影响部分退款和实际交付批次都作为独立记录链保留，
 * 供经办人从原订单回查，并由结算、召回与库存核对共用。
 */

export type OfferStatus =
  | 'proposed'   // 已发建议，等待顾客明确答复
  | 'accepted'   // 顾客已接受报价，替代批次已锁定，待取货
  | 'delivered'  // 已随订单取货实际交付
  | 'superseded' // 被后续可用替代取代（含已同意批次失效后重新提供）
  | 'declined'   // 顾客拒绝该建议
  | 'cancelled';  // 随整单取消而终止

export interface OfferEvent {
  at: number;
  kind: 'proposed' | 'accepted' | 'delivered' | 'superseded' | 'declined' | 'cancelled';
  by: string;
  detail?: Record<string, unknown>;
}

export interface PriceAdjustment {
  id: string;
  orderId: string;
  vendorId: string;
  marketId: string;
  /** refund=退给顾客；surcharge=顾客需实际补缴 */
  kind: 'refund' | 'surcharge';
  /** 始终为正的金额（分） */
  amount: number;
  /** 商户提供或系统登记的收退凭证号 */
  reference: string;
  at: number;
  /** difference=接受报价产生的差额；affected=退掉受影响原部分 */
  scope: 'difference' | 'affected';
  offerId?: string;
  sourceLotId?: string;
  sourceQuantity?: number;
  customerRef?: string;
  reason?: string;
  generated?: boolean;
}

export interface ReplacementOffer {
  id: string;
  orderId: string;
  vendorId: string;
  marketId: string;
  status: OfferStatus;
  revision: number;
  createdAt: number;
  createdBy: string;
  /** 原承诺行快照定位 */
  lineIndex: number;
  sourceProductId: string;
  sourceProductName: string;
  /** 原订单成交单价（冻结，不随替代品现价变化） */
  sourceUnitCents: number;
  sourceLotId: string;
  sourceQuantity: number;
  sourceAmount: number;
  recallId?: string;
  /** 报价中的替代品 */
  substituteProductId: string;
  substituteProductName: string;
  substituteLotId: string;
  /** 报价时冻结的替代单价与报价总额 */
  substituteUnitCents: number;
  quantity: number;
  quoteAmount: number;
  /** quoteAmount - sourceAmount，仅在顾客明确接受后才入账 */
  deltaCents: number;
  /** 下单时原已声明的配料限制快照 */
  restrictions: string[];
  compliant: boolean;
  reason?: string;
  supersedeOfferId?: string;
  customerRef?: string;
  acceptedAt?: number;
  acceptedBy?: string;
  adjustmentId?: string;
  /** 接受时从替代批次锁定的实际分配 */
  substituteAllocation?: { lotId: string; quantity: number };
  deliveredAt?: number;
  deliveredBy?: string;
  /** 替换后以实际交付批次为准 */
  deliveredLotId?: string;
  events: OfferEvent[];
}

type Data = Record<string, unknown>;
type OrderRow = State['orders'][string];
type LineRow = OrderRow['lines'][number];
type AllocRow = LineRow['lots'][number];

function firstDefined(data: Data, keys: string[]): unknown {
  for (const key of keys) {
    if (data[key] !== undefined) return data[key];
  }
  return undefined;
}

function optionalRevision(data: Data, current: number, keys: string[]): void {
  const raw = firstDefined(data, keys);
  if (raw === undefined) return;
  version(raw, current);
}

function ensureReferenceFree(state: State, reference: string): void {
  check(!Object.values(state.orders).some(row => row.saleRef === reference || row.refundRef === reference),
    'reference_reused', '该收退凭证已用于其它商品订单');
  check(!Object.values(state.payments).some(row => row.reference === reference),
    'reference_reused', '该收退凭证已用于押金流水');
  check(!Object.values(state.adjustments).some(row => row.reference === reference),
    'reference_reused', '该差额或退款凭证已登记');
}

/** 某订单在某原批次上已经被替换接受或部分退款了结的数量（只增不减）。 */
export function portionResolvedQuantity(state: State, orderId: string, lotId: string): number {
  let quantity = 0;
  for (const adjustment of Object.values(state.adjustments)) {
    if (adjustment.scope === 'affected' && adjustment.orderId === orderId &&
      adjustment.sourceLotId === lotId) {
      quantity += adjustment.sourceQuantity ?? 0;
    }
  }
  for (const offer of Object.values(state.replacements)) {
    if (offer.orderId === orderId && offer.sourceLotId === lotId &&
      offer.status !== 'proposed' && offer.status !== 'declined') {
      // 曾被接受（含随后因新批次失效而被取代）都意味着原份额已按替换处置，
      // 原批次分配已在接受时释放到撤下账，不能重复释放。
      quantity += offer.sourceQuantity;
    }
  }
  return quantity;
}

/** 仍锁定在有效替代建议上的批次占用（accepted/delivered）。 */
export function activeSubstituteQuantity(state: State, lotId: string): number {
  return Object.values(state.replacements)
    .filter(offer => (offer.status === 'accepted' || offer.status === 'delivered') &&
      offer.substituteAllocation?.lotId === lotId)
    .reduce((sum, offer) => sum + (offer.substituteAllocation?.quantity ?? offer.quantity), 0);
}

export function deliverAcceptedOffers(state: State, orderId: string, at: number, by: string): ReplacementOffer[] {
  const delivered: ReplacementOffer[] = [];
  for (const offer of Object.values(state.replacements)) {
    if (offer.orderId !== orderId || offer.status !== 'accepted') continue;
    offer.status = 'delivered';
    offer.deliveredAt = at;
    offer.deliveredBy = by;
    offer.deliveredLotId = offer.substituteAllocation?.lotId ?? offer.substituteLotId;
    offer.revision += 1;
    offer.events.push({
      at, kind: 'delivered', by,
      detail: { lotId: offer.deliveredLotId, quantity: offer.quantity }
    });
    delivered.push(offer);
  }
  return delivered;
}

/** 供经营方账单使用的差额/受影响退款交易行，凭证与原订单销售行相互独立。 */
export function adjustmentTradingLines(state: State, stationId: string) {
  return Object.values(state.adjustments)
    .filter(row => row.vendorId === stationId)
    .map(row => ({
      reference: row.reference,
      orderId: row.orderId,
      at: row.at,
      kind: row.kind === 'refund' ? ('refund' as const) : ('sale' as const),
      amount: row.amount
    }));
}

function ingredientConflict(productTags: string[] | undefined, restrictions: string[]): string | null {
  if (!restrictions.length) return null;
  for (const tag of productTags ?? []) {
    if (restrictions.some(banned => tagMatches(tag, banned))) return tag;
  }
  return null;
}

function isOfferStale(offer: ReplacementOffer, state: State): boolean {
  if (offer.status !== 'accepted') return false;
  const lot = state.lots[offer.substituteLotId];
  return !lot || !!recallFor(state, lot.id) || lot.expiresAt <= state.clock;
}

function offerView(offer: ReplacementOffer, state: State) {
  return { ...offer, stale: isOfferStale(offer, state) };
}

interface SourcePortion {
  sourceLotId: string;
  lineIndex: number;
  allocation: AllocRow;
  line: LineRow;
  resolved: number;
  remaining: number;
  recallId?: string;
}

/** 定位订单上受召回影响的原批次份额；显式参数优先，否则在未了结的召回分配中推断。 */
function locateSourcePortion(state: State, data: Data, orderId: string): SourcePortion {
  const order = found(state.orders, orderId, '订单');
  const recallRaw = firstDefined(data, ['recallId']);
  let recallId: string | undefined;
  let explicitLot = firstDefined(data, ['sourceLotId', 'affectedLotId', 'recalledLotId']);
  if (recallRaw !== undefined) {
    const recall = found(state.recalls, id(recallRaw, '召回单'), '召回单');
    recallId = recall.id;
    if (explicitLot === undefined) explicitLot = recall.lotId;
  }
  if (explicitLot === undefined) {
    const lotRaw = firstDefined(data, ['lotId']);
    if (lotRaw !== undefined) {
      const candidate = id(lotRaw, '批次');
      if (recallFor(state, candidate)) explicitLot = candidate;
    }
  }

  const matches: SourcePortion[] = [];
  order.lines.forEach((line, lineIndex) => {
    for (const allocation of line.lots) {
      if (explicitLot !== undefined && allocation.lotId !== explicitLot) continue;
      if (explicitLot === undefined && !recallFor(state, allocation.lotId)) continue;
      const resolved = Math.min(portionResolvedQuantity(state, order.id, allocation.lotId), allocation.quantity);
      matches.push({
        sourceLotId: allocation.lotId, lineIndex, allocation, line,
        resolved, remaining: allocation.quantity - resolved,
        recallId: recallId ?? recallFor(state, allocation.lotId)?.id
      });
    }
  });
  check(matches.length > 0, 'affected_lot', '订单上找不到该召回批次的分配份额');
  if (explicitLot === undefined && matches.length > 1) {
    check(false, 'affected_lot', '订单有多个召回批次，请用 recallId 或 sourceLotId 指定受影响部分');
  }
  const portion = matches[0]!;
  if (recallId !== undefined) {
    const recall = found(state.recalls, recallId, '召回单');
    check(recall.lotId === portion.sourceLotId, 'recall_lot_mismatch', '召回单批次与受影响批次不一致');
  }
  return portion;
}

function resolveSubstitute(state: State, data: Data, order: OrderRow, at: number, quantity: number) {
  const explicitSource = firstDefined(data, ['sourceLotId', 'affectedLotId', 'recalledLotId']);
  const subLotRaw = firstDefined(data,
    ['substituteLotId', 'newLotId', 'replacementLotId', 'replacementBatchId', 'newBatchId',
      'alternativeLotId', 'altLotId', 'targetLotId']);
  let subLotId: string;
  if (subLotRaw !== undefined) {
    subLotId = id(subLotRaw, '替代批次');
  } else {
    const lotRaw = firstDefined(data, ['lotId']);
    check(lotRaw !== undefined, 'missing_substitute', '请指定替代批次 substituteLotId');
    const candidate = id(lotRaw, '替代批次');
    check(candidate !== explicitSource, 'substitute_recalled', '被召回的原批次不能作为替代批次');
    subLotId = candidate;
  }
  const lot = found(state.lots, subLotId, '替代批次');
  check(lot.vendorId === order.vendorId && lot.marketId === order.marketId,
    'wrong_vendor', '替代批次不属于原经营站或市集');
  check(!recallFor(state, lot.id), 'substitute_recalled', '替代批次已被召回，请选择其它可用批次');
  check(lot.expiresAt > at, 'substitute_expired', '替代批次已过保质期检查，请选择其它批次');
  check(lot.remaining >= quantity, 'short_stock', '替代批次可用库存不足');

  const productRaw = firstDefined(data,
    ['substituteProductId', 'newProductId', 'replacementProductId', 'alternativeProductId',
      'replacementProduct', 'productId']);
  const productId = productRaw !== undefined ? id(productRaw, '替代商品') : lot.productId;
  const product = found(state.products, productId, '替代商品');
  check(product.id === lot.productId, 'substitute_mismatch', '替代商品与替代批次不对应');
  check(product.vendorId === order.vendorId, 'wrong_vendor', '替代商品属于另一经营站');
  check(product.active, 'inactive_product', '替代商品已下架');
  return { lot, product };
}

const PROPOSE_KEYS = [
  'offerId', 'proposalId', 'replacementId', 'id', 'orderId', 'revision', 'orderRevision',
  'recallId', 'sourceLotId', 'affectedLotId', 'recalledLotId', 'lotId', 'lineIndex', 'quantity',
  'productId', 'substituteProductId', 'newProductId', 'replacementProductId',
  'alternativeProductId', 'replacementProduct',
  'substituteLotId', 'newLotId', 'replacementLotId', 'replacementBatchId', 'newBatchId',
  'alternativeLotId', 'altLotId', 'targetLotId',
  'cents', 'unitCents', 'priceCents', 'price', 'unitPrice', 'quotedUnitCents',
  'quoteCents', 'quotedCents', 'quoteAmount', 'amount', 'offerCents', 'proposalCents',
  'quotedPrice', 'quoteTotal', 'deltaCents',
  'reason', 'note', 'customerRef',
  'restrictions', 'ingredientRestrictions', 'excludedIngredients', 'allergens', 'allergies',
  'dietaryRestrictions', 'avoidIngredients', 'forbiddenIngredients',
  'supersedeOfferId', 'supersedes', 'previousOfferId', 'replaces', 'oldOfferId', 'reofferOf'
];

export function proposeReplacement(state: State, cmd: Command): Result<ReplacementOffer> {
  const data = cmd.data;
  const known = new Set(PROPOSE_KEYS);
  for (const key of Object.keys(data)) check(known.has(key), 'extra_fields', '未识别字段 ' + key, 400);

  const orderId = id(firstDefined(data, ['orderId']) as string, '订单');
  const order = found(state.orders, orderId, '订单');
  station(state, cmd.actor, order.vendorId, 'vendor');
  check(found(state.markets, order.marketId, '市集').status !== 'closed',
    'market_closed', '市集已结束，不能再办理替换');
  check(order.status !== 'cancelled', 'order_closed', '订单已取消');
  check(order.status === 'paid', 'order_collected',
    '订单已取货；已交到顾客手里的召回批次请走联络登记，不能用替换消去通知义务');
  optionalRevision(data, order.revision, ['revision', 'orderRevision']);

  const portion = locateSourcePortion(state, data, orderId);

  // 同一份额上的既有建议/接受状态处理（先于数量校验，因为失效重供是同一链的延续）。
  const chain = Object.values(state.replacements)
    .filter(offer => offer.orderId === order.id && offer.sourceLotId === portion.sourceLotId)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const explicitSupersede = firstDefined(data,
    ['supersedeOfferId', 'supersedes', 'previousOfferId', 'replaces', 'oldOfferId', 'reofferOf']);
  let superseded: ReplacementOffer | undefined;
  if (explicitSupersede !== undefined) {
    const old = found(state.replacements, id(explicitSupersede, '原替换建议'), '原替换建议');
    check(old.orderId === order.id && old.sourceLotId === portion.sourceLotId,
      'offer_mismatch', '被取代的建议不属于同一受影响部分');
    check(old.status === 'proposed' || old.status === 'accepted', 'offer_state', '原建议已完结，不能取代');
    superseded = old;
  } else {
    const pendingProposed = chain.find(offer => offer.status === 'proposed');
    const activeAccepted = chain.find(offer => offer.status === 'accepted');
    if (pendingProposed) {
      check(false, 'offer_pending', '已有待顾客答复的替换建议，请先登记接受或拒绝');
    }
    if (activeAccepted) {
      if (isOfferStale(activeAccepted, state)) {
        // 已同意的替代批次失效：经办人重新提供时，旧答复自动作废并释放其锁定批次。
        superseded = activeAccepted;
      } else {
        check(false, 'offer_active', '该部分已有被接受且仍可用的替代；若替代批次失效请重新提供');
      }
    }
  }
  const continuation = superseded?.status === 'accepted';
  // 首次处置时只能针对未了结的原份额；失效重供时原份额已在首次接受时释放，
  // 新建议覆盖同一数量，只更换替代批次。
  const quantityBasis = continuation ? superseded!.sourceQuantity : portion.remaining;
  check(quantityBasis > 0, 'portion_resolved', '该受影响部分已经处理，无需再次提议');
  const quantityRaw = firstDefined(data, ['quantity']);
  const quantity = quantityRaw === undefined
    ? quantityBasis
    : number(quantityRaw, '替换数量', 1, quantityBasis);

  if (superseded) {
    if (superseded.status === 'accepted' && superseded.substituteAllocation) {
      releaseAllocation(state, superseded.substituteAllocation, cmd.at);
    }
    superseded.status = 'superseded';
    superseded.revision += 1;
    superseded.events.push({
      at: cmd.at, kind: 'superseded', by: cmd.actor.id,
      detail: { reason: '经办人重新提供可用替代', newOfferRequested: true }
    });
  }

  const { lot: subLot, product: subProduct } = resolveSubstitute(state, data, order, cmd.at, quantity);

  // 配料限制以顾客原订单声明为准；订单没有时才接受本次材料附带的限制清单。
  const restrictionRaw = firstDefined(data,
    ['restrictions', 'ingredientRestrictions', 'excludedIngredients', 'allergens', 'allergies',
      'dietaryRestrictions', 'avoidIngredients', 'forbiddenIngredients']);
  const restrictions = order.restrictions && order.restrictions.length
    ? [...order.restrictions]
    : tagList(restrictionRaw, '配料限制');
  const conflict = ingredientConflict(subProduct.tags, restrictions);
  check(!conflict, 'restriction_conflict',
    '替代品含有顾客原已声明限制的配料：' + (conflict ?? ''));

  const unitRaw = firstDefined(data, ['cents', 'unitCents', 'priceCents', 'price', 'unitPrice', 'quotedUnitCents']);
  const totalRaw = firstDefined(data,
    ['quoteCents', 'quotedCents', 'quoteAmount', 'amount', 'offerCents', 'proposalCents',
      'quotedPrice', 'quoteTotal']);
  let quotedUnit: number;
  let quoteAmount: number;
  if (totalRaw !== undefined) {
    quoteAmount = number(totalRaw, '报价总额', 1, 100_000_000);
    quotedUnit = unitRaw !== undefined
      ? number(unitRaw, '替代单价', 1, 1_000_000)
      : Math.floor(quoteAmount / quantity);
    if (unitRaw !== undefined) {
      check(number(unitRaw, '替代单价', 1, 1_000_000) * quantity === quoteAmount,
        'quote_mismatch', '替代单价与报价总额不一致');
    }
  } else {
    quotedUnit = unitRaw !== undefined
      ? number(unitRaw, '替代单价', 1, 1_000_000)
      : subProduct.cents;
    quoteAmount = quotedUnit * quantity;
  }
  const sourceAmount = portion.line.cents * quantity;
  const deltaCents = quoteAmount - sourceAmount;
  const declaredDelta = firstDefined(data, ['deltaCents']);
  if (declaredDelta !== undefined) {
    check(number(declaredDelta, '报价差额', -100_000_000, 100_000_000) === deltaCents,
      'quote_mismatch', '报价差额与原成交价和报价不一致');
  }

  let customerRef: string | undefined;
  const customerRaw = firstDefined(data, ['customerRef']);
  if (customerRaw !== undefined) {
    customerRef = id(customerRaw, '顾客凭证');
    check(customerRef === order.customerRef, 'wrong_customer', '顾客凭证与原订单不同');
  }
  const reasonRaw = firstDefined(data, ['reason', 'note']);
  const reason = reasonRaw === undefined ? undefined : string(reasonRaw, '替换说明', 200);

  const offerId = id(firstDefined(data, ['offerId', 'proposalId', 'replacementId', 'id']) as string, '替换建议');
  unused(state.replacements, offerId, '替换建议');
  const offer: ReplacementOffer = {
    id: offerId, orderId: order.id, vendorId: order.vendorId, marketId: order.marketId,
    status: 'proposed', revision: 1, createdAt: cmd.at, createdBy: cmd.actor.id,
    lineIndex: portion.lineIndex,
    sourceProductId: portion.line.productId, sourceProductName: portion.line.productName,
    sourceUnitCents: portion.line.cents,
    sourceLotId: portion.sourceLotId, sourceQuantity: quantity, sourceAmount,
    recallId: portion.recallId,
    substituteProductId: subProduct.id, substituteProductName: subProduct.name,
    substituteLotId: subLot.id, substituteUnitCents: quotedUnit,
    quantity, quoteAmount, deltaCents,
    restrictions, compliant: true, reason, customerRef,
    supersedeOfferId: superseded?.id,
    events: [{
      at: cmd.at, kind: 'proposed', by: cmd.actor.id,
      detail: {
        substituteLotId: subLot.id, quoteAmount, sourceAmount, deltaCents, restrictions
      }
    }]
  };
  state.replacements[offer.id] = offer;
  return result(offer.id, offer);
}

const ACCEPT_KEYS = [
  'offerId', 'proposalId', 'replacementId', 'revision', 'offerRevision',
  'customerRef', 'quoteCents', 'acceptedQuoteCents', 'acceptedCents', 'acceptedAmount',
  'acceptedQuote', 'confirmedQuoteCents', 'quoteAmount',
  'refundRef', 'paymentRef', 'surchargeRef', 'differenceRef', 'adjustmentRef', 'note', 'reason'
];

export function acceptReplacement(state: State, cmd: Command) {
  const data = cmd.data;
  only(data, ACCEPT_KEYS);
  const offerId = id(firstDefined(data, ['offerId', 'proposalId', 'replacementId']) as string, '替换建议');
  const offer = found(state.replacements, offerId, '替换建议');
  station(state, cmd.actor, offer.vendorId, 'vendor');
  optionalRevision(data, offer.revision, ['revision', 'offerRevision']);
  check(offer.status === 'proposed', 'offer_state', '该替换建议已经答复，不能重复接受');
  const order = found(state.orders, offer.orderId, '订单');
  check(order.status === 'paid', 'order_closed', '订单已取货或取消，不能再接受替换');

  const customerRaw = firstDefined(data, ['customerRef']);
  if (customerRaw !== undefined) {
    const customerRef = id(customerRaw, '顾客凭证');
    check(customerRef === order.customerRef, 'wrong_customer', '顾客凭证与原订单不同');
    offer.customerRef = customerRef;
  }
  const quoteRaw = firstDefined(data, ['quoteCents', 'acceptedQuoteCents', 'acceptedCents', 'quoteAmount']);
  if (quoteRaw !== undefined) {
    check(number(quoteRaw, '接受报价', 1, 100_000_000) === offer.quoteAmount,
      'quote_changed', '接受金额必须与顾客明确看到的报价一致');
  }

  // 接受时刻重新检查替代批次：召回或未过保质期检查都不能锁定，旧建议不算已取。
  const lot = found(state.lots, offer.substituteLotId, '替代批次');
  check(!recallFor(state, lot.id), 'substitute_recalled',
    '同意的替代批次已被召回，请经办人重新提供可用替代');
  check(lot.expiresAt > cmd.at, 'substitute_expired',
    '同意的替代批次已过保质期检查，请经办人重新提供可用替代');
  check(lot.remaining >= offer.quantity, 'short_stock', '替代批次可用库存不足');
  const conflict = ingredientConflict(state.products[offer.substituteProductId]?.tags, offer.restrictions);
  check(!conflict, 'restriction_conflict',
    '替代商品不符合顾客原已声明的配料限制：' + (conflict ?? ''));

  // 锁定替代批次（与售卖分配同样的库存动作，但挂在替换记录上，不覆盖原订单明细）。
  lot.remaining -= offer.quantity;
  lot.revision += 1;
  offer.substituteAllocation = { lotId: lot.id, quantity: offer.quantity };

  // 失效重供链：新建议取代的是一个已接受过的旧建议。原召回份额在首次接受时
  // 已经释放到撤下账、报价差额也已按当时接受的报价入账，这里只换批次，不重复处置原份额。
  const predecessor = offer.supersedeOfferId ? state.replacements[offer.supersedeOfferId] : undefined;
  const chainContinuation = !!predecessor && predecessor.events.some(event => event.kind === 'accepted');
  if (!chainContinuation) {
    // 释放原召回份额：召回批次释放进入撤下账，不回到可售库存。
    releaseAllocation(state, { lotId: offer.sourceLotId, quantity: offer.sourceQuantity }, cmd.at);
  }
  const priorDelta = chainContinuation && predecessor ? predecessor.deltaCents : 0;
  const bookDelta = chainContinuation ? offer.deltaCents - priorDelta : offer.deltaCents;

  let adjustment: PriceAdjustment | undefined;
  if (chainContinuation && bookDelta === 0 && predecessor?.adjustmentId) {
    // 同一报价条件下重新提供：沿用顾客已明确接受的差额凭据，不重复记差额。
    offer.adjustmentId = predecessor.adjustmentId;
    adjustment = state.adjustments[predecessor.adjustmentId];
  } else if (bookDelta !== 0) {
    // 首次接受记整笔报价差额；失效重供且报价变化时只记本次明确接受的增量。
    const positive = bookDelta > 0;
    const refKeys = positive
      ? ['paymentRef', 'surchargeRef', 'differenceRef', 'adjustmentRef', 'refundRef']
      : ['refundRef', 'differenceRef', 'adjustmentRef', 'paymentRef'];
    const refRaw = firstDefined(data, refKeys);
    let reference: string;
    let generated = false;
    if (refRaw !== undefined) {
      reference = id(refRaw, '差额凭证');
    } else {
      reference = ('diff-' + offer.id).slice(0, 64);
      generated = true;
    }
    ensureReferenceFree(state, reference);
    const adjustmentId = ('adj-' + offer.id).slice(0, 64);
    unused(state.adjustments, adjustmentId, '差额凭据');
    adjustment = {
      id: adjustmentId, orderId: order.id, vendorId: order.vendorId, marketId: order.marketId,
      kind: positive ? 'surcharge' : 'refund', amount: Math.abs(bookDelta),
      reference, at: cmd.at, scope: 'difference', offerId: offer.id,
      customerRef: offer.customerRef, generated,
      reason: chainContinuation
        ? '失效替代批次重新提供时，顾客明确接受的报价增量'
        : (offer.reason ? `替换报价差额（${offer.reason}）` : '顾客明确接受的替换报价差额')
    };
    state.adjustments[adjustment.id] = adjustment;
    offer.adjustmentId = adjustment.id;
  }

  offer.status = 'accepted';
  offer.acceptedAt = cmd.at;
  offer.acceptedBy = cmd.actor.id;
  offer.revision += 1;
  offer.events.push({
    at: cmd.at, kind: 'accepted', by: cmd.actor.id,
    detail: {
      quoteAmount: offer.quoteAmount, deltaCents: offer.deltaCents,
      adjustmentId: offer.adjustmentId, reference: adjustment?.reference
    }
  });
  return result(offer.id, { ...offer, adjustment });
}

const DECLINE_KEYS = ['offerId', 'proposalId', 'replacementId', 'revision', 'offerRevision', 'customerRef', 'reason', 'note'];

export function declineReplacement(state: State, cmd: Command) {
  const data = cmd.data;
  only(data, DECLINE_KEYS);
  const offerId = id(firstDefined(data, ['offerId', 'proposalId', 'replacementId']) as string, '替换建议');
  const offer = found(state.replacements, offerId, '替换建议');
  station(state, cmd.actor, offer.vendorId, 'vendor');
  optionalRevision(data, offer.revision, ['revision', 'offerRevision']);
  check(offer.status === 'proposed', 'offer_state', '该替换建议已经处理');
  const reasonRaw = firstDefined(data, ['reason', 'note']);
  const reason = reasonRaw === undefined ? '顾客不接受该替代建议' : string(reasonRaw, '拒绝原因', 200);
  offer.status = 'declined';
  offer.revision += 1;
  offer.events.push({ at: cmd.at, kind: 'declined', by: cmd.actor.id, detail: { reason } });
  return result(offer.id, offer);
}

const REFUND_KEYS = [
  'refundId', 'adjustmentId', 'id', 'orderId', 'revision', 'orderRevision',
  'recallId', 'sourceLotId', 'affectedLotId', 'recalledLotId', 'lotId', 'lineIndex',
  'quantity', 'refundRef', 'reference', 'amount', 'refundCents', 'refundAmount',
  'reason', 'note', 'customerRef'
];

/** 退掉受召回影响的那部分：按原成交单价退款，订单其余商品与凭证继续有效。 */
export function refundAffected(state: State, cmd: Command) {
  const data = cmd.data;
  only(data, REFUND_KEYS);
  const orderId = id(firstDefined(data, ['orderId']) as string, '订单');
  const order = found(state.orders, orderId, '订单');
  station(state, cmd.actor, order.vendorId, 'vendor');
  check(found(state.markets, order.marketId, '市集').status !== 'closed',
    'market_closed', '市集已结束，不能再办理退款');
  check(order.status !== 'cancelled', 'order_closed', '订单已取消');
  optionalRevision(data, order.revision, ['revision', 'orderRevision']);

  const refundRef = id(firstDefined(data, ['refundRef', 'reference']) as string, '商品退款凭证');
  ensureReferenceFree(state, refundRef);
  const reasonRaw = firstDefined(data, ['reason', 'note']);
  const reason = reasonRaw === undefined ? '召回批次受影响部分退款' : string(reasonRaw, '退款原因', 200);

  const portion = locateSourcePortion(state, data, orderId);
  check(portion.remaining > 0, 'portion_resolved', '该受影响部分已经处理');
  const quantityRaw = firstDefined(data, ['quantity']);
  const quantity = quantityRaw === undefined ? portion.remaining : number(quantityRaw, '退款数量', 1, portion.remaining);
  const amount = portion.line.cents * quantity;
  const declaredAmount = firstDefined(data, ['amount', 'refundCents', 'refundAmount']);
  if (declaredAmount !== undefined) {
    check(number(declaredAmount, '退款金额', 1, 100_000_000) === amount,
      'refund_amount_mismatch', '退款金额必须按原成交单价与受影响数量重核');
  }

  const idRaw = firstDefined(data, ['refundId', 'adjustmentId', 'id']);
  const adjustmentId = idRaw !== undefined ? id(idRaw, '退款凭据') : ('raf-' + refundRef).slice(0, 64);
  unused(state.adjustments, adjustmentId, '退款凭据');

  let customerRef: string | undefined;
  const customerRaw = firstDefined(data, ['customerRef']);
  if (customerRaw !== undefined) {
    customerRef = id(customerRaw, '顾客凭证');
    check(customerRef === order.customerRef, 'wrong_customer', '顾客凭证与原订单不同');
  }

  const adjustment: PriceAdjustment = {
    id: adjustmentId, orderId: order.id, vendorId: order.vendorId, marketId: order.marketId,
    kind: 'refund', amount, reference: refundRef, at: cmd.at, scope: 'affected',
    sourceLotId: portion.sourceLotId, sourceQuantity: quantity, customerRef, reason
  };
  state.adjustments[adjustment.id] = adjustment;
  // 召回来源批次释放进撤下账；原订单行与原成交快照保持不变。
  releaseAllocation(state, { lotId: portion.sourceLotId, quantity }, cmd.at);
  return result(adjustment.id, adjustment);
}

/* -------------------------------- 查询回查 -------------------------------- */

export interface TraceNextAction {
  owner: 'vendor' | 'customer' | 'manager';
  action: string;
  code?: string;
  detail: string;
}

interface RecallCaseItem {
  orderId: string;
  quantity: number;
  state: 'waiting' | 'collected';
  source?: 'order' | 'replacement';
  offerId?: string;
}

function recallCaseComplete(state: State, recallId: string, item: RecallCaseItem): boolean {
  const recall = state.recalls[recallId];
  if (!recall) return false;
  if (item.state === 'collected') return recall.done.includes(item.orderId);
  if (item.source === 'replacement' && item.offerId) {
    const offer = state.replacements[item.offerId];
    return !!offer && offer.status !== 'accepted';
  }
  const order = state.orders[item.orderId];
  if (!order || order.status === 'cancelled') return true;
  return portionResolvedQuantity(state, item.orderId, recall.lotId) >= item.quantity;
}

export function orderTrace(state: State, who: Actor, orderId: string, customerCode = '') {
  const order = found(state.orders, orderId, '订单');
  station(state, who, order.vendorId, 'vendor');
  if (customerCode) {
    check(customerCode === order.customerRef, 'wrong_customer', '取货凭证不匹配', 403);
  }

  const offers = Object.values(state.replacements)
    .filter(offer => offer.orderId === order.id)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const adjustments = Object.values(state.adjustments)
    .filter(row => row.orderId === order.id)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));

  const portions = order.lines.flatMap((line, lineIndex) =>
    line.lots.map(allocation => {
      const lot = state.lots[allocation.lotId];
      const recall = recallFor(state, allocation.lotId);
      const resolvedQuantity = Math.min(portionResolvedQuantity(state, order.id, allocation.lotId), allocation.quantity);
      const portionOffers = offers.filter(offer => offer.sourceLotId === allocation.lotId);
      const portionRefunds = adjustments.filter(row => row.scope === 'affected' && row.sourceLotId === allocation.lotId);
      let disposition: 'pending' | 'replaced' | 'refunded' | 'mixed';
      if (resolvedQuantity === 0) disposition = 'pending';
      else if (resolvedQuantity >= allocation.quantity) {
        disposition = portionOffers.some(o => o.status !== 'proposed' && o.status !== 'declined')
          ? 'replaced' : 'refunded';
      } else disposition = 'mixed';
      return {
        key: `${order.id}|${allocation.lotId}`,
        lineIndex,
        productId: line.productId,
        productName: line.productName,
        unitCents: line.cents,
        cupKind: line.cupKind,
        allocatedQuantity: allocation.quantity,
        lotId: allocation.lotId,
        lot: lot ? {
          id: lot.id, productId: lot.productId, quantity: lot.quantity,
          remaining: lot.remaining, withdrawn: lot.withdrawn, expiresAt: lot.expiresAt, revision: lot.revision
        } : null,
        recall: recall ? { id: recall.id, state: recall.state, reason: recall.reason, at: recall.at } : null,
        resolvedQuantity,
        disposition,
        offers: portionOffers.map(offer => offerView(offer, state)),
        refunds: portionRefunds
      };
    }));

  // 涉及的每一个批次（原分配批次 + 替代批次）的实际去向。
  const lotIds = new Set<string>();
  for (const line of order.lines) for (const alloc of line.lots) lotIds.add(alloc.lotId);
  for (const offer of offers) lotIds.add(offer.substituteLotId);
  const batches = [...lotIds].sort().map(lotId => {
    const lot = state.lots[lotId];
    const destinations: Array<Record<string, unknown>> = [];
    for (const other of Object.values(state.orders)) {
      for (const line of other.lines) {
        for (const alloc of line.lots) {
          if (alloc.lotId !== lotId) continue;
          destinations.push({
            orderId: other.id, role: 'original', quantity: alloc.quantity,
            orderStatus: other.status, customerRef: other.customerRef,
            paidAt: other.paidAt, collectedAt: other.collectedAt, cancelledAt: other.cancelledAt
          });
        }
      }
    }
    for (const offer of Object.values(state.replacements)) {
      if (offer.substituteLotId !== lotId) continue;
      destinations.push({
        orderId: offer.orderId, role: 'replacement', offerId: offer.id,
        quantity: offer.substituteAllocation?.quantity ?? offer.quantity,
        offerStatus: offer.status,
        customerRef: offer.customerRef ?? state.orders[offer.orderId]?.customerRef,
        createdAt: offer.createdAt, acceptedAt: offer.acceptedAt, deliveredAt: offer.deliveredAt
      });
    }
    const recall = recallFor(state, lotId);
    return {
      lotId,
      lot: lot ? {
        id: lot.id, productId: lot.productId, quantity: lot.quantity,
        remaining: lot.remaining, withdrawn: lot.withdrawn, expiresAt: lot.expiresAt
      } : null,
      recall: recall ? { id: recall.id, state: recall.state, reason: recall.reason } : null,
      destinations
    };
  });

  const recallCases = Object.values(state.recalls)
    .filter(recall => recall.affected.some(item => item.orderId === order.id))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .map(recall => ({
      recallId: recall.id, lotId: recall.lotId, state: recall.state, reason: recall.reason, at: recall.at,
      cases: recall.affected.filter(item => item.orderId === order.id).map(item => ({
        ...item,
        contacted: recall.done.includes(order.id),
        complete: recallCaseComplete(state, recall.id, item as RecallCaseItem)
      }))
    }));

  const billedReferences = new Set(Object.values(state.merchantBills)
    .flatMap(bill => bill.lines.map(line => line.reference)));
  const nextActions = buildNextActions(state, order, portions, offers, recallCases, adjustments, billedReferences);

  const stationRow = state.stations[order.vendorId];
  return {
    orderId: order.id,
    customerRef: order.customerRef,
    restrictions: order.restrictions ?? [],
    order,
    originalCommitment: {
      total: order.total, saleRef: order.saleRef, paidAt: order.paidAt,
      lines: order.lines
    },
    portions,
    offers: offers.map(offer => offerView(offer, state)),
    adjustments,
    batches,
    recallCases,
    nextActions,
    responsible: {
      role: 'vendor' as const,
      stationId: order.vendorId,
      operator: stationRow?.operator ?? null,
      marketId: order.marketId,
      hint: '替换提议、接受登记、取货与联络由原经营站经办人办理；差额账单与召回闭合由主管处理'
    }
  };
}

type TracePortions = ReturnType<typeof orderTrace>['portions'];
type TraceRecallCases = ReturnType<typeof orderTrace>['recallCases'];

function buildNextActions(
  state: State,
  order: OrderRow,
  portions: TracePortions,
  offers: ReplacementOffer[],
  recallCases: TraceRecallCases,
  adjustments: PriceAdjustment[],
  billedReferences: Set<string>
): TraceNextAction[] {
  const actions: TraceNextAction[] = [];
  for (const portion of portions) {
    if (portion.recall && portion.disposition === 'pending') {
      const pending = offers.find(o => o.sourceLotId === portion.lotId && o.status === 'proposed');
      if (pending) {
        actions.push({
          owner: 'customer', action: 'accept-replacement',
          detail: `替换建议 ${pending.id} 已发出（报价差额 ${pending.deltaCents} 分），等待顾客明确接受或改选退款`
        });
      } else {
        actions.push({
          owner: 'vendor', action: 'propose-replacement',
          detail: `批次 ${portion.lotId} 被召回，${portion.allocatedQuantity - portion.resolvedQuantity} 份原承诺未处置：发送符合配料限制的替换建议，或办理 refund-affected`
        });
      }
    }
    for (const offer of offers.filter(o => o.sourceLotId === portion.lotId)) {
      if (offer.status === 'proposed') {
        actions.push({
          owner: 'customer', action: 'accept-replacement', code: 'awaiting_acceptance',
          detail: `建议 ${offer.id} 待顾客答复；只有明确接受后才记差额 ${offer.deltaCents} 分`
        });
      } else if (offer.status === 'accepted') {
        if (isOfferStale(offer, state)) {
          actions.push({
            owner: 'vendor', action: 'propose-replacement', code: 'replacement_stale',
            detail: `已接受的替代批次 ${offer.substituteLotId} 又被召回或未过保质期检查；须重新提供可用替代，旧答复不算已取货`
          });
        } else if (order.status === 'paid') {
          actions.push({
            owner: 'vendor', action: 'collect-order', code: 'ready_to_collect',
            detail: `替代批次 ${offer.substituteLotId} 已锁定，顾客凭原取货凭证领取时办理 collect-order`
          });
        }
      } else if (offer.status === 'superseded') {
        const newer = offers.find(o => o.supersedeOfferId === offer.id ||
          (o.sourceLotId === offer.sourceLotId && o.status === 'accepted'));
        if (newer) {
          actions.push({
            owner: 'vendor', action: 'collect-order',
            detail: `旧建议 ${offer.id} 已被 ${newer.id} 取代，以新替代批次 ${newer.substituteLotId} 为准`
          });
        }
      }
    }
  }
  for (const recallCase of recallCases) {
    for (const item of recallCase.cases) {
      if (item.state === 'collected' && !item.contacted) {
        actions.push({
          owner: 'vendor', action: 'acknowledge-contact', code: 'contact_pending',
          detail: `召回 ${recallCase.recallId} 中已交到顾客手里的批次仍需登记联络；新替代批次不能消除该义务`
        });
      }
      if (item.state === 'waiting' && !item.complete) {
        actions.push({
          owner: 'vendor', action: 'resolve_affected', code: 'case_open',
          detail: `召回 ${recallCase.recallId} 的未取货份额尚未完成替换或退款处置`
        });
      }
    }
    if (recallCase.state === 'open' && recallCase.cases.every(c => c.complete)) {
      actions.push({
        owner: 'manager', action: 'close-recall', code: 'recall_closable',
        detail: `召回 ${recallCase.recallId} 的联络与受影响份额均已完结，主管可闭合召回单`
      });
    }
  }
  for (const adjustment of adjustments) {
    if (!billedReferences.has(adjustment.reference)) {
      actions.push({
        owner: 'manager', action: 'issue-merchant-bill', code: 'adjustment_unbilled',
        detail: `差额/退款凭证 ${adjustment.reference}（${adjustment.amount} 分）尚未签入经营方账单，可在实际发生期间结算`
      });
    }
  }
  return actions;
}

/** 为原订单列出可发替换建议的合规候选商品与可用批次（供经办人草拟提议）。 */
export function replacementSuggestions(state: State, who: Actor, orderId: string) {
  const order = found(state.orders, orderId, '订单');
  station(state, who, order.vendorId, 'vendor');
  const restrictions = order.restrictions ?? [];
  const clock = state.clock;
  const sources = order.lines.flatMap((line, lineIndex) =>
    line.lots.filter(allocation => recallFor(state, allocation.lotId)).map(allocation => ({
      lineIndex,
      lotId: allocation.lotId,
      productId: line.productId,
      productName: line.productName,
      unitCents: line.cents,
      quantity: allocation.quantity,
      resolvedQuantity: Math.min(portionResolvedQuantity(state, order.id, allocation.lotId), allocation.quantity)
    })));
  const candidates = Object.values(state.products)
    .filter(product => product.vendorId === order.vendorId && product.active)
    .map(product => {
      const conflictTag = ingredientConflict(product.tags, restrictions);
      const stockLots = Object.values(state.lots)
        .filter(lot => lot.productId === product.id && lot.remaining > 0 &&
          lot.expiresAt > clock && !recallFor(state, lot.id))
        .sort((a, b) => a.expiresAt - b.expiresAt || a.receivedAt - b.receivedAt ||
          a.id.localeCompare(b.id))
        .map(lot => ({ lotId: lot.id, remaining: lot.remaining, expiresAt: lot.expiresAt }));
      return {
        productId: product.id, name: product.name, cents: product.cents, tags: product.tags ?? [],
        compliant: !conflictTag, conflictTag, stockLots
      };
    })
    .filter(candidate => candidate.stockLots.length > 0)
    .sort((a, b) => a.productId.localeCompare(b.productId));
  return { orderId, customerRef: order.customerRef, restrictions, clock, sources, candidates };
}

export function replacementDesk(state: State, who: Actor, stationId: string) {
  const at = station(state, who, stationId, 'vendor');
  const offers = Object.values(state.replacements)
    .filter(offer => offer.vendorId === at.id)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map(offer => {
      const order = state.orders[offer.orderId];
      return {
        ...offer,
        customerRef: offer.customerRef ?? order?.customerRef,
        orderStatus: order?.status,
        stale: isOfferStale(offer, state),
        nextOwner: deskOwner(offer),
        nextAction: deskAction(offer, state, order?.status)
      };
    });
  const adjustments = Object.values(state.adjustments)
    .filter(row => row.vendorId === at.id)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const counts = {
    proposed: offers.filter(o => o.status === 'proposed').length,
    accepted: offers.filter(o => o.status === 'accepted' && !o.stale).length,
    stale: offers.filter(o => o.status === 'accepted' && o.stale).length,
    delivered: offers.filter(o => o.status === 'delivered').length,
    superseded: offers.filter(o => o.status === 'superseded').length,
    declined: offers.filter(o => o.status === 'declined').length,
    refunds: adjustments.filter(a => a.kind === 'refund').length,
    surcharges: adjustments.filter(a => a.kind === 'surcharge').length
  };
  return { stationId: at.id, clock: state.clock, counts, offers, adjustments };
}

function deskOwner(offer: ReplacementOffer): TraceNextAction['owner'] {
  if (offer.status === 'proposed') return 'customer';
  if (offer.status === 'accepted') return 'vendor';
  return 'manager';
}

function deskAction(offer: ReplacementOffer, state: State, orderStatus?: string): string {
  if (offer.status === 'proposed') return 'await customer accept-replacement or refund-affected';
  if (offer.status === 'accepted') {
    if (isOfferStale(offer, state)) return 'propose-replacement (re-provide usable substitute)';
    return orderStatus === 'paid' ? 'collect-order at pickup' : 'order already collected';
  }
  if (offer.status === 'delivered') return 'delivered via ' + (offer.deliveredLotId ?? offer.substituteLotId);
  if (offer.status === 'superseded') return 'superseded by newer offer';
  if (offer.status === 'declined') return 'declined';
  return offer.status;
}
