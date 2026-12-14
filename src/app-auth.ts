// Student app login: phone + OTP. A successful OTP verification is our "installed + first login" signal:
// the APK is sideloaded (no Play Store install referrer), so the only trustworthy proof of install is the
// app itself authenticating against our backend with a number we have on file.
import crypto from 'node:crypto';
import { q, tx } from './db.ts';
import { now, MINUTE } from './time.ts';
import { enqueueNotification } from './notify.ts';
import { normalizePhone, sha256, studentVars } from './students.ts';
import { recordFirstLogin } from './pipeline.ts';

function err(msg: string, status: number) { return Object.assign(new Error(msg), { status }); }

export function requestOtp(rawPhone: string) {
  const phone = normalizePhone(rawPhone);
  // Student's own number first; parent's number works too (many 11–16 year olds use a parent's phone).
  const s = q.get<{ id: number; stage: string; name: string }>(
    `SELECT id, stage, name FROM students WHERE student_phone = ? OR parent_phone = ? ORDER BY (student_phone = ?) DESC, id DESC LIMIT 1`, phone, phone, phone);
  if (!s) throw err('This number is not registered with Alcovia', 404);
  if (s.stage === 'PARENT_FORM') throw err('Your parent needs to complete the onboarding form first', 409);
  const existing = q.get<{ expires_at: number }>('SELECT expires_at FROM otps WHERE phone = ?', phone);
  if (existing && existing.expires_at - 10 * MINUTE + 30_000 > now()) throw err('Please wait 30 seconds before requesting another code', 429);
  const code = String(crypto.randomInt(100000, 1000000));
  tx(() => {
    q.run(`INSERT INTO otps(phone, code_hash, student_id, expires_at, attempts) VALUES (?,?,?,?,0)
           ON CONFLICT(phone) DO UPDATE SET code_hash = excluded.code_hash, student_id = excluded.student_id, expires_at = excluded.expires_at, attempts = 0`,
      phone, sha256(code), s.id, now() + 10 * MINUTE);
    // OTP is user-initiated and time-critical: the one message type allowed during quiet hours.
    enqueueNotification({ studentId: s.id, template: 'student_otp', vars: { ...studentVars(s.id), otp: code },
      recipients: [{ role: 'student', name: s.name, phone }], dedupeKey: `otp:${phone}:${now()}`, channels: ['sms'], bypassQuietHours: true });
  });
  return { sent: true, phone };
}

export function verifyOtp(rawPhone: string, code: string) {
  const phone = normalizePhone(rawPhone);
  const row = q.get<{ code_hash: string; student_id: number; expires_at: number; attempts: number }>('SELECT * FROM otps WHERE phone = ?', phone);
  if (!row || row.expires_at < now()) throw err('Code expired. Request a new one.', 410);
  if (row.attempts >= 5) throw err('Too many attempts. Request a new code.', 429);
  if (sha256(String(code ?? '').trim()) !== row.code_hash) {
    q.run('UPDATE otps SET attempts = attempts + 1 WHERE phone = ?', phone);
    throw err('Incorrect code', 401);
  }
  q.run('DELETE FROM otps WHERE phone = ?', phone);
  const token = crypto.randomBytes(32).toString('base64url');
  q.run('INSERT INTO app_sessions(hash, student_id, role, created_at) VALUES (?,?,?,?)', sha256(token), row.student_id, 'student', now());
  recordFirstLogin(row.student_id);
  return { token, studentId: row.student_id };
}

export function sessionStudent(authHeader: string | undefined): number {
  const token = authHeader?.replace(/^Bearer\s+/i, '') ?? '';
  const row = token ? q.get<{ student_id: number }>('SELECT student_id FROM app_sessions WHERE hash = ?', sha256(token)) : undefined;
  if (!row) throw err('Please log in again', 401);
  q.run('UPDATE students SET last_seen_at = ? WHERE id = ?', now(), row.student_id);
  return row.student_id;
}
