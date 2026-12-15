// Postgres is the single source of truth: pipeline state, the job queue, the notification outbox and
// config all live in one database, so one transaction can change a student's stage AND enqueue the
// messages that stage implies. Nothing is held only in memory.
//
// Production (DATABASE_URL set): Supabase Postgres via its connection pooler.
// Local dev and tests (no DATABASE_URL): PGlite, an embedded Postgres, so `npm start` needs no setup
// and the same SQL runs in both places.
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';

type Row = Record<string, any>;
interface Exec { query(sql: string, params: unknown[]): Promise<{ rows: Row[]; count: number }> }
interface Driver extends Exec { transaction<T>(fn: (e: Exec) => Promise<T>): Promise<T>; close(): Promise<void> }

// Timestamps are epoch ms in BIGINT columns; COUNT/SUM come back as int8/numeric. All fit in a JS number.
const toNumber = (v: string) => Number(v);

async function connect(): Promise<Driver> {
  const url = process.env.DATABASE_URL;
  if (url) {
    const { default: postgres } = await import('postgres');
    const sql = postgres(url, {
      prepare: false, // required by Supabase's transaction-mode pooler (port 6543)
      max: Number(process.env.DB_POOL_MAX ?? 5),
      idle_timeout: 20,
      onnotice: () => {},
      types: { int8: { to: 20, from: [20, 1700], serialize: String, parse: toNumber } } as any,
    });
    const wrap = (s: any): Exec => ({
      async query(text, params) { const r = await s.unsafe(text, params); return { rows: [...r], count: r.count ?? 0 }; },
    });
    return { ...wrap(sql), transaction: fn => sql.begin(t => fn(wrap(t))) as Promise<any>, close: () => sql.end() };
  }
  const { PGlite } = await import('@electric-sql/pglite');
  const dir = process.env.DB_FILE ?? path.resolve(import.meta.dirname, '../data/pg');
  const pg = new PGlite(dir === ':memory:' ? undefined : dir, { parsers: { 20: toNumber, 1700: toNumber } });
  const wrap = (s: any): Exec => ({
    async query(text, params) { const r = await s.query(text, params); return { rows: r.rows, count: r.affectedRows ?? 0 }; },
  });
  return { ...wrap(pg), transaction: fn => pg.transaction(t => fn(wrap(t))), close: () => pg.close() };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS cros (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS students (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL, grade TEXT,
  parent_name TEXT NOT NULL, parent_phone TEXT NOT NULL, parent_email TEXT NOT NULL,
  student_phone TEXT,
  cro_id INTEGER REFERENCES cros(id),
  source TEXT NOT NULL,                 -- payment | trial
  stage TEXT NOT NULL,                  -- PARENT_FORM | APP_INSTALL | APP_ONBOARDING | ACTIVE
  stage_entered_at BIGINT NOT NULL,
  paused INTEGER NOT NULL DEFAULT 0,
  reminders_sent INTEGER NOT NULL DEFAULT 0,   -- reminders sent in the current stage
  apk_downloaded_at BIGINT, first_login_at BIGINT, last_seen_at BIGINT,
  parent_phone_invalid INTEGER NOT NULL DEFAULT 0, parent_email_invalid INTEGER NOT NULL DEFAULT 0,
  student_phone_invalid INTEGER NOT NULL DEFAULT 0,
  possible_duplicate_of INTEGER,
  question_tree_version INTEGER,
  created_at BIGINT NOT NULL
);

-- Every trigger (webhook, verify callback, admin click) carries an idempotency key.
-- The PRIMARY KEY is what guarantees onboarding can never start twice.
CREATE TABLE IF NOT EXISTS pipeline_events (
  idempotency_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL, student_id INTEGER, payload TEXT, created_at BIGINT NOT NULL,
  duplicate_hits INTEGER NOT NULL DEFAULT 0, last_duplicate_at BIGINT
);

CREATE TABLE IF NOT EXISTS payment_orders (
  order_id TEXT PRIMARY KEY, amount INTEGER NOT NULL, mode TEXT NOT NULL,
  enrollment TEXT NOT NULL, status TEXT NOT NULL, payment_id TEXT, created_at BIGINT NOT NULL,
  failure TEXT, failed_at BIGINT, failed_attempts INTEGER NOT NULL DEFAULT 0, acknowledged INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS stage_history (
  id SERIAL PRIMARY KEY, student_id INTEGER NOT NULL REFERENCES students(id),
  from_stage TEXT, to_stage TEXT NOT NULL, at BIGINT NOT NULL, reason TEXT
);

-- Durable job queue. dedupe_key UNIQUE => scheduling the same thing twice is a no-op.
CREATE TABLE IF NOT EXISTS jobs (
  id SERIAL PRIMARY KEY,
  type TEXT NOT NULL, payload TEXT NOT NULL, student_id INTEGER,
  run_at BIGINT NOT NULL, due_at BIGINT NOT NULL,   -- due_at = before quiet-hours deferral
  status TEXT NOT NULL DEFAULT 'pending',          -- pending | running | done | failed | cancelled
  attempts INTEGER NOT NULL DEFAULT 0, locked_until BIGINT, last_error TEXT,
  dedupe_key TEXT NOT NULL UNIQUE, result TEXT,
  created_at BIGINT NOT NULL, finished_at BIGINT
);
CREATE INDEX IF NOT EXISTS jobs_due ON jobs(status, run_at);

-- Outbox: one row per (message, recipient, channel). Admin reads straight from here.
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  student_id INTEGER REFERENCES students(id),
  dedupe_key TEXT NOT NULL UNIQUE,
  template TEXT NOT NULL, recipient_role TEXT NOT NULL, recipient_name TEXT,
  channel TEXT NOT NULL, to_address TEXT NOT NULL,
  subject TEXT, body TEXT NOT NULL,
  guard_stage TEXT,                     -- if set, cancel when student has left this stage
  bypass_quiet_hours INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,                 -- scheduled | sending | retrying | delivered | failed | cancelled
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at BIGINT NOT NULL, scheduled_for BIGINT NOT NULL,
  sent_at BIGINT, error TEXT, provider_message_id TEXT,
  fallback_of INTEGER, fallback_id INTEGER,
  acknowledged INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS notif_student ON notifications(student_id, created_at);

-- What the (mock) provider has accepted, keyed by our idempotency key. A retry after a crash
-- between "provider accepted" and "we recorded it" is recognised here instead of re-sent.
CREATE TABLE IF NOT EXISTS provider_log (
  idempotency_key TEXT PRIMARY KEY, channel TEXT NOT NULL, message_id TEXT NOT NULL, at BIGINT NOT NULL
);

-- Secure links: only the SHA-256 of the token is stored; raw token only ever lives in the message.
CREATE TABLE IF NOT EXISTS link_tokens (
  hash TEXT PRIMARY KEY, student_id INTEGER NOT NULL REFERENCES students(id),
  purpose TEXT NOT NULL, expires_at BIGINT NOT NULL, used_at BIGINT, created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS parent_forms (
  student_id INTEGER PRIMARY KEY REFERENCES students(id), data TEXT NOT NULL, submitted_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS otps (
  phone TEXT PRIMARY KEY, code_hash TEXT NOT NULL, student_id INTEGER NOT NULL,
  expires_at BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS app_sessions (
  hash TEXT PRIMARY KEY, student_id INTEGER NOT NULL, role TEXT NOT NULL, created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS question_trees (
  version SERIAL PRIMARY KEY, tree TEXT NOT NULL, created_at BIGINT NOT NULL, note TEXT
);
CREATE TABLE IF NOT EXISTS answers (
  student_id INTEGER NOT NULL, question_id TEXT NOT NULL, value TEXT NOT NULL, at BIGINT NOT NULL,
  seq SERIAL,                           -- answer order, for "go back one question"
  PRIMARY KEY (student_id, question_id)
);

CREATE TABLE IF NOT EXISTS study_logs (
  student_id INTEGER NOT NULL, ist_date TEXT NOT NULL, minutes INTEGER, note TEXT, at BIGINT NOT NULL,
  PRIMARY KEY (student_id, ist_date)
);
CREATE TABLE IF NOT EXISTS sessions (
  id SERIAL PRIMARY KEY, student_id INTEGER NOT NULL, title TEXT NOT NULL,
  starts_at BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'scheduled', created_at BIGINT NOT NULL
);

-- Human follow-up tasks for the CRO (escalations). Shown in "Needs attention".
CREATE TABLE IF NOT EXISTS escalations (
  id SERIAL PRIMARY KEY, student_id INTEGER NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE, created_at BIGINT NOT NULL, resolved_at BIGINT, resolution TEXT
);

CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY, student_id INTEGER, actor TEXT NOT NULL, action TEXT NOT NULL,
  detail TEXT, at BIGINT NOT NULL
)`;

const TABLES = ['kv', 'cros', 'students', 'pipeline_events', 'payment_orders', 'stage_history', 'jobs', 'notifications',
  'provider_log', 'link_tokens', 'parent_forms', 'otps', 'app_sessions', 'question_trees', 'answers', 'study_logs',
  'sessions', 'escalations', 'audit_log'];

let driver: Promise<Driver> | undefined;
function getDriver(): Promise<Driver> {
  return driver ??= connect().then(async d => {
    await d.transaction(async e => {
      // Serverless cold starts can race to create the schema; one advisory lock makes them queue.
      await e.query('SELECT pg_advisory_xact_lock(4100)', []);
      for (const stmt of SCHEMA.split(/;\s*\n/)) if (stmt.trim()) await e.query(stmt, []);
      // On Supabase, tables in `public` are reachable through its REST API with the anon key.
      // RLS with no policies closes that door; this server connects as the owner and is unaffected.
      for (const t of TABLES) await e.query(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`, []);
    });
    return d;
  });
}

// The code base writes `?` placeholders; Postgres wants $1, $2... (string literals are left alone).
const textCache = new Map<string, string>();
function pgText(sql: string): string {
  let out = textCache.get(sql);
  if (!out) {
    let i = 0;
    out = sql.replace(/'(?:[^']|'')*'|\?/g, m => (m === '?' ? `$${++i}` : m));
    textCache.set(sql, out);
  }
  return out;
}

const current = new AsyncLocalStorage<Exec>();
async function exec(sql: string, params: unknown[]) {
  const d = await getDriver();
  return (current.getStore() ?? d).query(pgText(sql), params);
}

/**
 * Run fn in one transaction. Every q.* call made inside it (however deep) joins the transaction,
 * and a nested tx() simply joins the outer one.
 */
export async function tx<T>(fn: () => Promise<T>): Promise<T> {
  if (current.getStore()) return fn();
  const d = await getDriver();
  return d.transaction(e => current.run(e, fn));
}

type Param = string | number | null | undefined;
export const q = {
  async get<T = any>(sql: string, ...p: Param[]): Promise<T | undefined> { return (await exec(sql, p)).rows[0] as T | undefined; },
  async all<T = any>(sql: string, ...p: Param[]): Promise<T[]> { return (await exec(sql, p)).rows as T[]; },
  /** `changes` = rows affected; `rows` = whatever RETURNING produced. */
  async run(sql: string, ...p: Param[]): Promise<{ changes: number; rows: Row[] }> {
    const r = await exec(sql, p);
    return { changes: r.count, rows: r.rows };
  },
};

export async function ready() { await getDriver(); }
export async function closeDb() { if (driver) await (await driver).close(); driver = undefined; }

export async function kvGet(key: string): Promise<string | undefined> {
  return (await q.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key))?.value;
}
export async function kvSet(key: string, value: string) {
  await q.run('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

export async function audit(actor: string, action: string, studentId: number | null, detail: unknown, at: number) {
  await q.run('INSERT INTO audit_log(student_id, actor, action, detail, at) VALUES (?,?,?,?,?)',
    studentId, actor, action, detail == null ? null : JSON.stringify(detail), at);
}
