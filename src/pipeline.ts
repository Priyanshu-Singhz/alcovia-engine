// The pipeline state machine. Stage only ever changes through transition(), which in ONE transaction:
// records history, cancels the old stage's pending reminders, and enqueues the new stage's messages and
// first reminder. So the stage shown in the admin panel is always the stage the engine is acting on.
//
//   payment webhook ─┐
//                    ├─> PARENT_FORM ─(form submitted)─> APP_INSTALL ─(first OTP login)─> APP_ONBOARDING ─(questions done)─> ACTIVE
//   admin trial ─────┘
import { q, tx, audit } from './db.ts';
import { getConfig } from './config.ts';
import { now, nextAllowedSendTime, HOUR, istDate } from './time.ts';
import { schedule, cancelPendingJobs, registerHandler, type Job } from './jobs.ts';
import { enqueueNotification, type Recipient } from './notify.ts';
import { issueToken, retireTokens, checkToken } from './tokens.ts';
import { raiseEscalation } from './escalations.ts';
import {
  type Stage, type Student, getStudent, lockStudent, normalizePhone, normalizeEmail, pickCro,
  parentRecipient, studentRecipient, croRecipient, studentVars,
} from './students.ts';
import { scheduleEngagementCheck } from './engagement.ts';
import { activeTreeVersion } from './questions.ts';

const BASE_URL = () => process.env.BASE_URL
  ?? (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : `http://localhost:${process.env.PORT ?? 4100}`);

export interface EnrollmentInput {
  name: string; grade?: string; parentName: string; parentPhone: string; parentEmail: string; studentPhone?: string;
}

export function validateEnrollment(e: EnrollmentInput): EnrollmentInput {
  const name = String(e.name ?? '').trim();
  const parentName = String(e.parentName ?? '').trim();
  if (name.length < 2) throw new Error('Student name is required');
  if (parentName.length < 2) throw new Error('Parent name is required');
  return {
    name, parentName, grade: e.grade ? String(e.grade).trim() : undefined,
    parentPhone: normalizePhone(e.parentPhone), parentEmail: normalizeEmail(e.parentEmail),
    studentPhone: e.studentPhone ? normalizePhone(e.studentPhone) : undefined,
  };
}

/**
 * Stage 1. The single entry point for both triggers. The idempotency key (Razorpay order id, or the
 * admin form's one-time key) is inserted under a UNIQUE constraint in the same transaction that
 * creates the student, so duplicate webhooks / retries / double clicks can never start onboarding twice.
 */
export function enterPipeline(source: 'payment' | 'trial', idempotencyKey: string, input: EnrollmentInput, meta: object = {}, actor = 'system') {
  const e = validateEnrollment(input);
  return tx(async () => {
    const t = now();
    // A concurrent duplicate blocks on this row until the first transaction commits, then does nothing.
    const ins = await q.run('INSERT INTO pipeline_events(idempotency_key, kind, payload, created_at) VALUES (?,?,?,?) ON CONFLICT (idempotency_key) DO NOTHING',
      idempotencyKey, source, JSON.stringify({ ...meta, enrollment: e }), t);
    if (ins.changes !== 1) {
      await q.run('UPDATE pipeline_events SET duplicate_hits = duplicate_hits + 1, last_duplicate_at = ? WHERE idempotency_key = ?', t, idempotencyKey);
      const prev = await q.get<{ student_id: number }>('SELECT student_id FROM pipeline_events WHERE idempotency_key = ?', idempotencyKey);
      return { studentId: prev?.student_id ?? null, duplicate: true };
    }
    // Different payment, same child? Don't auto-merge money; flag it for a human.
    const dup = await q.get<{ id: number }>('SELECT id FROM students WHERE parent_phone = ? AND lower(name) = lower(?) ORDER BY id LIMIT 1', e.parentPhone, e.name);
    const r = await q.run(
      `INSERT INTO students(name, grade, parent_name, parent_phone, parent_email, student_phone, cro_id, source, stage, stage_entered_at, possible_duplicate_of, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
      e.name, e.grade ?? null, e.parentName, e.parentPhone, e.parentEmail, e.studentPhone ?? null, await pickCro(), source, 'PARENT_FORM', t, dup?.id ?? null, t);
    const studentId: number = r.rows[0].id;
    await q.run('UPDATE pipeline_events SET student_id = ? WHERE idempotency_key = ?', studentId, idempotencyKey);
    if (dup) await raiseEscalation(studentId, 'possible_duplicate', `Same parent phone and student name as #${dup.id}. Check for a double payment.`, `dup:${studentId}`);
    await q.run('INSERT INTO stage_history(student_id, from_stage, to_stage, at, reason) VALUES (?,?,?,?,?)',
      studentId, null, 'PARENT_FORM', t, source === 'payment' ? `Payment captured (${idempotencyKey})` : `Trial granted by ${actor}`);
    await audit(actor, source === 'payment' ? 'payment_captured' : 'trial_granted', studentId, meta, t);
    await onEnterStage((await getStudent(studentId))!);
    return { studentId, duplicate: false };
  });
}

/** Must run inside tx. */
async function transition(s: Student, to: Stage, reason: string) {
  if (s.stage === to) return;
  const t = now();
  await q.run('UPDATE students SET stage = ?, stage_entered_at = ?, reminders_sent = 0 WHERE id = ?', to, t, s.id);
  await q.run('INSERT INTO stage_history(student_id, from_stage, to_stage, at, reason) VALUES (?,?,?,?,?)', s.id, s.stage, to, t, reason);
  await cancelPendingJobs(s.id, 'stage_reminder', `Left ${s.stage}`);
  await onEnterStage((await getStudent(s.id))!);
}

async function onEnterStage(s: Student) {
  const cfg = getConfig();
  const vars = await studentVars(s.id);
  const cro = await croRecipient(s.id);
  switch (s.stage) {
    case 'PARENT_FORM': {
      const link = `${BASE_URL()}/onboard/${await issueToken(s.id, 'onboarding_form', cfg.links.onboardingTtlHours)}`;
      await enqueueNotification({ studentId: s.id, template: 'parent_onboarding_link', vars: { ...vars, link },
        recipients: [parentRecipient(s)], dedupeKey: `s${s.id}:PARENT_FORM:link`, guardStage: 'PARENT_FORM' });
      if (cro) await enqueueNotification({ studentId: s.id, template: 'cro_new_student', vars,
        recipients: [cro], dedupeKey: `s${s.id}:PARENT_FORM:cro_new` });
      break;
    }
    case 'APP_INSTALL':
      await sendAppLink(s, `s${s.id}:APP_INSTALL:link`, 'app_download', vars);
      break;
    case 'ACTIVE':
      await scheduleEngagementCheck(s.id);
      return; // no reminders once active; engagement monitoring takes over
  }
  // Count the first interval from when this stage's first message actually goes out (entering at 22:00
  // sends at 08:00, so reminder 1 is due 12:00, not also 08:00).
  if (!s.paused) await scheduleReminder(s.id, s.stage, 1, nextAllowedSendTime(now(), cfg.sendWindow), `${s.stage_entered_at}`);
}

async function sendAppLink(s: Student, dedupeKey: string, template: string, vars: Record<string, unknown>, guard = true) {
  const cfg = getConfig();
  const recipients: Recipient[] = [parentRecipient(s)];
  const st = studentRecipient(s);
  if (st) recipients.push(st);
  // One APK link per recipient so "who downloaded" is attributable.
  for (const r of recipients) {
    const link = `${BASE_URL()}/d/${await issueToken(s.id, 'apk_download', cfg.links.apkTtlHours)}`;
    await enqueueNotification({ studentId: s.id, template, vars: { ...vars, link }, recipients: [r],
      dedupeKey, guardStage: guard ? 'APP_INSTALL' : undefined });
  }
}

async function scheduleReminder(studentId: number, stage: Stage, n: number, from: number, epoch: string) {
  const cfg = getConfig();
  if (n > cfg.reminders.maxReminders) return;
  const due = from + cfg.reminders.intervalHours * HOUR;
  const runAt = nextAllowedSendTime(due, cfg.sendWindow); // 22:00 due -> 08:00 next day
  await schedule('stage_reminder', { studentId, stage, n, epoch }, runAt, `reminder:${studentId}:${stage}:${n}:${epoch}`, studentId, due);
}

/** Stages 3 & 4 (and in-app onboarding): one reminder per run, then schedule the next. Safe to re-run. */
registerHandler('stage_reminder', async ({ studentId, stage, n, epoch }: { studentId: number; stage: Stage; n: number; epoch: string }, job: Job) => {
  const cfg = getConfig();
  if (n > cfg.reminders.maxReminders) return 'max reminders reached';
  return tx(async () => {
    const s = await lockStudent(studentId);
    if (!s || s.stage !== stage) return 'stage moved on';
    if (s.paused) return 'paused';
    const vars = { ...(await studentVars(s.id)), n, max: cfg.reminders.maxReminders };
    const cro = await croRecipient(s.id);
    const key = `s${s.id}:${stage}:reminder:${n}`;
    if (stage === 'PARENT_FORM') {
      const link = `${BASE_URL()}/onboard/${await issueToken(s.id, 'onboarding_form', cfg.links.onboardingTtlHours)}`;
      await enqueueNotification({ studentId: s.id, template: 'parent_form_reminder', vars: { ...vars, link }, recipients: [parentRecipient(s)], dedupeKey: key, guardStage: stage });
      if (cro) await enqueueNotification({ studentId: s.id, template: 'cro_form_reminder', vars, recipients: [cro], dedupeKey: key, guardStage: stage, channels: ['email'] });
    } else if (stage === 'APP_INSTALL') {
      await sendAppLink(s, key, 'app_install_reminder', vars);
      if (cro) await enqueueNotification({ studentId: s.id, template: 'cro_app_reminder', vars, recipients: [cro], dedupeKey: key, guardStage: stage, channels: ['email'] });
    } else if (stage === 'APP_ONBOARDING') {
      const r = studentRecipient(s) ?? parentRecipient(s);
      await enqueueNotification({ studentId: s.id, template: 'app_onboarding_reminder', vars, recipients: [r], dedupeKey: key, guardStage: stage, channels: ['whatsapp'] });
    }
    await q.run('UPDATE students SET reminders_sent = GREATEST(reminders_sent, ?) WHERE id = ?', n, s.id);

    if (n === cfg.reminders.escalateAfter) {
      await raiseEscalation(s.id, 'stage_escalation', `Stuck at ${stage} after ${n} reminders — call the parent`, `stage_esc:${s.id}:${stage}`, vars);
    }
    if (n >= cfg.reminders.maxReminders) {
      await raiseEscalation(s.id, 'reminders_exhausted', `${n} reminders sent at ${stage}; automation stopped`, `exhausted:${s.id}:${stage}`, vars);
    } else {
      // Base the next reminder on this job's scheduled time (not wall clock) so a re-run is deterministic.
      await scheduleReminder(s.id, stage, n + 1, job.run_at, epoch);
    }
    return `reminder ${n} sent`;
  });
});

// ---- Stage 4: form submitted -------------------------------------------------------------

export interface ParentForm {
  studentDob?: string; school?: string; city?: string; studentPhone?: string; goals?: string;
  language?: string; consent?: boolean;
}

export async function submitParentForm(rawToken: string, form: ParentForm) {
  const tok = await checkToken(rawToken, 'onboarding_form');
  if (!tok.ok) throw Object.assign(new Error(tok.reason === 'expired' ? 'This link has expired' : 'Invalid link'), { status: tok.reason === 'expired' ? 410 : 404 });
  if (!form.consent) throw Object.assign(new Error('Consent is required'), { status: 400 });
  const studentPhone = form.studentPhone ? normalizePhone(form.studentPhone) : null;
  return tx(async () => {
    const s = (await lockStudent(tok.studentId))!;
    const existing = await q.get('SELECT 1 FROM parent_forms WHERE student_id = ?', s.id);
    if (existing) return { alreadySubmitted: true };
    await q.run('INSERT INTO parent_forms(student_id, data, submitted_at) VALUES (?,?,?)', s.id, JSON.stringify({ ...form, studentPhone }), now());
    if (studentPhone) await q.run('UPDATE students SET student_phone = ? WHERE id = ?', studentPhone, s.id);
    await retireTokens(s.id, 'onboarding_form');
    await audit('parent', 'form_submitted', s.id, null, now());
    // The submission IS the notification: we transition in the same request, no polling.
    if (s.stage === 'PARENT_FORM') await transition((await getStudent(s.id))!, 'APP_INSTALL', 'Parent submitted onboarding form');
    return { alreadySubmitted: false };
  });
}

export async function recordApkDownload(rawToken: string): Promise<{ ok: boolean; reason?: string }> {
  const tok = await checkToken(rawToken, 'apk_download');
  if (!tok.ok) return { ok: false, reason: tok.reason };
  await q.run('UPDATE students SET apk_downloaded_at = COALESCE(apk_downloaded_at, ?) WHERE id = ?', now(), tok.studentId);
  await audit('parent', 'apk_downloaded', tok.studentId, null, now());
  return { ok: true };
}

/** "Installed" = first successful OTP login from the app. A download click alone proves nothing. */
export function recordFirstLogin(studentId: number) {
  return tx(async () => {
    const s = (await lockStudent(studentId))!;
    await q.run('UPDATE students SET first_login_at = COALESCE(first_login_at, ?), last_seen_at = ? WHERE id = ?', now(), now(), s.id);
    if (s.stage === 'APP_INSTALL') {
      await q.run('UPDATE students SET question_tree_version = ? WHERE id = ?', await activeTreeVersion(), s.id);
      await retireTokens(s.id, 'apk_download');
      await transition((await getStudent(s.id))!, 'APP_ONBOARDING', 'First login in the app (OTP verified)');
    }
  });
}

export function completeAppOnboarding(studentId: number) {
  return tx(async () => {
    const s = (await lockStudent(studentId))!;
    if (s.stage === 'APP_ONBOARDING') await transition(s, 'ACTIVE', 'Finished in-app onboarding');
  });
}

/**
 * A parent opening an expired link shouldn't be a dead end: if the step is still pending we send a fresh
 * link ourselves (once per day per stage, quiet hours respected) instead of asking them to chase us.
 */
export function reissueExpiredLink(studentId: number, purpose: 'onboarding_form' | 'apk_download'): Promise<boolean> {
  return tx(async () => {
    const s = await lockStudent(studentId);
    if (!s || s.paused) return false;
    if (purpose === 'onboarding_form' ? s.stage !== 'PARENT_FORM' : s.stage !== 'APP_INSTALL') return false;
    const key = `s${s.id}:expired_reissue:${s.stage}:${istDate(now())}`;
    const vars = await studentVars(s.id);
    if (purpose === 'onboarding_form') {
      const link = `${BASE_URL()}/onboard/${await issueToken(s.id, 'onboarding_form', getConfig().links.onboardingTtlHours)}`;
      await enqueueNotification({ studentId: s.id, template: 'parent_onboarding_link', vars: { ...vars, link }, recipients: [parentRecipient(s)], dedupeKey: key, guardStage: s.stage });
    } else {
      await sendAppLink(s, key, 'app_download', vars);
    }
    await audit('system', 'expired_link_reissued', s.id, { purpose }, now());
    return true;
  });
}

// ---- Admin overrides ---------------------------------------------------------------------

export function pause(studentId: number, actor: string) {
  return tx(async () => {
    await q.run('UPDATE students SET paused = 1 WHERE id = ?', studentId);
    await cancelPendingJobs(studentId, 'stage_reminder', 'Paused by admin');
    await audit(actor, 'paused', studentId, null, now());
  });
}

export function resume(studentId: number, actor: string) {
  return tx(async () => {
    await q.run('UPDATE students SET paused = 0 WHERE id = ?', studentId);
    const s = (await getStudent(studentId))!;
    if (s.stage === 'ACTIVE') await scheduleEngagementCheck(s.id);
    else await scheduleReminder(s.id, s.stage, s.reminders_sent + 1, now(), `resume${now()}`);
    await audit(actor, 'resumed', studentId, null, now());
  });
}

export function resendStep(studentId: number, actor: string) {
  return tx(async () => {
    const s = (await lockStudent(studentId))!;
    const vars = await studentVars(s.id);
    const key = `s${s.id}:manual:${s.stage}:${now()}`;
    if (s.stage === 'PARENT_FORM') {
      const link = `${BASE_URL()}/onboard/${await issueToken(s.id, 'onboarding_form', getConfig().links.onboardingTtlHours)}`;
      await enqueueNotification({ studentId: s.id, template: 'parent_onboarding_link', vars: { ...vars, link }, recipients: [parentRecipient(s)], dedupeKey: key, guardStage: s.stage });
    } else if (s.stage === 'APP_INSTALL' || s.stage === 'APP_ONBOARDING') {
      await sendAppLink(s, key, 'app_download', vars, false);
    } else {
      throw Object.assign(new Error('Nothing to resend: student is active'), { status: 400 });
    }
    await audit(actor, 'manual_resend', s.id, { stage: s.stage }, now());
    return { stage: s.stage };
  });
}
