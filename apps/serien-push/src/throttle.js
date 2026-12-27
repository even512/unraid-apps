// Bremse fuer Fehlversuche (Login, Passwort-Pruefung): wachsende Wartezeit je Schluessel.
//
// Ablauf (alles synchron, daher auch bei parallelen Anfragen ohne Luecke):
//   1. reserve(): Sperre pruefen und den Versuch SOFORT mitzaehlen, noch vor dem teuren Hashen.
//   2. Pruefung laeuft (async).
//   3. Erfolg -> settleSuccess() nimmt den Versuch zurueck bzw. loescht den Zaehler.
//      Interner Fehler -> refund(). Fehlschlag -> nichts weiter (ist schon gezaehlt).
import crypto from 'node:crypto';
import net from 'node:net';
import { normalizeIp } from './http/proxy.js';

export const THROTTLE = Object.freeze({
  userLimit: 5, // Versuche je Konto+IP bis zur Sperre
  ipLimit: 20, // Versuche je IP (IPv6: je /64)
  accountLimit: 50, // Versuche je Konto ueber alle IPs (grosszuegig)
  baseSeconds: 30,
  maxSeconds: 900,
  decaySeconds: 3600, // nach so langer Ruhe zaehlt der Zaehler wieder von vorn
});

/** Schluessel als SHA-256, damit keine Eingaben im Klartext in der DB landen. */
export function keyHash(...parts) {
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex');
}

/** IPv6 in 8 Gruppen zerlegen (null bei ungueltiger Adresse). */
function ipv6Groups(ip) {
  let s = ip.split('%')[0].toLowerCase();
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4 && net.isIPv4(v4[1])) {
    const [a, b, c, d] = v4[1].split('.').map(Number);
    s = `${s.slice(0, s.length - v4[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/** IPv6 wird auf das /64-Praefix gekuerzt (ein Angreifer hat meist ein ganzes /64); sonst unveraendert. */
export function ipBucket(ip) {
  const addr = normalizeIp(ip); // ::ffff:1.2.3.4 -> 1.2.3.4, sonst unveraendert
  if (typeof ip !== 'string') return ip;
  if (!net.isIPv6(addr.split('%')[0])) return addr;
  const g = ipv6Groups(addr);
  return g ? `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64` : addr;
}

/** Schluesselsatz fuer eine Anmeldung. onSuccess: clear = Zaehler loeschen, refund = nur diesen Versuch zurueck. */
export function loginKeys(username, ip) {
  const name = String(username).slice(0, 64);
  const bucket = ipBucket(ip);
  return [
    { key: keyHash('user', name, bucket), limit: THROTTLE.userLimit, onSuccess: 'clear' },
    { key: keyHash('ip', bucket), limit: THROTTLE.ipLimit, onSuccess: 'refund' },
    { key: keyHash('account', name), limit: THROTTLE.accountLimit, onSuccess: 'refund' },
  ];
}

/** Schluesselsatz fuer die Passwort-Pruefung beim Aendern des eigenen Passworts. */
export function passwordKeys(userId, ip) {
  const bucket = ipBucket(ip);
  return [
    { key: keyHash('pw', String(userId), bucket), limit: THROTTLE.userLimit, onSuccess: 'clear' },
    { key: keyHash('pw-account', String(userId)), limit: THROTTLE.accountLimit, onSuccess: 'refund' },
  ];
}

function lockFor(count, limit, lastFailAt) {
  return count >= limit
    ? lastFailAt + Math.min(THROTTLE.maxSeconds, THROTTLE.baseSeconds * 2 ** (count - limit))
    : 0;
}

function count(db, { key, limit }, now) {
  const row = db.get('SELECT fail_count, last_fail_at FROM login_attempts WHERE key_hash = ?', key);
  const base = row && now - row.last_fail_at <= THROTTLE.decaySeconds ? row.fail_count : 0;
  const next = base + 1;
  db.run(
    `INSERT INTO login_attempts (key_hash, fail_count, last_fail_at, locked_until) VALUES (?, ?, ?, ?)
     ON CONFLICT(key_hash) DO UPDATE SET fail_count = excluded.fail_count,
       last_fail_at = excluded.last_fail_at, locked_until = excluded.locked_until`,
    key, next, now, lockFor(next, limit, now),
  );
}

function uncount(db, { key, limit }) {
  const row = db.get('SELECT fail_count, last_fail_at FROM login_attempts WHERE key_hash = ?', key);
  if (!row) return;
  const next = Math.max(0, row.fail_count - 1);
  if (next === 0) {
    db.run('DELETE FROM login_attempts WHERE key_hash = ?', key);
    return;
  }
  db.run(
    'UPDATE login_attempts SET fail_count = ?, locked_until = ? WHERE key_hash = ?',
    next, lockFor(next, limit, row.last_fail_at), key,
  );
}

/**
 * Sperre pruefen; wenn frei, den Versuch fuer alle Schluessel sofort mitzaehlen.
 * @returns {number} 0 = Versuch darf laufen, sonst Sekunden bis zum naechsten erlaubten Versuch
 */
export function reserve(db, keys, now) {
  let wait = 0;
  for (const { key } of keys) {
    const row = db.get('SELECT locked_until FROM login_attempts WHERE key_hash = ?', key);
    if (row && row.locked_until > now) wait = Math.max(wait, row.locked_until - now);
  }
  if (wait > 0) return wait;
  db.transaction((d) => {
    for (const k of keys) count(d, k, now);
  });
  return 0;
}

/** Erfolgreicher Versuch: Konto+IP-Zaehler loeschen, die uebrigen nur um diesen Versuch verringern. */
export function settleSuccess(db, keys) {
  db.transaction((d) => {
    for (const k of keys) {
      if (k.onSuccess === 'clear') clearFailures(d, k.key);
      else uncount(d, k);
    }
  });
}

/** Versuch ohne Schuld des Nutzers abgebrochen (interner Fehler): alles zuruecknehmen. */
export function refund(db, keys) {
  db.transaction((d) => {
    for (const k of keys) uncount(d, k);
  });
}

export function clearFailures(db, key) {
  db.run('DELETE FROM login_attempts WHERE key_hash = ?', key);
}

export function cleanupAttempts(db, now) {
  return db.run(
    'DELETE FROM login_attempts WHERE last_fail_at < ? AND locked_until < ?',
    now - THROTTLE.decaySeconds, now,
  ).changes;
}

/**
 * Mengenbremse im festen Zeitfenster (z. B. Suchen je Minute). Nutzt dieselbe Tabelle wie die
 * Fehlversuchs-Bremse: fail_count = Zaehler, last_fail_at = Fensterbeginn. Fenster hoechstens
 * THROTTLE.decaySeconds lang (sonst raeumt cleanupAttempts zu frueh auf).
 * @returns {number} 0 = erlaubt (und gezaehlt), sonst Sekunden bis zum naechsten erlaubten Aufruf
 */
export function hitRateLimit(db, key, limit, windowSeconds, now) {
  const win = Math.min(windowSeconds, THROTTLE.decaySeconds);
  return db.transaction((d) => {
    const row = d.get('SELECT fail_count, last_fail_at FROM login_attempts WHERE key_hash = ?', key);
    const fresh = !row || now - row.last_fail_at >= win;
    if (!fresh && row.fail_count >= limit) return Math.max(1, row.last_fail_at + win - now);
    d.run(
      `INSERT INTO login_attempts (key_hash, fail_count, last_fail_at, locked_until) VALUES (?, ?, ?, 0)
       ON CONFLICT(key_hash) DO UPDATE SET fail_count = excluded.fail_count, last_fail_at = excluded.last_fail_at`,
      key, fresh ? 1 : row.fail_count + 1, fresh ? now : row.last_fail_at,
    );
    return 0;
  });
}

/** Schluessel fuer die Mengenbremse eines Kontos (getrennt von den Login-Schluesseln). */
export function rateKey(kind, userId) {
  return keyHash('rate', kind, String(userId));
}
