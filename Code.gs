/**
 * FLI Volunteer Check-in - Apps Script backend
 *
 * Bound to a Google Sheet (Extensions > Apps Script). Creates three tabs on first use:
 *   Volunteers - one row per person per day (Thu / Fri / Sat)
 *   Log        - audit trail of every check-in / undo / reprint / walk-in / import
 *   Users      - allowlist: Email | Role (editor or viewer)
 *
 * Login: the web page sends a Google ID token ("Sign in with Google") with every request.
 * This script verifies the token with Google, requires the account to be in ALLOWED_DOMAIN,
 * and then looks the email up in the Users tab.
 *
 * Script Properties (Project Settings > Script Properties):
 *   OAUTH_CLIENT_ID   the Google OAuth Web client ID used by the page (required)
 *   ALLOWED_DOMAIN    optional, defaults to firstlongisland.org
 *
 * Deploy as Web app: Execute as = Me, Who has access = Anyone.
 * (The URL is public but returns nothing without a valid token from a user in the Users tab.)
 */

const VOL_SHEET = 'Volunteers';
const LOG_SHEET = 'Log';
const USERS_SHEET = 'Users';
const DEFAULT_DOMAIN = 'firstlongisland.org';
const DAYS = ['Thu', 'Fri', 'Sat'];

// [key, sheet header]
const COLS = [
  ['id', 'ID'],
  ['day', 'Day'],
  ['first', 'Preferred First Name'],
  ['legalFirst', 'Legal First Name'],
  ['last', 'Last Name'],
  ['role', 'Role'],
  ['email', 'Email'],
  ['minor', 'Minor'],
  ['shirt', 'Shirt Size'],
  ['years', 'Years of Service'],
  ['ypp', 'FIRST Youth Protection Policy'],
  ['consent', 'Consent & Release Status'],
  ['shadow', 'Shadow/Trainee'],
  ['pronouns', 'Personal Pronouns'],
  ['languages', 'Languages Spoken'],
  ['dietary', 'Dietary Restrictions/Allergies'],
  ['accommodations', 'Self-Reported Accommodations'],
  ['start', 'Start Time'],
  ['end', 'End Time'],
  ['checkedIn', 'Checked In'],
  ['checkedInAt', 'Checked In At'],
  ['checkedInBy', 'Checked In By'],
  ['walkin', 'Walk-in'],
  ['printCount', 'Printed Count'],
  ['lastPrintedAt', 'Last Printed At'],
  ['lastActionId', 'Last Action ID']
];
const KEYS = COLS.map(function (c) { return c[0]; });
const HEADERS = COLS.map(function (c) { return c[1]; });
// Info fields that import / walk-in may set (everything except the app-managed check-in fields)
const INFO_KEYS = ['day', 'first', 'legalFirst', 'last', 'role', 'email', 'minor', 'shirt', 'years', 'ypp',
  'consent', 'shadow', 'pronouns', 'languages', 'dietary', 'accommodations', 'start', 'end'];
// What a view-only user is allowed to see (names, roles and status only)
const VIEWER_KEYS = ['id', 'day', 'first', 'last', 'role', 'start', 'checkedIn', 'checkedInAt'];

function doGet() {
  return json_({ ok: true, message: 'FLI Volunteer Check-in API is running. Open the web page to use it.' });
}

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Bad request' });
  }

  const who = authenticate_(req.idToken);
  if (who.error) return json_({ ok: false, error: who.error, message: who.message });

  // "Logging as" name chosen on the tablet (helpers using someone else's sign-in). Defaults to the account name.
  who.actor = String(req.actor || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60) || who.name;

  const lock = LockService.getScriptLock();
  let locked = false;
  try {
    lock.waitLock(20000);
    locked = true;
    ensureSheets_();
    const sh = volSheet_();
    const action = String(req.action || '');
    const out = { ok: true, role: who.role, user: who.name, email: who.email };

    if (action === 'list') {
      // fall through to the response below
    } else if (who.role !== 'editor') {
      return json_({ ok: false, error: 'forbidden', message: 'Your account is view-only.' });
    } else if (action === 'checkin') {
      out.result = checkIn_(sh, who, req);
    } else if (action === 'undo') {
      out.result = undoCheckIn_(sh, who, req);
    } else if (action === 'reprint') {
      out.result = reprint_(sh, who, req);
    } else if (action === 'walkin') {
      out.result = addWalkin_(sh, who, req);
    } else if (action === 'edit') {
      out.result = editVolunteer_(sh, who, req);
    } else if (action === 'import') {
      out.result = importRows_(sh, who, req);
    } else {
      throw new Error('Unknown action');
    }

    // Cheap polling: if the caller already has the current revision, skip the big payload.
    const rev = getRev_();
    out.rev = rev;
    if (req.ifRev && String(req.ifRev) === String(rev) && action === 'list') {
      out.unchanged = true;
    } else {
      out.items = readAll_(sh, who.role);
    }
    return json_(out);
  } catch (err) {
    return json_({ ok: false, error: 'server', message: String(err.message || err) });
  } finally {
    if (locked) lock.releaseLock();
  }
}

// ---------- actions ----------

function checkIn_(sh, who, req) {
  const hit = findRowById_(sh, req.id);
  if (!hit) return { status: 'missing', message: 'Volunteer not found.' };
  const v = hit.item;
  if (req.actionId && v.lastActionId === req.actionId) return { status: 'ok', repeat: true };
  if (v.checkedIn === 'TRUE') {
    return { status: 'already', by: v.checkedInBy, at: v.checkedInAt, message: 'Already checked in by ' + v.checkedInBy + ' at ' + v.checkedInAt + '.' };
  }
  v.checkedIn = 'TRUE';
  v.checkedInAt = stamp_(req.at);
  v.checkedInBy = who.actor;
  v.lastActionId = req.actionId || '';
  writeRow_(sh, hit.row, v);
  bumpRev_();
  log_(who, 'checkin', v, '');
  return { status: 'ok' };
}

function undoCheckIn_(sh, who, req) {
  const hit = findRowById_(sh, req.id);
  if (!hit) return { status: 'missing', message: 'Volunteer not found.' };
  const v = hit.item;
  if (req.actionId && v.lastActionId === req.actionId) return { status: 'ok', repeat: true };
  if (v.checkedIn !== 'TRUE') return { status: 'ok', note: 'was not checked in' };
  const prev = v.checkedInBy + ' ' + v.checkedInAt;
  v.checkedIn = '';
  v.checkedInAt = '';
  v.checkedInBy = '';
  v.lastActionId = req.actionId || '';
  writeRow_(sh, hit.row, v);
  bumpRev_();
  log_(who, 'undo', v, 'was ' + prev);
  return { status: 'ok' };
}

function reprint_(sh, who, req) {
  const hit = findRowById_(sh, req.id);
  if (!hit) return { status: 'missing', message: 'Volunteer not found.' };
  const v = hit.item;
  if (req.actionId && v.lastActionId === req.actionId) return { status: 'ok', repeat: true };
  v.printCount = String((parseInt(v.printCount, 10) || 0) + 1);
  v.lastPrintedAt = stamp_(req.at);
  v.lastActionId = req.actionId || '';
  writeRow_(sh, hit.row, v);
  bumpRev_();
  log_(who, 'print', v, 'count ' + v.printCount);
  return { status: 'ok' };
}

// req.id = volunteer id, req.changes = only the info fields that changed. Updates the existing row in place.
function editVolunteer_(sh, who, req) {
  const hit = findRowById_(sh, req.id);
  if (!hit) return { status: 'missing', message: 'Volunteer not found.' };
  const v = hit.item;
  if (req.actionId && v.lastActionId === req.actionId) return { status: 'ok', repeat: true };
  const ch = clean_(req.changes);
  const changed = [];
  INFO_KEYS.forEach(function (k) {
    if (req.changes && Object.prototype.hasOwnProperty.call(req.changes, k) && String(v[k] || '') !== ch[k]) {
      changed.push(k + ': "' + (v[k] || '') + '" -> "' + ch[k] + '"');
      v[k] = ch[k];
    }
  });
  if (v.day) v.day = normDay_(v.day) || v.day;
  if (!v.first && !v.last) throw new Error('Enter at least a first or last name.');
  v.lastActionId = req.actionId || '';
  writeRow_(sh, hit.row, v);
  bumpRev_();
  log_(who, 'edit', v, changed.join('; ') || 'no changes');
  return { status: 'ok' };
}

// req.volunteer = info fields, req.id (client generated), req.checkIn (bool), req.at
function addWalkin_(sh, who, req) {
  const id = String(req.id || '').slice(0, 64) || Utilities.getUuid();
  if (findRowById_(sh, id)) return { status: 'ok', repeat: true };
  const v = clean_(req.volunteer);
  v.day = normDay_(v.day);
  if (!v.day) throw new Error('Day is required.');
  if (!v.first && !v.last) throw new Error('Enter at least a first or last name.');
  v.id = id;
  v.walkin = 'TRUE';
  v.printCount = '';
  v.lastActionId = req.actionId || '';
  if (req.checkIn) {
    v.checkedIn = 'TRUE';
    v.checkedInAt = stamp_(req.at);
    v.checkedInBy = who.actor;
  }
  writeRows_(sh, sh.getLastRow() + 1, [toRow_(v)]);
  bumpRev_();
  log_(who, 'walkin', v, req.checkIn ? 'checked in' : '');
  return { status: 'ok' };
}

/**
 * Upsert by Email + Day (or Name + Day when there is no email). Never touches check-in fields.
 * req.rows = array of info objects, req.dryRun = true to only count.
 */
function importRows_(sh, who, req) {
  const incoming = (req.rows || []).map(function (r) {
    const v = clean_(r);
    v.day = normDay_(v.day);
    return v;
  }).filter(function (v) { return v.day && (v.first || v.last); });

  const existing = readAll_(sh, 'editor');
  const byKey = {};
  existing.forEach(function (v) { byKey[personKey_(v)] = v; });

  const seen = {};
  const added = [], changed = [];
  let unchanged = 0;
  const newRows = [];
  const updates = []; // {row, item}
  const rowOf = rowIndex_(sh);

  incoming.forEach(function (v) {
    const k = personKey_(v);
    seen[k] = true;
    const cur = byKey[k];
    const label = (v.first + ' ' + v.last).trim() + ' (' + v.day + ')';
    if (!cur) {
      v.id = Utilities.getUuid();
      added.push(label);
      newRows.push(v);
      byKey[k] = v;
      return;
    }
    const diffs = INFO_KEYS.filter(function (f) { return String(cur[f] || '') !== String(v[f] || ''); });
    if (!diffs.length) { unchanged++; return; }
    changed.push(label + ': ' + diffs.join(', '));
    diffs.forEach(function (f) { cur[f] = v[f]; });
    updates.push({ row: rowOf[cur.id], item: cur });
  });

  const missing = existing.filter(function (v) {
    return v.walkin !== 'TRUE' && !seen[personKey_(v)];
  }).map(function (v) { return (v.first + ' ' + v.last).trim() + ' (' + v.day + ')'; });

  const summary = { status: 'ok', dryRun: !!req.dryRun, added: added, changed: changed, unchanged: unchanged, missing: missing };
  if (req.dryRun) return summary;

  updates.forEach(function (u) { if (u.row) writeRow_(sh, u.row, u.item); });
  if (newRows.length) writeRows_(sh, sh.getLastRow() + 1, newRows.map(toRow_));
  bumpRev_();
  log_(who, 'import', null, added.length + ' added, ' + changed.length + ' changed, ' + unchanged + ' unchanged, ' + missing.length + ' not in file');
  return summary;
}

// ---------- auth ----------

function authenticate_(idToken) {
  if (!idToken) return { error: 'auth', message: 'Please sign in.' };
  const props = PropertiesService.getScriptProperties();
  const clientId = props.getProperty('OAUTH_CLIENT_ID');
  if (!clientId) return { error: 'server', message: 'OAUTH_CLIENT_ID is not set in Script Properties.' };
  const domain = (props.getProperty('ALLOWED_DOMAIN') || DEFAULT_DOMAIN).toLowerCase();

  const cache = CacheService.getScriptCache();
  const ckey = 'tok_' + Utilities.base64EncodeWebSafe(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)).slice(0, 40);
  let info = null;
  const cached = cache.get(ckey);
  if (cached) {
    info = JSON.parse(cached);
  } else {
    let resp;
    try {
      resp = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
        { muteHttpExceptions: true });
    } catch (err) {
      return { error: 'server', message: 'Could not reach Google to verify sign-in.' };
    }
    if (resp.getResponseCode() !== 200) return { error: 'auth', message: 'Sign-in expired. Please sign in again.' };
    info = JSON.parse(resp.getContentText());
    const ttl = Math.max(30, Math.min(1800, Number(info.exp) - Math.floor(Date.now() / 1000)));
    cache.put(ckey, JSON.stringify(info), ttl);
  }

  if (info.aud !== clientId) return { error: 'auth', message: 'Sign-in is for a different app.' };
  if (Number(info.exp) * 1000 < Date.now()) return { error: 'auth', message: 'Sign-in expired. Please sign in again.' };
  if (String(info.email_verified) !== 'true') return { error: 'auth', message: 'Email not verified.' };
  const email = String(info.email || '').toLowerCase();
  const hd = String(info.hd || '').toLowerCase();
  if (hd !== domain || email.slice(-(domain.length + 1)) !== '@' + domain) {
    return { error: 'forbidden', message: 'Please sign in with your ' + domain + ' account.' };
  }

  ensureSheets_();
  const users = usersSheet_();
  const last = users.getLastRow();
  let role = null;
  if (last >= 2) {
    const rows = users.getRange(2, 1, last - 1, 2).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][0]).trim().toLowerCase() === email) {
        const r = String(rows[i][1]).trim().toLowerCase();
        if (r === 'editor' || r === 'viewer') role = r;
        break;
      }
    }
  }
  if (!role) return { error: 'forbidden', message: email + ' is not on the access list.' };
  return { role: role, email: email, name: String(info.name || email).slice(0, 60) };
}

// ---------- sheet helpers ----------

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function stamp_(iso) {
  let d = iso ? new Date(iso) : new Date();
  if (isNaN(d.getTime())) d = new Date();
  return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
}

function normDay_(d) {
  const s = String(d || '').trim().toLowerCase();
  if (!s) return '';
  if (s.indexOf('thu') === 0) return 'Thu';
  if (s.indexOf('fri') === 0) return 'Fri';
  if (s.indexOf('sat') === 0) return 'Sat';
  return '';
}

function personKey_(v) {
  const who = String(v.email || '').trim().toLowerCase() ||
    (String(v.first).trim() + '|' + String(v.last).trim()).toLowerCase();
  return who + '#' + v.day;
}

function ensureSheets_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss.getSheetByName(VOL_SHEET)) {
    const sh = ss.insertSheet(VOL_SHEET, 0);
    sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold').setBackground('#e8f0fe');
    sh.setFrozenRows(1);
    sh.hideColumns(1);
    sh.hideColumns(KEYS.indexOf('lastActionId') + 1);
  }
  if (!ss.getSheetByName(USERS_SHEET)) {
    const u = ss.insertSheet(USERS_SHEET);
    u.getRange(1, 1, 1, 2).setValues([['Email', 'Role']]).setFontWeight('bold').setBackground('#e8f0fe');
    u.setFrozenRows(1);
    u.setColumnWidth(1, 280);
    // Seed with the script owner as editor. Add others later (editor or viewer):
    //   TODO: add your volunteer coordinator and PDP (editor or viewer)
    let owner = '';
    try { owner = Session.getEffectiveUser().getEmail(); } catch (err) { owner = ''; }
    if (owner) u.getRange(2, 1, 1, 2).setValues([[owner, 'editor']]);
  }
  if (!ss.getSheetByName(LOG_SHEET)) {
    const l = ss.insertSheet(LOG_SHEET);
    l.getRange(1, 1, 1, 6).setValues([['Timestamp', 'User', 'Action', 'Volunteer', 'Day', 'Details']]).setFontWeight('bold');
    l.setFrozenRows(1);
  }
}

function volSheet_() { return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(VOL_SHEET); }
function usersSheet_() { return SpreadsheetApp.getActiveSpreadsheet().getSheetByName(USERS_SHEET); }

function log_(who, action, v, details) {
  const l = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(LOG_SHEET);
  const row = l.getLastRow() + 1;
  const range = l.getRange(row, 1, 1, 6);
  range.setNumberFormat('@');
  const actor = who.actor && who.actor !== who.name ? who.actor + ' (via ' + who.name + ' <' + who.email + '>)' : who.name + ' <' + who.email + '>';
  range.setValues([[stamp_(), actor, action,
    v ? (v.first + ' ' + v.last).trim() : '', v ? v.day : '', details || '']]);
}

function getRev_() {
  return PropertiesService.getScriptProperties().getProperty('REV') || '0';
}
function bumpRev_() {
  const p = PropertiesService.getScriptProperties();
  p.setProperty('REV', String((parseInt(p.getProperty('REV'), 10) || 0) + 1));
}

function cell_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss');
  return v === null || v === undefined ? '' : String(v);
}

function rowToItem_(row) {
  const item = {};
  KEYS.forEach(function (k, i) { item[k] = cell_(row[i]); });
  return item;
}

function toRow_(item) {
  return KEYS.map(function (k) { return item[k] === undefined || item[k] === null ? '' : String(item[k]); });
}

function clean_(raw) {
  raw = raw || {};
  const item = {};
  INFO_KEYS.forEach(function (k) {
    item[k] = String(raw[k] === undefined || raw[k] === null ? '' : raw[k]).trim().slice(0, 300);
  });
  return item;
}

// Plain-text writes so "0123" or "=..." are never reinterpreted by Sheets.
function writeRows_(sh, startRow, rows) {
  if (!rows.length) return;
  const range = sh.getRange(startRow, 1, rows.length, HEADERS.length);
  range.setNumberFormat('@');
  range.setValues(rows);
}
function writeRow_(sh, row, item) { writeRows_(sh, row, [toRow_(item)]); }

function readAll_(sh, role) {
  const last = sh.getLastRow();
  if (last < 2) return [];
  const values = sh.getRange(2, 1, last - 1, HEADERS.length).getValues();
  const items = [];
  values.forEach(function (row) {
    if (row.every(function (c) { return c === '' || c === null; })) return;
    const item = rowToItem_(row);
    if (!item.id) return; // rows typed in by hand without an ID are ignored
    if (role === 'editor') {
      items.push(item);
    } else {
      const slim = {};
      VIEWER_KEYS.forEach(function (k) { slim[k] = item[k]; });
      items.push(slim);
    }
  });
  return items;
}

function rowIndex_(sh) {
  const out = {};
  const last = sh.getLastRow();
  if (last < 2) return out;
  sh.getRange(2, 1, last - 1, 1).getValues().forEach(function (r, i) { if (r[0]) out[String(r[0])] = i + 2; });
  return out;
}

function findRowById_(sh, id) {
  if (!id) return null;
  const last = sh.getLastRow();
  if (last < 2) return null;
  const ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (let i = 0; i < ids.length; i++) {
    if (String(ids[i][0]) === String(id)) {
      const row = i + 2;
      return { row: row, item: rowToItem_(sh.getRange(row, 1, 1, HEADERS.length).getValues()[0]) };
    }
  }
  return null;
}
