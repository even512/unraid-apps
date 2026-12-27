// Plex-Home-Nutzer (plex.tv) und ihre Server-Tokens fuer den Gesehen-Status.
// Tokens liegen nur im Speicher (Map Home-Nutzer-ID -> Token), werden fuer das Log geschwaerzt und nie
// gespeichert, ausgegeben oder in eine URL gesetzt. Keine PIN, kein JWT (kein JWK mit PLEX_TOKEN registrieren!).
// Feste Hosts: plex.tv und clients.plex.tv (nur https; PLEXTV_URL ist ein reiner Test-Override fuer den Mock).
import { createClient, UpstreamError } from './net.js';
import { PLEX_CLIENT_ID, PLEX_PRODUCT, createPlexLibrary } from './plex.js';
import { log, registerSecrets } from './log.js';

const SOURCE = 'plex.tv';
export const HOME_USER_ID = /^\d{1,12}$/;
// Plex-Tokens: Buchstaben, Ziffern und wenige Zeichen; schuetzt die Header vor Steuerzeichen aus Fremddaten
const TOKEN = /^[A-Za-z0-9._~+/=-]{8,2000}$/;
const USERS_TTL_MS = 60_000;
const MAX_BYTES = 1024 * 1024; // plex.tv-Antworten sind klein; mehr ist kein gueltiger Stand
const INTERACTIVE_TIMEOUT_MS = 5000;

const XML_ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" });

/** XML-Attributwert dekodieren (benannte und numerische Entities). */
export function decodeXml(value) {
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp >= 0x20 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : ' ';
    }
    return XML_ENTITIES[e] ?? m;
  });
}

/**
 * Enger XML-Leser: alle Elemente `<tag ...>` mit ihren Attributen (ohne Kindknoten-Struktur).
 * Reicht fuer die flachen plex.tv-Antworten; `tag` ist immer eine feste Konstante.
 * @returns {Array<Record<string,string>>}
 */
export function xmlElements(text, tag) {
  const out = [];
  // linear: kein verschachteltes Quantifizieren, Attributteil ohne < und >
  const re = new RegExp(`<${tag}(?=[\\s/>])([^<>]*)>`, 'g');
  for (const m of String(text).matchAll(re)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([A-Za-z_][\w:.-]{0,60})=(?:"([^"<>]*)"|'([^'<>]*)')/g)) {
      attrs[a[1]] = decodeXml(a[2] ?? a[3] ?? '');
    }
    out.push(attrs);
  }
  return out;
}

const flag = (v) => v === '1' || v === 'true' || v === true || v === 1;
// eslint-disable-next-line no-control-regex
const cleanText = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');

function parseJson(text) {
  const t = String(text).trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** plex.tv-Home-Nutzer normalisieren. @returns {object|null} */
export function normalizeHomeUser(raw) {
  const id = String(raw?.id ?? '');
  if (!HOME_USER_ID.test(id)) return null;
  const username = cleanText(raw.username, 100);
  return {
    id,
    uuid: cleanText(raw.uuid, 100) || null,
    title: cleanText(raw.title, 100) || username || `Profil ${id}`,
    username: username || null,
    admin: flag(raw.admin),
    restricted: flag(raw.restricted), // verwaltetes Profil (Managed User)
    protected: flag(raw.protected), // PIN gesetzt
  };
}

function validToken(value) {
  return typeof value === 'string' && TOKEN.test(value) ? value : null;
}

/**
 * @param {object} config plexUrl, plexToken, plexConfigured, plextvUrl, plextvClientsUrl
 * @param {{fetchImpl?: Function, sleep?: Function, now?: () => number, library?: object}} [deps]
 */
export function createPlexHome(config, deps = {}) {
  const { now = Date.now, library: libraryDep, ...clientDeps } = deps;
  const configured = Boolean(config.plexConfigured);
  const library = libraryDep ?? createPlexLibrary(config, clientDeps);
  const baseHeaders = { 'X-Plex-Client-Identifier': PLEX_CLIENT_ID, 'X-Plex-Product': PLEX_PRODUCT };
  const make = (baseUrl, extra = {}) => (configured
    ? createClient({ source: SOURCE, baseUrl, headers: baseHeaders, maxBytes: MAX_BYTES, ...clientDeps, ...extra })
    : null);
  const tv = make(config.plextvUrl);
  // switch nie automatisch wiederholen (Plex zaehlt Fehlversuche)
  const tvOnce = make(config.plextvUrl, { retries: 0 });
  const clients = make(config.plextvClientsUrl);
  // Aufrufe aus Seiten (Verwaltung): kurzes Zeitlimit, keine Wiederholung
  const tvQuick = make(config.plextvUrl, { retries: 0, timeoutMs: INTERACTIVE_TIMEOUT_MS });
  const adminAuth = { 'X-Plex-Token': config.plexToken };

  const tokens = new Map(); // Home-Nutzer-ID -> Server-Token (nur im Speicher)
  const inflight = new Map(); // Home-Nutzer-ID -> laufender Abruf (gleichzeitige Aufrufe zusammenfassen)
  let usersCache = null; // { at, list }
  let machineId = null;

  const need = (client) => {
    if (!client) throw new UpstreamError(SOURCE, 'not_configured');
    return client;
  };

  async function listHomeUsers({ fresh = false, interactive = false } = {}) {
    if (!fresh && usersCache && now() - usersCache.at < USERS_TTL_MS) return usersCache.list;
    const { text } = await need(interactive ? tvQuick : tv).request('/api/home/users', { headers: { ...adminAuth, Accept: 'application/xml' } });
    const json = parseJson(text);
    let raw;
    if (json !== undefined) {
      raw = Array.isArray(json) ? json : json?.users ?? json?.MediaContainer?.User ?? null;
    } else if (/<MediaContainer\b/.test(text)) {
      raw = xmlElements(text, 'User');
    }
    if (!Array.isArray(raw)) throw new UpstreamError(SOURCE, 'parse');
    const seen = new Set();
    const list = raw.map(normalizeHomeUser).filter((u) => u && !seen.has(u.id) && seen.add(u.id));
    usersCache = { at: now(), list };
    return list;
  }

  async function serverMachineId() {
    machineId ??= await library.machineIdentifier();
    return machineId;
  }

  /** Weg A: Freigaben des Servers (Admin-Token). @returns {Promise<string|null>} */
  async function viaSharedServers(user, mid) {
    try {
      const { text } = await need(tv).request(`/api/servers/${encodeURIComponent(mid)}/shared_servers`, {
        headers: { ...adminAuth, Accept: 'application/xml' },
      });
      const hit = xmlElements(text, 'SharedServer').find((s) => s.userID === user.id);
      return validToken(hit?.accessToken);
    } catch (err) {
      // Freigabeliste nicht lesbar: Rueckfall ueber switch; Ausfall/Token-Problem nach oben
      if (err instanceof UpstreamError && ['not_found', 'http', 'parse'].includes(err.kind)) {
        log.warn('plex.tv: Freigabeliste nicht lesbar, Rueckfall ueber Profilwechsel', { kind: err.kind });
        return null;
      }
      throw err;
    }
  }

  /** Weg B: Profilwechsel (ohne PIN) und Server-Token aus den Ressourcen des Profils. */
  async function viaSwitch(user, mid) {
    if (user.protected) throw new UpstreamError(SOURCE, 'pin_required');
    const { text } = await need(tvOnce).request(`/api/home/users/${user.id}/switch`, {
      method: 'POST', headers: { ...adminAuth, Accept: 'application/xml' },
    });
    const json = parseJson(text);
    const root = json !== undefined ? json : xmlElements(text, 'user')[0];
    const accountToken = validToken(root?.authenticationToken) ?? validToken(root?.authToken);
    if (!accountToken) throw new UpstreamError(SOURCE, 'parse');
    registerSecrets([accountToken]);

    const { text: resText } = await need(clients).request('/api/v2/resources?includeHttps=1', {
      headers: { 'X-Plex-Token': accountToken, Accept: 'application/json' },
    });
    const resJson = parseJson(resText);
    const list = Array.isArray(resJson) ? resJson : xmlElements(resText, 'resource');
    if (!Array.isArray(list)) throw new UpstreamError(SOURCE, 'parse');
    // Nur das Token uebernehmen; Verbindungsadressen aus der Antwort werden nie benutzt
    const hit = list.find((r) => r?.clientIdentifier === mid && String(r.provides ?? '').split(',').includes('server'));
    const token = validToken(hit?.accessToken);
    if (!token) throw new UpstreamError(SOURCE, 'no_access');
    return token;
  }

  async function fetchToken(homeUserId) {
    const user = (await listHomeUsers()).find((u) => u.id === homeUserId)
      ?? (await listHomeUsers({ fresh: true })).find((u) => u.id === homeUserId);
    if (!user) throw new UpstreamError(SOURCE, 'profile_missing');
    if (user.admin) return config.plexToken; // eigenes Konto: direkt PLEX_TOKEN
    const mid = await serverMachineId();
    const token = (await viaSharedServers(user, mid)) ?? (await viaSwitch(user, mid));
    registerSecrets([token]);
    return token;
  }

  /** Server-Token eines Profils (gecacht; gleichzeitige Abrufe teilen sich einen). */
  async function getToken(homeUserId) {
    if (!configured) throw new UpstreamError(SOURCE, 'not_configured');
    if (!HOME_USER_ID.test(String(homeUserId ?? ''))) throw new TypeError('Home-Nutzer-ID ungueltig');
    const id = String(homeUserId);
    if (tokens.has(id)) return tokens.get(id);
    if (inflight.has(id)) return inflight.get(id);
    const p = fetchToken(id).then((t) => {
      tokens.set(id, t);
      return t;
    }).finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  }

  /**
   * fn mit dem Server-Token des Profils ausfuehren. Lehnt der Server das Token ab (401/403),
   * wird es genau einmal neu geholt und fn wiederholt; scheitert auch das: UpstreamError no_access.
   */
  async function withToken(homeUserId, fn) {
    const token = await getToken(homeUserId);
    try {
      return await fn(token);
    } catch (err) {
      if (!(err instanceof UpstreamError) || err.kind !== 'auth' || err.source !== 'Plex') throw err;
      tokens.delete(String(homeUserId));
      machineId = null;
      const fresh = await getToken(homeUserId);
      try {
        return await fn(fresh);
      } catch (err2) {
        if (err2 instanceof UpstreamError && err2.kind === 'auth' && err2.source === 'Plex') {
          tokens.delete(String(homeUserId));
          throw new UpstreamError(SOURCE, 'no_access', { status: err2.status });
        }
        throw err2;
      }
    }
  }

  return {
    configured,

    /**
     * Home-Nutzer (60 s im Speicher). Felder: id, uuid, title, username, admin, restricted, protected.
     * `{interactive: true}`: 5 s Zeitlimit, keine Wiederholung (Seitenaufrufe).
     * @returns {Promise<object[]>}
     */
    listHomeUsers,

    getToken,

    /** Token eines Profils vergessen (z. B. nach 401 oder Entknuepfen). */
    forget(homeUserId) {
      tokens.delete(String(homeUserId));
    },

    /** true, wenn ein Token im Speicher liegt (fuer Anzeige; gibt das Token nie heraus). */
    hasToken: (homeUserId) => tokens.has(String(homeUserId)),

    withToken,

    /** Gesehene Folgen des Profils (alle Serien-Bibliotheken, die es sieht). */
    listWatchedEpisodes(homeUserId) {
      return withToken(homeUserId, (token) => library.listWatchedEpisodes(token));
    },
  };
}
