// HTTP layer: one request handler shared by the long-running server (src/server.ts) and the
// serverless entry (api/index.js on Vercel). Routes are thin: all behaviour lives in the engine modules.
import type http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { q, audit, ready } from './db.ts';
import { now, fmtIST, nextIstTime, clockOffset, loadClock, HOUR, MINUTE } from './time.ts';
import { getConfig, loadConfig, saveConfig, DEFAULT_CONFIG, TEMPLATE_HELP } from './config.ts';
import * as jobs from './jobs.ts';
import { retryNotification } from './notify.ts';
import * as pipeline from './pipeline.ts';
import * as questions from './questions.ts';
import * as engagement from './engagement.ts';
import * as rp from './razorpay.ts';
import * as appAuth from './app-auth.ts';
import * as admin from './admin.ts';
import { checkToken } from './tokens.ts';
import { resolveEscalation } from './escalations.ts';
import { getStudent, normalizePhone, normalizeEmail } from './students.ts';
// DEMO_MODE (default on) enables demo-only helpers: reading the OTP from the outbox, simulate/replay/seed/reset.
// Set DEMO_MODE=0 for anything public. ADMIN_PASSWORD, when set, puts the admin behind HTTP basic auth.
const DEMO = process.env.DEMO_MODE !== '0';
const DEMO_ONLY = [/^\/api\/app\/dev\//, /\/simulate-form$/, /\/replay-webhook$/, /^\/api\/admin\/demo\//, /^\/api\/pay\/mock-complete$/];
function adminAuthorized(req: http.IncomingMessage): boolean {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) return true;
  const [, b64 = ''] = (req.headers.authorization ?? '').split(' ');
  const given = Buffer.from(Buffer.from(b64, 'base64').toString().split(':').slice(1).join(':'));
  const want = Buffer.from(pw);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}
const PUBLIC = process.env.PUBLIC_DIR ?? path.resolve(import.meta.dirname, '../public');

// ---- tiny router -------------------------------------------------------------------------
type Ctx = { req: http.IncomingMessage; res: http.ServerResponse; params: Record<string, string>; url: URL; raw: string; body: any };
type H = (c: Ctx) => unknown | Promise<unknown>;
const routes: { method: string; re: RegExp; keys: string[]; h: H }[] = [];
function route(method: string, pattern: string, h: H) {
  const keys: string[] = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, h });
}
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });

function send(res: http.ServerResponse, status: number, body: unknown, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : (body as string));
}
async function page(res: http.ServerResponse, file: string) {
  send(res, 200, await readFile(path.join(PUBLIC, file), 'utf8'), 'text/html; charset=utf-8');
}

// ---- pages -------------------------------------------------------------------------------
route('GET', '/', ({ res }) => { res.writeHead(302, { Location: '/admin' }); res.end(); });
route('GET', '/admin', ({ res }) => page(res, 'admin.html'));
route('GET', '/pay', ({ res }) => page(res, 'pay.html'));
route('GET', '/onboard/:token', ({ res }) => page(res, 'form.html'));
route('GET', '/app', ({ res }) => page(res, 'app.html'));
route('GET', '/d/:token', async ({ res, params }) => {
  const r = await pipeline.recordApkDownload(params.token);
  if (!r.ok && r.reason === 'expired') {
    const tok = await checkToken(params.token, 'apk_download');
    if (!tok.ok && tok.studentId && await pipeline.reissueExpiredLink(tok.studentId, 'apk_download')) r.reason = 'expired-reissued';
  }
  // Real deployment: 302 to the signed APK URL on the CDN. Here: the app simulator.
  res.writeHead(302, { Location: r.ok ? '/app?from=apk' : `/app?link=${r.reason}` }); res.end();
});

// ---- payments ----------------------------------------------------------------------------
route('GET', '/api/pay/config', () => ({ mode: rp.razorpayMode(), amount: rp.PRICE_PAISE, currency: 'INR' }));
route('POST', '/api/pay/order', ({ body }) => rp.createOrder(body));
route('POST', '/api/pay/verify', ({ body }) => rp.verifyCheckout(body));
// Razorpay Checkout's client-side payment.failed (the signed webhook is the authoritative copy).
route('POST', '/api/pay/failed', async ({ body }) => {
  if (!(await q.get(`SELECT 1 FROM payment_orders WHERE order_id = ?`, String(body.orderId)))) throw httpError(404, 'Unknown order');
  await rp.recordPaymentFailure(String(body.orderId), String(body.reason ?? 'Payment failed'));
  return { ok: true };
});
route('POST', '/api/pay/mock-complete', async ({ body }) => {
  // Built-in test checkout (used when no Razorpay keys are set): emits the same signed webhook Razorpay would,
  // through the same handler. Success is delivered twice on purpose: duplicate deliveries must be absorbed.
  const order = await q.get<{ mode: string }>('SELECT mode FROM payment_orders WHERE order_id = ?', String(body.orderId));
  if (!order || order.mode !== 'mock') throw httpError(400, 'Not a test order');
  const card = String(body.card ?? '').replace(/\D/g, ''), vpa = String(body.vpa ?? '').trim().toLowerCase();
  if (card.endsWith('0002') || vpa === 'failure@upi') {
    const reason = card ? 'Your bank declined this card.' : 'The UPI payment was declined.';
    const f = rp.buildSignedWebhook(body.orderId, rp.mockPaymentId(), reason);
    await rp.handleWebhook(f.body, f.signature);
    throw httpError(402, reason);
  }
  const { body: wb, signature } = rp.buildSignedWebhook(body.orderId, rp.mockPaymentId());
  const first = await rp.handleWebhook(wb, signature);
  const second = await rp.handleWebhook(wb, signature);
  return { ...first, duplicateDelivery: second };
});
route('POST', '/webhooks/razorpay', ({ raw, req }) => rp.handleWebhook(raw, req.headers['x-razorpay-signature'] as string | undefined));

// ---- parent form -------------------------------------------------------------------------
route('GET', '/api/onboard/:token', async ({ params }) => {
  const tok = await checkToken(params.token, 'onboarding_form');
  if (!tok.ok) {
    if (tok.reason === 'expired' && tok.studentId) {
      const sent = await pipeline.reissueExpiredLink(tok.studentId, 'onboarding_form');
      throw httpError(410, sent ? 'This link has expired. We\'ve sent a fresh one to your WhatsApp and email (between 8 AM and 8 PM).' : 'This link has expired. Please contact your Alcovia CRO.');
    }
    throw httpError(404, 'This link is not valid.');
  }
  const s = (await getStudent(tok.studentId))!;
  const submitted = !!(await q.get('SELECT 1 FROM parent_forms WHERE student_id = ?', s.id));
  // Only what the parent needs to see: never ids, other students, or internal state.
  return { studentFirstName: s.name.split(' ')[0], parentName: s.parent_name, grade: s.grade, submitted };
});
route('POST', '/api/onboard/:token', ({ params, body }) => pipeline.submitParentForm(params.token, body));

// ---- student app -------------------------------------------------------------------------
route('POST', '/api/app/otp/request', ({ body }) => appAuth.requestOtp(body.phone));
route('POST', '/api/app/otp/verify', ({ body }) => appAuth.verifyOtp(body.phone, body.code));
route('GET', '/api/app/dev/last-otp', async ({ url }) => {
  // Demo helper: read the OTP from the outbox (as if from the phone's SMS inbox).
  const phone = url.searchParams.get('phone') ?? '';
  const n = await q.get<{ body: string }>(`SELECT body FROM notifications WHERE template = 'student_otp' AND to_address LIKE ? ORDER BY id DESC LIMIT 1`, '%' + phone.replace(/\D/g, '').slice(-10));
  return { otp: n?.body.match(/\b(\d{6})\b/)?.[1] ?? null };
});
async function appState(studentId: number) {
  const s = (await getStudent(studentId))!;
  const tree = await questions.getTree(s.question_tree_version);
  const answers = await questions.getAnswers(studentId);
  const next = s.stage === 'APP_ONBOARDING' ? questions.nextQuestion(tree, answers) : null;
  const p = questions.progress(tree, answers);
  return {
    student: { firstName: s.name.split(' ')[0], stage: s.stage },
    question: next, progress: p,
    canGoBack: s.stage === 'APP_ONBOARDING' && p.answered > 0,
    cards: s.stage === 'ACTIVE' ? questions.visibleCards(tree, answers) : [],
    loggedToday: !!(await q.get('SELECT 1 FROM study_logs WHERE student_id = ? AND ist_date = ?', studentId, new Date(now() + 330 * MINUTE).toISOString().slice(0, 10))),
    sessions: (await q.all(`SELECT id, title, starts_at, status FROM sessions WHERE student_id = ? AND starts_at > ? ORDER BY starts_at LIMIT 3`, studentId, now() - 2 * HOUR))
      .map((x: any) => ({ ...x, when: fmtIST(x.starts_at) })),
  };
}
route('GET', '/api/app/state', async ({ req }) => appState(await appAuth.sessionStudent(req.headers.authorization)));
route('POST', '/api/app/answer', async ({ req, body }) => {
  const sid = await appAuth.sessionStudent(req.headers.authorization);
  const s = (await getStudent(sid))!;
  if (s.stage !== 'APP_ONBOARDING') throw httpError(409, 'Onboarding already complete');
  const tree = await questions.getTree(s.question_tree_version);
  await questions.answer(sid, tree, String(body.questionId), body.value);
  if (!questions.nextQuestion(tree, await questions.getAnswers(sid))) await pipeline.completeAppOnboarding(sid);
  return appState(sid);
});
route('POST', '/api/app/back', async ({ req }) => {
  // Re-open the most recently answered question; pruning on re-answer keeps everything consistent.
  const sid = await appAuth.sessionStudent(req.headers.authorization);
  const last = await q.get<{ question_id: string }>('SELECT question_id FROM answers WHERE student_id = ? ORDER BY at DESC, seq DESC LIMIT 1', sid);
  if (last && (await getStudent(sid))!.stage === 'APP_ONBOARDING') await q.run('DELETE FROM answers WHERE student_id = ? AND question_id = ?', sid, last.question_id);
  return appState(sid);
});
route('POST', '/api/app/log', async ({ req, body }) => {
  const sid = await appAuth.sessionStudent(req.headers.authorization);
  await engagement.logStudy(sid, Math.max(5, Math.min(600, Number(body.minutes) || 30)), String(body.note ?? '').slice(0, 200));
  return appState(sid);
});
route('POST', '/api/app/sessions/:id/join', async ({ req, params }) => {
  const sid = await appAuth.sessionStudent(req.headers.authorization);
  await engagement.attendSession(sid, Number(params.id));
  return appState(sid);
});

// ---- admin -------------------------------------------------------------------------------
const clockInfo = async () => {
  const n = now();
  const cfg = getConfig();
  const next = await jobs.nextPendingJobTime();
  return { now: n, ist: fmtIST(n), offsetMs: clockOffset(), sendWindow: cfg.sendWindow, nextJobAt: next ?? null, nextJobIst: next ? fmtIST(next) : null };
};
route('GET', '/api/admin/overview', async () => ({ ...(await admin.overview()), clock: await clockInfo(), paymentMode: rp.razorpayMode() }));
route('GET', '/api/admin/attention', () => admin.needsAttention());
route('GET', '/api/admin/students/:id', async ({ params }) => (await admin.studentDetail(Number(params.id))) ?? (() => { throw httpError(404, 'Not found'); })());
route('POST', '/api/admin/trials', ({ body }) => {
  if (!body.idempotencyKey) throw httpError(400, 'idempotencyKey required');
  return pipeline.enterPipeline('trial', `trial:${body.idempotencyKey}`, body, { grantedBy: 'admin' }, 'admin');
});
route('POST', '/api/admin/students/:id/pause', async ({ params }) => { await pipeline.pause(Number(params.id), 'admin'); return { ok: true }; });
route('POST', '/api/admin/students/:id/resume', async ({ params }) => { await pipeline.resume(Number(params.id), 'admin'); return { ok: true }; });
route('POST', '/api/admin/students/:id/resend', ({ params }) => pipeline.resendStep(Number(params.id), 'admin'));
route('POST', '/api/admin/students/:id/contacts', async ({ params, body }) => {
  // Fixing a bad contact clears its flag, so the next reminder uses it again.
  const id = Number(params.id);
  const s = await getStudent(id);
  if (!s) throw httpError(404, 'Not found');
  const parentPhone = body.parentPhone ? normalizePhone(body.parentPhone) : s.parent_phone;
  const parentEmail = body.parentEmail ? normalizeEmail(body.parentEmail) : s.parent_email;
  const studentPhone = body.studentPhone ? normalizePhone(body.studentPhone) : s.student_phone;
  await q.run(`UPDATE students SET parent_phone = ?, parent_email = ?, student_phone = ?,
    parent_phone_invalid = CASE WHEN ?::text != parent_phone THEN 0 ELSE parent_phone_invalid END,
    parent_email_invalid = CASE WHEN ?::text != parent_email THEN 0 ELSE parent_email_invalid END,
    student_phone_invalid = CASE WHEN COALESCE(?::text, '') != COALESCE(student_phone, '') THEN 0 ELSE student_phone_invalid END WHERE id = ?`,
    parentPhone, parentEmail, studentPhone, parentPhone, parentEmail, studentPhone, id);
  await audit('admin', 'contacts_updated', id, { parentPhone, parentEmail, studentPhone }, now());
  return { ok: true };
});
route('POST', '/api/admin/students/:id/sessions', async ({ params, body }) => {
  const startsAt = body.inMinutes != null ? now() + Number(body.inMinutes) * MINUTE : Number(body.startsAt);
  return { id: await engagement.createSession(Number(params.id), String(body.title || 'Mentor 1:1'), startsAt) };
});
route('POST', '/api/admin/students/:id/replay-webhook', async ({ params }) => {
  const ev = await q.get<{ payload: string; idempotency_key: string }>(`SELECT payload, idempotency_key FROM pipeline_events WHERE student_id = ? AND kind = 'payment'`, Number(params.id));
  if (!ev) throw httpError(400, 'Student did not come from a payment');
  const p = JSON.parse(ev.payload);
  const { body, signature } = rp.buildSignedWebhook(p.orderId, p.paymentId);
  return rp.handleWebhook(body, signature);
});
route('POST', '/api/admin/students/:id/simulate-form', async ({ params }) => {
  // Demo shortcut equal to the parent opening their link and submitting.
  const raw = (await q.get<{ body: string }>(`SELECT body FROM notifications WHERE student_id = ? AND body LIKE '%/onboard/%' ORDER BY id DESC LIMIT 1`, Number(params.id)))?.body;
  const token = raw?.match(/\/onboard\/([A-Za-z0-9_-]+)/)?.[1];
  if (!token) throw httpError(400, 'No onboarding link has been issued');
  return pipeline.submitParentForm(token, { school: 'Demo Public School', city: 'Gurugram', consent: true, language: 'English' });
});
route('POST', '/api/admin/notifications/:id/retry', async ({ params }) => ({ ok: await retryNotification(Number(params.id)) }));
route('POST', '/api/admin/payments/:orderId/ack', async ({ params }) => { await q.run('UPDATE payment_orders SET acknowledged = 1 WHERE order_id = ?', params.orderId); return { ok: true }; });
route('POST', '/api/admin/notifications/:id/ack', async ({ params }) => { await q.run('UPDATE notifications SET acknowledged = 1 WHERE id = ?', Number(params.id)); return { ok: true }; });
route('POST', '/api/admin/escalations/:id/resolve', async ({ params, body }) => { await resolveEscalation(Number(params.id), String(body.resolution ?? 'Resolved')); await audit('admin', 'escalation_resolved', null, { id: params.id }, now()); return { ok: true }; });
route('GET', '/api/admin/outbox', ({ url }) => admin.outbox({ status: url.searchParams.get('status') || undefined, channel: url.searchParams.get('channel') || undefined }));
route('GET', '/api/admin/config', () => ({ config: getConfig(), defaults: DEFAULT_CONFIG, templateHelp: TEMPLATE_HELP }));
route('PUT', '/api/admin/config', async ({ body }) => {
  const errors = await saveConfig(body);
  if (errors.length) throw Object.assign(httpError(422, 'Invalid config'), { errors });
  await audit('admin', 'config_updated', null, null, now());
  return { ok: true, config: getConfig() };
});
route('GET', '/api/admin/questions', async () => ({
  version: await questions.activeTreeVersion(), tree: await questions.getTree(),
  versions: await q.all('SELECT version, created_at, note FROM question_trees ORDER BY version DESC LIMIT 20'),
}));
route('PUT', '/api/admin/questions', async ({ body }) => {
  const r = await questions.saveTree(body.tree, String(body.note ?? ''));
  if (r.errors.length) throw Object.assign(httpError(422, 'Invalid question tree'), { errors: r.errors });
  await audit('admin', 'question_tree_saved', null, { version: r.version }, now());
  return r;
});
route('POST', '/api/admin/questions/simulate', async ({ body }) => {
  const tree = body.tree ?? await questions.getTree();
  const errors = questions.validateTree(tree);
  if (errors.length) throw Object.assign(httpError(422, 'Invalid question tree'), { errors });
  const answers = questions.pruneAnswers(tree, body.answers ?? {});
  return { answers, next: questions.nextQuestion(tree, answers), cards: questions.visibleCards(tree, answers) };
});

// Time controls: fast-forward runs every due job in time order through the real handlers.
route('POST', '/api/admin/clock/advance', async ({ body }) => {
  let target: number;
  if (body.to === 'next-job') {
    const next = await jobs.nextPendingJobTime();
    if (!next) throw httpError(400, 'Nothing scheduled');
    target = Math.max(next, now());
  } else if (body.toIst) target = nextIstTime(now(), String(body.toIst));
  else target = now() + Number(body.minutes ?? 60) * MINUTE;
  const ran = await jobs.advanceTo(target);
  return { ran, clock: await clockInfo() };
});
route('POST', '/api/admin/demo/seed', async () => {
  const samples = [
    { name: 'Aarav Gupta', grade: '9', parentName: 'Neha Gupta', parentPhone: '9876500000', parentEmail: 'neha.gupta@example.com' },
    { name: 'Myra Kapoor', grade: '8', parentName: 'Rahul Kapoor', parentPhone: '9876511111', parentEmail: 'rahul.bounce@example.com', studentPhone: '9876522222' },
    { name: 'Vihaan Rao', grade: '10', parentName: 'Sunita Rao', parentPhone: '9876533777', parentEmail: 'sunita.rao@example.com' },
    { name: 'Ishaan Verma', grade: '7', parentName: 'Pooja Verma', parentPhone: '9876544999', parentEmail: 'pooja.verma@example.com' },
  ];
  const out = [];
  for (const s of samples) out.push(await pipeline.enterPipeline('trial', `trial:seed:${s.parentPhone}:${crypto.randomUUID()}`, s, { seeded: true }, 'demo-seed'));
  return out;
});
route('POST', '/api/admin/demo/reset', async () => { await admin.resetDemo(); return { ok: true }; });

// Serverless has no background worker: an external scheduler (Supabase pg_cron) calls this every minute.
// Safe to expose: it only runs jobs that are already due, and every job is idempotent.
route('GET', '/api/cron/tick', async () => ({ ran: await jobs.runDue() }));
route('POST', '/api/cron/tick', async () => ({ ran: await jobs.runDue() }));

// ---- server ------------------------------------------------------------------------------
const MIME: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };


let booted: Promise<void> | undefined;
/** One-time setup per process: schema (in db.ts), CRO seed, default question tree. Idempotent. */
export function boot(): Promise<void> {
  return booted ??= (async () => {
    await ready();
    await admin.seedBase();
    if (!(await questions.activeTreeVersion())) await questions.saveTree(questions.DEFAULT_TREE, 'Initial tree');
  })().catch(e => { booted = undefined; throw e; });
}

/** Re-read shared state (virtual clock, config) so every instance acts on the same values. */
export async function refreshState() {
  await Promise.all([loadClock(), loadConfig()]);
}

export async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
  try {
    if (!url.pathname.startsWith('/static/')) {
      await boot();
      await refreshState();
      // Serverless: catch up on due jobs whenever someone uses an API, so the demo keeps moving even
      // between cron ticks. (The long-running server has its own 1-second worker instead.)
      if (process.env.RUN_DUE_ON_REQUEST === '1' && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/cron/')) await jobs.runDue();
    }
    if (req.method === 'GET' && url.pathname.startsWith('/static/')) {
      const file = path.join(PUBLIC, path.normalize(url.pathname.slice(8)).replace(/^(\.\.[/\\])+/, ''));
      if (!file.startsWith(PUBLIC)) throw httpError(404, 'Not found');
      const data = await readFile(file).catch(() => { throw httpError(404, 'Not found'); });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
      return res.end(data);
    }
    if (!DEMO && DEMO_ONLY.some(re => re.test(url.pathname)) && !(url.pathname === '/api/pay/mock-complete' && rp.razorpayMode() === 'mock')) throw httpError(404, 'Not found');
    if ((url.pathname === '/admin' || url.pathname.startsWith('/api/admin/')) && !adminAuthorized(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Alcovia Ops"' }); return res.end('Authentication required');
    }
    const r = routes.find(x => x.method === req.method && x.re.test(url.pathname));
    if (!r) throw httpError(404, 'Not found');
    const m = r.re.exec(url.pathname)!;
    const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    let raw = '';
    if (req.method !== 'GET') {
      for await (const chunk of req) { raw += chunk; if (raw.length > 1_000_000) throw httpError(413, 'Body too large'); }
    }
    const body = raw && (req.headers['content-type'] ?? '').includes('json') ? JSON.parse(raw) : {};
    const out = await r.h({ req, res, params, url, raw, body });
    if (!res.headersSent) send(res, 200, out ?? { ok: true });
  } catch (e: any) {
    const status = e.status ?? (e instanceof SyntaxError ? 400 : /valid|required/i.test(e.message) ? 400 : 500);
    if (status >= 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message, errors: e.errors });
  }
}
