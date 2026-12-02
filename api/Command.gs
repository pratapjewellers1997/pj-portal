/**
 * PJ Portal API — Admin/Owner Command Center (Phase 1B).
 *
 * Organisation-wide view: every active person's task health (planned /
 * done / pending / overdue) for a date range, plus a roll-up by the
 * Registry's "Function group" — the closest existing idea to a department
 * (e.g. Orders and repair, Stock and purchase, Sales and customer; set per
 * system on the Systems tab of System Master, same value shown as section
 * headings on the Systems page).
 *
 * Reads the same snapshot Work.gs already builds (buildSnapshotLocked_ /
 * loadSnapshot_ / loadHistory_) and the same Feed tab buildPortal_ reads —
 * this file adds no new data source and writes nothing.
 *
 *   command {session, from, to} -> {ok, range, staff, groups, totals, builtAt}
 *   Admin / Owner only.
 */

/** command {session, from, to} */
function actionCommand_(req) {
  var user = findPerson_(readSession_(req.session));
  if (user.role !== 'Admin' && user.role !== 'Owner') throw apiError_('forbidden');

  var range = parseRange_(req.from, req.to);
  var data = range.historic ? loadHistory_(range)
    : (loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_());
  if (!data) throw apiError_('busy');
  var now = Date.now();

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
  people.forEach(function (p) { p.emails.forEach(function (e) { canonical[e] = p.emails[0]; }); });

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

  return {
    ok: true, range: { from: range.fromKey, to: range.toKey }, builtAt: data.builtAt,
    staff: staff, groups: groups, totals: totals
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
