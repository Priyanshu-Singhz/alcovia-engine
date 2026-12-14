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
export function raiseEscalation(studentId: number, kind: string, reason: string, dedupeKey: string, extraVars: Record<string, unknown> = {}): boolean {
  const r = q.run(`INSERT OR IGNORE INTO escalations(student_id, kind, reason, dedupe_key, created_at) VALUES (?,?,?,?,?)`,
    studentId, kind, reason, dedupeKey, now());
  if (Number(r.changes) !== 1) return false;
  const tpl = TEMPLATE_FOR[kind];
  const cro = croRecipient(studentId);
  if (tpl && cro) {
    enqueueNotification({
      studentId, template: tpl, vars: { ...studentVars(studentId), reason, ...extraVars },
      recipients: [cro], dedupeKey: `esc:${dedupeKey}`,
    });
  }
  return true;
}

export function resolveEscalation(id: number, resolution: string) {
  q.run('UPDATE escalations SET resolved_at=?, resolution=? WHERE id=? AND resolved_at IS NULL', now(), resolution, id);
}
