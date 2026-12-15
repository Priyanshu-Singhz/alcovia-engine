// Time is the trickiest part of this system, so it all lives here.
//
// 1. A virtual clock: now() = real time + an offset persisted in the DB. "Fast-forward" moves the
//    offset forward, so the reminder/quiet-hours logic under test is exactly the production code path.
// 2. IST math done explicitly with a fixed +05:30 offset (India has no DST), never the server's
//    local timezone, so behaviour is identical on a laptop in IST and a server in UTC.
import { kvGet, kvSet } from './db.ts';

export const HOUR = 3_600_000;
export const MINUTE = 60_000;
export const DAY = 24 * HOUR;
const IST_OFFSET = 330 * MINUTE;

// The offset is cached in memory and re-read from the DB at the start of every request / worker tick
// (loadClock), so now() stays synchronous and every serverless instance agrees on the virtual time.
let offset = 0;
export function now(): number {
  return Date.now() + offset;
}
export function clockOffset(): number {
  return offset;
}
export async function loadClock() {
  offset = Number((await kvGet('clock_offset_ms')) ?? 0);
}
/** Move the virtual clock to `t` (forward only: time travel backwards would break invariants). */
export async function setNow(t: number) {
  const o = t - Date.now();
  if (o > offset) { offset = o; await kvSet('clock_offset_ms', String(o)); }
}
export async function resetClock() {
  offset = 0;
  await kvSet('clock_offset_ms', '0');
}

/** Start (as epoch ms) of the IST calendar day containing t. */
export function istDayStart(t: number): number {
  const d = new Date(t + IST_OFFSET);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - IST_OFFSET;
}
/** "YYYY-MM-DD" of the IST day containing t. */
export function istDate(t: number): string {
  return new Date(t + IST_OFFSET).toISOString().slice(0, 10);
}
/** Minutes since IST midnight. */
export function istMinutes(t: number): number {
  return Math.floor((t - istDayStart(t)) / MINUTE);
}
export function parseHHMM(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`Invalid time "${s}", expected HH:MM`);
  const h = Number(m[1]), min = Number(m[2]);
  if (h > 23 || min > 59) throw new Error(`Invalid time "${s}"`);
  return h * 60 + min;
}
/** Epoch ms for today's (IST) HH:MM relative to t; if that moment has passed, the next day's. */
export function nextIstTime(t: number, hhmm: string): number {
  const at = istDayStart(t) + parseHHMM(hhmm) * MINUTE;
  return at > t ? at : at + DAY;
}

export interface SendWindow { start: string; end: string }

/** Is t inside the allowed send window [start, end) in IST? Supports windows that wrap midnight. */
export function inSendWindow(t: number, w: SendWindow): boolean {
  const m = istMinutes(t), s = parseHHMM(w.start), e = parseHHMM(w.end);
  if (s === e) return true; // window covers the whole day => no quiet hours
  return s < e ? m >= s && m < e : m >= s || m < e;
}

/**
 * Earliest moment >= t at which a message may go out.
 * A reminder due at 22:00 IST with window 08:00-20:00 comes back as 08:00 IST the next day:
 * deferred, never skipped, never sent at night.
 */
export function nextAllowedSendTime(t: number, w: SendWindow): number {
  if (inSendWindow(t, w)) return t;
  const startToday = istDayStart(t) + parseHHMM(w.start) * MINUTE;
  return startToday > t ? startToday : startToday + DAY;
}

export function fmtIST(t: number | null | undefined): string {
  if (t == null) return '';
  return new Date(t).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true,
  });
}
