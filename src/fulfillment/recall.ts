import type { Actor,Command,State } from '../core/model.js';
import { result } from '../core/model.js';
import { manager,station } from '../core/access.js';
import { check,found,id,only,string,unused,version } from '../core/validate.js';

export interface RecallCase {
  orderId: string;
  quantity: number;
  state: 'waiting' | 'collected';
  /** order=原订单批次分配；replacement=已接受替换建议锁定的替代批次 */
  source?: 'order' | 'replacement';
  offerId?: string;
}
export interface Recall {
  id: string;
  marketId: string;
  lotId: string;
  vendorId: string;
  reason: string;
  at: number;
  withdrawn: number;
  affected: RecallCase[];
  done: string[];
  state: 'open' | 'closed';
  revision: number;
}
export function recallLot(state:State,cmd:Command) {
  manager(cmd.actor);
  only(cmd.data,['recallId','lotId','revision','reason']);
  const recallId=id(cmd.data.recallId,'召回单');
  unused(state.recalls,recallId,'召回单');
  const lot=found(state.lots,id(cmd.data.lotId,'批次'),'批次');
  version(cmd.data.revision,lot.revision);
  check(found(state.markets,lot.marketId,'市集').status!=='closed','market_closed','市集已结束');
  check(!Object.values(state.recalls).some(row=>row.lotId===lot.id),'lot_recalled','批次已经召回');
  const affected:RecallCase[]=[];
  for(const order of Object.values(state.orders)) {
    if(order.status==='cancelled'||order.vendorId!==lot.vendorId) continue;
    const quantity=order.lines.flatMap(line=>line.lots).filter(x=>x.lotId===lot.id)
      .reduce((sum,x)=>sum+x.quantity,0);
    if(quantity) affected.push({orderId:order.id,quantity,state:order.status==='paid'?'waiting':'collected',source:'order'});
  }
  // 同意后的替代批次本身被召回时，也要进入召回清单：待取的需重新提供替代，
  // 已交付的仍须登记联络；新的可交货批次不能消去这些义务。
  for(const offer of Object.values(state.replacements)) {
    if(offer.vendorId!==lot.vendorId) continue;
    const allocationLot=offer.substituteAllocation?.lotId??offer.substituteLotId;
    if(allocationLot!==lot.id) continue;
    if(offer.status!=='accepted'&&offer.status!=='delivered') continue;
    const quantity=offer.substituteAllocation?.quantity??offer.quantity;
    const duplicate=affected.some(item=>item.orderId===offer.orderId&&item.source==='replacement');
    if(duplicate) continue;
    affected.push({
      orderId:offer.orderId,quantity,
      state:offer.status==='delivered'?'collected':'waiting',
      source:'replacement',offerId:offer.id
    });
  }
  const row:Recall={
    id:recallId,marketId:lot.marketId,lotId:lot.id,vendorId:lot.vendorId,
    reason:string(cmd.data.reason,'召回依据'),at:cmd.at,withdrawn:lot.remaining,
    affected,done:[],state:'open',revision:1
  };
  lot.withdrawn+=lot.remaining;
  lot.remaining=0;
  lot.revision+=1;
  state.recalls[recallId]=row;
  return result(recallId,row);
}

export function recallFor(state:State,lotId:string) {
  return Object.values(state.recalls).find(row=>row.lotId===lotId);
}

/**
 * 召回个案是否已完结：
 * - 已交付批次：必须完成顾客联络登记；
 * - 替代批次召回的待取个案：旧接受已被新建议取代（释放/重供）即完结；
 * - 原批次召回的待取个案：订单取消，或受影响份额已通过替换接受/部分退款处置。
 */
export function recallCaseComplete(state:State,recall:Recall,item:RecallCase):boolean {
  if(item.state==='collected') return recall.done.includes(item.orderId);
  if(item.source==='replacement'&&item.offerId) {
    const offer=state.replacements[item.offerId];
    return !!offer && offer.status!=='accepted';
  }
  const order=state.orders[item.orderId];
  if(!order||order.status==='cancelled') return true;
  let resolved=0;
  for(const adjustment of Object.values(state.adjustments)) {
    if(adjustment.scope==='affected'&&adjustment.orderId===item.orderId&&
      adjustment.sourceLotId===recall.lotId) resolved+=adjustment.sourceQuantity??0;
  }
  for(const offer of Object.values(state.replacements)) {
    if(offer.orderId===item.orderId&&offer.sourceLotId===recall.lotId&&
      offer.status!=='proposed'&&offer.status!=='declined') resolved+=offer.sourceQuantity;
  }
  return resolved>=item.quantity;
}

export function acknowledgeContact(state:State,cmd:Command) {
  only(cmd.data,['recallId','revision','orderId','note']);
  const recall=found(state.recalls,id(cmd.data.recallId,'召回单'),'召回单');
  station(state,cmd.actor,recall.vendorId,'vendor');
  version(cmd.data.revision,recall.revision);
  const orderId=id(cmd.data.orderId,'订单');
  check(recall.state==='open'&&!recall.done.includes(orderId),'recall_state','不需要再次登记通知');
  check(recall.affected.some(row=>row.orderId===orderId&&row.state==='collected'),
    'not_collected','只有已取货的接触人需要登记通知');
  const note=string(cmd.data.note,'联络结果');
  recall.done.push(orderId);
  recall.revision+=1;
  return result(recall.id,{recall,note});
}

export function closeRecall(state:State,cmd:Command) {
  manager(cmd.actor);
  only(cmd.data,['recallId','revision']);
  const recall=found(state.recalls,id(cmd.data.recallId,'召回单'),'召回单');
  version(cmd.data.revision,recall.revision);
  check(recall.state==='open','recall_state','召回已经闭合');
  const pending=recall.affected.filter(item=>!recallCaseComplete(state,recall,item));
  check(!pending.length,'recall_pending','仍有未取消订单、未完成替换/退款或未联系的已取货人');
  recall.state='closed';
  recall.revision+=1;
  return result(recall.id,recall);
}

export function recallDesk(state:State,who:Actor,stationId:string) {
  const at=station(state,who,stationId,'vendor');
  return {
    stationId,
    recalls:Object.values(state.recalls).filter(row=>row.vendorId===at.id)
      .sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id))
      .map(row=>({...row,cases:row.affected.map(item=>{
        const order=found(state.orders,item.orderId,'订单');
        const complete=recallCaseComplete(state,row,item);
        return {...item,complete,customerRef:order.customerRef};
      })}))
  };
}
