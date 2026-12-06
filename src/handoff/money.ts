import type {Context, Transaction} from '../model.js';
import type {Ledger} from '../ledger.js';
import {amount, choice, key, object, requireThat, role} from '../input.js';

export function balance(store:Ledger, order:string) {
  const moves=store.list('transactions',order);
  const paid=moves.filter(v=>v.kind==='payment').reduce((n,v)=>n+v.amount,0);
  const refunded=moves.filter(v=>v.kind==='refund').reduce((n,v)=>n+v.amount,0);
  return {paid,refunded,net:paid-refunded,moves};
}

export function allocatedTo(store:Ledger, order:string, payment:string) {
  return store.list('releases',order)
    .flatMap(r=>r.allocations??[])
    .filter(a=>a.payment===payment)
    .reduce((n,a)=>n+a.amount,0);
}

export function paymentAvailable(store:Ledger, order:string, payment:Transaction) {
  const refunded=store.list('transactions',order)
    .filter(t=>t.against===payment.id)
    .reduce((n,t)=>n+t.amount,0);
  return payment.amount-refunded-allocatedTo(store,order,payment.id);
}

export function collectMoney(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'cashier','manager');
  const d=object(raw,['id','order','amount','method','externalRef']);
  const order=store.get('orders',key(d.order,'订单'));
  requireThat(order.location===ctx.actor.location || ctx.actor.role==='manager','location','不能跨门店收费',403);
  requireThat(order.quote && ['accepted','cutting','assembly','fitting','finishing','ready'].includes(order.state),
    'payment-stage','当前订单不能收款');
  const quote=store.get('quotes',order.quote);
  requireThat(quote.state==='accepted','payment-stage','没有已生效的报价');
  const net=balance(store,order.id).net;
  const value=amount(d.amount,'收款分');
  requireThat(net+value<=quote.total,'overpayment','净收款不能超过本次确认价');
  const transaction:Transaction={
    id:key(d.id,'收款编号'),
    order:order.id,
    kind:'payment',
    amount:value,
    method:choice(d.method,['cash','card','transfer'],'收款方式'),
    externalRef:key(d.externalRef,'渠道凭单'),
    against:null,at:ctx.at,by:ctx.actor.id
  };
  requireThat(!store.list('transactions').some(x=>x.method===transaction.method&&x.externalRef===transaction.externalRef),
    'payment-reference','渠道凭单已被记账');
  store.insert('transactions',transaction,order.id);
  return {transaction,net:net+value,remaining:quote.total-net-value,currency:quote.currency};
}

export function refundMoney(store:Ledger,ctx:Context,raw:unknown) {
  role(ctx.actor,'cashier','manager');
  const d=object(raw,['id','order','amount','payment','externalRef']);
  const order=store.get('orders',key(d.order,'订单'));
  requireThat(order.location===ctx.actor.location || ctx.actor.role==='manager','location','不能跨门店退款',403);
  requireThat(!['cancelled','delivered'].includes(order.state),'refund-stage','已结案订单不能退款');
  const payment=store.get('transactions',key(d.payment,'原收款'));
  requireThat(payment.order===order.id&&payment.kind==='payment','payment-scope','原收款不属于该订单');
  const value=amount(d.amount,'退款分');
  const available=paymentAvailable(store,order.id,payment);
  requireThat(value<=available,'refund-exceeds','退款超过原凭单未被已交衣件使用的金额');
  const transaction:Transaction={
    id:key(d.id,'退款编号'),order:order.id,kind:'refund',amount:value,
    externalRef:key(d.externalRef,'渠道凭单'),method:payment.method,against:payment.id,at:ctx.at,by:ctx.actor.id
  };
  requireThat(!store.list('transactions').some(x=>x.method===transaction.method&&x.externalRef===transaction.externalRef),
    'payment-reference','渠道凭单已被记账');
  store.insert('transactions',transaction,order.id);
  return {transaction,net:balance(store,order.id).net};
}
