/**
 * Shadow.gs — Phase C: shadow-mode comparison between the existing CRM
 * parsers and the new GenericReader.gs, for the NBD stream only.
 *
 * Purpose: let the generic reader run alongside the existing parser for a
 * week so we can see mismatches (count differences, unmapped columns,
 * primary-key miscoverage) in Portal Health WITHOUT changing anything the
 * portal UI returns. If the two paths agree for a week, Phase D flips the
 * reader to be the real path. If they disagree, we fix the reader (or add
 * a System Schemas override row) before touching the UI.
 *
 * Wire-in point: ONE line at the end of readFmsStreamSheetUncached_ in
 * CRM.gs, guarded to run only when streamKey === 'nbd'. Everything else is
 * confined to this file.
 *
 * Fail-soft: every path is wrapped in try/catch. The shadow comparison can
 * fail in any way (Script Property missing, bad JSON override, Apps Script
 * timeout on the extra read, Portal Config sheet temporarily unreachable)
 * and the portal UI is never affected.
 */

var SHADOW_NBD_SYS_ID = 'SYS-09';   // NBD in Registry's Systems tab

/**
 * Compare the existing parser's output with GenericReader_readSystemSheet_.
 *
 * spreadsheetId — the configured NBD sheet ID (from CRM_NBD_ID Script Prop)
 * realForm      — array returned by readFormResponses_ (the real path)
 * realPending   — array returned by readDbFormatPending_ (the real path)
 *
 * Writes:
 *   Portal Log one "Shadow NBD run" row each call (visibility)
 *   Portal Health one Info or Check row depending on whether counts match
 *   Portal Health Fix if anything in this path throws
 */
function shadowCompareNbd_(spreadsheetId, realForm, realPending) {
  try {
    var shadow = readSystemSheet_(spreadsheetId, SHADOW_NBD_SYS_ID, { shadow: true });
    if (!shadow || !shadow.ok) return;  // readSystemSheet_ already wrote its own Health entry

    var realCount   = (realForm    || []).length;
    var realPendCnt = (realPending || []).length;
    var shadowCount = (shadow.rows || []).length;
    var unmapped    = (shadow.unmapped || []).length;
    var mappedKeys  = Object.keys(shadow.mapped || {}).sort();

    var detail = '[shadow] NBD ' +
      'existing=' + realCount + ', generic=' + shadowCount +
      ', tab="' + (shadow.tab || '') + '"' +
      ', mapped=[' + mappedKeys.join(',') + ']' +
      ', unmapped=' + unmapped;

    if (realCount === shadowCount) {
      pcfgWriteHealth_('Info',  'Shadow NBD', 'Counts match', detail);
    } else {
      pcfgWriteHealth_('Check', 'Shadow NBD', 'Count mismatch',
        detail + ', diff=' + Math.abs(realCount - shadowCount));
    }

    pcfgWriteLog_('Shadow NBD',
      'run: existing form=' + realCount + ', pending=' + realPendCnt +
      ', generic rows=' + shadowCount + ', unmapped cols=' + unmapped);
  } catch (e) {
    try {
      pcfgWriteHealth_('Fix', 'Shadow NBD', 'Shadow run failed',
        String((e && e.message) || e).slice(0, 200));
    } catch (e2) { /* truly non-fatal */ }
  }
}
