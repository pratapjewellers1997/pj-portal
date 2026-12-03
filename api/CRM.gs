/**
 * PJ Portal API — CRM foundation (Phase 4).
 *
 * Leads live in a new "Portal Leads" tab in the Registry (self-seeding,
 * same pattern as Portal Notices/Access/Tickets — created by this file,
 * not a new spreadsheet). Columns: Lead ID | Name | Phone | Email |
 * Source | Status | Notes | Created Date | Last Contact Date |
 * Assigned To — one more than the brief's literal list (it didn't name
 * an ID column), added because the activity log needs a stable key to
 * point at and a row number isn't one: delete or reorder a row by hand
 * in the sheet and a row-derived id would silently point at the wrong
 * lead. Tickets already has its own "Ticket ID" for the same reason.
 * A per-lead manual activity log lives in a second self-seeding tab,
 * "Portal Lead Activity": Lead ID | At | By | Note.
 *
 * Visible to CRM/Admin/Owner (#crm). Unlike Tickets, there's no "own
 * leads only" split here — the brief didn't ask for one, and a small
 * CRM team sharing one pipeline is the normal case — so any CRM/Admin/
 * Owner can see and work every lead; "Assigned To" is who's driving it,
 * not an access gate.
 *
 * This phase is the foundation only: the lead list, pipeline and manual
 * activity log. Google Reviews, WATI (WhatsApp) and Runo (calls) are
 * "coming soon" placeholder cards in the frontend — wired up later when
 * asked, not guessed at here.
 *
 *   createLead     {session, name, phone, email, source, status, notes}
 *   getLeads       {session} -> {ok, leads, statuses, sources, people}
 *   getLead        {session, id} -> {ok, lead, activity}
 *   updateLead     {session, id, name?, phone?, email?, source?, status?, notes?, assignedTo?}
 *   addLeadActivity {session, id, note} -> also bumps Last Contact Date
 *
 * Phase D add-on: crmDashboard pulls the actual CRM-relevant data that
 * already flows through the Work.gs snapshot — open Walk-in Enquiry and
 * NBD (and MECA, if the Registry has a system by that name) follow-ups.
 * The snapshot gives us task-level data (who is on step N of a given
 * record, when it's due); if/when Rohan wants a per-customer record view
 * instead, that'd be a second pass that parses the FMSs' own rows directly.
 *
 *   crmDashboard {session, from, to} -> {ok, range, builtAt, kpis, leads,
 *                                        streams: {enquiry, nbd, meca?}}
 */

var LEADS_TAB = 'Portal Leads';
var LEAD_ACTIVITY_TAB = 'Portal Lead Activity';
var LEADS_CACHE_SECONDS = 60;
var CRM_ROLES = ['CRM', 'Admin', 'Owner'];
var LEAD_STATUSES = ['New', 'Contacted', 'Qualified', 'Converted', 'Lost'];
// Edit this list as new lead sources come online (WATI/Runo/Reviews land here once built).
var LEAD_SOURCES = ['Walk-in', 'Phone', 'WhatsApp', 'Google Reviews', 'Referral', 'Website', 'Other'];
var LEAD_LIMITS = { name: 100, phone: 20, email: 100, notes: 1000, activity: 500 };

function leadHeaders_() {
  HEADERS[LEADS_TAB] = ['Lead ID', 'Name', 'Phone', 'Email', 'Source', 'Status', 'Notes', 'Created Date', 'Last Contact Date', 'Assigned To'];
  HEADERS[LEAD_ACTIVITY_TAB] = ['Lead ID', 'At', 'By', 'Note'];
}

function requireCrm_(req) {
  var user = findPerson_(readSession_(req.session));
  if (CRM_ROLES.indexOf(user.role) === -1) throw apiError_('forbidden');
  return user;
}

/* ================= Reads ================= */

/** getLeads {session} -> every lead, newest first. */
function actionGetLeads_(req) {
  requireCrm_(req);
  var names = ticketNames_(); // same People lookup Tickets.gs already builds
  var leads = loadLeads_(false).map(function (l) { return leadOut_(l, names); })
    .sort(function (a, b) { return b.createdAt - a.createdAt; });
  return { ok: true, leads: leads, statuses: LEAD_STATUSES, sources: LEAD_SOURCES, people: ticketPeople_() };
}

/** getLead {session, id} -> one lead plus its activity log, oldest first. */
function actionGetLead_(req) {
  requireCrm_(req);
  var names = ticketNames_();
  var lead = findLead_(String(req.id || ''));
  var log = loadLeadActivity_().filter(function (a) { return a.leadId === lead.id; })
    .map(function (a) { return { at: a.at, by: names[a.by] || a.by, note: a.note }; })
    .sort(function (a, b) { return a.at - b.at; });
  return { ok: true, lead: leadOut_(lead, names), activity: log, statuses: LEAD_STATUSES };
}

/* ================= Writes ================= */

/** createLead {session, name, phone, email, source, status, notes} */
function actionCreateLead_(req) {
  requireCrm_(req);
  var name = cleanText_(req.name, LEAD_LIMITS.name);
  if (!name) throw apiError_('missing_fields');
  var source = LEAD_SOURCES.indexOf(req.source) > -1 ? req.source : LEAD_SOURCES[0];
  var status = LEAD_STATUSES.indexOf(req.status) > -1 ? req.status : 'New';
  return withLock_(function () {
    leadHeaders_();
    var id = 'LD-' + Utilities.getUuid().slice(0, 8).toUpperCase();
    var now = new Date();
    sheetOf_(LEADS_TAB).appendRow([id, safeCell_(name), cleanText_(req.phone, LEAD_LIMITS.phone),
      cleanText_(req.email, LEAD_LIMITS.email), source, status, safeCell_(cleanText_(req.notes, LEAD_LIMITS.notes)),
      now, now, '']);
    clearLeadsCache_();
    return { ok: true, id: id };
  });
}

/** updateLead {session, id, name?, phone?, email?, source?, status?, notes?, assignedTo?} */
function actionUpdateLead_(req) {
  requireCrm_(req);
  return withLeadLock_(req.id, function (l, row) {
    var sh = sheetOf_(LEADS_TAB);
    if (req.name != null) { var n = cleanText_(req.name, LEAD_LIMITS.name); if (n) sh.getRange(row, 2).setValue(safeCell_(n)); }
    if (req.phone != null) sh.getRange(row, 3).setValue(cleanText_(req.phone, LEAD_LIMITS.phone));
    if (req.email != null) sh.getRange(row, 4).setValue(cleanText_(req.email, LEAD_LIMITS.email));
    if (req.source != null && LEAD_SOURCES.indexOf(req.source) > -1) sh.getRange(row, 5).setValue(req.source);
    if (req.status != null && LEAD_STATUSES.indexOf(req.status) > -1) sh.getRange(row, 6).setValue(req.status);
    if (req.notes != null) sh.getRange(row, 7).setValue(safeCell_(cleanText_(req.notes, LEAD_LIMITS.notes)));
    if (req.assignedTo != null) {
      var email = normaliseEmail_(req.assignedTo);
      var ok = !email || loadPeople_(false).some(function (p) { return p.active && p.emails.indexOf(email) > -1; });
      if (!ok) throw apiError_('not_registered_person');
      sh.getRange(row, 10).setValue(email);
    }
    return { ok: true };
  });
}

/** addLeadActivity {session, id, note} — logs a manual touch and bumps Last Contact Date. */
function actionAddLeadActivity_(req) {
  var user = requireCrm_(req);
  var note = cleanText_(req.note, LEAD_LIMITS.activity);
  if (!note) throw apiError_('missing_fields');
  return withLeadLock_(req.id, function (l, row) {
    leadHeaders_();
    var now = new Date();
    sheetOf_(LEAD_ACTIVITY_TAB).appendRow([l.id, now, user.email, safeCell_(note)]);
    sheetOf_(LEADS_TAB).getRange(row, 9).setValue(now);
    return { ok: true };
  });
}

/* ================= Helpers ================= */

function withLeadLock_(id, fn) {
  id = String(id || '');
  return withLock_(function () {
    var l = findLead_(id);
    var result = fn(l, l.row);
    clearLeadsCache_();
    return result;
  });
}

function findLead_(id) {
  var l = loadLeads_(true).filter(function (x) { return x.id === id; })[0];
  if (!l) throw apiError_('not_found');
  return l;
}

function leadOut_(l, names) {
  return {
    id: l.id, name: l.name, phone: l.phone, email: l.email, source: l.source, status: l.status, notes: l.notes,
    createdAt: l.createdAt, lastContactAt: l.lastContactAt, assignedTo: l.assignedTo,
    assignedToName: l.assignedTo ? (names[l.assignedTo] || l.assignedTo) : ''
  };
}

/** Reads "Portal Leads", keyed by the persisted Lead ID (not row number). */
function loadLeads_(fresh) {
  var cache = CacheService.getScriptCache();
  if (!fresh) {
    var hit = cache.get('leads_v1');
    if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  }
  leadHeaders_();
  var sh = sheetOf_(LEADS_TAB);
  var out = [];
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, HEADERS[LEADS_TAB].length).getValues().forEach(function (r, i) {
      if (!r[0]) return;
      out.push({
        id: String(r[0]), name: unescapeCell_(r[1]), phone: String(r[2] || ''), email: String(r[3] || ''),
        source: String(r[4] || LEAD_SOURCES[0]), status: String(r[5] || 'New'), notes: unescapeCell_(r[6]),
        createdAt: toMs_(r[7]) || 0, lastContactAt: toMs_(r[8]) || 0, assignedTo: normaliseEmail_(r[9]), row: i + 2
      });
    });
  }
  try { cache.put('leads_v1', JSON.stringify(out), LEADS_CACHE_SECONDS); } catch (e) {}
  return out;
}

function loadLeadActivity_() {
  leadHeaders_();
  var sh = sheetOf_(LEAD_ACTIVITY_TAB);
  var out = [];
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, HEADERS[LEAD_ACTIVITY_TAB].length).getValues().forEach(function (r) {
      if (!r[0]) return;
      out.push({ leadId: String(r[0]), at: toMs_(r[1]) || 0, by: normaliseEmail_(r[2]), note: unescapeCell_(r[3]) });
    });
  }
  return out;
}

function clearLeadsCache_() { CacheService.getScriptCache().remove('leads_v1'); }

/* ================= Phase D: CRM dashboard (multi-source) ================= */

// Which system names we treat as CRM streams. Matched case-insensitively
// against the Registry's Systems tab via loadSystemGroups_(). Edit this map
// to add/rename streams (e.g. a MECA sheet with a different name) — no
// schema change needed.
var CRM_STREAM_MATCHERS = {
  enquiry: ['walk-in enquiry', 'walkin enquiry', 'enquiry form', 'enquiry'],
  nbd:     ['nbd', 'new business development'],
  meca:    ['meca']
};

/** crmDashboard {session, from, to} -> overview + per-stream open task lists. */
function actionCrmDashboard_(req) {
  requireCrm_(req);
  var range = parseRange_(req.from, req.to);
  var data = range.historic ? loadHistory_(range)
    : (loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_());
  if (!data) throw apiError_('busy');
  var now = Date.now();

  // Build a system-name -> stream-key map for this run. Matching is
  // substring/contains, not exact: Registry names like "NBD - Enquiry",
  // "Walk-In Enquiry Form", "MECA Register" should all match. The matcher
  // strings themselves are the short-form terms (nbd / meca / walk-in
  // enquiry) so a name that contains any of them maps to that stream.
  var groups = loadSystemGroups_();
  var streamOf = {};
  Object.keys(groups).forEach(function (sysId) {
    var name = String(groups[sysId].name || '').trim().toLowerCase();
    if (!name) return;
    Object.keys(CRM_STREAM_MATCHERS).forEach(function (streamKey) {
      var matches = CRM_STREAM_MATCHERS[streamKey].some(function (m) { return name.indexOf(m) > -1; });
      if (matches) streamOf[sysId] = streamKey;
    });
  });

  // People lookup (same canonical-email + name resolution PC.gs uses).
  var people = loadPeople_(false).filter(function (p) {
    return p.active && PORTAL_ROLES.indexOf(p.role) > -1 && p.accountType !== 'Alias';
  });
  var canonical = {}, nameOf = {};
  people.forEach(function (p) { p.emails.forEach(function (e) { canonical[e] = p.emails[0]; nameOf[e] = p.name; }); });

  // Walk the snapshot once, bucket into streams.
  var streams = { enquiry: [], nbd: [], meca: [] };
  data.tasks.forEach(function (t) {
    if (t.y !== 'FMS') return;
    var sk = streamOf[t.s];
    if (!sk) return;
    if (t.d) return; // only open items
    var overdue = t.p < now;
    streams[sk].push({
      sys: t.s, system: t.n, key: t.k, label: t.l, task: t.t, step: t.i == null ? null : t.i,
      planned: t.p, status: overdue ? 'overdue' : 'pending',
      daysOverdue: overdue ? Math.floor((now - t.p) / 86400000) : 0,
      who: (t.w || []).map(function (e) {
        var k = canonical[e];
        return { email: k || e, name: k ? nameOf[e] : e, registered: Boolean(k) };
      }),
      url: (data.bases[t.b] || '') + t.u
    });
  });
  Object.keys(streams).forEach(function (k) {
    streams[k].sort(function (a, b) {
      if ((a.status === 'overdue') !== (b.status === 'overdue')) return a.status === 'overdue' ? -1 : 1;
      return a.planned - b.planned;
    });
  });

  // Leads KPIs for the same dashboard — same source as getLeads.
  var allLeads = loadLeads_(false);
  var leadKpis = { total: allLeads.length, byStatus: {}, open: 0, converted: 0, lost: 0 };
  LEAD_STATUSES.forEach(function (s) { leadKpis.byStatus[s] = 0; });
  allLeads.forEach(function (l) {
    leadKpis.byStatus[l.status] = (leadKpis.byStatus[l.status] || 0) + 1;
    if (l.status === 'Converted') leadKpis.converted++;
    else if (l.status === 'Lost') leadKpis.lost++;
    else leadKpis.open++;
  });

  // Cross-source KPIs.
  var kpis = {
    leads: leadKpis,
    enquiry: streamStats_(streams.enquiry),
    nbd: streamStats_(streams.nbd),
    meca: streamStats_(streams.meca),
    openTotal: streams.enquiry.length + streams.nbd.length + streams.meca.length,
    overdueTotal: [streams.enquiry, streams.nbd, streams.meca]
      .reduce(function (s, arr) { return s + arr.filter(function (t) { return t.status === 'overdue'; }).length; }, 0)
  };

  // ---- Direct sheet-read path -------------------------------------------
  // The FMS-snapshot path above only sees systems that are registered as
  // FMSs in the Registry’s Systems tab. For CRM sources that live as
  // standalone sheets (not registered as FMSs), we also read the first
  // tab of each configured sheet directly by its Script-Property-provided
  // ID — so the Walk-in / NBD / MECA tabs show real row data even when
  // nothing matches in the snapshot. 50 rows per sheet max, to keep the
  // payload sane; the UI shows a "truncated" note when hit.
  var rawSheets = {
    enquiry: readRawCrmSheet_('CRM_WALKIN_ID'),
    nbd:     readRawCrmSheet_('CRM_NBD_ID'),
    meca:    readRawCrmSheet_('CRM_MECA_ID')
  };

  return {
    ok: true, range: { from: range.fromKey, to: range.toKey }, builtAt: data.builtAt,
    kpis: kpis, streams: streams, rawSheets: rawSheets,
    // Report which stream names were matched in the Registry snapshot (vs
    // found only via the direct sheet-read path).
    matched: Object.keys(CRM_STREAM_MATCHERS).reduce(function (acc, k) {
      acc[k] = streams[k].length > 0 || Object.keys(streamOf).some(function (sysId) { return streamOf[sysId] === k; });
      return acc;
    }, {})
  };
}

/**
 * Reads the first tab of the Script-Property-identified spreadsheet and
 * returns header + up to 50 rows for the CRM stream tab's direct-view.
 * Returns {configured:false} when the property isn't set, {error} on any
 * read failure (sheet not shared with mis@, wrong ID, etc.) — both cases
 * leave the UI free to render a helpful hint instead of crashing.
 */
function readRawCrmSheet_(propName) {
  var id = cfg_(propName);
  if (!id) return { configured: false, propName: propName };
  try {
    var ss = SpreadsheetApp.openById(id);
    var sh = ss.getSheets()[0];
    var lr = sh.getLastRow(), lc = sh.getLastColumn();
    if (lr < 1 || lc < 1) return { configured: true, id: id, name: ss.getName(), tab: sh.getName(), header: [], rows: [], totalRows: 0 };
    var header = sh.getRange(1, 1, 1, lc).getDisplayValues()[0];
    var cap = 50;
    var rowCount = Math.max(0, lr - 1);
    var rows = rowCount > 0 ? sh.getRange(2, 1, Math.min(cap, rowCount), lc).getDisplayValues() : [];
    return {
      configured: true, id: id, name: ss.getName(), tab: sh.getName(),
      header: header, rows: rows, totalRows: rowCount, truncated: rowCount > cap, cap: cap
    };
  } catch (e) {
    return { configured: true, id: id, error: String(e && e.message || e) };
  }
}

/**
 * One-time (or repeatable) introspection: read the first tab of each CRM
 * source spreadsheet by its Script-Property-configured ID and return its
 * headers + first SAMPLE_ROWS rows. Rohan runs this once from the frontend
 * (Admin/Owner only) so the exact column layout of NBD / Walk-In Enquiry /
 * MECA is visible without opening each sheet by hand — then the real
 * per-sheet CRM views can be built against those actual columns.
 *
 * Script Properties expected (set once from the Apps Script editor):
 *   CRM_NBD_ID     — the NBD spreadsheet ID
 *   CRM_WALKIN_ID  — the Walk-In Enquiry spreadsheet ID
 *   CRM_MECA_ID    — the MECA spreadsheet ID
 * Any missing property returns { missing: true } for that stream so the
 * UI can prompt Rohan to fill it in without the whole call failing.
 *
 *   crmIntrospect {session, sampleRows?} ->
 *     {ok, sheets: { nbd: {...}, walkin: {...}, meca: {...} }}
 */
function actionCrmIntrospect_(req) {
  // Widened from Admin/Owner only to the full CRM-page audience (Admin,
  // Owner, Manager, CRM) — introspection is read-only, the user is already
  // past the Portal Access matrix for #crm, and gating narrower was
  // leaving the "Inspect" button invisible for roles who had the CRM
  // page itself.
  var user = findPerson_(readSession_(req.session));
  if (['Admin', 'Owner', 'Manager', 'CRM'].indexOf(user.role) === -1) throw apiError_('forbidden');
  var n = Math.max(1, Math.min(20, Number(req.sampleRows) || 5));
  var defs = [
    { key: 'nbd',    propName: 'CRM_NBD_ID',    label: 'NBD' },
    { key: 'walkin', propName: 'CRM_WALKIN_ID', label: 'Walk-In Enquiry' },
    { key: 'meca',   propName: 'CRM_MECA_ID',   label: 'MECA' }
  ];
  var out = {};
  defs.forEach(function (d) {
    var id = cfg_(d.propName);
    if (!id) { out[d.key] = { label: d.label, missing: true, propName: d.propName }; return; }
    try {
      var ss = SpreadsheetApp.openById(id);
      out[d.key] = {
        label: d.label, id: id, name: ss.getName(),
        tabs: ss.getSheets().map(function (sh) {
          var lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
          var header = lastRow > 0 && lastCol > 0 ? sh.getRange(1, 1, 1, lastCol).getDisplayValues()[0] : [];
          var sample = lastRow > 1 ? sh.getRange(2, 1, Math.min(n, lastRow - 1), lastCol).getDisplayValues() : [];
          return { tab: sh.getName(), rows: lastRow, cols: lastCol, header: header, sample: sample };
        })
      };
    } catch (e) {
      out[d.key] = { label: d.label, id: id, error: String(e && e.message || e) };
    }
  });
  return { ok: true, sheets: out, sampleRows: n };
}

function streamStats_(list) {
  var overdue = list.filter(function (t) { return t.status === 'overdue'; }).length;
  var emails = {};
  list.forEach(function (t) {
    (t.who || []).forEach(function (w) { if (w.registered) emails[w.email] = true; });
  });
  return { open: list.length, overdue: overdue, people: Object.keys(emails).length };
}
