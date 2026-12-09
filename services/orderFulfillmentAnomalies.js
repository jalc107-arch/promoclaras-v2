// Pure, read-only triage for paid orders lacking active codes or WhatsApp
// dispatch confirmation. No database updates, notifications or payment retries.
// The approved state comes from the internal database and is NOT independent
// proof of a Wompi transaction. Recovery always requires provider verification.
const PENDING_ORDER_STATES = new Set(["created", "pending", "approved"]);

export function detectOrderFulfillmentAnomalies({
  orders = [], payments = [], tickets = [], now = Date.now(),
  gracePeriodMinutes = 5
} = {}) {
  const nowMs = typeof now === "number" ? now : Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new TypeError("now must be a valid timestamp");
  if (!Number.isFinite(gracePeriodMinutes) || gracePeriodMinutes < 0) {
    throw new RangeError("gracePeriodMinutes must be nonnegative");
  }
  const cutoff = nowMs - gracePeriodMinutes * 60000;
  const approvedByOrder = new Set();
  const activeCounts = new Map();
  for (const payment of payments) {
    if (payment?.order_id && payment.status === "approved") {
      approvedByOrder.add(String(payment.order_id));
    }
  }
  for (const ticket of tickets) {
    if (!ticket?.order_id || ticket.status !== "active") continue;
    const id = String(ticket.order_id);
    activeCounts.set(id, (activeCounts.get(id) || 0) + 1);
  }

  const findings = [];
  const seen = new Set();
  function flag(orderId, type, severity, details = {}) {
    const key = String(orderId) + ":" + type;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ key, order_id: String(orderId), type, severity, ...details });
  }

  for (const order of orders) {
    if (!order?.id) continue;
    const created = Date.parse(order.created_at);
    if (!Number.isFinite(created) || created > cutoff) continue;
    const id = String(order.id);
    const qty = Number(order.qty);
    if (!Number.isInteger(qty) || qty <= 0) continue;
    const active = activeCounts.get(id) || 0;

    if (order.payment_status === "paid") {
      if (active !== qty) {
        flag(id, "paid_ticket_count_mismatch", "critical", {
          expected_active_codes: qty, actual_active_codes: active
        });
      }
      if (order.whatsapp_sent !== true) {
        flag(id, "paid_whatsapp_dispatch_unconfirmed", "warning");
      }
      continue;
    }

    if (PENDING_ORDER_STATES.has(order.payment_status) && approvedByOrder.has(id)) {
      flag(id, "approved_payment_order_unfinished", "critical", {
        order_state: order.payment_status, expected_active_codes: qty, actual_active_codes: active
      });
    }
    // Do not automatically recover defaulted, refunded, voided or failed orders:
    // they require separate payment-provider and legal/business-state review.
  }
  return findings;
}
