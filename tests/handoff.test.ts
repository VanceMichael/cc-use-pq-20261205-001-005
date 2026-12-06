import assert from 'node:assert/strict';
import {test} from 'node:test';
import {accepted,appointment,cutFor,finishWork,fit,fitVisit,harness,inspect,registerCalendar,start}
  from './harness.js';

const labour=5000;

function garmentAmounts(offer:any) {
  const cost=(g:number)=>offer.pieces.filter((p:any)=>p.garment===g)
    .reduce((n:number,p:any)=>n+Math.ceil((p.end-p.start)*p.unitPrice/1000),0)+labour;
  return [0,cost(1),cost(2),cost(3)];
}

async function produceAll(h:any, offer:any) {
  await registerCalendar(h);
  for (const g of [1,2,3]) await h.command('cut1','cut',cutFor(offer,g,'assembly-'+g));
  for (const g of [1,2,3]) await finishWork(h,'assembly-'+g);
  for (const g of [1,2,3]) {
    await fitVisit(h,'fit-visit-'+g,start+1200*g);
    await h.command('fit1','fitting',fit('fitting-'+g,'fit-visit-'+g,g));
    await h.command('fit1','visit-close',{id:'fit-visit-'+g,revision:2,outcome:'finished',reason:'试穿完成'});
  }
  for (const g of [1,2,3]) {
    await h.command('cut1','finish-issue',{order:'o1',garment:g,ticket:'finish-'+g,assigned:'cut1'});
    await finishWork(h,'finish-'+g);
  }
}

test('三件订单按件交付：先取一件、一件退款暂不取、一件转配送',async t=>{
  const h=await harness();
  t.after(h.cleanup);
  const offer=await accepted(h,3,1);
  const amounts=garmentAmounts(offer);
  const total=offer.quote.total;
  const deposit=offer.quote.deposit;
  assert.equal(amounts[1]+amounts[2]+amounts[3],total);
  assert.ok(amounts[1]>deposit,'首件金额应超过已付定金，需要动用尾款凭单');
  await produceAll(h,offer);
  await h.command('inspect1','inspection',inspect('check-1','finish-1',1));
  await h.command('inspect1','inspection',inspect('check-2','finish-2',2));

  // 顾客认可第一、三件金额；第二件最后工费尚未确认
  await h.command('desk1','garment-settle',{id:'settle-1',order:'o1',garment:1,amount:amounts[1]});
  await h.command('desk1','garment-settle',{id:'settle-3',order:'o1',garment:3,amount:amounts[3]});
  await h.command('desk1','garment-settle',{id:'settle-2x',order:'o1',garment:2,
    amount:total-amounts[1]-amounts[3]+1},'settle-exceeds');

  // 只拦住对应的件：余额不足 / 人未到 / 未复验，各自只影响当前那件
  await h.command('desk1','release',{id:'r-early',order:'o1',garment:1,channel:'local-courier',
    collector:'快递交接单',allocations:[{payment:'pay1',amount:deposit}]},'release-balance');
  await h.command('desk1','visit-book',appointment('pickup1','collection',start+5000));
  await h.command('desk1','release',{id:'r-absent',order:'o1',garment:1,channel:'counter',
    collector:'顾客本人',appointment:'pickup1',allocations:[{payment:'pay1',amount:deposit}]},
    'collection-visit');
  const unchecked=await h.command('desk1','release',{id:'r-unchecked',order:'o1',garment:3,
    channel:'local-courier',collector:'快递交接单',allocations:[]},'release-gate');
  assert.match(unchecked.message,/inspection/);

  // 第三件复检通过，订单整体就绪；尾款仍按整单入账
  const ready=await h.command('inspect1','inspection',inspect('check-3','finish-3',3));
  assert.equal(ready.state,'ready');
  await h.command('cash1','payment',{id:'pay2',order:'o1',amount:total-deposit,
    method:'card',externalRef:'card-2'});

  // 第一件：本人到店，柜台签收，定金与尾款两张凭单共同抵用
  h.advance(start+5000);
  await h.command('desk1','visit-arrive',{id:'pickup1',revision:1});
  const first=await h.command('desk1','release',{id:'receipt-1',order:'o1',garment:1,
    channel:'counter',collector:'顾客本人',appointment:'pickup1',allocations:[
      {payment:'pay1',amount:deposit},
      {payment:'pay2',amount:amounts[1]-deposit}
    ]});
  assert.equal(first.receipt.amount,amounts[1]);
  assert.equal(first.order.state,'ready');
  assert.equal(first.order.deliveredAt,null);

  // 已取件保持原签收：改约、补款、再确认金额都不能把它重新交一次
  await h.command('desk1','release',{id:'r-again',order:'o1',garment:1,channel:'local-courier',
    collector:'快递交接单',allocations:[{payment:'pay2',amount:amounts[1]}]},'garment-away');
  await h.command('desk1','garment-settle',{id:'settle-1b',order:'o1',garment:1,amount:amounts[1]},
    'settle-released');
  await h.command('inspect1','intervention-open',{id:'issue-g1',order:'o1',garment:1,
    category:'damage',detail:'疑似勾丝'},'garment-away');
  await h.command('inspect1','inspection',inspect('check-1x','finish-1',1),'garment-away');

  // 余件仍在门店保管，质验员可以正常发起返工例外
  await h.command('inspect1','intervention-open',{id:'issue-g2',order:'o1',garment:2,
    category:'damage',detail:'内衬接缝待复查'});
  const blockedView=await h.query('desk1','orders/o1/collection');
  assert.deepEqual(blockedView.garments.find((g:any)=>g.garment===2).blocked,['intervention','settlement']);
  await h.command('manager1','intervention-close',{id:'issue-g2',resolution:'复查后无异常'});

  // 第二件退款后暂不取：只能退确实未被已交件使用的份额
  await h.command('cash1','refund',{id:'rf-pay1',order:'o1',payment:'pay1',amount:1,
    externalRef:'credit-1'},'refund-exceeds');
  await h.command('cash1','refund',{id:'rf-over',order:'o1',payment:'pay2',
    amount:total-amounts[1]+1,externalRef:'credit-2'},'refund-exceeds');
  const refund=await h.command('cash1','refund',{id:'rf-2',order:'o1',payment:'pay2',
    amount:amounts[2],externalRef:'credit-2'});
  assert.equal(refund.net,total-amounts[2]);

  // 补款与新取衣预约都不影响第一件的原签收
  await h.command('cash1','payment',{id:'pay3',order:'o1',amount:100,method:'cash',externalRef:'cash-1'});
  await h.command('desk1','visit-book',appointment('pickup2','collection',start+8000));
  h.advance(start+8000);
  await h.command('desk1','visit-arrive',{id:'pickup2',revision:1});
  await h.command('desk1','release',{id:'r-first-again',order:'o1',garment:1,channel:'counter',
    collector:'顾客本人',appointment:'pickup2',allocations:[{payment:'pay3',amount:100}]},'garment-away');

  // 第三件转配送：柜台与配送几乎同时领取同一件，只有一个动作形成有效签收
  const atCounter=h.request('desk1','release',{id:'receipt-3a',order:'o1',garment:3,
    channel:'counter',collector:'顾客本人',appointment:'pickup2',
    allocations:[{payment:'pay2',amount:amounts[3]}]});
  const byCourier=h.request('manager1','release',{id:'receipt-3b',order:'o1',garment:3,
    channel:'local-courier',collector:'快递交接单K-77',
    allocations:[{payment:'pay2',amount:amounts[3]}]});
  const both=await Promise.all([atCounter(),byCourier()]);
  assert.equal(both.filter(v=>v.http===200).length,1);
  assert.equal(both.filter(v=>v.data.error==='stale').length,1);
  const winner=both.find(v=>v.http===200)!;
  h.revision=winner.data.revision;
  const counterWon=both[0].http===200;
  const retry=counterWon
    ? h.request('manager1','release',{id:'receipt-3b',order:'o1',garment:3,channel:'local-courier',
        collector:'快递交接单K-77',allocations:[{payment:'pay2',amount:amounts[3]}]})
    : h.request('desk1','release',{id:'receipt-3a',order:'o1',garment:3,channel:'counter',
        collector:'顾客本人',appointment:'pickup2',allocations:[{payment:'pay2',amount:amounts[3]}]});
  assert.equal((await retry()).data.error,'garment-away');
  const winningRequest=counterWon?atCounter:byCourier;
  assert.deepEqual(await winningRequest(),winner);
  if (!counterWon) {
    await h.command('desk1','visit-close',{id:'pickup2',revision:2,outcome:'finished',
      reason:'该件改由配送交接'});
  }

  // 同一订单仍能查到剩余实物与各件去向
  const view=await h.query('desk1','orders/o1/collection');
  assert.equal(view.state,'ready');
  assert.equal(view.deliveredAt,null);
  assert.equal(view.receipts.filter((r:any)=>r.garment===3).length,1);
  const g1=view.garments.find((g:any)=>g.garment===1);
  const g2=view.garments.find((g:any)=>g.garment===2);
  const g3=view.garments.find((g:any)=>g.garment===3);
  assert.equal(g1.custody,'customer');
  assert.equal(g1.receipt.id,'receipt-1');
  assert.equal(g1.receipt.channel,'counter');
  assert.equal(g1.allocated,amounts[1]);
  assert.equal(g2.custody,'store');
  assert.equal(g2.amount,null);
  assert.deepEqual(g2.blocked,['settlement']);
  assert.equal(g3.custody,'customer');
  assert.equal(g3.receipt.channel,counterWon?'counter':'local-courier');

  // 销账可追到各件和原收款凭单
  const money=await h.query('cash1','orders/o1/money');
  const pay1=money.payments.find((p:any)=>p.id==='pay1');
  const pay2=money.payments.find((p:any)=>p.id==='pay2');
  const pay3=money.payments.find((p:any)=>p.id==='pay3');
  assert.deepEqual([pay1.refunded,pay1.allocated,pay1.available],[0,deposit,0]);
  assert.deepEqual([pay2.refunded,pay2.allocated,pay2.available],
    [amounts[2],amounts[1]-deposit+amounts[3],0]);
  assert.equal(pay3.available,100);
  assert.deepEqual(money.garments.map((g:any)=>[g.amount,g.allocated,g.released]),[
    [amounts[1],amounts[1],true],
    [null,0,false],
    [amounts[3],amounts[3],true]
  ]);
  const summary=await h.query('desk1','orders/o1/summary');
  assert.deepEqual(summary.remainingGarments,[2]);
  const history=await h.query('desk1','orders/o1/history?limit=100');
  assert.equal(history.items.filter((r:any)=>r.action==='release').length,2);

  // 已取件的复查要等确实送回；送回后余件返工照常，原签收保留
  const returned=await h.command('desk1','garment-return',{id:'return-1',order:'o1',garment:1,
    release:'receipt-1',reason:'顾客送回修改袖长'});
  assert.equal(returned.release,'receipt-1');
  await h.command('inspect1','intervention-open',{id:'issue-g1b',order:'o1',garment:1,
    category:'damage',detail:'送回后确认下摆勾丝'});
  const during=await h.query('desk1','orders/o1/collection');
  const back=during.garments.find((g:any)=>g.garment===1);
  assert.equal(back.custody,'store');
  assert.equal(back.receipt.id,'receipt-1');
  assert.ok(back.returnedAt!==null);
  assert.deepEqual(back.blocked,['intervention']);
  const held=await h.command('desk1','release',{id:'r-rework',order:'o1',garment:1,
    channel:'local-courier',collector:'快递交接单',allocations:[]},'release-gate');
  assert.match(held.message,/intervention/);
  await h.command('manager1','intervention-close',{id:'issue-g1b',resolution:'已修复并复验'});
});
