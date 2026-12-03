/**
 * PJ Portal API — Admin/Owner Command Center (Phase 1B, rebuilt).
 *
 * Previously returned counts only. Now returns the actual open tasks too
 * (with task text, system, planned date, co-doers, source URL) so the
 * owner/admin can walk up to a specific person and say "what's happening
 * with order #1234", not "you have 7 pending". Counts are still here —
 * they're the overview glance — and the task list is what you follow up
 * from.
 *
 * Reads the same snapshot Work.gs builds (buildSnapshotLocked_ /
 * loadSnapshot_ / loadHistory_) and the same Feed tab buildPortal_ reads.
 * No new data source, nothing written.
 *
 *   command {session, from, to} ->
 *     {ok, range, builtAt, totals, staff, groups, tasks, hotspots}
 *   Admin / Owner only.
 */

var COMMAND_TASK_CAP = 400; // Hard cap on tasks returned in one response
var HOTSPOT_OVERDUE_DAYS = 7; // Overdue by this many days or more => hotspot

/** command {session, from, to} */
function actionCommand_(req) {
  var user = findPerson_(readSession_(req.session));
  if (user.role !== 'Admin' && user.role !== 'Owner') throw apiError_('forbidden');

  var range = parseRange_(req.from, req.to);
  var data = range.historic ? loadHistory_(range)
    : (loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_());
  if (!data) throw apiError_('busy');
  var now = Date.now();
  var dayMs = 24 * 60 * 60 * 1000;

  // Same in-range-or-carried-over rule actionWork_ uses, just unfiltered by person.
  var tasks = data.tasks.filter(function (t) {
    var inRange = t.p >= range.from && t.p <= range.to;
    var carryOver = !t.d && t.p < range.from && t.y !== 'Checklist';
    return inRange || carryOver;
  });

  var people = loadPeople_(false).filter(function (p) {
    return p.active && PORTAL_ROLES.indexOf(p.role) > -1 && p.accountType !== 'Alias';
  });
  var canonical = {}; // any of a person's emails -> their first (canonical) email
  var nameOf = {};
  people.forEach(function (p) {
    p.emails.forEach(function (e) { canonical[e] = p.emails[0]; nameOf[e] = p.name; });
  });

  var groupOf = loadSystemGroups_();
  var bucket = function () { return { planned: 0, done: 0, pending: 0, overdue: 0 }; };
  var byEmail = {}, byGroup = {};

  tasks.forEach(function (t) {
    var done = Boolean(t.d), overdue = !done && t.p < now;
    var g = (groupOf[t.s] && groupOf[t.s].group) || 'Other';
    var gb = byGroup[g] = byGroup[g] || bucket();
    gb.planned++;
    if (done) gb.done++; else if (overdue) gb.overdue++; else gb.pending++;

    (t.w || []).forEach(function (email) {
      var key = canonical[email];
      if (!key) return; // not an active registered person (e.g. someone who has left) — skip
      var eb = byEmail[key] = byEmail[key] || bucket();
      eb.planned++;
      if (done) eb.done++; else if (overdue) eb.overdue++; else eb.pending++;
    });
  });

  var withRate = function (b) {
    return { planned: b.planned, done: b.done, pending: b.pending, overdue: b.overdue,
             doneRate: b.planned ? Math.round((b.done / b.planned) * 100) : null };
  };

  var staff = people.map(function (p) {
    var s = withRate(byEmail[p.emails[0]] || bucket());
    s.email = p.emails[0]; s.name = p.name; s.role = p.role; s.designation = p.designation || '';
    return s;
  }).sort(function (a, b) { return b.overdue - a.overdue || b.planned - a.planned; });

  var groups = Object.keys(byGroup).map(function (g) {
    var s = withRate(byGroup[g]); s.group = g; return s;
  }).sort(function (a, b) { return b.overdue - a.overdue || b.planned - a.planned; });

  var totals = staff.reduce(function (acc, s) {
    acc.planned += s.planned; acc.done += s.done; acc.pending += s.pending; acc.overdue += s.overdue;
    return acc;
  }, { planned: 0, done: 0, pending: 0, overdue: 0 });
  totals.doneRate = totals.planned ? Math.round((totals.done / totals.planned) * 100) : null;
  totals.activeStaff = staff.length;
  totals.staffWithOverdue = staff.filter(function (s) { return s.overdue > 0; }).length;

  // --- Actual task list (new in rebuild) ------------------------------------
  // Flat list of open tasks (overdue + pending) with task text, system,
  // planned date, co-doers, source URL, plus the per-row CONTEXT a doer
  // actually needs to act: customer, product, phone-via-attrs, order
  // number, vendor, delivery time, revision count etc. The context comes
  // from data.items — the attribute bag parseFms_/parseChecklist_ already
  // build per (sysId|key). For Delegation we also carry the revision count
  // (added as t.rev by parseDelegation_ in Work.gs).
  // Capped so a wide date range doesn't ship a megabyte.
  var openTasks = [];
  tasks.forEach(function (t) {
    if (t.d) return; // only open items are followed up on
    var overdue = t.p < now;
    var daysOverdue = overdue ? Math.floor((now - t.p) / dayMs) : 0;
    var g = (groupOf[t.s] && groupOf[t.s].group) || 'Other';
    var itemKey = t.s + '|' + t.k;
    var ctx = (data.items || {})[itemKey];
    openTasks.push({
      sys: t.s, system: t.n, source: t.y, key: t.k, label: t.l, task: t.t,
      freq: t.f || '', step: t.i == null ? null : t.i, planned: t.p,
      status: overdue ? 'overdue' : 'pending', daysOverdue: daysOverdue, group: g,
      who: (t.w || []).map(function (e) {
        var k = canonical[e];
        return { email: k || e, name: k ? nameOf[e] : e, registered: Boolean(k) };
      }),
      url: (data.bases[t.b] || '') + t.u, mark: t.m || '',
      details: (ctx && ctx.a) ? ctx.a : null,                     // {customer type, product name, order number, ...}
      rev: (typeof t.rev === 'number') ? t.rev : null,            // Delegation: revision count
      stepStatus: t.v || null                                      // FMS: 20-char status/yes-no answer, if any
    });
  });
  // Oldest overdue first so the capped list keeps what matters most to the owner.
  openTasks.sort(function (a, b) {
    var ao = a.status === 'overdue', bo = b.status === 'overdue';
    if (ao !== bo) return ao ? -1 : 1;
    return a.planned - b.planned;
  });
  var truncated = openTasks.length > COMMAND_TASK_CAP;
  if (truncated) openTasks = openTasks.slice(0, COMMAND_TASK_CAP);

  // Hotspots: the ">=7 days overdue" shortlist — the owner's "chase today" row.
  // Picks one task per (person × task) rather than repeating every co-doer so
  // the list isn't drowned by shared steps.
  var hotspots = openTasks.filter(function (t) {
    return t.status === 'overdue' && t.daysOverdue >= HOTSPOT_OVERDUE_DAYS;
  }).slice(0, 50);

  return {
    ok: true, range: { from: range.fromKey, to: range.toKey }, builtAt: data.builtAt,
    totals: totals, staff: staff, groups: groups,
    tasks: openTasks, hotspots: hotspots, truncated: truncated, taskCap: COMMAND_TASK_CAP
  };
}

/**
 * Every system's id -> {name, group ("Function group")}, read once from the
 * Registry's Feed tab (the same tab buildPortal_ reads per-person, but here
 * unfiltered — one pass over the whole tab, deduped by System ID). Cached
 * 5 minutes, same as the Feed tab's own refresh cadence.
 */
function loadSystemGroups_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('sysgroups_v1');
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }

  var out = {};
  var sheet = SpreadsheetApp.openById(cfg_('REGISTRY_ID')).getSheetByName(FEED_TAB);
  if (sheet) {
    var values = sheet.getDataRange().getDisplayValues();
    var head = values[0].map(function (h) { return String(h).trim().toLowerCase(); });
    var cId = head.indexOf('system id'), cSys = head.indexOf('system'), cGrp = head.indexOf('function group');
    for (var r = 1; r < values.length; r++) {
      var row = values[r];
      var id = cId > -1 ? String(row[cId] || '').trim() : '';
      if (!id || out[id]) continue;
      out[id] = {
        name: cSys > -1 ? String(row[cSys] || '').trim() : id,
        group: (cGrp > -1 && String(row[cGrp] || '').trim()) || 'Other'
      };
    }
  }
  try { cache.put('sysgroups_v1', JSON.stringify(out), FEED_CACHE_SECONDS); } catch (e) {}
  return out;
}
