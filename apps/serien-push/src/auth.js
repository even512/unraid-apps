// Anmeldung, serverseitige Sessions, Cookies, CSRF und Zugriffs-Waechter fuer Routen.
import crypto from 'node:crypto';
import { HttpError } from './http/util.js';
import { log } from './log.js';
import { loginKeys, reserve, settleSuccess, refund, cleanupAttempts } from './throttle.js';
import { checkCredentials, normalizeUsername, getUserById } from './users.js';

export const SESSION_IDLE_SECONDS = 30 * 24 * 3600; // gleitend
export const SESSION_ABSOLUTE_SECONDS = 90 * 24 * 3600;
const TOUCH_INTERVAL_SECONDS = 300; // last_seen/Ablauf hoechstens alle 5 Minuten schreiben
const SESSION_ID_RE = /^[A-Za-z0-9_-]{43}$/;

const nowSec = () => Math.floor(Date.now() / 1000);
const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');

export const hashSessionId = (id) => sha256Hex(id);

// ---------------------------------------------------------------- Sessions

/** Neue Session (frische 256-Bit-ID). Die Klartext-ID gehoert nur ins Cookie. */
export function createSession(db, userId, { userAgent = '', now = nowSec() } = {}) {
  const id = token();
  const csrfToken = token();
  db.run(
    `INSERT INTO sessions (id_hash, user_id, csrf_token, created_at, last_seen_at, expires_at, absolute_expires_at, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    hashSessionId(id), userId, csrfToken, now, now,
    now + SESSION_IDLE_SECONDS, now + SESSION_ABSOLUTE_SECONDS,
    String(userAgent).slice(0, 200),
  );
  return { id, csrfToken };
}

/**
 * Session zur Cookie-ID suchen. Prueft Leerlauf- und Absolutablauf, verlaengert gleitend.
 * @returns {{user: object, session: {idHash: string, csrfToken: string}}|null}
 */
export function getSession(db, rawId, now = nowSec()) {
  if (typeof rawId !== 'string' || !SESSION_ID_RE.test(rawId)) return null;
  const idHash = hashSessionId(rawId);
  const row = db.get(
    `SELECT s.user_id, s.csrf_token, s.last_seen_at, s.absolute_expires_at, u.disabled
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id_hash = ? AND s.expires_at > ? AND s.absolute_expires_at > ?`,
    idHash, now, now,
  );
  if (!row || row.disabled === 1) return null;
  const user = getUserById(db, row.user_id);
  if (!user) return null;
  if (now - row.last_seen_at >= TOUCH_INTERVAL_SECONDS) {
    db.run(
      'UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?',
      now, Math.min(now + SESSION_IDLE_SECONDS, row.absolute_expires_at), idHash,
    );
  }
  return { user, session: { idHash, csrfToken: row.csrf_token } };
}

export function destroySession(db, rawId) {
  if (typeof rawId !== 'string' || !SESSION_ID_RE.test(rawId)) return;
  db.run('DELETE FROM sessions WHERE id_hash = ?', hashSessionId(rawId));
}

/** Ausdrueckliches Abmelden: Session und die von ihr angemeldeten Push-Abos entfernen. */
export function logout(db, rawId) {
  if (typeof rawId !== 'string' || !SESSION_ID_RE.test(rawId)) return;
  db.transaction((d) => {
    d.run('DELETE FROM push_subscriptions WHERE session_hash = ?', hashSessionId(rawId));
    destroySession(d, rawId);
  });
}

/** Abgelaufene Sessions und alte Login-Zaehler entfernen. */
export function cleanupExpired(db, now = nowSec()) {
  const sessions = db.run('DELETE FROM sessions WHERE expires_at <= ? OR absolute_expires_at <= ?', now, now).changes;
  const attempts = cleanupAttempts(db, now);
  return { sessions, attempts };
}

// ---------------------------------------------------------------- Cookies

export function sessionCookieName(config) {
  return config.secureCookies ? '__Host-session' : 'session';
}

/** Cookie-Header lesen; erster Wert je Name gewinnt. */
export function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    if (name in out) continue;
    out[name] = part.slice(i + 1).trim();
  }
  return out;
}

function cookieAttrs(config, maxAge) {
  const attrs = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAge}`];
  if (config.secureCookies) attrs.push('Secure');
  return attrs.join('; ');
}

/** Das Cookie lebt bis zum absoluten Ende; den Leerlauf erzwingt der Server. */
export function buildSessionCookie(config, id) {
  return `${sessionCookieName(config)}=${id}; ${cookieAttrs(config, SESSION_ABSOLUTE_SECONDS)}`;
}

export function clearSessionCookie(config) {
  return `${sessionCookieName(config)}=; ${cookieAttrs(config, 0)}`;
}

export function readSessionId(req, config) {
  return parseCookies(req.headers.cookie)[sessionCookieName(config)] ?? null;
}

// ---------------------------------------------------------------- Login

/**
 * @returns {Promise<{ok:true,user:object,sessionId:string,csrfToken:string}|{ok:false,reason:'invalid'|'throttled',retryAfter?:number}>}
 * Gleiche Antwort fuer unbekanntes Konto und falsches Passwort.
 */
export async function login(db, { username, password, ip = '', userAgent = '', oldSessionId = null, now = nowSec() }) {
  const uname = normalizeUsername(username);
  const keys = loginKeys(uname, ip);
  // Versuch sofort (synchron) mitzaehlen, noch vor dem Hashen: parallele Anfragen koennen die Bremse nicht umgehen
  const wait = reserve(db, keys, now);
  if (wait > 0) return { ok: false, reason: 'throttled', retryAfter: wait };

  let user;
  try {
    user = uname.length <= 64 ? await checkCredentials(db, uname, password) : null;
  } catch (err) {
    refund(db, keys); // interner Fehler zaehlt nicht gegen den Nutzer
    throw err;
  }
  if (!user) {
    log.warn('Anmeldung fehlgeschlagen', { ip });
    return { ok: false, reason: 'invalid' };
  }

  // Erfolg: Zaehler weg, alte Session verwerfen, frische ID (Fixation)
  const session = db.transaction((d) => {
    settleSuccess(d, keys);
    d.run('UPDATE users SET last_login_at = ? WHERE id = ?', now, user.id);
    destroySession(d, oldSessionId);
    const created = createSession(d, user.id, { userAgent, now });
    // Neu angemeldet ohne Logout (auch nach Ablauf): das Push-Abo des Geraets an die neue Session haengen
    if (typeof oldSessionId === 'string') {
      d.run(
        'UPDATE push_subscriptions SET session_hash = ? WHERE session_hash = ? AND user_id = ?',
        hashSessionId(created.id), hashSessionId(oldSessionId), user.id,
      );
      // Anderes Konto auf demselben Geraet: das Abo des vorigen Kontos endet mit dessen Session
      d.run('DELETE FROM push_subscriptions WHERE session_hash = ?', hashSessionId(oldSessionId));
    }
    return created;
  });
  return { ok: true, user, sessionId: session.id, csrfToken: session.csrfToken };
}

// ---------------------------------------------------------------- Waechter fuer Routen

const resolved = new WeakMap(); // req -> {user, session} | null

/** Angemeldeten Nutzer der Anfrage ermitteln (je Anfrage einmal). */
export function currentSession(ctx) {
  if (resolved.has(ctx.req)) return resolved.get(ctx.req);
  const id = readSessionId(ctx.req, ctx.config);
  const found = id ? getSession(ctx.db, id) : null;
  resolved.set(ctx.req, found);
  return found;
}

/**
 * Anmeldung verlangen. Ohne Session: 401 (HTML-Clients werden zu /login geleitet).
 * Nach Admin-Reset muss zuerst das Passwort geaendert werden (ausser allowMustChange).
 * @returns {{user: object, session: object}}
 */
export function requireUser(ctx, { allowMustChange = false } = {}) {
  const s = currentSession(ctx);
  if (!s) throw new HttpError(401, 'nicht angemeldet', {}, '/login');
  if (s.user.mustChangePassword && !allowMustChange) {
    throw new HttpError(403, 'Passwortwechsel noetig', {}, '/konto');
  }
  return s;
}

export function requireAdmin(ctx, opts) {
  const s = requireUser(ctx, opts);
  if (s.user.role !== 'admin') throw new HttpError(403, 'Admin-Rolle noetig');
  return s;
}

/** Origin (sonst Referer) muss zu BASE_URL passen. */
export function originMatches(req, config) {
  if (!config.baseUrl) return false;
  const origin = req.headers.origin;
  if (origin !== undefined) return origin === config.baseUrl;
  const referer = req.headers.referer;
  if (typeof referer === 'string' && referer) {
    try {
      return new URL(referer).origin === config.baseUrl;
    } catch {
      return false;
    }
  }
  return false;
}

export function requireOrigin(ctx) {
  if (!originMatches(ctx.req, ctx.config)) throw new HttpError(403, 'Origin/Referer passt nicht zu BASE_URL');
}

function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * Fuer jede zustandsaendernde Route (POST usw.): Anmeldung + Origin + CSRF-Token
 * (Formularfeld `_csrf` oder Header `X-CSRF-Token`). Gibt auch den geparsten Body zurueck.
 * @returns {Promise<{user: object, session: object, body: object}>}
 */
export async function requireCsrf(ctx, opts) {
  const s = requireUser(ctx, opts);
  requireOrigin(ctx);
  const body = await ctx.body();
  const sent = ctx.req.headers['x-csrf-token'] ?? body._csrf;
  if (!tokensEqual(sent, s.session.csrfToken)) throw new HttpError(403, 'CSRF-Token fehlt oder falsch');
  return { ...s, body };
}

/** requireCsrf und zusaetzlich Admin-Rolle (fuer zustandsaendernde Admin-Routen). */
export async function requireAdminCsrf(ctx, opts) {
  const s = await requireCsrf(ctx, opts);
  if (s.user.role !== 'admin') throw new HttpError(403, 'Admin-Rolle noetig');
  return s;
}
