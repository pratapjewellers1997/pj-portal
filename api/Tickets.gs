/**
 * PJ Portal API — Ticket system (Phase 3B), replacing the removed chat.
 *
 * "Portal Tickets" tab in the Registry (created automatically, same pattern
 * as Portal Notices/Portal Access — see Social.gs / AccessControl.gs),
 * columns exactly: Ticket ID | Created By | Created At | Subject |
 * Description | Priority | Status | Assigned To | Department | Category |
 * Last Updated | Resolved At | Resolution Notes.
 *
 * Who can do what:
 *   Doer / CRM      : see and act only on tickets they created or are
 *                      assigned to (least-privilege default for any role
 *                      not explicitly listed as ticket-admin below — the
 *                      brief only named Doer for "own tickets only"; CRM
 *                      has no ticket-admin role of its own yet, so it gets
 *                      the same default until told otherwise)
 *   PC/Manager/Admin/Owner : see every ticket, can assign and resolve
 *
 * Auto-archive (Rohan's add-on, Dec 2026): a Resolved or Closed ticket
 * disappears from the active list 30 days after it was resolved/closed —
 * moved to "Portal Tickets Archive" first (never hard-deleted outright,
 * per the portal's existing "archive before delete" convention used for
 * chat purge), then removed from the active tab. Runs on a daily trigger
 * that must be created once from the Apps Script editor — call
 * setupTicketArchiveTrigger() there after deploying this file.
 *
 *   createTicket {session, subject, description, priority, department, category}
 *   getTickets   {session}               -> {ok, tickets, canManage, priorities, statuses, categories, departments}
 *   getTicket    {session, id}           -> {ok, ticket, canManage}
 *   updateTicket {session, id, subject?, description?, priority?, department?, category?}
 *   assignTicket {session, id, assignedTo}
 *   resolveTicket {session, id, resolutionNotes}
 *   closeTicket  {session, id}
 *
 * Unread badge (Phase 3C, no push notifications — just a count while the
 * person is on the portal): "Portal Ticket Reads" holds one row per person,
 * their own last-seen timestamp (simpler than Messages.gs's per-message
 * read receipts, which don't fit a list of tickets that keep changing
 * status — one high-water mark per person is enough for a badge count).
 * It's bumped to "now" every time #tickets is opened.
 *   unreadTickets    {session} -> {ok, unread}
 *   markTicketsSeen  {session} -> {ok}
 */

var TICKETS_TAB = 'Portal Tickets';
var TICKETS_ARCHIVE_TAB = 'Portal Tickets Archive';
var TICKETS_CACHE_SECONDS = 60;
var TICKET_ADMIN_ROLES = ['PC', 'Manager', 'Admin', 'Owner'];
var TICKET_ARCHIVE_AFTER_DAYS = 30;
var PRIORITIES = ['Low', 'Medium', 'High', 'Urgent'];
var STATUSES = ['Open', 'In Progress', 'Resolved', 'Closed'];
// Edit this list to add/remove ticket categories — no sheet or schema change needed.
var TICKET_CATEGORIES = ['IT', 'HR', 'Admin', 'Stock', 'Operations'];
var TICKET_LIMITS = { subject: 150, description: 2000, notes: 1000 };

/**
 * Suggested subjects per category — shown as a dropdown on the "Raise a
 * ticket" form so staff don't have to invent wording for common queries.
 * Not enforced: the form also has an "Other" option that unlocks a free-
 * text subject, and the server stores whatever came in (capped at
 * TICKET_LIMITS.subject). Add to these as common queries come up —
 * no sheet/schema change needed.
 *
 * Grouped per category: picking IT in the form narrows the subject
 * dropdown to the IT list. Categories missing from this map fall back to
 * the "Other" free-text input.
 */
var TICKET_SUBJECT_SUGGESTIONS = {
  IT: ['Login / password issue', 'Wi-Fi not working', 'Printer not working',
       'Barcode printer issue', 'Computer not booting', 'Software error',
       'Email not working', 'ERP / Tally issue', 'CCTV camera issue',
       'New software or access request'],
  HR: ['Leave request', 'Attendance correction', 'Salary / payslip query',
       'Document request (offer letter, ID card)', 'Loan / advance request',
       'Policy clarification', 'Onboarding / exit formalities'],
  Admin: ['Office supplies needed', 'Facility maintenance (AC, lights, plumbing)',
          'Housekeeping request', 'Vehicle / travel booking',
          'Visitor / courier handling', 'Furniture / fixture issue'],
  Stock: ['Stock count mismatch', 'HUID / hallmarking issue',
          'Item not found in system', 'Vendor delivery delay',
          'Damage or loss reported', 'SKU / tagging correction',
          'Transfer between showrooms'],
  Operations: ['Repair delay / follow-up', 'Customer complaint',
               'Billing / GST issue', 'Gold rate / price update',
               'Till / cash balance issue', 'Order delay',
               'URD / old-gold valuation query',
               'Photo shoot / handover issue']
};

function ticketHeaders_() {
  var cols = ['Ticket ID', 'Created By', 'Created At', 'Subject', 'Description', 'Priority', 'Status',
              'Assigned To', 'Department', 'Category', 'Last Updated', 'Resolved At', 'Resolution Notes'];
  HEADERS[TICKETS_TAB] = cols;
  HEADERS[TICKETS_ARCHIVE_TAB] = cols;
}

/* ================= Reads ================= */

/** createTicket {session, subject, description, priority, department, category} */
function actionCreateTicket_(req) {
  var user = findPerson_(readSession_(req.session));
  var subject = cleanText_(req.subject, TICKET_LIMITS.subject);
  if (!subject) throw apiError_('missing_fields');
  var description = cleanText_(req.description, TICKET_LIMITS.description);
  var priority = PRIORITIES.indexOf(req.priority) > -1 ? req.priority : 'Medium';
  var category = TICKET_CATEGORIES.indexOf(req.category) > -1 ? req.category : TICKET_CATEGORIES[0];
  var department = cleanText_(req.department, 60) || 'Other';

  return withLock_(function () {
    ticketHeaders_();
    var props = PropertiesService.getScriptProperties();
    var n = (Number(props.getProperty('TICKET_SEQ')) || 0) + 1;
    props.setProperty('TICKET_SEQ', String(n));
    var id = 'TKT-' + ('000' + n).slice(-3);
    var now = new Date();
    sheetOf_(TICKETS_TAB).appendRow([id, user.email, now, safeCell_(subject), safeCell_(description),
      priority, 'Open', '', safeCell_(department), category, now, '', '']);
    clearTicketsCache_();
    return { ok: true, id: id };
  });
}

/** getTickets {session} -> every ticket this person may see, newest first. */
function actionGetTickets_(req) {
  var user = findPerson_(readSession_(req.session));
  var canManage = TICKET_ADMIN_ROLES.indexOf(user.role) > -1;
  var names = ticketNames_();
  var list = loadTickets_(false)
    .filter(function (t) { return canManage || user.emails.indexOf(t.createdBy) > -1 || user.emails.indexOf(t.assignedTo) > -1; })
    .map(function (t) { return ticketOut_(t, names); })
    .sort(function (a, b) { return b.createdAt - a.createdAt; });
  return {
    ok: true, tickets: list, canManage: canManage,
    priorities: PRIORITIES, statuses: STATUSES, categories: TICKET_CATEGORIES, departments: ticketDepartments_(),
    people: ticketPeople_(), subjectSuggestions: TICKET_SUBJECT_SUGGESTIONS
  };
}

/** getTicket {session, id} -> one ticket, full detail. */
function actionGetTicket_(req) {
  var user = findPerson_(readSession_(req.session));
  var t = findTicket_(String(req.id || ''));
  var canManage = TICKET_ADMIN_ROLES.indexOf(user.role) > -1;
  if (!canManage && user.emails.indexOf(t.createdBy) === -1 && user.emails.indexOf(t.assignedTo) === -1) throw apiError_('forbidden');
  return { ok: true, ticket: ticketOut_(t, ticketNames_()), canManage: canManage, people: ticketPeople_() };
}

/* ================= Writes ================= */

/** updateTicket {session, id, subject?, description?, priority?, department?, category?} */
function actionUpdateTicket_(req) {
  var user = findPerson_(readSession_(req.session));
  var canManage = TICKET_ADMIN_ROLES.indexOf(user.role) > -1;
  return withTicketLock_(req.id, function (t, row) {
    if (!canManage && user.emails.indexOf(t.createdBy) === -1) throw apiError_('forbidden');
    var sh = sheetOf_(TICKETS_TAB);
    if (req.subject != null) { var s = cleanText_(req.subject, TICKET_LIMITS.subject); if (s) sh.getRange(row, 4).setValue(safeCell_(s)); }
    if (req.description != null) sh.getRange(row, 5).setValue(safeCell_(cleanText_(req.description, TICKET_LIMITS.description)));
    if (req.priority != null && PRIORITIES.indexOf(req.priority) > -1) sh.getRange(row, 6).setValue(req.priority);
    if (req.department != null) { var d = cleanText_(req.department, 60); if (d) sh.getRange(row, 9).setValue(safeCell_(d)); }
    if (req.category != null && TICKET_CATEGORIES.indexOf(req.category) > -1) sh.getRange(row, 10).setValue(req.category);
    sh.getRange(row, 11).setValue(new Date());
    return { ok: true };
  });
}

/** assignTicket {session, id, assignedTo} — PC/Manager/Admin/Owner only. */
function actionAssignTicket_(req) {
  var user = findPerson_(readSession_(req.session));
  if (TICKET_ADMIN_ROLES.indexOf(user.role) === -1) throw apiError_('forbidden');
  var assignee = normaliseEmail_(req.assignedTo);
  var target = loadPeople_(false).filter(function (p) {
    return p.active && p.emails.indexOf(assignee) > -1 && PORTAL_ROLES.indexOf(p.role) > -1;
  })[0];
  if (!target) throw apiError_('not_registered_person');
  return withTicketLock_(req.id, function (t, row) {
    var sh = sheetOf_(TICKETS_TAB);
    sh.getRange(row, 8).setValue(target.emails[0]);
    if (t.status === 'Open') sh.getRange(row, 7).setValue('In Progress');
    sh.getRange(row, 11).setValue(new Date());
    return { ok: true };
  });
}

/** resolveTicket {session, id, resolutionNotes} — ticket-admin roles or the assignee. */
function actionResolveTicket_(req) {
  var user = findPerson_(readSession_(req.session));
  return withTicketLock_(req.id, function (t, row) {
    var canManage = TICKET_ADMIN_ROLES.indexOf(user.role) > -1;
    if (!canManage && user.emails.indexOf(t.assignedTo) === -1) throw apiError_('forbidden');
    var sh = sheetOf_(TICKETS_TAB);
    var now = new Date();
    sh.getRange(row, 7).setValue('Resolved');
    sh.getRange(row, 11).setValue(now);
    sh.getRange(row, 12).setValue(now);
    sh.getRange(row, 13).setValue(safeCell_(cleanText_(req.resolutionNotes, TICKET_LIMITS.notes)));
    return { ok: true };
  });
}

/** closeTicket {session, id} — ticket-admin roles, the assignee, or the creator. */
function actionCloseTicket_(req) {
  var user = findPerson_(readSession_(req.session));
  return withTicketLock_(req.id, function (t, row) {
    var canManage = TICKET_ADMIN_ROLES.indexOf(user.role) > -1;
    if (!canManage && user.emails.indexOf(t.assignedTo) === -1 && user.emails.indexOf(t.createdBy) === -1) throw apiError_('forbidden');
    var sh = sheetOf_(TICKETS_TAB);
    var now = new Date();
    sh.getRange(row, 7).setValue('Closed');
    sh.getRange(row, 11).setValue(now);
    if (!t.resolvedAt) sh.getRange(row, 12).setValue(now); // closed without a formal resolve — starts the archive clock too
    return { ok: true };
  });
}

/* ================= Unread badge (Phase 3C) ================= */

var TICKET_READS_TAB = 'Portal Ticket Reads';
function ticketReadsHeaders_() { HEADERS[TICKET_READS_TAB] = ['Email', 'Last Seen At']; }

/** unreadTickets {session} -> count of this person's visible tickets updated since their last visit. */
function actionUnreadTickets_(req) {
  var user = findPerson_(readSession_(req.session));
  var canManage = TICKET_ADMIN_ROLES.indexOf(user.role) > -1;
  var lastSeen = Math.max.apply(null, [0].concat(user.emails.map(getTicketsLastSeen_)));
  var n = loadTickets_(false).filter(function (t) {
    return (canManage || user.emails.indexOf(t.createdBy) > -1 || user.emails.indexOf(t.assignedTo) > -1) && t.updatedAt > lastSeen;
  }).length;
  return { ok: true, unread: n };
}

/** markTicketsSeen {session}: called when #tickets opens. */
function actionMarkTicketsSeen_(req) {
  var user = findPerson_(readSession_(req.session));
  setTicketsLastSeen_(user.email);
  return { ok: true };
}

function getTicketsLastSeen_(email) {
  ticketReadsHeaders_();
  var sh = sheetOf_(TICKET_READS_TAB);
  if (sh.getLastRow() < 2) return 0;
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
  for (var i = 0; i < rows.length; i++) if (normaliseEmail_(rows[i][0]) === email) return toMs_(rows[i][1]) || 0;
  return 0;
}

function setTicketsLastSeen_(email) {
  return withLock_(function () {
    ticketReadsHeaders_();
    var sh = sheetOf_(TICKET_READS_TAB);
    var now = new Date();
    if (sh.getLastRow() > 1) {
      var ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
      for (var i = 0; i < ids.length; i++) {
        if (normaliseEmail_(ids[i][0]) === email) { sh.getRange(i + 2, 2).setValue(now); return; }
      }
    }
    sh.appendRow([email, now]);
  });
}

/* ================= Helpers ================= */

function withTicketLock_(id, fn) {
  id = String(id || '');
  return withLock_(function () {
    var t = findTicket_(id);
    var result = fn(t, t.row);
    clearTicketsCache_();
    return result;
  });
}

function findTicket_(id) {
  if (!/^TKT-\d{3,6}$/.test(id)) throw apiError_('bad_request');
  var t = loadTickets_(true).filter(function (x) { return x.id === id; })[0];
  if (!t) throw apiError_('not_found');
  return t;
}

/** Every category's department suggestion list = the Registry's own Function
 *  groups (Command.gs's loadSystemGroups_), so Tickets uses the same idea of
 *  "department" the Command Center rolls up by — no separate list to maintain. */
function ticketDepartments_() {
  var seen = {};
  var g = loadSystemGroups_();
  Object.keys(g).forEach(function (id) { seen[g[id].group] = true; });
  var list = Object.keys(seen);
  if (list.length) { list.push('Other'); return list.sort(); }
  return ['Daily routine', 'Orders and repair', 'Stock and purchase', 'Sales and customer',
          'Money and compliance', 'People', 'Content and marketing', 'Analytics', 'Other'];
}

function ticketNames_() {
  var names = {};
  loadPeople_(false).forEach(function (p) { p.emails.forEach(function (e) { names[e] = p.name; }); });
  return names;
}

/** Active, registered staff — for the "assign to" / "assigned to" pickers. */
function ticketPeople_() {
  return loadPeople_(false)
    .filter(function (p) { return p.active && PORTAL_ROLES.indexOf(p.role) > -1 && p.accountType !== 'Alias'; })
    .map(function (p) { return { email: p.emails[0], name: p.name, role: p.role }; })
    .sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
}

function ticketOut_(t, names) {
  return {
    id: t.id, createdBy: t.createdBy, createdByName: names[t.createdBy] || t.createdBy, createdAt: t.createdAt,
    subject: t.subject, description: t.description, priority: t.priority, status: t.status,
    assignedTo: t.assignedTo, assignedToName: t.assignedTo ? (names[t.assignedTo] || t.assignedTo) : '',
    department: t.department, category: t.category, updatedAt: t.updatedAt, resolvedAt: t.resolvedAt,
    resolutionNotes: t.resolutionNotes
  };
}

/** Reads "Portal Tickets" (not the archive — archived tickets are gone from
 *  every action by design). Cached 60s, cleared on every write. */
function loadTickets_(fresh) {
  var cache = CacheService.getScriptCache();
  if (!fresh) {
    var hit = cache.get('tickets_v1');
    if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  }
  ticketHeaders_();
  var sh = sheetOf_(TICKETS_TAB);
  var out = [];
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, HEADERS[TICKETS_TAB].length).getValues().forEach(function (r, i) {
      if (!r[0]) return;
      out.push({
        id: String(r[0]), createdBy: normaliseEmail_(r[1]), createdAt: toMs_(r[2]) || 0,
        subject: unescapeCell_(r[3]), description: unescapeCell_(r[4]), priority: String(r[5] || 'Medium'),
        status: String(r[6] || 'Open'), assignedTo: normaliseEmail_(r[7]), department: unescapeCell_(r[8]),
        category: String(r[9] || ''), updatedAt: toMs_(r[10]) || 0, resolvedAt: toMs_(r[11]) || null,
        resolutionNotes: unescapeCell_(r[12]), row: i + 2
      });
    });
  }
  try { cache.put('tickets_v1', JSON.stringify(out), TICKETS_CACHE_SECONDS); } catch (e) {}
  return out;
}

function clearTicketsCache_() { CacheService.getScriptCache().remove('tickets_v1'); }

/** Undoes safeCell_'s leading-quote escape when reading a cell back out. */
function unescapeCell_(v) { return String(v == null ? '' : v).replace(/^'(?=[=+\-@])/, ''); }

/**
 * Daily job (set up once): Resolved/Closed tickets whose Resolved At is more
 * than TICKET_ARCHIVE_AFTER_DAYS old are copied to "Portal Tickets Archive"
 * and removed from the active tab — never dropped outright, same
 * archive-before-delete rule the old chat purge used.
 */
function purgeResolvedTickets_() {
  ticketHeaders_();
  var cutoff = Date.now() - TICKET_ARCHIVE_AFTER_DAYS * 24 * 60 * 60 * 1000;
  return withLock_(function () {
    var sh = sheetOf_(TICKETS_TAB);
    if (sh.getLastRow() < 2) return { archived: 0 };
    var nCols = HEADERS[TICKETS_TAB].length;
    var values = sh.getRange(2, 1, sh.getLastRow() - 1, nCols).getValues();
    var toArchive = [], keepRows = [];
    values.forEach(function (r) {
      var status = String(r[6] || ''), resolvedAt = toMs_(r[11]);
      if ((status === 'Resolved' || status === 'Closed') && resolvedAt && resolvedAt < cutoff) toArchive.push(r);
      else keepRows.push(r);
    });
    if (!toArchive.length) return { archived: 0 };
    var archiveSh = sheetOf_(TICKETS_ARCHIVE_TAB);
    archiveSh.getRange(archiveSh.getLastRow() + 1, 1, toArchive.length, nCols).setValues(toArchive);
    sh.getRange(2, 1, sh.getLastRow() - 1, nCols).clearContent();
    if (keepRows.length) sh.getRange(2, 1, keepRows.length, nCols).setValues(keepRows);
    clearTicketsCache_();
    console.log('purgeResolvedTickets_: archived ' + toArchive.length + ' ticket(s)');
    return { archived: toArchive.length };
  });
}

/** Run once from the Apps Script editor after deploying this file. */
function setupTicketArchiveTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'purgeResolvedTickets_') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('purgeResolvedTickets_').timeBased().everyDays(1).atHour(2).inTimezone(TZ).create();
  Logger.log('Daily ticket-archive trigger created (runs ~2am IST).');
}
