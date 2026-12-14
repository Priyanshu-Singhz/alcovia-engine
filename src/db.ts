// SQLite (built into Node) is the single source of truth: pipeline state, the job queue,
// the notification outbox and config all live in one file, so one transaction can change
// a student's stage AND enqueue the messages that stage implies. Nothing is held only in memory.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const file = process.env.DB_FILE ?? path.resolve(import.meta.dirname, '../data/alcovia.db');
if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });

export const db = new DatabaseSync(file);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS cros (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL, grade TEXT,
  parent_name TEXT NOT NULL, parent_phone TEXT NOT NULL, parent_email TEXT NOT NULL,
  student_phone TEXT,
  cro_id INTEGER REFERENCES cros(id),
  source TEXT NOT NULL,                 -- payment | trial
  stage TEXT NOT NULL,                  -- PARENT_FORM | APP_INSTALL | APP_ONBOARDING | ACTIVE
  stage_entered_at INTEGER NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  reminders_sent INTEGER NOT NULL DEFAULT 0,   -- reminders sent in the current stage
  apk_downloaded_at INTEGER, first_login_at INTEGER, last_seen_at INTEGER,
  parent_phone_invalid INTEGER NOT NULL DEFAULT 0, parent_email_invalid INTEGER NOT NULL DEFAULT 0,
  student_phone_invalid INTEGER NOT NULL DEFAULT 0,
  possible_duplicate_of INTEGER,
  question_tree_version INTEGER,
  created_at INTEGER NOT NULL
);

-- Every trigger (webhook, verify callback, admin click) carries an idempotency key.
-- The UNIQUE constraint is what guarantees onboarding can never start twice.
CREATE TABLE IF NOT EXISTS pipeline_events (
  idempotency_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL, student_id INTEGER, payload TEXT, created_at INTEGER NOT NULL,
  duplicate_hits INTEGER NOT NULL DEFAULT 0, last_duplicate_at INTEGER
);

CREATE TABLE IF NOT EXISTS payment_orders (
  order_id TEXT PRIMARY KEY, amount INTEGER NOT NULL, mode TEXT NOT NULL,
  enrollment TEXT NOT NULL, status TEXT NOT NULL, payment_id TEXT, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stage_history (
  id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL REFERENCES students(id),
  from_stage TEXT, to_stage TEXT NOT NULL, at INTEGER NOT NULL, reason TEXT
);

-- Durable job queue. dedupe_key UNIQUE => scheduling the same thing twice is a no-op.
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL, payload TEXT NOT NULL, student_id INTEGER,
  run_at INTEGER NOT NULL, due_at INTEGER NOT NULL,   -- due_at = before quiet-hours deferral
  status TEXT NOT NULL DEFAULT 'pending',            -- pending | running | done | failed | cancelled
  attempts INTEGER NOT NULL DEFAULT 0, locked_until INTEGER, last_error TEXT,
  dedupe_key TEXT NOT NULL UNIQUE, result TEXT,
  created_at INTEGER NOT NULL, finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(status, run_at);

-- Outbox: one row per (message, recipient, channel). Admin reads straight from here.
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  student_id INTEGER REFERENCES students(id),
  dedupe_key TEXT NOT NULL UNIQUE,
  template TEXT NOT NULL, recipient_role TEXT NOT NULL, recipient_name TEXT,
  channel TEXT NOT NULL, to_address TEXT NOT NULL,
  subject TEXT, body TEXT NOT NULL,
  guard_stage TEXT,                     -- if set, cancel when student has left this stage
  bypass_quiet_hours INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,                 -- scheduled | sending | retrying | delivered | failed | cancelled
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL, scheduled_for INTEGER NOT NULL,
  sent_at INTEGER, error TEXT, provider_message_id TEXT,
  fallback_of INTEGER, fallback_id INTEGER,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notif_student ON notifications(student_id, created_at);

-- What the (mock) provider has accepted, keyed by our idempotency key. A retry after a crash
-- between "provider accepted" and "we recorded it" is recognised here instead of re-sent.
CREATE TABLE IF NOT EXISTS provider_log (
  idempotency_key TEXT PRIMARY KEY, channel TEXT NOT NULL, message_id TEXT NOT NULL, at INTEGER NOT NULL
);

-- Secure links: only the SHA-256 of the token is stored; raw token only ever lives in the message.
CREATE TABLE IF NOT EXISTS link_tokens (
  hash TEXT PRIMARY KEY, student_id INTEGER NOT NULL REFERENCES students(id),
  purpose TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS parent_forms (
  student_id INTEGER PRIMARY KEY REFERENCES students(id), data TEXT NOT NULL, submitted_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS otps (
  phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, student_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS app_sessions (
  hash TEXT PRIMARY KEY, student_id INTEGER NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS question_trees (
  version INTEGER PRIMARY KEY, tree TEXT NOT NULL, created_at INTEGER NOT NULL, note TEXT
);
CREATE TABLE IF NOT EXISTS answers (
  student_id INTEGER NOT NULL, question_id TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (student_id, question_id)
);

CREATE TABLE IF NOT EXISTS study_logs (
  student_id INTEGER NOT NULL, ist_date TEXT NOT NULL, minutes INTEGER, note TEXT, at INTEGER NOT NULL,
  PRIMARY KEY (student_id, ist_date)
);
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL, title TEXT NOT NULL,
  starts_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'scheduled', created_at INTEGER NOT NULL
);

-- Human follow-up tasks for the CRO (escalations). Shown in "Needs attention".
CREATE TABLE IF NOT EXISTS escalations (
  id INTEGER PRIMARY KEY, student_id INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, resolved_at INTEGER, resolution TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, student_id INTEGER, actor TEXT NOT NULL, action TEXT NOT NULL,
  detail TEXT, at INTEGER NOT NULL
);
`);

// Additive migrations for databases created by an earlier version.
for (const col of ['failure TEXT', 'failed_at INTEGER', 'failed_attempts INTEGER NOT NULL DEFAULT 0', 'acknowledged INTEGER NOT NULL DEFAULT 0']) {
  try { db.exec(`ALTER TABLE payment_orders ADD COLUMN ${col}`); } catch { /* already there */ }
}

/** Run fn inside one IMMEDIATE transaction. Synchronous on purpose: no await can interleave. */
export function tx<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

type Param = string | number | bigint | null | Uint8Array;
export const q = {
  get<T = any>(sql: string, ...p: Param[]): T | undefined { return db.prepare(sql).get(...p) as T | undefined; },
  all<T = any>(sql: string, ...p: Param[]): T[] { return db.prepare(sql).all(...p) as T[]; },
  run(sql: string, ...p: Param[]) { return db.prepare(sql).run(...p); },
};

export function kvGet(key: string): string | undefined {
  return q.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key)?.value;
}
export function kvSet(key: string, value: string) {
  q.run('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

export function audit(actor: string, action: string, studentId: number | null, detail: unknown, at: number) {
  q.run('INSERT INTO audit_log(student_id, actor, action, detail, at) VALUES (?,?,?,?,?)',
    studentId, actor, action, detail == null ? null : JSON.stringify(detail), at);
}
