/**
 * PJ Portal API — entry points.
 *
 * Deploy: Deploy > New deployment > Web app
 *   Execute as: Me (rohantodkar@pratapjewellers.in)
 *   Who has access: Anyone
 * "Anyone" is safe: every request must carry a Google ID token or a signed
 * portal session, and the API checks it before returning anything.
 *
 * The website sends POST with Content-Type text/plain (no CORS preflight).
 * Body: {"action": "...", ...}
 *
 * Actions (Step 1):
 *   login  {idToken}  -> {ok, session, user}
 *   me     {session}  -> {ok, user}
 *   portal {session}  -> {ok, user, systems, generatedAt}   (Step 2)
 *   work   {session, from, to, person?} -> {ok, tasks, attendance, …}  (Step 3)
 *   lookup {session, q}  -> {ok, items: [{system, key, label, steps}]}  (Step 6)
 *   insights {session, from, to} -> {ok, funnels, turnaround, celebrations}  (Step 7)
 *   karigar {session} -> {ok, items}  (Step 10: items still with karigars)
 *   vendors {session, period} -> {ok, vendors, orders, sources}  (Step 11, Vendors.gs)
 *   checklists / tickChecklist  (Step 12, Checklists.gs: leaving + new joiner checklists)
 *   social / postNotice / readNotice / removeNotice / giveKudos / removeKudos     (Step 8, Social.gs)
 *   inbox / thread / sendMessage / unread (Step 13, Messages.gs: Sheets-based in-portal
 *   messaging — kept, has no frontend page right now; its pattern is reused for ticket
 *   notification badges in Phase 3)
 *
 *   REMOVED Phase 3A (Dec 2026): the Firebase/Firestore chat system's actions
 *   (chatUpload / chatFile / notifyChat / pushRegister / pushUnregister — Chat.gs;
 *   chatAdmin / chatPurge / chatAuditSet / auditChats / auditThread / archiveNow —
 *   ChatAdmin.gs) are disconnected from this router. The frontend chat pages
 *   (messages.js, firebase.js, chatadmin.js) were deleted. Chat.gs and
 *   ChatAdmin.gs themselves are kept in the repo (git history + in case chat
 *   is needed again) but are now dead code as far as the API is concerned.
 *   The Firestore/Firebase project itself was left alone — only the app's
 *   use of it was removed.
 *   accessControl / updateAccessMatrix / updatePersonRole / updatePersonActive
 *   (Step 14, AccessControl.gs: Admin/Owner only — role-to-page matrix in the
 *   Registry's "Portal Access" tab, and Role/Active edits to the People tab)
 *   command {session, from, to} -> {ok, range, staff, groups, totals}
 *   (Step 15, Command.gs: Admin/Owner only — org-wide task health)
 *   pcDashboard {session, from, to} -> {ok, range, summary, tasks, people}
 *   (Step 16, PC.gs: PC/Admin/Owner only — open FMS/checklist follow-ups)
 *   createTicket / getTickets / getTicket / updateTicket / assignTicket /
 *   resolveTicket / closeTicket (Step 17, Tickets.gs: the Sheets-based ticket
 *   system that replaces chat — see Tickets.gs's header for the role rules
 *   and the 30-day auto-archive)
 *   createLead / getLeads / getLead / updateLead / addLeadActivity
 *   (Step 18, CRM.gs: CRM/Admin/Owner only — lead list, pipeline, manual
 *   activity log; Google Reviews/WATI/Runo are frontend placeholders only)
 */

function doGet() {
  return json_({ ok: true, service: 'PJ Portal API', version: API_VERSION });
}

function doPost(e) {
  var t0 = Date.now(), action = '?';
  try {
    var req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    action = String(req.action || '?');
    var result;
    switch (req.action) {
      case 'login': result = actionLogin_(req); break;
      case 'refresh_session': result = actionRefreshSession_(req); break;
      case 'me':    result = actionMe_(req); break;
      case 'portal': result = actionPortal_(req); break;
      case 'work':   result = actionWork_(req); break;
      case 'lookup': result = actionLookup_(req); break;
      case 'insights': result = actionInsights_(req); break;
      case 'karigar':  result = actionKarigar_(req); break;
      case 'vendors':  result = actionVendors_(req); break;
      case 'checklists':    result = actionChecklists_(req); break;
      case 'tickChecklist': result = actionTickChecklist_(req); break;
      // Firebase chat actions removed from the router Phase 3A (Dec 2026) — see
      // the file header. Chat.gs / ChatAdmin.gs are kept but no longer reachable.
      case 'social':       result = actionSocial_(req); break;
      case 'postNotice':   result = actionPostNotice_(req); break;
      case 'readNotice':   result = actionReadNotice_(req); break;
      case 'removeNotice': result = actionRemoveNotice_(req); break;
      case 'giveKudos':    result = actionGiveKudos_(req); break;
      case 'removeKudos':  result = actionRemoveKudos_(req); break;
      case 'inbox':        result = actionInbox_(req); break;
      case 'thread':       result = actionThread_(req); break;
      case 'sendMessage':  result = actionSendMessage_(req); break;
      case 'unread':       result = actionUnread_(req); break;
      case 'accessControl':      result = actionAccessControl_(req); break;
      case 'updateAccessMatrix': result = actionUpdateAccessMatrix_(req); break;
      case 'updatePersonRole':   result = actionUpdatePersonRole_(req); break;
      case 'updatePersonActive': result = actionUpdatePersonActive_(req); break;
      case 'command':      result = actionCommand_(req); break;
      case 'pcDashboard':  result = actionPcDashboard_(req); break;
      case 'createTicket':  result = actionCreateTicket_(req); break;
      case 'getTickets':    result = actionGetTickets_(req); break;
      case 'getTicket':     result = actionGetTicket_(req); break;
      case 'updateTicket':  result = actionUpdateTicket_(req); break;
      case 'assignTicket':  result = actionAssignTicket_(req); break;
      case 'resolveTicket': result = actionResolveTicket_(req); break;
      case 'closeTicket':   result = actionCloseTicket_(req); break;
      case 'unreadTickets':   result = actionUnreadTickets_(req); break;
      case 'markTicketsSeen': result = actionMarkTicketsSeen_(req); break;
      case 'createLead':      result = actionCreateLead_(req); break;
      case 'getLeads':        result = actionGetLeads_(req); break;
      case 'getLead':         result = actionGetLead_(req); break;
      case 'updateLead':      result = actionUpdateLead_(req); break;
      case 'addLeadActivity': result = actionAddLeadActivity_(req); break;
      case 'crmDashboard':    result = actionCrmDashboard_(req); break;
      case 'crmIntrospect':   result = actionCrmIntrospect_(req); break;
      default:      throw apiError_('unknown_action');
    }
    var out = json_(result);
    // Shows up in Apps Script > Executions: which action, how long, how much
    // data went back — so "this tab feels slow" has a real number behind it
    // instead of a guess, next time it comes up.
    console.log('API ' + action + ': ' + (Date.now() - t0) + ' ms, ' + out.getContent().length + ' bytes');
    return out;
  } catch (err) {
    console.log('API ' + action + ' failed: ' + (Date.now() - t0) + ' ms');
    if (err && err.apiCode) return json_({ ok: false, error: err.apiCode });
    console.error(err && err.stack ? err.stack : err);
    return json_({ ok: false, error: 'server_error' });
  }
}

function actionLogin_(req) {
  var google = verifyGoogleIdToken_(req.idToken);
  var user = findPerson_(google.email);
  user.picture = google.picture;
  return { ok: true, session: createSession_(user.email), user: user };
}

/** Refresh a session that is still valid — returns a new token with a fresh expiry. */
function actionRefreshSession_(req) {
  var email = readSession_(req.session);
  var user = findPerson_(email);
  return { ok: true, session: createSession_(user.email), user: user };
}

function actionMe_(req) {
  var email = readSession_(req.session);
  return { ok: true, user: findPerson_(email) };
}

function actionPortal_(req) {
  var email = readSession_(req.session);
  var user = findPerson_(email);
  var portal = buildPortal_(user);
  return {
    ok: true, user: user, systems: withActivity_(portal.systems, user), generatedAt: portal.generatedAt,
    allowedPages: allowedPagesFor_(user.role)
  };
}

/** Adds "last edited" (and, for non-doers, who edited) to every Google Sheet link. */
function withActivity_(systems, user) {
  var act = loadActivity_();
  if (!act || !act.files) return systems;
  var byId = {};
  act.files.forEach(function (f) { byId[f.id] = f; });
  var showWho = user.role !== 'Doer';
  return systems.map(function (s) {
    var copy = JSON.parse(JSON.stringify(s));
    copy.links.forEach(function (l) {
      var m = String(l.url || '').match(/spreadsheets\/d\/([\w-]{20,})/);
      var f = m && byId[m[1]];
      if (f) { l.edited = f.t; if (showWho) l.editedBy = f.by; }
    });
    return copy;
  });
}

function apiError_(code) {
  var err = new Error(code);
  err.apiCode = code;
  return err;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
