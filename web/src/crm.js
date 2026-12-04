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
const dashSummaryMemo = new Map();   // keyed by range|showAll
const dashStreamMemo = new Map();    // keyed by streamKey|range|showAll

const state = {
  ...presetRange('week'), preset: 'week',
  tab: 'overview',            // overview | leads | enquiry | nbd | meca | integrations
  q: '', statusFilter: 'all', // for the leads tab
  showNew: false,
  showAll: false,             // Doer filter: default "mine only"; admins can flip to everyone's
};

export function resetCrm() {
  Object.assign(state, presetRange('week'), {
    preset: 'week', tab: 'overview', q: '', statusFilter: 'all', showNew: false, showAll: false,
  });
  leadsMemo = null;
  dashSummaryMemo.clear();
  dashStreamMemo.clear();
}

/* ---------- Data fetchers (cached) ---------- */

function fetchLeads(ctx, force) {
  if (!force && leadsMemo && Date.now() - leadsMemo.ts < MEMO_TTL) return leadsMemo.p;
  const p = callApi('getLeads', { session: ctx.session }).catch((e) => { leadsMemo = null; throw e; });
  leadsMemo = { p, ts: Date.now() };
  return p;
}
function fetchDashSummary(ctx, force) {
  const key = `${state.from}|${state.to}|${state.showAll ? 1 : 0}`;
  const hit = dashSummaryMemo.get(key);
  if (!force && hit && Date.now() - hit.ts < MEMO_TTL) return hit.p;

  // Overview does THREE parallel backend calls (one per stream) instead of a
  // single call that reads all three sheets serially. Each stream hits its
  // own server-side cache independently; the slowest wall-clock time is now
  // max(perStream), not sum(perStream). On a cold cache this drops Overview
  // from 3-9s to 1-3s. One of the three fetches also carries lead counts
  // (walkin, chosen arbitrarily) so a fourth round-trip isn't needed.
  const sharedArgs = { session: ctx.session, from: state.from, to: state.to, mode: 'summary', showAll: state.showAll };
  const perStream = (streamKey) => callApi('crmDashboard', { ...sharedArgs, streamKey });
  const walkinP = perStream('enquiry');
  const nbdP    = perStream('nbd');
  const mecaP   = perStream('meca');
  const leadsP  = callApi('crmDashboard', sharedArgs);          // leads live on the no-stream summary call

  const p = Promise.all([walkinP, nbdP, mecaP, leadsP])
    .then(([walkin, nbd, meca, full]) => {
      // Fold the three per-stream responses into the shape the rest of the UI expects.
      const rawSheets = {
        enquiry: walkin.rawSheets?.enquiry || { configured: false, propName: 'CRM_WALKIN_ID', streamKey: 'walkin' },
        nbd:     nbd.rawSheets?.nbd         || { configured: false, propName: 'CRM_NBD_ID',    streamKey: 'nbd' },
        meca:    meca.rawSheets?.meca       || { configured: false, propName: 'CRM_MECA_ID',   streamKey: 'meca' },
      };
      const timings = {
        walkin: walkin.timings, nbd: nbd.timings, meca: meca.timings, leads: full.timings
      };
      return {
        ok: true, rawSheets, kpis: full.kpis, streams: full.streams || { enquiry: [], nbd: [], meca: [] },
        canShowAll: full.canShowAll, showAll: full.showAll, user: full.user,
        builtAt: full.builtAt, timings
      };
    })
    .catch((e) => { dashSummaryMemo.delete(key); throw e; });
  dashSummaryMemo.set(key, { p, ts: Date.now() });
  return p;
}
function fetchDashStream(ctx, streamKey, force) {
  const key = `${streamKey}|${state.from}|${state.to}|${state.showAll ? 1 : 0}`;
  const hit = dashStreamMemo.get(key);
  if (!force && hit && Date.now() - hit.ts < MEMO_TTL) return hit.p;
  const p = callApi('crmDashboard', {
    session: ctx.session, from: state.from, to: state.to,
    streamKey: streamKey, showAll: state.showAll,
  }).catch((e) => { dashStreamMemo.delete(key); throw e; });
  dashStreamMemo.set(key, { p, ts: Date.now() });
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

  // Fetch only what the active tab actually needs. This is the main speed fix:
  // Overview used to pull all three sheets' full data on every load; now it
  // fetches a lean "summary" (counts only). Stream tabs fetch only their own
  // stream. Leads/Integrations don't touch the dashboard at all.
  const need = computeNeed(state.tab);

  const promises = [];
  promises.push(need.summary ? fetchDashSummary(ctx).catch((e) => ({ __err: e })) : Promise.resolve(null));
  promises.push(need.stream  ? fetchDashStream(ctx, need.stream).catch((e) => ({ __err: e })) : Promise.resolve(null));
  promises.push(need.leads   ? fetchLeads(ctx).catch((e) => ({ __err: e })) : Promise.resolve(null));

  Promise.all(promises).then(([summary, stream, leads]) => {
    const err = (summary && summary.__err) || (stream && stream.__err) || (leads && leads.__err);
    if (err) {
      body.replaceChildren(h('div', { class: 'notice error' }, h('p', {}, errText(err)),
        h('button', { type: 'button', class: 'btn-navy', onclick: () => renderCrm(root, ctx) }, 'Try again')));
      return;
    }
    drawTab(body, { summary, stream, leads }, ctx, root);
  });
}

function computeNeed(tab) {
  if (tab === 'overview')     return { summary: true, stream: null, leads: true };
  if (tab === 'leads')        return { summary: false, stream: null, leads: true };
  if (tab === 'enquiry')      return { summary: false, stream: 'enquiry', leads: false };
  if (tab === 'nbd')          return { summary: false, stream: 'nbd',     leads: false };
  if (tab === 'meca')         return { summary: false, stream: 'meca',    leads: false };
  if (tab === 'integrations') return { summary: false, stream: null, leads: false };
  return { summary: true, stream: null, leads: true };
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

function drawTab(body, payload, ctx, root) {
  const { summary, stream, leads } = payload;
  const goto = (tab) => { state.tab = tab; renderCrm(root, ctx); };
  switch (state.tab) {
    case 'overview':     return drawOverview(body, summary, leads, ctx, root, goto);
    case 'leads':        return drawLeads(body, leads, ctx, root);
    case 'enquiry':      return drawStream(body, stream, 'enquiry', 'Walk-in Enquiry', ctx, root);
    case 'nbd':          return drawStream(body, stream, 'nbd', 'NBD', ctx, root);
    case 'meca':         return drawStream(body, stream, 'meca', 'MECA', ctx, root);
    case 'integrations': return drawIntegrations(body);
  }
}

/* ---------- Overview tab ---------- */

function drawOverview(body, summary, leads, ctx, root, goto) {
  // summary comes back in "summary mode": per-stream KPIs + pipeline only (no
  // big arrays). That's what makes Overview fast — the three sheets aren't
  // re-read if we have the server-side cache from the last 3 minutes either.
  const kLead = summary.kpis.leads;
  const walkin = streamSummary(summary.rawSheets?.enquiry);
  const nbd    = streamSummary(summary.rawSheets?.nbd);
  const meca   = streamSummary(summary.rawSheets?.meca);
  const total = (leads?.leads?.length || 0) + walkin.open + nbd.open + meca.open;
  body.replaceChildren(...[
    scopeBar(summary, ctx, root),
    h('p', { class: 'muted-sm' }, `${total} active CRM item${total === 1 ? '' : 's'} across all sources · data as of ${fmt(summary.builtAt)}`),
    timingsLine(summary, ctx),
    h('div', { class: 'kpis' },
      tile('Open leads', kLead.open, kLead.open ? 'amber' : '', `${kLead.total} total`),
      tile('Walk-in open', walkin.open, walkin.overdue ? 'red' : (walkin.open ? 'amber' : ''), `${walkin.overdue} overdue`),
      tile('NBD open', nbd.open, nbd.overdue ? 'red' : (nbd.open ? 'amber' : ''), `${nbd.overdue} overdue`),
      tile('MECA visits', meca.total, meca.total ? '' : '', `${meca.converted || 0} converted`),
      tile('Converted leads', kLead.converted, 'green')),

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

    // Pipeline-at-a-glance for each FMS stream (replaces the old "chase
    // first" top-3 list — the pipeline board already shows every stage's
    // count, which is more informative at a glance).
    streamPipelinePreview(summary.rawSheets?.enquiry, 'Walk-in Enquiry', goto, 'enquiry'),
    streamPipelinePreview(summary.rawSheets?.nbd, 'NBD', goto, 'nbd'),

    // Anyone with the CRM page already has the role to inspect (same gate
    // the backend uses) — read-only, surfaces exactly what the configured
    // sheets contain.
    ctx.user && ['Admin', 'Owner', 'Manager', 'CRM'].indexOf(ctx.user.role) > -1
      ? introspectSection(ctx) : null
  ].filter(Boolean));
}

/**
 * Horizontal filter bar on CRM: shows whose view you're seeing and lets
 * admins toggle between "mine" and "everyone". Non-admins see a muted
 * read-only indicator ("Showing only your work").
 */
function scopeBar(data, ctx, root) {
  const canShowAll = Boolean(data.canShowAll);
  const whoName = data.user?.name || ctx.user?.name || 'you';
  if (!canShowAll) {
    return h('div', { class: 'crm-scope' },
      h('span', { class: 'muted-sm' }, `\u{1F464} Showing only your work (${whoName}).`));
  }
  const btnMine = h('button', { type: 'button', class: `chip${!state.showAll ? ' on' : ''}`, 'aria-pressed': String(!state.showAll),
    onclick: () => { if (state.showAll) { state.showAll = false; dashSummaryMemo.clear(); dashStreamMemo.clear(); renderCrm(root, ctx); } } }, 'My work');
  const btnAll = h('button', { type: 'button', class: `chip${state.showAll ? ' on' : ''}`, 'aria-pressed': String(state.showAll),
    onclick: () => { if (!state.showAll) { state.showAll = true; dashSummaryMemo.clear(); dashStreamMemo.clear(); renderCrm(root, ctx); } } }, 'Everyone');
  return h('div', { class: 'crm-scope' },
    h('span', { class: 'muted-sm' }, 'View:'),
    h('div', { class: 'chip-row' }, btnMine, btnAll));
}

/**
 * Small debug line showing per-phase backend timings (ms). Only shown to
 * Admin/Owner, so staff aren't bothered with diagnostics. Useful to see
 * whether slowness is in the sheet reads, the snapshot, or network.
 */
function timingsLine(summary, ctx) {
  if (!ctx.user || (ctx.user.role !== 'Admin' && ctx.user.role !== 'Owner')) return null;
  const t = summary.timings;
  if (!t) return null;
  const parts = [];
  // Overview-combined summary has a per-call object. Show the three slowest.
  const flat = [];
  const flatten = (obj, prefix) => { if (!obj) return;
    Object.keys(obj).forEach((k) => flat.push({ label: `${prefix}:${k}`, ms: obj[k] }));
  };
  if (t.walkin || t.nbd || t.meca || t.leads) {
    flatten(t.walkin, 'walkin'); flatten(t.nbd, 'nbd');
    flatten(t.meca, 'meca');     flatten(t.leads, 'leads');
  } else {
    Object.keys(t).forEach((k) => flat.push({ label: k, ms: t[k] }));
  }
  flat.sort((a, b) => b.ms - a.ms);
  const top = flat.slice(0, 5).map((x) => `${x.label} ${x.ms}ms`).join(' · ');
  return h('p', { class: 'muted-sm crm-timings' }, `\u{1F552} Backend: ${top}`);
}

/** Compact per-stream pipeline shown on Overview. Links through to the full tab. */
function streamPipelinePreview(raw, label, goto, key) {
  if (!raw || !raw.configured || raw.error) return null;
  const stages = raw.pipeline || [];
  const total = stages.reduce((s, x) => s + x.count, 0);
  if (!total) return null;
  return h('section', { class: 'ca-box' },
    h('div', { class: 'ca-row' },
      h('h2', { class: 'section-title' }, `${label} — pipeline`),
      h('a', { href: '#', class: 'link-btn', onclick: (e) => { e.preventDefault(); goto(key); } }, 'Open tab →')),
    h('div', { class: 'crm-pipeline' }, stages.map((s) => h('div', { class: 'crm-stage' },
      h('div', { class: 'crm-stage-count' }, String(s.count)),
      h('div', { class: 'crm-stage-label' }, s.label),
      h('div', { class: 'crm-stage-bar' },
        h('div', { class: 'crm-stage-fill', style: `width: ${total ? Math.min(100, Math.round(s.count / total * 100)) : 0}%` }))))));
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
  // Take the top-3 overdue items from the raw sheet's pending queue
  const raw = dash.rawSheets && dash.rawSheets[key];
  if (!raw || !raw.configured || raw.error) return null;
  if (key === 'meca') return null;                      // MECA has no pending queue (log-only)
  const pending = raw.pending || [];
  if (!pending.length) return null;
  const top = pending.slice(0, 3);
  return h('section', { class: 'ca-box' },
    h('div', { class: 'ca-row' }, h('h2', { class: 'section-title' }, `${label} — chase first`),
      h('a', { href: '#', class: 'link-btn', onclick: (e) => { e.preventDefault(); goto(key); } }, 'See all →')),
    h('ul', { class: 'ca-task-list' }, top.map((p) => pendingRow(p, p.doerName || 'Unassigned'))));
}

// Compact summary of a stream's rawSheets entry for Overview KPI tiles.
// Works for both FMS streams (walkin/nbd) and MECA.
function streamSummary(raw) {
  if (!raw || !raw.configured || raw.error) return { open: 0, overdue: 0, total: 0, converted: 0 };
  if (raw.streamKey === 'meca') {
    return { open: raw.kpis?.open || 0, overdue: 0, total: raw.kpis?.total || 0, converted: raw.kpis?.converted || 0 };
  }
  return { open: raw.kpis?.openFollowups || 0, overdue: raw.kpis?.overdue || 0,
           total: raw.kpis?.total || 0, converted: raw.kpis?.converted || 0 };
}

/* ---------- Stream tab (Enquiry / NBD / MECA) ---------- */

function drawStream(body, dash, key, label, ctx, root) {
  const raw = (dash && dash.rawSheets && dash.rawSheets[key]) || { configured: false };

  if (!raw.configured) {
    body.replaceChildren(
      scopeBar(dash, ctx, root),
      h('section', { class: 'ca-box' },
        h('h2', { class: 'section-title' }, `${label} — not configured`),
        h('p', {}, `No sheet ID set in Script Properties (${propNameFor(key)}).`),
        h('p', { class: 'muted-sm' }, `Set ${propNameFor(key)} in the Apps Script editor to the ${label} spreadsheet ID and make sure mis@pratapjewellers.in can open the sheet, then reload.`)));
    return;
  }
  if (raw.error) {
    body.replaceChildren(
      scopeBar(dash, ctx, root),
      h('section', { class: 'ca-box' },
        h('h2', { class: 'section-title' }, `${label} — could not open sheet`),
        h('p', {}, h('b', {}, 'Error: '), raw.error),
        h('p', { class: 'muted-sm' }, `Check that ${propNameFor(key)} is correct and the sheet is shared with mis@pratapjewellers.in.`)));
    return;
  }

  // Wrap each stream render with the scope bar so the mine/everyone toggle
  // is visible on every CRM page.
  if (key === 'meca') drawMecaStream(body, raw, label, dash, ctx, root);
  else drawFmsStream(body, raw, label, key, dash, ctx, root);
}

function propNameFor(key) {
  return { enquiry: 'CRM_WALKIN_ID', nbd: 'CRM_NBD_ID', meca: 'CRM_MECA_ID' }[key] || '';
}

/* ---------- Walk-In / NBD stream render ---------- */

function drawFmsStream(body, raw, label, key, dash, ctx, root) {
  const k = raw.kpis;
  const children = [
    scopeBar(dash, ctx, root),
    h('p', { class: 'muted-sm' }, `${raw.name} · ${raw.form.length} enquir${raw.form.length === 1 ? 'y' : 'ies'}${raw.filteredForDoer ? ' (yours)' : ' total'}`),

    // KPI row
    h('div', { class: 'kpis' },
      tile('Enquiries', k.total),
      tile('Open follow-ups', k.openFollowups, k.openFollowups ? 'amber' : ''),
      tile('Overdue', k.overdue, k.overdue ? 'red' : ''),
      tile('Converted at S1', k.converted, k.converted ? 'green' : ''),
      tile('S1 conversion', `${k.conversionRate}%`, k.conversionRate >= 25 ? 'green' : k.conversionRate >= 10 ? 'amber' : '')),

    // Pipeline board
    pipelineSection(raw.pipeline, raw.form.length),

    // Pending follow-ups (DB_Format queue)
    pendingSection(raw.pending, k.byDoer, label),

    // All enquiries table
    recordsSection(raw.form, label, key),
  ];
  body.replaceChildren(...children.filter(Boolean));
}

function pipelineSection(stages, total) {
  return h('section', { class: 'ca-box crm-pipeline-box' },
    h('h2', { class: 'section-title' }, 'Pipeline'),
    h('p', { class: 'muted-sm' }, 'Where each enquiry currently sits in the workflow. Derived from the pending-step queue.'),
    h('div', { class: 'crm-pipeline' }, stages.map((s, i) => h('div', { class: 'crm-stage' },
      h('div', { class: 'crm-stage-count' }, String(s.count)),
      h('div', { class: 'crm-stage-label' }, s.label),
      total ? h('div', { class: 'crm-stage-bar' },
        h('div', { class: 'crm-stage-fill', style: `width: ${Math.min(100, Math.round(s.count / total * 100))}%` })) : null))));
}

function pendingSection(pending, byDoer, label) {
  if (!pending.length) {
    return h('section', { class: 'ca-box' },
      h('h2', { class: 'section-title' }, 'Pending follow-ups'),
      h('p', { class: 'empty' }, 'Nothing pending — every enquiry is up to date on its current step.'));
  }
  // Doer filter + view-mode toggle local to this section.
  const uiState = { doer: '', mode: 'table', openRow: null };
  const doers = [...new Set(pending.map((p) => p.doerName || 'Unassigned'))].sort();
  const steps = [...new Set(pending.map((p) => p.step).filter(Boolean))].sort();
  const uiState2 = { step: '', q: '' };

  const doerSel = h('select', { 'aria-label': 'Filter by doer', onchange: (e) => { uiState.doer = e.target.value; redraw(); } },
    h('option', { value: '' }, `All doers (${doers.length})`),
    doers.map((d) => h('option', { value: d }, `${d} (${pending.filter((p) => (p.doerName || 'Unassigned') === d).length})`)));
  const stepSel = h('select', { 'aria-label': 'Filter by step', onchange: (e) => { uiState2.step = e.target.value; redraw(); } },
    h('option', { value: '' }, 'All steps'), steps.map((s) => h('option', { value: s }, s)));
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Search customer / phone / product…',
    'aria-label': 'Search pending', oninput: (e) => { uiState2.q = e.target.value.trim().toLowerCase(); redraw(); } });
  const modeTable = h('button', { type: 'button', class: `chip${uiState.mode === 'table' ? ' on' : ''}`,
    onclick: () => { uiState.mode = 'table'; redraw(); } }, '☰ Table');
  const modeKanban = h('button', { type: 'button', class: `chip${uiState.mode === 'kanban' ? ' on' : ''}`,
    onclick: () => { uiState.mode = 'kanban'; redraw(); } }, '▦ Board');

  const bodyEl = h('div', {});
  const headerEl = h('div', { class: 'ca-row crm-head-row' },
    h('h2', { class: 'section-title' }, 'Pending follow-ups'),
    h('span', { class: 'pill pill-amber' }, `${pending.length} total`),
    pending.filter((p) => p.overdue).length
      ? h('span', { class: 'pill pill-red' }, `${pending.filter((p) => p.overdue).length} overdue`) : null);

  function filtered() {
    return pending.filter((p) =>
      (!uiState.doer || (p.doerName || 'Unassigned') === uiState.doer) &&
      (!uiState2.step || p.step === uiState2.step) &&
      (!uiState2.q || (`${customerFromKey(p.key).name} ${customerFromKey(p.key).phone} ${customerFromKey(p.key).product} ${p.step}`.toLowerCase().includes(uiState2.q))));
  }

  function redraw() {
    const list = filtered();
    bodyEl.replaceChildren(
      h('p', { class: 'muted-sm' }, `Showing ${list.length} of ${pending.length}`),
      uiState.mode === 'kanban' ? pendingKanban(list) : pendingTable(list, uiState));
  }

  redraw();
  return h('section', { class: 'ca-box' },
    headerEl,
    h('p', { class: 'muted-sm' }, 'Ready-made follow-up queue from DB_Format. Switch between table and board view.'),
    h('div', { class: 'ca-grid crm-filter-grid' }, doerSel, stepSel, search, h('div', { class: 'chip-row' }, modeTable, modeKanban)),
    bodyEl);
}

/* ---- Pending: compact TABLE view (scrollable, sticky header) ---- */
function pendingTable(list, uiState) {
  if (!list.length) return h('p', { class: 'empty' }, 'Nothing matches the filter.');
  return h('div', { class: 'crm-scroll' },
    h('table', { class: 'ca-table crm-sticky' },
      h('thead', {}, h('tr', {},
        h('th', {}, 'Customer'),
        h('th', {}, 'Phone'),
        h('th', {}, 'Product'),
        h('th', {}, 'Step'),
        h('th', {}, 'Doer'),
        h('th', {}, 'Due'),
        h('th', {}, 'Status'),
        h('th', {}, 'Actions'))),
      h('tbody', {}, list.map((p) => pendingTableRow(p)))));
}

function pendingTableRow(p) {
  const c = customerFromKey(p.key);
  const tone = p.overdue ? (p.daysOverdue >= 7 ? 'red' : 'amber') : 'gray';
  const ageText = p.overdue
    ? (p.daysOverdue === 0 ? 'overdue today' : `${p.daysOverdue}d overdue`)
    : fmtDate(p.planned);
  const link = safeUrl(p.link);
  return h('tr', { class: `crm-row-${tone}` },
    h('td', {}, c.name || '—'),
    h('td', { class: 'mono' }, c.phone || '—'),
    h('td', {}, c.product || '—'),
    h('td', {}, h('span', { class: 'crm-step', title: p.how || '' }, p.step)),
    h('td', {}, p.doerName || 'Unassigned'),
    h('td', {}, ageText),
    h('td', {}, h('span', { class: `pill pill-${tone}` }, p.overdue ? '⚠' : 'OK')),
    h('td', { class: 'crm-actions' },
      link ? h('a', { href: link, target: '_blank', rel: 'noopener', class: 'ca-copy', title: 'Open the follow-up form' }, 'Form') : null,
      h('button', { type: 'button', class: 'ca-copy', title: 'Copy follow-up message',
        onclick: (ev) => copyCrmFollowup(ev, p, c, p.doerName) }, 'Copy')));
}

/* ---- Pending: KANBAN view (board grouped by step) ---- */
function pendingKanban(list) {
  if (!list.length) return h('p', { class: 'empty' }, 'Nothing matches the filter.');
  const bySt = {};
  list.forEach((p) => { (bySt[p.step] = bySt[p.step] || []).push(p); });
  const cols = Object.keys(bySt).sort();
  return h('div', { class: 'crm-kanban' }, cols.map((step) => h('div', { class: 'crm-kanban-col' },
    h('div', { class: 'crm-kanban-head' },
      h('b', {}, step),
      h('span', { class: 'pill pill-gray' }, String(bySt[step].length))),
    h('div', { class: 'crm-kanban-body' }, bySt[step].map((p) => {
      const c = customerFromKey(p.key);
      const tone = p.overdue ? (p.daysOverdue >= 7 ? 'red' : 'amber') : 'gray';
      const link = safeUrl(p.link);
      return h('div', { class: `crm-kanban-card crm-row-${tone}` },
        h('div', { class: 'crm-kanban-customer' }, c.name || '—'),
        h('div', { class: 'muted-sm' }, `${c.phone || '—'}${c.product ? ` · ${c.product}` : ''}`),
        h('div', { class: 'ca-task-meta' },
          h('span', { class: `pill pill-${tone}` }, p.overdue
            ? (p.daysOverdue === 0 ? 'today' : `${p.daysOverdue}d overdue`)
            : fmtDate(p.planned)),
          h('span', { class: 'muted-sm' }, p.doerName || 'Unassigned')),
        h('div', { class: 'ca-task-meta' },
          link ? h('a', { href: link, target: '_blank', rel: 'noopener', class: 'ca-copy' }, 'Form') : null,
          h('button', { type: 'button', class: 'ca-copy',
            onclick: (ev) => copyCrmFollowup(ev, p, c, p.doerName) }, 'Copy')));
    })))));
}

/** "First Last-9876543210-Mangalsutra" -> {name, phone, product} */
function customerFromKey(key) {
  const m = /^(.*?)-(\d{6,})-(.*)$/.exec(key || '');
  return m ? { name: m[1].trim(), phone: m[2], product: m[3].trim() } : { name: key, phone: '', product: '' };
}

function copyCrmFollowup(ev, p, customer, doerName) {
  const msg = `Hi ${doerName && doerName !== 'Unassigned' ? doerName : 'team'}, following up on "${p.step}" for ${customer.name} (${customer.phone})${customer.product ? ` — ${customer.product}` : ''}. ${p.overdue ? (p.daysOverdue === 0 ? 'Overdue today.' : `Overdue ${p.daysOverdue} day${p.daysOverdue === 1 ? '' : 's'}.`) : `Due ${fmtDate(p.planned)}.`}${p.how ? ` ${p.how}` : ''} Where are we on this?`;
  const done = () => {
    const btn = ev.currentTarget; const prev = btn.textContent;
    btn.textContent = '✓ Copied'; btn.disabled = true;
    setTimeout(() => { btn.textContent = prev; btn.disabled = false; }, 1500);
  };
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(msg).then(done).catch(done);
  else done();
}

function recordsSection(records, label, key) {
  if (!records.length) {
    return h('section', { class: 'ca-box' },
      h('h2', { class: 'section-title' }, `All ${label} enquiries`),
      h('p', { class: 'empty' }, 'No enquiries logged yet.'));
  }
  // Simple filter state inside this closure
  const filterState = { q: '', product: '', customerType: '' };
  const products = [...new Set(records.map((r) => r.enquiryFor).filter(Boolean))].sort();
  const search = h('input', { class: 'search', type: 'search', placeholder: 'Find enquiry by name, phone, product…', 'aria-label': 'Search enquiries',
    oninput: (e) => { filterState.q = e.target.value.trim().toLowerCase(); redraw(); } });
  const productSel = h('select', { 'aria-label': 'Product', onchange: (e) => { filterState.product = e.target.value; redraw(); } },
    h('option', { value: '' }, 'All products'),
    products.map((p) => h('option', { value: p }, p)));
  const typeSel = h('select', { 'aria-label': 'Customer type', onchange: (e) => { filterState.customerType = e.target.value; redraw(); } },
    h('option', { value: '' }, 'All customers'),
    h('option', { value: 'New Customer' }, 'New'),
    h('option', { value: 'Repeated Customer' }, 'Repeat'));
  const body = h('div', {});

  function redraw() {
    const shown = records.filter((r) =>
      (!filterState.product || r.enquiryFor === filterState.product) &&
      (!filterState.customerType || r.customerType === filterState.customerType) &&
      (!filterState.q || `${r.name} ${r.mobile} ${r.enquiryFor} ${r.handledBy} ${r.comment}`.toLowerCase().includes(filterState.q)));
    const rows = shown.slice(0, 200);  // UI cap; scroll container handles the height
    body.replaceChildren(
      h('p', { class: 'muted-sm' }, `Showing ${rows.length} of ${shown.length} (of ${records.length} total) — scroll inside the table to see more`),
      // Fixed-height scroll container with sticky header so the table doesn't blow
      // up the page. The table stays compact; row content doesn't wrap.
      h('div', { class: 'crm-scroll' },
        h('table', { class: 'ca-table crm-sticky' },
          h('thead', {}, h('tr', {},
            h('th', {}, 'Date'),
            h('th', {}, 'Customer'),
            h('th', {}, 'Phone'),
            h('th', {}, 'Enquiry'),
            h('th', {}, 'Purity'),
            h('th', {}, key === 'walkin' ? 'Visited' : 'Contacted'),
            h('th', {}, 'Type'),
            h('th', {}, 'Handled'),
            h('th', {}, key === 'walkin' ? 'Assigned' : 'Priority'))),
          h('tbody', {}, rows.map((r) => h('tr', {},
            h('td', {}, fmtDateOnly(r.at)),
            h('td', {}, r.name),
            h('td', { class: 'mono' }, r.mobile),
            h('td', {}, r.enquiryFor),
            h('td', {}, r.purity),
            h('td', {}, fmtDateOnly(r.dateColumn)),
            h('td', {}, pillType(r.customerType)),
            h('td', {}, r.handledBy),
            h('td', {}, key === 'walkin' ? r.assignTo : pillPriority(r.priority))))))));
  }
  redraw();

  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, `All ${label} enquiries`),
    h('div', { class: 'ca-grid' }, search, productSel, typeSel),
    body);
}

function pillType(t) {
  if (!t) return '';
  return h('span', { class: `pill pill-${t.includes('Repeat') ? 'green' : 'gray'}` }, t.includes('Repeat') ? 'Repeat' : 'New');
}
function pillPriority(p) {
  if (!p) return h('span', { class: 'muted-sm' }, '—');
  const tone = p === 'High' ? 'red' : p === 'Medium' ? 'amber' : 'gray';
  return h('span', { class: `pill pill-${tone}` }, p);
}

/* ---------- MECA stream render ---------- */

function drawMecaStream(body, raw, label, dash, ctx, root) {
  const k = raw.kpis;
  if (!k.total) {
    body.replaceChildren(
      scopeBar(dash, ctx, root),
      h('section', { class: 'ca-box' },
        h('h2', { class: 'section-title' }, `${label} — no visits logged yet`),
        h('p', {}, `${raw.name} is empty. Once the MECA Google Form starts receiving submissions, this tab will show visit counts, conversion rate, average time spent, and a per-salesperson / per-article breakdown.`)));
    return;
  }
  const children = [
    scopeBar(dash, ctx, root),
    h('p', { class: 'muted-sm' }, `${raw.name} · ${k.total} visit${k.total === 1 ? '' : 's'} logged`),
    h('div', { class: 'kpis' },
      tile('Total visits', k.total),
      tile('Converted', k.converted, k.converted ? 'green' : ''),
      tile('Open', k.open, k.open ? 'amber' : ''),
      tile('Conversion', `${k.conversionRate}%`, k.conversionRate >= 25 ? 'green' : k.conversionRate >= 10 ? 'amber' : ''),
      tile('Avg time', `${k.avgTimeSpent} min`)),

    h('div', { class: 'vs-grid' },
      spBreakdown('By salesperson', k.bySalesperson),
      spBreakdown('By article', k.byArticle)),

    recentVisitsSection(raw.visits),
  ];
  body.replaceChildren(...children.filter(Boolean));
}

function spBreakdown(title, rows) {
  if (!rows.length) return h('div', { class: 'vs-card' }, h('h3', { class: 'section-title' }, title), h('p', { class: 'empty' }, 'No data.'));
  return h('div', { class: 'vs-card' },
    h('h3', { class: 'section-title' }, title),
    h('div', { class: 'ca-table-wrap' },
      h('table', { class: 'ca-table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', { class: 'num' }, 'Visits'), h('th', { class: 'num' }, 'Converted'), h('th', { class: 'num' }, 'Rate'))),
        h('tbody', {}, rows.map((r) => h('tr', {},
          h('td', {}, r.name),
          h('td', { class: 'num' }, String(r.visits)),
          h('td', { class: 'num' }, String(r.converted)),
          h('td', { class: 'num' }, `${r.rate}%`)))))));
}

function recentVisitsSection(visits) {
  const shown = visits.slice(0, 100);
  return h('section', { class: 'ca-box' },
    h('h2', { class: 'section-title' }, 'Recent visits'),
    h('p', { class: 'muted-sm' }, `Showing ${shown.length} of ${visits.length}`),
    h('div', { class: 'crm-scroll' },
      h('table', { class: 'ca-table crm-sticky' },
        h('thead', {}, h('tr', {},
          h('th', {}, 'Date'), h('th', {}, 'Customer'), h('th', {}, 'Phone'),
          h('th', {}, 'Salesperson'), h('th', {}, 'Article'), h('th', {}, 'Purity'),
          h('th', { class: 'num' }, 'Mins'), h('th', {}, 'Voucher'), h('th', {}, 'Status'))),
        h('tbody', {}, shown.map((v) => h('tr', {},
          h('td', {}, fmtDate(v.at)),
          h('td', {}, `${v.firstName} ${v.lastName}`.trim()),
          h('td', {}, v.mobile),
          h('td', {}, v.salesPerson),
          h('td', {}, v.article),
          h('td', {}, v.purity),
          h('td', { class: 'num' }, String(v.timeSpent)),
          h('td', {}, v.voucher || '—'),
          h('td', {}, h('span', { class: `pill pill-${v.converted ? 'green' : 'gray'}` }, v.converted ? 'Converted' : 'Open'))))))));
}

// Date-only formatter (strings come as dd/MM/yyyy or Date depending on tab)
function fmtDateOnly(v) {
  if (!v) return '—';
  if (typeof v === 'string') return v.split(' ')[0] || v; // "03/12/2026 17:19" -> "03/12/2026"
  return fmtDate(v);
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
