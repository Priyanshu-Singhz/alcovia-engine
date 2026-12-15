// Razorpay in TEST mode (real Checkout, real signatures) when keys are configured; otherwise a mock
// checkout that produces the same signed webhook. Either way onboarding starts through enterPipeline with
// key "razorpay:order:<order_id>", so the browser callback AND the webhook (and any webhook retry) converge
// on one idempotency key: whichever arrives first starts onboarding, the rest are recorded as duplicates.
import crypto from 'node:crypto';
import { q } from './db.ts';
import { now } from './time.ts';
import { enterPipeline, validateEnrollment, type EnrollmentInput } from './pipeline.ts';

export const PRICE_PAISE = 499_900; // ₹4,999 (demo amount)

const keyId = () => process.env.RAZORPAY_KEY_ID ?? '';
const keySecret = () => process.env.RAZORPAY_KEY_SECRET ?? '';
const webhookSecret = () => process.env.RAZORPAY_WEBHOOK_SECRET || 'local_webhook_secret';
export const razorpayMode = () => (keyId().startsWith('rzp_test_') && keySecret() ? 'test' : 'mock');

const hmac = (secret: string, data: string) => crypto.createHmac('sha256', secret).update(data).digest('hex');
const safeEqual = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function createOrder(input: EnrollmentInput) {
  const enrollment = validateEnrollment(input);
  const receipt = `alc_${Date.now().toString(36)}`;
  let orderId: string;
  if (razorpayMode() === 'test') {
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(`${keyId()}:${keySecret()}`).toString('base64') },
      body: JSON.stringify({ amount: PRICE_PAISE, currency: 'INR', receipt, notes: { student: enrollment.name, parent_phone: enrollment.parentPhone } }),
    });
    const body = await res.json() as any;
    if (!res.ok) throw Object.assign(new Error(body?.error?.description ?? 'Could not create Razorpay order'), { status: 502 });
    orderId = body.id;
  } else {
    orderId = `order_mock_${crypto.randomBytes(7).toString('hex')}`;
  }
  await q.run('INSERT INTO payment_orders(order_id, amount, mode, enrollment, status, created_at) VALUES (?,?,?,?,?,?)',
    orderId, PRICE_PAISE, razorpayMode(), JSON.stringify(enrollment), 'created', now());
  return { orderId, amount: PRICE_PAISE, currency: 'INR', keyId: razorpayMode() === 'test' ? keyId() : null, mode: razorpayMode(), enrollment };
}

async function startFromOrder(orderId: string, paymentId: string, via: string) {
  const order = await q.get<{ enrollment: string; status: string }>('SELECT enrollment, status FROM payment_orders WHERE order_id = ?', orderId);
  if (!order) throw Object.assign(new Error('Unknown order'), { status: 404 });
  await q.run(`UPDATE payment_orders SET status = 'paid', payment_id = COALESCE(payment_id, ?) WHERE order_id = ?`, paymentId, orderId);
  return enterPipeline('payment', `razorpay:order:${orderId}`, JSON.parse(order.enrollment), { orderId, paymentId, via }, `razorpay(${via})`);
}

/** Browser callback after Checkout succeeds. Signature = HMAC(order_id|payment_id, key_secret). */
export async function verifyCheckout(p: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) {
  if (razorpayMode() !== 'test') throw Object.assign(new Error('Not in Razorpay test mode'), { status: 400 });
  const expected = hmac(keySecret(), `${p.razorpay_order_id}|${p.razorpay_payment_id}`);
  if (!safeEqual(expected, String(p.razorpay_signature ?? ''))) throw Object.assign(new Error('Invalid payment signature'), { status: 400 });
  return startFromOrder(p.razorpay_order_id, p.razorpay_payment_id, 'checkout_callback');
}

/** Webhook (payment.captured / order.paid). Raw body signature checked before anything is trusted. */
export async function handleWebhook(rawBody: string, signature: string | undefined) {
  const expected = hmac(webhookSecret(), rawBody);
  if (!signature || !safeEqual(expected, signature)) throw Object.assign(new Error('Invalid webhook signature'), { status: 401 });
  const evt = JSON.parse(rawBody);
  const payment = evt?.payload?.payment?.entity;
  if (evt?.event === 'payment.failed' && payment?.order_id) {
    await recordPaymentFailure(payment.order_id, payment.error_description ?? 'Payment failed');
    return { failed: true };
  }
  if (!['payment.captured', 'order.paid'].includes(evt?.event) || !payment?.order_id) return { ignored: evt?.event ?? 'unknown' };
  return startFromOrder(payment.order_id, payment.id, 'webhook');
}

/** A failed attempt never starts onboarding; it is recorded so ops can help the parent finish paying. */
export async function recordPaymentFailure(orderId: string, reason: string) {
  await q.run(`UPDATE payment_orders SET status = CASE WHEN status = 'paid' THEN status ELSE 'failed' END,
    failure = ?, failed_at = ?, failed_attempts = failed_attempts + 1, acknowledged = 0 WHERE order_id = ?`, String(reason).slice(0, 200), now(), orderId);
}

/** Builds a correctly signed webhook body. Used by the mock checkout and the admin "replay webhook" button. */
export function buildSignedWebhook(orderId: string, paymentId: string, failure?: string) {
  const body = JSON.stringify({
    entity: 'event', event: failure ? 'payment.failed' : 'payment.captured', created_at: Math.floor(now() / 1000),
    payload: { payment: { entity: { id: paymentId, order_id: orderId, amount: PRICE_PAISE, currency: 'INR',
      status: failure ? 'failed' : 'captured', ...(failure ? { error_description: failure } : {}) } } },
  });
  return { body, signature: hmac(webhookSecret(), body) };
}

export function mockPaymentId() { return `pay_mock_${crypto.randomBytes(7).toString('hex')}`; }
