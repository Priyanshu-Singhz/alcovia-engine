// Mock WhatsApp / SMS / Email providers. They behave like the real ones in the ways that matter:
// they can fail transiently (retry), fail permanently (fallback + flag), and they honour an
// idempotency key, so a retry after a crash returns the original message id instead of re-sending.
//
// Deterministic failure rules so the demo is reproducible:
//   phone ending 000 -> WhatsApp: "not on WhatsApp" (permanent)  -> falls back to SMS
//   phone ending 999 -> invalid number on every phone channel (permanent) -> needs attention
//   phone ending 777 / email containing "flaky" -> first attempt times out (transient) -> retried
//   email containing "bounce" -> hard bounce (permanent) -> needs attention
//   + config.simulation.transientFailurePercent random transient failures
import crypto from 'node:crypto';
import { q } from './db.ts';
import { now } from './time.ts';

export type Channel = 'whatsapp' | 'sms' | 'email';
export type SendResult =
  | { ok: true; messageId: string; deduped: boolean }
  | { ok: false; permanent: boolean; error: string };

export interface OutgoingMessage {
  idempotencyKey: string; channel: Channel; to: string; subject?: string | null; body: string; attempt: number;
}

export async function send(msg: OutgoingMessage, transientFailurePercent: number): Promise<SendResult> {
  const prior = await q.get<{ message_id: string }>('SELECT message_id FROM provider_log WHERE idempotency_key = ?', msg.idempotencyKey);
  if (prior) return { ok: true, messageId: prior.message_id, deduped: true };

  await new Promise(r => setTimeout(r, 5)); // pretend network
  const to = msg.to.toLowerCase();
  if (msg.channel === 'email') {
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return { ok: false, permanent: true, error: 'Invalid email address' };
    if (to.includes('bounce')) return { ok: false, permanent: true, error: '550 5.1.1 Mailbox does not exist (hard bounce)' };
    if (to.includes('flaky') && msg.attempt === 1) return { ok: false, permanent: false, error: 'SMTP timeout (transient)' };
  } else {
    if (!/^\+91\d{10}$/.test(to)) return { ok: false, permanent: true, error: 'Invalid phone number format' };
    if (to.endsWith('999')) return { ok: false, permanent: true, error: msg.channel === 'sms' ? 'Invalid / unreachable number (DLT 30008)' : 'Invalid number (131026)' };
    if (msg.channel === 'whatsapp' && to.endsWith('000')) return { ok: false, permanent: true, error: 'Recipient not on WhatsApp (131026)' };
    if (to.endsWith('777') && msg.attempt === 1) return { ok: false, permanent: false, error: 'Provider timeout (transient)' };
  }
  if (transientFailurePercent > 0 && Math.random() * 100 < transientFailurePercent) {
    return { ok: false, permanent: false, error: 'Provider 503 (simulated transient failure)' };
  }
  const messageId = `${msg.channel.slice(0, 2)}_${crypto.randomBytes(6).toString('hex')}`;
  await q.run('INSERT INTO provider_log(idempotency_key, channel, message_id, at) VALUES (?,?,?,?)',
    msg.idempotencyKey, msg.channel, messageId, now());
  return { ok: true, messageId, deduped: false };
}
