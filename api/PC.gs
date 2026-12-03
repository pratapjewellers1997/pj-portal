/**
 * PJ Portal API — Process Coordinator dashboard (Phase 2).
 *
 * The PC's job is follow-up: which open FMS/checklist steps need chasing,
 * who they belong to, and what's overdue vs. due today vs. upcoming.
 *
 * Data source note: a DB_Format tab is each FMS's own mirror of its open
 * steps with their FINAL doer — Work.gs's parseFms_() already reads that
 * exact tab (via the finalDoer_ map built from DB_Format) when it builds
 * the shared snapshot, so every open FMS task in that snapshot already
 * carries the DB_Format doer, not a guess from the Planned/Actual columns.
 * Re-parsing DB_Format a second time here would duplicate ~100 lines of
 * column-position logic and risk drifting out of step with it. Instead
 * this file reads the same snapshot (loadSnapshot_ / buildSnapshotLocked_ /
 * loadHistory_, all exported by Work.gs) and filters it down to the open
 * FMS and Checklist steps — functionally the same data DB_Format holds,
 * without a second parser to keep in sync. Work.gs itself is not modified.
 *
 *   pcDashboard {session, from, to} -> {ok, range, summary, tasks, people}
 *   Visible to PC, Admin, Owner (checked here; the portal nav is also
 *   gated by the "Portal Access" matrix, see AccessControl.gs).
 */

var PC_ROLES = ['PC', 'Admin', 'Owner'];

function actionPcDashboard_(req) {
  var user = findPerson_(readSession_(req.session));
  if (PC_ROLES.indexOf(user.role) === -1) throw apiError_('forbidden');

  var range = parseRange_(req.from, req.to);
  var data = range.historic ? loadHistory_(range)
    : (loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_());
  if (!data) throw apiError_('busy');
  var now = Date.now();
  var todayKey = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');

  // Same in-range-or-carried-over window as Work.gs, scoped to FMS + Checklist
  // (the two source types that have a doer-driven "open step" to chase;
  // Delegation and Karigar items are out of scope for this page).
  var inScope = data.tasks.filter(function (t) {
    if (t.y !== 'FMS' && t.y !== 'Checklist') return false;
    var inRange = t.p >= range.from && t.p <= range.to;
    var carryOver = !t.d && t.p < range.from && t.y !== 'Checklist';
    return inRange || carryOver;
  });

  var people = loadPeople_(false).filter(function (p) {
    return p.active && PORTAL_ROLES.indexOf(p.role) > -1 && p.accountType !== 'Alias';
  });
  var nameOf = {};
  people.forEach(function (p) { p.emails.forEach(function (e) { nameOf[e] = p.name; }); });

  var done = 0, overdue = 0, dueToday = 0, upcoming = 0;
  var tasks = [];
  inScope.forEach(function (t) {
    if (t.d) { done++; return; }
    var status = t.p < now ? 'overdue' : (dateKey_(t.p) === todayKey ? 'due_today' : 'upcoming');
    if (status === 'overdue') overdue++; else if (status === 'due_today') dueToday++; else upcoming++;
    // Per-row context the PC needs to actually brief the doer: customer, product,
    // order number, vendor, etc. parseFms_/parseChecklist_ have already built this
    // into data.items keyed by sysId|uniqueKey; we just forward it per task.
    var ctx = (data.items || {})[t.s + '|' + t.k];
    tasks.push({
      sys: t.s, system: t.n, source: t.y, key: t.k, label: t.l, task: t.t, freq: t.f || '',
      step: t.i == null ? null : t.i, planned: t.p, status: status,
      who: (t.w || []).map(function (e) { return { email: e, name: nameOf[e] || e }; }),
      url: (data.bases[t.b] || '') + t.u,
      details: (ctx && ctx.a) ? ctx.a : null,
      stepStatus: t.v || null
    });
  });
  tasks.sort(function (a, b) {
    var rank = { overdue: 0, due_today: 1, upcoming: 2 };
    return rank[a.status] - rank[b.status] || a.planned - b.planned;
  });

  var planned = done + tasks.length;
  return {
    ok: true, range: { from: range.fromKey, to: range.toKey }, builtAt: data.builtAt,
    summary: {
      total: planned, done: done, overdue: overdue, dueToday: dueToday, upcoming: upcoming,
      completionRate: planned ? Math.round((done / planned) * 100) : null
    },
    tasks: tasks,
    people: people.map(function (p) { return { email: p.emails[0], name: p.name, role: p.role, designation: p.designation }; }),
    sources: unique_(inScope.map(function (t) { return t.n; }))
  };
}

function unique_(list) {
  var seen = {}, out = [];
  list.forEach(function (x) { if (!seen[x]) { seen[x] = true; out.push(x); } });
  return out.sort();
}
