import { h } from './dom.js';
import { callApi } from './api.js';
import { loadingBox, ERRORS } from './workdata.js';

// CRM foundation (Phase 4): a shared lead list + pipeline, with a manual
// per-lead activity log. Google Reviews / WATI (WhatsApp) / Runo (calls)
// are "coming soon" placeholders here, wired up later when asked.

const errText = (e) => ERRORS[e?.message] || ({
  missing_fields: 'Please fill in the required fields.',
  forbidden: 'You do not have access to the CRM.',
  not_found: 'That lead was not found.',
  not_registered_person: 'That person is not an active portal user.',
}[e?.message]) || 'Something went wrong. Please try again.';

const STATUS_TONE = { New: 'amber', Contacted: '', Qualified: 'green', Converted: 'green', Lost: 'gray' };

const MEMO_TTL = 5 * 60 * 1000;
let memo = null;
const state = { q: '', showNew: false };

export function resetCrm() { memo = null; Object.assign(state, { q: '', showNew: false }); }

function fetchLeads(ctx, force) {
  if (!force && memo && Date.now() - memo.ts < MEMO_TTL) return memo.p;
  const p = callApi('getLeads', { session: ctx.session }).catch((e) => { memo = null; throw e; });
  memo = { p, ts: Date.now() };
  return p;
}

export function renderCrm(root, ctx, leadId) {
  if (leadId) { renderDetail(root, ctx, leadId); return; }
  const body = h('div', { class: 'page-body' }, loadingBox('Loading leads…'));
  root.replaceChildren(
    h('section', { class: 'page-head' },
      h('h1', {}, '\u{1F4D2} CRM'),
      h('p', {}, 'Leads and the pipeline — Google Reviews, WhatsApp and call integrations come later.')),
    body);
  fetchLeads(ctx).then((d) => drawPipeline(body, d, ctx))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' }, h('p', {}, errText(e)),
      h('button', { type: 'button', class: 'btn-navy', onclick: () => renderCrm(root, ctx) }, 'Try again'))));
}

/* ---------- Pipeline + new-lead form ---------- */

function drawPipeline(body, d, ctx) {
  const newBtn = h('button', { type: 'button', class: 'btn-navy-solid', onclick: () => { state.showNew = !state.showNew; drawPipeline(body, d, ctx); } },
    state.showNew ? 'Cancel' : '+ Add lead');
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Find a lead…', 'aria-label': 'Find a lead', value: state.q,
    oninput: (e) => { state.q = e.target.value.trim().toLowerCase(); draw(); } });
  const board = h('div', { class: 'vs-grid' });

  function draw() {
    const shown = d.leads.filter((l) => !state.q || `${l.name} ${l.phone} ${l.email} ${l.assignedToName}`.toLowerCase().includes(state.q));
    board.replaceChildren(...d.statuses.map((status) => {
      const col = shown.filter((l) => l.status === status);
      return h('div', { class: 'vs-card' },
        h('div', { class: 'ca-row' }, h('h3', { class: 'section-title' }, status), h('span', { class: 'pill pill-gray' }, String(col.length))),
        col.length ? h('ul', { class: 'gs-list' }, col.map(leadRow)) : h('p', { class: 'empty' }, 'No leads here.'));
    }));
  }

  const parts = [h('div', { class: 'ca-row' }, newBtn), search];
  if (state.showNew) parts.push(newLeadForm(d, ctx, body));
  parts.push(board, placeholders());
  body.replaceChildren(...parts);
  draw();
}

function leadRow(l) {
  return h('li', {},
    h('a', { href: `#crm/${encodeURIComponent(l.id)}`, class: 'gs-row' },
      h('span', { class: 'gs-main' },
        h('b', {}, l.name),
        h('span', { class: 'muted-sm' }, `${l.phone || l.email || l.source}${l.assignedToName ? ` · ${l.assignedToName}` : ''}`)),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, '›')));
}

function newLeadForm(d, ctx, body) {
  const name = h('input', { type: 'text', placeholder: 'Name', 'aria-label': 'Name', maxlength: '100' });
  const phone = h('input', { type: 'tel', placeholder: 'Phone', 'aria-label': 'Phone', maxlength: '20' });
  const email = h('input', { type: 'email', placeholder: 'Email', 'aria-label': 'Email', maxlength: '100' });
  const sourceSel = h('select', { 'aria-label': 'Source' }, d.sources.map((s) => h('option', { value: s }, s)));
  const notes = h('textarea', { placeholder: 'Notes…', 'aria-label': 'Notes', rows: '2', maxlength: '1000' });
  const msg = h('span', { class: 'muted-sm', role: 'status' });
  const submit = h('button', {
    type: 'button', class: 'btn-navy-solid',
    onclick: async () => {
      if (!name.value.trim()) { msg.textContent = 'Please enter a name.'; return; }
      submit.disabled = true; msg.textContent = 'Adding lead…';
      try {
        await callApi('createLead', { session: ctx.session, name: name.value, phone: phone.value, email: email.value, source: sourceSel.value, notes: notes.value });
        state.showNew = false;
        fetchLeads(ctx, true).then((d2) => drawPipeline(body, d2, ctx));
      } catch (e) { msg.textContent = errText(e); submit.disabled = false; }
    },
  }, 'Add lead');
  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'New lead'),
    h('div', { class: 'ca-grid' }, name, phone, email, h('label', { class: 'select' }, h('span', {}, 'Source'), sourceSel)),
    notes,
    h('div', { class: 'ca-row' }, submit, msg));
}

function placeholders() {
  const card = (icon, title, text) => h('div', { class: 'vs-card' },
    h('div', { class: 'ca-row' }, h('span', {}, icon), h('h3', { class: 'section-title' }, title), h('span', { class: 'pill pill-gray' }, 'Coming soon')),
    h('p', { class: 'muted-sm' }, text));
  return h('div', { class: 'vs-grid' },
    card('⭐', 'Google Reviews', 'New reviews will show up here as leads to follow up on.'),
    card('\u{1F4AC}', 'WhatsApp (WATI)', 'Incoming WhatsApp enquiries will create or update leads automatically.'),
    card('☎️', 'Calls (Runo)', 'Call logs and recordings will attach to the matching lead.'));
}

/* ---------- Detail view ---------- */

function renderDetail(root, ctx, id) {
  const body = h('div', { class: 'page-body' }, loadingBox('Loading lead…'));
  root.replaceChildren(
    h('section', { class: 'page-head' }, h('a', { href: '#crm', class: 'vs-link' }, '← CRM'), h('h1', {}, id)),
    body);
  callApi('getLead', { session: ctx.session, id }).then((d) => drawDetail(body, d, ctx, id))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' }, h('p', {}, errText(e)))));
}

function drawDetail(body, d, ctx, id) {
  const l = d.lead;
  const reload = () => { memo = null; renderDetail(document.querySelector('.view'), ctx, id); };
  const msg = h('span', { class: 'muted-sm', role: 'status' });

  const statusSel = h('select', { 'aria-label': 'Status' }, d.statuses.map((s) => h('option', { value: s, selected: s === l.status ? true : null }, s)));
  const saveStatus = h('button', {
    type: 'button', class: 'btn-navy',
    onclick: async () => {
      saveStatus.disabled = true;
      try { await callApi('updateLead', { session: ctx.session, id, status: statusSel.value }); reload(); }
      catch (e) { msg.textContent = errText(e); saveStatus.disabled = false; }
    },
  }, 'Save');

  const parts = [
    h('section', { class: 'ca-box' },
      h('div', { class: 'ca-row' }, h('h2', { class: 'section-title' }, l.name), h('span', { class: `pill pill-${STATUS_TONE[l.status] || 'gray'}` }, l.status)),
      h('p', { class: 'muted-sm' }, `${l.phone || '—'} · ${l.email || '—'} · ${l.source}`),
      l.notes ? h('p', {}, l.notes) : null,
      h('p', { class: 'muted-sm' }, `Assigned to ${l.assignedToName || 'nobody yet'} · Last contact ${fmt(l.lastContactAt)}`)),
    h('section', { class: 'ca-box' }, h('h2', { class: 'section-title' }, 'Pipeline stage'),
      h('div', { class: 'ca-row' }, statusSel, saveStatus, msg)),
  ];

  const note = h('textarea', { placeholder: 'Log a call, message or visit…', rows: '2', 'aria-label': 'Activity note' });
  const logMsg = h('span', { class: 'muted-sm', role: 'status' });
  const logBtn = h('button', {
    type: 'button', class: 'btn-navy-solid',
    onclick: async () => {
      if (!note.value.trim()) return;
      logBtn.disabled = true;
      try { await callApi('addLeadActivity', { session: ctx.session, id, note: note.value }); note.value = ''; reload(); }
      catch (e) { logMsg.textContent = errText(e); logBtn.disabled = false; }
    },
  }, 'Log activity');
  parts.push(h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'Activity'),
    h('div', { class: 'ca-row' }, note, logBtn, logMsg),
    d.activity.length
      ? h('ul', { class: 'gs-list' }, d.activity.map((a) => h('li', {}, h('span', { class: 'muted-sm' }, `${fmt(a.at)} · ${a.by}`), h('p', {}, a.note))))
      : h('p', { class: 'empty' }, 'No activity logged yet.')));

  body.replaceChildren(...parts);
}

function fmt(v) {
  if (!v) return '—';
  return new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}
