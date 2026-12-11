const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');

const source = readFileSync(join(__dirname, '..', 'index.js'), 'utf8');
function excerpt(start, end, from = 0) {
  const a = source.indexOf(start, from);
  const b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, 'Expected checked-in order finalizer or webhook section');
  return source.slice(a, b);
}
const finalizerSource = excerpt('async function finalizePaidOrder(', '\nasync function removeReferralCreditForVoidedOrder');
const approvedSource = excerpt(
  '    if (payment.status === "approved" || payment.orders?.payment_status === "paid") {',
  '    if (["DECLINED", "ERROR", "VOIDED"].includes(transactionStatus))',
  source.indexOf('async function finalizePaidOrder(')
);
function lab({codes=4, failOrderUpdate=false}={}) {
 let rejectWrite=failOrderUpdate;
 const order={id:'fiction-order',qty:5,payment_status:'pending',rifa_id:'fiction-campaign',subtotal:100};
 const payment={id:'fiction-payment',order_id:order.id,status:'pending',amount:100,orders:order};
 const tickets=Array.from({length:codes},(_,i)=>({id:'fiction-code-'+i,status:'active'}));
 let sends=0, reconcileCalls=0, unexpectedAssignment=0;
 const supabase={from(table) {
   const state={filters:{}};
   const q={select(){return q},eq(k,v){state.filters[k]=v;return q},neq(k,v){state.neq=[k,v];return q},update(v){state.update=v;return q},
    single:async()=>{assert.equal(table,'orders');return {data:order}},
    maybeSingle:async()=>{assert.equal(table,'payments');if(payment.status===state.neq[1])return {data:null}; Object.assign(payment,state.update);return {data:{id:payment.id}}},
    then(ok,err){return Promise.resolve().then(()=>{
      if(table==='tickets'){assert.equal(state.filters.order_id,order.id);assert.equal(state.filters.status,'active');return {data:tickets.slice()}}
      assert.equal(table,'orders');assert.equal(state.filters.id,order.id);if(rejectWrite){rejectWrite=false;return {error: new Error('synthetic order update failure')};}Object.assign(order,state.update);return {error:null};
    }).then(ok,err)}
   };return q;
 }};
 const finalizeDailyPaidOrderIfEnabled=async()=>null;
 const assignTicketsToOrder=async()=>{unexpectedAssignment++;throw Error('unexpected allocation')};
 const isLotteryCampaign=()=>false;
 const markLotteryReservationsAsCompleted=async()=>{};
 const reconcileCampaignCounters=async()=>{reconcileCalls++;return {soldTickets:tickets.length}};
 const sendOrderCouponsWhatsApp=async()=>{assert.equal(order.payment_status,'paid');sends++};
 const processReferralReward=async()=>{};
 // Compile only the checked-in functions under test; importing index.js would start the server.
 const { finalizePaidOrder, approvedEvent } = new Function(
   'supabase','finalizeDailyPaidOrderIfEnabled','assignTicketsToOrder','isLotteryCampaign',
   'markLotteryReservationsAsCompleted','reconcileCampaignCounters','sendOrderCouponsWhatsApp',
   'processReferralReward','payment','assert','console', `
     ${finalizerSource}
     async function approvedEvent() {
       const reference='fixture', transactionId='fixture-transaction', transactionStatus='APPROVED';
       const res={status(n){assert.equal(n,200);return this},send(body){return body}};
       ${approvedSource}
     }
     return {finalizePaidOrder,approvedEvent};
   `)(supabase,finalizeDailyPaidOrderIfEnabled,assignTicketsToOrder,isLotteryCampaign,
      markLotteryReservationsAsCompleted,reconcileCampaignCounters,sendOrderCouponsWhatsApp,
      processReferralReward,payment,assert,{log(){}});

 return {order,payment,tickets,approvedEvent,finalizePaidOrder,state:()=>({sends,reconcileCalls,unexpectedAssignment})};
}
test('an incomplete order blocks confirmation until reconciliation; serial replay does not duplicate', async () => {
 const t=lab();
 await assert.rejects(t.approvedEvent(),/códigos incompletos/);
 assert.equal(t.payment.status,'approved');
 assert.equal(t.order.payment_status,'pending');
 assert.deepEqual(t.state(),{sends:0,reconcileCalls:0,unexpectedAssignment:0});
 t.tickets.push({id:'fiction-code-4',status:'active'});
 await t.approvedEvent();
 await t.approvedEvent();
 assert.equal(t.order.payment_status,'paid');
 assert.equal(t.tickets.length,5);
 assert.equal(new Set(t.tickets.map(x=>x.id)).size,5);
 assert.deepEqual(t.state(),{sends:1,reconcileCalls:1,unexpectedAssignment:0});
});

test('a failed paid order write blocks confirmation and can be retried', async () => {
 const failure=lab({codes:5,failOrderUpdate:true});
 await assert.rejects(failure.approvedEvent(),/synthetic order update failure/);
 assert.equal(failure.order.payment_status,'pending');
 assert.equal(failure.state().sends,0);
 assert.equal(failure.state().reconcileCalls,0);
 await failure.approvedEvent();
 await failure.approvedEvent();
 assert.equal(failure.order.payment_status,'paid');
 assert.deepEqual(failure.state(),{sends:1,reconcileCalls:1,unexpectedAssignment:0});
});
