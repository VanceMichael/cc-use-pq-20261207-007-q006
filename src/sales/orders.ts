import { recallFor } from '../fulfillment/recall.js';
import { result } from '../core/model.js';
import type { Command,State } from '../core/model.js';
import { station,selling } from '../core/access.js';
import { check,found,id,number,object,only,string,tagList,unused,version } from '../core/validate.js';
import { allocate,releaseAllocation } from './catalogue.js';
import type { Allocation } from './catalogue.js';
import { issueCup } from './loans.js';
import { deliverAcceptedOffers,portionResolvedQuantity } from '../fulfillment/replacement.js';

export interface OrderLine {
  productId: string;
  quantity: number;
  cents: number;
  productName: string;
  cupKind: string|null;
  lots: Allocation[];
}
export interface Order {
  id: string;
  vendorId: string;
  marketId: string;
  customerRef: string;
  lines: OrderLine[];
  loanIds: string[];
  total: number;
  saleRef: string;
  paidAt: number;
  status: 'paid'|'collected'|'cancelled';
  revision: number;
  collectedAt?: number;
  cancelledAt?: number;
  refundRef?: string;
  /** 顾客下单时原已声明的配料限制（禁含配料标签），替代必须逐项符合 */
  restrictions?: string[];
}
interface DrinkCup {
  cupId:string;
  loanId:string;
  paymentId:string;
  paymentRef:string;
}

function cupMaterial(raw:unknown):DrinkCup {
  const row=object(raw);
  only(row,['cupId','loanId','paymentId','paymentRef']);
  return {cupId:id(row.cupId,'杯具'),loanId:id(row.loanId,'借用'),
    paymentId:id(row.paymentId,'押金流水'),paymentRef:id(row.paymentRef,'押金凭证')};
}

function checkReference(state:State,reference:string) {
  check(!Object.values(state.orders).some(row=>row.saleRef===reference||row.refundRef===reference) &&
    !Object.values(state.payments).some(row=>row.reference===reference),
    'reference_reused','该收退凭证已用于其它业务');
}

export function payOrder(state:State,cmd:Command) {
  const data=cmd.data;
  only(data,['orderId','stationId','customerRef','saleRef','paidCents','lines','cups',
    'restrictions','ingredientRestrictions','excludedIngredients','allergens','allergies',
    'dietaryRestrictions','avoidIngredients','forbiddenIngredients']);
  const at=station(state,cmd.actor,id(data.stationId,'经营站'),'vendor');
  selling(found(state.markets,at.marketId,'市集'),cmd.at);
  const orderId=id(data.orderId,'订单');
  unused(state.orders,orderId,'订单');
  const customerRef=id(data.customerRef,'顾客');
  const saleRef=id(data.saleRef,'商品收款凭证');
  checkReference(state,saleRef);
  const restrictionRaw=data.restrictions??data.ingredientRestrictions??data.excludedIngredients??
    data.allergens??data.allergies??data.dietaryRestrictions??data.avoidIngredients??
    data.forbiddenIngredients;
  const restrictions=tagList(restrictionRaw,'配料限制');
  check(Array.isArray(data.lines)&&data.lines.length>0&&data.lines.length<=40,'invalid_lines','商品清单无效',400);
  check(Array.isArray(data.cups)&&data.cups.length<=80,'invalid_cups','杯具清单无效',400);
  const selected=data.lines.map(raw=>{
    const row=object(raw);
    only(row,['productId','revision','quantity']);
    const product=found(state.products,id(row.productId,'商品'),'商品');
    version(row.revision,product.revision);
    check(product.vendorId===at.id,'wrong_vendor','商品属于另一经营站');
    return {product,quantity:number(row.quantity,'数量',1,80)};
  });
  check(new Set(selected.map(x=>x.product.id)).size===selected.length,'duplicate_product','商品行重复');
  const required=new Map<string,number>();
  const total=selected.reduce((sum,row)=>sum+row.product.cents*row.quantity,0);
  check(number(data.paidCents,'商品款',1)===total,'wrong_amount','商品款与已报价不一致');
  for(const {product,quantity} of selected) {
    if(product.cupKind) required.set(product.cupKind,(required.get(product.cupKind)??0)+quantity);
  }
  const cups=data.cups.map(cupMaterial);
  check(new Set(cups.map(row=>row.cupId)).size===cups.length,'duplicate_cup','实物杯具重复');
  check(cups.length===[...required.values()].reduce((sum,n)=>sum+n,0),'cup_count','杯具与饮品数量不一致');
  const supplied=new Map<string,number>();
  for(const details of cups) {
    const cup=found(state.cups,details.cupId,'杯具');
    supplied.set(cup.kind,(supplied.get(cup.kind)??0)+1);
    checkReference(state,details.paymentRef);
    check(details.paymentRef!==saleRef,'reference_reused','商品和押金要分别登记凭证');
  }
  check(supplied.size===required.size&&[...required].every(([key,n])=>supplied.get(key)===n),
    'cup_kind','杯型与所购商品不一致');
  const lines:OrderLine[]=selected.map(({product,quantity})=>({
    productId:product.id,quantity,cents:product.cents,productName:product.name,cupKind:product.cupKind,
    lots:allocate(state,product,quantity,cmd.at)
  }));
  const loanIds:string[]=[];
  for(const details of cups) {
    issueCup(state,{...cmd,data:{...details,stationId:at.id,customerRef}});
    loanIds.push(details.loanId);
  }
  const order:Order={id:orderId,vendorId:at.id,marketId:at.marketId,customerRef,
    lines,loanIds,total,saleRef,paidAt:cmd.at,status:'paid',revision:1,restrictions};
  state.orders[order.id]=order;
  return result(order.id,order);
}

function paidOrder(state:State,cmd:Command) {
  const order=found(state.orders,id(cmd.data.orderId,'订单'),'订单');
  station(state,cmd.actor,order.vendorId,'vendor');
  version(cmd.data.revision,order.revision);
  check(order.status==='paid','order_closed','订单已取货或取消');
  return order;
}

export function collectOrder(state:State,cmd:Command) {
  only(cmd.data,['orderId','revision','customerRef','offerId','replacementId','deliveredLotId']);
  const order=paidOrder(state,cmd);
  check(id(cmd.data.customerRef,'取货凭证')===order.customerRef,'wrong_customer','取货凭证不同');
  for(const line of order.lines) {
    for(const allocation of line.lots) {
      // 已通过替换接受或受影响部分退款了结的原批次份额不再阻挡交货，
      // 其旧明细保持原样，实际交付以替代批次记录为准。
      const resolved=portionResolvedQuantity(state,order.id,allocation.lotId);
      if(resolved>=allocation.quantity) continue;
      const lot=found(state.lots,allocation.lotId,'批次');
      check(!recallFor(state,lot.id),'recalled_order','存在召回批次，不能交货');
      check(lot.expiresAt>cmd.at,'expired_order','已分配批次到期，需取消订单后重新购买');
    }
  }
  for(const offer of Object.values(state.replacements)) {
    if(offer.orderId!==order.id||offer.status!=='accepted') continue;
    const alloc=offer.substituteAllocation??{lotId:offer.substituteLotId,quantity:offer.quantity};
    const lot=found(state.lots,alloc.lotId,'替代批次');
    check(!recallFor(state,lot.id),'replacement_recalled',
      '已同意的替代批次又被召回，请经办人重新提供可用替代');
    check(lot.expiresAt>cmd.at,'replacement_expired',
      '已同意的替代批次未过保质期检查，请经办人重新提供可用替代');
  }
  check(order.loanIds.every(key=>state.loans[key]?.status==='open'),
    'cup_returned','已退还配套杯具的订单不能取货');
  order.status='collected';
  order.collectedAt=cmd.at;
  order.revision+=1;
  deliverAcceptedOffers(state,order.id,cmd.at,cmd.actor.id);
  return result(order.id,order);
}

/** 以替换建议为入口办理取货：校验建议版本与状态后复用订单取货流程。 */
export function collectReplacement(state:State,cmd:Command) {
  only(cmd.data,['offerId','revision','customerRef']);
  const offer=found(state.replacements,id(cmd.data.offerId,'替换建议'),'替换建议');
  station(state,cmd.actor,offer.vendorId,'vendor');
  if(cmd.data.revision!==undefined) version(cmd.data.revision,offer.revision);
  check(offer.status==='accepted','offer_state','只有已明确接受且仍可用的替代可以取货');
  const order=found(state.orders,offer.orderId,'订单');
  const customerRef=cmd.data.customerRef===undefined?order.customerRef:id(cmd.data.customerRef,'取货凭证');
  return collectOrder(state,{...cmd,data:{orderId:order.id,revision:order.revision,customerRef}});
}

export function cancelOrder(state:State,cmd:Command) {
  only(cmd.data,['orderId','revision','refundRef','reason']);
  const order=paidOrder(state,cmd);
  check(order.loanIds.every(key=>['returned','forfeited'].includes(state.loans[key]?.status)),
    'return_cups_first','取消前配套杯具须先结清押金');
  const refundRef=id(cmd.data.refundRef,'商品退款凭证');
  checkReference(state,refundRef);
  const reason=string(cmd.data.reason,'取消原因');
  for(const line of order.lines) {
    for(const alloc of line.lots) {
      // 替换接受或受影响退款已经释放过的份额不重复释放。
      const resolved=Math.min(portionResolvedQuantity(state,order.id,alloc.lotId),alloc.quantity);
      const live=alloc.quantity-resolved;
      if(live>0) releaseAllocation(state,{lotId:alloc.lotId,quantity:live},cmd.at);
    }
  }
  // 已接受但尚未取货的替代预留随整单取消释放，并终止对应建议链。
  for(const offer of Object.values(state.replacements)) {
    if(offer.orderId!==order.id||offer.status!=='accepted'||!offer.substituteAllocation) continue;
    releaseAllocation(state,offer.substituteAllocation,cmd.at);
    offer.status='cancelled';
    offer.revision+=1;
    offer.events.push({at:cmd.at,kind:'cancelled',by:cmd.actor.id,detail:{reason}});
  }
  order.status='cancelled';
  order.cancelledAt=cmd.at;
  order.refundRef=refundRef;
  order.revision+=1;
  return result(order.id,{order,reason,refunded:order.total});
}
