import type {Context, GarmentReturn, Order, Release, Settlement} from '../model.js';
import type {Ledger} from '../ledger.js';
import {amount, choice, key, list, number, object, requireThat, role, text, unique} from '../input.js';
import {acceptedQuote, orderFor} from '../orders/commitments.js';
import {balance, paymentAvailable} from './money.js';
import {custodyOf, latestRelease, releasesFor, requireInStore} from './custody.js';
import {pending} from '../workroom/interventions.js';
import {currentCheck} from '../workroom/fitting.js';

export function currentSettlement(store:Ledger, order:string, garment:number): Settlement|null {
  const rows=store.list('settlements',order).filter(s=>s.garment===garment);
  if (!rows.length) return null;
  return rows.reduce((a,b)=>a.at>b.at||(a.at===b.at&&a.id>b.id)?a:b);
}

export function garmentGate(store:Ledger, order:Order, garment:number) {
  const errors:string[]=[];
  if (currentCheck(store,order.id,garment)?.result!=='pass') errors.push('inspection');
  if (pending(store,order.id,garment,'release').length) errors.push('intervention');
  const settlement=currentSettlement(store,order.id,garment);
  if (!settlement) errors.push('settlement');
  return {ready:!errors.length,errors,amount:settlement?.amount??null};
}

export function readinessForRelease(store:Ledger, order:Order) {
  if (!order.quote) return {ready:false,errors:['quote'],remaining:null,garments:0,pending:0};
  const quote=store.get('quotes',order.quote);
  const remaining=Math.max(0,quote.total-balance(store,order.id).net);
  const errors=new Set<string>();
  if (quote.state!=='accepted') errors.add('quote');
  if (remaining!==0) errors.add('balance');
  let passed=0, awaiting=0;
  for (let garment=1;garment<=quote.quantity;garment++) {
    if (currentCheck(store,order.id,garment)?.result==='pass') passed++;
    if (custodyOf(store,order.id,garment)==='customer') continue;
    awaiting++;
    for (const error of garmentGate(store,order,garment).errors) errors.add(error);
  }
  return {ready:!errors.size,errors:[...errors],remaining,garments:passed,pending:awaiting};
}

export function settleGarment(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','manager');
  const d=object(raw,['id','order','garment','amount']);
  const order=orderFor(store,ctx,d.order);
  const quote=acceptedQuote(store,order);
  requireThat(!['cancelled','delivered'].includes(order.state),'settle-stage','已结案订单不能确认衣件金额');
  const garment=number(d.garment,'衣件',1,quote.quantity);
  requireThat(!releasesFor(store,order.id,garment).length,'settle-released','已交付衣件的认可金额不能改');
  const value=number(d.amount,'衣件金额',0,quote.total);
  let confirmed=0;
  for (let other=1;other<=quote.quantity;other++) {
    if (other!==garment) confirmed+=currentSettlement(store,order.id,other)?.amount??0;
  }
  requireThat(confirmed+value<=quote.total,'settle-exceeds','各件认可金额合计超过订单确认价');
  const settlement:Settlement={
    id:key(d.id,'金额确认'),order:order.id,garment,amount:value,by:ctx.actor.id,at:ctx.at
  };
  store.insert('settlements',settlement,order.id);
  return {settlement,orderTotal:quote.total,confirmed:confirmed+value};
}

export function returnGarment(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','manager');
  const d=object(raw,['id','order','garment','release','reason']);
  const order=orderFor(store,ctx,d.order);
  requireThat(order.state!=='cancelled','return-stage','已取消订单不能登记送回');
  const quote=acceptedQuote(store,order);
  const garment=number(d.garment,'衣件',1,quote.quantity);
  const release=store.get('releases',key(d.release,'交付凭单'));
  requireThat(release.order===order.id&&release.garment===garment,'release-scope','凭单不属于该衣件');
  requireThat(latestRelease(store,order.id,garment)?.id===release.id,'return-order','须按该件最近一次交付办理送回');
  requireThat(custodyOf(store,order.id,garment)==='customer','garment-present','该件当前仍在门店保管');
  const row:GarmentReturn={
    id:key(d.id,'送回记录'),order:order.id,garment,release:release.id,
    reason:text(d.reason,'送回情况'),at:ctx.at,by:ctx.actor.id
  };
  return store.insert('returns',row,order.id);
}

function readAllocations(raw:unknown) {
  return unique(list(raw,0,20,item=>{
    const d=object(item,['payment','amount']);
    return {payment:key(d.payment,'原收款'),amount:amount(d.amount,'抵用分')};
  }),x=>x.payment);
}

export function releaseOrder(store:Ledger, ctx:Context, raw:unknown) {
  role(ctx.actor,'desk','manager');
  const d=object(raw,['id','order','garment','channel','collector','allocations'],['appointment']);
  const order=orderFor(store,ctx,d.order);
  const quote=acceptedQuote(store,order);
  const garment=number(d.garment,'衣件',1,quote.quantity);
  requireThat(['fitting','finishing','ready'].includes(order.state),'release-stage','订单当前阶段不能交付');
  requireInStore(store,order.id,garment);
  const gate=garmentGate(store,order,garment);
  requireThat(gate.ready,'release-gate','该件尚不能交付：'+gate.errors.join(', '));
  const channel=choice(d.channel,['counter','local-courier'],'交付方式');
  let appointment:string|null=null;
  if (channel==='counter') {
    requireThat(d.appointment!==undefined,'collection-visit','柜台交付须登记本人取衣到店');
    appointment=key(d.appointment,'取衣预约');
    const slot=store.get('appointments',appointment);
    requireThat(slot.order===order.id && slot.type==='collection'&&slot.state==='checked-in',
      'collection-visit','须本人办理本订单取衣到店');
    requireThat(ctx.actor.id===slot.person || ctx.actor.role==='manager','collection-staff','由接待取衣人员办理',403);
  } else {
    requireThat(d.appointment===undefined,'courier-visit','配送交接不使用到店预约');
  }
  const allocations=readAllocations(d.allocations);
  const total=allocations.reduce((n,a)=>n+a.amount,0);
  requireThat(total===gate.amount,'release-balance','抵用合计须等于该件认可金额');
  for (const allocation of allocations) {
    const payment=store.get('transactions',allocation.payment);
    requireThat(payment.order===order.id&&payment.kind==='payment','payment-scope','抵用凭单不属于该订单收款');
    requireThat(allocation.amount<=paymentAvailable(store,order.id,payment),
      'release-balance','收款凭单未被已交衣件使用的份额不足：'+payment.id);
  }
  const receipt:Release={
    id:key(d.id,'交付凭单'),order:order.id,garment,channel,collector:text(d.collector,'领取人或交接凭单'),
    appointment,allocations,amount:total,pieces:1,at:ctx.at,by:ctx.actor.id
  };
  store.insert('releases',receipt,order.id);
  if (appointment) {
    const slot=store.get('appointments',appointment);
    store.update('appointments',{...slot,state:'finished',completedAt:ctx.at,revision:slot.revision+1,
      reason:'取衣签收'});
  }
  const complete=Array.from({length:quote.quantity},(_,i)=>i+1)
    .every(n=>releasesFor(store,order.id,n).length>0);
  const updated=store.update('orders',{...order,
    state:complete?'delivered':order.state,
    deliveredAt:complete?ctx.at:order.deliveredAt,
    updatedAt:ctx.at});
  return {receipt,order:updated,promisedAt:order.promisedAt,
    delay:order.promisedAt===null?null:Math.max(0,ctx.at-order.promisedAt)};
}

export function collectionView(store:Ledger, order:Order) {
  const quote=order.quote?store.get('quotes',order.quote):null;
  const appointments=store.list('appointments',order.id).filter(x=>x.type==='collection');
  const receipts=store.list('releases',order.id);
  const returns=store.list('returns',order.id);
  const garments=quote?Array.from({length:quote.quantity},(_,i)=>{
    const garment=i+1;
    const custody=custodyOf(store,order.id,garment);
    const receipt=latestRelease(store,order.id,garment);
    const returned=receipt?returns.filter(r=>r.release===receipt.id).at(-1):null;
    return {
      garment,
      custody,
      inspection:currentCheck(store,order.id,garment)?.result??null,
      amount:currentSettlement(store,order.id,garment)?.amount??null,
      allocated:releasesFor(store,order.id,garment)
        .flatMap(r=>r.allocations??[]).reduce((n,a)=>n+a.amount,0),
      receipt:receipt?{id:receipt.id,channel:receipt.channel,at:receipt.at,collector:receipt.collector}:null,
      returnedAt:custody==='store'&&returned?returned.at:null,
      blocked:custody==='store'?garmentGate(store,order,garment).errors:[]
    };
  }):[];
  return {
    order:order.id,
    state:order.state,
    channel:order.channel,
    quantity:quote?.quantity??null,
    readyAt:order.readyAt,
    promisedAt:order.promisedAt,
    deliveredAt:order.deliveredAt,
    gate:readinessForRelease(store,order),
    garments,
    appointments:appointments.map(slot=>({
      id:slot.id,
      state:slot.state,
      revision:slot.revision,
      starts:slot.starts,
      ends:slot.ends,
      arrivedAt:slot.arrivedAt
    })),
    receipts:receipts.map(r=>({
      id:r.id,garment:r.garment,at:r.at,pieces:r.pieces,channel:r.channel,amount:r.amount,
      allocations:r.allocations??[]
    })),
    returns:returns.map(r=>({id:r.id,garment:r.garment,release:r.release,at:r.at}))
  };
}

export function openBalance(store:Ledger,order:Order) {
  const quote=acceptedQuote(store,order);
  const sums=balance(store,order.id);
  const receipts=store.list('releases',order.id);
  const payments=sums.moves.filter(m=>m.kind==='payment').map(p=>{
    const refunded=sums.moves.filter(t=>t.against===p.id).reduce((n,t)=>n+t.amount,0);
    const allocated=receipts.flatMap(r=>r.allocations??[])
      .filter(a=>a.payment===p.id).reduce((n,a)=>n+a.amount,0);
    return {
      id:p.id,method:p.method,externalRef:p.externalRef,amount:p.amount,
      refunded,allocated,available:p.amount-refunded-allocated
    };
  });
  const garments=Array.from({length:quote.quantity},(_,i)=>{
    const garment=i+1;
    return {
      garment,
      amount:currentSettlement(store,order.id,garment)?.amount??null,
      allocated:receipts.filter(r=>r.garment===garment)
        .flatMap(r=>r.allocations??[]).reduce((n,a)=>n+a.amount,0),
      released:receipts.some(r=>r.garment===garment)
    };
  });
  return {
    order:order.id,
    currency:quote.currency,
    total:quote.total,
    deposit:quote.deposit,
    depositRemaining:Math.max(0,quote.deposit-sums.net),
    balance:quote.total-sums.net,
    ...sums,
    garments,
    payments
  };
}
