// The outbox. Every message is first written as a row (in the same transaction as the state change
// that caused it), then delivered by a job. Delivery: quiet-hours aware, retried with backoff,
// falls back WhatsApp -> SMS on permanent failure, and a contact that cannot be reached on any channel
// raises a CRO task. Nothing fails silently: every outcome is a visible row status.
import { q, tx } from './db.ts';
import { getConfig, render } from './config.ts';
import { now, nextAllowedSendTime, MINUTE } from './time.ts';
import { schedule, registerHandler } from './jobs.ts';
import { send, type Channel } from './providers.ts';
import { raiseEscalation } from './escalations.ts';

export type Role = 'parent' | 'student' | 'cro';

export interface Recipient { role: Role; name: string; phone?: string | null; email?: string | null }

export interface NotifyOptions {
  studentId: number | null;
  template: string;
  vars: Record<string, unknown>;
  recipients: Recipient[];
  dedupeKey: string;               // logical message identity, e.g. "s12:form_reminder:3"
  guardStage?: string;             // cancel at delivery time if the student has left this stage
  bypassQuietHours?: boolean;      // only for user-initiated transactional messages (OTP)
  channels?: Channel[];            // default: whatsapp + email
}

/** Must be called inside a transaction (it only writes rows + schedules jobs). */
export async function enqueueNotification(o: NotifyOptions): Promise<number[]> {
  const cfg = getConfig();
  const tpl = cfg.templates[o.template];
  if (!tpl) throw new Error(`Unknown template ${o.template}`);
  const t = now();
  const sendAt = o.bypassQuietHours ? t : nextAllowedSendTime(t, cfg.sendWindow);
  const ids: number[] = [];
  // Don't keep hammering a contact we already know is dead: it costs money, hurts WhatsApp sender quality,
  // and floods "needs attention". The contact flag + CRO task already tell a human to fix it.
  const flags = o.studentId == null ? undefined : await q.get<{ parent_phone_invalid: number; parent_email_invalid: number; student_phone_invalid: number }>(
    'SELECT parent_phone_invalid, parent_email_invalid, student_phone_invalid FROM students WHERE id = ?', o.studentId);
  const dead = (role: Role, ch: Channel) => !!flags && (
    (role === 'parent' && ch === 'email' && flags.parent_email_invalid === 1) ||
    (role === 'parent' && ch !== 'email' && flags.parent_phone_invalid === 1) ||
    (role === 'student' && ch !== 'email' && flags.student_phone_invalid === 1));
  for (const r of o.recipients) {
    const vars = { ...o.vars, recipientName: r.name };
    const body = render(tpl.body, vars);
    const subject = render(tpl.subject, vars);
    const channels = o.channels ?? ['whatsapp', 'email'];
    for (const ch of channels) {
      const to = ch === 'email' ? r.email : r.phone;
      if (!to || dead(r.role, ch)) continue;
      const key = `${o.dedupeKey}:${r.role}:${ch}`;
      const id = await insertNotification({
        studentId: o.studentId, key, template: o.template, role: r.role, name: r.name, channel: ch, to,
        subject: ch === 'email' ? subject : null, body, guardStage: o.guardStage ?? null,
        bypass: !!o.bypassQuietHours, dueAt: t, sendAt,
      });
      if (id) ids.push(id);
    }
  }
  return ids;
}

async function insertNotification(n: {
  studentId: number | null; key: string; template: string; role: Role; name: string; channel: Channel; to: string;
  subject: string | null; body: string; guardStage: string | null; bypass: boolean; dueAt: number; sendAt: number;
  fallbackOf?: number;
}): Promise<number | null> {
  const t = now();
  const r = await q.run(
    `INSERT INTO notifications(student_id, dedupe_key, template, recipient_role, recipient_name, channel, to_address,
      subject, body, guard_stage, bypass_quiet_hours, status, due_at, scheduled_for, fallback_of, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,'scheduled',?,?,?,?,?) ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
    n.studentId, n.key, n.template, n.role, n.name, n.channel, n.to, n.subject, n.body, n.guardStage, n.bypass ? 1 : 0,
    n.dueAt, n.sendAt, n.fallbackOf ?? null, t, t);
  if (!r.rows.length) return null; // same logical message already exists: never send twice
  const id: number = r.rows[0].id;
  await schedule('deliver_notification', { id }, n.sendAt, `deliver:${id}:1`, n.studentId, n.dueAt);
  return id;
}

interface NotifRow {
  id: number; student_id: number | null; dedupe_key: string; template: string; recipient_role: Role; recipient_name: string;
  channel: Channel; to_address: string; subject: string | null; body: string; guard_stage: string | null;
  bypass_quiet_hours: number; status: string; attempts: number; due_at: number; fallback_of: number | null;
}

registerHandler('deliver_notification', async ({ id }: { id: number }) => {
  const n = await q.get<NotifRow>('SELECT * FROM notifications WHERE id = ?', id);
  if (!n) return 'missing';
  if (['delivered', 'failed', 'cancelled'].includes(n.status)) return `already ${n.status}`;
  const cfg = getConfig();

  // State may have moved on while the message waited (e.g. for 8 AM). Re-check before sending.
  if (n.student_id != null) {
    const s = await q.get<{ stage: string; paused: number }>('SELECT stage, paused FROM students WHERE id = ?', n.student_id);
    if (n.guard_stage && s && s.stage !== n.guard_stage) {
      await q.run(`UPDATE notifications SET status='cancelled', error=?, updated_at=? WHERE id=?`, `Superseded: student moved to ${s.stage}`, now(), id);
      return 'cancelled (stage moved on)';
    }
    if (s?.paused && n.recipient_role !== 'cro' && !n.bypass_quiet_hours) {
      await q.run(`UPDATE notifications SET status='cancelled', error='Automation paused for this student', updated_at=? WHERE id=?`, now(), id);
      return 'cancelled (paused)';
    }
  }
  // A retry can land in quiet hours (e.g. backoff from 19:55): push it, don't send at night.
  if (!n.bypass_quiet_hours) {
    const allowed = nextAllowedSendTime(now(), cfg.sendWindow);
    if (allowed > now()) {
      await schedule('deliver_notification', { id }, allowed, `deliver:${id}:${n.attempts + 1}:at${allowed}`, n.student_id, now());
      await q.run(`UPDATE notifications SET scheduled_for=?, updated_at=? WHERE id=?`, allowed, now(), id);
      return 'deferred to send window';
    }
  }

  const attempt = n.attempts + 1;
  // Write intent BEFORE calling the provider. If we crash during the call, the row says 'sending'
  // and the retry reuses the same idempotency key, so the provider dedupes instead of double-sending.
  await q.run(`UPDATE notifications SET status='sending', attempts=?, updated_at=? WHERE id=?`, attempt, now(), id);
  const res = await send({ idempotencyKey: `notif:${id}`, channel: n.channel, to: n.to_address, subject: n.subject, body: n.body, attempt },
    cfg.simulation.transientFailurePercent);

  if (res.ok) {
    await q.run(`UPDATE notifications SET status='delivered', sent_at=?, provider_message_id=?, error=?, updated_at=? WHERE id=?`,
      now(), res.messageId, res.deduped ? 'Provider recognised idempotency key (no duplicate sent)' : null, now(), id);
    return `delivered ${res.messageId}`;
  }

  if (!res.permanent && attempt < cfg.retries.maxAttempts) {
    const backoff = (cfg.retries.backoffMinutes[attempt - 1] ?? cfg.retries.backoffMinutes.at(-1) ?? 5) * MINUTE;
    const retryAt = n.bypass_quiet_hours ? now() + backoff : nextAllowedSendTime(now() + backoff, cfg.sendWindow);
    await tx(async () => {
      await q.run(`UPDATE notifications SET status='retrying', error=?, scheduled_for=?, updated_at=? WHERE id=?`, res.error, retryAt, now(), id);
      await schedule('deliver_notification', { id }, retryAt, `deliver:${id}:${attempt + 1}`, n.student_id);
    });
    return `retry ${attempt + 1} at ${retryAt}`;
  }

  // Final failure: record it, flag the bad contact, fall back to another channel where sensible.
  await tx(async () => {
    await q.run(`UPDATE notifications SET status='failed', error=?, updated_at=? WHERE id=?`,
      `${res.error}${res.permanent ? '' : ` (gave up after ${attempt} attempts)`}`, now(), id);
    await handleFinalFailure(n, res.error, res.permanent);
  });
  return `failed: ${res.error}`;
});

async function handleFinalFailure(n: NotifRow, error: string, permanent: boolean) {
  const sid = n.student_id;
  if (sid != null && permanent) {
    if (n.channel === 'email' && n.recipient_role === 'parent') await q.run('UPDATE students SET parent_email_invalid=1 WHERE id=?', sid);
    const phoneDead = n.channel === 'sms' || /Invalid/.test(error);
    if (n.channel !== 'email' && phoneDead) {
      if (n.recipient_role === 'parent') await q.run('UPDATE students SET parent_phone_invalid=1 WHERE id=?', sid);
      if (n.recipient_role === 'student') await q.run('UPDATE students SET student_phone_invalid=1 WHERE id=?', sid);
    }
  }
  // WhatsApp failed -> try SMS to the same number (SMS reaches every Indian mobile).
  if (n.channel === 'whatsapp') {
    const fid = await insertNotification({
      studentId: sid, key: `${n.dedupe_key}:fallback_sms`, template: n.template, role: n.recipient_role, name: n.recipient_name,
      channel: 'sms', to: n.to_address, subject: null, body: n.body, guardStage: n.guard_stage, bypass: !!n.bypass_quiet_hours,
      dueAt: n.due_at, sendAt: now(), fallbackOf: n.id,
    });
    if (fid) { await q.run('UPDATE notifications SET fallback_id=? WHERE id=?', fid, n.id); return; }
  }
  // If no channel to this person has ever succeeded for this message, a human must step in.
  if (sid != null && n.recipient_role !== 'cro') {
    const base = n.dedupe_key.replace(/:(whatsapp|sms|email)(:fallback_sms)?$/, '');
    const siblings = await q.all<{ status: string }>(`SELECT status FROM notifications WHERE dedupe_key LIKE ?::text || ':%' AND student_id = ?`, base, sid);
    const anyAlive = siblings.some(s => s.status !== 'failed' && s.status !== 'cancelled');
    if (!anyAlive) {
      await raiseEscalation(sid, 'unreachable', `${n.recipient_name} (${n.recipient_role}) unreachable on all channels: ${error}`,
        `unreachable:${sid}:${n.recipient_role}`, { recipientName: n.recipient_name, reason: error });
    }
  }
}

/** Admin override: re-attempt a failed notification once more. */
export function retryNotification(id: number): Promise<boolean> {
  return tx(async () => {
    const n = await q.get<NotifRow>('SELECT * FROM notifications WHERE id=? FOR UPDATE', id);
    if (!n || n.status !== 'failed') return false;
    await q.run(`UPDATE notifications SET status='scheduled', attempts=0, acknowledged=0, error=NULL, scheduled_for=?, updated_at=? WHERE id=?`, now(), now(), id);
    await schedule('deliver_notification', { id }, now(), `deliver:${id}:manual:${now()}`, n.student_id);
    return true;
  });
}
