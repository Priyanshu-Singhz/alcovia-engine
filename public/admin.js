// Alcovia Ops admin: a small dependency-free SPA. Every view reads straight from the engine's tables
// through /api/admin/*, so what you see is what the engine is acting on.
const $ = (s, el = document) => el.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = t => t ? new Date(t).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true }) : '—';
const fmtTime = t => t ? new Date(t).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }) : '—';

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json' }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { errors: data.errors });
  return data;
}
function toast(msg, bad = false) {
  const el = document.createElement('div');
  el.className = 'toast' + (bad ? ' bad' : '');
  el.textContent = msg;
  document.body.append(el);
  setTimeout(() => el.remove(), 3200);
}
const errorBox = e => `<div class="errors">${esc(e.message)}${e.errors?.length ? `<ul>${e.errors.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div>`;

const STATUS = {
  delivered: ['ok', 'Delivered'], scheduled: ['', 'Scheduled'], sending: ['info', 'Sending'], retrying: ['warn', 'Retrying'],
  failed: ['bad', 'Failed'], cancelled: ['', 'Cancelled'],
};
const statusChip = s => { const [c, l] = STATUS[s] ?? ['', s]; return `<span class="chip ${c}"><span class="dot"></span>${l}</span>`; };
const STAGE_NAMES = { PARENT_FORM: 'Awaiting parent form', APP_INSTALL: 'Awaiting app install & first login', APP_ONBOARDING: 'In-app onboarding', ACTIVE: 'Active' };
const CH = { whatsapp: 'WhatsApp', sms: 'SMS', email: 'Email' };
const TPL = t => t.replace(/_/g, ' ');

let state = { overview: null, view: 'pipeline', drawerId: null, drawerTab: 'timeline' };

// ---- clock ---------------------------------------------------------------------------------
function renderClock(c, mode) {
  if (!c) return;
  $('#clock-time').textContent = new Date(c.now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
  const ahead = c.offsetMs > 60000 ? `${Math.round(c.offsetMs / 3600000 * 10) / 10}h ahead of real time` : 'real time';
  $('#clock-sub').textContent = ahead;
  const mins = +new Date(c.now).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }) * 60 + +new Date(c.now).toLocaleString('en-GB', { timeZone: 'Asia/Kolkata', minute: '2-digit' });
  const [sh, sm] = c.sendWindow.start.split(':').map(Number), [eh, em] = c.sendWindow.end.split(':').map(Number);
  const open = mins >= sh * 60 + sm && mins < eh * 60 + em;
  const chip = $('#window-chip');
  chip.className = 'chip ' + (open ? 'ok' : 'warn');
  chip.innerHTML = `<span class="dot"></span>${open ? `Sending window open until ${c.sendWindow.end}` : `Quiet hours · sends resume ${c.sendWindow.start}`}`;
  $('#next-event').textContent = c.nextJobIst ? `Next scheduled: ${c.nextJobIst}` : 'Nothing scheduled';
  $('#ff-next').disabled = !c.nextJobAt;
  if (mode) $('#pay-mode').textContent = mode === 'test' ? 'Payments: Razorpay test mode' : 'Payments: built-in test checkout (add Razorpay test keys to switch)';
  $('#today').textContent = new Date(c.now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short' });
}
document.querySelectorAll('[data-ff]').forEach(b => b.addEventListener('click', async () => {
  b.disabled = true;
  try {
    const r = await api('/api/admin/clock/advance', { method: 'POST', body: JSON.parse(b.dataset.ff) });
    toast(`Clock → ${fmt(r.clock.now)} · processed ${r.ran} scheduled job${r.ran === 1 ? '' : 's'}`);
    renderClock(r.clock);
    await refresh();
  } catch (e) { toast(e.message, true); } finally { b.disabled = false; }
}));

// ---- router --------------------------------------------------------------------------------
const views = { pipeline: viewPipeline, attention: viewAttention, outbox: viewOutbox, config: viewConfig, questions: viewQuestions };
function route() {
  const [, v = 'pipeline', id] = location.hash.match(/^#\/(\w+)(?:\/(\d+))?/) ?? [];
  state.view = views[v] ? v : 'pipeline';
  document.querySelectorAll('#nav a').forEach(a => a.classList.toggle('active', a.dataset.view === state.view));
  views[state.view]();
  if (id && v === 'student') openDrawer(+id);
}
window.addEventListener('hashchange', route);

async function refresh() {
  try {
    const o = await api('/api/admin/overview');
    state.overview = o;
    renderClock(o.clock, o.paymentMode);
    $('#attn-count').textContent = o.attentionCount || '';
    const sig = JSON.stringify({ m: o.metrics, s: o.students.map(({ inStageMs, ...x }) => x) }); // inStageMs ticks every poll; inStage (text) only changes per minute
    if (state.view === 'pipeline' && (sig !== state.pipelineSig || !$('#board')?.childElementCount)) { state.pipelineSig = sig; drawPipeline(); }
    if (state.view === 'attention' && !document.activeElement?.closest('#view')) viewAttention(true);
    if (state.drawerId) loadDrawer(true);
  } catch (e) { console.error(e); }
}
setInterval(refresh, 3000);

// ---- pipeline ------------------------------------------------------------------------------
function viewPipeline() {
  $('#view').innerHTML = `
    <div class="view-head">
      <div><h1>Pipeline</h1><div class="muted">Every student from payment to active. Cards turn red when stuck longer than the configured threshold.</div></div>
      <div class="row wrap">
        <button class="btn accent" id="grant">+ Grant trial</button>
      </div>
    </div>
    <div class="metrics" id="metrics"></div>
    <div class="board" id="board"></div>`;
  $('#grant').onclick = grantTrialModal;
  if (state.overview) drawPipeline();
  refresh();
}

function drawPipeline() {
  const o = state.overview;
  if (!$('#board')) return;
  const m = o.metrics;
  $('#metrics').innerHTML = [
    [m.total, 'Students in pipeline'], [m.active, 'Active'], [m.medianTimeToActive ?? '—', 'Median paid → active'],
    [m.deliveryRate == null ? '—' : m.deliveryRate + '%', `Delivery rate (${m.failed} failed)`], [m.heldForQuietHours, 'Held for quiet hours'], [m.duplicatesBlocked, 'Duplicate triggers blocked'],
  ].map(([v, l]) => `<div class="card metric"><div class="v">${esc(v)}</div><div class="l">${esc(l)}</div></div>`).join('');
  $('#board').innerHTML = o.stages.map(st => {
    const items = o.students.filter(s => s.stage === st.id);
    return `<div class="col"><div class="col-head"><span>${esc(st.label)}</span><span class="n">${items.length}</span></div>
      ${items.length ? items.map(card).join('') : '<div class="col-empty">No students here</div>'}</div>`;
  }).join('');
  document.querySelectorAll('.scard').forEach(el => el.onclick = () => openDrawer(+el.dataset.id));
}

function card(s) {
  const pips = s.stage === 'ACTIVE' ? '' : `<span class="pips" title="${s.remindersSent} of ${s.maxReminders} reminders sent">${Array.from({ length: s.maxReminders }, (_, i) => `<i class="${i < s.remindersSent ? 'on' : ''}"></i>`).join('')}</span>`;
  const badges = [
    s.source === 'trial' ? '<span class="chip">Trial</span>' : '<span class="chip info">Paid</span>',
    s.paused && '<span class="chip dark">Paused</span>',
    s.openEscalations && `<span class="chip bad">${s.openEscalations} CRO task${s.openEscalations > 1 ? 's' : ''}</span>`,
    s.failedSends && `<span class="chip bad">${s.failedSends} failed send${s.failedSends > 1 ? 's' : ''}</span>`,
    s.contactIssues.length && `<span class="chip warn">Bad ${esc(s.contactIssues.join(', '))}</span>`,
    s.stage === 'APP_INSTALL' && s.apkDownloaded && '<span class="chip ok">APK downloaded</span>',
  ].filter(Boolean).join('');
  return `<button class="scard ${s.stuck ? 'stuck' : ''}" data-id="${s.id}">
    <div class="row between"><span class="name">${esc(s.name)}</span><span class="small ${s.stuck ? '' : 'muted'}" style="${s.stuck ? 'color:var(--bad);font-weight:600' : ''}">${esc(s.inStage)}</span></div>
    <div class="meta">${esc(s.parentName)} · CRO ${esc(s.cro ?? '—')}</div>
    ${s.stage !== 'ACTIVE' ? `<div class="meta row" style="margin-top:6px">${pips}<span>${s.paused ? 'automation paused' : s.nextReminder ? 'next ' + fmt(s.nextReminder) : s.remindersSent >= s.maxReminders ? 'reminders done · CRO owns' : ''}</span></div>` : ''}
    <div class="badges">${badges}</div></button>`;
}

function grantTrialModal() {
  const key = crypto.randomUUID(); // one key per opened form: double-clicks and retries reuse it
  $('#modal-body').innerHTML = `
    <h2>Grant a trial</h2>
    <p class="muted small">Starts the same onboarding flow as a payment. Submitting twice is safe.</p>
    <form id="trial-form" class="stack">
      <div class="grid2">
        <label class="field"><span>Student name</span><input name="name" required></label>
        <label class="field"><span>Grade</span><input name="grade" placeholder="e.g. 9"></label>
      </div>
      <div class="grid2">
        <label class="field"><span>Parent name</span><input name="parentName" required></label>
        <label class="field"><span>Parent mobile</span><input name="parentPhone" required inputmode="tel" placeholder="98xxxxxxxx"></label>
      </div>
      <div class="grid2">
        <label class="field"><span>Parent email</span><input name="parentEmail" type="email" required></label>
        <label class="field"><span>Student mobile (optional)</span><input name="studentPhone" inputmode="tel"></label>
      </div>
      <div id="trial-err"></div>
      <div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close-modal>Cancel</button><button class="btn primary" id="trial-go">Grant trial & start onboarding</button></div>
    </form>`;
  openModal();
  $('#trial-form').onsubmit = async ev => {
    ev.preventDefault();
    const body = Object.fromEntries(new FormData(ev.target));
    body.idempotencyKey = key;
    $('#trial-go').disabled = true;
    try {
      const r = await api('/api/admin/trials', { method: 'POST', body });
      closeModal();
      toast(r.duplicate ? 'Already granted: no duplicate onboarding started' : 'Trial granted · onboarding started');
      await refresh();
      openDrawer(r.studentId);
    } catch (e) { $('#trial-err').innerHTML = errorBox(e); $('#trial-go').disabled = false; }
  };
}
function openModal() { $('#modal').classList.remove('hidden'); $('#modal input')?.focus(); }
function closeModal() { $('#modal').classList.add('hidden'); }
document.addEventListener('click', e => { if (e.target.closest('[data-close-modal]')) closeModal(); if (e.target.closest('[data-close]')) closeDrawer(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeModal(); closeDrawer(); } });

// ---- student drawer ------------------------------------------------------------------------
function openDrawer(id) {
  state.drawerId = id; state.drawerTab = 'timeline';
  $('#drawer').classList.remove('hidden');
  $('#drawer-body').innerHTML = '<div class="drawer-sec muted">Loading…</div>';
  loadDrawer();
}
function closeDrawer() { state.drawerId = null; $('#drawer').classList.add('hidden'); }

async function loadDrawer(silent) {
  const id = state.drawerId;
  let d;
  try { d = await api(`/api/admin/students/${id}`); } catch (e) { if (!silent) $('#drawer-body').innerHTML = errorBox(e); return; }
  if (id !== state.drawerId) return;
  // The 3s background refresh re-renders only when something changed, so it never swaps the DOM under a click.
  const sig = state.drawerTab + JSON.stringify(d);
  if (silent && sig === state.drawerSig) return;
  state.drawerSig = sig;
  const s = d.student;
  const isPaid = d.events.some(e => e.kind === 'payment');
  const scrollTop = $('.drawer-panel').scrollTop;
  $('#drawer-body').innerHTML = `
    <div class="drawer-head">
      <div class="row between">
        <div><h2>${esc(s.name)}</h2><div class="muted small">#${s.id} · ${esc(s.source === 'payment' ? 'Paid' : 'Trial')} · CRO ${esc(s.cro_name)} · created ${fmt(s.created_at)}</div></div>
        <button class="btn ghost" data-close aria-label="Close">✕</button>
      </div>
      <div class="row wrap" style="margin-top:12px">
        <span class="chip dark">${esc(s.stageLabel)}</span><span class="chip">${esc(s.inStage)} in stage</span>
        ${s.paused ? '<span class="chip warn">Automation paused</span>' : ''}
        ${s.stage !== 'ACTIVE' ? `<span class="chip">${s.reminders_sent} reminder${s.reminders_sent === 1 ? '' : 's'} sent</span>` : ''}
      </div>
      <div class="row wrap" style="margin-top:12px">
        ${s.paused ? '<button class="btn sm primary" data-act="resume">Resume automation</button>' : '<button class="btn sm" data-act="pause">Pause automation</button>'}
        ${s.stage !== 'ACTIVE' ? `<button class="btn sm" data-act="resend">Resend ${s.stage === 'PARENT_FORM' ? 'form link' : 'app link'}</button>` : '<button class="btn sm" data-act="session">Schedule mentor session (in 2h)</button>'}
        ${s.stage === 'PARENT_FORM' ? '<button class="btn sm demo-only" data-act="simulate-form" title="Same as the parent opening the link and submitting">Demo: parent submits form</button>' : ''}
        ${s.stage === 'APP_INSTALL' || s.stage === 'APP_ONBOARDING' || s.stage === 'ACTIVE' ? '<a class="btn sm" href="/app" target="_blank">Open student app ↗</a>' : ''}
        <button class="btn sm" data-act="contacts">Edit contacts</button>
        ${isPaid ? '<button class="btn sm demo-only" data-act="replay" title="Send the signed payment webhook again">Demo: replay webhook</button>' : ''}
      </div>
      <div class="tabs">${['timeline', 'messages', 'upcoming', 'profile'].map(t => `<button class="${state.drawerTab === t ? 'on' : ''}" data-tab="${t}">${({ timeline: 'Timeline', messages: `Messages (${d.notifications.length})`, upcoming: `Scheduled (${d.upcoming.length})`, profile: 'Profile & answers' })[t]}</button>`).join('')}</div>
    </div>
    <div class="drawer-sec">${drawerTab(d)}</div>`;
  $('.drawer-panel').scrollTop = scrollTop;
  document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { state.drawerTab = b.dataset.tab; loadDrawer(); });
  document.querySelectorAll('[data-act]').forEach(b => b.onclick = () => b.dataset.act === 'contacts' ? contactsModal(s) : drawerAction(b.dataset.act, s.id, b));
  document.querySelectorAll('[data-retry]').forEach(b => b.onclick = async () => { await api(`/api/admin/notifications/${b.dataset.retry}/retry`, { method: 'POST' }); toast('Retry scheduled'); refresh(); });
}

async function drawerAction(act, id, btn) {
  btn.disabled = true;
  try {
    if (act === 'pause') { await api(`/api/admin/students/${id}/pause`, { method: 'POST' }); toast('Paused: no reminders until resumed'); }
    if (act === 'resume') { await api(`/api/admin/students/${id}/resume`, { method: 'POST' }); toast('Resumed: next reminder scheduled'); }
    if (act === 'resend') { await api(`/api/admin/students/${id}/resend`, { method: 'POST' }); toast('Resend queued (respects quiet hours)'); }
    if (act === 'simulate-form') { const r = await api(`/api/admin/students/${id}/simulate-form`, { method: 'POST' }); toast(r.alreadySubmitted ? 'Form was already submitted' : 'Form submitted → app links sent'); }
    if (act === 'replay') { const r = await api(`/api/admin/students/${id}/replay-webhook`, { method: 'POST' }); toast(r.duplicate ? 'Duplicate webhook recognised: nothing re-sent' : 'Webhook processed'); }
    if (act === 'session') { await api(`/api/admin/students/${id}/sessions`, { method: 'POST', body: { title: 'Mentor 1:1', inMinutes: 120 } }); toast('Session scheduled in 2h (reminder 1h before, missed-check 15m after)'); }
    await refresh();
  } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
}

function contactsModal(s) {
  $('#modal-body').innerHTML = `<h2>Edit contacts</h2><p class="muted small">Changing a flagged number or email clears the flag; the next reminder uses the new details.</p>
    <form id="ct" class="stack"><label class="field"><span>Parent mobile</span><input name="parentPhone" value="${esc(s.parent_phone)}"></label>
    <label class="field"><span>Parent email</span><input name="parentEmail" value="${esc(s.parent_email)}"></label>
    <label class="field"><span>Student mobile</span><input name="studentPhone" value="${esc(s.student_phone ?? '')}"></label>
    <div id="ct-err"></div><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close-modal>Cancel</button><button class="btn primary">Save</button></div></form>`;
  openModal();
  $('#ct').onsubmit = async e => {
    e.preventDefault();
    try { await api(`/api/admin/students/${s.id}/contacts`, { method: 'POST', body: Object.fromEntries(new FormData(e.target)) }); closeModal(); toast('Contacts updated'); refresh(); }
    catch (err) { $('#ct-err').innerHTML = errorBox(err); }
  };
}

function drawerTab(d) {
  const s = d.student;
  if (state.drawerTab === 'timeline') {
    const items = [
      ...d.history.map(h => ({ at: h.at, cls: '', html: `<b>${esc(STAGE_NAMES[h.to_stage] ?? h.to_stage)}</b>${h.from_stage ? '' : ' · entered pipeline'}<div class="small muted">${esc(h.reason)}</div>` })),
      ...d.audit.filter(a => !['payment_captured', 'trial_granted'].includes(a.action)).map(a => ({ at: a.at, cls: 'audit', html: `${esc(a.action.replace(/_/g, ' '))} <span class="small muted">by ${esc(a.actor)}</span>` })),
      ...d.escalations.map(e => ({ at: e.created_at, cls: '', html: `<span class="chip bad">CRO task</span> ${esc(e.reason)} ${e.resolved_at ? `<span class="chip ok">resolved</span>` : ''}` })),
    ].sort((a, b) => a.at - b.at);
    const dup = d.events.reduce((n, e) => n + e.duplicate_hits, 0);
    return `<ul class="timeline">${items.map(i => `<li class="${i.cls}"><div class="small faint">${fmt(i.at)}</div>${i.html}</li>`).join('')}</ul>
      ${dup ? `<div class="notice">Duplicate trigger${dup > 1 ? 's' : ''} received ${dup}× for this student (e.g. webhook retries): all ignored by idempotency key <code>${esc(d.events[0].idempotency_key)}</code>.</div>` : ''}`;
  }
  if (state.drawerTab === 'messages') {
    if (!d.notifications.length) return '<div class="empty">No messages yet</div>';
    return `<div class="card"><table class="tbl msgs"><colgroup><col class="c-when"><col class="c-to"><col><col class="c-status"></colgroup><thead><tr><th>When</th><th>To</th><th>Message</th><th>Status</th></tr></thead><tbody>
      ${d.notifications.map(n => `<tr>
        <td class="small">${fmt(n.sent_at ?? n.scheduled_for)}${n.scheduled_for - n.due_at > 60000 && !n.fallback_of ? `<div class="held">held: due ${fmtTime(n.due_at)}</div>` : ''}</td>
        <td class="small"><b>${esc(CH[n.channel])}</b> · ${esc(n.recipient_role)}<div class="faint">${esc(n.to_address)}</div></td>
        <td><div class="small" style="font-weight:500">${esc(TPL(n.template))}${n.fallback_of ? ' <span class="chip warn">fallback</span>' : ''}</div><div class="msg-body">${esc(n.body)}</div></td>
        <td>${statusChip(n.status)}${n.attempts > 1 ? `<div class="small faint">${n.attempts} attempts</div>` : ''}${n.error ? `<div class="small" style="color:${n.status === 'failed' ? 'var(--bad)' : 'var(--muted)'};max-width:180px">${esc(n.error)}</div>` : ''}${n.status === 'failed' ? `<button class="btn sm" style="margin-top:6px" data-retry="${n.id}">Retry</button>` : ''}</td></tr>`).join('')}
      </tbody></table></div>`;
  }
  if (state.drawerTab === 'upcoming') {
    if (!d.upcoming.length) return `<div class="empty"><div class="big">Nothing scheduled</div>${s.paused ? 'Automation is paused.' : s.stage === 'ACTIVE' ? '' : 'Reminders are exhausted or this stage needs no follow-up.'}</div>`;
    const label = j => { const p = JSON.parse(j.payload); return j.type === 'stage_reminder' ? `Reminder ${p.n} (${p.stage.replace('_', ' ').toLowerCase()})` : j.type === 'deliver_notification' ? `Deliver message #${p.id}` : j.type.replace(/_/g, ' '); };
    return `<div class="card"><table class="tbl"><thead><tr><th>What</th><th>Due</th><th>Runs</th></tr></thead><tbody>
      ${d.upcoming.map(j => `<tr><td>${esc(label(j))}</td><td class="small">${fmt(j.due_at)}</td><td class="small">${fmt(j.run_at)}${j.run_at - j.due_at > 60000 ? ' <span class="chip warn">quiet hours</span>' : ''}</td></tr>`).join('')}
      </tbody></table></div>`;
  }
  const form = d.form ? JSON.parse(d.form.data) : null;
  return `<div class="stack">
    <div class="card pad"><h3>Contacts</h3><dl class="kv" style="margin-top:10px">
      <dt>Parent</dt><dd>${esc(s.parent_name)}</dd>
      <dt>Parent phone</dt><dd>${esc(s.parent_phone)} ${s.parent_phone_invalid ? '<span class="chip bad">invalid</span>' : ''}</dd>
      <dt>Parent email</dt><dd>${esc(s.parent_email)} ${s.parent_email_invalid ? '<span class="chip bad">bounced</span>' : ''}</dd>
      <dt>Student phone</dt><dd>${esc(s.student_phone ?? '—')} ${s.student_phone_invalid ? '<span class="chip bad">invalid</span>' : ''}</dd>
      <dt>CRO</dt><dd>${esc(s.cro_name)} · ${esc(s.cro_phone)}</dd>
      <dt>APK downloaded</dt><dd>${fmt(s.apk_downloaded_at)}</dd>
      <dt>First app login</dt><dd>${fmt(s.first_login_at)}</dd>
      ${form ? `<dt>Form submitted</dt><dd>${fmt(d.form.submitted_at)} · ${esc([form.school, form.city].filter(Boolean).join(', '))}</dd>` : ''}
      ${s.possible_duplicate_of ? `<dt>Possible duplicate</dt><dd>of #${s.possible_duplicate_of}</dd>` : ''}
    </dl></div>
    <div class="card pad"><h3>In-app onboarding answers</h3>${d.answers.length ? `<dl class="kv" style="margin-top:10px">${d.answers.map(a => `<dt>${esc(a.question)}</dt><dd>${esc(a.value)}</dd>`).join('')}</dl>` : '<div class="muted small" style="margin-top:6px">None yet</div>'}
      ${d.cards.length ? `<div class="row wrap" style="margin-top:12px">${d.cards.map(c => `<span class="chip info">${esc(c)}</span>`).join('')}</div>` : ''}</div>
    ${s.stage === 'ACTIVE' ? `<div class="card pad"><h3>Engagement</h3><dl class="kv" style="margin-top:10px">
      <dt>Missed log days</dt><dd>${d.missedLogDays}</dd>
      <dt>Recent logs</dt><dd>${d.logs.map(l => `${esc(l.ist_date)} (${l.minutes}m)`).join(', ') || '—'}</dd>
      <dt>Sessions</dt><dd>${d.sessions.map(x => `${esc(x.title)} ${fmt(x.starts_at)} <span class="chip ${x.status === 'missed' ? 'bad' : x.status === 'attended' ? 'ok' : ''}">${x.status}</span>`).join('<br>') || '—'}</dd></dl></div>` : ''}
  </div>`;
}

// ---- needs attention -----------------------------------------------------------------------
async function viewAttention(silent) {
  if (!silent) $('#view').innerHTML = `<div class="view-head"><div><h1>Needs attention</h1><div class="muted">Failed payments and messages, CRO tasks, stuck students and bad contact details. If it's not here, it's handled.</div></div></div><div id="attn" class="list"><div class="muted">Loading…</div></div>`;
  const items = await api('/api/admin/attention');
  if (!$('#attn')) return;
  const ICON = { payment_failed: ['bad', '₹'], failed_send: ['bad', '✉︎'], escalation: ['warn', '☎︎'], stuck: ['warn', '⏳'], contact: ['bad', '⚠︎'], job_failed: ['bad', '⚙︎'] };
  $('#attn').innerHTML = items.length ? items.map(i => {
    const [c, ic] = ICON[i.kind] ?? ['', '•'];
    return `<div class="card attn"><div class="ico ${c}">${ic}</div>
      <div><div style="font-weight:600">${esc(i.title)}${i.studentName ? ` · <a href="#" data-student="${i.studentId}">${esc(i.studentName)}</a>` : ''}</div><div class="small muted">${esc(i.detail)}</div><div class="small faint">${fmt(i.at)}</div></div>
      <div class="row">${i.action === 'retry' ? `<button class="btn sm" data-retry-n="${i.refId}">Retry</button><button class="btn sm ghost" data-ack="${i.refId}">Dismiss</button>` : ''}${i.action === 'resolve' ? `<button class="btn sm" data-resolve="${i.refId}">Mark resolved</button>` : ''}${i.action === 'ack-payment' ? `<button class="btn sm" data-ack-pay="${esc(i.refKey)}">Mark followed up</button>` : ''}</div></div>`;
  }).join('') : '<div class="card empty"><div class="big">All clear</div>Nothing needs a human right now.</div>';
  document.querySelectorAll('[data-student]').forEach(a => a.onclick = e => { e.preventDefault(); openDrawer(+a.dataset.student); });
  document.querySelectorAll('[data-retry-n]').forEach(b => b.onclick = async () => { await api(`/api/admin/notifications/${b.dataset.retryN}/retry`, { method: 'POST' }); toast('Retry scheduled'); viewAttention(true); refresh(); });
  document.querySelectorAll('[data-ack-pay]').forEach(b => b.onclick = async () => { await api(`/api/admin/payments/${encodeURIComponent(b.dataset.ackPay)}/ack`, { method: 'POST' }); viewAttention(true); refresh(); });
  document.querySelectorAll('[data-ack]').forEach(b => b.onclick = async () => { await api(`/api/admin/notifications/${b.dataset.ack}/ack`, { method: 'POST' }); viewAttention(true); refresh(); });
  document.querySelectorAll('[data-resolve]').forEach(b => b.onclick = async () => {
    const resolution = prompt('What was done? (kept in the audit trail)', 'Called parent');
    if (resolution === null) return;
    await api(`/api/admin/escalations/${b.dataset.resolve}/resolve`, { method: 'POST', body: { resolution } }); viewAttention(true); refresh();
  });
}

// ---- outbox --------------------------------------------------------------------------------
async function viewOutbox() {
  $('#view').innerHTML = `<div class="view-head"><div><h1>Messages</h1><div class="muted">Every WhatsApp, SMS and email sent or scheduled, with delivery status.</div></div>
    <div class="row"><select id="f-status" style="width:150px"><option value="">All statuses</option>${Object.entries(STATUS).map(([k, [, l]]) => `<option value="${k}">${l}</option>`).join('')}</select>
    <select id="f-channel" style="width:140px"><option value="">All channels</option><option value="whatsapp">WhatsApp</option><option value="sms">SMS</option><option value="email">Email</option></select></div></div>
    <div class="card tbl-wrap"><table class="tbl msgs"><colgroup><col class="c-when"><col class="c-student"><col class="c-to"><col><col class="c-status"></colgroup><thead><tr><th>Send time (IST)</th><th>Student</th><th>To</th><th>Message</th><th>Status</th></tr></thead><tbody id="ob"></tbody></table></div>`;
  const load = async () => {
    const rows = await api(`/api/admin/outbox?status=${$('#f-status').value}&channel=${$('#f-channel').value}`);
    $('#ob').innerHTML = rows.length ? rows.map(n => `<tr>
      <td class="small">${fmt(n.sent_at ?? n.scheduled_for)}${n.scheduled_for - n.due_at > 60000 && !n.fallback_of ? `<div class="held">Quiet hours: due ${fmt(n.due_at)}</div>` : ''}</td>
      <td class="small">${n.student_id ? `<a href="#" data-student="${n.student_id}">${esc(n.student_name)}</a>` : '—'}</td>
      <td class="small"><b>${esc(CH[n.channel])}</b> · ${esc(n.recipient_role)}<div class="faint">${esc(n.to_address)}</div></td>
      <td><div class="small" style="font-weight:500">${esc(n.subject || TPL(n.template))}${n.fallback_of ? ' <span class="chip warn">fallback</span>' : ''}</div><div class="msg-body">${linkify(esc(n.body))}</div></td>
      <td>${statusChip(n.status)}${n.error ? `<div class="small faint" style="max-width:200px">${esc(n.error)}</div>` : ''}</td></tr>`).join('')
      : '<tr><td colspan="5" class="empty">No messages</td></tr>';
    document.querySelectorAll('[data-student]').forEach(a => a.onclick = e => { e.preventDefault(); openDrawer(+a.dataset.student); });
  };
  $('#f-status').onchange = load; $('#f-channel').onchange = load;
  load();
}
const linkify = s => s.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank">$1</a>');

// ---- config --------------------------------------------------------------------------------
async function viewConfig() {
  $('#view').innerHTML = '<div class="muted">Loading…</div>';
  const { config: c, defaults, templateHelp } = await api('/api/admin/config');
  const n = (path, label, hint = '', step = 1) => `<label class="field"><span>${label}</span><input type="number" step="${step}" data-path="${path}" value="${esc(get(c, path))}">${hint ? `<span class="small faint">${hint}</span>` : ''}</label>`;
  const t = (path, label, hint = '') => `<label class="field"><span>${label}</span><input data-path="${path}" value="${esc(get(c, path))}" placeholder="HH:MM">${hint ? `<span class="small faint">${hint}</span>` : ''}</label>`;
  $('#view').innerHTML = `
    <div class="view-head"><div><h1>Settings</h1><div class="muted">Changes apply to the next decision the engine makes. No deploy needed.</div></div></div>
    <div class="card" id="cfg">
      <div class="cfg-sec"><h3>Quiet hours</h3><p class="muted">Messages only go out inside this window (IST). Anything due outside it waits for the window to open; it is never skipped. Login OTPs are the only exception.</p>
        <div class="grid3">${t('sendWindow.start', 'Sending starts')}${t('sendWindow.end', 'Sending stops')}</div></div>
      <div class="cfg-sec"><h3>Reminders</h3><p class="muted">Used while waiting on the parent form, app install / first login, and in-app onboarding.</p>
        <div class="grid3">${n('reminders.intervalHours', 'Interval (hours)', '', 0.25)}${n('reminders.escalateAfter', 'Escalate to CRO after', 'Opens a "call the parent" task')}${n('reminders.maxReminders', 'Stop after', 'Then the CRO owns follow-up')}</div></div>
      <div class="cfg-sec"><h3>Delivery & retries</h3><p class="muted">Transient failures retry with backoff; permanent ones fall back WhatsApp → SMS and show in Needs attention.</p>
        <div class="grid3">${n('retries.maxAttempts', 'Attempts per message')}<label class="field"><span>Backoff (minutes, comma separated)</span><input data-path="retries.backoffMinutes" data-list value="${esc(c.retries.backoffMinutes.join(', '))}"></label><div class="demo-only">${n('simulation.transientFailurePercent', 'Simulated failure rate (%)', 'Demo only: random provider errors')}</div></div></div>
      <div class="cfg-sec"><h3>Links & stuck threshold</h3>
        <div class="grid3">${n('links.onboardingTtlHours', 'Form link expires after (h)')}${n('links.apkTtlHours', 'App link expires after (h)')}${n('stuckAfterHours', 'Flag as stuck after (h)')}</div></div>
      <div class="cfg-sec"><h3>Engagement (after onboarding)</h3>
        <div class="grid3">${t('engagement.checkTime', 'Daily log check at (IST)')}${n('engagement.parentAfterMissedDays', 'Nudge parent after (missed days)')}${n('engagement.croAfterMissedDays', 'Escalate to CRO after (missed days)')}
        ${n('engagement.inactivityDays', 'Inactivity escalation (days)')}${n('engagement.sessionReminderMinutesBefore', 'Session reminder (min before)')}${n('engagement.sessionGraceMinutes', 'Mark session missed after (min)')}</div></div>
      <div class="cfg-sec"><h3>Message templates</h3><p class="muted">Variables like <code>{{parentName}}</code>, <code>{{link}}</code>, <code>{{n}}</code>/<code>{{max}}</code> are filled in when sent. The subject is used for email.</p>
        ${Object.keys(defaults.templates).map(k => `<div class="tpl"><div class="row between"><b>${esc(TPL(k))}</b><span class="small faint">${esc(templateHelp[k] ?? '')}</span></div>
          <label class="field" style="margin-top:8px"><span>Subject</span><input data-path="templates.${k}.subject" value="${esc(c.templates[k]?.subject)}"></label>
          <label class="field" style="margin-top:8px"><span>Body</span><textarea data-path="templates.${k}.body" rows="3">${esc(c.templates[k]?.body)}</textarea></label></div>`).join('')}</div>
      <div class="savebar"><button class="btn primary" id="cfg-save">Save changes</button><button class="btn" id="cfg-defaults">Restore defaults</button><div id="cfg-msg" class="grow"></div></div>
    </div>`;
  const collect = () => {
    const out = structuredClone(c);
    document.querySelectorAll('#cfg [data-path]').forEach(el => {
      let v = el.value;
      if (el.type === 'number') v = el.value === '' ? NaN : Number(el.value);
      if (el.hasAttribute('data-list')) v = el.value.split(',').map(x => Number(x.trim())).filter(x => !Number.isNaN(x));
      set(out, el.dataset.path, v);
    });
    return out;
  };
  $('#cfg-save').onclick = async () => {
    try { await api('/api/admin/config', { method: 'PUT', body: collect() }); $('#cfg-msg').innerHTML = '<span class="chip ok">Saved</span>'; toast('Configuration saved'); }
    catch (e) { $('#cfg-msg').innerHTML = errorBox(e); }
  };
  $('#cfg-defaults').onclick = async () => {
    if (!confirm('Restore every setting and template to its default?')) return;
    await api('/api/admin/config', { method: 'PUT', body: defaults }); toast('Defaults restored'); viewConfig();
  };
}
const get = (o, p) => p.split('.').reduce((a, k) => a?.[k], o);
const set = (o, p, v) => { const ks = p.split('.'); const last = ks.pop(); ks.reduce((a, k) => (a[k] ??= {}), o)[last] = v; };

// ---- question flow -------------------------------------------------------------------------
async function viewQuestions() {
  $('#view').innerHTML = '<div class="muted">Loading…</div>';
  const data = await api('/api/admin/questions');
  let sim = {};
  $('#view').innerHTML = `
    <div class="view-head"><div><h1>Onboarding questions</h1><div class="muted">Version ${data.version}. Edit, test in the preview, then publish. Students who already started keep the version they started on.</div></div></div>
    <div class="qgrid">
      <div class="card">
        <div class="pad row between"><h3>Flow definition</h3><span class="small faint">A question's <code>when</code> may only use answers to earlier questions</span></div>
        <div style="padding:0 18px"><textarea class="json" id="tree" spellcheck="false">${esc(JSON.stringify(data.tree, null, 2))}</textarea></div>
        <div class="pad stack"><div id="tree-err"></div>
          <div class="row"><input id="tree-note" placeholder="What changed? (saved with the version)"><button class="btn" id="tree-check">Validate & preview</button><button class="btn primary" id="tree-save">Publish</button></div>
          <div class="small muted">Versions: ${data.versions.map(v => `v${v.version}${v.note ? ` (${esc(v.note)})` : ''}`).join(' · ')}</div></div>
      </div>
      <div class="stack">
        <div class="card pad"><div class="row between"><h3>Preview as a student</h3><button class="btn sm" id="sim-reset">Restart</button></div><div id="sim" style="margin-top:10px"></div></div>
        <div class="card pad"><h3>Outline</h3><ol class="outline" id="outline" style="margin-top:8px"></ol></div>
      </div>
    </div>`;
  const parse = () => { try { return JSON.parse($('#tree').value); } catch (e) { throw new Error('JSON syntax error: ' + e.message); } };
  const condText = c => !c ? '' : c.all ? c.all.map(condText).join(' and ') : c.any ? '(' + c.any.map(condText).join(' or ') + ')' : c.not ? `not (${condText(c.not)})`
    : `${c.q} ${c.eq !== undefined ? '= ' + c.eq : c.neq !== undefined ? '≠ ' + c.neq : c.in ? 'in [' + c.in.join(', ') + ']' : c.includes !== undefined ? 'includes ' + c.includes : c.answered ? 'answered' : 'unanswered'}`;
  const outline = t => { $('#outline').innerHTML = t.questions.map(q => `<li><div>${esc(q.text)} <span class="faint small">${esc(q.id)} · ${q.type}</span></div>${q.when ? `<div class="cond">only if ${esc(condText(q.when))}</div>` : ''}</li>`).join(''); };
  const runSim = async () => {
    let tree;
    try { tree = parse(); } catch (e) { $('#tree-err').innerHTML = errorBox(e); return; }
    try {
      const r = await api('/api/admin/questions/simulate', { method: 'POST', body: { tree, answers: sim } });
      $('#tree-err').innerHTML = '';
      sim = r.answers; outline(tree);
      const answered = Object.entries(sim).map(([k, v]) => `<span class="chip">${esc(k)}: ${esc([v].flat().join(', '))}</span>`).join(' ');
      if (!r.next) {
        $('#sim').innerHTML = `<div class="small muted">${answered}</div><div class="sim-q">Done 🎉</div><div class="small muted">Cards this student would see:</div><div class="row wrap" style="margin-top:6px">${r.cards.map(c => `<span class="chip info">${esc(c.title)}</span>`).join('') || '<span class="faint small">none</span>'}</div>`;
        return;
      }
      const q = r.next;
      $('#sim').innerHTML = `<div class="small muted">${answered || 'No answers yet'}</div><div class="sim-q">${esc(q.text)}</div>
        ${q.type === 'text' ? `<div class="row"><input id="sim-text" placeholder="Type an answer"><button class="btn primary" id="sim-send">Next</button></div>`
          : q.options.map(o => `<button class="btn opt" data-v="${esc(o.value)}">${esc(o.label)}</button>`).join('') + (q.type === 'multi' ? '<button class="btn primary" id="sim-send">Next</button>' : '')}
        ${Object.keys(sim).length ? '<button class="btn sm ghost" id="sim-back" style="margin-top:6px">← Change previous answer</button>' : ''}`;
      const picked = new Set();
      document.querySelectorAll('#sim .opt').forEach(b => b.onclick = () => {
        if (q.type === 'single') { sim[q.id] = b.dataset.v; runSim(); return; }
        picked.has(b.dataset.v) ? picked.delete(b.dataset.v) : picked.add(b.dataset.v); b.classList.toggle('on');
      });
      if ($('#sim-send')) $('#sim-send').onclick = () => { const v = q.type === 'text' ? $('#sim-text').value.trim() : [...picked]; if (!v.length) return; sim[q.id] = v; runSim(); };
      if ($('#sim-back')) $('#sim-back').onclick = () => { const keys = Object.keys(sim); delete sim[keys[keys.length - 1]]; runSim(); };
    } catch (e) { $('#tree-err').innerHTML = errorBox(e); }
  };
  $('#tree-check').onclick = () => { sim = {}; runSim(); };
  $('#sim-reset').onclick = () => { sim = {}; runSim(); };
  $('#tree-save').onclick = async () => {
    try {
      const r = await api('/api/admin/questions', { method: 'PUT', body: { tree: parse(), note: $('#tree-note').value } });
      toast(`Published version ${r.version}`); viewQuestions();
    } catch (e) { $('#tree-err').innerHTML = errorBox(e); }
  };
  outline(data.tree); runSim();
}

// ---- demo tools ----------------------------------------------------------------------------
const panel = $('#demo-panel'), fab = $('#demo-fab');
function setPanel(open) { panel.classList.toggle('hidden', !open); fab.setAttribute('aria-expanded', String(open)); localStorage.setItem('alc_demo_panel', open ? '1' : ''); }
fab.onclick = () => setPanel(panel.classList.contains('hidden'));
$('#demo-close').onclick = () => setPanel(false);
document.addEventListener('keydown', e => { if (e.key.toLowerCase() === 'd' && !e.target.closest('input, textarea, select') && !e.metaKey && !e.ctrlKey) setPanel(panel.classList.contains('hidden')); });
setPanel(!!localStorage.getItem('alc_demo_panel'));
const demoBox = $('#demo-actions');
demoBox.checked = !!localStorage.getItem('alc_demo_actions');
document.body.classList.toggle('demo', demoBox.checked);
demoBox.onchange = () => { localStorage.setItem('alc_demo_actions', demoBox.checked ? '1' : ''); document.body.classList.toggle('demo', demoBox.checked); };
$('#seed').onclick = async () => { await api('/api/admin/demo/seed', { method: 'POST' }); toast('Sample students added'); refresh(); };
$('#reset').onclick = async () => {
  if (!confirm('Delete all students, messages and jobs, and reset the clock to now?')) return;
  await api('/api/admin/demo/reset', { method: 'POST' }); toast('Everything reset'); refresh();
};

route();
refresh();
