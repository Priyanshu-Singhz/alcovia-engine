// Secure links: 32 random bytes (unguessable), only the hash is stored (a DB leak doesn't leak links),
// each has an expiry and a purpose, and resolving one yields exactly one student id. Several links can
// be live for one student (each reminder carries a fresh one) so an older message still works until it expires.
import crypto from 'node:crypto';
import { q } from './db.ts';
import { now, HOUR } from './time.ts';
import { sha256 } from './students.ts';

export type Purpose = 'onboarding_form' | 'apk_download';

export async function issueToken(studentId: number, purpose: Purpose, ttlHours: number): Promise<string> {
  const raw = crypto.randomBytes(32).toString('base64url');
  await q.run('INSERT INTO link_tokens(hash, student_id, purpose, expires_at, created_at) VALUES (?,?,?,?,?)',
    sha256(raw), studentId, purpose, now() + ttlHours * HOUR, now());
  return raw;
}

export type TokenCheck =
  | { ok: true; studentId: number }
  | { ok: false; reason: 'invalid' | 'expired'; studentId?: number };

export async function checkToken(raw: string, purpose: Purpose): Promise<TokenCheck> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(raw)) return { ok: false, reason: 'invalid' };
  const row = await q.get<{ student_id: number; purpose: string; expires_at: number }>(
    'SELECT student_id, purpose, expires_at FROM link_tokens WHERE hash = ?', sha256(raw));
  if (!row || row.purpose !== purpose) return { ok: false, reason: 'invalid' };
  if (row.expires_at < now()) return { ok: false, reason: 'expired', studentId: row.student_id };
  return { ok: true, studentId: row.student_id };
}

/** Once the step is complete every outstanding link for it is retired. */
export async function retireTokens(studentId: number, purpose: Purpose) {
  await q.run('UPDATE link_tokens SET used_at = ? WHERE student_id = ? AND purpose = ? AND used_at IS NULL', now(), studentId, purpose);
}
