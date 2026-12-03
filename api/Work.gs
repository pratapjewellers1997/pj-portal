/**
 * PJ Portal API — work and attendance, read from each source sheet.
 *
 * READ-ONLY on every source: FMS, checklists, delegation and attendance
 * sheets are only read (Sheets API values.batchGet), never written.
 *
 * The Registry holds two small portal tabs (no task data):
 *   "Portal Sources": which spreadsheet + tab to read for each system
 *   "Portal Names":   short names used in sheets -> email (Babu, Megha, HR…)
 *
 * How it stays fast and safe:
 *   1. A timer (refreshWorkCache, every 10 min, 07:00–24:00 IST) reads every
 *      source in ONE Sheets API call per spreadsheet and builds a "snapshot".
 *   2. The snapshot is compressed (gzip) and kept in two places:
 *        - Script cache (fast, can be cleared by Google at any time)
 *        - Script Properties (survives cache clearing)
 *      So a staff request never reads the source sheets itself.
 *   3. A lock stops two refreshes running at once.
 *   4. Health (Admin only) shows each source's rows, time, errors,
 *      unmatched names, snapshot size and age.
 *
 * Older dates: any range older than the window is read from the sheets on
 * request (loadHistory_) and cached for 6 hours.
 *
 * Window kept in the snapshot:
 *   - every task planned in the last WORK_WINDOW_DAYS days (~3 months)
 *   - every task planned in the next WORK_FUTURE_DAYS days
 *   - every FMS / delegation task still not done, however old ("still open")
 *
 * Ownership (agreed with MIS, 13 Nov 2026):
 *   FMS open step  -> Final Doer Email in DB_Format (same column Data Studio uses)
 *   FMS done step  -> the row's own Doer cell, else "Doer Emails", else "Who" row
 *   Checklist      -> the Email column (already the final doer, buddy included)
 *   Delegation     -> the Name column ("Babu - 98673 24934")
 * On time = Actual on or before Planned (date and time).
 * Delegation has no completion time: on time = Completed with 0 revisions.
 */

var SOURCES_TAB = 'Portal Sources';
var NAMES_TAB = 'Portal Names';
var WORK_WINDOW_DAYS = 92;
var WORK_FUTURE_DAYS = 31;
var QUIET_HOURS = [0, 7];            // no timer refresh from 00:00 to 06:59 IST
var CACHE_CHUNK = 90000;             // script cache: max 100 KB per value
var PROP_CHUNK = 8500;               // script properties: max 9 KB per value
var PROP_MAX = 450000;               // script properties: 500 KB in total
var SNAP_KEY = 'snap_v2';
var TZ = 'Asia/Kolkata';
var DAY_MS = 24 * 60 * 60 * 1000;

/* ===== Step 5: Health-check thresholds ===== */
var HEALTH_THRESHOLDS = {
  snapshotKb:  350,     // warn if compressed snapshot exceeds this
  rebuildMs:   25000,   // warn if rebuild takes longer than this
  sourceRows:  5000,    // warn if any single source has more rows
  sourceMs:    8000,    // warn if any single source takes longer than this
  propPctWarn: 75       // warn when Script Properties usage > this %
};

/* ================= Public: timer + test ================= */

/** Run once from the editor: refresh the snapshot every 10 minutes. */
function setupWorkTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'refreshWorkCache') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('refreshWorkCache').timeBased().everyMinutes(10).create();
  Logger.log('Timer set: refreshWorkCache every 10 minutes (paused 00:00–07:00 IST).');
}

/**
 * Run once from the editor: schedule the nightly vendor/GP summary build.
 * Runs at 02:00 IST (during quiet hours, before the day begins).
 */
function setupNightlyTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'nightlyVendorBuild') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('nightlyVendorBuild').timeBased()
    .atHour(2).nearMinute(15).everyDays(1)
    .inTimezone(TZ).create();
  Logger.log('Nightly vendor/GP summary build scheduled at ~02:00 IST.');
}

/** Nightly target: pre-builds vendor history into Properties so it loads instantly during the day. */
function nightlyVendorBuild() {
  var t0 = Date.now();
  try {
    var sources = loadSourcesCfg_().filter(function (s) { return s.type === 'FMS'; });
    if (!sources.length) { console.log('Nightly: no FMS sources found.'); return; }
    var fetched = readBooksParallel_(sources);
    var raw = sources.map(function (src, i) { return { src: src, book: fetched[i].book }; });
    var names = buildNameMap_(raw);
    var tasks = [], items = {}, bases = {};
    raw.forEach(function (r) {
      if (!r.book) return;
      var list = parseFms_(r.src, r.book, names, 0, 8.64e15);
      var bk = r.src.sysId + '|' + r.src.tab;
      bases[bk] = r.book.url + '/edit#gid=' + (r.book.gids[r.src.tab] || 0) + '&range=A';
      list.forEach(function (t) { t.b = bk; });
      Object.keys(list.items || {}).forEach(function (k) { items[k] = list.items[k]; });
      tasks = tasks.concat(list);
    });
    var records = vendorRecords_(tasks, items, bases);

    // Store in cache (6 h) AND Properties (survives cache clearing)
    var packed = pack_(records), cache = CacheService.getScriptCache();
    var cparts = {}, n = 0;
    for (var i = 0; i < packed.length; i += CACHE_CHUNK) cparts[VENDOR_HIST_KEY + '_' + (n++)] = packed.substr(i, CACHE_CHUNK);
    cparts[VENDOR_HIST_KEY + '_n'] = String(n);
    try { cache.putAll(cparts, 21600); } catch (e) { console.warn('Nightly vendor cache write failed: ' + e); }

    // Also save to Properties for durability (survives all day)
    var props = PropertiesService.getScriptProperties();
    var pparts = {}, m = 0;
    for (var j = 0; j < packed.length; j += PROP_CHUNK) pparts[VENDOR_HIST_KEY + '_np' + (m++)] = packed.substr(j, PROP_CHUNK);
    pparts[VENDOR_HIST_KEY + '_npn'] = String(m);
    try { props.setProperties(pparts, false); } catch (e) { console.warn('Nightly vendor Properties write failed: ' + e); }

    console.log('Nightly vendor build: ' + records.length + ' records, ' +
      Math.round(packed.length / 1024) + ' KB, ' + Math.round((Date.now() - t0) / 1000) + ' s.');
  } catch (err) {
    console.error('Nightly vendor build failed: ' + (err.stack || err));
  }
}

/**
 * Run from the editor to archive old rows from a checklist or attendance sheet.
 * Rows older than the given year are CUT from the source and APPENDED to a new
 * "Archive YYYY" tab in the same spreadsheet, so the source stays lean.
 *
 * Usage: set ARCHIVE_SHEET_ID, ARCHIVE_TAB and ARCHIVE_BEFORE_YEAR below,
 *        then run archiveOldRows() from the Apps Script editor.
 *
 * Example: to archive 2024 and earlier from a Daily Checklist sheet:
 *   ARCHIVE_SHEET_ID = '1abc...';  ARCHIVE_TAB = 'Daily';  ARCHIVE_BEFORE_YEAR = 2025;
 */
var ARCHIVE_SHEET_ID = '';    // set before running
var ARCHIVE_TAB = '';         // set before running
var ARCHIVE_BEFORE_YEAR = 0;  // rows with dates before 1 Jan of this year

function archiveOldRows() {
  if (!ARCHIVE_SHEET_ID || !ARCHIVE_TAB || !ARCHIVE_BEFORE_YEAR) {
    Logger.log('Set ARCHIVE_SHEET_ID, ARCHIVE_TAB and ARCHIVE_BEFORE_YEAR in Work.gs first.');
    return;
  }
  var ss = SpreadsheetApp.openById(ARCHIVE_SHEET_ID);
  var src = ss.getSheetByName(ARCHIVE_TAB);
  if (!src) { Logger.log('Tab not found: ' + ARCHIVE_TAB); return; }

  var data = src.getDataRange().getValues();
  if (data.length < 2) { Logger.log('No data rows.'); return; }
  var header = data[0];

  // Find the first column that looks like it contains dates
  var dateCol = -1;
  for (var c = 0; c < header.length; c++) {
    var hName = String(header[c]).toLowerCase();
    if (hName === 'date' || hName === 'planned date' || hName.indexOf('date') > -1) { dateCol = c; break; }
  }
  if (dateCol === -1) {
    // Try to find dates in the first few data rows
    for (var cc = 0; cc < Math.min(header.length, 10); cc++) {
      if (data[1][cc] instanceof Date) { dateCol = cc; break; }
    }
  }
  if (dateCol === -1) { Logger.log('Could not find a date column. Add a column header containing "date".'); return; }
  Logger.log('Using date column: ' + header[dateCol] + ' (column ' + (dateCol + 1) + ')');

  var cutoff = new Date(ARCHIVE_BEFORE_YEAR, 0, 1);  // 1 Jan of the year
  var oldRows = [], keepRows = [header];
  for (var r = 1; r < data.length; r++) {
    var d = data[r][dateCol];
    if (d instanceof Date && d < cutoff) oldRows.push(data[r]);
    else keepRows.push(data[r]);
  }

  if (!oldRows.length) { Logger.log('No rows older than ' + ARCHIVE_BEFORE_YEAR + '.'); return; }
  Logger.log('Found ' + oldRows.length + ' old rows to archive, keeping ' + (keepRows.length - 1) + ' rows.');

  // Create or find the archive tab
  var archiveName = 'Archive ' + (ARCHIVE_BEFORE_YEAR - 1) + ' & earlier';
  var archiveTab = ss.getSheetByName(archiveName);
  if (!archiveTab) {
    archiveTab = ss.insertSheet(archiveName);
    archiveTab.getRange(1, 1, 1, header.length).setValues([header]);
    Logger.log('Created archive tab: ' + archiveName);
  }

  // Append old rows to archive
  var lastRow = archiveTab.getLastRow();
  archiveTab.getRange(lastRow + 1, 1, oldRows.length, header.length).setValues(oldRows);
  Logger.log('Appended ' + oldRows.length + ' rows to ' + archiveName + '.');

  // Replace source with kept rows
  src.clearContents();
  if (keepRows.length) src.getRange(1, 1, keepRows.length, header.length).setValues(keepRows);
  Logger.log('Source tab now has ' + (keepRows.length - 1) + ' data rows (was ' + (data.length - 1) + ').');
  Logger.log('Done. Archived ' + oldRows.length + ' rows from "' + ARCHIVE_TAB + '" to "' + archiveName + '".');
}

/** Timer target. */
function refreshWorkCache() {
  // Chat staff list first (cheap: writes to Firestore only when People changed), also at night.
  if (typeof syncStaffToFirestore_ === 'function') {
    try { syncStaffToFirestore_(false); } catch (e) { console.warn('Chat staff sync failed: ' + e); }
  }
  var hour = Number(Utilities.formatDate(new Date(), TZ, 'H'));
  if (hour >= QUIET_HOURS[0] && hour < QUIET_HOURS[1]) return;

  // Build snapshot with failure alerting
  try {
    var data = buildSnapshotLocked_(5000);
    if (data) checkSnapshotHealth_(data);
  } catch (e) {
    alertMIS_('🔴 Snapshot build failed', 'refreshWorkCache threw: ' + e + '\n\nStack: ' + (e.stack || '(none)'));
  }

  try { refreshActivity_(false); } catch (e) { console.warn('Activity refresh failed: ' + e); }

  // Periodic Properties usage check (once per hour to avoid spamming)
  checkPropertiesUsage_();
}

/** Run from the editor: rebuilds now and prints a health report. */
function testWork() {
  var data = buildSnapshotLocked_(30000) || loadSnapshot_();
  if (!data) { Logger.log('Another refresh is running. Try again in a minute.'); return; }
  data.health.sources.forEach(function (h) {
    Logger.log(h.system + ' [' + h.tab + ']: ' + (h.error ? 'ERROR ' + h.error : h.rows + ' items') + ' (' + h.ms + ' ms)');
  });
  data.health.sources.forEach(function (h) {
    if (!h.check) return;
    Logger.log('CHECK ' + h.system + ': DB_Format pending ' + h.check.db + ' · portal pending ' + h.check.portal +
      (h.check.missing ? ' · missing in portal ' + h.check.missing + ' e.g. ' + h.check.missingEx.join(' ; ') : '') +
      (h.check.extra ? ' · extra in portal ' + h.check.extra + ' e.g. ' + h.check.extraEx.join(' ; ') : '') +
      (!h.check.missing && !h.check.extra ? ' · MATCH' : ''));
  });
  var act = refreshActivity_(true);
  Logger.log('Sheet activity: ' + act.files.length + ' sheets · edited in last 24 h: ' +
    act.files.filter(function (f) { return f.t > Date.now() - DAY_MS; }).length +
    (act.errors.length ? ' · could not read: ' + act.errors.join(', ') : ''));
  Logger.log('Attendance days: ' + data.attendance.length + ' · today live: ' + data.health.liveToday +
             ' · monthly rows: ' + data.monthly.length);
  Logger.log('Unmatched names: ' + (data.health.unmatched.join(', ') || 'none'));
  Logger.log('Snapshot: ' + data.health.sizeKb + ' KB compressed · stored in: ' + data.health.storedIn.join(' + ') +
             ' · built in ' + data.health.totalMs + ' ms');
}

/* ================= API action ================= */

/**
 * work {session, from:'YYYY-MM-DD', to:'YYYY-MM-DD', person?}
 * Doer: only own tasks and own attendance. Manager/Owner/Admin: everyone.
 */
function actionWork_(req) {
  var user = findPerson_(readSession_(req.session));
  var range = parseRange_(req.from, req.to);
  var data = range.historic ? loadHistory_(range)
           : (loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_());
  if (!data) throw apiError_('busy');

  var now = Date.now();
  var isDoer = user.role === 'Doer';
  var person = req.person ? normaliseEmail_(req.person) : '';
  var mine = function (list) {
    for (var i = 0; i < list.length; i++) if (user.emails.indexOf(list[i]) > -1) return true;
    return false;
  };
  var allowed = function (emails) {
    if (isDoer) return mine(emails);
    if (person) return emails.indexOf(person) > -1;
    return true;
  };

  var tasks = data.tasks.filter(function (t) {
    var inRange = t.p >= range.from && t.p <= range.to;
    var carryOver = !t.d && t.p < range.from && t.y !== 'Checklist';
    return (inRange || carryOver) && allowed(t.w);
  }).map(function (t) {
    return {
      sys: t.s, system: t.n, type: t.y, key: t.k, label: t.l, task: t.t, freq: t.f || '',
      step: t.i == null ? null : t.i, mark: t.m || '',
      planned: t.p, actual: t.a, who: t.w, url: (data.bases[t.b] || '') + t.u, carry: t.p < range.from,
      status: t.d ? (t.o === true ? 'on_time' : t.o === false ? 'late' : 'done') : (t.p < now ? 'overdue' : 'due')
    };
  });

  var attendance = data.attendance.filter(function (r) {
    return r.date >= range.fromKey && r.date <= range.toKey && allowed([r.email]);
  });
  var months = monthsBetween_(range.fromKey, range.toKey);
  var monthly = data.monthly.filter(function (m) {
    return months.indexOf(m.month) > -1 && allowed([m.email]);
  });

  var people = loadPeople_(false);
  var names = {};
  people.forEach(function (p) { p.emails.forEach(function (e) { names[e] = p.name; }); });

  var out = {
    ok: true, user: user, scope: isDoer ? 'self' : 'all',
    range: { from: range.fromKey, to: range.toKey },
    names: names, tasks: tasks, attendance: attendance, monthly: monthly,
    celebrations: celebrations_(data.joins || []),
    pratap: range.historic ? null : todayAtPratap_(data.joins || [], people),
    builtAt: data.builtAt, historic: Boolean(range.historic)
  };
  if (!isDoer) {
    out.people = people
      .filter(function (p) { return p.active && PORTAL_ROLES.indexOf(p.role) > -1 && p.accountType !== 'Alias'; })
      .map(function (p) { return { email: p.emails[0], name: p.name, role: p.role, designation: p.designation }; });
  }
  if (user.role === 'Admin') out.health = data.health;
  return out;
}

/**
 * lookup {session, q}: find a customer, order or item across every FMS and the
 * Delegation Sheet. Returns up to 30 items, each with all its steps in order.
 * A Doer only sees items where one of the steps is theirs.
 */
function actionLookup_(req) {
  var user = findPerson_(readSession_(req.session));
  var words = normName_(req.q || '').split(' ').filter(function (w) { return w.length > 0; });
  if (!words.length || normName_(req.q).length < 2) throw apiError_('query_too_short');
  var data = loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_();
  if (!data) throw apiError_('busy');
  var isDoer = user.role === 'Doer', now = Date.now();

  var items = {};
  data.tasks.forEach(function (t) {
    if (t.y === 'Checklist') return;
    var hay = normName_(t.k + ' ' + t.l + ' ' + (t.y === 'Delegation' ? t.t : ''));
    for (var i = 0; i < words.length; i++) if (hay.indexOf(words[i]) === -1) return;
    var id = t.s + '|' + t.k;
    var it = items[id] = items[id] || { sys: t.s, system: t.n, type: t.y, key: t.k, label: t.l, steps: [], mine: false };
    if (t.w.some(function (e) { return user.emails.indexOf(e) > -1; })) it.mine = true;
    it.steps.push({
      task: t.t, step: t.i == null ? null : t.i, planned: t.p, actual: t.a, who: t.w,
      url: (data.bases[t.b] || '') + t.u, mark: t.m || '',
      status: t.d ? (t.o === true ? 'on_time' : t.o === false ? 'late' : 'done') : (t.p < now ? 'overdue' : 'due')
    });
  });
  var list = Object.keys(items).map(function (k) { return items[k]; })
    .filter(function (it) { return !isDoer || it.mine; });
  list.forEach(function (it) {
    it.steps.sort(function (a, b) { return (a.step == null ? 0 : a.step) - (b.step == null ? 0 : b.step) || a.planned - b.planned; });
    it.last = Math.max.apply(null, it.steps.map(function (s) { return s.actual || s.planned; }));
    it.open = it.steps.filter(function (s) { return s.status === 'overdue' || s.status === 'due'; }).length;
    delete it.mine;
  });
  list.sort(function (a, b) { return b.open - a.open || b.last - a.last; });

  var names = {};
  loadPeople_(false).forEach(function (p) { p.emails.forEach(function (e) { names[e] = p.name; }); });
  return { ok: true, q: req.q, total: list.length, items: list.slice(0, 30), names: names, builtAt: data.builtAt };
}

/** Work anniversaries in the current month (1 year or more). */
function celebrations_(joins) {
  var now = new Date();
  var ym = Utilities.formatDate(now, TZ, 'yyyy-MM'), today = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');
  var year = Number(ym.slice(0, 4));
  var seen = {};
  return joins.map(function (j) {
    var years = year - Number(j.doj.slice(0, 4));
    var date = ym + j.doj.slice(7);
    if (years < 1 || j.doj.slice(5, 7) !== ym.slice(5, 7) || seen[j.email]) return null;
    seen[j.email] = true;
    return { email: j.email, name: j.name, date: date, years: years, today: date === today };
  }).filter(Boolean).sort(function (a, b) { return a.date < b.date ? -1 : 1; });
}

/**
 * Home card "Today at Pratap" (Step 9): work anniversaries today and in the
 * next 6 days (1 year or more), and staff who joined in the last 30 days.
 * Active staff in the People tab only, so people who have left never appear.
 */
function todayAtPratap_(joins, people) {
  var D = 864e5, pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var todayKey = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var base = Date.UTC(Number(todayKey.slice(0, 4)), Number(todayKey.slice(5, 7)) - 1, Number(todayKey.slice(8, 10)));
  var active = {};
  people.forEach(function (p) {
    if (p.active && p.accountType !== 'Alias') p.emails.forEach(function (e) { active[e] = p; });
  });
  var anniversaries = [], joined = [], seen = {};
  joins.forEach(function (j) {
    var p = active[j.email];
    if (!p || seen[p.emails[0]] || !/^\d{4}-\d{2}-\d{2}$/.test(j.doj)) return;
    seen[p.emails[0]] = true;
    var jy = Number(j.doj.slice(0, 4)), jm = Number(j.doj.slice(5, 7)) - 1, jd = Number(j.doj.slice(8, 10));
    var who = { email: p.emails[0], name: p.name || j.name, designation: p.designation || '' };
    var since = Math.round((base - Date.UTC(jy, jm, jd)) / D);
    if (since >= 0 && since <= 30) {
      joined.push({ email: who.email, name: who.name, designation: who.designation, date: j.doj, days: since });
    }
    for (var add = 0; add < 7; add++) {
      var d = new Date(base + add * D);
      if (d.getUTCMonth() === jm && d.getUTCDate() === jd) {
        var years = d.getUTCFullYear() - jy;
        if (years >= 1) anniversaries.push({ email: who.email, name: who.name, designation: who.designation,
          date: d.getUTCFullYear() + '-' + pad(jm + 1) + '-' + pad(jd), years: years, inDays: add });
        break;
      }
    }
  });
  anniversaries.sort(function (a, b) { return a.inDays - b.inDays || (a.name < b.name ? -1 : 1); });
  joined.sort(function (a, b) { return a.days - b.days; });
  return { date: todayKey, anniversaries: anniversaries, joined: joined };
}

/**
 * insights {session, from, to} — Managers, Owners, Admin only.
 *  funnels:    MeCa enquiry systems: enquiries -> visited -> converted, each Yes/No step,
 *              by salesperson ("Handled By" / "Assign To") and by "Enquiry For".
 *  turnaround: FMS with a Kaarigar or Vendor: per step on-time % and delay,
 *              per kaarigar / vendor average days to finish.
 */
function actionInsights_(req) {
  var user = findPerson_(readSession_(req.session));
  if (user.role === 'Doer') throw apiError_('forbidden');
  var range = parseRange_(req.from, req.to);
  var data = range.historic ? loadHistory_(range) : (loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_());
  if (!data) throw apiError_('busy');
  var now = Date.now(), H = 36e5, D = 864e5;
  var round1 = function (x) { return Math.round(x * 10) / 10; };

  // Group FMS steps by item
  var byItem = {};
  data.tasks.forEach(function (t) {
    if (t.y !== 'FMS') return;
    var id = t.s + '|' + t.k;
    (byItem[id] = byItem[id] || { sys: t.s, system: t.n, key: t.k, steps: [] }).steps.push(t);
  });
  var itemsOf = function (sys) {
    return Object.keys(byItem).map(function (id) { var it = byItem[id]; it.info = (data.items || {})[id] || { a: {} }; return it; })
      .filter(function (it) { return it.sys === sys; });
  };
  var systems = {};
  data.tasks.forEach(function (t) { if (t.y === 'FMS') systems[t.s] = t.n; });
  var yes = function (v) { return /^y(es)?$/i.test(String(v || '')); };
  var no = function (v) { return /^no?$/i.test(String(v || '')); };

  // ---- Sales funnels (MeCa / enquiry systems)
  var funnels = Object.keys(systems).filter(function (s) { return /meca|enquiry|nbd/i.test(systems[s]); }).map(function (sys) {
    var list = itemsOf(sys).filter(function (it) {
      var ts = it.info.ts || Math.min.apply(null, it.steps.map(function (x) { return x.p; }));
      return ts >= range.from && ts <= range.to;
    });
    var stageMap = {}, people = {}, types = {};
    var conv = 0, vis = 0, hasConv = false, hasVis = false;
    list.forEach(function (it) {
      var isConv = false, isVis = false;
      it.steps.forEach(function (st) {
        var k = (st.i == null ? 99 : st.i) + '|' + st.t;
        var g = stageMap[k] = stageMap[k] || { i: st.i == null ? 99 : st.i, name: st.t, yes: 0, no: 0, done: 0, waiting: 0, yesNo: false };
        if (st.v && (yes(st.v) || no(st.v))) g.yesNo = true;
        if (st.d) { g.done++; if (yes(st.v)) g.yes++; else if (no(st.v)) g.no++; } else g.waiting++;
        if (/convert/i.test(st.t)) { hasConv = true; if (yes(st.v)) isConv = true; }
        if (/visit/i.test(st.t)) { hasVis = true; if (yes(st.v)) isVis = true; }
      });
      if (isConv) conv++;
      if (isVis) vis++;
      var who = it.info.a['handled by'] || it.info.a['assign to'] || 'Not set';
      var p = people[who] = people[who] || { name: who, enquiries: 0, visited: 0, converted: 0 };
      p.enquiries++; if (isVis) p.visited++; if (isConv) p.converted++;
      var ty = it.info.a['enquiry for'] || 'Not set';
      var tr = types[ty] = types[ty] || { name: ty, enquiries: 0, visited: 0, converted: 0 };
      tr.enquiries++; if (isVis) tr.visited++; if (isConv) tr.converted++;
    });
    var vals = function (o) { return Object.keys(o).map(function (k) { return o[k]; }); };
    return {
      sys: sys, system: systems[sys], enquiries: list.length,
      visited: hasVis ? vis : null, converted: hasConv ? conv : null,
      stages: vals(stageMap).sort(function (a, b) { return a.i - b.i; }),
      byPerson: vals(people).sort(function (a, b) { return b.enquiries - a.enquiries; }),
      byType: vals(types).sort(function (a, b) { return b.enquiries - a.enquiries; }).slice(0, 15)
    };
  }).filter(function (f) { return f.enquiries; });

  // ---- Turnaround (FMS with Kaarigar or Vendor)
  var turnaround = Object.keys(systems).map(function (sys) {
    var list = itemsOf(sys);
    var partnerKey = list.some(function (it) { return it.info.a['kaarigar name']; }) ? 'kaarigar name'
                   : list.some(function (it) { return it.info.a['vendor name']; }) ? 'vendor name' : '';
    if (!partnerKey) return null;
    var stepMap = {}, partners = {}, completed = 0, cycleSum = 0;
    list.forEach(function (it) {
      it.steps.forEach(function (st) {
        var k = (st.i == null ? 99 : st.i) + '|' + st.t;
        var g = stepMap[k] = stepMap[k] || { i: st.i == null ? 99 : st.i, name: st.t, done: 0, onTime: 0, lateH: 0, late: 0, overdue: 0 };
        if (st.d && st.a >= range.from && st.a <= range.to) {
          g.done++;
          if (st.o) g.onTime++; else { g.late++; g.lateH += (st.a - st.p) / H; }
        }
        if (!st.d && st.p < now) g.overdue++;
      });
      var name = it.info.a[partnerKey] || 'Not set';
      var pr = partners[name] = partners[name] || { name: name, completed: 0, days: 0, done: 0, onTime: 0, open: 0 };
      var open = it.steps.some(function (st) { return !st.d; });
      if (open) pr.open++;
      it.steps.forEach(function (st) { if (st.d && st.a >= range.from && st.a <= range.to) { pr.done++; if (st.o) pr.onTime++; } });
      var last = Math.max.apply(null, it.steps.map(function (st) { return st.a || 0; }));
      var start = it.info.ts || Math.min.apply(null, it.steps.map(function (st) { return st.p; }));
      if (!open && last >= range.from && last <= range.to && start) {
        var days = (last - start) / D;
        completed++; cycleSum += days; pr.completed++; pr.days += days;
      }
    });
    var vals = function (o) { return Object.keys(o).map(function (k) { return o[k]; }); };
    return {
      sys: sys, system: systems[sys], partner: partnerKey === 'kaarigar name' ? 'Kaarigar' : 'Vendor',
      completed: completed, avgDays: completed ? round1(cycleSum / completed) : null,
      steps: vals(stepMap).sort(function (a, b) { return a.i - b.i; }).map(function (g) {
        return { name: g.name, done: g.done, onTime: g.onTime, overdue: g.overdue, avgLateH: g.late ? round1(g.lateH / g.late) : null };
      }),
      partners: vals(partners).map(function (pr) {
        return { name: pr.name, completed: pr.completed, avgDays: pr.completed ? round1(pr.days / pr.completed) : null,
                 done: pr.done, onTime: pr.onTime, open: pr.open };
      }).sort(function (a, b) { return (b.avgDays || 0) - (a.avgDays || 0); })
    };
  }).filter(Boolean);

  return { ok: true, range: { from: range.fromKey, to: range.toKey }, funnels: funnels, turnaround: turnaround,
           celebrations: celebrations_(data.joins || []), builtAt: data.builtAt, historic: Boolean(range.historic) };
}

function parseRange_(from, to) {
  var re = /^\d{4}-\d{2}-\d{2}$/;
  var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var f = re.test(from || '') ? from : today;
  var t = re.test(to || '') ? to : f;
  if (t < f) { var x = f; f = t; t = x; }
  var fromMs = istMs_(f, '00:00:00'), toMs = istMs_(t, '23:59:59');
  if (toMs - fromMs > (WORK_WINDOW_DAYS + WORK_FUTURE_DAYS) * DAY_MS) throw apiError_('range_too_long');
  // Older than the snapshot window (with a 1-day margin): read the sheets for this range.
  var historic = fromMs < Date.now() - (WORK_WINDOW_DAYS - 1) * DAY_MS;
  return { from: fromMs, to: toMs, fromKey: f, toKey: t, historic: historic };
}

/* ================= Snapshot: build, store, load ================= */

/**
 * Long data builds (snapshot, history) use their own "building" flag instead of
 * the script lock, so the script lock stays free for quick writes: messages,
 * checklist ticks, notices, kudos. If another build is running we wait for it
 * and return null, and the caller reads what that build saved.
 * The flag expires by itself after 5 minutes if a build ever crashes.
 */
function withBuildFlag_(name, waitMs, fn) {
  var cache = CacheService.getScriptCache(), key = 'building_' + name, end = Date.now() + waitMs, waited = false;
  while (cache.get(key)) {
    if (Date.now() >= end) return null;
    waited = true;
    Utilities.sleep(2000);
  }
  if (waited) return null;
  cache.put(key, String(Date.now()), 300);
  try { return fn(); } finally { cache.remove(key); }
}

function buildSnapshotLocked_(waitMs) {
  return withBuildFlag_('snapshot', waitMs, function () {
    var data = buildSnapshot_();
    saveSnapshot_(data);
    return data;
  });
}

function buildSnapshot_(win) {
  var started = Date.now();
  var sources = loadSourcesCfg_();
  var cutoff = win ? win.from : started - WORK_WINDOW_DAYS * DAY_MS;
  var horizon = win ? win.to : started + WORK_FUTURE_DAYS * DAY_MS;

  // 1. Read every source's sheet — skipping any source Drive confirms has
  //    not changed since we last read it (readBooksSmart_), and reading the
  //    rest all at once rather than one after another. Same data either way;
  //    most 10-minute rebuilds only have a few sources actually change, so
  //    most of the 14 reads are skipped entirely most of the time.
  var t0all = Date.now();
  var fetched = readBooksSmart_(sources);
  var raw = sources.map(function (src, i) {
    var f = fetched[i];
    return {
      src: src, book: f.book,
      health: { system: src.system, tab: src.tab, type: src.type, rows: 0, error: f.error || '', ms: Date.now() - t0all }
    };
  });

  // 2. Names: People + every FMS "Doer Emails" tab + EMPLOYEES + Portal Names (MIS wins)
  var names = buildNameMap_(raw);

  // 3. Turn each source into tasks / attendance
  var tasks = [], bases = {}, attendance = [], monthly = [], liveToday = 0, items = {}, joins = [], karigar = [], gp = null;
  raw.forEach(function (r) {
    if (!r.book) return;
    var t0 = Date.now();
    try {
      if (r.src.type === 'Attendance') {
        var att = parseAttendance_(r.src, r.book, names, cutoff);
        attendance = attendance.concat(att.days);
        monthly = monthly.concat(att.monthly);
        joins = joins.concat(att.joins || []);
        liveToday += att.liveToday;
        r.health.rows = att.days.length;
      } else if (r.src.type === 'GP') {
        gp = parseGp_(r.src, r.book);
        r.health.rows = gp.lines;
      } else if (r.src.type === 'Karigar') {
        var kb = r.src.sysId + '|' + r.src.tab;
        bases[kb] = r.book.url + '/edit#gid=' + (r.book.gids[r.src.tab] || 0) + '&range=A';
        var kl = parseKarigar_(r.src, r.book, names);
        kl.forEach(function (k) { k.b = kb; k.s = r.src.sysId; });
        karigar = karigar.concat(kl);
        r.health.rows = kl.length;
      } else {
        var list = r.src.type === 'FMS' ? parseFms_(r.src, r.book, names, cutoff, horizon)
                 : r.src.type === 'Checklist' ? parseChecklist_(r.src, r.book, names, cutoff, horizon)
                 : r.src.type === 'Delegation' ? parseDelegation_(r.src, r.book, names, cutoff, horizon)
                 : null;
        if (!list) throw new Error('Unknown type ' + r.src.type);
        var bk = r.src.sysId + '|' + r.src.tab;
        bases[bk] = r.book.url + '/edit#gid=' + (r.book.gids[r.src.tab] || 0) + '&range=A';
        list.forEach(function (t) { t.b = bk; });
        if (list.items) Object.keys(list.items).forEach(function (k) { items[k] = list.items[k]; });
        tasks = tasks.concat(list);
        r.health.rows = list.length;
        if (list.check) r.health.check = list.check;
      }
    } catch (err) {
      r.health.error = shortErr_(err);
    }
    r.health.ms += Date.now() - t0;
  });

  addKarigarFollowers_(karigar, tasks);

  return {
    tasks: tasks, bases: bases, attendance: attendance, monthly: monthly, items: items, joins: joins,
    karigar: karigar, gp: gp,
    builtAt: new Date().toISOString(),
    health: {
      sources: raw.map(function (r) { return r.health; }),
      unmatched: Object.keys(names.unmatched).sort(),
      liveToday: liveToday,
      totalMs: Date.now() - started,
      sizeKb: 0, storedIn: []
    }
  };
}

/**
 * Older than 3 months: read the sheets for exactly this date range, once.
 * The result is kept in the script cache for 6 hours (not in Properties),
 * so the same old range opens instantly after the first time.
 */
function loadHistory_(range) {
  var key = 'hist_v1_' + range.fromKey + '_' + range.toKey;
  var cache = CacheService.getScriptCache();
  var packed = joinParts_(function (keys) { return cache.getAll(keys); }, cache.get(key + '_n'), key + '_');
  if (packed) { try { return unpack_(packed); } catch (e) {} }

  var built = withBuildFlag_(key, 90000, function () {
    var data = buildSnapshot_({ from: range.from, to: range.to });
    var p = pack_(data), parts = {}, n = 0;
    for (var i = 0; i < p.length; i += CACHE_CHUNK) parts[key + '_' + (n++)] = p.substr(i, CACHE_CHUNK);
    parts[key + '_n'] = String(n);
    try { cache.putAll(parts, 21600); } catch (e) { console.warn('History cache write failed: ' + e); }
    return data;
  });
  if (built) return built;
  var again = joinParts_(function (keys) { return cache.getAll(keys); }, cache.get(key + '_n'), key + '_');   // another request built it
  return again ? unpack_(again) : null;
}

function saveSnapshot_(data) {
  var packed = pack_(data);
  // Script properties hold 500 KB in total, shared with other saved values: leave them room.
  var others = 0, allProps = PropertiesService.getScriptProperties().getProperties();
  Object.keys(allProps).forEach(function (k) { if (k.indexOf(SNAP_KEY + '_p') !== 0) others += k.length + String(allProps[k]).length; });
  var canProps = packed.length <= Math.min(PROP_MAX, 490000 - others);
  data.health.sizeKb = Math.round(packed.length / 1024);
  data.health.storedIn = canProps ? ['cache', 'properties'] : ['cache'];
  data.health.propUsedKb = Math.round(others / 1024);
  data.health.propCapKb = Math.round(PROP_MAX / 1024);
  data.health.warnings = buildHealthWarnings_(data.health, others);
  packed = pack_(data);                                  // re-pack with final health

  // Cache: fast layer (Google may clear it any time; that is fine)
  try {
    var cparts = {}, n = 0;
    for (var i = 0; i < packed.length; i += CACHE_CHUNK) cparts[SNAP_KEY + '_c' + (n++)] = packed.substr(i, CACHE_CHUNK);
    cparts[SNAP_KEY + '_cn'] = String(n);
    CacheService.getScriptCache().putAll(cparts, 21600);   // 6 h, the maximum
  } catch (e) { console.warn('Snapshot cache write failed: ' + e); }

  // Properties: durable layer
  if (canProps) {
    var props = PropertiesService.getScriptProperties();
    var all = props.getProperties(), pparts = {}, m = 0;
    for (var j = 0; j < packed.length; j += PROP_CHUNK) pparts[SNAP_KEY + '_p' + (m++)] = packed.substr(j, PROP_CHUNK);
    pparts[SNAP_KEY + '_pn'] = String(m);
    try {
      props.setProperties(pparts, false);
      Object.keys(all).forEach(function (k) {               // remove leftovers from a bigger snapshot
        var mm = k.match(new RegExp('^' + SNAP_KEY + '_p(\\d+)$'));
        if (mm && Number(mm[1]) >= m) props.deleteProperty(k);
      });
    } catch (e) {
      // Never let a full Properties store stop the refresh: the cache copy above still serves the portal.
      console.warn('Snapshot not saved to Properties (cache only): ' + e);
      try { props.deleteProperty(SNAP_KEY + '_pn'); } catch (e2) {}
    }
  } else {
    console.warn('Snapshot ' + data.health.sizeKb + ' KB is above the Properties limit; saving to Drive.');
    try { PropertiesService.getScriptProperties().deleteProperty(SNAP_KEY + '_pn'); } catch (e) {}
    // Drive fallback: save the snapshot as a file when Properties can't hold it
    try {
      saveToDrive_(packed);
      data.health.storedIn.push('drive');
    } catch (e) { console.warn('Drive fallback save failed: ' + e); }
  }
}

function loadSnapshot_() {
  var cache = CacheService.getScriptCache();
  var packed = joinParts_(function (keys) { return cache.getAll(keys); }, cache.get(SNAP_KEY + '_cn'), SNAP_KEY + '_c');
  if (!packed) {
    var props = PropertiesService.getScriptProperties();
    packed = joinParts_(function (keys) {
      var all = props.getProperties(), o = {};
      keys.forEach(function (k) { o[k] = all[k]; });
      return o;
    }, props.getProperty(SNAP_KEY + '_pn'), SNAP_KEY + '_p');
  }
  // Drive fallback: try loading from a Drive file if cache and Properties both missed
  if (!packed) {
    try { packed = loadFromDrive_(); } catch (e) { console.warn('Drive fallback load failed: ' + e); }
  }
  if (!packed) return null;
  try { return unpack_(packed); } catch (e) { console.warn('Snapshot unreadable: ' + e); return null; }
}

/** Step 5: Build warnings from thresholds. Each warning: {level:'warn'|'critical', msg}. */
function buildHealthWarnings_(health, propBytesOther) {
  var w = [], T = HEALTH_THRESHOLDS;
  if (health.sizeKb > T.snapshotKb)
    w.push({ level: health.sizeKb > T.snapshotKb * 1.3 ? 'critical' : 'warn',
             msg: 'Snapshot size ' + health.sizeKb + ' KB exceeds ' + T.snapshotKb + ' KB threshold.' });
  if (health.totalMs > T.rebuildMs)
    w.push({ level: health.totalMs > T.rebuildMs * 1.5 ? 'critical' : 'warn',
             msg: 'Rebuild took ' + Math.round(health.totalMs / 1000) + ' s (threshold ' + Math.round(T.rebuildMs / 1000) + ' s).' });
  var propPct = Math.round((propBytesOther / 500000) * 100);
  if (propPct > T.propPctWarn)
    w.push({ level: propPct > 90 ? 'critical' : 'warn',
             msg: 'Script Properties ' + propPct + '% full (non-snapshot usage).' });
  health.sources.forEach(function (s) {
    if (s.rows > T.sourceRows)
      w.push({ level: s.rows > T.sourceRows * 1.5 ? 'critical' : 'warn',
               msg: s.system + ' (' + s.tab + '): ' + s.rows + ' rows exceeds ' + T.sourceRows + ' limit. Consider archiving old rows.' });
    if (s.ms > T.sourceMs)
      w.push({ level: 'warn',
               msg: s.system + ' (' + s.tab + '): ' + Math.round(s.ms / 1000) + ' s read time exceeds ' + Math.round(T.sourceMs / 1000) + ' s threshold.' });
  });
  var errCount = health.sources.filter(function (s) { return s.error; }).length;
  if (errCount > 0)
    w.push({ level: errCount > 2 ? 'critical' : 'warn',
             msg: errCount + ' source(s) failed to read.' });
  return w;
}

function joinParts_(getAll, count, prefix) {
  var n = Number(count);
  if (!n) return null;
  var keys = [];
  for (var i = 0; i < n; i++) keys.push(prefix + i);
  var got = getAll(keys), s = '';
  for (var j = 0; j < n; j++) { if (got[keys[j]] == null) return null; s += got[keys[j]]; }
  return s;
}

function pack_(obj) {
  var blob = Utilities.gzip(Utilities.newBlob(JSON.stringify(obj), 'application/json'));
  return Utilities.base64Encode(blob.getBytes());
}

function unpack_(s) {
  var blob = Utilities.newBlob(Utilities.base64Decode(s), 'application/x-gzip');
  return JSON.parse(Utilities.ungzip(blob).getDataAsString());
}

/* ================= Reading the sheets ================= */

/** Which ranges a source needs, keyed the same way the parsers expect. */
function wantRanges_(src) {
  var want = {};
  if (src.type === 'FMS') { want[src.tab] = q_(src.tab); want['Doer Emails'] = q_('Doer Emails') + '!A:C'; want['DB_Format'] = q_('DB_Format') + '!A:J'; }
  if (src.type === 'Checklist') want[src.tab] = q_(src.tab) + '!A:Z';
  if (src.type === 'Delegation') want[src.tab] = q_(src.tab) + '!A:Z';
  if (src.type === 'GP') {
    // GP Feeder gp_master_log: Date (C), Pcs (K), Revenue (S), GP (U), Sup Code + Vendor Name (W:X).
    // Customer names, rates and costs are never read.
    want[src.tab] = q_(src.tab) + '!C:C';
    want[src.tab + '|K'] = q_(src.tab) + '!K:K';
    want[src.tab + '|S'] = q_(src.tab) + '!S:S';
    want[src.tab + '|U'] = q_(src.tab) + '!U:U';
    want[src.tab + '|W'] = q_(src.tab) + '!W:X';
  }
  if (src.type === 'Karigar') {
    // Repair web app: issued items (A:L) and, from Repair_Received, only the
    // Repair ID / date (A:B) and Status..Reversal (R:U). Amounts and the
    // karigar ledger / payment tabs are never read.
    want[src.tab] = q_(src.tab) + '!A:L';
    want['Repair_Received|A'] = q_('Repair_Received') + '!A:B';
    want['Repair_Received|R'] = q_('Repair_Received') + '!R:U';
  }
  if (src.type === 'Attendance') {
    want[src.tab] = q_(src.tab) + '!A:X';
    want['RAW_DATA'] = q_('RAW_DATA') + '!A:G';
    want['MONTHLY_SUMMARY'] = q_('MONTHLY_SUMMARY') + '!A:K';
    // EMPLOYEES: Name (A), Email (D), Shift_Start..Grace (G:I). Salary (E) is never read.
    want['EMPLOYEES|A'] = q_('EMPLOYEES') + '!A:A';
    want['EMPLOYEES|D'] = q_('EMPLOYEES') + '!D:D';
    want['EMPLOYEES|G'] = q_('EMPLOYEES') + '!G:I';
    want['EMPLOYEES|K'] = q_('EMPLOYEES') + '!K:K';      // Date_Of_Joining (work anniversaries)
  }
  return want;
}

/** One Sheets API call for tab ids, one batchGet for every tab this source needs. */
function readBook_(src) {
  var only = readBooksParallel_([src])[0];
  if (only.error) throw new Error(only.error);
  return only.book;
}

/**
 * Same reads as readBook_, for every source at once. Every source's sheet-ID
 * lookup goes out together, then every source's batchGet goes out together —
 * two rounds of parallel HTTP calls (Utilities.fetchAll) instead of each
 * source waiting for the previous one to finish. Same number of Sheets API
 * calls as before, same read-only ranges; just not done one at a time.
 * Returns one { book, error } per source, same order, never throws.
 */
function readBooksParallel_(sources) {
  var token = ScriptApp.getOAuthToken();
  var auth = { Authorization: 'Bearer ' + token };
  var SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets/';

  // Round 1: tab ids, one request per source, all at once.
  var metaReqs = sources.map(function (src) {
    return { url: SHEETS_BASE + src.id + '?fields=' + encodeURIComponent('sheets.properties(sheetId,title)'),
             method: 'get', headers: auth, muteHttpExceptions: true };
  });
  var metaRes = sources.length ? UrlFetchApp.fetchAll(metaReqs) : [];

  var wants = [], gidsBySrc = [], out = sources.map(function () { return { book: null, error: '' }; });
  sources.forEach(function (src, i) {
    var r = metaRes[i];
    if (r.getResponseCode() >= 300) { out[i].error = 'Sheets ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 150); wants[i] = null; return; }
    var meta;
    try { meta = JSON.parse(r.getContentText()); } catch (e) { out[i].error = shortErr_(e); wants[i] = null; return; }
    var gids = {};
    (meta.sheets || []).forEach(function (s) { gids[s.properties.title] = s.properties.sheetId; });
    gidsBySrc[i] = gids;
    if (!(src.tab in gids)) { out[i].error = 'Tab not found: ' + src.tab; wants[i] = null; return; }
    wants[i] = wantRanges_(src);
  });

  // Round 2: the actual values, one batchGet request per source (still needing
  // data), all at once.
  var pending = [];
  sources.forEach(function (src, i) {
    if (!wants[i]) return;
    var keys = Object.keys(wants[i]).filter(function (k) { return k.split('|')[0] in gidsBySrc[i]; });
    var qs = keys.map(function (k) { return 'ranges=' + encodeURIComponent(wants[i][k]); }).join('&');
    pending.push({ i: i, keys: keys,
      req: { url: SHEETS_BASE + src.id + '/values:batchGet?' + qs + '&valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS',
             method: 'get', headers: auth, muteHttpExceptions: true } });
  });
  var valRes = pending.length ? UrlFetchApp.fetchAll(pending.map(function (p) { return p.req; })) : [];

  pending.forEach(function (p, j) {
    var r = valRes[j], src = sources[p.i];
    if (r.getResponseCode() >= 300) { out[p.i].error = 'Sheets ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 150); return; }
    var body;
    try { body = JSON.parse(r.getContentText()); } catch (e) { out[p.i].error = shortErr_(e); return; }
    var tabs = {};
    p.keys.forEach(function (k, i2) { tabs[k] = (body.valueRanges[i2] && body.valueRanges[i2].values) || []; });
    out[p.i].book = { tabs: tabs, gids: gidsBySrc[p.i], url: 'https://docs.google.com/spreadsheets/d/' + src.id };
  });
  return out;
}

var BOOK_CACHE_TTL = 21600;   // 6 h, same ceiling as the snapshot cache

function bookCacheKey_(src) {
  return 'book_v1_' + Utilities.base64EncodeWebSafe(Utilities.newBlob(src.id + '|' + src.tab).getBytes()).slice(0, 60);
}

/**
 * Same result as readBooksParallel_, but for a source whose spreadsheet
 * Drive confirms has not changed since the last time we read it, reuses
 * that cached copy instead of reading it again. Correct by construction:
 * Drive's modifiedTime changes on ANY edit anywhere in that file — including
 * a tick on a months-old row — so a source is only ever skipped when
 * nothing in it could possibly have changed; anything else gets a normal
 * fresh read. On most 10-minute rebuilds only a handful of the sources have
 * actually changed, so most of the heavy Sheets reads are skipped outright.
 * If the cache has nothing, or Drive can't be checked, a source is simply
 * read fresh — never a reason to miss or delay a real change.
 */
function readBooksSmart_(sources) {
  var cache = CacheService.getScriptCache();

  // One Drive call per distinct spreadsheet (a few sources can share one), all at once.
  var ids = [];
  sources.forEach(function (s) { if (ids.indexOf(s.id) === -1) ids.push(s.id); });
  var modified = {};
  if (ids.length) {
    var token = ScriptApp.getOAuthToken();
    var reqs = ids.map(function (id) {
      return { url: 'https://www.googleapis.com/drive/v3/files/' + id + '?fields=modifiedTime', method: 'get',
               headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true };
    });
    var res;
    try { res = UrlFetchApp.fetchAll(reqs); } catch (e) { res = []; }
    ids.forEach(function (id, i) {
      var r = res[i];
      if (r && r.getResponseCode() < 300) {
        try { modified[id] = JSON.parse(r.getContentText()).modifiedTime || ''; } catch (e2) {}
      }
    });
  }

  var keys = sources.map(bookCacheKey_);
  var mtVals = keys.length ? cache.getAll(keys.map(function (k) { return k + '_mt'; })) : {};
  var out = sources.map(function () { return null; }), toRead = [];
  sources.forEach(function (src, i) {
    var k = keys[i], cur = modified[src.id], seen = mtVals[k + '_mt'];
    if (cur && seen && seen === cur) {
      var packed = joinParts_(function (ks) { return cache.getAll(ks); }, cache.get(k + '_n'), k + '_');
      if (packed) {
        try { out[i] = { book: unpack_(packed), error: '' }; return; } catch (e3) { /* fall through to a fresh read */ }
      }
    }
    toRead.push(i);
  });

  if (toRead.length) {
    var fresh = readBooksParallel_(toRead.map(function (i) { return sources[i]; }));
    fresh.forEach(function (f, j) {
      var i = toRead[j];
      out[i] = f;
      if (f.book && modified[sources[i].id]) {
        try {
          var packed = pack_(f.book), parts = {}, n = 0;
          for (var p = 0; p < packed.length; p += CACHE_CHUNK) parts[keys[i] + '_' + (n++)] = packed.substr(p, CACHE_CHUNK);
          parts[keys[i] + '_n'] = String(n);
          parts[keys[i] + '_mt'] = modified[sources[i].id];
          cache.putAll(parts, BOOK_CACHE_TTL);
        } catch (e4) { /* fine: this source just gets read fresh again next time too */ }
      }
    });
  }
  return out;
}

function q_(tab) { return "'" + String(tab).replace(/'/g, "''") + "'"; }

function loadSourcesCfg_() {
  var sheet = SpreadsheetApp.openById(cfg_('REGISTRY_ID')).getSheetByName(SOURCES_TAB);
  if (!sheet) throw new Error('Registry tab not found: ' + SOURCES_TAB);
  var rows = sheet.getDataRange().getDisplayValues();
  var head = lowerRow_(rows[0]);
  var c = function (n) { return head.indexOf(n); };
  return rows.slice(1).map(function (r) {
    return {
      sysId: String(r[c('system id')] || '').trim(), system: String(r[c('system')] || '').trim(),
      type: String(r[c('type')] || '').trim(), id: String(r[c('spreadsheet id')] || '').trim(),
      tab: String(r[c('tab')] || '').trim(), active: isTrue_(r[c('active')])
    };
  }).filter(function (s) { return s.active && s.id && s.tab; });
}

/* ================= Names -> emails ================= */

function normName_(s) {
  return String(s || '').toLowerCase()
    .replace(/\b(ma'?am|madam|sir|ji)\b/g, ' ')
    .replace(/[^a-z0-9@.ऀ-ॿ ]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function buildNameMap_(raw) {
  var map = {}, firstNames = {};
  var add = function (name, email) {
    var k = normName_(name), e = normaliseEmail_(email);
    if (!k || e.indexOf('@') < 1) return;
    map[k] = map[k] || [];
    if (map[k].indexOf(e) === -1) map[k].push(e);
  };

  loadPeople_(false).forEach(function (p) {
    if (PORTAL_ROLES.indexOf(p.role) === -1 || p.accountType === 'Alias') return;
    add(p.name, p.emails[0]);
    var first = normName_(p.name).split(' ')[0];
    if (first) (firstNames[first] = firstNames[first] || []).push(p.emails[0]);
  });
  Object.keys(firstNames).forEach(function (f) {
    if (firstNames[f].length === 1 && !map[f]) add(f, firstNames[f][0]);
  });

  raw.forEach(function (r) {
    if (!r.book) return;
    (r.book.tabs['Doer Emails'] || []).slice(1).forEach(function (row) { if (row[2] && row[1]) add(row[2], row[1]); });
    var en = r.book.tabs['EMPLOYEES|A'], ee = r.book.tabs['EMPLOYEES|D'];
    if (en && ee) en.forEach(function (row, i) { if (i > 0 && row[0] && ee[i] && ee[i][0]) add(row[0], ee[i][0]); });
  });

  var sheet = SpreadsheetApp.openById(cfg_('REGISTRY_ID')).getSheetByName(NAMES_TAB);
  if (sheet) sheet.getDataRange().getDisplayValues().slice(1).forEach(function (r) {
    var k = normName_(r[0]);
    if (!k) return;
    var e = normaliseEmail_(r[1]);
    if (e === '-') map[k] = [];                  // "-" = not a person
    else if (e.indexOf('@') > 0) map[k] = [e];   // MIS override wins
  });
  return { map: map, unmatched: {} };
}

/** "Kishan / Priya", "Babu - 98673 24934", "x@gmail.com" -> [emails]. */
function resolveNames_(text, names) {
  var out = [];
  String(text || '').split(/\s*(?:\/|,|&|\band\b|\n)\s*/i).forEach(function (part) {
    var raw = part.replace(/\s+-\s*[\d\s+]*$/, '').trim();
    if (!raw) return;
    if (/@/.test(raw)) { var em = normaliseEmail_(raw); if (out.indexOf(em) === -1) out.push(em); return; }
    var hit = names.map[normName_(raw)];
    if (hit) hit.forEach(function (e) { if (out.indexOf(e) === -1) out.push(e); });
    else names.unmatched[raw] = true;
  });
  return out;
}

/* ================= Parsers ================= */

/**
 * FMS (all F2D sheets + Hiring): row 2 = step names, row 3 = Who, row 6 = labels,
 * data from row 7. Each "Planned" column followed by "Actual" is one step.
 */
function parseFms_(src, book, names, cutoff, horizon) {
  var v = book.tabs[src.tab];
  if (!v || v.length < 7) return [];
  var labels = lowerRow_(v[5]), stepRow = v[1] || [], whoRow = v[2] || [];
  var keyCol = firstCol_(labels, ['unique key', 'repair id', 'transaction id', 'order number', 'job id', 'product']);
  var labelCols = ['customer name', 'customer first name', 'full name', 'job title / role', 'article name', 'article']
    .map(function (n) { return labels.indexOf(n); }).filter(function (i) { return i > -1; });
  var lastNameCol = labels.indexOf('customer last name');

  var steps = [], prevEnd = 0;
  for (var c = 1; c < labels.length - 1; c++) {
    if (labels[c] !== 'planned' || labels[c + 1] !== 'actual') continue;
    var nameCol = -1;
    for (var b = c; b >= prevEnd && b >= 1; b--) { if (String(stepRow[b] || '').trim()) { nameCol = b; break; } }
    steps.push({
      planned: c, actual: c + 1, doer: labels[c - 1] === 'doer' ? c - 1 : -1,
      ans: (labels[c + 2] === 'yes/no' || labels[c + 2] === 'status') ? c + 2 : -1,
      name: nameCol > -1 ? String(stepRow[nameCol]).trim() : 'Step ' + (steps.length + 1),
      who: nameCol > -1 ? String(whoRow[nameCol] || '').trim() : ''
    });
    prevEnd = c + 2;
  }

  var stepDoer = {};
  (book.tabs['Doer Emails'] || []).slice(1).forEach(function (r) {
    if (r[0] && r[1]) stepDoer[normName_(r[0])] = [normaliseEmail_(r[1])];
  });
  // DB_Format = the open steps with their FINAL doer (same column Data Studio filters on)
  var finalDoer = {}, markLink = {};
  var dv = book.tabs['DB_Format'] || [];
  if (dv.length > 1) {
    var dh = lowerRow_(dv[0]);
    var ck = dh.indexOf('unique key'), cs = dh.indexOf('step'), cf = dh.indexOf('final doer email'), cl = dh.indexOf('link');
    if (ck > -1 && cs > -1) dv.slice(1).forEach(function (r) {
      var dk = String(r[ck] || '').trim() + '|' + normName_(r[cs]);
      if (cf > -1 && r[cf]) finalDoer[dk] = normaliseEmail_(r[cf]);
      if (cl > -1 && /^https:\/\/docs\.google\.com\/forms\//.test(String(r[cl] || ''))) markLink[dk] = String(r[cl]);
    });
  }

  var ATTRS = ['enquiry for', 'handled by ?', 'handled by', 'assign to', 'kaarigar name', 'vendor name',
               'customer type', 'via', 'delivery type', 'product name',
               // Vendor scorecard (Step 11): O2D promise / extension, P2D pieces
               'order number', 'confirmed vendor', 'delivery time', 'extended delivery time', 'extended date', 'number of pieces'];
  var attrCols = ATTRS.map(function (n) { return [n.replace(' ?', ''), labels.indexOf(n)]; })
    .filter(function (x) { return x[1] > -1; });
  var items = {};
  var out = [];
  for (var r = 6; r < v.length; r++) {
    var row = v[r] || [];
    if (!row[0] && !row[1]) continue;
    var key = keyCol > -1 ? String(row[keyCol] || '').trim() : '';
    var before = out.length;
    var label = labelCols.map(function (i) { return String(row[i] || '').trim(); }).filter(Boolean)[0] || '';
    if (lastNameCol > -1 && labels[labelCols[0]] === 'customer first name' && row[lastNameCol]) {
      label = (label + ' ' + String(row[lastNameCol]).trim()).trim();
    }
    steps.forEach(function (st, si) {
      var p = toMs_(row[st.planned]);
      if (!p) return;                                    // step not reached yet
      var a = toMs_(row[st.actual]);
      if (a && p < cutoff) return;                       // finished long ago
      if (!a && p > horizon) return;
      var who = [];
      var fd = !a ? finalDoer[key + '|' + normName_(st.name)] : '';
      if (fd) who = [fd];                                // open step: DB_Format final doer decides
      else {
        if (st.doer > -1 && String(row[st.doer] || '').trim()) who = resolveNames_(row[st.doer], names);
        if (!who.length) who = stepDoer[normName_(st.name)] || [];
        if (!who.length && st.who) who = resolveNames_(st.who, names);
      }
      var t = { s: src.sysId, n: src.system, y: 'FMS', k: key || 'Row ' + (r + 1), l: label,
                t: st.name, p: p, a: a, d: Boolean(a), o: a ? a <= p : null, w: who, u: r + 1, i: si };
      if (!a && markLink[key + '|' + normName_(st.name)]) t.m = markLink[key + '|' + normName_(st.name)];
      if (st.ans > -1 && row[st.ans]) t.v = String(row[st.ans]).trim().slice(0, 20);
      out.push(t);
    });
    if (out.length > before) {                         // item has steps in the window: keep its details
      var at = {};
      attrCols.forEach(function (x) { var val = String(row[x[1]] || '').trim(); if (val) at[x[0]] = val.slice(0, 40); });
      items[src.sysId + '|' + (key || 'Row ' + (r + 1))] = { ts: toMs_(row[0]), a: at };
    }
  }
  out.items = items;
  out.check = reconcileFms_(out, dv);
  return out;
}

/**
 * Self-check: DB_Format is the pending list Data Studio uses. Every open step
 * planned up to the end of today should appear in both lists.
 * Returns counts and up to 5 examples each way (shown in Data health).
 */
function reconcileFms_(tasks, dv) {
  if (!dv || dv.length < 2) return null;
  var dh = lowerRow_(dv[0]);
  var ck = dh.indexOf('unique key'), cs = dh.indexOf('step');
  if (ck < 0 || cs < 0) return null;
  var endToday = istMs_(Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'), '23:59:59');
  var keyOf = function (k, step) { return String(k || '').trim() + '|' + normName_(step); };
  var db = {}, portal = {};
  dv.slice(1).forEach(function (r) {
    if (String(r[ck] || '').trim()) db[keyOf(r[ck], r[cs])] = String(r[ck]).trim() + ' / ' + String(r[cs] || '').trim();
  });
  tasks.forEach(function (t) {
    if (!t.d) portal[keyOf(t.k, t.t)] = t.k + ' / ' + t.t;   // DB_Format also lists future next steps
  });
  var missing = Object.keys(db).filter(function (k) { return !portal[k]; }).map(function (k) { return db[k]; });
  var extra = Object.keys(portal).filter(function (k) { return !db[k]; }).map(function (k) { return portal[k]; });
  return { db: Object.keys(db).length, portal: Object.keys(portal).length,
           missing: missing.length, extra: extra.length,
           missingEx: missing.slice(0, 5), extraEx: extra.slice(0, 5) };
}

/** Checklist "Master": the Email column is the final doer (buddy already reflected). */
function parseChecklist_(src, book, names, cutoff, horizon) {
  var v = book.tabs[src.tab] || [];
  if (v.length < 2) return [];
  var h = lowerRow_(v[0]);
  var col = function (n) { return h.indexOf(n); };
  var cTask = col('task'), cP = col('planned'), cA = col('actual'), cE = col('email'),
      cAcc = col('email of person accountable'), cF = col('freq'), cId = col('task id'), cN = col('name');
  if (cTask < 0 || cP < 0 || cA < 0 || cE < 0) throw new Error('Master needs Task, Planned, Actual and Email columns');

  var out = [];
  for (var r = 1; r < v.length; r++) {
    var row = v[r] || [];
    var p = toMs_(row[cP]);
    if (!p || p > horizon || p < cutoff) continue;       // checklists: misses older than the window are not carried
    var a = toMs_(row[cA]);
    var who = row[cE] ? resolveNames_(row[cE], names)
            : row[cAcc] ? resolveNames_(row[cAcc], names) : resolveNames_(row[cN], names);
    out.push({ s: src.sysId, n: src.system, y: 'Checklist', k: cId > -1 ? String(row[cId] || '') : String(r + 1),
               l: '', t: String(row[cTask] || '').trim(), p: p, a: a, d: Boolean(a), o: a ? a <= p : null,
               w: who, u: r + 1, f: cF > -1 ? String(row[cF] || '') : '' });
  }
  return out;
}

/** Delegation "Master": due = Latest Revision (end of that day). */
function parseDelegation_(src, book, names, cutoff, horizon) {
  var v = book.tabs[src.tab] || [];
  if (v.length < 2) return [];
  var h = lowerRow_(v[0]);
  var col = function (n) { return h.indexOf(n); };
  var cId = col('task id'), cN = col('name'), cT = col('task'), cL = col('latest revision'),
      cFirst = col('first date'), cR = col('total revisions'), cS = col('status');

  var out = [];
  for (var r = 1; r < v.length; r++) {
    var row = v[r] || [];
    if (!row[cT]) continue;
    var due = toMs_(cL > -1 && row[cL] ? row[cL] : row[cFirst]);
    if (!due) continue;
    due = endOfDay_(due);
    var done = /complete/i.test(String(row[cS] || ''));
    if (done && due < cutoff) continue;
    if (!done && due > horizon) continue;
    out.push({ s: src.sysId, n: src.system, y: 'Delegation', k: String(row[cId] || r + 1), l: String(row[cS] || ''),
               t: String(row[cT]).trim(), p: due, a: null, d: done, o: done ? (Number(row[cR]) || 0) === 0 : null,
               w: resolveNames_(row[cN], names), u: r + 1, rev: Number(row[cR]) || 0 });
  }
  return out;
}

/**
 * Attendance: ATTENDANCE has every day up to yesterday (built each night).
 * Today (and any day not yet processed) comes live from RAW_DATA check-ins.
 * MONTHLY_SUMMARY gives the official month totals.
 */
/**
 * Items with karigars (Step 10): Repair web app "Repair_Issued". An item is
 * still with the karigar while its Status is not Completed and it has no
 * (non-reversed) row in Repair_Received. Customer mobile numbers are not kept.
 */
function parseKarigar_(src, book, names) {
  var v = book.tabs[src.tab] || [];
  if (v.length < 2) return [];
  var head = lowerRow_(v[0]);
  var c = function (n) { return head.indexOf(n); };
  var ci = { id: c('repair id'), at: c('date & time'), fn: c('customer first name'), ln: c('customer last name'),
             prod: c('product name'), wt: c('issue weight'), desc: c('repair description'),
             kar: c('kaarigar name'), st: c('status'), by: c('created by') };
  if (ci.id < 0 || ci.kar < 0 || ci.st < 0) throw new Error(src.tab + ': Repair ID / Kaarigar Name / Status column not found');

  var back = {}, ra = book.tabs['Repair_Received|A'] || [], rr = book.tabs['Repair_Received|R'] || [];
  ra.forEach(function (row, i) {
    if (i === 0 || !row[0]) return;
    var rev = String((rr[i] || [])[3] || '');            // R Status, S Updated By, T Notes, U Reversal Status
    if (/revers/i.test(rev) && !/\bnot\b/i.test(rev)) return;
    back[String(row[0]).trim()] = true;
  });

  var out = [];
  v.forEach(function (row, i) {
    if (i === 0) return;
    var id = String(row[ci.id] || '').trim();
    if (!id) return;
    var st = String(row[ci.st] || '').trim().toLowerCase();
    if (st === 'completed' || st === 'cancelled' || st === 'canceled' || back[id]) return;
    var cell = function (k) { return ci[k] > -1 ? cleanName_(row[ci[k]]) : ''; };
    out.push({
      id: id, at: toMs_(row[ci.at]) || null,
      cust: cleanName_(cell('fn') + ' ' + cell('ln')), prod: cell('prod'), wt: cell('wt'),
      desc: cell('desc').slice(0, 120), kar: cell('kar') || 'Not named',
      by: resolveNames_(row[ci.by], names), u: i + 1
    });
  });
  return out;
}

/** Adds the Repair FMS people who chase or bring back each item (follow-up / wapas steps). */
function addKarigarFollowers_(karigar, tasks) {
  if (!karigar.length) return;
  var byKey = {};
  karigar.forEach(function (k) { byKey[k.s + '|' + k.id] = k; });
  tasks.forEach(function (t) {
    var k = t.y === 'FMS' && byKey[t.s + '|' + t.k];
    if (!k || !/follow|wapas|bring|lekar|receiv/i.test(t.t)) return;
    t.w.forEach(function (e) { if (k.by.indexOf(e) === -1) k.by.push(e); });
  });
}

/**
 * karigar {session}: items still with karigars, oldest first.
 * Doer: only items they created or have to follow up / bring back.
 */
function actionKarigar_(req) {
  var user = findPerson_(readSession_(req.session));
  var data = loadSnapshot_() || buildSnapshotLocked_(60000) || loadSnapshot_();
  if (!data) throw apiError_('busy');
  var isDoer = user.role === 'Doer';
  var list = (data.karigar || []).filter(function (k) {
    return !isDoer || k.by.some(function (e) { return user.emails.indexOf(e) > -1; });
  }).map(function (k) {
    return { id: k.id, at: k.at, customer: k.cust, product: k.prod, weight: k.wt, description: k.desc,
             karigar: k.kar, who: k.by, url: (data.bases[k.b] || '') + k.u };
  }).sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
  var names = {};
  loadPeople_(false).forEach(function (p) { p.emails.forEach(function (e) { names[e] = p.name; }); });
  return { ok: true, scope: isDoer ? 'self' : 'all', configured: Array.isArray(data.karigar),
           items: list, names: names, builtAt: data.builtAt };
}

function parseAttendance_(src, book, names, cutoff) {
  var cutKey = Utilities.formatDate(new Date(cutoff), TZ, 'yyyy-MM-dd');
  var days = [], lastKey = '';

  var v = book.tabs[src.tab] || [];
  if (v.length > 1) {
    var h = lowerRow_(v[0]);
    var col = function (n) { return h.indexOf(n); };
    for (var r = 1; r < v.length; r++) {
      var row = v[r] || [];
      var date = dateKey_(row[col('date')]);
      if (!date) continue;
      if (date > lastKey) lastKey = date;
      if (date < cutKey) continue;
      var who = resolveNames_(row[col('employee name')], names);
      if (!who.length) continue;
      days.push({
        date: date, email: who[0], name: cleanName_(row[col('employee name')]),
        checkIn: row[col('check-in time')] || '', checkOut: row[col('check-out time')] || '',
        hours: Number(row[col('working hours')]) || 0, status: row[col('status')] || '',
        late: /^y/i.test(row[col('late')] || ''), lateBy: Number(row[col('late by (mins)')]) || 0,
        dayType: row[col('day type')] || '', earlyLeave: /^y/i.test(row[col('early leave')] || ''), live: false
      });
    }
  }

  // Shift start + grace per employee (EMPLOYEES G:I), to judge "late" for today
  var shift = {};
  var en = book.tabs['EMPLOYEES|A'] || [], eg = book.tabs['EMPLOYEES|G'] || [];
  var gh = lowerRow_(eg[0] || []);
  var cStart = gh.indexOf('shift_start'), cGrace = gh.indexOf('grace_period_mins');
  en.forEach(function (row, i) {
    if (i === 0 || !row[0] || !eg[i]) return;
    shift[normName_(row[0])] = { start: String(eg[i][cStart] || ''), grace: Number(eg[i][cGrace]) || 0 };
  });

  // Live days from RAW_DATA (any day after the last processed day)
  var live = {}, liveToday = 0;
  var rv = book.tabs['RAW_DATA'] || [];
  if (rv.length > 1) {
    var rh = lowerRow_(rv[0]);
    var cTs = rh.indexOf('timestamp'), cNm = rh.indexOf('employee name'), cAc = rh.indexOf('action');
    for (var i = 1; i < rv.length; i++) {
      var rr = rv[i] || [];
      var ms = toMs_(rr[cTs]);
      if (!ms) continue;
      var dk = Utilities.formatDate(new Date(ms), TZ, 'yyyy-MM-dd');
      if (dk <= lastKey) continue;
      var nm = cleanName_(rr[cNm]);
      var k = dk + '|' + normName_(nm);
      var e = live[k] = live[k] || { date: dk, name: nm, inMs: 0, outMs: 0 };
      var action = String(rr[cAc] || '').toLowerCase();
      if (action.indexOf('out') > -1) { if (ms > e.outMs) e.outMs = ms; }
      else if (action.indexOf('in') > -1) { if (!e.inMs || ms < e.inMs) e.inMs = ms; }
    }
  }
  Object.keys(live).forEach(function (k) {
    var e = live[k];
    var who = resolveNames_(e.name, names);
    if (!who.length || !e.inMs) return;
    var hhmm = function (ms) { return ms ? Utilities.formatDate(new Date(ms), TZ, 'HH:mm') : ''; };
    var s = shift[normName_(e.name)], lateBy = 0;
    var sm = s && s.start.match(/^(\d{1,2}):(\d{2})/);
    if (sm) {
      var startMs = istMs_(e.date, pad_(sm[1]) + ':' + sm[2] + ':00');
      lateBy = Math.max(0, Math.round((e.inMs - startMs) / 60000) - s.grace);
    }
    days.push({
      date: e.date, email: who[0], name: e.name, checkIn: hhmm(e.inMs), checkOut: hhmm(e.outMs),
      hours: e.outMs ? Math.round((e.outMs - e.inMs) / 36000) / 100 : 0,
      status: e.outMs ? 'Present' : 'Checked in', late: lateBy > 0, lateBy: lateBy,
      dayType: '', earlyLeave: false, live: true
    });
    liveToday++;
  });

  // Official month totals
  var monthly = [];
  var mv = book.tabs['MONTHLY_SUMMARY'] || [];
  if (mv.length > 1) {
    var mh = lowerRow_(mv[0]);
    var mc = function (n) { return mh.indexOf(n); };
    mv.slice(1).forEach(function (row) {
      var who = resolveNames_(row[mc('employee name')], names);
      if (!who.length || !row[mc('month')]) return;
      monthly.push({
        email: who[0], name: cleanName_(row[mc('employee name')]), month: String(row[mc('month')]).slice(0, 7),
        workingDays: Number(row[mc('working days')]) || 0, present: Number(row[mc('present days')]) || 0,
        absent: Number(row[mc('absent days')]) || 0, late: Number(row[mc('late count')]) || 0,
        halfDays: Number(row[mc('half days')]) || 0, fullDays: Number(row[mc('full days')]) || 0,
        earlyLeave: Number(row[mc('early leave count')]) || 0
      });
    });
  }
  // Work anniversaries: EMPLOYEES Date_Of_Joining (column K)
  var joins = [], ek = book.tabs['EMPLOYEES|K'] || [];
  if (ek.length && /joining/i.test(String((ek[0] || [])[0] || ''))) {
    en.forEach(function (row, i) {
      if (i === 0 || !row[0] || !ek[i] || !ek[i][0]) return;
      var who = resolveNames_(row[0], names), d = dateKey_(ek[i][0]);
      if (who.length && d) joins.push({ email: who[0], name: cleanName_(row[0]), doj: d });
    });
  }
  return { days: days, monthly: monthly, liveToday: liveToday, joins: joins };
}

/* ================= Small helpers ================= */

function lowerRow_(row) { return (row || []).map(function (x) { return String(x == null ? '' : x).trim().toLowerCase(); }); }
function cleanName_(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
function shortErr_(err) { return String(err && err.message || err).slice(0, 200); }

function firstCol_(labels, list) {
  for (var i = 0; i < list.length; i++) { var c = labels.indexOf(list[i]); if (c > -1) return c; }
  return -1;
}

function istMs_(dateKey, time) {
  return Utilities.parseDate(dateKey + ' ' + time, TZ, 'yyyy-MM-dd HH:mm:ss').getTime();
}

/** "dd/MM/yyyy HH:mm:ss", "dd/MM/yyyy", "yyyy-MM-dd" (as shown in the sheet) -> ms in IST. */
function toMs_(v) {
  if (!v) return null;
  if (Object.prototype.toString.call(v) === '[object Date]') return isNaN(v.getTime()) ? null : v.getTime();
  var s = String(v).trim();
  var m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return istMs_(m[3] + '-' + pad_(m[2]) + '-' + pad_(m[1]), pad_(m[4] || 0) + ':' + pad_(m[5] || 0) + ':' + pad_(m[6] || 0));
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) return istMs_(m[1] + '-' + m[2] + '-' + m[3], pad_(m[4] || 0) + ':' + pad_(m[5] || 0) + ':' + pad_(m[6] || 0));
  return null;
}

function dateKey_(v) {
  var ms = toMs_(v);
  return ms ? Utilities.formatDate(new Date(ms), TZ, 'yyyy-MM-dd') : '';
}

function endOfDay_(ms) { return istMs_(Utilities.formatDate(new Date(ms), TZ, 'yyyy-MM-dd'), '23:59:59'); }

function pad_(n) { n = String(n); return n.length < 2 ? '0' + n : n; }

function monthsBetween_(fromKey, toKey) {
  var out = [], y = Number(fromKey.slice(0, 4)), m = Number(fromKey.slice(5, 7));
  var ty = Number(toKey.slice(0, 4)), tm = Number(toKey.slice(5, 7));
  while (y < ty || (y === ty && m <= tm)) {
    out.push(y + '-' + pad_(m));
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

/* ================= Sheet activity (last edited) ================= */

var ACTIVITY_KEY = 'activity_v1';
var ACTIVITY_EVERY_MS = 30 * 60 * 1000;   // refreshed at most every 30 minutes

/**
 * "Last edited" time of every Google Sheet linked in the Registry Links tab,
 * from Drive metadata (read-only scope). Google does not tell scripts when a
 * file was merely OPENED by someone, only when it was last EDITED.
 * Stored small (a few KB) in Script Properties.
 */
function refreshActivity_(force) {
  var props = PropertiesService.getScriptProperties();
  var old = loadActivity_();
  if (!force && old && Date.now() - old.builtAt < ACTIVITY_EVERY_MS) return old;

  var sheet = SpreadsheetApp.openById(cfg_('REGISTRY_ID')).getSheetByName('Links');
  var rows = sheet.getDataRange().getDisplayValues();
  var h = lowerRow_(rows[0]), cU = h.indexOf('url'), cS = h.indexOf('system id'), cL = h.indexOf('label');
  var ids = {};
  rows.slice(1).forEach(function (r) {
    var m = String(r[cU] || '').match(/docs\.google\.com\/spreadsheets\/d\/([\w-]{20,})(\/(copy))?/);
    if (m && !m[3]) { (ids[m[1]] = ids[m[1]] || []).push(r[cS]); ids[m[1]].label = ids[m[1]].label || r[cL]; }
  });

  var files = [], errors = [];
  Object.keys(ids).forEach(function (id) {
    try {
      var f = Drive.Files.get(id, { fields: 'name,modifiedTime,lastModifyingUser(displayName)', supportsAllDrives: true });
      files.push({ id: id, name: f.name, t: Date.parse(f.modifiedTime),
                   by: (f.lastModifyingUser && f.lastModifyingUser.displayName) || '', sys: ids[id] });
    } catch (e) { errors.push('"' + (ids[id].label || id) + '" (' + ids[id].join('/') + ')'); }
  });
  var data = { builtAt: Date.now(), files: files, errors: errors };
  saveActivity_(props, data);
  return data;
}

/**
 * Stored compressed and split into 8.5 KB parts, so any number of linked sheets fits
 * (one property can hold only 9 KB; the old single-value save failed quietly when bigger,
 * which made every 10-minute run ask Drive about every file again).
 */
function saveActivity_(props, data) {
  try {
    var packed = pack_(data), parts = {}, n = 0;
    for (var i = 0; i < packed.length; i += PROP_CHUNK) parts[ACTIVITY_KEY + '_p' + (n++)] = packed.substr(i, PROP_CHUNK);
    parts[ACTIVITY_KEY + '_pn'] = String(n);
    props.setProperties(parts, false);
    props.deleteProperty(ACTIVITY_KEY);                      // old single-value format
  } catch (e) { console.warn('Activity not stored: ' + e); }
}

function loadActivity_() {
  try {
    var props = PropertiesService.getScriptProperties();
    var packed = joinParts_(function () { return props.getProperties(); }, props.getProperty(ACTIVITY_KEY + '_pn'), ACTIVITY_KEY + '_p');
    if (packed) return unpack_(packed);
    return JSON.parse(props.getProperty(ACTIVITY_KEY) || 'null');   // old format, until the next refresh
  } catch (e) { return null; }
}

/* ===== Drive-based snapshot overflow ===== */

var DRIVE_SNAP_NAME = 'pj_portal_snapshot.gz';

/** Save packed snapshot to a Drive file (create or overwrite). */
function saveToDrive_(packed) {
  var blob = Utilities.newBlob(packed, 'application/octet-stream', DRIVE_SNAP_NAME);
  var existing = getDriveSnapFile_();
  if (existing) {
    existing.setContent(packed);
  } else {
    DriveApp.createFile(blob);
  }
}

/** Load packed snapshot from a Drive file. Returns the packed string or null. */
function loadFromDrive_() {
  var file = getDriveSnapFile_();
  if (!file) return null;
  return file.getBlob().getDataAsString();
}

/** Find the snapshot file in the script owner's Drive root. */
function getDriveSnapFile_() {
  var files = DriveApp.getFilesByName(DRIVE_SNAP_NAME);
  return files.hasNext() ? files.next() : null;
}

/* ===== Step 6: Error alerting and Properties monitoring ===== */

var ALERT_EMAIL = 'mis@pratapjewellers.in';
var ALERT_COOLDOWN_KEY = 'alert_cooldown_';

/** Send an email alert, throttled to at most once per hour per subject. */
function alertMIS_(subject, body) {
  var cache = CacheService.getScriptCache();
  var key = ALERT_COOLDOWN_KEY + Utilities.base64Encode(subject);
  if (cache.get(key)) return; // already alerted this hour
  try {
    MailApp.sendEmail(ALERT_EMAIL, 'PJ Portal: ' + subject, body);
    cache.put(key, '1', 3600); // 1 hour cooldown
  } catch (e) { console.error('Alert email failed: ' + e); }
}

/** Check snapshot health and alert if thresholds are breached. */
function checkSnapshotHealth_(data) {
  if (!data || !data.health) return;
  var h = data.health;
  var warnings = [];
  if (h.sizeKb > HEALTH_THRESHOLDS.snapshotKb) {
    warnings.push('Snapshot size ' + h.sizeKb + ' KB exceeds ' + HEALTH_THRESHOLDS.snapshotKb + ' KB threshold');
  }
  if (h.totalMs > HEALTH_THRESHOLDS.rebuildMs) {
    warnings.push('Rebuild took ' + h.totalMs + ' ms (threshold: ' + HEALTH_THRESHOLDS.rebuildMs + ' ms)');
  }
  (h.sources || []).forEach(function (s) {
    if (s.error) warnings.push(s.system + ' [' + s.tab + ']: ERROR — ' + s.error);
    if (s.rows > HEALTH_THRESHOLDS.sourceRows) {
      warnings.push(s.system + ' [' + s.tab + ']: ' + s.rows + ' rows exceeds ' + HEALTH_THRESHOLDS.sourceRows + ' threshold');
    }
  });
  if (warnings.length) {
    alertMIS_('⚠️ Snapshot health warnings', warnings.join('\n') +
      '\n\nTime: ' + new Date().toLocaleString('en-IN', { timeZone: TZ }));
  }
}

/** Check Script Properties usage and warn if nearing limit. */
function checkPropertiesUsage_() {
  var cache = CacheService.getScriptCache();
  if (cache.get('prop_check_done')) return; // check once per hour
  try {
    var all = PropertiesService.getScriptProperties().getProperties();
    var totalBytes = 0;
    for (var k in all) totalBytes += k.length + all[k].length;
    var pct = Math.round((totalBytes / 500000) * 100);
    if (pct > HEALTH_THRESHOLDS.propPctWarn) {
      alertMIS_('⚠️ Script Properties at ' + pct + '%',
        'Properties usage: ' + Math.round(totalBytes / 1024) + ' KB of 500 KB (' + pct + '%).\n' +
        'Threshold: ' + HEALTH_THRESHOLDS.propPctWarn + '%.\n' +
        'Count: ' + Object.keys(all).length + ' properties.\n\n' +
        'Consider archiving older data or enabling Drive-based overflow.');
    }
    cache.put('prop_check_done', '1', 3600);
  } catch (e) { console.warn('Properties check failed: ' + e); }
}
