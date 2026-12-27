// HTTP-Hilfen: Fehlerklasse, Antwort-Objekte, Body lesen und parsen.
import { SafeHtml } from '../views/html.js';

export const BODY_LIMIT = 64 * 1024;

/** Fehler mit HTTP-Status. `message` ist nur fuers Log; Nutzer sehen feste Texte. */
export class HttpError extends Error {
  /** `location`: HTML-Clients werden dorthin geleitet (z. B. /login), JSON-Clients bekommen den Status. */
  constructor(status, message = '', headers = {}, location = null) {
    super(message || `HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.headers = headers;
    this.location = location;
  }
}

export const STATUS_TEXT = Object.freeze({
  400: 'Ungültige Anfrage.',
  401: 'Bitte melde dich an.',
  403: 'Dafür fehlt die Berechtigung.',
  404: 'Diese Seite gibt es nicht.',
  405: 'Diese Methode ist hier nicht erlaubt.',
  413: 'Die Anfrage ist zu groß.',
  415: 'Dieses Format wird nicht unterstützt.',
  429: 'Zu viele Anfragen. Bitte warte einen Moment.',
  503: 'Der Server ist gerade ausgelastet. Bitte versuche es gleich noch einmal.',
  500: 'Etwas ist schiefgelaufen. Bitte versuche es später noch einmal.',
});

export function statusText(status) {
  return STATUS_TEXT[status] ?? STATUS_TEXT[500];
}

/** Antwort-Objekte; der Server schreibt sie, Handler geben sie zurueck. */
export function htmlResponse(content, status = 200, headers = {}) {
  const body = content instanceof SafeHtml ? content.toString() : String(content);
  return { status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...headers }, body };
}

export function jsonResponse(data, status = 200, headers = {}) {
  return {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify(data),
  };
}

export function textResponse(text, status = 200, headers = {}) {
  return { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers }, body: String(text) };
}

/** Weiterleitung nur auf lokale Pfade (kein Open Redirect). */
export function redirect(location, status = 303) {
  if (typeof location !== 'string' || !location.startsWith('/') || location.startsWith('//') || /[\\\r\n]/.test(location)) {
    throw new Error('redirect: nur lokale Pfade erlaubt');
  }
  return { status, headers: { Location: location }, body: '' };
}

/** Roh-Body lesen, hart auf `limit` Bytes begrenzt (413). */
export function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined) {
      if (!/^\d+$/.test(declared)) return reject(new HttpError(400, 'Content-Length ungueltig'));
      if (Number(declared) > limit) return reject(new HttpError(413, 'Body groesser als Limit'));
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) fail(new HttpError(413, 'Body groesser als Limit'));
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on('error', (err) => fail(err));
    req.on('close', () => fail(new HttpError(400, 'Verbindung vorzeitig beendet')));
  });
}

/**
 * Body als Objekt: application/x-www-form-urlencoded oder application/json.
 * Leerer Body ergibt ein leeres Objekt. Das Ergebnis hat keinen Prototyp-Zugriff auf Object.prototype
 * (Form) bzw. ist ein einfaches JSON-Objekt.
 */
export async function parseBody(req, limit = BODY_LIMIT) {
  const raw = await readBody(req, limit);
  if (raw.length === 0) return Object.create(null);
  const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new HttpError(400, 'Body ist kein gueltiges UTF-8');
  }
  if (type === 'application/x-www-form-urlencoded') {
    const out = Object.create(null);
    for (const [k, v] of new URLSearchParams(text)) out[k] = v;
    return out;
  }
  if (type === 'application/json') {
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new HttpError(400, 'JSON ungueltig');
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new HttpError(400, 'JSON-Objekt erwartet');
    }
    return data;
  }
  throw new HttpError(415, `Content-Type nicht unterstuetzt: ${type || '(leer)'}`);
}
