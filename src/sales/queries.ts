import { reconcileMerchants } from '../finance/merchant.js';
import { recallFor } from '../fulfillment/recall.js';
import { portionResolvedQuantity } from '../fulfillment/replacement.js';
import type { Actor,State } from '../core/model.js';
import { manager,station } from '../core/access.js';
import { check,found } from '../core/validate.js';
import { sellable } from './catalogue.js';

export function inventorySales(state:State,who:Actor,stationId:string) {
  const at=station(state,who,stationId,'vendor');
  const products=Object.values(state.products).filter(x=>x.vendorId===at.id)
    .map(product=>{
      const lots=Object.values(state.lots).filter(x=>x.productId===product.id);
      const eligible=sellable(state,product,state.clock);
      return {...product,stock:eligible.reduce((sum,row)=>sum+row.remaining,0),
        expired:lots.filter(x=>x.expiresAt<=state.clock).reduce((sum,row)=>sum+row.remaining,0),
        lots:lots.sort((a,b)=>a.expiresAt-b.expiresAt||a.id.localeCompare(b.id))};
    }).sort((a,b)=>a.id.localeCompare(b.id));
  return {stationId,products};
}

export function pickupDesk(state:State,who:Actor,stationId:string) {
  station(state,who,stationId,'vendor');
  const open=Object.values(state.orders).filter(row=>row.vendorId===stationId && row.status==='paid')
    .sort((a,b)=>a.paidAt-b.paidAt||a.id.localeCompare(b.id));
  return {
    stationId,waiting:open.length,
    orders:open.map(order=>({...order,
      restrictions:order.restrictions??[],
      expiredProducts:order.lines.filter(line=>line.lots.some(a=>state.lots[a.lotId].expiresAt<=state.clock))
        .map(line=>line.productId),
      recalledProducts:order.lines.filter(line=>line.lots.some(a=>recallFor(state,a.lotId))).map(line=>line.productId),
      replacements:Object.values(state.replacements)
        .filter(offer=>offer.orderId===order.id)
        .map(offer=>({id:offer.id,status:offer.status,revision:offer.revision,
          sourceLotId:offer.sourceLotId,substituteLotId:offer.substituteLotId,
          substituteProductId:offer.substituteProductId,quantity:offer.quantity,
          quoteAmount:offer.quoteAmount,deltaCents:offer.deltaCents,
          stale:offer.status==='accepted'&&(
            !state.lots[offer.substituteLotId]||!!recallFor(state,offer.substituteLotId)||
            state.lots[offer.substituteLotId].expiresAt<=state.clock)})),
      affectedRefunds:Object.values(state.adjustments)
        .filter(a=>a.scope==='affected'&&a.orderId===order.id)
        .map(a=>({id:a.id,reference:a.reference,amount:a.amount,sourceLotId:a.sourceLotId})),
      returnedCups:order.loanIds.filter(id=>state.loans[id].status==='returned')
    }))
  };
}

export function receipt(state:State,who:Actor,orderId:string,customerRef:string) {
  const order=found(state.orders,orderId,'订单');
  station(state,who,order.vendorId);
  check(who.role==='manager'||order.customerRef===customerRef,'wrong_customer','取货凭证不匹配',403);
  return {
    order,
    deposits:order.loanIds.map(key=>{
      const loan=found(state.loans,key,'借用');
      return {loanId:key,cupId:loan.cupId,status:loan.status,amount:loan.amount};
    })
  };
}

export function settlementSales(state:State,who:Actor,marketId:string,from:number,until:number) {
  manager(who);
  found(state.markets,marketId,'市集');
  check(from<until,'invalid_range','统计范围无效',400);
  const vendors=Object.values(state.stations).filter(x=>x.marketId===marketId&&x.kind==='vendor');
  const rows=vendors.map(vendor=>{
    const orders=Object.values(state.orders).filter(row=>row.vendorId===vendor.id);
    const byPeriod=orders.filter(row=>row.paidAt>=from&&row.paidAt<until);
    const refunds=orders.filter(row=>row.cancelledAt!==undefined&&row.cancelledAt>=from&&row.cancelledAt<until);
    const collected=orders.filter(row=>row.collectedAt!==undefined&&row.collectedAt>=from&&row.collectedAt<until);
    const adjustments=Object.values(state.adjustments)
      .filter(row=>row.vendorId===vendor.id&&row.at>=from&&row.at<until);
    const adjustmentSale=adjustments.filter(row=>row.kind==='surcharge').reduce((sum,row)=>sum+row.amount,0);
    const adjustmentRefund=adjustments.filter(row=>row.kind==='refund').reduce((sum,row)=>sum+row.amount,0);
    const sale=byPeriod.reduce((sum,row)=>sum+row.total,0)+adjustmentSale;
    const refund=refunds.reduce((sum,row)=>sum+row.total,0)+adjustmentRefund;
    return {vendorId:vendor.id,received:sale,refunded:refund,net:sale-refund,
      orders:byPeriod.map(x=>x.id),refunds:refunds.map(x=>x.id),collected:collected.map(x=>x.id),
      adjustments:adjustments.map(x=>x.id)};
  });
  return {marketId,from,until,vendors:rows};
}

export function checkSales(state:State,who:Actor,marketId:string) {
  manager(who);
  found(state.markets,marketId,'市集');
  const lots=Object.values(state.lots).filter(x=>x.marketId===marketId);
  const orders=Object.values(state.orders).filter(x=>x.marketId===marketId);
  const problems:Array<{id:string;reason:string}>=[];
  const ordered=new Map<string,number>();
  const references=new Set<string>();
  const loans=new Set<string>();
  const paymentReferences=new Set(Object.values(state.payments).map(row=>row.reference));
  for(const order of orders) {
    for(const value of [order.saleRef,order.refundRef]) {
      if(!value) continue;
      if(references.has(value)||paymentReferences.has(value))
        problems.push({id:order.id,reason:'商品款凭证重复'});
      references.add(value);
    }
    const total=order.lines.reduce((sum,row)=>sum+row.quantity*row.cents,0);
    if(total!==order.total) problems.push({id:order.id,reason:'商品款与成交快照不符'});
    for(const line of order.lines) {
      if(line.lots.reduce((sum,row)=>sum+row.quantity,0)!==line.quantity)
        problems.push({id:order.id,reason:'订单分配数量不符'});
      for(const alloc of line.lots) {
        const lot=state.lots[alloc.lotId];
        if(!lot||lot.productId!==line.productId||lot.vendorId!==order.vendorId) {
          problems.push({id:order.id,reason:'库存批次归属不一致'});
          continue;
        }
        if(order.status!=='cancelled') {
          // 已替换接受或受影响退款处置的份额已释放到撤下账，不再计入在途承诺。
          const resolved=Math.min(portionResolvedQuantity(state,order.id,alloc.lotId),alloc.quantity);
          const live=alloc.quantity-resolved;
          if(live>0) ordered.set(lot.id,(ordered.get(lot.id)??0)+live);
        }
      }
    }
    const expected=order.lines.filter(line=>line.cupKind).reduce((sum,line)=>sum+line.quantity,0);
    if(expected!==order.loanIds.length) problems.push({id:order.id,reason:'订单配套杯具数量不符'});
    for(const key of order.loanIds) {
      const loan=state.loans[key];
      if(loans.has(key)||!loan||loan.vendorId!==order.vendorId||loan.customerRef!==order.customerRef||
        (order.status==='cancelled'&&!['returned','forfeited'].includes(loan.status)))
        problems.push({id:order.id,reason:'借用归属或取消结清不一致'});
      loans.add(key);
    }
  }
  // 替换建议锁定的替代批次属于订单承诺：接受/已交付的占用计入批次闭合。
  for(const offer of Object.values(state.replacements)) {
    const sub=offer.substituteAllocation;
    if((offer.status==='accepted'||offer.status==='delivered')&&sub) {
      ordered.set(sub.lotId,(ordered.get(sub.lotId)??0)+sub.quantity);
    }
    const order=state.orders[offer.orderId];
    if(!order||order.marketId!==marketId) problems.push({id:offer.id,reason:'替换建议缺少原订单'});
    if(!state.lots[offer.sourceLotId]||!state.lots[offer.substituteLotId])
      problems.push({id:offer.id,reason:'替换记录引用的批次不存在'});
    if(offer.deltaCents!==offer.quoteAmount-offer.sourceAmount)
      problems.push({id:offer.id,reason:'替换报价差额计算不符'});
    if((offer.status==='accepted'||offer.status==='delivered')&&!offer.substituteAllocation)
      problems.push({id:offer.id,reason:'已接受替换缺少替代批次锁定'});
    if(offer.status==='delivered'&&!offer.deliveredLotId)
      problems.push({id:offer.id,reason:'已交付替换缺少实际交付批次'});
  }
  for(const adjustment of Object.values(state.adjustments)) {
    if(adjustment.marketId!==marketId) continue;
    if(references.has(adjustment.reference)||paymentReferences.has(adjustment.reference))
      problems.push({id:adjustment.id,reason:'差额或退款凭证重复'});
    references.add(adjustment.reference);
    if(!Number.isSafeInteger(adjustment.amount)||adjustment.amount<=0)
      problems.push({id:adjustment.id,reason:'差额凭据金额无效'});
    if(!state.orders[adjustment.orderId]) problems.push({id:adjustment.id,reason:'差额凭据缺少原订单'});
    if(adjustment.scope==='affected'&&(!adjustment.sourceLotId||!adjustment.sourceQuantity))
      problems.push({id:adjustment.id,reason:'受影响退款缺少批次份额'});
  }
  for(const lot of lots) {
    if(lot.quantity!==lot.remaining+lot.withdrawn+(ordered.get(lot.id)??0))
      problems.push({id:lot.id,reason:'批次数量不能闭合'});
  }
  for(const finding of reconcileMerchants(state,marketId)) problems.push({id:finding.bill,reason:finding.message});
  return {marketId,consistent:problems.length===0,problems};
}
