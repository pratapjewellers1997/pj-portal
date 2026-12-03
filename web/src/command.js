import { h, safeUrl } from './dom.js';
import { callApi } from './api.js';
import { dateBar, presetRange, tile, loadingBox, ERRORS } from './workdata.js';

// Admin/Owner Command Center (Phase 1B, rebuilt): what to follow up on, by
// whom, with the actual task text — not just counts. Four stacked sections:
// KPI header, hotspots (chase today), by department (expandable), by person
// (expandable). Reads the same snapshot the Work page uses.

const SESSION_ERRORS = ['session_expired', 'no_session', 'not_registered', 'inactive'];
const errText = (e) => ERRORS[e?.message] || (e?.message === 'forbidden'
  ? 'This page is for Admin and Owner only.' : (e?.message === 'busy'
    ? 'The portal is refreshing data. Please try again in a minute.' : 'Could not load the command center.'));

const MEMO_TTL = 10 * 60 * 1000;
const memo = new Map();
const state = { ...presetRange('week'), preset: 'week', sort: 'overdue', openPerson: null, openGroup: null };

export function resetCommand() {
  Object.assign(state, presetRange('week'), { preset: 'week', sort: 'overdue', openPerson: null, openGroup: null });
  memo.clear();
}

export function renderCommand(root, ctx) {
  const body = h('div', { class: 'page-body' }, loadingBox('Loading command center…'));
  root.replaceChildren(
    h('section', { class: 'page-head' },
      h('h1', {}, '\u{1F3AF} Command center'),
      h('p', {}, 'Who to chase, what to say — open tasks across every FMS, checklist and Delegation.'),
      dateBar(state, (next) => { Object.assign(state, next); renderCommand(root, ctx); })),
    body);

  const key = `${state.from}|${state.to}`;
  const cached = memo.get(key);
  const p = (cached && Date.now() - cached.ts < MEMO_TTL) ? cached.p
    : (() => {
        const req = callApi('command', { session: ctx.session, from: state.from, to: state.to })
          .catch((e) => { memo.delete(key); throw e; });
        memo.set(key, { p: req, ts: Date.now() });
        return req;
      })();

  p.then((d) => draw(body, d, ctx, () => renderCommand(root, ctx)))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' },
      h('p', {}, errText(e)),
      SESSION_ERRORS.includes(e?.message)
        ? h('button', { type: 'button', class: 'btn-navy', onclick: ctx.onSignOut }, 'Sign in again')
        : h('button', { type: 'button', class: 'btn-navy', onclick: () => renderCommand(root, ctx) }, 'Try again'))));
}

function draw(body, d, ctx, reload) {
  const t = d.totals;
  const tasksByPerson = indexBy(d.tasks, true);     // email -> [tasks]
  const tasksByGroup  = indexByGroup(d.tasks);      // group -> [tasks]

  body.replaceChildren(
    h('p', { class: 'muted-sm' },
      `${t.activeStaff} active staff · ${t.staffWithOverdue} with something overdue · ${d.tasks.length} open task${d.tasks.length === 1 ? '' : 's'}${d.truncated ? ` (capped at ${d.taskCap} — narrow the date range to see the rest)` : ''} · data as of ${fmt(d.builtAt)}`),
    h('div', { class: 'kpis' },
      tile('Planned', t.planned, '', 'this range'),
      tile('Done', t.done, 'green'),
      tile('Pending', t.pending, t.pending ? 'amber' : ''),
      tile('Overdue', t.overdue, t.overdue ? 'red' : ''),
      tile('Done rate', t.doneRate == null ? '—' : `${t.doneRate}%`,
        t.doneRate == null ? '' : t.doneRate >= 75 ? 'green' : t.doneRate >= 50 ? 'amber' : 'red')),
    // By-person moved to the top (replaced the Hotspots/Chase-today section, per
    // Rohan's call — hotspots were a derived view of the overdue-7+-days subset
    // and the by-person expandable rows cover that same ground with more context).
    staffSection(d.staff, tasksByPerson, reload),
    groupSection(d.groups, tasksByGroup, reload));
}

/* ---------- Index helpers ---------- */

// For "by person": each task with N co-doers lands in N entries.
function indexBy(tasks) {
  const out = {};
  tasks.forEach((t) => {
    (t.who || []).forEach((w) => {
      if (!w.registered) return;
      (out[w.email] = out[w.email] || []).push(t);
    });
  });
  return out;
}

function indexByGroup(tasks) {
  const out = {};
  tasks.forEach((t) => { (out[t.group] = out[t.group] || []).push(t); });
  return out;
}

/* ---------- Department (function group) section ---------- */

function groupSection(groups, tasksByGroup, reload) {
  if (!groups.length) return h('section', { class: 'ca-box' }, h('p', { class: 'empty' }, 'No tasks in this range.'));
  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'By department (function group)'),
    h('p', { class: 'muted-sm' }, 'Click a row to see that group’s open tasks.'),
    h('div', { class: 'ca-table-wrap' },
      h('table', { class: 'ca-table ca-table-click' },
        h('thead', {}, h('tr', {},
          h('th', { scope: 'col' }, 'Group'),
          h('th', { scope: 'col', class: 'num' }, 'Planned'),
          h('th', { scope: 'col', class: 'num' }, 'Done'),
          h('th', { scope: 'col', class: 'num' }, 'Pending'),
          h('th', { scope: 'col', class: 'num' }, 'Overdue'),
          h('th', { scope: 'col', class: 'num' }, 'Done rate'))),
        h('tbody', {}, groups.flatMap((g) => groupRows(g, tasksByGroup[g.group] || [], reload))))));
}

function groupRows(g, groupTasks, reload) {
  const open = state.openGroup === g.group;
  const toggle = () => { state.openGroup = open ? null : g.group; reload(); };
  const main = h('tr', { class: `ca-click ${open ? 'ca-open' : ''}`, onclick: toggle },
    h('td', {}, h('span', { class: 'disclosure' }, open ? '▾' : '▸'), ' ', g.group),
    h('td', { class: 'num' }, String(g.planned)),
    h('td', { class: 'num' }, String(g.done)),
    h('td', { class: 'num' }, String(g.pending)),
    h('td', { class: 'num' }, g.overdue ? h('b', { class: 'num-red' }, String(g.overdue)) : '0'),
    h('td', { class: 'num' }, g.doneRate == null ? '—' : `${g.doneRate}%`));
  if (!open) return [main];
  return [main, h('tr', { class: 'ca-expand' }, h('td', { colspan: '6' },
    groupTasks.length
      ? h('ul', { class: 'ca-task-list' }, groupTasks.map((t) => taskRow(t, { showPerson: true, showFollowup: false })))
      : h('p', { class: 'empty' }, 'No open tasks in this group.')))];
}

/* ---------- By person (expandable) ---------- */

const SORTS = {
  overdue: ['Most overdue', (a, b) => b.overdue - a.overdue || b.planned - a.planned],
  planned: ['Most tasks',   (a, b) => b.planned - a.planned],
  rate:    ['Lowest rate',  (a, b) => (a.doneRate ?? 101) - (b.doneRate ?? 101)],
  name:    ['Name',          (a, b) => (a.name || a.email).localeCompare(b.name || b.email)],
};

function staffSection(staff, tasksByPerson, reload) {
  const sortSel = h('select', { 'aria-label': 'Sort staff', onchange: (e) => { state.sort = e.target.value; reload(); } },
    Object.entries(SORTS).map(([k, [label]]) => h('option', { value: k, selected: state.sort === k ? true : null }, label)));
  const shown = [...staff].sort(SORTS[state.sort][1]);
  return h('section', { class: 'ca-box' },
    h('div', { class: 'ca-row' }, h('h2', { class: 'section-title' }, 'By person'),
      h('label', { class: 'select' }, h('span', {}, 'Sort'), sortSel)),
    h('p', { class: 'muted-sm' }, 'Click a row to see what they actually have open.'),
    h('div', { class: 'ca-table-wrap' },
      h('table', { class: 'ca-table ca-table-click' },
        h('thead', {}, h('tr', {},
          h('th', { scope: 'col' }, 'Name'),
          h('th', { scope: 'col' }, 'Role'),
          h('th', { scope: 'col', class: 'num' }, 'Planned'),
          h('th', { scope: 'col', class: 'num' }, 'Done'),
          h('th', { scope: 'col', class: 'num' }, 'Pending'),
          h('th', { scope: 'col', class: 'num' }, 'Overdue'),
          h('th', { scope: 'col', class: 'num' }, 'Done rate'))),
        h('tbody', {}, shown.length
          ? shown.flatMap((s) => staffRows(s, tasksByPerson[s.email] || [], reload))
          : [h('tr', {}, h('td', { colspan: '7' }, h('p', { class: 'empty' }, 'No one has tasks in this range.')))]))));
}

function staffRows(s, personTasks, reload) {
  const open = state.openPerson === s.email;
  const toggle = () => { state.openPerson = open ? null : s.email; reload(); };
  const main = h('tr', { class: `ca-click ${open ? 'ca-open' : ''}`, onclick: toggle },
    h('td', {}, h('span', { class: 'disclosure' }, open ? '▾' : '▸'), ' ',
      h('b', {}, s.name || s.email),
      s.designation ? h('div', { class: 'muted-sm' }, s.designation) : null),
    h('td', {}, s.role),
    h('td', { class: 'num' }, String(s.planned)),
    h('td', { class: 'num' }, String(s.done)),
    h('td', { class: 'num' }, String(s.pending)),
    h('td', { class: 'num' }, s.overdue ? h('b', { class: 'num-red' }, String(s.overdue)) : '0'),
    h('td', { class: 'num' }, s.doneRate == null ? '—' : `${s.doneRate}%`));
  if (!open) return [main];
  const overdue = personTasks.filter((t) => t.status === 'overdue');
  const pending = personTasks.filter((t) => t.status === 'pending');
  return [main, h('tr', { class: 'ca-expand' }, h('td', { colspan: '7' },
    personTasks.length
      ? h('div', {},
          h('div', { class: 'ca-row' },
            h('a', { href: `#person/${encodeURIComponent(s.email)}`, class: 'btn-navy' }, 'Open person page'),
            h('span', { class: 'muted-sm' }, `${overdue.length} overdue · ${pending.length} pending`)),
          overdue.length ? h('div', {},
            h('h4', { class: 'ca-list-head' }, `Overdue (${overdue.length})`),
            h('ul', { class: 'ca-task-list' }, overdue.map((t) => taskRow(t, { showPerson: false, showFollowup: true, followUpFor: s.name })))) : null,
          pending.length ? h('div', {},
            h('h4', { class: 'ca-list-head' }, `Pending (${pending.length})`),
            h('ul', { class: 'ca-task-list' }, pending.map((t) => taskRow(t, { showPerson: false, showFollowup: false })))) : null)
      : h('p', { class: 'empty' }, 'No open tasks for this person in this range.')))];
}

/* ---------- Shared task row ---------- */

function taskRow(t, opts) {
  opts = opts || {};
  const stale = t.daysOverdue >= 14 ? 'red' : t.daysOverdue >= 7 ? 'amber' : '';
  const ageText = t.status === 'overdue'
    ? (t.daysOverdue === 0 ? 'overdue today' : `${t.daysOverdue} day${t.daysOverdue === 1 ? '' : 's'} overdue`)
    : `due ${fmtDate(t.planned)}`;
  const coDoers = (t.who || []).filter((w) => w.registered);
  const names = coDoers.map((w) => w.name).join(', ') || 'unassigned';
  const openInSheet = t.url ? h('a', { href: safeUrl(t.url), target: '_blank', rel: 'noopener', class: 'ca-task-open', title: 'Open in source sheet' }, '↗') : null;
  const followUp = opts.showFollowup
    ? h('button', { type: 'button', class: 'ca-copy', title: 'Copy follow-up message',
        onclick: (ev) => copyFollowup(ev, t, opts.followUpFor) }, '✎ Copy follow-up')
    : null;

  return h('li', { class: `ca-task ${stale ? `ca-task-${stale}` : ''}` },
    h('div', { class: 'ca-task-main' },
      h('span', { class: 'ca-task-text' }, t.task || t.label || t.key),
      openInSheet),
    // Subject line: who this task is ABOUT (customer / article / order number),
    // not who's doing it. Comes from t.label (the row's own identifier) + the
    // unique key, so a doer can see "Priya Shah · REP-00234" before anything
    // else and know exactly which record they’re opening.
    (t.label || t.key) ? h('div', { class: 'ca-task-subject' },
      t.label ? h('b', {}, t.label) : null,
      t.label && t.key ? h('span', { class: 'muted-sm' }, ` · ${t.key}`) : (t.key ? h('span', { class: 'muted-sm' }, t.key) : null),
      t.stepStatus ? h('span', { class: 'pill pill-gray' }, t.stepStatus) : null) : null,
    detailsLine(t.details),                             // customer type, product, order, vendor, delivery...
    h('div', { class: 'ca-task-meta' },
      h('span', { class: 'ca-task-sys' }, t.system),
      t.step != null ? h('span', { class: 'pill pill-gray' }, `Step ${t.step}`) : null,
      t.rev != null && t.rev > 0 ? h('span', { class: 'pill pill-amber' }, `Revised ${t.rev}×`) : null,
      h('span', { class: `pill pill-${stale || 'amber'}` }, ageText),
      opts.showPerson ? h('span', {}, `→ ${names}`) : (coDoers.length > 1 ? h('span', { class: 'muted-sm' }, `shared with ${coDoers.filter((w) => w.email !== opts.followUpFor).map((w) => w.name).join(', ') || '—'}`) : null),
      followUp));
}

// Pretty-print the attribute bag (data.items[.].a from Work.gs) as a compact
// details line. Shows the handful of fields that actually matter per record:
// customer type, product, order number, vendor, delivery info, enquiry-for,
// kaarigar, delivery type, number of pieces. Keeps labels short and skips
// empty values. The bag's raw keys are all lowercase (parseFms_ sets them).
function detailsLine(a) {
  if (!a) return null;
  const pick = (key, label) => a[key] ? h('span', { class: 'ca-task-detail' },
    h('span', { class: 'ca-task-detail-k' }, `${label}:`),
    h('span', { class: 'ca-task-detail-v' }, ` ${a[key]}`)) : null;
  const parts = [
    pick('enquiry for', 'For'),
    pick('customer type', 'Customer'),
    pick('product name', 'Item'),
    pick('order number', 'Order #'),
    pick('confirmed vendor', 'Vendor'),
    pick('vendor name', 'Vendor'),
    pick('kaarigar name', 'Karigar'),
    pick('handled by', 'Handled by'),
    pick('assign to', 'Assigned'),
    pick('delivery type', 'Delivery'),
    pick('delivery time', 'Promised'),
    pick('extended delivery time', 'Extended'),
    pick('extended date', 'Extended'),
    pick('number of pieces', 'Pieces'),
    pick('via', 'Via'),
  ].filter(Boolean);
  if (!parts.length) return null;
  return h('div', { class: 'ca-task-details' }, parts);
}

function copyFollowup(ev, t, personName) {
  const msg = buildFollowupMessage(t, personName);
  const done = () => {
    const btn = ev.currentTarget; const prev = btn.textContent;
    btn.textContent = '✓ Copied'; btn.disabled = true;
    setTimeout(() => { btn.textContent = prev; btn.disabled = false; }, 1500);
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(msg).then(done).catch(done);
  else done();
}

/**
 * Builds the follow-up message. Includes every piece of context the row
 * actually carries — so the receiver sees the task, which record it’s
 * about (customer + unique key), the system + step, the attribute-bag
 * details (item, order #, vendor, delivery date, etc.), the age and
 * revision count — instead of just "following up on step 2".
 */
function buildFollowupMessage(t, personName) {
  const greeting = personName ? `Hi ${personName},` : '';
  const action = `following up on "${t.task || t.label || t.key}"`;
  const subject = t.label ? ` for ${t.label}${t.key ? ` (${t.key})` : ''}` : (t.key ? ` on ${t.key}` : '');
  const sys = ` in ${t.system}${t.step != null ? `, step ${t.step + 1}` : ''}`;
  const age = t.status === 'overdue'
    ? ` — ${t.daysOverdue === 0 ? 'overdue today' : `${t.daysOverdue} day${t.daysOverdue === 1 ? '' : 's'} overdue`}`
    : ` — due ${fmtDate(t.planned)}`;
  const rev = t.rev && t.rev > 0 ? `, revised ${t.rev}× already` : '';
  const stat = t.stepStatus ? ` (current status: ${t.stepStatus})` : '';
  const detailLine = detailsForMessage(t.details);
  return `${greeting}${greeting ? ' ' : ''}${action}${subject}${sys}${age}${rev}${stat}.${detailLine ? `\n${detailLine}` : ''}\nWhere are we on this?`;
}

function detailsForMessage(a) {
  if (!a) return '';
  const order = ['enquiry for', 'customer type', 'product name', 'order number',
                 'confirmed vendor', 'vendor name', 'kaarigar name', 'handled by',
                 'assign to', 'delivery type', 'delivery time',
                 'extended delivery time', 'extended date', 'number of pieces', 'via'];
  const labels = { 'enquiry for': 'For', 'customer type': 'Customer', 'product name': 'Item',
                   'order number': 'Order #', 'confirmed vendor': 'Vendor', 'vendor name': 'Vendor',
                   'kaarigar name': 'Karigar', 'handled by': 'Handled by', 'assign to': 'Assigned',
                   'delivery type': 'Delivery', 'delivery time': 'Promised',
                   'extended delivery time': 'Extended', 'extended date': 'Extended',
                   'number of pieces': 'Pieces', 'via': 'Via' };
  const parts = order.filter((k) => a[k]).map((k) => `${labels[k]}: ${a[k]}`);
  return parts.length ? `Details — ${parts.join(' · ')}` : '';
}

function fmt(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}

function fmtDate(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
}
