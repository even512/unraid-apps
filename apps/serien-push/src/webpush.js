// Web-Push ohne Bibliothek: VAPID-Schluessel (RFC 8292), Nutzlast-Verschluesselung aes128gcm
// (RFC 8291/8188), Endpunkt-Allowlist und Versand. Endpunkte sind geheim und landen nie im Log.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { registerSecrets } from './log.js';
import { parseRetryAfter, USER_AGENT } from './net.js';

const CURVE = 'prime256v1';
export const VAPID_FILE = 'vapid.json';
export const MAX_PLAINTEXT = 3993; // 4096 - 86 Header - 1 Trennbyte - 16 Tag
const RECORD_SIZE = 4096;
const JWT_LIFETIME_SECONDS = 12 * 3600;
const ENDPOINT_MAX = 2048;
const TOPIC_RE = /^[A-Za-z0-9_-]{1,32}$/;
const URGENCIES = new Set(['very-low', 'low', 'normal', 'high']);

const b64u = (buf) => Buffer.from(buf).toString('base64url');

/** base64url streng dekodieren (kanonisch, genaue Laenge), sonst null. */
function decodeExact(value, length) {
  if (typeof value !== 'string' || value.length > 200) return null;
  const buf = Buffer.from(value, 'base64url');
  return buf.length === length && b64u(buf) === value ? buf : null;
}

// ---------------------------------------------------------------- VAPID-Schluessel

export class VapidKeyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VapidKeyError';
  }
}

function buildKeys(publicRaw, privateRaw) {
  const privateKey = crypto.createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC', crv: 'P-256', d: b64u(privateRaw),
      x: b64u(publicRaw.subarray(1, 33)), y: b64u(publicRaw.subarray(33, 65)),
    },
  });
  registerSecrets([b64u(privateRaw)]);
  return { publicKey: b64u(publicRaw), privateKey };
}

function parseKeyFile(text) {
  try {
    const data = JSON.parse(text);
    const pub = decodeExact(data?.publicKey, 65);
    const priv = decodeExact(data?.privateKey, 32);
    if (!pub || !priv) return null;
    const ecdh = crypto.createECDH(CURVE);
    ecdh.setPrivateKey(priv);
    return ecdh.getPublicKey().equals(pub) ? buildKeys(pub, priv) : null;
  } catch {
    return null; // Einzelheiten koennten Schluesselmaterial enthalten
  }
}

function restrict(file) {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Dateisystem ohne Rechte (z. B. Windows): ignorieren
  }
}

/** Reste eines abgebrochenen Speicherns entfernen (enthalten nie benutzte Schluessel). */
function removeLeftovers(dataDir) {
  try {
    for (const name of fs.readdirSync(dataDir)) {
      if (/^vapid\.json\.[0-9a-f]{12}\.tmp$/.test(name)) fs.rmSync(path.join(dataDir, name), { force: true });
    }
  } catch {
    // nur Aufraeumen: ein echtes Problem mit dem Ordner meldet das Laden selbst
  }
}

/**
 * Schluesselpaar aus <dataDir>/vapid.json laden; nur wenn die Datei fehlt, neu erzeugen.
 * Eine beschaedigte Datei wird nie ersetzt (alle Geraete muessten sich neu anmelden).
 * @returns {{publicKey: string, privateKey: crypto.KeyObject, created: boolean}}
 * @throws {VapidKeyError}
 */
export function loadOrCreateVapidKeys(dataDir) {
  const file = path.join(dataDir, VAPID_FILE);
  removeLeftovers(dataDir);
  let text = null;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw new VapidKeyError(`${VAPID_FILE} ist nicht lesbar (${err.code ?? 'unbekannt'}).`);
  }
  if (text !== null) {
    const keys = parseKeyFile(text);
    if (!keys) {
      throw new VapidKeyError(`${VAPID_FILE} ist beschaedigt. Bitte aus einer Sicherung wiederherstellen oder loeschen (dann muessen alle Geraete Benachrichtigungen neu aktivieren).`);
    }
    restrict(file);
    return { ...keys, created: false };
  }

  const ecdh = crypto.createECDH(CURVE);
  ecdh.generateKeys();
  // getPrivateKey() kann fuehrende Nullbytes weglassen
  const priv = Buffer.alloc(32);
  const raw = ecdh.getPrivateKey();
  raw.copy(priv, 32 - raw.length);
  const keys = buildKeys(ecdh.getPublicKey(), priv);
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify({ publicKey: keys.publicKey, privateKey: b64u(priv) })}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(file)) throw new VapidKeyError(`${VAPID_FILE} wurde gleichzeitig angelegt. Bitte neu starten.`);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    if (err instanceof VapidKeyError) throw err;
    throw new VapidKeyError(`${VAPID_FILE} konnte nicht gespeichert werden (${err.code ?? 'unbekannt'}).`);
  }
  restrict(file);
  return { ...keys, created: true };
}

/** ES256-JWT fuer den Origin eines Endpunkts. `now` in Unix-Sekunden. */
export function vapidJwt({ audience, subject, privateKey, now }) {
  const part = (obj) => b64u(JSON.stringify(obj));
  const input = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: audience, exp: now + JWT_LIFETIME_SECONDS, sub: subject })}`;
  const signature = crypto.sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64u(signature)}`;
}

// ---------------------------------------------------------------- Abo pruefen

/** Client-Schluessel pruefen: 65 Byte unkomprimierter Punkt auf P-256 und 16 Byte auth. */
export function validSubscriptionKeys(p256dh, auth) {
  const pub = decodeExact(p256dh, 65);
  if (!pub || pub[0] !== 0x04 || !decodeExact(auth, 16)) return false;
  try {
    crypto.ECDH.convertKey(pub, CURVE); // wirft, wenn der Punkt nicht auf der Kurve liegt
    return true;
  } catch {
    return false;
  }
}

function knownPushHost(host) {
  return host === 'fcm.googleapis.com'
    || host === 'web.push.apple.com'
    || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.push\.services\.mozilla\.com$/.test(host)
    || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.notify\.windows\.com$/.test(host);
}

/**
 * Endpunkt gegen die Allowlist pruefen (SSRF-Schutz, der Wert kommt vom Client).
 * http und freier Port nur fuer localhost im lokalen Betrieb mit PUSH_ALLOW_HOSTS=localhost.
 * @returns {URL|null} normalisierte Adresse oder null
 */
export function parseEndpoint(value, { pushAllowHosts = [], isLocalDev = false } = {}) {
  if (typeof value !== 'string' || value.length > ENDPOINT_MAX) return null;
  if (!/^https?:\/\/[\x21-\x7e]+$/.test(value) || /[\\#]/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  const host = url.hostname;
  if (host === 'localhost') return isLocalDev && pushAllowHosts.includes(host) ? url : null;
  if (url.protocol !== 'https:' || url.port) return null;
  return knownPushHost(host) || pushAllowHosts.includes(host) ? url : null;
}

// ---------------------------------------------------------------- Verschluesselung

/**
 * Nutzlast fuer ein Abo verschluesseln (ein Datensatz, aes128gcm).
 * `salt` und `serverPrivateKey` nur fuer den Testvektor vorgeben, sonst je Nachricht zufaellig.
 * @param {Buffer|string} plaintext
 * @param {{p256dh: string, auth: string}} sub
 */
export function encryptPayload(plaintext, { p256dh, auth }, { salt = crypto.randomBytes(16), serverPrivateKey = null } = {}) {
  const data = Buffer.from(plaintext);
  if (data.length > MAX_PLAINTEXT) throw new RangeError('Push-Nutzlast zu gross');
  const clientKey = Buffer.from(p256dh, 'base64url');
  const ecdh = crypto.createECDH(CURVE);
  if (serverPrivateKey) ecdh.setPrivateKey(serverPrivateKey);
  else ecdh.generateKeys();
  const serverKey = ecdh.getPublicKey();

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), clientKey, serverKey]);
  const hkdf = (ikm, s, info, length) => Buffer.from(crypto.hkdfSync('sha256', ikm, s, info, length));
  const ikm = hkdf(ecdh.computeSecret(clientKey), Buffer.from(auth, 'base64url'), keyInfo, 32);
  const cek = hkdf(ikm, salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdf(ikm, salt, 'Content-Encoding: nonce\0', 12);

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = serverKey.length;
  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02 = Trennbyte des letzten Datensatzes
  const body = Buffer.concat([cipher.update(data), cipher.update(Buffer.of(2)), cipher.final()]);
  return Buffer.concat([header, serverKey, body, cipher.getAuthTag()]);
}

// ---------------------------------------------------------------- Senden

/**
 * Versand an ein Abo. Wirft nicht; das Ergebnis sagt dem Aufrufer, was zu tun ist:
 *   ok | gone (Abo loeschen) | retry (spaeter erneut, ggf. retryAfter in Sekunden) | failed (nicht wiederholen)
 * @param {{config: object, keys: {publicKey: string, privateKey: object}, fetchImpl?: Function, timeoutMs?: number}} deps
 */
export function createPushSender({ config, keys, fetchImpl = globalThis.fetch, timeoutMs = 8_000 }) {
  return {
    async send(sub, payload, { ttl = 2 * 86400, urgency = 'high', topic = null } = {}) {
      const url = parseEndpoint(sub.endpoint, config);
      if (!url) return { outcome: 'failed', status: null, reason: 'endpoint_not_allowed' };
      let init;
      try {
        if (!URGENCIES.has(urgency) || (topic !== null && !TOPIC_RE.test(topic))) throw new TypeError('Push-Optionen ungueltig');
        const jwt = vapidJwt({
          audience: url.origin, subject: config.vapidSubject, privateKey: keys.privateKey, now: Math.floor(Date.now() / 1000),
        });
        init = {
          method: 'POST',
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            Authorization: `vapid t=${jwt}, k=${keys.publicKey}`,
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            TTL: String(ttl),
            Urgency: urgency,
            ...(topic ? { Topic: topic } : {}),
            'User-Agent': USER_AGENT,
          },
          body: encryptPayload(payload, sub),
        };
      } catch (err) {
        return { outcome: 'failed', status: null, reason: err instanceof RangeError ? 'too_large' : 'encrypt' };
      }

      let res;
      try {
        res = await fetchImpl(url.href, init);
      } catch (err) {
        return { outcome: 'retry', status: null, reason: err?.name === 'TimeoutError' ? 'timeout' : 'network' };
      }
      await res.body?.cancel().catch(() => {}); // der Antworttext wird nie gebraucht
      const { status } = res;
      if (status >= 200 && status < 300) return { outcome: 'ok', status };
      if (status === 404 || status === 410) return { outcome: 'gone', status };
      if (status === 429 || status >= 500) {
        const ms = parseRetryAfter(res.headers.get('retry-after'));
        return { outcome: 'retry', status, reason: 'http', retryAfter: ms === null ? null : Math.ceil(ms / 1000) };
      }
      return { outcome: 'failed', status, reason: 'http' };
    },
  };
}
