import test from "node:test";
import assert from "node:assert/strict";
import { detectOrderFulfillmentAnomalies } from "../services/orderFulfillmentAnomalies.js";

const now = "2026-12-09T22:00:00.000Z";
const tenMinutesAgo = "2026-12-09T21:50:00.000Z";
const twoMinutesAgo = "2026-12-09T21:58:00.000Z";
const order = (id, overrides = {}) => ({ id, created_at: tenMinutesAgo, qty: 1, payment_status: "created", whatsapp_sent: false, ...overrides });
const scan = (orders, payments = [], tickets = []) => detectOrderFulfillmentAnomalies({orders,payments,tickets,now});

test("alerts on a locally approved payment that never finished assigning codes", () => {
  const a = scan([order("o1")],[{order_id:"o1",status:"approved"}]);
  assert.equal(a.length, 1);
  assert.equal(a[0].key, "o1:approved_payment_order_unfinished");
  assert.equal(a[0].severity, "critical");
});

test("does not mistake a failed or defaulted payment for a recoverable order", () => {
  const orders = [order("failed", {payment_status:"failed"}),order("defaulted",{payment_status:"defaulted"})];
  const a = scan(orders,[{order_id:"failed",status:"failed"},{order_id:"defaulted",status:"approved"}]);
  assert.deepEqual(a,[]);
});

test("detects a paid order with zero active codes or incomplete quantity", () => {
  const a = scan([order("paid",{payment_status:"paid",qty:2,whatsapp_sent:true})],
    [],[{order_id:"paid",status:"active"}]);
  assert.equal(a.length,1);
  assert.equal(a[0].type,"paid_ticket_count_mismatch");
  assert.equal(a[0].expected_active_codes,2);
  assert.equal(a[0].actual_active_codes,1);
});

test("flags missing WhatsApp dispatch without claiming actual delivery status", () => {
  const a = scan([order("paid",{payment_status:"paid"})],[],[{order_id:"paid",status:"active"}]);
  assert.equal(a.length,1);
  assert.equal(a[0].type,"paid_whatsapp_dispatch_unconfirmed");
});

test("healthy, newly created and merely pending orders do not trigger false positives", () => {
  const healthy = order("healthy",{payment_status:"paid",whatsapp_sent:true});
  const newOrder = order("new",{created_at:twoMinutesAgo});
  const pending = order("pending");
  const a = scan([healthy,newOrder,pending],[{order_id:"new",status:"approved"},{order_id:"pending",status:"pending"}],[{order_id:"healthy",status:"active"}]);
  assert.deepEqual(a,[]);
});

test("duplicate payment/ticket rows do not generate duplicate alert keys", () => {
  const a = scan([order("dup"),order("dup")],
    [{order_id:"dup",status:"approved"},{order_id:"dup",status:"approved"}],[]);
  assert.equal(a.length,1);
});

test("rejects invalid settings and does not expose personal information", () => {
  assert.throws(()=>detectOrderFulfillmentAnomalies({now:"invalid"}),TypeError);
  assert.throws(()=>detectOrderFulfillmentAnomalies({gracePeriodMinutes:-1}),RangeError);
  const a=scan([order("o1",{buyer_phone:"+57123456"})],[{order_id:"o1",status:"approved"}]);
  assert.ok(!JSON.stringify(a).includes("+57123456"));
});
