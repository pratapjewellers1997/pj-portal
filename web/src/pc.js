import { h, safeUrl } from './dom.js';
import { callApi } from './api.js';
import { dateBar, presetRange, tile, loadingBox, ERRORS } from './workdata.js';

// PC (Process Coordinator) dashboard (Phase 2, rebuilt): a daily follow-up
// tool. Age buckets (>7d / 3-7d / 1-2d / today / upcoming), grouped by
// person inside each bucket, per-task "Mark contacted" that sticks for the
// day in localStorage so you don't chase the same thing twice, copy-ready
// follow-up messages, and a progress counter at the top ("chased 8 of 23
// overdue today"). Backend (PC.gs) already returns task text, system,
// step, who and source URL — this is a frontend-only rebuild around the
// workflow, not a data change.

const SESSION_ERRORS = ['session_expired', 'no_session', 'not_registered', 'inactive'];
const errText = (e) => ERRORS[e?.message] || (e?.message === 'forbidden'
  ? 'This page is for PC, Admin and Owner.' : (e?.message === 'busy'
    ? 'The portal is refreshing data. Please try again in a minute.' : 'Could not load the PC dashboard.'));

const MEMO_TTL = 10 * 60 * 1000;
const memo = new Map();
const DAY_MS = 24 * 60 * 60 * 1000;

const state = {
  ...presetRange('week'), preset: 'week',
  person: '', source: '', q: '',
  hideContacted: false,
  openBuckets: new Set(['hot', 'overdue', 'recent', 'today']), // "upcoming" collapsed by default
};

export function resetPc() {
  Object.assign(state, presetRange('week'), {
    preset: 'week', person: '', source: '', q: '', hideContacted: false,
    openBuckets: new Set(['hot', 'overdue', 'recent', 'today']),
  });
  memo.clear();
}

export function renderPc(root, ctx) {
  const body = h('div', { class: 'page-body' }, loadingBox('Loading the PC dashboard…'));
  root.replaceChildren(
    h('section', { class: 'page-head' },
      h('h1', {}, '\u{1F4CB} PC dashboard'),
      h('p', {}, 'Daily follow-up — chase the oldest first, mark contacted so you don’t repeat.'),
      dateBar(state, (next) => { Object.assign(state, next); renderPc(root, ctx); })),
    body);

  const key = `${state.from}|${state.to}`;
  const cached = memo.get(key);
  const p = (cached && Date.now() - cached.ts < MEMO_TTL) ? cached.p
    : (() => {
        const req = callApi('pcDashboard', { session: ctx.session, from: state.from, to: state.to })
          .catch((e) => { memo.delete(key); throw e; });
        memo.set(key, { p: req, ts: Date.now() });
        return req;
      })();

  p.then((d) => draw(body, d, ctx, () => renderPc(root, ctx)))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' },
      h('p', {}, errText(e)),
      SESSION_ERRORS.includes(e?.message)
        ? h('button', { type: 'button', class: 'btn-navy', onclick: ctx.onSignOut }, 'Sign in again')
        : h('button', { type: 'button', class: 'btn-navy', onclick: () => renderPc(root, ctx) }, 'Try again'))));
}

/* ---------- Contacted state (local to this browser, per calendar day) ---------- */

const todayKey = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD in IST
const contactedStorageKey = () => `pc_contacted_${todayKey()}`;
function loadContacted() {
  try { return new Set(JSON.parse(localStorage.getItem(contactedStorageKey()) || '[]')); }
  catch { return new Set(); }
}
function saveContacted(set) {
  try { localStorage.setItem(contactedStorageKey(), JSON.stringify([...set])); } catch {}
}
// A task's stable per-day id: sys + source + key + step (step distinguishes multi-step FMS rows)
const taskId = (t) => `${t.sys}|${t.source}|${t.key}|${t.step ?? ''}`;

/* ---------- Draw ---------- */

function draw(body, d, ctx, reload) {
  const now = Date.now();
  const contacted = loadContacted();

  // Enrich each task with daysOverdue + a derived bucket.
  const enriched = d.tasks.map((t) => {
    const days = t.status === 'overdue' ? Math.floor((now - t.planned) / DAY_MS) : 0;
    let bucket;
    if (t.status === 'overdue') bucket = days >= 7 ? 'hot' : days >= 3 ? 'overdue' : 'recent';
    else if (t.status === 'due_today') bucket = 'today';
    else bucket = 'upcoming';
    return { ...t, daysOverdue: days, bucket, id: taskId(t) };
  });

  // Filter bar inputs
  const personSel = h('select', { 'aria-label': 'Staff member', onchange: (e) => { state.person = e.target.value; drawList(); } },
    h('option', { value: '' }, 'Everyone'),
    d.people.map((p) => h('option', { value: p.email, selected: state.person === p.email ? true : null }, p.name)));
  const sourceSel = h('select', { 'aria-label': 'Source', onchange: (e) => { state.source = e.target.value; drawList(); } },
    h('option', { value: '' }, 'All sources'),
    d.sources.map((src) => h('option', { value: src, selected: state.source === src ? true : null }, src)));
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Find in task text…', 'aria-label': 'Find in task text',
    value: state.q, oninput: (e) => { state.q = e.target.value.trim().toLowerCase(); drawList(); } });
  const hideToggle = h('button', { type: 'button', class: `chip${state.hideContacted ? ' on' : ''}`, 'aria-pressed': String(state.hideContacted),
    onclick: () => { state.hideContacted = !state.hideContacted; drawList(); } },
    state.hideContacted ? '✓ Hiding contacted' : 'Hide contacted');

  const buckets = h('div', {});

  function drawList() {
    const filtered = enriched.filter((t) =>
      (!state.person || t.who.some((w) => w.email === state.person)) &&
      (!state.source || t.system === state.source) &&
      (!state.q || `${t.task} ${t.label} ${t.system} ${t.who.map((w) => w.name).join(' ')}`.toLowerCase().includes(state.q)) &&
      (!state.hideContacted || !contacted.has(t.id)));

    // Follow-up progress (overdue only) — shows "chased X of Y" as a subheader.
    const overdueAll = enriched.filter((t) => t.status === 'overdue' && (!state.person || t.who.some((w) => w.email === state.person)));
    const chased = overdueAll.filter((t) => contacted.has(t.id)).length;

    const groups = bucketize(filtered);
    buckets.replaceChildren(
      h('p', { class: 'pc-progress' },
        h('b', {}, `${chased} / ${overdueAll.length}`), ` overdue items marked contacted today`,
        chased ? h('button', { type: 'button', class: 'link-btn', onclick: () => { contacted.clear(); saveContacted(contacted); drawList(); } }, ' · Reset for today') : null),
      ...BUCKET_DEFS.map(([id, label, emoji, tone]) => bucketSection(id, label, emoji, tone, groups[id] || [], contacted, drawList)));
  }

  body.replaceChildren(
    h('div', { class: 'ca-grid pc-filters' },
      h('label', { class: 'select' }, h('span', {}, 'Staff member'), personSel),
      h('label', { class: 'select' }, h('span', {}, 'Source'), sourceSel),
      search),
    h('div', { class: 'chip-row' }, hideToggle),
    h('p', { class: 'muted-sm' }, `Data as of ${fmt(d.builtAt)}`),
    h('div', { class: 'kpis' },
      tile('Total', d.summary.total, '', 'this range'),
      tile('Overdue', d.summary.overdue, d.summary.overdue ? 'red' : ''),
      tile('Due today', d.summary.dueToday, d.summary.dueToday ? 'amber' : ''),
      tile('Upcoming', d.summary.upcoming),
      tile('Completion', d.summary.completionRate == null ? '—' : `${d.summary.completionRate}%`,
        d.summary.completionRate == null ? '' : d.summary.completionRate >= 75 ? 'green' : d.summary.completionRate >= 50 ? 'amber' : 'red')),
    buckets);
  drawList();
}

/* ---------- Bucket layout ---------- */

const BUCKET_DEFS = [
  ['hot',      'Overdue 7+ days',  '\u{1F525}', 'red'],
  ['overdue',  'Overdue 3-6 days', '⚠',    'amber'],
  ['recent',   'Overdue 1-2 days', '\u{1F4CD}', 'amber'],
  ['today',    'Due today',        '⏰',    'amber'],
  ['upcoming', 'Upcoming',         '\u{1F4C5}', 'gray'],
];

function bucketize(tasks) {
  const out = { hot: [], overdue: [], recent: [], today: [], upcoming: [] };
  tasks.forEach((t) => out[t.bucket].push(t));
  Object.values(out).forEach((arr) => arr.sort((a, b) => a.planned - b.planned));
  return out;
}

function bucketSection(id, label, emoji, tone, tasks, contacted, redraw) {
  const open = state.openBuckets.has(id);
  const toggle = () => { if (open) state.openBuckets.delete(id); else state.openBuckets.add(id); redraw(); };
  const head = h('div', { class: `pc-bucket-head pc-bucket-${tone}${open ? ' open' : ''}`, onclick: toggle },
    h('span', { class: 'disclosure' }, open ? '▾' : '▸'),
    h('span', { class: 'pc-bucket-label' }, `${emoji} ${label}`),
    h('span', { class: `pill pill-${tasks.length ? tone : 'gray'}` }, String(tasks.length)));
  if (!open) return h('section', { class: 'pc-bucket' }, head);
  if (!tasks.length) return h('section', { class: 'pc-bucket' }, head,
    h('p', { class: 'empty' }, 'Nothing in this bucket — keep it that way.'));

  // Group within the bucket by person. A task shared by 3 people shows under all 3.
  const byEmail = new Map();
  tasks.forEach((t) => (t.who.length ? t.who : [{ email: '__unassigned__', name: 'Unassigned' }]).forEach((w) => {
    const g = byEmail.get(w.email) || { email: w.email, name: w.name, tasks: [] };
    g.tasks.push(t); byEmail.set(w.email, g);
  }));
  const groups = [...byEmail.values()].sort((a, b) => b.tasks.length - a.tasks.length);

  return h('section', { class: 'pc-bucket' }, head,
    h('div', { class: 'pc-bucket-body' }, groups.map((g) => personBlock(g, contacted, redraw))));
}

function personBlock(g, contacted, redraw) {
  const un = g.email === '__unassigned__';
  return h('div', { class: 'pc-person' },
    h('div', { class: 'pc-person-head' },
      un ? h('b', { class: 'muted-sm' }, g.name)
         : h('a', { href: `#person/${encodeURIComponent(g.email)}`, class: 'pc-name' }, g.name),
      h('span', { class: 'muted-sm' }, `${g.tasks.length} task${g.tasks.length === 1 ? '' : 's'}`)),
    h('ul', { class: 'pc-task-list' }, g.tasks.map((t) => taskRow(t, g.name, contacted, redraw))));
}

function taskRow(t, personName, contacted, redraw) {
  const done = contacted.has(t.id);
  const ageText = t.status === 'overdue'
    ? (t.daysOverdue === 0 ? 'overdue today' : `${t.daysOverdue} day${t.daysOverdue === 1 ? '' : 's'} overdue`)
    : t.status === 'due_today' ? 'due today' : `due ${fmtDate(t.planned)}`;
  const co = t.who.filter((w) => w.name !== personName).map((w) => w.name).join(', ');
  const url = safeUrl(t.url);

  const contactBtn = h('button', {
    type: 'button', class: `pc-mark${done ? ' done' : ''}`,
    'aria-pressed': String(done),
    onclick: () => {
      if (done) contacted.delete(t.id); else contacted.add(t.id);
      saveContacted(contacted); redraw();
    },
  }, done ? '✓ Contacted' : 'Mark contacted');

  const copyBtn = h('button', { type: 'button', class: 'ca-copy', title: 'Copy follow-up message',
    onclick: (ev) => copyFollowup(ev, t, personName) }, '✎ Copy follow-up');

  return h('li', { class: `pc-task${done ? ' pc-task-done' : ''}` },
    h('div', { class: 'pc-task-main' },
      h('span', { class: 'pc-task-text' }, t.task || t.label || t.key),
      url ? h('a', { class: 'ca-task-open', href: url, target: '_blank', rel: 'noopener', title: 'Open in source sheet' }, '↗') : null),
    // Subject row: who/what this task is about (customer name/article + unique key).
    (t.label || t.key) ? h('div', { class: 'ca-task-subject' },
      t.label ? h('b', {}, t.label) : null,
      t.label && t.key ? h('span', { class: 'muted-sm' }, ` · ${t.key}`) : (t.key ? h('span', { class: 'muted-sm' }, t.key) : null),
      t.stepStatus ? h('span', { class: 'pill pill-gray' }, t.stepStatus) : null) : null,
    detailsLine(t.details),
    h('div', { class: 'pc-task-meta' },
      h('span', { class: 'ca-task-sys' }, t.system),
      t.step != null ? h('span', { class: 'pill pill-gray' }, `Step ${t.step + 1}`) : null,
      t.freq ? h('span', { class: 'pill pill-gray' }, t.freq) : null,
      h('span', { class: 'muted-sm' }, ageText),
      co ? h('span', { class: 'muted-sm' }, `shared with ${co}`) : null),
    h('div', { class: 'pc-task-actions' }, contactBtn, copyBtn));
}

function detailsLine(a) {
  if (!a) return null;
  const pick = (key, label) => a[key] ? h('span', { class: 'ca-task-detail' },
    h('span', { class: 'ca-task-detail-k' }, `${label}:`),
    h('span', { class: 'ca-task-detail-v' }, ` ${a[key]}`)) : null;
  const parts = [
    pick('enquiry for', 'For'), pick('customer type', 'Customer'),
    pick('product name', 'Item'), pick('order number', 'Order #'),
    pick('confirmed vendor', 'Vendor'), pick('vendor name', 'Vendor'),
    pick('kaarigar name', 'Karigar'), pick('handled by', 'Handled by'),
    pick('assign to', 'Assigned'), pick('delivery type', 'Delivery'),
    pick('delivery time', 'Promised'), pick('extended delivery time', 'Extended'),
    pick('extended date', 'Extended'), pick('number of pieces', 'Pieces'),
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

// Builds a complete follow-up message with every piece of context on the
// row — subject, system+step, age, revision count, status, and all the
// attribute-bag details (item/customer/vendor/order/delivery). Mirrors
// command.js so Command and PC produce identical messages.
function buildFollowupMessage(t, personName) {
  const useName = personName && personName !== 'Unassigned';
  const greeting = useName ? `Hi ${personName}, ` : '';
  const action = `following up on "${t.task || t.label || t.key}"`;
  const subject = t.label ? ` for ${t.label}${t.key ? ` (${t.key})` : ''}` : (t.key ? ` on ${t.key}` : '');
  const sys = ` in ${t.system}${t.step != null ? `, step ${t.step + 1}` : ''}`;
  const age = t.status === 'overdue'
    ? ` — ${t.daysOverdue === 0 ? 'overdue today' : `${t.daysOverdue} day${t.daysOverdue === 1 ? '' : 's'} overdue`}`
    : t.status === 'due_today' ? ' — due today' : ` — due ${fmtDate(t.planned)}`;
  const rev = t.rev && t.rev > 0 ? `, revised ${t.rev}× already` : '';
  const stat = t.stepStatus ? ` (current status: ${t.stepStatus})` : '';
  const detailLine = detailsForMessage(t.details);
  return `${greeting}${action}${subject}${sys}${age}${rev}${stat}.${detailLine ? `\n${detailLine}` : ''}\nWhere are we on this?`;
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

function fmt(v) {
  if (!v) return '—';
  return new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}
function fmtDate(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
}
