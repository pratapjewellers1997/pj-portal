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
