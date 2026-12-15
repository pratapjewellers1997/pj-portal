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

/**
 * crmDashboard {session, from, to, mode?, streamKey?, showAll?}
 *   mode: 'summary' | 'full' (default 'full')
 *     'summary' omits the big pending/form/visits arrays and returns
 *     only counts per stream — used by Overview for instant load.
 *   streamKey: 'enquiry' | 'nbd' | 'meca' (optional)
 *     If set, only that stream's sheet is opened; the other two are
 *     skipped. Used by the per-stream tabs to avoid loading all three.
 *   showAll: true | false (default false for non-admins, true for admins)
 *     Admin/Owner/Manager/PC may pass showAll=true to see everyone's
 *     data. Everyone else sees only their own.
 */
function actionCrmDashboard_(req) {
  var t0 = Date.now();
  var timings = {};
  var tick = function (label, from) { timings[label] = Date.now() - from; };

  var user = requireCrm_(req); tick('auth', t0);
  var range = parseRange_(req.from, req.to);
  var wantStream = String(req.streamKey || '').trim();
  var summaryOnly = req.mode === 'summary';
  // "Fast path" = any call that is summary OR per-stream. Those don't need the
  // portal-wide snapshot, the Registry Feed tab (for streams-map name matching),
  // the People tab (for stream task co-doer lookup), or the streams map at all.
  // This is the critical speed fix — those three lookups + the Work snapshot
  // were running on every CRM load even though nothing on the page uses them.
  var fastPath = summaryOnly || Boolean(wantStream);

  var data = null;
  if (!fastPath) {
    var t1 = Date.now();
    data = range.historic ? loadHistory_(range)
      : (loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_());
    if (!data) throw apiError_('busy');
    tick('snapshot', t1);
  } else {
    data = { bases: {}, items: {}, tasks: [], builtAt: new Date().toISOString() };
  }
  var now = Date.now();

  // Build the streams-map (snapshot-matched systems) only on the full, non-
  // fastPath call. Fast paths get streams: {enquiry:[], nbd:[], meca:[]}.
  var streams = { enquiry: [], nbd: [], meca: [] };
  if (!fastPath) {
    var t2 = Date.now();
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
    var people = loadPeople_(false).filter(function (p) {
      return p.active && PORTAL_ROLES.indexOf(p.role) > -1 && p.accountType !== 'Alias';
    });
    var canonical = {}, nameOf = {};
    people.forEach(function (p) { p.emails.forEach(function (e) { canonical[e] = p.emails[0]; nameOf[e] = p.name; }); });
    data.tasks.forEach(function (t) {
      if (t.y !== 'FMS') return;
      var sk = streamOf[t.s];
      if (!sk) return;
      if (t.d) return;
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
    tick('streamsMap', t2);
  }

  // Leads KPIs — only load when needed. Skip for per-stream fast-path calls
  // (the stream tabs don't show lead data), include for summary (Overview)
  // and full loads.
  var leadKpis = { total: 0, byStatus: {}, open: 0, converted: 0, lost: 0 };
  if (!wantStream) {
    var tL = Date.now();
    var allLeads = loadLeads_(false);
    leadKpis.total = allLeads.length;
    LEAD_STATUSES.forEach(function (s) { leadKpis.byStatus[s] = 0; });
    allLeads.forEach(function (l) {
      leadKpis.byStatus[l.status] = (leadKpis.byStatus[l.status] || 0) + 1;
      if (l.status === 'Converted') leadKpis.converted++;
      else if (l.status === 'Lost') leadKpis.lost++;
      else leadKpis.open++;
    });
    tick('leads', tL);
  }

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
  // Cached server-side (CRM_STREAM_CACHE_SECONDS) so Overview is fast on a
  // reload. If req.streamKey is set we only load THAT stream's data (saves
  // opening the other two spreadsheets). If req.mode === 'summary' we
  // return just the counts per stream and skip the big arrays (makes
  // Overview snappy even on first paint). wantStream + summaryOnly are
  // declared at the top of the function so the snapshot gate can see them.
  var rawSheets = {};
  if (!wantStream || wantStream === 'enquiry') { var tE = Date.now(); rawSheets.enquiry = readFmsStreamSheet_('CRM_WALKIN_ID', 'walkin'); tick('readWalkin', tE); }
  if (!wantStream || wantStream === 'nbd')     { var tN = Date.now(); rawSheets.nbd     = readFmsStreamSheet_('CRM_NBD_ID',    'nbd');    tick('readNbd', tN); }
  if (!wantStream || wantStream === 'meca')    { var tM = Date.now(); rawSheets.meca    = readMecaStreamSheet_('CRM_MECA_ID');            tick('readMeca', tM); }

  // ---- Doer filtering ---------------------------------------------------
  // Admin / Owner / Manager / PC see everyone's data BY DEFAULT (they
  // monitor the team — that's the normal MNC-CRM behaviour, and if we
  // default them to "mine only" they see nothing because their name
  // isn't any doer's name). They can pass showAll=false explicitly to
  // see only their own. Non-admin CRM users are always filtered to
  // their own — showAll is ignored for them.
  var isAdmin = isCrmAdminRole_(user.role);
  var showAll = isAdmin ? (req.showAll !== false) : false;
  if (!showAll) {
    Object.keys(rawSheets).forEach(function (k) {
      if (rawSheets[k] && rawSheets[k].configured && !rawSheets[k].error) {
        rawSheets[k] = filterStreamForDoer_(rawSheets[k], user);
      }
    });
  }
  if (summaryOnly) {
    Object.keys(rawSheets).forEach(function (k) {
      var s = rawSheets[k];
      if (s && s.configured && !s.error) rawSheets[k] = streamToSummary_(s);
    });
  }

  tick('total', t0);
  return {
    ok: true, range: { from: range.fromKey, to: range.toKey }, builtAt: data.builtAt,
    kpis: kpis, streams: streams, rawSheets: rawSheets,
    canShowAll: isCrmAdminRole_(user.role),
    showAll: showAll,
    user: { email: user.email, name: user.name, role: user.role },
    // Per-phase timings (ms) so the UI can show "loaded in Xs" and tell cold
    // reads apart from cache hits. Shown to Admin/Owner only in the UI.
    timings: timings,
    // matched field removed from fast-path responses (streams-map isn't built
    // on fast paths; non-fast paths still see matches via streams[k].length).
    matched: { enquiry: streams.enquiry.length > 0, nbd: streams.nbd.length > 0, meca: streams.meca.length > 0 }
  };
}

/* ================= Structured CRM stream readers ================= */

var CRM_RECORD_CAP = 300;              // max enquiries returned per stream
var CRM_PENDING_CAP = 200;             // max pending follow-ups per stream
var CRM_STREAM_CACHE_SECONDS = 180;    // cache raw sheet read for 3 minutes
var CRM_ADMIN_ROLES = ['Admin', 'Owner', 'Manager', 'PC'];
function isCrmAdminRole_(role) { return CRM_ADMIN_ROLES.indexOf(role) > -1; }

/**
 * Read with a 3-minute cache. Each stream caches independently. We skip
 * the cache if the result was an error (so a transient failure doesn't
 * stick). Keep the cache small (CacheService items cap at 100 KB) by
 * capping records already in the readers.
 */
function readFmsStreamCached_(propName, streamKey) {
  var cache = CacheService.getScriptCache();
  var cacheKey = 'crmfms_' + streamKey + '_v3';
  var hit = cache.get(cacheKey);
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  var result = readFmsStreamSheetUncached_(propName, streamKey);
  if (result && result.configured && !result.error) {
    try { cache.put(cacheKey, JSON.stringify(result), CRM_STREAM_CACHE_SECONDS); } catch (e) {}
  }
  return result;
}
function readMecaStreamCached_(propName) {
  var cache = CacheService.getScriptCache();
  var cacheKey = 'crmmeca_v3';
  var hit = cache.get(cacheKey);
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  var result = readMecaStreamSheetUncached_(propName);
  if (result && result.configured && !result.error) {
    try { cache.put(cacheKey, JSON.stringify(result), CRM_STREAM_CACHE_SECONDS); } catch (e) {}
  }
  return result;
}
// Public names callers use — cached by default. Uncached variants are
// below, invoked via the Cached_ wrappers.
function readFmsStreamSheet_(propName, streamKey) { return readFmsStreamCached_(propName, streamKey); }
function readMecaStreamSheet_(propName)            { return readMecaStreamCached_(propName); }

/**
 * Keep only the items this user is responsible for. Match is deliberately
 * generous: pending.doerEmail against any of the user's registered emails
 * (canonical + aliases), pending.doerName against user.name (case-
 * insensitive), and for Form responses the record.assignTo / handledBy
 * against user.name. That covers the two different ways the sheets name
 * people (email in Doer Emails / DB_Format; name in Form responses 1).
 */
function filterStreamForDoer_(stream, user) {
  if (!stream) return stream;
  if (stream.streamKey === 'meca') return stream; // MECA has no doer yet (log-only)
  var emails = (user.emails || []).map(function (e) { return String(e || '').toLowerCase(); });
  var lname = String(user.name || '').toLowerCase().trim();
  var matchDoer = function (p) {
    var de = String(p.doerEmail || '').toLowerCase();
    if (de && emails.indexOf(de) > -1) return true;
    var dn = String(p.doerName || '').toLowerCase().trim();
    if (dn && dn === lname) return true;
    // Treat the first word of each as a looser match for common cases ("Priya" / "Priya Bankar")
    if (dn && lname && (dn.split(/\s+/)[0] === lname.split(/\s+/)[0])) return true;
    return false;
  };
  var matchRec = function (r) {
    var a = String(r.assignTo || '').toLowerCase().trim();
    var h = String(r.handledBy || '').toLowerCase().trim();
    if (a && a === lname) return true;
    if (h && h === lname) return true;
    if (lname) {
      var firstName = lname.split(/\s+/)[0];
      if (a && a.split(/\s+/)[0] === firstName) return true;
      if (h && h.split(/\s+/)[0] === firstName) return true;
    }
    return false;
  };
  var pending = (stream.pending || []).filter(matchDoer);
  var form = (stream.form || []).filter(matchRec);
  // Recompute KPIs for the filtered view
  var overdue = pending.filter(function (p) { return p.overdue; }).length;
  var byDoer = {};
  pending.forEach(function (p) { byDoer[p.doerName || 'Unassigned'] = (byDoer[p.doerName || 'Unassigned'] || 0) + 1; });
  var kpis = Object.assign({}, stream.kpis, {
    total: form.length,
    openFollowups: pending.length,
    overdue: overdue,
    byDoer: Object.keys(byDoer).map(function (k) { return { name: k, count: byDoer[k] }; })
      .sort(function (a, b) { return b.count - a.count; })
  });
  var out = Object.assign({}, stream, { form: form, pending: pending, kpis: kpis, filteredForDoer: true });
  // Pipeline too — rebuild from the filtered form + pending so counts match
  out.pipeline = buildFmsPipeline_(form, pending, stream.streamKey);
  return out;
}

/** Drop the big arrays; keep only the KPIs + pipeline for Overview summary mode. */
function streamToSummary_(stream) {
  if (!stream) return stream;
  return Object.assign({}, stream, { form: undefined, pending: undefined, visits: undefined, pipeline: stream.pipeline });
}

/**
 * Reads one of the FMS-style workflow sheets (NBD or Walk-In Enquiry).
 * Both follow the same architecture after Rohan's introspection:
 *   Form responses 1 — raw intake, one row per enquiry (12 cols)
 *   Data             — step-submission log, one row per (key, step)
 *   DB_Format        — pre-built pending-follow-up queue (used as-is)
 *   FMS              — formula-driven combined view (we don't re-parse it,
 *                      we rebuild the parts we need from Form responses + Data)
 * Returns a structured per-stream object the UI renders as a full
 * dashboard (KPIs / pipeline / pending / records). On a missing Script
 * Property, returns { configured: false, propName }. On any error,
 * returns { configured: true, error }. Both leave the UI free to render
 * a helpful hint instead of crashing.
 *
 * streamKey is 'walkin' or 'nbd' — used to switch the small per-stream
 * differences (Walk-In has "Assign To" in col K, NBD has "Customer
 * Priority"; step counts and names differ).
 */
function readFmsStreamSheetUncached_(propName, streamKey) {
  var id = cfg_(propName);
  if (!id) return { configured: false, propName: propName, streamKey: streamKey };
  try {
    var ss = SpreadsheetApp.openById(id);
    var form    = readFormResponses_(ss, streamKey);
    var pending = readDbFormatPending_(ss);
    var kpis    = computeFmsKpis_(ss, form, pending, streamKey);
    var pipe    = buildFmsPipeline_(form, pending, streamKey);
    // Phase C shadow mode: for NBD only, run the generic reader in parallel
    // and log counts to Portal Health. Wrapped in try/catch — never affects
    // the real return value. See api/Shadow.gs for the comparison logic.
    if (streamKey === 'nbd') {
      try { shadowCompareNbd_(id, form, pending); } catch (e) { /* non-fatal */ }
    }
    return {
      configured: true, id: id, name: ss.getName(), streamKey: streamKey,
      form: form, pending: pending, kpis: kpis, pipeline: pipe
    };
  } catch (e) {
    return { configured: true, id: id, streamKey: streamKey, error: String(e && e.message || e) };
  }
}

/**
 * Cache warmer. Call once from the Apps Script editor to install a
 * 5-minute time-based trigger that keeps the three CRM stream caches
 * warm. Without it, the first Overview/stream hit after a cache expiry
 * triggers three cold sheet-opens which can take several seconds. With
 * it, the trigger does those reads in the background every 5 minutes, so
 * users always land on a warm cache. Safe to re-run: clears any existing
 * trigger for the same function before creating a new one.
 */
function setupCrmCacheWarmer() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'warmCrmCaches_') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('warmCrmCaches_').timeBased().everyMinutes(5).create();
  Logger.log('CRM cache warmer installed (runs every 5 minutes).');
  warmCrmCaches_(); // warm immediately
}

/** Called by the time-based trigger. Forces a fresh read of each stream
 *  and lets the CacheService layer store it for the next 3 minutes. */
function warmCrmCaches_() {
  var cache = CacheService.getScriptCache();
  cache.removeAll(['crmfms_walkin_v3', 'crmfms_nbd_v3', 'crmmeca_v3']);
  try { readFmsStreamSheet_('CRM_WALKIN_ID', 'walkin'); } catch (e) { Logger.log('warm walkin: ' + e); }
  try { readFmsStreamSheet_('CRM_NBD_ID',    'nbd');    } catch (e) { Logger.log('warm nbd: ' + e); }
  try { readMecaStreamSheet_('CRM_MECA_ID');            } catch (e) { Logger.log('warm meca: ' + e); }
  Logger.log('CRM caches warmed');
}

/** MECA is a bare visit log (Form responses 1 only), no workflow. */
function readMecaStreamSheetUncached_(propName) {
  var id = cfg_(propName);
  if (!id) return { configured: false, propName: propName, streamKey: 'meca' };
  try {
    var ss = SpreadsheetApp.openById(id);
    var sh = ss.getSheetByName('Form responses 1') || ss.getSheets()[0];
    var lr = sh.getLastRow(), lc = sh.getLastColumn();
    if (lr < 2) return { configured: true, id: id, name: ss.getName(), streamKey: 'meca', visits: [], kpis: emptyMecaKpis_() };
    var rows = sh.getRange(2, 1, lr - 1, Math.max(lc, 11)).getDisplayValues();
    var visits = rows.filter(function (r) { return r[0] || r[1] || r[3]; }).map(function (r) {
      return {
        at: r[0] || '', firstName: String(r[1] || '').trim(), lastName: String(r[2] || '').trim(),
        mobile: String(r[3] || ''), salesPerson: String(r[4] || '').trim(),
        visitedDate: r[5] || '', convertedDate: r[6] || '',
        article: String(r[7] || '').trim(), purity: String(r[8] || '').trim(),
        timeSpent: Number(r[9]) || 0, voucher: String(r[10] || '').trim(),
        converted: Boolean(r[6])
      };
    });
    return { configured: true, id: id, name: ss.getName(), streamKey: 'meca',
             visits: visits.slice(0, CRM_RECORD_CAP), total: visits.length, kpis: computeMecaKpis_(visits) };
  } catch (e) {
    return { configured: true, id: id, streamKey: 'meca', error: String(e && e.message || e) };
  }
}

/* ---- Form responses 1 reader (NBD + Walk-In) ---- */

function readFormResponses_(ss, streamKey) {
  var sh = ss.getSheetByName('Form responses 1');
  if (!sh) return [];
  var lr = sh.getLastRow(), lc = sh.getLastColumn();
  if (lr < 2) return [];
  var cols = Math.max(lc, 12);
  var values = sh.getRange(2, 1, lr - 1, cols).getDisplayValues();
  return values.filter(function (r) { return r[0] && (r[1] || r[3]); }).map(function (r) {
    var record = {
      at:          r[0] || '',
      firstName:   String(r[1] || '').trim(),
      lastName:    String(r[2] || '').trim(),
      mobile:      String(r[3] || ''),
      enquiryFor:  String(r[4] || '').trim(),
      purity:      String(r[5] || '').trim(),
      comment:     String(r[6] || '').trim(),
      dateColumn:  r[7] || '',                        // "Contact Date" (NBD) / "Visited Date" (Walk-In)
      customerType: String(r[8] || '').trim(),
      handledBy:   String(r[9] || '').trim(),
      // Col K differs: Walk-In has "Assign To", NBD has "Via"
      // Col L differs: Walk-In has "Via", NBD has "Customer Priority"
      colK:        String(r[10] || '').trim(),
      colL:        String(r[11] || '').trim()
    };
    if (streamKey === 'walkin') {
      record.assignTo = record.colK;
      record.via = record.colL;
      record.priority = '';
    } else { // nbd
      record.assignTo = '';
      record.via = record.colK;
      record.priority = record.colL;
    }
    record.name = (record.firstName + ' ' + record.lastName).trim();
    record.key = record.name + '-' + record.mobile + '-' + record.enquiryFor;
    return record;
  });
}

/* ---- DB_Format reader (NBD + Walk-In) ---- */

function readDbFormatPending_(ss) {
  var sh = ss.getSheetByName('DB_Format');
  if (!sh) return [];
  var lr = sh.getLastRow();
  if (lr < 2) return [];
  // DB_Format has 10-19 columns depending on the sheet. We read as wide as the sheet is
  // but only the first 10 are reliable across both NBD and Walk-In (A-J).
  var lc = Math.max(10, sh.getLastColumn());
  var values = sh.getRange(2, 1, lr - 1, lc).getDisplayValues();
  var now = new Date();
  return values.filter(function (r) { return r[0] && r[1]; }).map(function (r) {
    var planned = toMs_(r[1]);
    var overdue = planned && planned < now.getTime();
    var dayMs = 86400000;
    return {
      key:        String(r[0] || '').trim(),
      planned:    planned || 0,
      step:       String(r[2] || '').trim(),
      how:        String(r[3] || '').trim(),
      link:       String(r[5] || ''),
      forPc:      String(r[6] || '').trim(),
      doerEmail:  String(r[8] || '').trim() || String(r[7] || '').trim(),
      doerName:   String(r[9] || '').trim() || String(r[4] || '').trim(),
      overdue:    overdue,
      daysOverdue: overdue ? Math.floor((now.getTime() - planned) / dayMs) : 0
    };
  }).slice(0, CRM_PENDING_CAP).sort(function (a, b) {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    return a.planned - b.planned;
  });
}

/* ---- FMS pipeline + KPIs ---- */

var WALKIN_STAGES = [
  { id: 'new',        label: 'New' },
  { id: 'called',     label: 'Called (S1)' },
  { id: 'converted1', label: 'Converted at S1' },
  { id: 'followup',   label: 'In follow-up' },
  { id: 'visited',    label: 'Visited (S5)' },
  { id: 'sold',       label: 'Converted' }
];
var NBD_STAGES = [
  { id: 'new',        label: 'New' },
  { id: 'called',     label: 'Called (S1)' },
  { id: 'interested', label: 'Interested' },
  { id: 'followup',   label: 'In follow-up' },
  { id: 'visited',    label: 'Visited' }
];

/**
 * Builds the per-stage count by reading the Data tab's step-submissions
 * for each enquiry and deriving a current stage. Not exact in all cases
 * (the FMS formulas have subtle rules) but close enough for a dashboard
 * stage count — the real source of truth for a single enquiry remains its
 * row in the FMS tab (which the user can open via the link).
 */
function buildFmsPipeline_(form, pending, streamKey) {
  var data = {}; // key -> { S1: 'Yes'|'No'|null, S2: ..., ... }
  var ss;
  try { ss = SpreadsheetApp.openById(form.sourceId || ''); } catch (e) {} // noop, we re-read below
  // We'll derive stage from pending + form heuristics instead of re-opening.
  // pending has step names per key; absence of pending means either not-started or already-converted.
  var pendingByKey = {};
  pending.forEach(function (p) { (pendingByKey[p.key] = pendingByKey[p.key] || []).push(p); });

  var stages = streamKey === 'walkin' ? WALKIN_STAGES : NBD_STAGES;
  var buckets = {};
  stages.forEach(function (s) { buckets[s.id] = 0; });

  form.forEach(function (rec) {
    var ps = pendingByKey[rec.key] || [];
    var stepNames = ps.map(function (p) { return p.step.toLowerCase(); });
    // Rough stage derivation (good enough for a dashboard glance)
    if (streamKey === 'walkin') {
      if (stepNames.some(function (s) { return s.indexOf('converted at first') > -1; })) buckets.new++;
      else if (stepNames.some(function (s) { return s.indexOf('follow up') > -1 || s.indexOf('2nd follow') > -1; })) buckets.followup++;
      else if (stepNames.some(function (s) { return s.indexOf('customer visit') > -1 || s.indexOf('ready to visit') > -1; })) buckets.called++;
      else if (stepNames.some(function (s) { return s.indexOf('convert to a sale') > -1; })) buckets.visited++;
      else if (stepNames.some(function (s) { return s.indexOf('meca') > -1; })) buckets.sold++;
      else buckets.converted1++;              // no pending steps — either converted at S1 or workflow ended
    } else { // nbd
      if (stepNames.some(function (s) { return s.indexOf('sales co-ordinator') > -1 || s.indexOf('sales coordinator') > -1; })) buckets.new++;
      else if (stepNames.some(function (s) { return s.indexOf('first follow') > -1 || s.indexOf('second follow') > -1; })) buckets.followup++;
      else if (stepNames.some(function (s) { return s.indexOf('interested in visiting') > -1; })) buckets.interested++;
      else if (stepNames.some(function (s) { return s.indexOf('visit the store') > -1; })) buckets.called++;
      else if (stepNames.some(function (s) { return s.indexOf('enquiry form') > -1 || s.indexOf('fill the') > -1; })) buckets.visited++;
      else buckets.called++;                  // no pending — call presumably done, workflow ended
    }
  });

  return stages.map(function (s) { return { id: s.id, label: s.label, count: buckets[s.id] }; });
}

function computeFmsKpis_(ss, form, pending, streamKey) {
  var overdue = pending.filter(function (p) { return p.overdue; }).length;
  var byDoer = {};
  pending.forEach(function (p) { byDoer[p.doerName || 'Unassigned'] = (byDoer[p.doerName || 'Unassigned'] || 0) + 1; });
  // Simple conversion signal: the Data tab's S1 Yes count (converted at first meeting for Walk-In;
  // for NBD, S1 Yes means the coordinator got a productive call).
  var converted = 0;
  try {
    var dataSh = ss.getSheetByName('Data');
    if (dataSh && dataSh.getLastRow() > 1) {
      var yesCol = streamKey === 'walkin' ? 3 : 14; // Walk-In: D (col 4, idx 3); NBD: O (col 15, idx 14)
      var dataRows = dataSh.getRange(2, 1, dataSh.getLastRow() - 1, Math.max(yesCol + 1, 15)).getDisplayValues();
      converted = dataRows.filter(function (r) {
        var step = String(r[1] || '').trim();
        return step === 'S1' && String(r[yesCol] || '').trim().toLowerCase() === 'yes';
      }).length;
    }
  } catch (e) { /* optional metric */ }
  return {
    total: form.length,
    openFollowups: pending.length,
    overdue: overdue,
    converted: converted,
    conversionRate: form.length ? Math.round((converted / form.length) * 100) : 0,
    byDoer: Object.keys(byDoer).map(function (k) { return { name: k, count: byDoer[k] }; })
      .sort(function (a, b) { return b.count - a.count; })
  };
}

/* ---- MECA KPIs ---- */

function emptyMecaKpis_() {
  return { total: 0, converted: 0, open: 0, conversionRate: 0, avgTimeSpent: 0, bySalesperson: [], byArticle: [] };
}

function computeMecaKpis_(visits) {
  var converted = visits.filter(function (v) { return v.converted; }).length;
  var open = visits.length - converted;
  var totalTime = visits.reduce(function (s, v) { return s + (v.timeSpent || 0); }, 0);
  var bySp = {}, byArt = {};
  visits.forEach(function (v) {
    var sp = v.salesPerson || 'Unknown';
    bySp[sp] = bySp[sp] || { visits: 0, converted: 0 };
    bySp[sp].visits++; if (v.converted) bySp[sp].converted++;
    var a = v.article || 'Unknown';
    byArt[a] = byArt[a] || { visits: 0, converted: 0 };
    byArt[a].visits++; if (v.converted) byArt[a].converted++;
  });
  var toList = function (m) {
    return Object.keys(m).map(function (k) {
      return { name: k, visits: m[k].visits, converted: m[k].converted,
               rate: m[k].visits ? Math.round((m[k].converted / m[k].visits) * 100) : 0 };
    }).sort(function (a, b) { return b.visits - a.visits; });
  };
  return {
    total: visits.length, converted: converted, open: open,
    conversionRate: visits.length ? Math.round((converted / visits.length) * 100) : 0,
    avgTimeSpent: visits.length ? Math.round(totalTime / visits.length) : 0,
    bySalesperson: toList(bySp), byArticle: toList(byArt)
  };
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
