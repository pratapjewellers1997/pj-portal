/**
 * PortalConfig.gs — Portal's read side into the "3. PORTAL CONFIG" sheet.
 * Phase B (available, not wired yet): no action is dispatched yet; this is
 * the library the rest of the portal will use in Phase C.
 *
 * Script Property required (set once in Apps Script editor):
 *   PORTAL_CONFIG_ID = <spreadsheet ID of "3. PORTAL CONFIG">
 *
 * Cache TTL: 5 minutes per tab. Portal Config's own tick_ logs invalidation
 * events; the portal picks up changes on its next cache miss.
 *
 * Verification: run pcfgTest() from the Apps Script editor once PORTAL_CONFIG_ID
 * is set — it opens the sheet, reads a setting, counts rows in Schemas /
 * Coverage / Dashboards, writes a test entry to Portal Log, and logs the result.
 */

var PCFG_CACHE_KEY = 'pcfg_v1_';
var PCFG_CACHE_SECONDS = 300;

var PCFG_TAB = {
  Settings:   'Settings',
  Schemas:    'System Schemas',
  Coverage:   'Coverage',
  Dashboards: 'Looker Dashboards',
  Health:     'Portal Health',
  Log:        'Portal Log',
  Suggestions:'Suggestions'
};

/** Opens the Portal Config spreadsheet. Throws if the Script Property isn't set. */
function pcfgBook_() {
  var id = cfg_('PORTAL_CONFIG_ID');
  if (!id) throw new Error('Script Property PORTAL_CONFIG_ID is not set. Set it to the spreadsheet ID of "3. PORTAL CONFIG".');
  return SpreadsheetApp.openById(id);
}

/** Generic cached read of a tab as a 2D array (no header row). */
function pcfgRead_(tabName) {
  var cache = CacheService.getScriptCache();
  var key = PCFG_CACHE_KEY + tabName;
  var hit = cache.get(key);
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  var sh = pcfgBook_().getSheetByName(tabName);
  if (!sh || sh.getLastRow() < 2) {
    try { cache.put(key, '[]', PCFG_CACHE_SECONDS); } catch (e) {}
    return [];
  }
  var rows = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getValues()
    .filter(function (r) { return r.some(function (c) { return c !== '' && c !== null; }); });
  try { cache.put(key, JSON.stringify(rows), PCFG_CACHE_SECONDS); } catch (e) {}
  return rows;
}

/* ================= Settings ================= */

var PCFG_SETTINGS_ = null;
function pcfgSetting_(key, dflt) {
  if (!PCFG_SETTINGS_) {
    PCFG_SETTINGS_ = {};
    pcfgRead_(PCFG_TAB.Settings).forEach(function (r) {
      if (r[0]) PCFG_SETTINGS_[String(r[0]).trim()] = String(r[1]).trim();
    });
  }
  var v = PCFG_SETTINGS_[key];
  return (v === undefined || v === '') ? dflt : v;
}

/* ================= System Schemas ================= */

/**
 * Returns the override row for a system, or null if none.
 * Shape: { sysId, linkLabel, kind, tabHint, headerRow, roles, ignoreCols,
 *          status, lastValidated }
 *
 * `roles` is the parsed JSON object from Role Overrides (or null); the generic
 * reader applies this on top of fuzzy matching.
 */
function getSchema_(sysId) {
  var target = String(sysId || '').trim();
  if (!target) return null;
  var rows = pcfgRead_(PCFG_TAB.Schemas);
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][0]).trim() === target) {
      var r = rows[i];
      var roles = null;
      if (r[5]) { try { roles = JSON.parse(String(r[5])); } catch (e) { roles = null; } }
      return {
        sysId: r[0], linkLabel: r[1], kind: r[2], tabHint: r[3],
        headerRow: Number(r[4]) || 1,
        roles: roles,
        ignoreCols: String(r[6] || '').split(',').map(function (s) { return s.trim(); }).filter(String),
        status: r[7], lastValidated: r[8]
      };
    }
  }
  return null;
}

/* ================= Coverage ================= */

/**
 * If a Coverage row is active TODAY and covers (originalEmail × sysId), return
 * the covering email (lowercase). Otherwise return the original email.
 * COVERAGE_CHECK=OFF skips the lookup entirely.
 */
function activeCoverageFor_(originalEmail, sysId) {
  var em = String(originalEmail || '').toLowerCase();
  if (!em) return originalEmail;
  if (String(pcfgSetting_('COVERAGE_CHECK', 'ON')).toUpperCase() !== 'ON') return originalEmail;
  var rows = pcfgRead_(PCFG_TAB.Coverage);
  var now = new Date();
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (String(r[0]).toLowerCase() !== 'yes') continue;
    var from = r[1] ? new Date(r[1]) : null;
    var to   = r[2] ? new Date(r[2]) : null;
    if (!from || !to || isNaN(from) || isNaN(to)) continue;
    var t = now.getTime();
    if (from.getTime() > t || t > (to.getTime() + 86400000 - 1)) continue;
    if (String(r[3] || '').toLowerCase() !== em) continue;
    var sys = String(r[5] || '').toUpperCase();
    if (sys !== 'ALL' && sys.split(/[,\s]+/).indexOf(String(sysId).toUpperCase()) < 0) continue;
    return String(r[4] || '').toLowerCase();
  }
  return originalEmail;
}

/* ================= Dashboards ================= */

/**
 * Returns dashboards whose "Visible to roles" matches ALL or contains the given role.
 * Each entry: { name, url, functionGroup, owner, visibleTo, notes }
 */
function dashboardsFor_(role) {
  var rows = pcfgRead_(PCFG_TAB.Dashboards);
  var r = String(role || '').trim().toUpperCase();
  return rows.filter(function (row) {
    var v = String(row[4] || '').trim().toUpperCase();
    if (!v || v === 'ALL') return true;
    return v.split(/[,\s]+/).indexOf(r) > -1;
  }).map(function (row) {
    return {
      name: row[0], url: row[1], functionGroup: row[2],
      owner: row[3], visibleTo: row[4], notes: row[5]
    };
  });
}

/* ================= Write-back: Health + Log ================= */

/**
 * Append a Portal Health entry. Dedupe by (severity, area, item): bump Count
 * and Last seen if the same key already exists. Non-blocking (try/catch).
 */
function pcfgWriteHealth_(severity, area, item, detail) {
  try {
    var sh = pcfgBook_().getSheetByName(PCFG_TAB.Health);
    if (!sh) return;
    var now = new Date();
    var key = (String(severity) + '|' + String(area) + '|' + String(item)).toLowerCase().replace(/\s+/g, ' ').trim();
    if (sh.getLastRow() >= 2) {
      var vals = sh.getRange(2, 1, sh.getLastRow() - 1, 7).getValues();
      for (var i = 0; i < vals.length; i++) {
        var k = (vals[i][0] + '|' + vals[i][1] + '|' + vals[i][2]).toLowerCase().replace(/\s+/g, ' ').trim();
        if (k === key) {
          var row = i + 2;
          if (detail) sh.getRange(row, 4).setValue(detail);
          sh.getRange(row, 6).setValue(now).setNumberFormat('dd-MMM-yyyy HH:mm');
          sh.getRange(row, 7).setValue((Number(vals[i][6]) || 1) + 1);
          try { CacheService.getScriptCache().remove(PCFG_CACHE_KEY + PCFG_TAB.Health); } catch (e) {}
          return;
        }
      }
    }
    sh.insertRowAfter(1);
    sh.getRange(2, 1, 1, 7).setValues([[severity, area, item, detail || '', now, now, 1]]);
    sh.getRange(2, 5, 1, 2).setNumberFormat('dd-MMM-yyyy HH:mm');
    try { CacheService.getScriptCache().remove(PCFG_CACHE_KEY + PCFG_TAB.Health); } catch (e) {}
  } catch (err) {
    // Non-fatal — health logging must never break the actual request
  }
}

/** Append a Portal Log entry. Caps at 800 rows. Non-blocking. */
function pcfgWriteLog_(area, text) {
  try {
    var sh = pcfgBook_().getSheetByName(PCFG_TAB.Log);
    if (!sh) return;
    sh.insertRowAfter(1);
    sh.getRange(2, 1, 1, 3).setValues([[new Date(), area, text]]);
    sh.getRange(2, 1).setNumberFormat('dd-MMM-yyyy HH:mm');
    if (sh.getLastRow() > 800) sh.deleteRows(801, sh.getLastRow() - 800);
    try { CacheService.getScriptCache().remove(PCFG_CACHE_KEY + PCFG_TAB.Log); } catch (e) {}
  } catch (err) {
    // Non-fatal
  }
}

/* ================= Verification ================= */

/**
 * Run from the Apps Script editor (Run → pcfgTest) to verify wiring.
 * Returns a status string shown in the execution transcript.
 */
function pcfgTest() {
  var out = [];
  try {
    var book = pcfgBook_();
    out.push('Opened: ' + book.getName());
    out.push('AUTO_INVALIDATE = ' + pcfgSetting_('AUTO_INVALIDATE', '(unset)'));
    out.push('READER_FUZZY = ' + pcfgSetting_('READER_FUZZY', '(unset)'));
    out.push('COVERAGE_CHECK = ' + pcfgSetting_('COVERAGE_CHECK', '(unset)'));
    out.push('Schemas rows: ' + pcfgRead_(PCFG_TAB.Schemas).length);
    out.push('Coverage rows: ' + pcfgRead_(PCFG_TAB.Coverage).length);
    out.push('Dashboards rows: ' + pcfgRead_(PCFG_TAB.Dashboards).length);
    pcfgWriteLog_('Test', 'pcfgTest() ran successfully from Apps Script editor');
    out.push('Wrote test entry to Portal Log.');
  } catch (e) {
    out.push('ERROR: ' + String(e.message || e));
  }
  Logger.log(out.join('\n'));
  return out.join(' | ');
}
