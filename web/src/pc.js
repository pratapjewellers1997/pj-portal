import { h, safeUrl } from './dom.js';
import { callApi } from './api.js';
import { dateBar, presetRange, tile, loadingBox, ERRORS } from './workdata.js';

// PC (Process Coordinator) dashboard (Phase 2): the open FMS/checklist
// steps that need chasing right now, grouped by staff member, with
// overdue-first ordering and filters by staff/source/status.

const SESSION_ERRORS = ['session_expired', 'no_session', 'not_registered', 'inactive'];
const errText = (e) => ERRORS[e?.message] || (e?.message === 'forbidden'
  ? 'This page is for PC, Admin and Owner.' : (e?.message === 'busy'
    ? 'The portal is refreshing data. Please try again in a minute.' : 'Could not load the PC dashboard.'));

const STATUS_LABEL = { overdue: ['Overdue', 'red'], due_today: ['Due today', 'amber'], upcoming: ['Upcoming', 'gray'] };
const MEMO_TTL = 10 * 60 * 1000;
const memo = new Map();
const state = { ...presetRange('week'), preset: 'week', person: '', source: '', status: 'all' };

export function resetPc() { Object.assign(state, presetRange('week'), { preset: 'week', person: '', source: '', status: 'all' }); memo.clear(); }

export function renderPc(root, ctx) {
  const body = h('div', { class: 'page-body' }, loadingBox('Loading the PC dashboard…'));
  root.replaceChildren(
    h('section', { class: 'page-head' },
      h('h1', {}, '\u{1F4CB} PC dashboard'),
      h('p', {}, 'Open FMS and checklist steps that need follow-up — overdue first, then due today, then upcoming.'),
      dateBar(state, (next) => { Object.assign(state, next); renderPc(root, ctx); })),
    body);

  const key = `${state.from}|${state.to}`;
  const cached = memo.get(key);
  const p = (cached && Date.now() - cached.ts < MEMO_TTL) ? cached.p
    : (() => { const req = callApi('pcDashboard', { session: ctx.session, from: state.from, to: state.to }).catch((e) => { memo.delete(key); throw e; }); memo.set(key, { p: req, ts: Date.now() }); return req; })();

  p.then((d) => draw(body, d, ctx, () => renderPc(root, ctx)))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' },
      h('p', {}, errText(e)),
      SESSION_ERRORS.includes(e?.message)
        ? h('button', { type: 'button', class: 'btn-navy', onclick: ctx.onSignOut }, 'Sign in again')
        : h('button', { type: 'button', class: 'btn-navy', onclick: () => renderPc(root, ctx) }, 'Try again'))));
}

function draw(body, d, ctx, reload) {
  const s = d.summary;
  const list = h('div', {});
  const personSel = h('select', { 'aria-label': 'Staff member' },
    h('option', { value: '' }, 'Everyone'),
    d.people.map((p) => h('option', { value: p.email, selected: state.person === p.email ? true : null }, p.name)));
  personSel.addEventListener('change', () => { state.person = personSel.value; drawList(); });
  const sourceSel = h('select', { 'aria-label': 'Source' },
    h('option', { value: '' }, 'All sources'),
    d.sources.map((src) => h('option', { value: src, selected: state.source === src ? true : null }, src)));
  sourceSel.addEventListener('change', () => { state.source = sourceSel.value; drawList(); });
  const statusChips = h('div', { class: 'chip-row', role: 'group', 'aria-label': 'Status' },
    [['all', 'All'], ['overdue', 'Overdue'], ['due_today', 'Due today'], ['upcoming', 'Upcoming']].map(([id, label]) => h('button', {
      type: 'button', class: `chip${state.status === id ? ' on' : ''}`, 'aria-pressed': String(state.status === id),
      onclick: () => { state.status = id; drawList(); },
    }, label)));

  function drawList() {
    const filtered = d.tasks.filter((t) =>
      (!state.person || t.who.some((w) => w.email === state.person)) &&
      (!state.source || t.system === state.source) &&
      (state.status === 'all' || t.status === state.status));
    list.replaceChildren(state.person || !shouldGroup(state) ? flatList(filtered) : groupedByStaff(filtered, d.people));
  }

  body.replaceChildren(
    h('p', { class: 'muted-sm' }, `Data as of ${fmt(d.builtAt)}`),
    h('div', { class: 'kpis' },
      tile('Total', s.total, '', 'this range'),
      tile('Overdue', s.overdue, s.overdue ? 'red' : ''),
      tile('Due today', s.dueToday, s.dueToday ? 'amber' : ''),
      tile('Upcoming', s.upcoming),
      tile('Completion', s.completionRate == null ? '—' : `${s.completionRate}%`, s.completionRate == null ? '' : s.completionRate >= 75 ? 'green' : s.completionRate >= 50 ? 'amber' : 'red')),
    h('div', { class: 'ca-grid' },
      h('label', { class: 'select' }, h('span', {}, 'Staff member'), personSel),
      h('label', { class: 'select' }, h('span', {}, 'Source'), sourceSel)),
    statusChips,
    list);
  drawList();
}

function shouldGroup(st) { return !st.person; }

/* ---------- Grouped by staff member (default view) ---------- */

function groupedByStaff(tasks, people) {
  const byEmail = new Map();
  tasks.forEach((t) => t.who.forEach((w) => {
    const g = byEmail.get(w.email) || { email: w.email, name: w.name, overdue: 0, due_today: 0, upcoming: 0, tasks: [] };
    g[t.status]++;
    g.tasks.push(t);
    byEmail.set(w.email, g);
  }));
  const groups = [...byEmail.values()].sort((a, b) => b.overdue - a.overdue || (b.due_today) - (a.due_today) || b.tasks.length - a.tasks.length);
  if (!groups.length) return h('p', { class: 'empty' }, 'Nothing needs follow-up for this filter — nice.');
  return h('div', { class: 'vs-grid' }, groups.map((g) => staffCard(g)));
}

function staffCard(g) {
  const body = h('div', { class: 'vs-drill', hidden: true }, taskList(g.tasks));
  const toggle = h('button', {
    type: 'button', class: 'link-btn',
    onclick: () => { body.hidden = !body.hidden; toggle.textContent = body.hidden ? `Show ${g.tasks.length} →` : 'Hide'; },
  }, `Show ${g.tasks.length} →`);
  return h('article', { class: 'vs-card' },
    h('div', { class: 'vs-head' },
      h('div', {}, h('h3', {}, h('a', { href: `#person/${encodeURIComponent(g.email)}`, class: 'pc-name' }, g.name))),
      toggle),
    h('div', { class: 'vs-tiles' },
      pill(g.overdue, 'overdue', 'red'), pill(g.due_today, 'due today', 'amber'), pill(g.upcoming, 'upcoming', '')),
    body);
}

function pill(n, label, tone) {
  return h('span', { class: `vs-tile${tone ? ' t-' + tone : ''}` }, h('b', {}, String(n)), h('span', {}, label));
}

/* ---------- Flat list (one staff selected, or fallback) ---------- */

function flatList(tasks) {
  if (!tasks.length) return h('p', { class: 'empty' }, 'Nothing needs follow-up for this filter — nice.');
  return taskList(tasks);
}

function taskList(tasks) {
  return h('ul', { class: 'vs-orders' }, tasks.map(taskRow));
}

function taskRow(t) {
  const [label, tone] = STATUS_LABEL[t.status] || ['—', 'gray'];
  const url = safeUrl(t.url);
  return h('li', { class: 'vs-order' },
    h('div', { class: 'vs-order-top' },
      h('b', {}, t.label || t.key), h('span', { class: `pill pill-${tone}` }, label)),
    h('div', { class: 'muted-sm' }, `${t.system} · ${t.task}${t.step != null ? ` (step ${t.step + 1})` : ''}`),
    h('div', { class: 'task-meta' },
      `Planned ${fmt(t.planned)}`,
      t.who.length ? ` · ${t.who.map((w) => w.name).join(', ')}` : ' · Unassigned'),
    url ? h('a', { class: 'task-open', href: url, target: '_blank', rel: 'noopener' }, 'Open row in sheet ↗') : null);
}

function fmt(v) {
  if (!v) return '—';
  return new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}
