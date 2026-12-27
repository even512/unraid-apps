// TVmaze: Lookup, Serie mit Folgen/Staffeln, Updates, Suche. Drossel ~1 Request/s (Warteschlange).
import { createClient, UpstreamError } from './net.js';

const ENTITIES = Object.freeze({
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  eacute: 'é', egrave: 'è', aacute: 'á', agrave: 'à', iacute: 'í', oacute: 'ó', uacute: 'ú', ntilde: 'ñ', ccedil: 'ç',
});

const MAX_HTML = 20_000; // Eingabe vorab kuerzen: Obergrenze fuer den Aufwand bei Fremddaten

/**
 * Tags entfernen in einem Durchlauf (linear, kein Regex-Backtracking). Verhalten wie zuvor:
 * `<...>` verschwindet, Blockelemente/<br> werden zu Leerzeichen, script/style samt Inhalt entfallen
 * (nur wenn ein schliessendes Tag existiert), ein einzelnes `<` ohne spaeteres `>` bleibt Text.
 */
function stripTags(s) {
  const lastGt = s.lastIndexOf('>');
  const closeRe = /<\/(?:script|style)\s*>/gi;
  let noClose = false;
  let out = '';
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf('<', i);
    if (lt === -1 || lt > lastGt) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, lt);
    const gt = s.indexOf('>', lt);
    const head = s.slice(lt + 1, lt + 10);
    if (!noClose && /^(?:script|style)\b/i.test(head)) {
      closeRe.lastIndex = gt + 1;
      const m = closeRe.exec(s);
      if (m) {
        out += ' ';
        i = m.index + m[0].length;
        continue;
      }
      noClose = true; // weitere Skript-Tags ohne Ende gar nicht erst suchen
    }
    if (/^\/?(?:br|p|li|div|h\d)\b/i.test(head)) out += ' ';
    i = gt + 1;
  }
  return out;
}

/** HTML (TVmaze-summary) -> reiner Text: Tags raus, Entities einmal dekodiert. Ausgabe wird spaeter escaped. */
export function htmlToText(html) {
  if (typeof html !== 'string') return '';
  let s = stripTags(html.slice(0, MAX_HTML));
  s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp >= 0x20 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : ' ';
    }
    return ENTITIES[e] ?? m;
  });
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 2000);
}

/** Nur Bilder von static.tvmaze.com (CSP-Hosts), immer https. */
function imageUrl(value) {
  try {
    const u = new URL(value);
    // fester Host ohne Port/Zugangsdaten, nur der Pfad kommt aus den Fremddaten
    return u.hostname === 'static.tvmaze.com' ? `https://static.tvmaze.com${u.pathname}` : null;
  } catch {
    return null;
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;
const str = (v, max = 300) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const int = (v) => (Number.isInteger(v) ? v : null);
/** Genre-Liste aus Fremddaten: nur kurze Zeichenketten, hoechstens 10. */
const genreList = (v) => (Array.isArray(v)
  ? [...new Set(v.map((g) => str(g, 40)).filter(Boolean))].slice(0, 10)
  : []);

export function normalizeShow(raw) {
  const tvmazeId = int(raw?.id);
  const title = str(raw?.name);
  if (!tvmazeId || tvmazeId < 1 || !title) return null;
  const tvdb = int(raw.externals?.thetvdb);
  const imdb = typeof raw.externals?.imdb === 'string' && /^tt\d{5,10}$/.test(raw.externals.imdb) ? raw.externals.imdb : null;
  return {
    tvmazeId,
    title,
    summary: htmlToText(raw.summary) || null,
    premiered: DATE.test(raw.premiered ?? '') ? raw.premiered : null,
    status: str(raw.status, 40),
    language: str(raw.language, 40),
    network: str(raw.network?.name ?? raw.webChannel?.name, 100),
    posterUrl: imageUrl(raw.image?.medium ?? raw.image?.original ?? ''),
    tvdbId: tvdb && tvdb > 0 ? tvdb : null,
    imdbId: imdb,
    genres: genreList(raw.genres),
    updated: int(raw.updated),
  };
}

/** airtime leer = nur Datum; dann wird der (Platzhalter-)airstamp ignoriert. */
export function normalizeEpisode(raw) {
  const tvmazeId = int(raw?.id);
  const season = int(raw?.season);
  if (!tvmazeId || season === null || season < 0) return null;
  const airtime = TIME.test(raw.airtime ?? '') ? raw.airtime : '';
  const airstampOk = airtime && typeof raw.airstamp === 'string' && !Number.isNaN(Date.parse(raw.airstamp));
  return {
    tvmazeId,
    season,
    number: int(raw.number),
    name: str(raw.name) ?? '',
    type: ['regular', 'significant_special', 'insignificant_special'].includes(raw.type) ? raw.type : 'regular',
    airdate: DATE.test(raw.airdate ?? '') ? raw.airdate : null,
    airtime,
    airstamp: airstampOk ? raw.airstamp : null,
    runtime: int(raw.runtime),
    imageUrl: imageUrl(raw.image?.medium ?? ''),
  };
}

export function normalizeSeason(raw) {
  const number = int(raw?.number);
  if (number === null || number < 0) return null;
  return {
    tvmazeSeasonId: int(raw.id),
    number,
    premiereDate: DATE.test(raw.premiereDate ?? '') ? raw.premiereDate : null,
    endDate: DATE.test(raw.endDate ?? '') ? raw.endDate : null,
    episodeOrder: int(raw.episodeOrder),
  };
}

/**
 * @param {object} config tvmazeUrl
 * @param {{fetchImpl?: Function, sleep?: Function, minIntervalMs?: number, now?: () => number}} [deps]
 */
export function createTvmaze(config, deps = {}) {
  const { minIntervalMs = 1000, now = Date.now, maxQueue = 100, ...clientDeps } = deps;
  const sleep = clientDeps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const client = createClient({ source: 'TVmaze', baseUrl: config.tvmazeUrl, minIntervalMs, ...clientDeps });

  // Warteschlange: ein Request nach dem anderen, Abstand der Starts >= minIntervalMs
  // Obergrenze nur fuer Nutzeranfragen (interactive); Job-Aufrufe werden nie abgewiesen
  let chain = Promise.resolve();
  let lastStart = -Infinity;
  let waiting = 0;
  function schedule(fn, interactive = false) {
    if (interactive && waiting >= maxQueue) return Promise.reject(new UpstreamError('TVmaze', 'busy'));
    waiting += 1;
    const result = chain.then(async () => {
      waiting -= 1;
      const wait = lastStart + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      lastStart = now();
      return fn();
    });
    chain = result.catch(() => {});
    return result;
  }
  const get = (path, opts, interactive = false) => schedule(() => client.getJson(path, opts), interactive);

  return {
    /** @param {{thetvdb?: number|string, imdb?: string}} ids @returns {Promise<object|null>} normalisierte Serie oder null */
    async lookup(ids, { interactive = false } = {}) {
      let query;
      if (ids?.thetvdb !== undefined && /^\d{1,10}$/.test(String(ids.thetvdb))) query = `thetvdb=${ids.thetvdb}`;
      else if (typeof ids?.imdb === 'string' && /^tt\d{5,10}$/.test(ids.imdb)) query = `imdb=${ids.imdb}`;
      else throw new TypeError('lookup braucht thetvdb oder imdb');
      const { data } = await get(`/lookup/shows?${query}`, { okStatuses: [404] }, interactive);
      return data ? normalizeShow(data) : null;
    },

    /** @returns {Promise<{show: object, seasons: object[], episodes: object[]}|null>} */
    async getShowFull(id, { interactive = false } = {}) {
      if (!Number.isInteger(id) || id < 1) throw new TypeError('TVmaze-ID ungueltig');
      const { data } = await get(`/shows/${id}?embed[]=episodes&embed[]=seasons`, { okStatuses: [404] }, interactive);
      if (!data) return null;
      const show = normalizeShow(data);
      if (!show) throw new UpstreamError('TVmaze', 'parse');
      // Ohne _embedded (beide Listen) waere "keine Folgen" faelschlich ein gueltiger Stand
      const emb = data._embedded;
      if (!Array.isArray(emb?.episodes) || !Array.isArray(emb?.seasons)) throw new UpstreamError('TVmaze', 'parse');
      return {
        show,
        seasons: emb.seasons.map(normalizeSeason).filter(Boolean),
        episodes: emb.episodes.map(normalizeEpisode).filter(Boolean),
      };
    },

    /** @returns {Promise<Array<{id: number, updated: number}>>} */
    async updates(since = 'day') {
      if (!['day', 'week', 'month'].includes(since)) throw new TypeError('since ungueltig');
      const { data } = await get(`/updates/shows?since=${since}`);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UpstreamError('TVmaze', 'parse');
      return Object.entries(data)
        .map(([id, updated]) => ({ id: Number(id), updated: Number(updated) }))
        .filter((e) => Number.isInteger(e.id) && e.id > 0 && Number.isFinite(e.updated));
    },

    /** @returns {Promise<Array<{score: number, show: object}>>} */
    async search(q, { interactive = false } = {}) {
      const text = typeof q === 'string' ? q.trim().slice(0, 100) : '';
      if (!text) return [];
      const { data } = await get(`/search/shows?q=${encodeURIComponent(text)}`, undefined, interactive);
      if (!Array.isArray(data)) throw new UpstreamError('TVmaze', 'parse');
      return data
        .map((r) => ({ score: Number(r?.score) || 0, show: normalizeShow(r?.show) }))
        .filter((r) => r.show);
    },
  };
}
