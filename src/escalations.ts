// Escalations are tasks for a human (the student's CRO). They are deduped (one open task per
// reason), always visible in "Needs attention", and the CRO is notified when one opens.
import { q } from './db.ts';
import { now } from './time.ts';
import { enqueueNotification } from './notify.ts';
import { studentVars, croRecipient } from './students.ts';

const TEMPLATE_FOR: Record<string, string> = {
  stage_escalation: 'cro_escalation',
  reminders_exhausted: 'cro_reminders_exhausted',
  unreachable: 'cro_unreachable',
  engagement: 'cro_engagement_escalation',
};

/** Must run inside a transaction. Returns false if an identical task already exists. */
export async function raiseEscalation(studentId: number, kind: string, reason: string, dedupeKey: string, extraVars: Record<string, unknown> = {}): Promise<boolean> {
  const r = await q.run(`INSERT INTO escalations(student_id, kind, reason, dedupe_key, created_at) VALUES (?,?,?,?,?) ON CONFLICT (dedupe_key) DO NOTHING`,
    studentId, kind, reason, dedupeKey, now());
  if (r.changes !== 1) return false;
  const tpl = TEMPLATE_FOR[kind];
  const cro = await croRecipient(studentId);
  if (tpl && cro) {
    await enqueueNotification({
      studentId, template: tpl, vars: { ...(await studentVars(studentId)), reason, ...extraVars },
      recipients: [cro], dedupeKey: `esc:${dedupeKey}`,
    });
  }
  return true;
}

export async function resolveEscalation(id: number, resolution: string) {
  await q.run('UPDATE escalations SET resolved_at=?, resolution=? WHERE id=? AND resolved_at IS NULL', now(), resolution, id);
}
