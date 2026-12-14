// Stage 6: after onboarding, a daily check per active student (at a configurable IST time) plus a check
// per mentor session. Escalation ladder for a missing study log: student -> student + parent -> CRO task.
import { q, tx } from './db.ts';
import { getConfig } from './config.ts';
import { now, istDate, nextIstTime, DAY, MINUTE, fmtIST } from './time.ts';
import { schedule, registerHandler } from './jobs.ts';
import { enqueueNotification } from './notify.ts';
import { raiseEscalation } from './escalations.ts';
import { getStudent, parentRecipient, studentRecipient, croRecipient, studentVars } from './students.ts';

export function scheduleEngagementCheck(studentId: number) {
  const runAt = nextIstTime(now(), getConfig().engagement.checkTime);
  schedule('engagement_check', { studentId }, runAt, `engagement:${studentId}:${istDate(runAt)}`, studentId);
}

/** Consecutive IST days, ending today, without a study log (not counting days before they went active). */
export function missedDays(studentId: number, activeSince: number): number {
  let n = 0;
  for (let t = now(); t >= activeSince - DAY && n < 60; t -= DAY) {
    if (istDate(t) <= istDate(activeSince)) break; // activation day is a grace day
    if (q.get('SELECT 1 FROM study_logs WHERE student_id = ? AND ist_date = ?', studentId, istDate(t))) break;
    n++;
  }
  return n;
}

registerHandler('engagement_check', async ({ studentId }: { studentId: number }) => {
  const s = getStudent(studentId);
  if (!s || s.stage !== 'ACTIVE') return 'not active';
  if (s.paused) return 'paused';
  const cfg = getConfig().engagement;
  const today = istDate(now());
  const missed = missedDays(s.id, s.stage_entered_at);
  const actions: string[] = [];
  tx(() => {
    const vars = { ...studentVars(s.id), missedDays: missed };
    if (missed >= 1) {
      const r = studentRecipient(s) ?? parentRecipient(s);
      enqueueNotification({ studentId: s.id, template: 'student_log_nudge', vars, recipients: [r], dedupeKey: `eng:${s.id}:${today}:student`, channels: ['whatsapp'] });
      actions.push('student nudged');
    }
    if (missed >= cfg.parentAfterMissedDays) {
      enqueueNotification({ studentId: s.id, template: 'parent_log_nudge', vars, recipients: [parentRecipient(s)], dedupeKey: `eng:${s.id}:${today}:parent`, channels: ['whatsapp'] });
      actions.push('parent nudged');
    }
    if (missed >= cfg.croAfterMissedDays) {
      const streakStart = istDate(now() - (missed - 1) * DAY);
      if (raiseEscalation(s.id, 'engagement', `No study log for ${missed} days`, `eng_esc:${s.id}:${streakStart}`, context(s.id))) actions.push('CRO escalated');
    }
    const lastSeen = s.last_seen_at ?? s.first_login_at;
    if (lastSeen && now() - lastSeen > cfg.inactivityDays * DAY) {
      if (raiseEscalation(s.id, 'engagement', `No app activity for ${Math.floor((now() - lastSeen) / DAY)} days`, `inactive:${s.id}:${istDate(lastSeen)}`, context(s.id))) actions.push('inactivity escalated');
    }
    scheduleEngagementCheck(s.id);
  });
  return `missed=${missed}; ${actions.join(', ') || 'all good'}`;
});

function context(studentId: number) {
  const last = q.get<{ d: string }>('SELECT MAX(ist_date) d FROM study_logs WHERE student_id = ?', studentId)?.d;
  const s = getStudent(studentId)!;
  const missedSessions = q.get<{ n: number }>(`SELECT COUNT(*) n FROM sessions WHERE student_id = ? AND status = 'missed' AND starts_at > ?`, studentId, now() - 14 * DAY)!.n;
  return { lastLog: last ?? 'never', lastSeen: fmtIST(s.last_seen_at) || 'never', missedSessions };
}

export function logStudy(studentId: number, minutes: number, note: string) {
  q.run(`INSERT INTO study_logs(student_id, ist_date, minutes, note, at) VALUES (?,?,?,?,?)
         ON CONFLICT(student_id, ist_date) DO UPDATE SET minutes = excluded.minutes, note = excluded.note, at = excluded.at`,
    studentId, istDate(now()), minutes, note, now());
  q.run('UPDATE students SET last_seen_at = ? WHERE id = ?', now(), studentId);
}

// ---- mentor sessions ---------------------------------------------------------------------

export function createSession(studentId: number, title: string, startsAt: number) {
  return tx(() => {
    const cfg = getConfig().engagement;
    const r = q.run('INSERT INTO sessions(student_id, title, starts_at, created_at) VALUES (?,?,?,?)', studentId, title, startsAt, now());
    const id = Number(r.lastInsertRowid);
    const remindAt = startsAt - cfg.sessionReminderMinutesBefore * MINUTE;
    if (remindAt > now()) schedule('session_reminder', { sessionId: id }, remindAt, `session_reminder:${id}`, studentId);
    schedule('session_check', { sessionId: id }, startsAt + cfg.sessionGraceMinutes * MINUTE, `session_check:${id}`, studentId);
    return id;
  });
}

interface SessionRow { id: number; student_id: number; title: string; starts_at: number; status: string }

registerHandler('session_reminder', async ({ sessionId }: { sessionId: number }) => {
  const ss = q.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', sessionId);
  if (!ss || ss.status !== 'scheduled') return 'not pending';
  const s = getStudent(ss.student_id)!;
  const vars = { ...studentVars(s.id), sessionTitle: ss.title, sessionTime: fmtIST(ss.starts_at) };
  tx(() => {
    const family = [studentRecipient(s), parentRecipient(s)].filter(Boolean) as NonNullable<ReturnType<typeof studentRecipient>>[];
    enqueueNotification({ studentId: s.id, template: 'session_reminder', vars, recipients: family, dedupeKey: `session:${ss.id}:reminder`, channels: ['whatsapp'] });
    const cro = croRecipient(s.id);
    if (cro) enqueueNotification({ studentId: s.id, template: 'session_reminder', vars, recipients: [cro], dedupeKey: `session:${ss.id}:reminder`, channels: ['email'] });
  });
  return 'reminded';
});

registerHandler('session_check', async ({ sessionId }: { sessionId: number }) => {
  const ss = q.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', sessionId);
  if (!ss || ss.status !== 'scheduled') return `session ${ss?.status ?? 'missing'}`;
  const s = getStudent(ss.student_id)!;
  tx(() => {
    q.run(`UPDATE sessions SET status = 'missed' WHERE id = ? AND status = 'scheduled'`, ss.id);
    const recips = [studentRecipient(s), parentRecipient(s), croRecipient(s.id)].filter(Boolean) as NonNullable<ReturnType<typeof croRecipient>>[];
    enqueueNotification({ studentId: s.id, template: 'session_missed', vars: { ...studentVars(s.id), sessionTitle: ss.title, sessionTime: fmtIST(ss.starts_at) },
      recipients: recips, dedupeKey: `session:${ss.id}:missed`, channels: ['whatsapp'] });
    const missed14 = q.get<{ n: number }>(`SELECT COUNT(*) n FROM sessions WHERE student_id = ? AND status = 'missed' AND starts_at > ?`, s.id, now() - 14 * DAY)!.n;
    if (missed14 >= 2) raiseEscalation(s.id, 'engagement', `Missed ${missed14} mentor sessions in 14 days`, `sessions_missed:${s.id}:${istDate(now())}`, context(s.id));
  });
  return 'marked missed';
});

export function attendSession(studentId: number, sessionId: number) {
  q.run(`UPDATE sessions SET status = 'attended' WHERE id = ? AND student_id = ? AND status = 'scheduled'`, sessionId, studentId);
  q.run('UPDATE students SET last_seen_at = ? WHERE id = ?', now(), studentId);
}
