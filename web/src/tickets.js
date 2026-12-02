import { h } from './dom.js';
import { callApi } from './api.js';
import { loadingBox, ERRORS } from './workdata.js';

// Tickets (Phase 3B): replaces chat. A list everyone can raise a ticket
// from, filterable by status/priority/assignee/department; PC/Manager/
// Admin/Owner can see and manage every ticket, everyone else only their
// own (created or assigned to them). Detail view at #tickets/<id>.

const SESSION_ERRORS = ['session_expired', 'no_session', 'not_registered', 'inactive'];
const errText = (e) => ERRORS[e?.message] || ({
  missing_fields: 'Please fill in the subject.',
  not_registered_person: 'That person is not an active portal user.',
  forbidden: 'You cannot do that on this ticket.',
  not_found: 'That ticket was not found — it may have been archived.',
}[e?.message]) || 'Something went wrong. Please try again.';

const PRIORITY_TONE = { Low: '', Medium: '', High: 'amber', Urgent: 'red' };
const STATUS_TONE = { Open: 'amber', 'In Progress': '', Resolved: 'green', Closed: 'gray' };

const MEMO_TTL = 5 * 60 * 1000;
let memo = null; // { p, ts }
const state = { status: 'all', priority: 'all', assignedTo: '', department: '', q: '', showNew: false };

export function resetTickets() { memo = null; Object.assign(state, { status: 'all', priority: 'all', assignedTo: '', department: '', q: '', showNew: false }); }

/* ---------- Header button with unread badge (Phase 3C) ---------- */

export function ticketsButton(ctx) {
  const badge = h('span', { class: 'tix-badge', hidden: true });
  const btn = h('a', { href: '#tickets', class: 'top-search top-tix', 'aria-label': 'Tickets', title: 'Tickets' }, '\u{1F3AB}', badge);
  callApi('unreadTickets', { session: ctx.session }).then((d) => {
    if (!d.unread) return;
    badge.hidden = false;
    badge.textContent = d.unread > 9 ? '9+' : String(d.unread);
    btn.setAttribute('aria-label', `Tickets, ${d.unread} unread`);
  }).catch(() => {});
  return btn;
}

function fetchTickets(ctx, force) {
  if (!force && memo && Date.now() - memo.ts < MEMO_TTL) return memo.p;
  const p = callApi('getTickets', { session: ctx.session }).catch((e) => { memo = null; throw e; });
  memo = { p, ts: Date.now() };
  return p;
}

export function renderTickets(root, ctx, ticketId) {
  callApi('markTicketsSeen', { session: ctx.session }).catch(() => {}); // clears the header badge
  if (ticketId) { renderDetail(root, ctx, ticketId); return; }
  const body = h('div', { class: 'page-body' }, loadingBox('Loading tickets…'));
  root.replaceChildren(
    h('section', { class: 'page-head' },
      h('h1', {}, '\u{1F3AB} Tickets'),
      h('p', {}, 'Raise a ticket for IT, HR, Admin, Stock or Operations and track it through to resolved.')),
    body);
  fetchTickets(ctx).then((d) => drawList(body, d, ctx))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' },
      h('p', {}, errText(e)),
      SESSION_ERRORS.includes(e?.message)
        ? h('button', { type: 'button', class: 'btn-navy', onclick: ctx.onSignOut }, 'Sign in again')
        : h('button', { type: 'button', class: 'btn-navy', onclick: () => renderTickets(root, ctx) }, 'Try again'))));
}

/* ---------- List + filters + new-ticket form ---------- */

function drawList(body, d, ctx) {
  const newBtn = h('button', { type: 'button', class: 'btn-navy-solid', onclick: () => { state.showNew = !state.showNew; drawList(body, d, ctx); } },
    state.showNew ? 'Cancel' : '+ Raise a ticket');
  const list = h('div', {});

  const statusSel = select('Status', [['all', 'All'], ...d.statuses.map((s) => [s, s])], state.status, (v) => { state.status = v; drawFiltered(); });
  const prioritySel = select('Priority', [['all', 'All'], ...d.priorities.map((p) => [p, p])], state.priority, (v) => { state.priority = v; drawFiltered(); });
  const deptSel = select('Department', [['', 'All'], ...d.departments.map((x) => [x, x])], state.department, (v) => { state.department = v; drawFiltered(); });
  const assigneeSel = d.canManage
    ? select('Assigned to', [['', 'Anyone'], ['__unassigned__', 'Unassigned'], ...d.people.map((p) => [p.email, p.name])], state.assignedTo, (v) => { state.assignedTo = v; drawFiltered(); })
    : null;
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Find a ticket…', 'aria-label': 'Find a ticket', value: state.q,
    oninput: (e) => { state.q = e.target.value.trim().toLowerCase(); drawFiltered(); } });

  function drawFiltered() {
    const shown = d.tickets.filter((t) =>
      (state.status === 'all' || t.status === state.status) &&
      (state.priority === 'all' || t.priority === state.priority) &&
      (!state.department || t.department === state.department) &&
      (!state.assignedTo || (state.assignedTo === '__unassigned__' ? !t.assignedTo : t.assignedTo === state.assignedTo)) &&
      (!state.q || `${t.id} ${t.subject} ${t.createdByName}`.toLowerCase().includes(state.q)));
    list.replaceChildren(shown.length ? h('ul', { class: 'gs-list' }, shown.map(ticketRow))
      : h('p', { class: 'empty' }, 'No tickets match this filter.'));
  }

  const parts = [h('div', { class: 'ca-row' }, newBtn)];
  if (state.showNew) parts.push(newTicketForm(d, ctx, body));
  parts.push(
    h('div', { class: 'ca-grid' }, search, statusSel, prioritySel, deptSel, assigneeSel),
    list);
  body.replaceChildren(...parts.filter(Boolean));
  drawFiltered();
}

function select(label, options, value, onChange) {
  const sel = h('select', { 'aria-label': label, onchange: (e) => onChange(e.target.value) },
    options.map(([v, text]) => h('option', { value: v, selected: v === value ? true : null }, text)));
  return h('label', { class: 'select' }, h('span', {}, label), sel);
}

const OTHER = '__other__';

function newTicketForm(d, ctx, body) {
  const suggestions = d.subjectSuggestions || {};
  const prioritySel = h('select', { 'aria-label': 'Priority' }, d.priorities.map((p) => h('option', { value: p, selected: p === 'Medium' ? true : null }, p)));
  const deptSel = h('select', { 'aria-label': 'Department' }, d.departments.map((x) => h('option', { value: x }, x)));
  const description = h('textarea', { placeholder: 'Describe the issue — what happened, when, what you’ve tried…', 'aria-label': 'Description', rows: '3', maxlength: '2000' });
  const msg = h('span', { class: 'muted-sm', role: 'status' });

  // Subject is category-driven: picking a category rebuilds the subject list.
  // "Other" at the bottom reveals the free-text input (also the fallback for
  // categories that have no suggestions).
  const categorySel = h('select', { 'aria-label': 'Category', onchange: () => rebuildSubject() }, d.categories.map((c) => h('option', { value: c }, c)));
  const subjectSel = h('select', { 'aria-label': 'Subject', onchange: () => toggleOther() });
  const customSubject = h('input', { type: 'text', placeholder: 'Type your subject…', 'aria-label': 'Subject (other)', maxlength: '150', hidden: true });

  function rebuildSubject() {
    const list = suggestions[categorySel.value] || [];
    subjectSel.replaceChildren(
      h('option', { value: '', disabled: true, selected: true }, 'Choose a subject…'),
      ...list.map((s) => h('option', { value: s }, s)),
      h('option', { value: OTHER }, list.length ? '— Other (type your own)' : 'Type your own subject…'));
    customSubject.hidden = true;
    customSubject.value = '';
  }
  function toggleOther() {
    customSubject.hidden = subjectSel.value !== OTHER;
    if (!customSubject.hidden) customSubject.focus();
  }
  rebuildSubject(); // seed on first paint

  const submit = h('button', {
    type: 'button', class: 'btn-navy-solid',
    onclick: async () => {
      const subject = subjectSel.value === OTHER ? customSubject.value.trim() : subjectSel.value;
      if (!subject) { msg.textContent = subjectSel.value === OTHER ? 'Please type your subject.' : 'Please choose a subject.'; return; }
      submit.disabled = true; msg.textContent = 'Raising ticket…';
      try {
        await callApi('createTicket', {
          session: ctx.session, subject: subject, description: description.value,
          priority: prioritySel.value, category: categorySel.value, department: deptSel.value,
        });
        state.showNew = false;
        fetchTickets(ctx, true).then((d2) => drawList(body, d2, ctx));
      } catch (e) { msg.textContent = errText(e); submit.disabled = false; }
    },
  }, 'Submit');

  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'New ticket'),
    h('div', { class: 'ca-grid' },
      h('label', { class: 'select' }, h('span', {}, 'Category'), categorySel),
      h('label', { class: 'select' }, h('span', {}, 'Priority'), prioritySel),
      h('label', { class: 'select' }, h('span', {}, 'Department'), deptSel)),
    h('label', { class: 'select' }, h('span', {}, 'Subject'), subjectSel),
    customSubject,
    h('label', { class: 'select' }, h('span', {}, 'Description'), description),
    h('div', { class: 'ca-row' }, submit, msg));
}

function ticketRow(t) {
  return h('li', {},
    h('a', { href: `#tickets/${encodeURIComponent(t.id)}`, class: 'gs-row' },
      h('span', { class: 'gs-main' },
        h('b', {}, `${t.id} · ${t.subject}`),
        h('span', { class: 'muted-sm' },
          `${t.createdByName} · ${fmt(t.createdAt)}${t.assignedToName ? ` · → ${t.assignedToName}` : ' · Unassigned'}`)),
      h('span', { class: 'ca-row' },
        pill(t.priority, PRIORITY_TONE[t.priority]), pill(t.status, STATUS_TONE[t.status]),
        h('span', { class: 'chev', 'aria-hidden': 'true' }, '›'))));
}

function pill(label, tone) { return h('span', { class: `pill pill-${tone || 'gray'}` }, label); }

/* ---------- Detail view ---------- */

function renderDetail(root, ctx, id) {
  const body = h('div', { class: 'page-body' }, loadingBox('Loading ticket…'));
  root.replaceChildren(
    h('section', { class: 'page-head' }, h('a', { href: '#tickets', class: 'vs-link' }, '← Tickets'), h('h1', {}, id)),
    body);
  callApi('getTicket', { session: ctx.session, id }).then((d) => drawDetail(body, d, ctx, id))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' }, h('p', {}, errText(e)))));
}

function drawDetail(body, d, ctx, id) {
  const t = d.ticket;
  const reload = () => { memo = null; renderDetail(document.querySelector('.view'), ctx, id); };
  const msg = h('span', { class: 'muted-sm', role: 'status' });

  const parts = [
    h('section', { class: 'ca-box' },
      h('div', { class: 'ca-row' }, h('h2', { class: 'section-title' }, t.subject),
        pill(t.priority, PRIORITY_TONE[t.priority]), pill(t.status, STATUS_TONE[t.status])),
      h('p', {}, t.description || h('span', { class: 'muted-sm' }, 'No description.')),
      h('p', { class: 'muted-sm' },
        `Raised by ${t.createdByName} on ${fmt(t.createdAt)} · ${t.department} · ${t.category}`),
      h('p', { class: 'muted-sm' },
        `Assigned to ${t.assignedToName || 'nobody yet'} · Last updated ${fmt(t.updatedAt)}`,
        t.resolvedAt ? ` · Resolved ${fmt(t.resolvedAt)}` : ''),
      t.resolutionNotes ? h('p', {}, h('b', {}, 'Resolution: '), t.resolutionNotes) : null),
  ];

  if (d.canManage) {
    const assigneeSel = h('select', { 'aria-label': 'Assign to' },
      h('option', { value: '' }, 'Choose…'),
      d.people.map((p) => h('option', { value: p.email, selected: p.email === t.assignedTo ? true : null }, p.name)));
    const assignBtn = h('button', {
      type: 'button', class: 'btn-navy',
      onclick: async () => {
        if (!assigneeSel.value) return;
        assignBtn.disabled = true;
        try { await callApi('assignTicket', { session: ctx.session, id, assignedTo: assigneeSel.value }); reload(); }
        catch (e) { msg.textContent = errText(e); assignBtn.disabled = false; }
      },
    }, 'Assign');
    parts.push(h('section', { class: 'ca-box' }, h('h2', { class: 'section-title' }, 'Assign'),
      h('div', { class: 'ca-row' }, assigneeSel, assignBtn)));
  }

  const canResolve = d.canManage || ctx.user.emails?.includes(t.assignedTo) || ctx.user.email === t.assignedTo;
  if (canResolve && t.status !== 'Resolved' && t.status !== 'Closed') {
    const notes = h('textarea', { placeholder: 'Resolution notes…', rows: '2', 'aria-label': 'Resolution notes' });
    const resolveBtn = h('button', {
      type: 'button', class: 'btn-navy-solid',
      onclick: async () => {
        resolveBtn.disabled = true;
        try { await callApi('resolveTicket', { session: ctx.session, id, resolutionNotes: notes.value }); reload(); }
        catch (e) { msg.textContent = errText(e); resolveBtn.disabled = false; }
      },
    }, 'Mark resolved');
    parts.push(h('section', { class: 'ca-box' }, h('h2', { class: 'section-title' }, 'Resolve'), notes,
      h('div', { class: 'ca-row' }, resolveBtn)));
  }

  const canClose = d.canManage || ctx.user.email === t.assignedTo || ctx.user.email === t.createdBy;
  if (canClose && t.status !== 'Closed') {
    const closeBtn = h('button', {
      type: 'button', class: 'ca-danger',
      onclick: async () => {
        closeBtn.disabled = true;
        try { await callApi('closeTicket', { session: ctx.session, id }); reload(); }
        catch (e) { msg.textContent = errText(e); closeBtn.disabled = false; }
      },
    }, 'Close ticket');
    parts.push(h('div', { class: 'ca-row' }, closeBtn, msg));
  } else {
    parts.push(msg);
  }

  body.replaceChildren(...parts);
}

function fmt(v) {
  if (!v) return '—';
  return new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}
