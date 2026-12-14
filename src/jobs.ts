// Durable job queue on SQLite.
//  - schedule() is INSERT OR IGNORE on a dedupe key: scheduling the same step twice is a no-op.
//  - A job is claimed with a conditional UPDATE (pending -> running) plus a lease. If the process dies
//    mid-job, the lease expires and the job is picked up again on restart: nothing is lost.
//  - Handlers are written to be safe to re-run (they re-read state and check before acting).
import { q } from './db.ts';
import { now, setNow } from './time.ts';

export type JobType =
  | 'deliver_notification' | 'stage_reminder' | 'engagement_check' | 'session_reminder' | 'session_check';

export interface Job {
  id: number; type: JobType; payload: string; student_id: number | null;
  run_at: number; due_at: number; status: string; attempts: number; dedupe_key: string;
}

const LEASE_MS = 60_000;

export function schedule(type: JobType, payload: object, runAt: number, dedupeKey: string,
  studentId: number | null = null, dueAt = runAt): boolean {
  const r = q.run(
    `INSERT OR IGNORE INTO jobs(type, payload, student_id, run_at, due_at, dedupe_key, created_at)
     VALUES (?,?,?,?,?,?,?)`,
    type, JSON.stringify(payload), studentId, runAt, dueAt, dedupeKey, now());
  return Number(r.changes) === 1;
}

export function cancelPendingJobs(studentId: number, type: JobType, reason: string) {
  q.run(`UPDATE jobs SET status='cancelled', result=?, finished_at=? WHERE student_id=? AND type=? AND status='pending'`,
    reason, now(), studentId, type);
}

type Handler = (payload: any, job: Job) => Promise<string | void>;
const handlers = new Map<JobType, Handler>();
export function registerHandler(type: JobType, h: Handler) { handlers.set(type, h); }

/** On boot: anything left 'running' by a crashed process goes back to the queue. */
export function recoverStaleJobs(): number {
  const r = q.run(`UPDATE jobs SET status='pending', locked_until=NULL,
    last_error=COALESCE(last_error,'') || '[recovered after restart] ' WHERE status='running'`);
  return Number(r.changes);
}

function nextDue(until: number): Job | undefined {
  return q.get<Job>(
    `SELECT * FROM jobs WHERE run_at <= ? AND (status='pending' OR (status='running' AND locked_until < ?))
     ORDER BY run_at, id LIMIT 1`, until, Date.now());
}

async function runOne(job: Job) {
  const claimed = q.run(
    `UPDATE jobs SET status='running', attempts=attempts+1, locked_until=? WHERE id=? AND (status='pending' OR (status='running' AND locked_until < ?))`,
    Date.now() + LEASE_MS, job.id, Date.now());
  if (Number(claimed.changes) !== 1) return; // someone else got it
  const h = handlers.get(job.type);
  try {
    if (!h) throw new Error(`No handler for ${job.type}`);
    const result = await h(JSON.parse(job.payload), job);
    q.run(`UPDATE jobs SET status='done', result=?, finished_at=?, locked_until=NULL WHERE id=?`, result ?? null, now(), job.id);
  } catch (e) {
    // A handler crash is never silent: the job is marked failed and surfaces in the admin panel.
    // Retrying business logic is the handler's job (deliveries schedule their own retries).
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[job ${job.id} ${job.type}]`, msg);
    q.run(`UPDATE jobs SET status='failed', last_error=?, finished_at=?, locked_until=NULL WHERE id=?`, msg, now(), job.id);
  }
}

let busy: Promise<unknown> = Promise.resolve();
/** Serialise all queue processing (worker tick and fast-forward) in this process. */
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const p = busy.then(fn, fn);
  busy = p.catch(() => undefined);
  return p;
}

/** Process every job due at or before `until`, in time order. */
export function runDue(until = now()): Promise<number> {
  return exclusive(async () => {
    let n = 0;
    for (let job = nextDue(until); job; job = nextDue(until)) { await runOne(job); n++; }
    return n;
  });
}

/**
 * Fast-forward: walk the virtual clock through each due job in chronological order, so a job that
 * schedules another job inside the window (reminder 1 -> reminder 2) also runs, at its own time.
 */
export function advanceTo(target: number): Promise<number> {
  return exclusive(async () => {
    let n = 0;
    for (let job = nextDue(target); job; job = nextDue(target)) {
      if (job.run_at > now()) setNow(job.run_at);
      await runOne(job);
      n++;
    }
    setNow(target);
    return n;
  });
}

export function nextPendingJobTime(): number | undefined {
  return q.get<{ t: number }>(`SELECT MIN(run_at) t FROM jobs WHERE status='pending'`)?.t ?? undefined;
}

let timer: NodeJS.Timeout | undefined;
export function startWorker(intervalMs = 1000) {
  const tick = () => runDue().catch(e => console.error('[worker]', e)).finally(() => { timer = setTimeout(tick, intervalMs); });
  tick();
}
export function stopWorker() { if (timer) clearTimeout(timer); }

