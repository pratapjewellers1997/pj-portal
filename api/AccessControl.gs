/**
 * PJ Portal API — Access control (Step 14).
 *
 * "Portal Access" tab in the Registry (created automatically, headers:
 * Page ID | Label | Admin | Owner | Manager | Doer | PC | CRM) drives which
 * roles see which portal page. One row per page, cell is Yes/No.
 *
 * DEFAULT_ACCESS below is only a seed: the first time a page is asked for
 * and has no row yet, its default is written to the sheet so it shows up
 * immediately — after that, the sheet is the single source of truth and
 * can be edited by hand or from the #accesscontrol page.
 *
 * Who can do what:
 *   Everyone     : nothing here directly — actionPortal_ uses loadAccess_
 *                  to tell each person which pages they see in the nav.
 *   Admin/Owner  : view the full matrix, toggle role access per page,
 *                  change a person's Role / Active in the People tab.
 *
 * This file never touches System Master or any source FMS/checklist sheet —
 * only the Registry's own "Portal Access" tab and the People tab's Role /
 * Active columns.
 */

var ACCESS_TAB = 'Portal Access';
var ACCESS_CACHE_SECONDS = 120;

// Every portal page and who sees it by default. Add a page here and it
// appears in the matrix (and the sheet) the next time anyone loads the
// portal or the access-control page — nothing else to wire up.
var DEFAULT_ACCESS = [
  { id: 'systems',       label: 'Systems',       roles: ['Admin', 'Owner', 'Manager', 'Doer', 'PC', 'CRM'] },
  { id: 'work',          label: 'Work',          roles: ['Admin', 'Owner', 'Manager', 'Doer', 'PC', 'CRM'] },
  { id: 'board',         label: 'Board',         roles: ['Admin', 'Owner', 'Manager', 'Doer', 'PC', 'CRM'] },
  { id: 'scores',        label: 'Scores',        roles: ['Admin', 'Owner', 'Manager', 'Doer', 'PC', 'CRM'] },
  { id: 'insights',      label: 'Insights',      roles: ['Admin', 'Owner', 'Manager'] },
  { id: 'attendance',    label: 'Attendance',    roles: ['Admin', 'Owner', 'Manager', 'Doer', 'PC', 'CRM'] },
  { id: 'checklists',    label: 'Checklists',    roles: ['Admin', 'Owner', 'Manager'] },
  { id: 'vendors',       label: 'Vendors',       roles: ['Admin', 'Owner', 'Manager', 'Doer', 'PC', 'CRM'] },
  // 'messages' and 'chatadmin' removed Phase 3A along with the chat system.
  // Any leftover rows for them in the sheet are simply ignored (not deleted —
  // nothing here ever deletes a sheet row).
  { id: 'accesscontrol', label: 'Access control', roles: ['Admin', 'Owner'] },
  { id: 'command',       label: 'Command center', roles: ['Admin', 'Owner'] },
  { id: 'pc',            label: 'PC dashboard',  roles: ['PC', 'Admin', 'Owner'] },
  { id: 'tickets',       label: 'Tickets',       roles: ['Admin', 'Owner', 'Manager', 'Doer', 'PC', 'CRM'] },
  { id: 'crm',           label: 'CRM',           roles: ['CRM', 'Admin', 'Owner'] },
];

function accessHeaders_() { HEADERS[ACCESS_TAB] = ['Page ID', 'Label'].concat(PORTAL_ROLES); }

/**
 * Reads "Portal Access", seeding any row that is missing from DEFAULT_ACCESS
 * (so a newly-added page works without anyone touching the sheet) and
 * picking up any extra row someone added by hand directly in the sheet.
 */
function loadAccess_(fresh) {
  var cache = CacheService.getScriptCache();
  if (!fresh) {
    var hit = cache.get('access_v1');
    if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  }
  accessHeaders_();
  var sh = sheetOf_(ACCESS_TAB);
  var nCols = HEADERS[ACCESS_TAB].length;
  var rows = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, nCols).getDisplayValues() : [];
  var byId = {};
  rows.forEach(function (r) { if (r[0]) byId[String(r[0])] = r; });

  var toAppend = [];
  var out = DEFAULT_ACCESS.map(function (def) {
    var r = byId[def.id];
    if (!r) {
      r = [def.id, def.label].concat(PORTAL_ROLES.map(function (role) {
        return def.roles.indexOf(role) > -1 ? 'Yes' : 'No';
      }));
      toAppend.push(r);
      byId[def.id] = r;
    }
    return rowToPage_(r);
  });
  rows.forEach(function (r) {
    if (!r[0] || DEFAULT_ACCESS.some(function (d) { return d.id === String(r[0]); })) return;
    out.push(rowToPage_(r)); // a page someone added straight in the sheet
  });
  if (toAppend.length) {
    toAppend.forEach(function (r) { sh.appendRow(r); });
  }
  try { cache.put('access_v1', JSON.stringify(out), ACCESS_CACHE_SECONDS); } catch (e) {}
  return out;
}

function rowToPage_(r) {
  var roles = {};
  PORTAL_ROLES.forEach(function (role, i) { roles[role] = isTrue_(r[2 + i]); });
  return { id: String(r[0]), label: String(r[1] || r[0]), roles: roles };
}

function clearAccessCache_() { CacheService.getScriptCache().remove('access_v1'); }

/** Page IDs a given role is allowed to see, for building the nav. */
function allowedPagesFor_(role) {
  return loadAccess_(false).filter(function (p) { return p.roles[role]; }).map(function (p) { return p.id; });
}

function requireAccessAdmin_(req) {
  var user = findPerson_(readSession_(req.session));
  if (user.role !== 'Admin' && user.role !== 'Owner') throw apiError_('forbidden');
  return user;
}

/* ================= Read: full matrix + people (Admin/Owner only) ================= */

/** accessControl {session} -> {ok, pages, people, roles} */
function actionAccessControl_(req) {
  requireAccessAdmin_(req);
  var pages = loadAccess_(false);
  var people = loadPeople_(false)
    .filter(function (p) { return p.accountType !== 'Alias'; })
    .map(function (p) {
      return { email: p.emails[0], name: p.name, designation: p.designation, role: p.role, active: p.active };
    })
    .sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
  return { ok: true, pages: pages, people: people, roles: PORTAL_ROLES };
}

/* ================= Writes (Admin/Owner only) ================= */

/** updateAccessMatrix {session, pageId, role, allow} */
function actionUpdateAccessMatrix_(req) {
  requireAccessAdmin_(req);
  var pageId = String(req.pageId || '');
  var role = String(req.role || '');
  if (PORTAL_ROLES.indexOf(role) === -1) throw apiError_('bad_request');
  return withLock_(function () {
    loadAccess_(true); // makes sure the row exists (seeds it if this is a brand-new page)
    accessHeaders_();
    var sh = sheetOf_(ACCESS_TAB);
    var ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
    var col = 3 + PORTAL_ROLES.indexOf(role); // A=Page ID, B=Label, C.. = roles
    var found = false;
    for (var i = 0; i < ids.length; i++) {
      if (String(ids[i][0]) === pageId) { sh.getRange(i + 2, col).setValue(req.allow ? 'Yes' : 'No'); found = true; break; }
    }
    if (!found) throw apiError_('not_found');
    clearAccessCache_();
    return { ok: true };
  });
}

/** updatePersonRole {session, email, role} */
function actionUpdatePersonRole_(req) {
  requireAccessAdmin_(req);
  var email = normaliseEmail_(req.email);
  var role = String(req.role || '');
  if (PORTAL_ROLES.indexOf(role) === -1) throw apiError_('bad_request');
  updatePeopleCell_(email, 'role', role);
  return { ok: true };
}

/** updatePersonActive {session, email, active} */
function actionUpdatePersonActive_(req) {
  requireAccessAdmin_(req);
  var email = normaliseEmail_(req.email);
  updatePeopleCell_(email, 'active', req.active ? 'Yes' : 'No');
  return { ok: true };
}

/**
 * Finds the row for `email` in the Registry's People tab (matching any of
 * the emails in its Email cell) and sets one column by header name.
 * Used only by the access-control page — this is the one place the portal
 * writes to the People tab itself, not a Portal-prefixed tab.
 */
function updatePeopleCell_(email, headerName, value) {
  return withLock_(function () {
    var sh = SpreadsheetApp.openById(cfg_('REGISTRY_ID')).getSheetByName(PEOPLE_TAB);
    if (!sh) throw new Error('Registry tab not found: ' + PEOPLE_TAB);
    var values = sh.getDataRange().getDisplayValues();
    var head = values[0].map(function (h) { return String(h).trim().toLowerCase(); });
    var cEmail = head.indexOf('email'), cCol = head.indexOf(headerName);
    if (cEmail === -1 || cCol === -1) throw new Error('People tab missing column: ' + headerName);
    for (var r = 1; r < values.length; r++) {
      var emails = String(values[r][cEmail] || '').split(/[\s,;]+/).map(normaliseEmail_);
      if (emails.indexOf(email) > -1) {
        sh.getRange(r + 1, cCol + 1).setValue(value);
        CacheService.getScriptCache().remove('people_v1');
        return;
      }
    }
    throw apiError_('not_found');
  });
}
