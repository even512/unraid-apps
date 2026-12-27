// Gemeinsamer HTTP-Client fuer Upstream-Dienste (Plex, plex.tv, TVmaze, TMDB).
// Nur feste Basis-URLs aus der Konfiguration, nie dynamische Ziele. Fehler enthalten nie Tokens/URLs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
    return String(pkg.version || '0');
  } catch {
    return '0';
  }
}

export const USER_AGENT = `serien-push/${readVersion()}`;

const LABELS = Object.freeze({
  not_configured: 'nicht konfiguriert',
  auth: 'Zugriff abgelehnt (Token pruefen)',
  not_found: 'nicht gefunden',
  rate_limited: 'Anfragelimit erreicht',
  server: 'Serverfehler',
  http: 'unerwartete Antwort',
  timeout: 'Zeitueberschreitung',
  network: 'nicht erreichbar',
  parse: 'Antwort nicht lesbar',
  too_large: 'Antwort zu gross',
  redirect: 'unzulaessige Weiterleitung',
  busy: 'ausgelastet (zu viele wartende Anfragen)',
  no_access: 'kein Zugang zum Plex-Server',
  pin_required: 'Profil mit PIN wird nicht unterstuetzt',
  profile_missing: 'Profil nicht (mehr) in Plex Home',
});

/** Fehler eines Upstream-Dienstes. `kind` ist stabil, `message` enthaelt weder URL noch Token. */
export class UpstreamError extends Error {
  constructor(source, kind, { status = null, retryAfter = null } = {}) {
    super(`${source}: ${LABELS[kind] ?? kind}${status ? ` (HTTP ${status})` : ''}`);
    this.name = 'UpstreamError';
    this.source = source;
    this.kind = kind;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Retry-After als Sekunden oder HTTP-Datum -> Millisekunden (null = unbekannt). */
export function parseRetryAfter(value, now = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const date = Date.parse(v);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

async function readLimited(res, maxBytes, source) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new UpstreamError(source, 'too_large');
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new UpstreamError(source, 'too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * @param {object} o
 * @param {string} o.source Anzeigename fuer Fehler ("Plex", "TVmaze", "TMDB")
 * @param {string} o.baseUrl feste Basis-URL aus der Konfiguration
 * @param {Record<string,string>} [o.headers] feste Header (z. B. Token); gehen nur an diese Basis
 */
export function createClient({
  source, baseUrl, headers = {}, timeoutMs = 10_000, maxBytes = 5 * 1024 * 1024,
  retries = 2, backoffMs = 500, minIntervalMs = 0, maxRetryAfterMs = 30_000, maxRedirects = 3,
  fetchImpl = globalThis.fetch, sleep = defaultSleep,
}) {
  const base = new URL(baseUrl);
  const origin = base.origin;
  const prefix = base.pathname.replace(/\/+$/, '');

  async function fetchFollow(startUrl, method, extraHeaders) {
    let url = startUrl;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      let res;
      try {
        res = await fetchImpl(url, {
          method,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { Accept: 'application/json', ...headers, ...extraHeaders, 'User-Agent': USER_AGENT },
        });
      } catch (err) {
        const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        throw new UpstreamError(source, timedOut ? 'timeout' : 'network');
      }
      if (!REDIRECTS.has(res.status)) return res;
      await res.body?.cancel().catch(() => {});
      let target;
      try {
        target = new URL(res.headers.get('location') ?? '', url);
      } catch {
        throw new UpstreamError(source, 'redirect', { status: res.status });
      }
      // Weiterleitungen nur innerhalb derselben Quelle (Token darf nie woanders hin)
      if (target.origin !== origin) throw new UpstreamError(source, 'redirect', { status: res.status });
      url = target.href;
    }
    throw new UpstreamError(source, 'redirect');
  }

  /**
   * GET (oder anderer Lesezugriff) auf Pfad relativ zur Basis-URL.
   * @param {string} path beginnt mit "/" (kein "//", keine Backslashes)
   * @param {{okStatuses?: number[], headers?: Record<string,string>, method?: string}} [opts]
   * @returns {Promise<{status:number, text:string}>}
   */
  async function request(path, { okStatuses = [], headers: extraHeaders = {}, method = 'GET' } = {}) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\\r\n]/.test(path)) {
      throw new TypeError('Ungueltiger Upstream-Pfad');
    }
    const url = `${origin}${prefix}${path}`;
    for (let attempt = 0; ; attempt += 1) {
      const last = attempt >= retries;
      let res;
      try {
        res = await fetchFollow(url, method, extraHeaders);
      } catch (err) {
        if (err instanceof UpstreamError && (err.kind === 'timeout' || err.kind === 'network') && !last) {
          await sleep(backoffMs * 2 ** attempt);
          continue;
        }
        throw err;
      }
      const { status } = res;
      if (status >= 200 && status < 300) {
        try {
          return { status, text: await readLimited(res, maxBytes, source) };
        } catch (err) {
          if (err instanceof UpstreamError) throw err;
          const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
          throw new UpstreamError(source, timedOut ? 'timeout' : 'network');
        }
      }
      await res.body?.cancel().catch(() => {});
      if (okStatuses.includes(status)) return { status, text: '' };
      if (status === 401 || status === 403) throw new UpstreamError(source, 'auth', { status });
      if (status === 404) throw new UpstreamError(source, 'not_found', { status });

      const retryMs = parseRetryAfter(res.headers.get('retry-after'));
      if (status === 429) {
        if (last || (retryMs !== null && retryMs > maxRetryAfterMs)) {
          throw new UpstreamError(source, 'rate_limited', { status, retryAfter: retryMs === null ? null : Math.ceil(retryMs / 1000) });
        }
        // ohne Retry-After mindestens so lange warten wie der Mindestabstand der Quelle
        await sleep(retryMs ?? Math.max(backoffMs * 2 ** attempt, minIntervalMs));
        continue;
      }
      if (status >= 500) {
        if (last || (retryMs !== null && retryMs > maxRetryAfterMs)) throw new UpstreamError(source, 'server', { status });
        await sleep(retryMs ?? backoffMs * 2 ** attempt);
        continue;
      }
      throw new UpstreamError(source, 'http', { status });
    }
  }

  /** Wie request(), liest aber JSON. Bei okStatuses (z. B. 404) ist `data` null. */
  async function getJson(path, opts = {}) {
    const { status, text } = await request(path, opts);
    if (!text) return { status, data: null };
    try {
      return { status, data: JSON.parse(text) };
    } catch {
      throw new UpstreamError(source, 'parse', { status });
    }
  }

  return { request, getJson, source, origin };
}
