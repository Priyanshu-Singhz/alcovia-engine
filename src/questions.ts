// Stage 5 decision model: a rule-based question graph, stored as versioned JSON and edited in the admin.
//
// Each question may carry a `when` condition over EARLIER answers. The next question is the first one, in
// order, that is unanswered and whose condition holds. Two properties make "never contradict the student"
// a guarantee, not a hope:
//   1. Conditions may only reference questions that come before them (checked on save), so the graph is
//      acyclic and a condition is always evaluated on real answers.
//   2. If a student changes an earlier answer, every later answer whose condition no longer holds is
//      pruned, so stale exam-prep answers can't survive a "not preparing for an exam" answer.
// Content cards use the same conditions, so what we SHOW follows the same rules as what we ASK.
// Students are pinned to the tree version active at their first login: editing the tree never moves
// the ground under someone halfway through.
import { q, tx } from './db.ts';
import { now } from './time.ts';

export type Cond =
  | { all: Cond[] } | { any: Cond[] } | { not: Cond }
  | { q: string; eq?: string; neq?: string; in?: string[]; includes?: string; answered?: boolean };

export interface Option { value: string; label: string }
export interface Question {
  id: string; text: string; help?: string;
  type: 'single' | 'multi' | 'text';
  options?: Option[];
  when?: Cond;
}
export interface Card { id: string; title: string; body: string; when?: Cond }
export interface Tree { questions: Question[]; cards: Card[] }

export type Answers = Record<string, string | string[]>;

export function evalCond(c: Cond | undefined, a: Answers): boolean {
  if (!c) return true;
  if ('all' in c) return c.all.every(x => evalCond(x, a));
  if ('any' in c) return c.any.some(x => evalCond(x, a));
  if ('not' in c) return !evalCond(c.not, a);
  const v = a[c.q];
  if (c.answered !== undefined) return (v !== undefined) === c.answered;
  if (v === undefined) return false; // unknown never satisfies a condition: we don't guess
  const vals = Array.isArray(v) ? v : [v];
  if (c.eq !== undefined) return vals.length === 1 && vals[0] === c.eq;
  if (c.neq !== undefined) return !vals.includes(c.neq);
  if (c.in) return vals.some(x => c.in!.includes(x));
  if (c.includes !== undefined) return vals.includes(c.includes);
  return true;
}

function refs(c: Cond | undefined, out: string[] = []): string[] {
  if (!c) return out;
  if ('all' in c) c.all.forEach(x => refs(x, out));
  else if ('any' in c) c.any.forEach(x => refs(x, out));
  else if ('not' in c) refs(c.not, out);
  else out.push(c.q);
  return out;
}

export function validateTree(t: Tree): string[] {
  const errs: string[] = [];
  if (!t || !Array.isArray(t.questions) || !t.questions.length) return ['Tree needs at least one question'];
  const seen = new Map<string, Question>();
  t.questions.forEach((qq, i) => {
    const where = `Question ${i + 1} (${qq?.id ?? '?'})`;
    if (!qq?.id || !/^[a-z0-9_]+$/.test(qq.id)) errs.push(`${where}: id must be lowercase letters, digits, _`);
    if (seen.has(qq.id)) errs.push(`${where}: duplicate id`);
    if (!qq.text?.trim()) errs.push(`${where}: text is required`);
    if (!['single', 'multi', 'text'].includes(qq.type)) errs.push(`${where}: type must be single, multi or text`);
    if (qq.type !== 'text' && (!qq.options?.length)) errs.push(`${where}: needs options`);
    for (const r of refs(qq.when)) {
      const target = seen.get(r);
      if (!target) errs.push(`${where}: condition references "${r}", which must be an EARLIER question`);
    }
    checkValues(qq.when, seen, where, errs);
    seen.set(qq.id, qq);
  });
  (t.cards ?? []).forEach((c, i) => {
    const where = `Card ${i + 1} (${c?.id ?? '?'})`;
    if (!c?.id || !c.title) errs.push(`${where}: id and title are required`);
    for (const r of refs(c.when)) if (!seen.has(r)) errs.push(`${where}: unknown question "${r}"`);
    checkValues(c.when, seen, where, errs);
  });
  return errs;
}

/** Catch typos like eq:"yess" that would silently make a branch unreachable. */
function checkValues(c: Cond | undefined, qs: Map<string, Question>, where: string, errs: string[]) {
  if (!c) return;
  if ('all' in c) return c.all.forEach(x => checkValues(x, qs, where, errs));
  if ('any' in c) return c.any.forEach(x => checkValues(x, qs, where, errs));
  if ('not' in c) return checkValues(c.not, qs, where, errs);
  const target = qs.get(c.q);
  if (!target?.options) return;
  const valid = new Set(target.options.map(o => o.value));
  for (const v of [c.eq, c.neq, c.includes, ...(c.in ?? [])]) {
    if (v !== undefined && !valid.has(v)) errs.push(`${where}: "${v}" is not an option of "${c.q}"`);
  }
}

/** The decision: next question to ask, or null when done. Pure function, easy to test. */
export function nextQuestion(t: Tree, a: Answers): Question | null {
  return t.questions.find(qq => a[qq.id] === undefined && evalCond(qq.when, a)) ?? null;
}

/** Drop answers whose question no longer applies (after an earlier answer changed). Iterates in order. */
export function pruneAnswers(t: Tree, a: Answers): Answers {
  const kept: Answers = {};
  for (const qq of t.questions) {
    if (a[qq.id] !== undefined && evalCond(qq.when, kept)) kept[qq.id] = a[qq.id];
  }
  return kept;
}

export function visibleCards(t: Tree, a: Answers): Card[] {
  return (t.cards ?? []).filter(c => evalCond(c.when, a));
}

export function progress(t: Tree, a: Answers): { answered: number; remainingEstimate: number } {
  // Simulate the remaining path assuming nothing else gets unlocked: a fair lower-bound estimate.
  const answered = Object.keys(a).length;
  const remaining = t.questions.filter(qq => a[qq.id] === undefined && evalCond(qq.when, a)).length;
  return { answered, remainingEstimate: remaining };
}

// ---- persistence -------------------------------------------------------------------------

export async function activeTreeVersion(): Promise<number> {
  return (await q.get<{ v: number | null }>('SELECT MAX(version) v FROM question_trees'))?.v ?? 0;
}
export async function getTree(version?: number | null): Promise<Tree> {
  const v = version ?? await activeTreeVersion();
  const row = await q.get<{ tree: string }>('SELECT tree FROM question_trees WHERE version = ?', v);
  return row ? JSON.parse(row.tree) : DEFAULT_TREE;
}
export async function saveTree(t: Tree, note: string): Promise<{ version?: number; errors: string[] }> {
  const errors = validateTree(t);
  if (errors.length) return { errors };
  const r = await q.run('INSERT INTO question_trees(tree, created_at, note) VALUES (?,?,?) RETURNING version', JSON.stringify(t), now(), note);
  return { version: r.rows[0].version, errors: [] };
}

export async function getAnswers(studentId: number): Promise<Answers> {
  const out: Answers = {};
  for (const r of await q.all<{ question_id: string; value: string }>('SELECT question_id, value FROM answers WHERE student_id = ?', studentId)) {
    out[r.question_id] = JSON.parse(r.value);
  }
  return out;
}

export async function answer(studentId: number, tree: Tree, questionId: string, value: string | string[]) {
  const qq = tree.questions.find(x => x.id === questionId);
  if (!qq) throw Object.assign(new Error('Unknown question'), { status: 400 });
  const current = await getAnswers(studentId);
  if (!evalCond(qq.when, current)) throw Object.assign(new Error('Question does not apply to this student'), { status: 409 });
  // Validate the value against the question.
  if (qq.type === 'single' && (typeof value !== 'string' || !qq.options!.some(o => o.value === value))) throw Object.assign(new Error('Pick one option'), { status: 400 });
  if (qq.type === 'multi' && (!Array.isArray(value) || !value.length || value.some(v => !qq.options!.some(o => o.value === v)))) throw Object.assign(new Error('Pick at least one option'), { status: 400 });
  if (qq.type === 'text' && (typeof value !== 'string' || !value.trim() || value.length > 500)) throw Object.assign(new Error('Answer required (max 500 chars)'), { status: 400 });

  await tx(async () => {
    const next = pruneAnswers(tree, { ...current, [questionId]: value });
    await q.run('DELETE FROM answers WHERE student_id = ?', studentId);
    for (const [k, v] of Object.entries(next)) {
      await q.run('INSERT INTO answers(student_id, question_id, value, at) VALUES (?,?,?,?)', studentId, k, JSON.stringify(v), now());
    }
  });
}

export const DEFAULT_TREE: Tree = {
  questions: [
    { id: 'grade', text: 'Which grade are you in?', type: 'single',
      options: [{ value: '6-7', label: 'Grade 6–7' }, { value: '8-9', label: 'Grade 8–9' }, { value: '10', label: 'Grade 10' }, { value: '11-12', label: 'Grade 11–12' }] },
    { id: 'competitive_exam', text: 'Are you preparing for a competitive exam?', type: 'single',
      options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
    { id: 'exam_name', text: 'Which exam are you preparing for?', type: 'single', when: { q: 'competitive_exam', eq: 'yes' },
      options: [{ value: 'jee', label: 'JEE' }, { value: 'neet', label: 'NEET' }, { value: 'olympiad', label: 'Olympiads' }, { value: 'other', label: 'Something else' }] },
    { id: 'exam_hours', text: 'How many hours a day go into exam prep?', type: 'single', when: { q: 'competitive_exam', eq: 'yes' },
      options: [{ value: 'lt2', label: 'Under 2 hours' }, { value: '2-4', label: '2–4 hours' }, { value: 'gt4', label: 'More than 4' }] },
    { id: 'school_focus', text: 'What do you want to get better at in school?', type: 'multi', when: { q: 'competitive_exam', eq: 'no' },
      options: [{ value: 'maths', label: 'Maths' }, { value: 'science', label: 'Science' }, { value: 'writing', label: 'Writing' }, { value: 'focus', label: 'Staying focused' }] },
    { id: 'business', text: 'Do you already have a business idea?', type: 'single',
      options: [{ value: 'yes', label: 'Yes, I have one' }, { value: 'exploring', label: 'Exploring a few' }, { value: 'no', label: 'Not yet' }] },
    { id: 'business_idea', text: 'Tell us your idea in one or two lines.', type: 'text', when: { q: 'business', eq: 'yes' } },
    { id: 'business_interest', text: 'Which areas excite you?', type: 'multi', when: { q: 'business', in: ['exploring', 'no'] },
      options: [{ value: 'tech', label: 'Tech & apps' }, { value: 'food', label: 'Food' }, { value: 'fashion', label: 'Fashion & design' }, { value: 'social', label: 'Social impact' }] },
    { id: 'sport', text: 'Do you play a sport regularly?', type: 'single',
      options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }] },
    { id: 'sport_name', text: 'Which sport?', type: 'text', when: { q: 'sport', eq: 'yes' } },
    { id: 'fitness_goal', text: 'What would you like from fitness coaching?', type: 'single', when: { q: 'sport', eq: 'no' },
      options: [{ value: 'start', label: 'Help me start moving' }, { value: 'energy', label: 'More energy for studies' }, { value: 'skip', label: 'Not a priority right now' }] },
    { id: 'distraction', text: 'What distracts you the most?', type: 'single',
      options: [{ value: 'phone', label: 'Phone & social media' }, { value: 'games', label: 'Games' }, { value: 'tired', label: 'Feeling tired' }, { value: 'none', label: 'I stay pretty focused' }] },
  ],
  cards: [
    { id: 'exam_plan', title: 'Your exam-prep rhythm', body: 'Your mentor will build study blocks around your exam schedule.', when: { q: 'competitive_exam', eq: 'yes' } },
    { id: 'exam_heavy', title: 'Protect your recovery', body: 'More than 4 hours of prep a day: we\'ll schedule short movement breaks.', when: { q: 'exam_hours', eq: 'gt4' } },
    { id: 'school_plan', title: 'School goals', body: 'We\'ll set weekly targets for the subjects you picked.', when: { q: 'competitive_exam', eq: 'no' } },
    { id: 'founder', title: 'Founder track', body: 'You\'ll be matched with a mentor to pressure-test your idea in week 1.', when: { q: 'business', eq: 'yes' } },
    { id: 'explore', title: 'Idea sprint', body: 'A 2-week sprint to find a problem worth solving in the areas you picked.', when: { q: 'business', in: ['exploring', 'no'] } },
    { id: 'athlete', title: 'Athlete schedule', body: 'Your plan will work around your training days.', when: { q: 'sport', eq: 'yes' } },
    { id: 'phone_focus', title: 'Focus mode', body: 'Try the 25-minute phone-free focus timer in the app.', when: { q: 'distraction', eq: 'phone' } },
  ],
};
