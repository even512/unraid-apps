// Anmeldung an der Seite: ein gemeinsames Passwort, danach ein signiertes Cookie. Der Signaturschluessel
// entsteht aus einem Zufallsschluessel im Datenordner und dem Passwort: Ein neues Passwort meldet alle ab.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { errorCode, log, registerSecrets } from '../log.js';
import { writeFileAtomic } from '../session-file.js';

const COOKIE = 'babyphone';
const MAX_AGE_MS = 180 * 24 * 3600_000;
const RENEW_AFTER_MS = 30 * 24 * 3600_000;
const MAX_REVOKED = 1_000;
const TOKEN_RE = /^([A-Za-z0-9_-]{22})\.([0-9a-z]{1,10})\.([A-Za-z0-9_-]{43})$/;

function loadKey(dataDir) {
  const file = path.join(dataDir, 'cookie.key');
  try {
    const key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
    if (key.length === 32) return key;
  } catch (err) {
    if (err.code !== 'ENOENT') log.warn('Cookie-Schluessel nicht lesbar, es entsteht ein neuer', { code: errorCode(err) });
  }
  const key = crypto.randomBytes(32);
  try {
    writeFileAtomic(file, key.toString('hex'));
  } catch (err) {
    log.warn('Cookie-Schluessel nicht speicherbar: Nach einem Neustart ist eine neue Anmeldung noetig', { code: errorCode(err) });
  }
  return key;
}

export class Auth {
  #key = null;
  #passwordTag = null;
  #revoked = new Map(); // Sitzungs-Id -> Zeitpunkt, ab dem das Cookie ohnehin abgelaufen ist
  #revokedFile;

  constructor({ password, passwordProblem = null, dataDir, now = Date.now }) {
    this.passwordProblem = passwordProblem; // missing, too_short oder too_long
    this.now = now;
    this.configured = password !== '';
    if (!this.configured) return;
    registerSecrets(password);
    const secret = loadKey(dataDir);
    this.#key = crypto.createHmac('sha256', secret).update(`cookie\0${password}`).digest();
    this.#passwordTag = this.#tag(password);
    this.#revokedFile = path.join(dataDir, 'logged-out.json');
    this.#loadRevoked();
  }

  #tag(text) {
    return crypto.createHmac('sha256', this.#key).update(`password\0${text}`).digest();
  }

  checkPassword(input) {
    if (!this.configured || typeof input !== 'string') return false;
    return crypto.timingSafeEqual(this.#tag(input), this.#passwordTag);
  }

  #mac(id, issued) {
    return crypto.createHmac('sha256', this.#key).update(`session\0${id}\0${issued}`).digest();
  }

  #cookie(value, maxAgeMs) {
    return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(maxAgeMs / 1000)}`;
  }

  /** Set-Cookie fuer eine neue oder verlaengerte Sitzung. Kein Secure: Im Heimnetz laeuft http. */
  issue(id = crypto.randomBytes(16).toString('base64url')) {
    const issued = this.now().toString(36);
    return this.#cookie(`${id}.${issued}.${this.#mac(id, issued).toString('base64url')}`, MAX_AGE_MS);
  }

  clear() {
    return this.#cookie('', 0);
  }

  /** Gueltige Sitzung der Anfrage: { id, renew } oder null. */
  session(req) {
    if (!this.configured) return null;
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const [name, value] = part.trim().split('=');
      const m = name === COOKIE ? TOKEN_RE.exec(value ?? '') : null;
      if (!m) continue;
      const [, id, issued, mac] = m;
      const expected = this.#mac(id, issued);
      const given = Buffer.from(mac, 'base64url');
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) continue;
      const age = this.now() - parseInt(issued, 36);
      if (age < -60_000 || age > MAX_AGE_MS || this.#revoked.has(id)) continue;
      return { id, renew: age > RENEW_AFTER_MS };
    }
    return null;
  }

  revoke(id) {
    const now = this.now();
    for (const [old, until] of this.#revoked) if (until < now) this.#revoked.delete(old);
    this.#revoked.set(id, now + MAX_AGE_MS);
    if (this.#revoked.size > MAX_REVOKED) this.#revoked.delete(this.#revoked.keys().next().value);
    try {
      writeFileAtomic(this.#revokedFile, JSON.stringify([...this.#revoked]));
    } catch (err) {
      log.warn('Abmeldung gilt nur bis zum Neustart', { code: errorCode(err) });
    }
  }

  #loadRevoked() {
    try {
      const list = JSON.parse(fs.readFileSync(this.#revokedFile, 'utf8'));
      this.#revoked = new Map(list.filter((e) => typeof e?.[0] === 'string' && Number.isFinite(e[1])));
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn('Liste der Abmeldungen nicht lesbar', { code: errorCode(err) });
    }
  }
}

/**
 * Kommt die Anfrage von unserer eigenen Seite? Browser schicken Origin bei jedem Schreiben und beim
 * WebSocket mit, fehlt er, gilt die Anfrage als fremd.
 */
export function sameOrigin(req) {
  const { origin, host } = req.headers;
  if (!origin || !host) return false;
  try {
    const url = new URL(origin);
    return /^https?:$/.test(url.protocol) && url.host === new URL(`${url.protocol}//${host}`).host;
  } catch {
    return false;
  }
}
