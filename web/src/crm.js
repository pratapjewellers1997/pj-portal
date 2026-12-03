import { h, safeUrl } from './dom.js';
import { callApi } from './api.js';
import { dateBar, presetRange, tile, loadingBox, ERRORS } from './workdata.js';

// CRM (Phase 4, rebuilt): a proper multi-source dashboard, not just a
// manual lead list. Sub-tabs across the top:
//   Overview     — KPI tiles pulled from every stream
//   Leads        — manual lead pipeline (the original Phase 4 UI, now with
//                  search + status filter)
//   Walk-in Enquiry — open items from the Walk-in Enquiry FMS
//   NBD            — open items from the NBD FMS
//   MECA           — open items from the MECA FMS, when present in the
//                    Registry (otherwise explains what to do)
//   Integrations — the Google Reviews / WATI / Runo "coming soon" cards
//
// Streams data comes from crmDashboard (CRM.gs), which reads the shared
// snapshot Work/PC already uses. Leads data stays on getLeads/getLead.

const errText = (e) => ERRORS[e?.message] || ({
  missing_fields: 'Please fill in the required fields.',
  forbidden: 'You do not have access to the CRM.',
  not_found: 'That lead was not found.',
  not_registered_person: 'That person is not an active portal user.',
  busy: 'The portal is refreshing data. Please try again in a minute.',
}[e?.message]) || 'Something went wrong. Please try again.';

const STATUS_TONE = { New: 'amber', Contacted: '', Qualified: 'green', Converted: 'green', Lost: 'gray' };
const MEMO_TTL = 5 * 60 * 1000;
let leadsMemo = null;
const dashMemo = new Map();

const state = {
  ...presetRange('week'), preset: 'week',
  tab: 'overview',            // overview | leads | enquiry | nbd | meca | integrations
  q: '', statusFilter: 'all', // for the leads tab
  showNew: false,
};

export function resetCrm() {
  Object.assign(state, presetRange('week'), {
    preset: 'week', tab: 'overview', q: '', statusFilter: 'all', showNew: false,
  });
  leadsMemo = null;
  dashMemo.clear();
}

/* ---------- Data fetchers (cached) ---------- */

function fetchLeads(ctx, force) {
  if (!force && leadsMemo && Date.now() - leadsMemo.ts < MEMO_TTL) return leadsMemo.p;
  const p = callApi('getLeads', { session: ctx.session }).catch((e) => { leadsMemo = null; throw e; });
  leadsMemo = { p, ts: Date.now() };
  return p;
}
function fetchDash(ctx, force) {
  const key = `${state.from}|${state.to}`;
  const hit = dashMemo.get(key);
  if (!force && hit && Date.now() - hit.ts < MEMO_TTL) return hit.p;
  const p = callApi('crmDashboard', { session: ctx.session, from: state.from, to: state.to })
    .catch((e) => { dashMemo.delete(key); throw e; });
  dashMemo.set(key, { p, ts: Date.now() });
  return p;
}

/* ---------- Router ---------- */

export function renderCrm(root, ctx, leadId) {
  if (leadId) { renderDetail(root, ctx, leadId); return; }

  const body = h('div', { class: 'page-body' }, loadingBox('Loading CRM…'));
  root.replaceChildren(
    h('section', { class: 'page-head' },
      h('h1', {}, '\u{1F4D2} CRM'),
      h('p', {}, 'Leads, walk-in enquiries, new business and MECA follow-ups — all in one place.'),
      dateBar(state, (next) => { Object.assign(state, next); renderCrm(root, ctx); })),
    tabStrip(root, ctx),
    body);

  // Which sources we need depends on the active tab. Overview/Leads need
  // both; Enquiry/NBD/MECA need the dashboard; Integrations needs neither.
  const needDash = state.tab !== 'leads' && state.tab !== 'integrations';
  const needLeads = state.tab === 'overview' || state.tab === 'leads';

  const promises = [];
  if (needDash) promises.push(fetchDash(ctx).catch((e) => ({ __err: e })));
  else promises.push(Promise.resolve(null));
  if (needLeads) promises.push(fetchLeads(ctx).catch((e) => ({ __err: e })));
  else promises.push(Promise.resolve(null));

  Promise.all(promises).then(([dash, leads]) => {
    const err = (dash && dash.__err) || (leads && leads.__err);
    if (err) {
      body.replaceChildren(h('div', { class: 'notice error' }, h('p', {}, errText(err)),
        h('button', { type: 'button', class: 'btn-navy', onclick: () => renderCrm(root, ctx) }, 'Try again')));
      return;
    }
    drawTab(body, dash, leads, ctx, root);
  });
}

function tabStrip(root, ctx) {
  const TABS = [
    ['overview',     'Overview'],
    ['leads',        'Leads'],
    ['enquiry',      'Walk-in Enquiry'],
    ['nbd',          'NBD'],
    ['meca',         'MECA'],
    ['integrations', 'Integrations'],
  ];
  return h('nav', { class: 'crm-tabs', 'aria-label': 'CRM sections' },
    TABS.map(([id, label]) => h('a', {
      href: '#crm', class: `crm-tab${state.tab === id ? ' on' : ''}`,
      onclick: (e) => { e.preventDefault(); state.tab = id; renderCrm(root, ctx); },
    }, label)));
}

function drawTab(body, dash, leads, ctx, root) {
  const goto = (tab) => { state.tab = tab; renderCrm(root, ctx); };
  switch (state.tab) {
    case 'overview':     return drawOverview(body, dash, leads, ctx, root, goto);
    case 'leads':        return drawLeads(body, leads, ctx, root);
    case 'enquiry':      return drawStream(body, dash, 'enquiry', 'Walk-in Enquiry', 'Open enquiries waiting on your team.');
    case 'nbd':          return drawStream(body, dash, 'nbd', 'NBD', 'New business development follow-ups still open.');
    case 'meca':         return drawStream(body, dash, 'meca', 'MECA', 'MECA open items — only the parts tracked in the FMS snapshot.');
    case 'integrations': return drawIntegrations(body);
  }
}

/* ---------- Overview tab ---------- */

function drawOverview(body, dash, leads, ctx, root, goto) {
  const k = dash.kpis;
  const total = (leads?.leads?.length || 0) + k.openTotal;
  body.replaceChildren(...[
    h('p', { class: 'muted-sm' }, `${total} active CRM item${total === 1 ? '' : 's'} across all sources · data as of ${fmt(dash.builtAt)}`),
    h('div', { class: 'kpis' },
      tile('Open leads', k.leads.open, k.leads.open ? 'amber' : '', `${k.leads.total} total`),
      tile('Walk-in enquiries', k.enquiry.open, k.enquiry.overdue ? 'red' : (k.enquiry.open ? 'amber' : ''), `${k.enquiry.overdue} overdue`),
      tile('NBD follow-ups', k.nbd.open, k.nbd.overdue ? 'red' : (k.nbd.open ? 'amber' : ''), `${k.nbd.overdue} overdue`),
      tile('MECA follow-ups', k.meca.open, k.meca.overdue ? 'red' : (k.meca.open ? 'amber' : ''), `${k.meca.overdue} overdue`),
      tile('Converted leads', k.leads.converted, 'green')),

    // Lead-status mini breakdown
    h('section', { class: 'ca-box' },
      h('h2', { class: 'section-title' }, 'Lead pipeline'),
      h('div', { class: 'ca-table-wrap' },
        h('table', { class: 'ca-table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Status'), h('th', { class: 'num' }, 'Count'))),
          h('tbody', {}, Object.entries(k.leads.byStatus).map(([s, n]) => h('tr', {},
            h('td', {}, h('span', { class: `pill pill-${STATUS_TONE[s] || 'gray'}` }, s)),
            h('td', { class: 'num' }, String(n)))))))),

    // Recent leads (top 5)
    recentLeadsSection(leads, goto),

    // Stream highlights (top 3 overdue per stream that exists)
    streamHighlights(dash, 'enquiry', 'Walk-in Enquiry', goto),
    streamHighlights(dash, 'nbd', 'NBD', goto),
    streamHighlights(dash, 'meca', 'MECA', goto),

    // Anyone with the CRM page already has the role to inspect (same gate
    // the backend uses) — read-only, surfaces exactly what the configured
    // sheets contain.
    ctx.user && ['Admin', 'Owner', 'Manager', 'CRM'].indexOf(ctx.user.role) > -1
      ? introspectSection(ctx) : null
  ].filter(Boolean));
}

function introspectSection(ctx) {
  const out = h('div', {});
  const msg = h('span', { class: 'muted-sm', role: 'status' });
  const runBtn = h('button', {
    type: 'button', class: 'btn-navy',
    onclick: async () => {
      runBtn.disabled = true; msg.textContent = 'Reading sheets…';
      try {
        const d = await callApi('crmIntrospect', { session: ctx.session, sampleRows: 5 });
        out.replaceChildren(renderIntrospect(d));
        msg.textContent = '';
      } catch (e) { msg.textContent = errText(e); }
      finally { runBtn.disabled = false; }
    },
  }, 'Inspect NBD / Walk-In / MECA sheets');
  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'CRM sheet introspection (Admin)'),
    h('p', { class: 'muted-sm' }, 'Reads headers + first 5 rows of each configured CRM sheet so the per-sheet views can be wired to their real columns. Needs Script Properties CRM_NBD_ID / CRM_WALKIN_ID / CRM_MECA_ID set in the Apps Script editor.'),
    h('div', { class: 'ca-row' }, runBtn, msg),
    out);
}

function renderIntrospect(d) {
  const sheetBlocks = Object.keys(d.sheets).map((k) => {
    const s = d.sheets[k];
    if (s.missing) {
      return h('div', { class: 'notice' },
        h('b', {}, s.label),
        h('p', {}, `Not configured — set Script Property ${s.propName} in the Apps Script editor to the spreadsheet ID.`));
    }
    if (s.error) {
      return h('div', { class: 'notice error' },
        h('b', {}, s.label),
        h('p', {}, `Error: ${s.error}`));
    }
    const tabBlocks = s.tabs.map((tab) => {
      const headerRow = h('tr', {}, tab.header.map((hd, i) => h('th', {}, hd || `(col ${i + 1})`)));
      const bodyRows = tab.sample.length
        ? tab.sample.map((row) => h('tr', {}, row.map((cell) => h('td', {}, String(cell || '').slice(0, 80)))))
        : [h('tr', {}, h('td', { colspan: String(tab.cols || 1) }, h('p', { class: 'empty' }, '(no data rows)')))];
      return h('div', { class: 'ca-box' },
        h('h3', { class: 'section-title' }, `${tab.tab}  (${tab.rows} rows × ${tab.cols} cols)`),
        h('div', { class: 'ca-table-wrap' },
          h('table', { class: 'ca-table' },
            h('thead', {}, headerRow),
            h('tbody', {}, bodyRows))));
    });
    return h('details', { open: true, class: 'ca-box' },
      h('summary', {}, h('b', {}, s.label), ` — ${s.name} · ${s.tabs.length} tab${s.tabs.length === 1 ? '' : 's'}`),
      tabBlocks);
  });
  return h('div', {}, sheetBlocks);
}

function recentLeadsSection(leads, goto) {
  if (!leads) return null;
  const recent = [...leads.leads].sort((a, b) => b.createdAt - a.createdAt).slice(0, 5);
  return h('section', { class: 'ca-box' },
    h('div', { class: 'ca-row' }, h('h2', { class: 'section-title' }, 'Recent leads'),
      h('a', { href: '#', class: 'link-btn', onclick: (e) => { e.preventDefault(); goto('leads'); } }, 'See all →')),
    recent.length ? h('ul', { class: 'gs-list' }, recent.map(leadRowCompact))
      : h('p', { class: 'empty' }, 'No leads yet — open the Leads tab to add one.'));
}

function streamHighlights(dash, key, label, goto) {
  const stream = dash.streams[key] || [];
  if (!stream.length) return null;
  const top = stream.slice(0, 3);
  return h('section', { class: 'ca-box' },
    h('div', { class: 'ca-row' }, h('h2', { class: 'section-title' }, `${label} — chase first`),
      h('a', { href: '#', class: 'link-btn', onclick: (e) => { e.preventDefault(); goto(key); } }, 'See all →')),
    h('ul', { class: 'ca-task-list' }, top.map((t) => streamRow(t))));
}

/* ---------- Stream tab (Enquiry / NBD / MECA) ---------- */

function drawStream(body, dash, key, label, subtitle) {
  const stream = dash.streams[key] || [];
  const matched = dash.matched && dash.matched[key];
  const raw = (dash.rawSheets && dash.rawSheets[key]) || { configured: false };

  // Nothing matches in the Registry AND no direct sheet configured.
  if (!stream.length && !matched && !raw.configured) {
    body.replaceChildren(h('section', { class: 'ca-box' },
      h('h2', { class: 'section-title' }, `${label} — not found`),
      h('p', {}, `No FMS named ${label} in the Registry, and no sheet ID set in Script Properties (${propNameFor(key)}).`),
      h('p', { class: 'muted-sm' }, `Either register it as an FMS (so the matcher picks it up) or set ${propNameFor(key)} in the Apps Script editor to the spreadsheet ID — the tab will then show rows directly from that sheet.`)));
    return;
  }

  const k = dash.kpis[key];
  const overdue = stream.filter((t) => t.status === 'overdue');

  // Group by person (FMS snapshot path)
  const byPerson = {};
  stream.forEach((t) => (t.who.length ? t.who : [{ email: '__unassigned__', name: 'Unassigned', registered: false }]).forEach((w) => {
    (byPerson[w.email] = byPerson[w.email] || { name: w.name, email: w.email, registered: w.registered, tasks: [] }).tasks.push(t);
  }));
  const groups = Object.values(byPerson).sort((a, b) =>
    b.tasks.filter((t) => t.status === 'overdue').length - a.tasks.filter((t) => t.status === 'overdue').length
    || b.tasks.length - a.tasks.length);

  const children = [
    h('p', { class: 'muted-sm' }, subtitle),
    h('div', { class: 'kpis' },
      tile('Open (from FMS)', k.open, k.open ? 'amber' : ''),
      tile('Overdue', k.overdue, k.overdue ? 'red' : ''),
      tile('People involved', k.people),
      raw.configured && !raw.error ? tile('Rows in sheet', raw.totalRows) : null),

    // FMS snapshot section (only shown when there's snapshot data)
    stream.length ? h('section', { class: 'ca-box' },
      h('h2', { class: 'section-title' }, 'Follow-ups (from FMS snapshot)'),
      overdue.length ? h('div', { class: 'ca-row' }, h('span', { class: 'pill pill-red' }, `${overdue.length} overdue`)) : null,
      groups.length ? h('div', { class: 'pc-bucket-body' }, groups.map((g) => h('div', { class: 'pc-person' },
        h('div', { class: 'pc-person-head' },
          g.registered
            ? h('a', { href: `#person/${encodeURIComponent(g.email)}`, class: 'pc-name' }, g.name)
            : h('b', { class: 'muted-sm' }, g.name),
          h('span', { class: 'muted-sm' }, `${g.tasks.length} item${g.tasks.length === 1 ? '' : 's'}`)),
        h('ul', { class: 'ca-task-list' }, g.tasks.map((t) => streamRow(t, { showPerson: false }))))))
        : h('p', { class: 'empty' }, `No open ${label} follow-ups in the snapshot for this range.`)) : null,

    // Raw sheet section (always shown when configured)
    rawSheetSection(raw, label, key),
  ];

  body.replaceChildren(...children.filter(Boolean));
}

function propNameFor(key) {
  return { enquiry: 'CRM_WALKIN_ID', nbd: 'CRM_NBD_ID', meca: 'CRM_MECA_ID' }[key] || '';
}

function rawSheetSection(raw, label, key) {
  if (!raw.configured) {
    return h('section', { class: 'ca-box' },
      h('h2', { class: 'section-title' }, 'Direct from the sheet'),
      h('p', { class: 'muted-sm' },
        `Not configured. Set Script Property ${propNameFor(key)} in the Apps Script editor to the ${label} spreadsheet ID and reload.`));
  }
  if (raw.error) {
    return h('section', { class: 'ca-box' },
      h('h2', { class: 'section-title' }, 'Direct from the sheet'),
      h('p', {}, h('b', {}, 'Could not open the sheet: '), raw.error),
      h('p', { class: 'muted-sm' }, `Check that ${propNameFor(key)} is correct and that mis@pratapjewellers.in has access to the sheet.`));
  }
  if (!raw.rows.length) {
    return h('section', { class: 'ca-box' },
      h('h2', { class: 'section-title' }, `Direct from ${raw.name} · ${raw.tab}`),
      h('p', { class: 'empty' }, 'Sheet is empty (no data rows after the header).'));
  }
  // Render a scrollable table of the first N rows.
  const thead = h('thead', {}, h('tr', {},
    raw.header.map((hd, i) => h('th', {}, hd || `(col ${i + 1})`))));
  const tbody = h('tbody', {}, raw.rows.map((row) =>
    h('tr', {}, row.map((cell) => h('td', {}, String(cell || '').slice(0, 120))))));
  return h('section', { class: 'ca-box' },
    h('div', { class: 'ca-row' },
      h('h2', { class: 'section-title' }, `Direct from ${raw.name} · ${raw.tab}`),
      h('span', { class: 'pill pill-gray' }, `${raw.totalRows} row${raw.totalRows === 1 ? '' : 's'}${raw.truncated ? ` — first ${raw.cap} shown` : ''}`)),
    h('p', { class: 'muted-sm' },
      'Raw first-tab rows from the configured sheet. Tell me which columns matter and I’ll build a proper per-record view (filters, pipeline, follow-ups).'),
    h('div', { class: 'ca-table-wrap' },
      h('table', { class: 'ca-table' }, thead, tbody)));
}

function streamRow(t, opts) {
  opts = opts || {};
  const tone = t.status === 'overdue' ? (t.daysOverdue >= 14 ? 'red' : t.daysOverdue >= 7 ? 'red' : 'amber') : '';
  const ageText = t.status === 'overdue'
    ? (t.daysOverdue === 0 ? 'overdue today' : `${t.daysOverdue} day${t.daysOverdue === 1 ? '' : 's'} overdue`)
    : `due ${fmtDate(t.planned)}`;
  const who = (t.who || []).filter((w) => w.registered).map((w) => w.name).join(', ') || 'unassigned';
  const url = safeUrl(t.url);
  return h('li', { class: `ca-task ${tone ? `ca-task-${tone}` : ''}` },
    h('div', { class: 'ca-task-main' },
      h('span', { class: 'ca-task-text' }, t.task || t.label || t.key),
      url ? h('a', { class: 'ca-task-open', href: url, target: '_blank', rel: 'noopener', title: 'Open in source sheet' }, '↗') : null),
    h('div', { class: 'ca-task-meta' },
      h('span', { class: 'ca-task-sys' }, t.system),
      t.step != null ? h('span', { class: 'pill pill-gray' }, `Step ${t.step + 1}`) : null,
      h('span', { class: `pill pill-${tone || 'gray'}` }, ageText),
      opts.showPerson ? h('span', {}, `→ ${who}`) : null));
}

/* ---------- Leads tab (richer than before) ---------- */

function drawLeads(body, leads, ctx, root) {
  if (!leads) { body.replaceChildren(h('p', { class: 'empty' }, 'Loading…')); return; }
  const newBtn = h('button', { type: 'button', class: 'btn-navy-solid',
    onclick: () => { state.showNew = !state.showNew; drawLeads(body, leads, ctx, root); } },
    state.showNew ? 'Cancel' : '+ Add lead');
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Find a lead…', 'aria-label': 'Find a lead',
    value: state.q, oninput: (e) => { state.q = e.target.value.trim().toLowerCase(); redraw(); } });
  const statusChips = h('div', { class: 'chip-row', role: 'group', 'aria-label': 'Lead status' },
    ['all', ...leads.statuses].map((s) => h('button', {
      type: 'button', class: `chip${state.statusFilter === s ? ' on' : ''}`, 'aria-pressed': String(state.statusFilter === s),
      onclick: () => { state.statusFilter = s; redraw(); },
    }, s === 'all' ? 'All' : s)));
  const board = h('div', { class: 'vs-grid' });

  function redraw() {
    const shown = leads.leads.filter((l) =>
      (state.statusFilter === 'all' || l.status === state.statusFilter) &&
      (!state.q || `${l.name} ${l.phone} ${l.email} ${l.assignedToName}`.toLowerCase().includes(state.q)));
    // Status-grouped board (pipeline).
    board.replaceChildren(...leads.statuses
      .filter((s) => state.statusFilter === 'all' || state.statusFilter === s)
      .map((status) => {
        const col = shown.filter((l) => l.status === status);
        return h('div', { class: 'vs-card' },
          h('div', { class: 'ca-row' }, h('h3', { class: 'section-title' }, status),
            h('span', { class: `pill pill-${STATUS_TONE[status] || 'gray'}` }, String(col.length))),
          col.length ? h('ul', { class: 'gs-list' }, col.map(leadRowCompact)) : h('p', { class: 'empty' }, 'None here.'));
      }));
  }

  const parts = [h('div', { class: 'ca-row' }, newBtn), search, statusChips];
  if (state.showNew) parts.push(newLeadForm(leads, ctx, body, root));
  parts.push(board);
  body.replaceChildren(...parts);
  redraw();
}

function leadRowCompact(l) {
  return h('li', {},
    h('a', { href: `#crm/${encodeURIComponent(l.id)}`, class: 'gs-row' },
      h('span', { class: 'gs-main' },
        h('b', {}, l.name),
        h('span', { class: 'muted-sm' },
          `${l.phone || l.email || l.source}${l.assignedToName ? ` · ${l.assignedToName}` : ''}`)),
      h('span', { class: 'chev', 'aria-hidden': 'true' }, '›')));
}

function newLeadForm(d, ctx, body, root) {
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
        const d2 = await fetchLeads(ctx, true);
        drawLeads(body, d2, ctx, root);
      } catch (e) { msg.textContent = errText(e); submit.disabled = false; }
    },
  }, 'Add lead');
  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'New lead'),
    h('div', { class: 'ca-grid' }, name, phone, email, h('label', { class: 'select' }, h('span', {}, 'Source'), sourceSel)),
    notes,
    h('div', { class: 'ca-row' }, submit, msg));
}

/* ---------- Integrations tab ---------- */

function drawIntegrations(body) {
  const card = (icon, title, text) => h('div', { class: 'vs-card' },
    h('div', { class: 'ca-row' }, h('span', {}, icon), h('h3', { class: 'section-title' }, title), h('span', { class: 'pill pill-gray' }, 'Coming soon')),
    h('p', { class: 'muted-sm' }, text));
  body.replaceChildren(h('div', { class: 'vs-grid' },
    card('⭐', 'Google Reviews', 'New reviews will show up here as leads to follow up on.'),
    card('\u{1F4AC}', 'WhatsApp (WATI)', 'Incoming WhatsApp enquiries will create or update leads automatically.'),
    card('☎️', 'Calls (Runo)', 'Call logs and recordings will attach to the matching lead.')));
}

/* ---------- Lead detail view (reused from Phase 4) ---------- */

function renderDetail(root, ctx, id) {
  const body = h('div', { class: 'page-body' }, loadingBox('Loading lead…'));
  root.replaceChildren(
    h('section', { class: 'page-head' }, h('a', { href: '#crm', class: 'vs-link' }, '← CRM'), h('h1', {}, id)),
    body);
  callApi('getLead', { session: ctx.session, id }).then((d) => drawDetail(body, d, ctx, id, root))
    .catch((e) => body.replaceChildren(h('div', { class: 'notice error' }, h('p', {}, errText(e)))));
}

function drawDetail(body, d, ctx, id, root) {
  const l = d.lead;
  const reload = () => { leadsMemo = null; renderDetail(root, ctx, id); };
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
      h('div', { class: 'ca-row' }, h('h2', { class: 'section-title' }, l.name),
        h('span', { class: `pill pill-${STATUS_TONE[l.status] || 'gray'}` }, l.status)),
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
      ? h('ul', { class: 'gs-list' }, d.activity.map((a) => h('li', {},
          h('span', { class: 'muted-sm' }, `${fmt(a.at)} · ${a.by}`), h('p', {}, a.note))))
      : h('p', { class: 'empty' }, 'No activity logged yet.')));

  body.replaceChildren(...parts);
}

function fmt(v) {
  if (!v) return '—';
  return new Date(v).toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });
}
function fmtDate(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
}
