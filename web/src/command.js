import { h } from './dom.js';
import { callApi } from './api.js';
import { dateBar, presetRange, tile, loadingBox, ERRORS } from './workdata.js';

// Admin/Owner Command Center (Phase 1B): organisation-wide task health —
// who is active, their task counts (planned/done/pending/overdue) across
// every FMS, checklist and the Delegation Sheet, and the same rolled up by
// "Function group" (the Registry's nearest thing to a department). Reads
// the same snapshot the Work page uses; adds no new data source.

const SESSION_ERRORS = ['session_expired', 'no_session', 'not_registered', 'inactive'];
const errText = (e) => ERRORS[e?.message] || (e?.message === 'forbidden'
  ? 'This page is for Admin and Owner only.' : (e?.message === 'busy'
    ? 'The portal is refreshing data. Please try again in a minute.' : 'Could not load the command center.'));

const MEMO_TTL = 10 * 60 * 1000;
const memo = new Map();
const state = { ...presetRange('week'), preset: 'week', sort: 'overdue' };

export function resetCommand() { Object.assign(state, presetRange('week'), { preset: 'week', sort: 'overdue' }); memo.clear(); }

export function renderCommand(root, ctx) {
  const body = h('div', { class: 'page-body' }, loadingBox('Loading command center…'));
  root.replaceChildren(
    h('section', { class: 'page-head' },
      h('h1', {}, '\u{1F3AF} Command center'),
      h('p', {}, 'Organisation-wide task health — planned, done, pending and overdue, by person and by function group.'),
      dateBar(state, (next) => { Object.assign(state, next); renderCommand(root, ctx); })),
    body);

  const key = `${state.from}|${state.to}`;
  const cached = memo.get(key);
  const p = (cached && Date.now() - cached.ts < MEMO_TTL) ? cached.p
    : (() => { const req = callApi('command', { session: ctx.session, from: state.from, to: state.to }).catch((e) => { memo.delete(key); throw e; }); memo.set(key, { p: req, ts: Date.now() }); return req; })();

  p.then((d) => draw(body, d, ctx, () => renderCommand(root, ctx)))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' },
      h('p', {}, errText(e)),
      SESSION_ERRORS.includes(e?.message)
        ? h('button', { type: 'button', class: 'btn-navy', onclick: ctx.onSignOut }, 'Sign in again')
        : h('button', { type: 'button', class: 'btn-navy', onclick: () => renderCommand(root, ctx) }, 'Try again'))));
}

function draw(body, d, ctx, reload) {
  const t = d.totals;
  body.replaceChildren(
    h('p', { class: 'muted-sm' }, `${t.activeStaff} active staff · ${t.staffWithOverdue} with something overdue · data as of ${fmt(d.builtAt)}`),
    h('div', { class: 'kpis' },
      tile('Planned', t.planned, '', 'this range'),
      tile('Done', t.done, 'green'),
      tile('Pending', t.pending, t.pending ? 'amber' : ''),
      tile('Overdue', t.overdue, t.overdue ? 'red' : ''),
      tile('Done rate', t.doneRate == null ? '—' : `${t.doneRate}%`, t.doneRate == null ? '' : t.doneRate >= 75 ? 'green' : t.doneRate >= 50 ? 'amber' : 'red')),
    groupSection(d.groups),
    staffSection(d.staff, reload));
}

/* ---------- Department (function group) roll-up ---------- */

function groupSection(groups) {
  if (!groups.length) return h('section', { class: 'ca-box' }, h('p', { class: 'empty' }, 'No tasks in this range.'));
  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'By department (function group)'),
    h('div', { class: 'ca-table-wrap' },
      h('table', { class: 'ca-table' },
        h('thead', {}, h('tr', {},
          h('th', { scope: 'col' }, 'Group'), h('th', { scope: 'col' }, 'Planned'), h('th', { scope: 'col' }, 'Done'),
          h('th', { scope: 'col' }, 'Pending'), h('th', { scope: 'col' }, 'Overdue'), h('th', { scope: 'col' }, 'Done rate'))),
        h('tbody', {}, groups.map((g) => h('tr', {},
          h('td', {}, g.group), h('td', {}, String(g.planned)), h('td', {}, String(g.done)),
          h('td', {}, String(g.pending)),
          h('td', {}, g.overdue ? h('b', { class: 'num-red' }, String(g.overdue)) : '0'),
          h('td', {}, g.doneRate == null ? '—' : `${g.doneRate}%`)))))));
}

/* ---------- Per-staff drill-down ---------- */

const SORTS = {
  overdue: ['Most overdue', (a, b) => b.overdue - a.overdue || b.planned - a.planned],
  planned: ['Most tasks', (a, b) => b.planned - a.planned],
  rate: ['Lowest done rate', (a, b) => (a.doneRate ?? 101) - (b.doneRate ?? 101)],
  name: ['Name', (a, b) => (a.name || a.email).localeCompare(b.name || b.email)],
};

function staffSection(staff, reload) {
  const sortSel = h('select', { 'aria-label': 'Sort staff', onchange: (e) => { state.sort = e.target.value; reload(); } },
    Object.entries(SORTS).map(([k, [label]]) => h('option', { value: k, selected: state.sort === k ? true : null }, label)));
  const shown = [...staff].sort(SORTS[state.sort][1]);
  return h('section', { class: 'ca-box' },
    h('div', { class: 'ca-row' }, h('h2', { class: 'section-title' }, 'By person'),
      h('label', { class: 'select' }, h('span', {}, 'Sort'), sortSel)),
    h('div', { class: 'ca-table-wrap' },
      h('table', { class: 'ca-table' },
        h('thead', {}, h('tr', {},
          h('th', { scope: 'col' }, 'Name'), h('th', { scope: 'col' }, 'Role'), h('th', { scope: 'col' }, 'Planned'),
          h('th', { scope: 'col' }, 'Done'), h('th', { scope: 'col' }, 'Pending'), h('th', { scope: 'col' }, 'Overdue'),
          h('th', { scope: 'col' }, 'Done rate'))),
        h('tbody', {}, shown.length ? shown.map(staffRow) : [h('tr', {}, h('td', { colspan: '7' }, h('p', { class: 'empty' }, 'No one has tasks in this range.')))]))));
}

function staffRow(s) {
  return h('tr', {},
    h('td', {}, h('a', { href: `#person/${encodeURIComponent(s.email)}`, class: 'pc-name' }, s.name || s.email),
      s.designation ? h('div', { class: 'muted-sm' }, s.designation) : null),
    h('td', {}, s.role),
    h('td', {}, String(s.planned)),
    h('td', {}, String(s.done)),
    h('td', {}, String(s.pending)),
    h('td', {}, s.overdue ? h('b', { class: 'num-red' }, String(s.overdue)) : '0'),
    h('td', {}, s.doneRate == null ? '—' : `${s.doneRate}%`));
}

function fmt(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}
