import crypto from 'node:crypto';
import { q } from './db.ts';
import { now, HOUR, fmtIST } from './time.ts';
import type { Recipient } from './notify.ts';

export const STAGES = ['PARENT_FORM', 'APP_INSTALL', 'APP_ONBOARDING', 'ACTIVE'] as const;
export type Stage = typeof STAGES[number];
export const STAGE_LABEL: Record<Stage, string> = {
  PARENT_FORM: 'Awaiting parent form',
  APP_INSTALL: 'Awaiting app install & first login',
  APP_ONBOARDING: 'In-app onboarding',
  ACTIVE: 'Active',
};

export interface Student {
  id: number; name: string; grade: string | null; parent_name: string; parent_phone: string; parent_email: string;
  student_phone: string | null; cro_id: number | null; source: string; stage: Stage; stage_entered_at: number;
  paused: number; reminders_sent: number; apk_downloaded_at: number | null; first_login_at: number | null;
  last_seen_at: number | null; parent_phone_invalid: number; parent_email_invalid: number; student_phone_invalid: number;
  possible_duplicate_of: number | null; question_tree_version: number | null; created_at: number;
}

export function getStudent(id: number): Promise<Student | undefined> {
  return q.get<Student>('SELECT * FROM students WHERE id = ?', id);
}
/** Inside a transaction: read the student and hold its row lock until commit, so two concurrent
 *  events for the same student (double-submitted form, webhook + callback) apply one after the other. */
export function lockStudent(id: number): Promise<Student | undefined> {
  return q.get<Student>('SELECT * FROM students WHERE id = ? FOR UPDATE', id);
}

/** Accepts "98765 43210", "+91-9876543210", "09876543210" -> "+919876543210". Throws if not an Indian mobile. */
export function normalizePhone(raw: string): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  const ten = digits.length === 12 && digits.startsWith('91') ? digits.slice(2)
    : digits.length === 11 && digits.startsWith('0') ? digits.slice(1) : digits;
  if (!/^[6-9]\d{9}$/.test(ten)) throw new Error(`"${raw}" is not a valid Indian mobile number`);
  return `+91${ten}`;
}
export function normalizeEmail(raw: string): string {
  const e = String(raw ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) throw new Error(`"${raw}" is not a valid email`);
  return e;
}

/** Least-loaded CRO among students not yet active (simple, fair, explainable). */
export async function pickCro(): Promise<number | null> {
  return (await q.get<{ id: number }>(
    `SELECT c.id FROM cros c LEFT JOIN students s ON s.cro_id = c.id AND s.stage != 'ACTIVE'
     GROUP BY c.id ORDER BY COUNT(s.id), c.id LIMIT 1`))?.id ?? null;
}

export function parentRecipient(s: Student): Recipient {
  return { role: 'parent', name: s.parent_name, phone: s.parent_phone, email: s.parent_email };
}
export function studentRecipient(s: Student): Recipient | null {
  return s.student_phone ? { role: 'student', name: s.name, phone: s.student_phone } : null;
}
export async function croRecipient(studentId: number): Promise<Recipient | null> {
  const c = await q.get<{ name: string; phone: string; email: string }>(
    'SELECT c.* FROM cros c JOIN students s ON s.cro_id = c.id WHERE s.id = ?', studentId);
  return c ? { role: 'cro', name: c.name, phone: c.phone, email: c.email } : null;
}

export function humanDuration(ms: number): string {
  const h = Math.floor(ms / HOUR);
  if (h < 1) return `${Math.max(1, Math.round(ms / 60000))}m`;
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export async function studentVars(id: number): Promise<Record<string, unknown>> {
  const s = await getStudent(id);
  if (!s) return {};
  const cro = await q.get<{ name: string; phone: string }>('SELECT name, phone FROM cros WHERE id = ?', s.cro_id ?? -1);
  return {
    studentName: s.name, studentFirst: s.name.split(' ')[0], parentName: s.parent_name, parentPhone: s.parent_phone,
    croName: cro?.name ?? 'your CRO', croPhone: cro?.phone ?? '', source: s.source,
    stageLabel: STAGE_LABEL[s.stage], waitingFor: humanDuration(now() - s.stage_entered_at),
    downloaded: s.apk_downloaded_at ? `yes (${fmtIST(s.apk_downloaded_at)})` : 'no',
  };
}

export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
