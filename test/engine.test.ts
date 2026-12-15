import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_FILE = ':memory:'; // in-memory embedded Postgres (PGlite)
delete process.env.DATABASE_URL;
const { q, closeDb } = await import('../src/db.ts');
const time = await import('../src/time.ts');
const jobs = await import('../src/jobs.ts');
await import('../src/notify.ts');
const pipeline = await import('../src/pipeline.ts');
const questions = await import('../src/questions.ts');
const admin = await import('../src/admin.ts');
const rp = await import('../src/razorpay.ts');

await admin.seedBase();
await questions.saveTree(questions.DEFAULT_TREE, 'test');
after(() => closeDb());
const IST = (d: string) => Date.parse(`${d}+05:30`);
const W = { start: '08:00', end: '20:00' };

test('quiet hours: 22:00 IST is deferred to 08:00 next day, daytime is untouched', async () => {
  assert.equal(time.nextAllowedSendTime(IST('2026-12-14T22:00:00'), W), IST('2026-12-15T08:00:00'));
  assert.equal(time.nextAllowedSendTime(IST('2026-12-15T03:10:00'), W), IST('2026-12-15T08:00:00'));
  assert.equal(time.nextAllowedSendTime(IST('2026-12-15T13:37:00'), W), IST('2026-12-15T13:37:00'));
  assert.equal(time.nextAllowedSendTime(IST('2026-12-15T20:00:00'), W), IST('2026-12-16T08:00:00')); // end is exclusive
  // independent of the server's TZ: IST is computed from a fixed offset
  assert.equal(time.istDate(IST('2026-12-15T00:30:00')), '2026-12-15');
});

test('decision model never asks exam questions after "not preparing"', async () => {
  const t = questions.DEFAULT_TREE;
  let a: questions.Answers = { grade: '8-9', competitive_exam: 'no' };
  assert.equal(questions.nextQuestion(t, a)?.id, 'school_focus');
  // change of mind: answering "yes" later then "no" prunes the exam answers
  a = questions.pruneAnswers(t, { grade: '8-9', competitive_exam: 'yes', exam_name: 'jee', exam_hours: 'gt4' });
  assert.ok(a.exam_name);
  a = questions.pruneAnswers(t, { ...a, competitive_exam: 'no' });
  assert.equal(a.exam_name, undefined);
  assert.equal(a.exam_hours, undefined);
  assert.ok(!questions.visibleCards(t, a).some(c => c.id.startsWith('exam')));
});

test('tree validation rejects forward references and unknown option values', async () => {
  const bad = { questions: [
    { id: 'a', text: 'A?', type: 'single', options: [{ value: 'y', label: 'Y' }], when: { q: 'b', eq: 'y' } },
    { id: 'b', text: 'B?', type: 'single', options: [{ value: 'y', label: 'Y' }], when: { q: 'a', eq: 'yes' } },
  ], cards: [] } as questions.Tree;
  const errs = questions.validateTree(bad);
  assert.ok(errs.some(e => e.includes('EARLIER')));
  assert.ok(errs.some(e => e.includes('"yes" is not an option')));
});

test('duplicate triggers start onboarding exactly once', async () => {
  const input = { name: 'Dup Test', parentName: 'P Parent', parentPhone: '9811111111', parentEmail: 'p@example.com' };
  const a = await pipeline.enterPipeline('trial', 'trial:same-key', input);
  const b = await pipeline.enterPipeline('trial', 'trial:same-key', input);
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(b.studentId, a.studentId);
  assert.equal((await q.get<{ n: number }>('SELECT COUNT(*) n FROM students WHERE name = ?', 'Dup Test'))!.n, 1);
  // a signed webhook replayed twice for the same order also converges
  const order = await rp.createOrder({ name: 'Webhook Kid', parentName: 'W Parent', parentPhone: '9822222222', parentEmail: 'w@example.com' });
  const { body, signature } = rp.buildSignedWebhook(order.orderId, 'pay_x');
  const w1 = await rp.handleWebhook(body, signature) as any;
  const w2 = await rp.handleWebhook(body, signature) as any;
  assert.equal(w1.duplicate, false);
  assert.equal(w2.duplicate, true);
  await assert.rejects(() => rp.handleWebhook(body, 'bad-signature'), /Invalid webhook signature/);
});

test('reminders: every 4h in the window, deferred at night, escalate at 3, stop at 6, cancel on progress', async () => {
  // Start at 19:00 IST on a fresh day
  await time.setNow(IST('2027-01-10T19:00:00'));
  const { studentId } = await pipeline.enterPipeline('trial', 'trial:reminders', { name: 'Rem Test', parentName: 'R Parent', parentPhone: '9833333333', parentEmail: 'r@example.com' });
  await jobs.advanceTo(IST('2027-01-12T21:00:00'));
  const sent = await q.all<{ due_at: number; sent_at: number }>(
    `SELECT due_at, sent_at FROM notifications WHERE student_id = ? AND template = 'parent_form_reminder' AND channel = 'email' ORDER BY id`, studentId);
  const sentIst = sent.map(n => new Date(n.sent_at + 330 * 60000).toISOString().slice(5, 16));
  // link 19:00 -> reminder due 23:00 => 08:00; then 12:00, 16:00; then due 20:00 => next day 08:00, 12:00, 16:00
  assert.deepEqual(sentIst, ['01-11T08:00', '01-11T12:00', '01-11T16:00', '01-12T08:00', '01-12T12:00', '01-12T16:00']);
  for (const n of sent) assert.ok(time.inSendWindow(n.sent_at, W), 'never sent in quiet hours');
  const esc = (await q.all<{ kind: string }>('SELECT kind FROM escalations WHERE student_id = ?', studentId)).map(e => e.kind);
  assert.deepEqual(esc.sort(), ['reminders_exhausted', 'stage_escalation']);
  assert.equal((await q.get<{ n: number }>(`SELECT COUNT(*) n FROM jobs WHERE student_id = ? AND type = 'stage_reminder' AND status = 'pending'`, studentId))!.n, 0);
});

test('form submission moves stage and cancels a reminder that was waiting for 8 AM', async () => {
  await time.setNow(IST('2027-02-01T19:30:00'));
  const { studentId } = await pipeline.enterPipeline('trial', 'trial:cancel', { name: 'Cancel Test', parentName: 'C Parent', parentPhone: '9844444444', parentEmail: 'c@example.com' });
  await jobs.advanceTo(IST('2027-02-01T23:40:00')); // reminder 1 due 23:30 is now waiting for 08:00
  const link = (await q.get<{ body: string }>(`SELECT body FROM notifications WHERE student_id = ? AND body LIKE '%/onboard/%' LIMIT 1`, studentId))!.body;
  const token = link.match(/\/onboard\/([\w-]+)/)![1];
  await pipeline.submitParentForm(token, { consent: true });
  await jobs.advanceTo(IST('2027-02-02T09:00:00'));
  const s = await q.get<{ stage: string }>('SELECT stage FROM students WHERE id = ?', studentId)!;
  assert.equal(s.stage, 'APP_INSTALL');
  const formReminders = (await q.get<{ n: number }>(`SELECT COUNT(*) n FROM notifications WHERE student_id = ? AND template = 'parent_form_reminder'`, studentId))!.n;
  assert.equal(formReminders, 0, 'no form reminder after the form was submitted');
  assert.ok(await q.get(`SELECT 1 FROM notifications WHERE student_id = ? AND template = 'app_download' AND status = 'delivered'`, studentId));
  await assert.rejects(() => pipeline.submitParentForm('not-a-real-token-xxxxxxxxxxxx', { consent: true }), /Invalid link/);
});

test('failed WhatsApp falls back to SMS; invalid number is flagged, never silent', async () => {
  await time.setNow(IST('2027-03-01T10:00:00'));
  const a = await pipeline.enterPipeline('trial', 'trial:fb1', { name: 'FB One', parentName: 'F Parent', parentPhone: '9855555000', parentEmail: 'f@example.com' });
  const b = await pipeline.enterPipeline('trial', 'trial:fb2', { name: 'FB Two', parentName: 'G Parent', parentPhone: '9855555999', parentEmail: 'g.bounce@example.com' });
  await jobs.advanceTo(IST('2027-03-01T10:05:00'));
  const sms = await q.get<{ status: string }>(`SELECT status FROM notifications WHERE student_id = ? AND channel = 'sms' AND template = 'parent_onboarding_link'`, a.studentId)!;
  assert.equal(sms.status, 'delivered');
  const sb = await q.get<{ parent_phone_invalid: number; parent_email_invalid: number }>('SELECT * FROM students WHERE id = ?', b.studentId)!;
  assert.equal(sb.parent_phone_invalid, 1);
  assert.equal(sb.parent_email_invalid, 1);
  assert.ok(await q.get(`SELECT 1 FROM escalations WHERE student_id = ? AND kind = 'unreachable'`, b.studentId), 'CRO task opened for unreachable parent');
});

test('restart safety: a job left running by a crash is recovered and not double-sent', async () => {
  await time.setNow(IST('2027-04-01T10:00:00'));
  const { studentId } = await pipeline.enterPipeline('trial', 'trial:crash', { name: 'Crash Test', parentName: 'K Parent', parentPhone: '9866666666', parentEmail: 'k@example.com' });
  const n = await q.get<{ id: number }>(`SELECT id FROM notifications WHERE student_id = ? AND channel = 'email' AND recipient_role = 'parent'`, studentId)!;
  // Simulate: provider accepted the message, then the process died before we recorded it.
  await q.run(`INSERT INTO provider_log(idempotency_key, channel, message_id, at) VALUES (?, 'email', 'em_original', 0)`, `notif:${n.id}`);
  await q.run(`UPDATE notifications SET status = 'sending', attempts = 1 WHERE id = ?`, n.id);
  await q.run(`UPDATE jobs SET status = 'running', locked_until = ? WHERE dedupe_key = ?`, Date.now() + 999999, `deliver:${n.id}:1`);
  assert.equal(await jobs.recoverStaleJobs() >= 1, true);
  await jobs.advanceTo(IST('2027-04-01T10:01:00'));
  const after = await q.get<{ status: string; provider_message_id: string }>('SELECT * FROM notifications WHERE id = ?', n.id)!;
  assert.equal(after.status, 'delivered');
  assert.equal(after.provider_message_id, 'em_original', 'provider idempotency returned the original message');
  assert.equal((await q.get<{ n: number }>(`SELECT COUNT(*) n FROM provider_log WHERE idempotency_key = ?`, `notif:${n.id}`))!.n, 1);
});

test('expired form link: parent gets a fresh one automatically (once a day), old link still refused', async () => {
  await time.setNow(IST('2027-05-01T10:00:00'));
  const { studentId } = await pipeline.enterPipeline('trial', 'trial:expiry', { name: 'Expiry Test', parentName: 'E Parent', parentPhone: '9877777711', parentEmail: 'e@example.com' });
  await jobs.advanceTo(IST('2027-05-01T10:01:00'));
  const body = (await q.get<{ body: string }>(`SELECT body FROM notifications WHERE student_id = ? AND template = 'parent_onboarding_link' LIMIT 1`, studentId))!.body;
  const token = body.match(/\/onboard\/([\w-]+)/)![1];
  const { checkToken } = await import('../src/tokens.ts');
  await jobs.advanceTo(IST('2027-05-05T10:00:00')); // > 72h later
  assert.equal((await checkToken(token, 'onboarding_form')).ok, false);
  const before = (await q.get<{ n: number }>(`SELECT COUNT(*) n FROM notifications WHERE student_id = ? AND dedupe_key LIKE '%expired_reissue%'`, studentId))!.n;
  assert.equal(await pipeline.reissueExpiredLink(studentId, 'onboarding_form'), true);
  await pipeline.reissueExpiredLink(studentId, 'onboarding_form'); // second visit the same day: no second message
  const after = (await q.get<{ n: number }>(`SELECT COUNT(*) n FROM notifications WHERE student_id = ? AND dedupe_key LIKE '%expired_reissue%'`, studentId))!.n;
  assert.equal(after - before, 2, 'one WhatsApp + one email, not doubled');
});

test('engagement: no nudge on activation day; student, then parent, then CRO; session alerts reach all three', async () => {
  const engagement = await import('../src/engagement.ts');
  await time.setNow(IST('2027-06-01T18:00:00'));
  const { studentId } = await pipeline.enterPipeline('trial', 'trial:engage', { name: 'Engage Test', parentName: 'En Parent', parentPhone: '9877777722', parentEmail: 'en@example.com', studentPhone: '9877777733' });
  await q.run(`UPDATE students SET stage = 'APP_ONBOARDING' WHERE id = ?`, studentId);
  await pipeline.completeAppOnboarding(studentId);
  const count = async (tpl: string) => (await q.get<{ n: number }>(`SELECT COUNT(*) n FROM notifications WHERE student_id = ? AND template = ?`, studentId, tpl))!.n;
  await jobs.advanceTo(IST('2027-06-01T19:30:00'));
  assert.equal(await count('student_log_nudge'), 0, 'grace on activation day');
  await jobs.advanceTo(IST('2027-06-02T19:30:00'));
  assert.equal(await count('student_log_nudge'), 1);
  assert.equal(await count('parent_log_nudge'), 0);
  await jobs.advanceTo(IST('2027-06-03T19:30:00'));
  assert.equal(await count('parent_log_nudge'), 1);
  await jobs.advanceTo(IST('2027-06-04T19:30:00'));
  assert.ok(await q.get(`SELECT 1 FROM escalations WHERE student_id = ? AND kind = 'engagement'`, studentId), 'CRO escalation after 3 missed days');
  await engagement.createSession(studentId, 'Mentor 1:1', IST('2027-06-05T11:00:00'));
  await jobs.advanceTo(IST('2027-06-05T12:00:00'));
  const roles = async (tpl: string) => (await q.all<{ r: string }>(`SELECT DISTINCT recipient_role r FROM notifications WHERE student_id = ? AND template = ? ORDER BY r`, studentId, tpl)).map(x => x.r);
  assert.deepEqual(await roles('session_reminder'), ['cro', 'parent', 'student']);
  assert.deepEqual(await roles('session_missed'), ['cro', 'parent', 'student']);
});

test('failed payment never starts onboarding and is surfaced for ops; a later success clears it', async () => {
  const order = await rp.createOrder({ name: 'Failpay Kid', parentName: 'Fp Parent', parentPhone: '9877777744', parentEmail: 'fp@example.com' });
  const f = rp.buildSignedWebhook(order.orderId, 'pay_fail', 'Your bank declined this card.');
  await rp.handleWebhook(f.body, f.signature);
  assert.equal((await q.get<{ n: number }>(`SELECT COUNT(*) n FROM students WHERE name = 'Failpay Kid'`))!.n, 0);
  assert.ok((await admin.needsAttention()).some(i => i.kind === 'payment_failed' && i.title.includes('Failpay Kid')));
  const retry = await rp.createOrder({ name: 'Failpay Kid', parentName: 'Fp Parent', parentPhone: '9877777744', parentEmail: 'fp@example.com' });
  const ok = rp.buildSignedWebhook(retry.orderId, 'pay_ok');
  await rp.handleWebhook(ok.body, ok.signature);
  assert.ok(!(await admin.needsAttention()).some(i => i.kind === 'payment_failed' && i.title.includes('Failpay Kid')), 'cleared once they paid');
});
