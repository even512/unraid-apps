// Konten: anlegen, auflisten, Passwort setzen/aendern, loeschen, Erststart-Admin.
import { log } from './log.js';
import { hashPassword, verifyPassword, validatePassword, dummyHash } from './password.js';
import { passwordKeys, reserve, settleSuccess, refund } from './throttle.js';

/** Fachlicher Fehler; `code` ist stabil fuer Routen und Tests. */
export class UserError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'UserError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;
const nowSec = () => Math.floor(Date.now() / 1000);

export function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/** @returns {string|null} Fehlertext */
export function validateUsername(name) {
  if (!USERNAME_RE.test(name)) {
    return 'Der Benutzername muss 3–32 Zeichen lang sein und darf nur a–z, 0–9, Punkt, Unterstrich und Bindestrich enthalten.';
  }
  return null;
}

function cleanDisplayName(value, fallback) {
  const s = typeof value === 'string'
    // eslint-disable-next-line no-control-regex
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40)
    : '';
  return s || fallback;
}

/** Zeile -> Objekt ohne Passwort-Hash. */
function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    mustChangePassword: row.must_change_password === 1,
    disabled: row.disabled === 1,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    // verknuepftes Plex-Home-Profil (null = keins); Tokens stehen nie in der DB
    plexHomeUserId: row.plex_home_user_id ?? null,
    plexHomeTitle: row.plex_home_title ?? null,
  };
}

export function getUserById(db, id) {
  return publicUser(db.get('SELECT * FROM users WHERE id = ?', id));
}

/** Intern: Zeile inkl. password_hash (nur fuer Login). */
export function getUserRowByUsername(db, username) {
  return db.get('SELECT * FROM users WHERE username = ?', normalizeUsername(username)) ?? null;
}

export function listUsers(db) {
  return db.all('SELECT * FROM users ORDER BY role = \'admin\' DESC, username').map(publicUser);
}

export function countUsers(db) {
  return db.get('SELECT COUNT(*) AS n FROM users').n;
}

function insertUser(db, { username, hash, role, displayName, mustChange }) {
  try {
    const row = db.get(
      `INSERT INTO users (username, display_name, password_hash, role, must_change_password)
       VALUES (?, ?, ?, ?, ?) RETURNING id`,
      username, displayName, hash, role, mustChange ? 1 : 0,
    );
    return row.id;
  } catch (err) {
    if (/UNIQUE/.test(err?.message ?? '')) {
      throw new UserError('USERNAME_TAKEN', 'Dieser Benutzername ist schon vergeben.');
    }
    throw err;
  }
}

function checkNewAccount({ username, password, role }) {
  const uname = normalizeUsername(username);
  const nameErr = validateUsername(uname);
  if (nameErr) throw new UserError('USERNAME_INVALID', nameErr);
  const pwErr = validatePassword(password);
  if (pwErr) throw new UserError('PASSWORD_INVALID', pwErr);
  if (role !== 'user' && role !== 'admin') throw new UserError('ROLE_INVALID', 'Ungültige Rolle.');
  return uname;
}

/** Konto anlegen (Aufrufer muss Admin sein). */
export async function createUser(db, { username, password, role = 'user', displayName = '', mustChangePassword = true }) {
  const uname = checkNewAccount({ username, password, role });
  const hash = await hashPassword(password);
  const id = insertUser(db, {
    username: uname, hash, role, displayName: cleanDisplayName(displayName, uname), mustChange: mustChangePassword,
  });
  return getUserById(db, id);
}

/**
 * Passwort eines Kontos durch den Admin setzen; Nutzer muss es beim naechsten Login aendern.
 * Alle Sitzungen und Push-Abos des Kontos enden.
 */
export async function resetPassword(db, userId, newPassword) {
  const pwErr = validatePassword(newPassword);
  if (pwErr) throw new UserError('PASSWORD_INVALID', pwErr);
  const hash = await hashPassword(newPassword);
  return db.transaction((d) => {
    const r = d.run(
      'UPDATE users SET password_hash = ?, must_change_password = 1, updated_at = unixepoch() WHERE id = ?',
      hash, userId,
    );
    if (r.changes === 0) throw new UserError('NOT_FOUND', 'Konto nicht gefunden.');
    d.run('DELETE FROM sessions WHERE user_id = ?', userId);
    d.run('DELETE FROM push_subscriptions WHERE user_id = ?', userId);
    return true;
  });
}

/**
 * Eigenes Passwort aendern. Altes Passwort ist Pflicht (gebremst wie der Login);
 * alle anderen Sitzungen des Kontos enden, ihre Push-Abos werden entfernt.
 */
export async function changeOwnPassword(db, userId, currentPassword, newPassword, { keepSessionHash = null, ip = '', now = nowSec() } = {}) {
  const row = db.get('SELECT password_hash FROM users WHERE id = ?', userId);
  if (!row) throw new UserError('NOT_FOUND', 'Konto nicht gefunden.');
  const pwErr = validatePassword(newPassword);
  if (pwErr) throw new UserError('PASSWORD_INVALID', pwErr);

  // Versuch sofort mitzaehlen (vor dem Hashen), bei Erfolg zuruecknehmen
  const keys = passwordKeys(userId, ip);
  const wait = reserve(db, keys, now);
  if (wait > 0) throw new UserError('THROTTLED', 'Zu viele Fehlversuche. Bitte warte kurz.', { retryAfter: wait });
  let ok;
  let hash;
  try {
    ok = await verifyPassword(typeof currentPassword === 'string' ? currentPassword : '', row.password_hash);
    if (ok) hash = await hashPassword(newPassword);
  } catch (err) {
    refund(db, keys);
    throw err;
  }
  if (!ok) throw new UserError('CURRENT_WRONG', 'Das aktuelle Passwort stimmt nicht.');
  db.transaction((d) => {
    settleSuccess(d, keys);
    d.run(
      'UPDATE users SET password_hash = ?, must_change_password = 0, updated_at = unixepoch() WHERE id = ?',
      hash, userId,
    );
    d.run('DELETE FROM sessions WHERE user_id = ? AND id_hash IS NOT ?', userId, keepSessionHash);
    d.run(
      'DELETE FROM push_subscriptions WHERE user_id = ? AND (session_hash IS NULL OR session_hash IS NOT ?)',
      userId, keepSessionHash,
    );
  });
  return true;
}

/**
 * Konto loeschen; das letzte Admin-Konto bleibt immer erhalten.
 * `actingUserId`: wer loescht (das eigene Konto darf man nicht loeschen).
 */
export function deleteUser(db, userId, { actingUserId = null } = {}) {
  if (actingUserId !== null && actingUserId === userId) {
    throw new UserError('SELF_DELETE', 'Das eigene Konto kannst du nicht löschen.');
  }
  return db.transaction((d) => {
    const row = d.get('SELECT id, role FROM users WHERE id = ?', userId);
    if (!row) throw new UserError('NOT_FOUND', 'Konto nicht gefunden.');
    if (row.role === 'admin') {
      const admins = d.get("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0").n;
      if (admins <= 1) throw new UserError('LAST_ADMIN', 'Das letzte Admin-Konto kann nicht gelöscht werden.');
    }
    d.run('DELETE FROM users WHERE id = ?', userId);
    return true;
  });
}

/** Mit Passwort pruefen (fuer Login). Unbekanntes Konto rechnet gegen den Dummy-Hash. */
export async function checkCredentials(db, username, password) {
  const row = getUserRowByUsername(db, username);
  const ok = await verifyPassword(typeof password === 'string' ? password : '', row ? row.password_hash : await dummyHash());
  if (!row || !ok || row.disabled === 1) return null;
  return publicUser(row);
}

/**
 * Erststart-Admin aus ADMIN_USER/ADMIN_PASSWORD, nur wenn noch kein Konto existiert.
 * @returns {Promise<'created'|'exists'|'none'|'invalid'>}
 */
export async function ensureInitialAdmin(db, config) {
  const existing = countUsers(db) > 0;
  if (existing) {
    if (config.adminConfigured) {
      log.info('Konten existieren bereits: ADMIN_USER/ADMIN_PASSWORD werden ignoriert. Die Variablen können geleert werden.');
    }
    return 'exists';
  }
  if (!config.adminConfigured) {
    log.warn('Noch kein Konto vorhanden und ADMIN_USER/ADMIN_PASSWORD nicht gesetzt: Anmeldung ist nicht möglich.');
    return 'none';
  }
  const uname = normalizeUsername(config.adminUser);
  const err = validateUsername(uname) ?? validatePassword(config.adminPassword);
  if (err) {
    log.error(`Erststart-Admin ungültig: ${err}`);
    return 'invalid';
  }
  const hash = await hashPassword(config.adminPassword);
  const created = db.transaction((d) => {
    if (countUsers(d) > 0) return false; // zwischenzeitlich angelegt
    insertUser(d, { username: uname, hash, role: 'admin', displayName: uname, mustChange: false });
    return true;
  });
  if (!created) return 'exists';
  log.info('Erststart-Admin angelegt. Die Variablen ADMIN_USER/ADMIN_PASSWORD können jetzt geleert werden.');
  return 'created';
}
