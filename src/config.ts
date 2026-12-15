// Everything an ops person may want to tune lives in one JSON document in the DB, edited from the
// admin panel. Code reads it at the moment of use, so a change applies to the next decision without a deploy.
import { kvGet, kvSet } from './db.ts';
import { parseHHMM } from './time.ts';

export interface Template { subject: string; body: string }

export interface Config {
  sendWindow: { start: string; end: string };      // IST. Outside it = quiet hours.
  reminders: {
    intervalHours: number;       // gap between reminders while a stage waits on a human
    escalateAfter: number;       // after this many reminders, open a CRO call task
    maxReminders: number;        // after this many, stop automated nudges (CRO owns it)
  };
  retries: { maxAttempts: number; backoffMinutes: number[] };
  links: { onboardingTtlHours: number; apkTtlHours: number };
  stuckAfterHours: number;       // show in "needs attention" when a stage waits longer than this
  engagement: {
    checkTime: string;           // IST time the daily study-log check runs
    parentAfterMissedDays: number;
    croAfterMissedDays: number;
    inactivityDays: number;
    sessionReminderMinutesBefore: number;
    sessionGraceMinutes: number;
  };
  simulation: { transientFailurePercent: number };
  templates: Record<string, Template>;
}

export const TEMPLATE_HELP: Record<string, string> = {
  parent_onboarding_link: 'To parent when a student enters the pipeline',
  cro_new_student: 'To the assigned CRO when a student enters the pipeline',
  parent_form_reminder: 'To parent while the onboarding form is pending',
  cro_form_reminder: 'To CRO alongside each parent form reminder',
  app_download: 'To parent + student once the form is submitted',
  app_install_reminder: 'To parent + student while install / first login is pending',
  cro_app_reminder: 'To CRO alongside each install reminder',
  app_onboarding_reminder: 'To student while in-app onboarding is unfinished',
  cro_escalation: 'To CRO when reminders hit the escalation threshold',
  cro_reminders_exhausted: 'To CRO when automated reminders stop',
  cro_unreachable: 'To CRO when every channel to a contact has failed',
  student_otp: 'Login OTP (user-initiated: ignores quiet hours)',
  student_log_nudge: 'To student when the daily study log is missing',
  parent_log_nudge: 'To parent after repeated missing logs',
  cro_engagement_escalation: 'To CRO on repeated inactivity, with context',
  session_reminder: 'Before a mentor session',
  session_missed: 'To student, parent and CRO when a session is missed',
};

export const DEFAULT_CONFIG: Config = {
  sendWindow: { start: '08:00', end: '20:00' },
  reminders: { intervalHours: 4, escalateAfter: 3, maxReminders: 6 },
  retries: { maxAttempts: 3, backoffMinutes: [2, 10, 30] },
  links: { onboardingTtlHours: 72, apkTtlHours: 168 },
  stuckAfterHours: 24,
  engagement: {
    checkTime: '19:00', parentAfterMissedDays: 2, croAfterMissedDays: 3, inactivityDays: 3,
    sessionReminderMinutesBefore: 60, sessionGraceMinutes: 15,
  },
  simulation: { transientFailurePercent: 0 },
  templates: {
    parent_onboarding_link: {
      subject: 'Welcome to Alcovia – complete {{studentFirst}}\'s onboarding',
      body: 'Hi {{parentName}}, welcome to Alcovia! Please complete {{studentFirst}}\'s onboarding form (takes 3 minutes): {{link}}\nYour Customer Relations Officer is {{croName}} ({{croPhone}}).',
    },
    cro_new_student: {
      subject: 'New student in onboarding: {{studentName}}',
      body: 'New student {{studentName}} ({{source}}) entered onboarding. Parent: {{parentName}}, {{parentPhone}}. Onboarding link sent.',
    },
    parent_form_reminder: {
      subject: 'Reminder: {{studentFirst}}\'s Alcovia onboarding form',
      body: 'Hi {{parentName}}, a gentle reminder ({{n}}/{{max}}) to complete {{studentFirst}}\'s onboarding form: {{link}}\nQuestions? Reply here or call {{croName}} at {{croPhone}}.',
    },
    cro_form_reminder: {
      subject: 'Form pending {{waitingFor}}: {{studentName}}',
      body: 'Parent form for {{studentName}} still pending after {{waitingFor}}. Reminder {{n}}/{{max}} sent to {{parentName}} ({{parentPhone}}).',
    },
    app_download: {
      subject: 'Next step: install the Alcovia app',
      body: 'Thanks for completing the form! {{studentFirst}} can now install the Alcovia app: {{link}}\nLog in with this mobile number using the OTP we send.',
    },
    app_install_reminder: {
      subject: 'Reminder: install the Alcovia app',
      body: 'Hi! {{studentFirst}} hasn\'t logged into the Alcovia app yet ({{n}}/{{max}}). Download: {{link}}',
    },
    cro_app_reminder: {
      subject: 'App not installed {{waitingFor}}: {{studentName}}',
      body: '{{studentName}} has not installed/logged in after {{waitingFor}}. Reminder {{n}}/{{max}} sent. APK downloaded: {{downloaded}}.',
    },
    app_onboarding_reminder: {
      subject: 'Finish setting up your Alcovia profile',
      body: 'Hey {{studentFirst}}, you\'re a couple of questions away from your personalised Alcovia plan. Open the app to finish ({{n}}/{{max}}).',
    },
    cro_escalation: {
      subject: 'ACTION: call {{parentName}} ({{studentName}})',
      body: 'Please call {{parentName}} ({{parentPhone}}). {{studentName}} is stuck at "{{stageLabel}}" for {{waitingFor}} after {{n}} automated reminders.',
    },
    cro_reminders_exhausted: {
      subject: 'Automated reminders stopped: {{studentName}}',
      body: 'We sent {{n}} reminders over {{waitingFor}} with no progress at "{{stageLabel}}". Automation has stopped; {{studentName}} is now yours to follow up.',
    },
    cro_unreachable: {
      subject: 'Unreachable contact: {{studentName}}',
      body: 'We could not reach {{recipientName}} for {{studentName}} on any channel ({{reason}}). Please verify their contact details.',
    },
    student_otp: { subject: 'Your Alcovia login code', body: 'Your Alcovia login code is {{otp}}. It expires in 10 minutes.' },
    student_log_nudge: {
      subject: 'Log today\'s study session',
      body: 'Hey {{studentFirst}}, you haven\'t logged today\'s study session yet. Takes 20 seconds in the app.',
    },
    parent_log_nudge: {
      subject: '{{studentFirst}} has missed {{missedDays}} study logs',
      body: 'Hi {{parentName}}, {{studentFirst}} hasn\'t logged studies for {{missedDays}} days. A quick check-in tonight would help.',
    },
    cro_engagement_escalation: {
      subject: 'Engagement drop: {{studentName}}',
      body: '{{studentName}}: {{reason}}. Last study log: {{lastLog}}. Last app activity: {{lastSeen}}. Missed sessions (14d): {{missedSessions}}.',
    },
    session_reminder: {
      subject: 'Mentor session at {{sessionTime}}',
      body: 'Reminder: "{{sessionTitle}}" for {{studentFirst}} starts at {{sessionTime}}.',
    },
    session_missed: {
      subject: 'Missed session: {{sessionTitle}}',
      body: '{{studentName}} missed "{{sessionTitle}}" scheduled at {{sessionTime}}. Let\'s reschedule.',
    },
  },
};

// Like the clock, config is cached and re-read at the start of each request / worker tick (loadConfig),
// so the many places that read it stay synchronous. Saving updates the cache immediately.
let cached: Config = structuredClone(DEFAULT_CONFIG);
export function getConfig(): Config {
  return cached;
}
export async function loadConfig() {
  cached = merged(await kvGet('config'));
}

function merged(raw: string | undefined): Config {
  if (!raw) return structuredClone(DEFAULT_CONFIG);
  const saved = JSON.parse(raw) as Partial<Config>;
  // Merge so newly added keys get defaults when an older config is stored.
  return {
    ...DEFAULT_CONFIG, ...saved,
    sendWindow: { ...DEFAULT_CONFIG.sendWindow, ...saved.sendWindow },
    reminders: { ...DEFAULT_CONFIG.reminders, ...saved.reminders },
    retries: { ...DEFAULT_CONFIG.retries, ...saved.retries },
    links: { ...DEFAULT_CONFIG.links, ...saved.links },
    engagement: { ...DEFAULT_CONFIG.engagement, ...saved.engagement },
    simulation: { ...DEFAULT_CONFIG.simulation, ...saved.simulation },
    templates: { ...DEFAULT_CONFIG.templates, ...saved.templates },
  };
}

/** Validate before saving: a bad config must be rejected at the form, never discovered at 2 AM. */
export function validateConfig(c: Config): string[] {
  const errs: string[] = [];
  const num = (v: unknown, name: string, min: number, max: number) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) errs.push(`${name} must be a number between ${min} and ${max}`);
  };
  for (const [k, v] of [['Send window start', c.sendWindow?.start], ['Send window end', c.sendWindow?.end], ['Daily check time', c.engagement?.checkTime]] as const) {
    try { parseHHMM(String(v)); } catch { errs.push(`${k} must be HH:MM`); }
  }
  num(c.reminders?.intervalHours, 'Reminder interval (hours)', 0.25, 72);
  num(c.reminders?.maxReminders, 'Max reminders', 0, 50);
  num(c.reminders?.escalateAfter, 'Escalate after', 1, 50);
  if (c.reminders && c.reminders.escalateAfter > c.reminders.maxReminders && c.reminders.maxReminders > 0) {
    errs.push('Escalate after must be ≤ max reminders');
  }
  num(c.retries?.maxAttempts, 'Max delivery attempts', 1, 10);
  if (!Array.isArray(c.retries?.backoffMinutes) || c.retries.backoffMinutes.some(n => typeof n !== 'number' || n < 0)) errs.push('Backoff must be a list of minutes');
  num(c.links?.onboardingTtlHours, 'Onboarding link TTL', 1, 24 * 30);
  num(c.links?.apkTtlHours, 'APK link TTL', 1, 24 * 60);
  num(c.stuckAfterHours, 'Stuck after (hours)', 1, 24 * 30);
  num(c.engagement?.parentAfterMissedDays, 'Parent nudge after (days)', 1, 30);
  num(c.engagement?.croAfterMissedDays, 'CRO escalation after (days)', 1, 30);
  num(c.engagement?.inactivityDays, 'Inactivity days', 1, 60);
  num(c.simulation?.transientFailurePercent, 'Transient failure %', 0, 100);
  for (const [k, t] of Object.entries(c.templates ?? {})) {
    if (!t?.body?.trim()) errs.push(`Template ${k} needs a body`);
  }
  return errs;
}

export async function saveConfig(c: Config): Promise<string[]> {
  const errs = validateConfig(c);
  if (!errs.length) {
    await kvSet('config', JSON.stringify(c));
    cached = merged(JSON.stringify(c));
  }
  return errs;
}

export function render(tpl: string, vars: Record<string, unknown>): string {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] == null ? '' : String(vars[k])));
}
