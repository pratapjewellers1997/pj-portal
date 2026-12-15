/**
 * GenericReader.gs — Universal sheet reader for portal data pages.
 * Phase B: available but not wired into any existing flow. Phase C uses it
 * in shadow mode (reads both ways, compares, logs discrepancies to Portal
 * Health) before any UI switchover.
 *
 * Design:
 *   1. Looks up override in Portal Config "System Schemas" (getSchema_ from
 *      PortalConfig.gs).
 *   2. Uses the override's Kind to pick default regex rules per semantic role.
 *   3. Opens the spreadsheet, picks the main tab by hint (or defaults for
 *      the Kind).
 *   4. Reads headers; fuzzy-matches each column to a semantic role; explicit
 *      overrides from Role Overrides JSON take priority.
 *   5. Row-by-row: returns normalized records with mapped roles plus an
 *      _extras bag of any columns that weren't mapped and aren't ignored.
 *   6. Writes Portal Health entries for unmapped columns, rows skipped, and
 *      open failures — never crashes.
 *
 * Semantic roles (null when not present):
 *   primary_key, subject, assigned_to, assigned_to_email, status, due_date,
 *   completed_date, created_date, priority, link, notes, step
 */

var GR_DEFAULT_TABS = {
  'FMS':            ['Form responses 1', 'Master', 'Data', 'Responses'],
  'Checklist':      ['Master', 'Form responses 1', 'Tasks', 'Checklist'],
  'Form-responses': ['Form responses 1', 'Responses'],
  'Register':       ['Register', 'Main', 'Data'],
  'Log':            ['Log', 'Entries'],
  'Custom':         [],
  'Dashboard-only': []
};

/** Per-role fuzzy regex patterns. First match wins. */
var GR_ROLE_PATTERNS = {
  primary_key:       [/^unique\s*key$/i, /^key$/i, /^id$/i, /^task\s*id$/i, /^repair\s*id$/i,
                      /^order\s*(no|number|#)$/i, /^transaction\s*id$/i, /^row\s*id$/i, /\bid$/i],
  subject:           [/^customer\s*name$/i, /^customer$/i, /^name$/i, /^full\s*name$/i,
                      /^first\s*name$/i, /^task$/i, /^title$/i, /^subject$/i, /^article$/i,
                      /^product$/i, /^item$/i],
  assigned_to:       [/^doer\s*name$/i, /^assign(ed)?\s*(to|by)?$/i, /^handled\s*by$/i,
                      /^owner$/i, /^staff$/i, /^who$/i, /^person$/i, /^final\s*doer$/i],
  assigned_to_email: [/\bdoer\s*email\b/i, /\bfinal\s*doer\s*email\b/i,
                      /\bassigned\s*email\b/i, /\bemail\b/i],
  status:            [/^status$/i, /^stage$/i, /^state$/i, /^yes\/no$/i, /^converted$/i],
  due_date:          [/^planned$/i, /^due(\s*date)?$/i, /^deadline$/i, /^target(\s*date)?$/i,
                      /^by$/i, /^eta$/i, /^latest\s*revision$/i],
  completed_date:    [/^actual$/i, /^completed(\s*date)?$/i, /^done(\s*date)?$/i,
                      /^received(\s*date)?$/i, /^closed(\s*date)?$/i, /^resolved\s*at$/i],
  created_date:      [/^timestamp$/i, /^created(\s*(at|date))?$/i, /^first\s*date$/i,
                      /^enquiry\s*date$/i, /^visited\s*date$/i, /^contact\s*date$/i],
  priority:          [/^priority$/i, /^customer\s*priority$/i, /^urgency$/i],
  link:              [/^link$/i, /^url$/i, /^form\s*link$/i],
  notes:             [/^notes?$/i, /^remark$/i, /^comment$/i, /^details?$/i, /^description$/i],
  step:              [/^step$/i, /^step\s*name$/i, /^step\s*code$/i]
};

/**
 * Read any system's main sheet into normalized records.
 *
 * spreadsheetId - the Google Sheets ID (resolved from Registry's Links tab)
 * systemId      - SYS-XX (used for override lookup + Health entries)
 * options       - { shadow: true } makes Health/Log entries say "[shadow]"
 *                 so pilot runs don't drown out real reader issues
 *
 * Returns: { ok, systemId, tab, headerRow, rows, unmapped, mapped, totalRead }
 *   rows[i] is an object like
 *     { primary_key, subject, assigned_to, ..., _extras: {headerName: value} }
 */
function readSystemSheet_(spreadsheetId, systemId, options) {
  var opts = options || {};
  var tag = opts.shadow === true ? '[shadow] ' : '';
  var schema = getSchema_(systemId);
  var kind = (schema && schema.kind) || 'Custom';

  var book;
  try { book = SpreadsheetApp.openById(spreadsheetId); }
  catch (e) {
    pcfgWriteHealth_('Fix', 'Reader', systemId,
      tag + 'Cannot open spreadsheet ' + spreadsheetId + ': ' + String(e.message || e).slice(0, 120));
    return { ok: false, systemId: systemId, rows: [], unmapped: [], tab: null };
  }

  // Pick the main tab
  var sheet = null;
  var tabHint = (schema && schema.tabHint) || '';
  if (tabHint) sheet = book.getSheetByName(tabHint);
  if (!sheet) {
    var candidates = GR_DEFAULT_TABS[kind] || [];
    for (var i = 0; i < candidates.length; i++) {
      sheet = book.getSheetByName(candidates[i]);
      if (sheet) break;
    }
  }
  if (!sheet) {
    sheet = book.getSheets()[0];
    if (sheet) {
      pcfgWriteHealth_('Check', 'Reader', systemId,
        tag + 'No tab hint set and no default tab for kind "' + kind + '" matched; falling back to first tab "' + sheet.getName() + '"');
    }
  }
  if (!sheet) {
    pcfgWriteHealth_('Fix', 'Reader', systemId, tag + 'No tab found in spreadsheet');
    return { ok: false, systemId: systemId, rows: [], unmapped: [], tab: null };
  }

  var headerRow = (schema && schema.headerRow) || 1;
  if (sheet.getLastRow() < headerRow + 1) {
    return { ok: true, systemId: systemId, rows: [], unmapped: [], tab: sheet.getName(), headerRow: headerRow, totalRead: 0 };
  }

  var lastCol = sheet.getLastColumn();
  var headers = sheet.getRange(headerRow, 1, 1, lastCol).getDisplayValues()[0];

  var fuzzy = String(pcfgSetting_('READER_FUZZY', 'ON')).toUpperCase() === 'ON';
  var roleOverrides = (schema && schema.roles) || {};
  var ignore = (schema && schema.ignoreCols) || [];

  var colMap = mapColumnsToRoles_(headers, roleOverrides, ignore, fuzzy);

  if (colMap.unmapped.length) {
    pcfgWriteHealth_('Info', 'Reader', systemId,
      tag + 'Columns not mapped to any semantic role (' + colMap.unmapped.length + '): ' +
      colMap.unmapped.slice(0, 10).join(', ') + (colMap.unmapped.length > 10 ? ' …' : ''));
  }

  var nRows = sheet.getLastRow() - headerRow;
  var data = sheet.getRange(headerRow + 1, 1, nRows, lastCol).getDisplayValues();
  var out = [];
  var skipped = 0;
  var hasPrimaryKeyColumn = colMap.byRole['primary_key'] !== undefined;

  for (var r = 0; r < data.length; r++) {
    var row = data[r];
    var allEmpty = true;
    for (var j = 0; j < row.length; j++) { if (row[j] !== '' && row[j] !== null) { allEmpty = false; break; } }
    if (allEmpty) continue;

    var record = { _extras: {} };
    var hasKey = false;

    for (var c = 0; c < headers.length; c++) {
      var role = colMap.byIndex[c];
      var val = row[c];
      if (role) {
        record[role] = val;
        if (role === 'primary_key' && val !== '' && val != null) hasKey = true;
      } else if (headers[c] && ignore.indexOf(String(headers[c]).trim()) < 0) {
        record._extras[String(headers[c]).trim()] = val;
      }
    }
    if (!hasKey && !hasPrimaryKeyColumn) {
      // No primary_key column at all — synthesise one from the row position
      record.primary_key = systemId + '#' + (r + headerRow + 1);
      hasKey = true;
    }
    if (hasKey) out.push(record);
    else skipped++;
  }

  if (skipped) {
    pcfgWriteHealth_('Check', 'Reader', systemId,
      tag + skipped + ' row(s) skipped: primary_key column is present but empty');
  }

  return {
    ok: true, systemId: systemId, tab: sheet.getName(), headerRow: headerRow,
    rows: out, unmapped: colMap.unmapped, mapped: colMap.byRole,
    totalRead: out.length + skipped
  };
}

/**
 * Build the column-to-role map.
 * Returns:
 *   byIndex[colIdx] = role name or null
 *   byRole[role]    = colIdx
 *   unmapped        = list of header names not matched (excluding ignored)
 */
function mapColumnsToRoles_(headers, overrides, ignore, fuzzy) {
  var byIndex = [];
  for (var k = 0; k < headers.length; k++) byIndex.push(null);
  var byRole = {};
  var used = {};

  // Pass 1: explicit overrides win (exact header match, case-insensitive)
  if (overrides) {
    Object.keys(overrides).forEach(function (role) {
      var target = String(overrides[role] || '').trim().toLowerCase();
      if (!target) return;
      for (var i = 0; i < headers.length; i++) {
        if (String(headers[i]).trim().toLowerCase() === target) {
          byIndex[i] = role; byRole[role] = i; used[i] = 1; return;
        }
      }
    });
  }

  // Pass 2: fuzzy regex for roles not already set
  if (fuzzy) {
    Object.keys(GR_ROLE_PATTERNS).forEach(function (role) {
      if (byRole[role] !== undefined) return;
      var patterns = GR_ROLE_PATTERNS[role];
      for (var i = 0; i < headers.length; i++) {
        if (used[i]) continue;
        var h = String(headers[i] || '').trim();
        if (!h) continue;
        for (var p = 0; p < patterns.length; p++) {
          if (patterns[p].test(h)) {
            byIndex[i] = role; byRole[role] = i; used[i] = 1;
            return;
          }
        }
      }
    });
  }

  // Pass 3: collect unmapped non-ignored headers
  var unmapped = [];
  for (var i2 = 0; i2 < headers.length; i2++) {
    if (!byIndex[i2]) {
      var h2 = String(headers[i2] || '').trim();
      if (h2 && ignore.indexOf(h2) < 0) unmapped.push(h2);
    }
  }
  return { byIndex: byIndex, byRole: byRole, unmapped: unmapped };
}
