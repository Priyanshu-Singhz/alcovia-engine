// Read models for the admin panel. Everything is derived from the same tables the engine writes,
// at request time, so what the panel shows is what the engine is acting on (no second copy to drift).
import { q, tx } from './db.ts';
import { getConfig } from './config.ts';
import { now, HOUR, resetClock } from './time.ts';
import { STAGE_LABEL, STAGES, humanDuration, type Stage, type Student } from './students.ts';
import { getTree, getAnswers, visibleCards } from './questions.ts';
import { missedDays } from './engagement.ts';

export async function overview() {
  const t = now();
  const cfg = getConfig();
  const students = await q.all<Student & { cro_name: string; next_reminder: number | null; open_escalations: number; failed_sends: number }>(`
    SELECT s.*, c.name cro_name,
      (SELECT MIN(run_at) FROM jobs j WHERE j.student_id = s.id AND j.type = 'stage_reminder' AND j.status = 'pending') next_reminder,
      (SELECT COUNT(*) FROM escalations e WHERE e.student_id = s.id AND e.resolved_at IS NULL) open_escalations,
      (SELECT COUNT(*) FROM notifications n WHERE n.student_id = s.id AND n.status = 'failed' AND n.acknowledged = 0
         AND NOT EXISTS (SELECT 1 FROM notifications f WHERE f.id = n.fallback_id AND f.status = 'delivered')) failed_sends
    FROM students s LEFT JOIN cros c ON c.id = s.cro_id ORDER BY s.stage_entered_at`);
  const rows = students.map(s => ({
    id: s.id, name: s.name, parentName: s.parent_name, parentPhone: s.parent_phone, stage: s.stage, stageLabel: STAGE_LABEL[s.stage],
    source: s.source, cro: s.cro_name, inStageMs: t - s.stage_entered_at, inStage: humanDuration(t - s.stage_entered_at),
    stuck: s.stage !== 'ACTIVE' && t - s.stage_entered_at > cfg.stuckAfterHours * HOUR,
    remindersSent: s.reminders_sent, maxReminders: cfg.reminders.maxReminders, nextReminder: s.next_reminder,
    paused: !!s.paused, openEscalations: s.open_escalations, failedSends: s.failed_sends,
    contactIssues: [s.parent_phone_invalid && 'parent phone', s.parent_email_invalid && 'parent email', s.student_phone_invalid && 'student phone'].filter(Boolean),
    apkDownloaded: !!s.apk_downloaded_at, createdAt: s.created_at,
  }));

  const delivered = (await q.get<{ n: number }>(`SELECT COUNT(*) n FROM notifications WHERE status = 'delivered'`))!.n;
  const failed = (await q.get<{ n: number }>(`SELECT COUNT(*) n FROM notifications WHERE status = 'failed'`))!.n;
  const held = (await q.get<{ n: number }>(`SELECT COUNT(*) n FROM notifications WHERE scheduled_for > due_at + 60000`))!.n;
  const dupes = (await q.get<{ n: number }>('SELECT COALESCE(SUM(duplicate_hits), 0) n FROM pipeline_events'))!.n;
  const activations = await q.all<{ ms: number }>(`SELECT h.at - s.created_at ms FROM stage_history h JOIN students s ON s.id = h.student_id WHERE h.to_stage = 'ACTIVE' ORDER BY ms`);
  const median = activations.length ? activations[Math.floor(activations.length / 2)].ms : null;

  return {
    stages: STAGES.map(st => ({ id: st, label: STAGE_LABEL[st], count: rows.filter(r => r.stage === st).length })),
    students: rows,
    metrics: {
      total: rows.length,
      active: rows.filter(r => r.stage === 'ACTIVE').length,
      medianTimeToActive: median == null ? null : humanDuration(median),
      deliveryRate: delivered + failed ? Math.round((delivered / (delivered + failed)) * 1000) / 10 : null,
      delivered, failed, heldForQuietHours: held, duplicatesBlocked: dupes,
    },
    attentionCount: (await needsAttention()).length,
  };
}

export async function needsAttention() {
  const cfg = getConfig();
  const t = now();
  const items: { kind: string; id: string; studentId: number | null; studentName: string | null; title: string; detail: string; at: number; action?: string; refId?: number; refKey?: string }[] = [];
  for (const n of await q.all(`SELECT n.*, s.name sname FROM notifications n LEFT JOIN students s ON s.id = n.student_id
      WHERE n.status = 'failed' AND n.acknowledged = 0
        AND NOT EXISTS (SELECT 1 FROM notifications f WHERE f.id = n.fallback_id AND f.status = 'delivered') -- fallback worked: no action
      ORDER BY n.updated_at DESC`)) {
    items.push({ kind: 'failed_send', id: `n${n.id}`, refId: n.id, studentId: n.student_id, studentName: n.sname,
      title: `${n.channel.toUpperCase()} to ${n.recipient_role} failed${n.fallback_id ? ' → fell back to SMS' : ''}`,
      detail: `${n.to_address}: ${n.error}`, at: n.updated_at, action: 'retry' });
  }
  // Failed payments with no later successful payment from the same parent: someone should help them finish.
  for (const p of await q.all(`SELECT * FROM payment_orders o WHERE o.status = 'failed' AND o.acknowledged = 0
      AND NOT EXISTS (SELECT 1 FROM payment_orders x WHERE x.status = 'paid' AND x.enrollment::json->>'parentPhone' = o.enrollment::json->>'parentPhone' AND x.created_at >= o.created_at)`)) {
    const e = JSON.parse(p.enrollment);
    items.push({ kind: 'payment_failed', id: `p${p.order_id}`, refKey: p.order_id, studentId: null, studentName: null,
      title: `Payment failed: ${e.name}`, detail: `${e.parentName} · ${e.parentPhone} · ${p.failure ?? 'failed'}${p.failed_attempts > 1 ? ` (${p.failed_attempts} attempts)` : ''}`,
      at: p.failed_at ?? p.created_at, action: 'ack-payment' });
  }
  for (const e of await q.all(`SELECT e.*, s.name sname FROM escalations e JOIN students s ON s.id = e.student_id WHERE e.resolved_at IS NULL ORDER BY e.created_at DESC`)) {
    items.push({ kind: 'escalation', id: `e${e.id}`, refId: e.id, studentId: e.student_id, studentName: e.sname,
      title: ({ stage_escalation: 'CRO call needed', reminders_exhausted: 'Reminders exhausted', unreachable: 'Contact unreachable', engagement: 'Engagement drop', possible_duplicate: 'Possible duplicate enrolment' } as Record<string, string>)[e.kind] ?? e.kind,
      detail: e.reason, at: e.created_at, action: 'resolve' });
  }
  for (const s of await q.all<Student>(`SELECT * FROM students WHERE stage != 'ACTIVE' AND stage_entered_at < ? AND id NOT IN (SELECT student_id FROM escalations WHERE resolved_at IS NULL)`, t - cfg.stuckAfterHours * HOUR)) {
    items.push({ kind: 'stuck', id: `s${s.id}`, studentId: s.id, studentName: s.name, title: `Stuck: ${STAGE_LABEL[s.stage as Stage]}`,
      detail: `${humanDuration(t - s.stage_entered_at)} in stage${s.paused ? ' (automation paused)' : ''}`, at: s.stage_entered_at });
  }
  for (const s of await q.all<Student>('SELECT * FROM students WHERE parent_phone_invalid = 1 OR parent_email_invalid = 1 OR student_phone_invalid = 1')) {
    const bad = [s.parent_phone_invalid && `parent phone ${s.parent_phone}`, s.parent_email_invalid && `parent email ${s.parent_email}`, s.student_phone_invalid && `student phone ${s.student_phone}`].filter(Boolean).join(', ');
    items.push({ kind: 'contact', id: `c${s.id}`, studentId: s.id, studentName: s.name, title: 'Invalid contact details', detail: bad, at: s.created_at });
  }
  for (const j of await q.all(`SELECT * FROM jobs WHERE status = 'failed' ORDER BY finished_at DESC LIMIT 50`)) {
    items.push({ kind: 'job_failed', id: `j${j.id}`, studentId: j.student_id, studentName: null, title: `System job failed: ${j.type}`, detail: j.last_error, at: j.finished_at });
  }
  return items.sort((a, b) => b.at - a.at);
}

export async function studentDetail(id: number) {
  const s = await q.get<Student & { cro_name: string; cro_phone: string }>('SELECT s.*, c.name cro_name, c.phone cro_phone FROM students s LEFT JOIN cros c ON c.id = s.cro_id WHERE s.id = ?', id);
  if (!s) return null;
  const tree = await getTree(s.question_tree_version);
  const answers = await getAnswers(id);
  return {
    student: { ...s, stageLabel: STAGE_LABEL[s.stage], inStage: humanDuration(now() - s.stage_entered_at) },
    history: await q.all('SELECT * FROM stage_history WHERE student_id = ? ORDER BY at, id', id),
    notifications: await q.all('SELECT * FROM notifications WHERE student_id = ? ORDER BY created_at DESC, id DESC', id),
    upcoming: await q.all(`SELECT id, type, payload, run_at, due_at FROM jobs WHERE student_id = ? AND status = 'pending' ORDER BY run_at`, id),
    escalations: await q.all('SELECT * FROM escalations WHERE student_id = ? ORDER BY created_at DESC', id),
    events: await q.all('SELECT * FROM pipeline_events WHERE student_id = ?', id),
    audit: await q.all('SELECT * FROM audit_log WHERE student_id = ? ORDER BY at DESC, id DESC LIMIT 50', id),
    form: (await q.get('SELECT * FROM parent_forms WHERE student_id = ?', id)) ?? null,
    answers: tree.questions.filter(qq => answers[qq.id] !== undefined).map(qq => ({
      question: qq.text, value: [answers[qq.id]].flat().map(v => qq.options?.find(o => o.value === v)?.label ?? v).join(', '),
    })),
    cards: visibleCards(tree, answers).map(c => c.title),
    sessions: await q.all('SELECT * FROM sessions WHERE student_id = ? ORDER BY starts_at DESC', id),
    logs: await q.all('SELECT * FROM study_logs WHERE student_id = ? ORDER BY ist_date DESC LIMIT 14', id),
    missedLogDays: s.stage === 'ACTIVE' ? await missedDays(id, s.stage_entered_at) : null,
  };
}

export function outbox(filter: { status?: string; channel?: string; limit?: number }) {
  const where: string[] = [];
  const params: string[] = [];
  if (filter.status) { where.push('n.status = ?'); params.push(filter.status); }
  if (filter.channel) { where.push('n.channel = ?'); params.push(filter.channel); }
  return q.all(`SELECT n.*, s.name student_name FROM notifications n LEFT JOIN students s ON s.id = n.student_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY n.scheduled_for DESC, n.id DESC LIMIT ${Math.min(filter.limit ?? 300, 1000)}`, ...params);
}

export async function seedBase() {
  if (!(await q.get('SELECT 1 FROM cros LIMIT 1'))) {
    await q.run(`INSERT INTO cros(name, phone, email) VALUES
      ('Aditi Sharma', '+919810000001', 'aditi.cro@alcovia.example'),
      ('Rohan Mehta', '+919810000002', 'rohan.cro@alcovia.example'),
      ('Kavya Iyer', '+919810000003', 'kavya.cro@alcovia.example')`);
  }
}

export async function resetDemo() {
  await tx(async () => {
    for (const t of ['answers', 'study_logs', 'sessions', 'escalations', 'audit_log', 'otps', 'app_sessions', 'parent_forms', 'link_tokens',
      'provider_log', 'notifications', 'jobs', 'stage_history', 'pipeline_events', 'payment_orders', 'students']) await q.run(`DELETE FROM ${t}`);
    await resetClock();
  });
}
