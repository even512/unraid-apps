// Plex Media Server: Serien aller Show-Bibliotheken mit externen IDs. Token nur als Header.
import { createClient, UpstreamError } from './net.js';
import { log } from './log.js';

// Fest, damit Plex immer dasselbe "Geraet" sieht
export const PLEX_CLIENT_ID = '8c1f6a52-3d0e-4b7a-9c55-5e7a1b2c3d4e';

const DIGITS = /^\d{1,10}$/;
const IMDB = /^tt\d{5,10}$/;

/**
 * Externe IDs aus Guid[] (neuer Agent) und dem alten Agent-guid lesen.
 * @returns {{tvdbId: number|null, imdbId: string|null, tmdbId: number|null}}
 */
export function parseExternalIds(item) {
  const out = { tvdbId: null, imdbId: null, tmdbId: null };
  const take = (scheme, value) => {
    if (scheme === 'tvdb' && DIGITS.test(value)) out.tvdbId ??= Number(value);
    else if (scheme === 'imdb' && IMDB.test(value)) out.imdbId ??= value;
    else if (scheme === 'tmdb' && DIGITS.test(value)) out.tmdbId ??= Number(value);
  };
  for (const g of Array.isArray(item?.Guid) ? item.Guid : []) {
    const m = /^(tvdb|imdb|tmdb):\/\/([^/?#]+)$/.exec(typeof g?.id === 'string' ? g.id : '');
    if (m) take(m[1], m[2]);
  }
  // Alter Agent: com.plexapp.agents.thetvdb://92411?lang=en
  const legacy = /^com\.plexapp\.agents\.(thetvdb|imdb|themoviedb):\/\/([^/?#]+)/.exec(typeof item?.guid === 'string' ? item.guid : '');
  if (legacy) take({ thetvdb: 'tvdb', imdb: 'imdb', themoviedb: 'tmdb' }[legacy[1]], legacy[2]);
  return out;
}

function container(data, source) {
  const mc = data?.MediaContainer;
  if (!mc || typeof mc !== 'object') throw new UpstreamError(source, 'parse');
  return mc;
}

function toShow(item) {
  const ratingKey = String(item.ratingKey ?? '');
  if (!DIGITS.test(ratingKey) || typeof item.title !== 'string' || !item.title.trim()) return null;
  const year = Number(item.year);
  return {
    ratingKey,
    title: item.title.trim().slice(0, 300),
    year: Number.isInteger(year) && year > 1800 && year < 2200 ? year : null,
    guid: typeof item.guid === 'string' ? item.guid.slice(0, 300) : null,
    ...parseExternalIds(item),
  };
}

/**
 * @param {object} config geladene Konfiguration (plexUrl, plexToken, plexConfigured)
 * @param {{fetchImpl?: Function, sleep?: Function, pageSize?: number}} [deps]
 */
export function createPlex(config, deps = {}) {
  const pageSize = deps.pageSize ?? 100;
  const client = config.plexConfigured
    ? createClient({
      source: 'Plex',
      baseUrl: config.plexUrl,
      headers: {
        'X-Plex-Token': config.plexToken,
        'X-Plex-Client-Identifier': PLEX_CLIENT_ID,
        'X-Plex-Product': 'Serien-Push',
        Accept: 'application/json',
      },
      ...deps,
    })
    : null;

  const need = () => {
    if (!client) throw new UpstreamError('Plex', 'not_configured');
    return client;
  };

  return {
    configured: Boolean(client),

    /** @returns {Promise<{machineIdentifier: string|null, version: string|null}>} */
    async identity() {
      const mc = container((await need().getJson('/identity')).data, 'Plex');
      return { machineIdentifier: mc.machineIdentifier ?? null, version: mc.version ?? null };
    },

    /** Einzelabruf (hat Guid[] immer). */
    async getShow(ratingKey) {
      if (!DIGITS.test(String(ratingKey))) throw new TypeError('ratingKey ungueltig');
      const mc = container((await need().getJson(`/library/metadata/${ratingKey}`)).data, 'Plex');
      const item = Array.isArray(mc.Metadata) ? mc.Metadata[0] : null;
      return item ? toShow(item) : null;
    },

    /**
     * Alle Serien aller Show-Bibliotheken. Fehlt Guid[] (alter Agent), wird per Einzelabruf nachgeladen.
     * Scheitert ein Abschnitt, scheitert der ganze Aufruf (kein halbes Bild).
     */
    async listShows() {
      const c = need();
      const sections = container((await c.getJson('/library/sections')).data, 'Plex').Directory ?? [];
      const byKey = new Map();
      for (const section of sections) {
        if (section?.type !== 'show' || !DIGITS.test(String(section.key))) continue;
        for (let start = 0, pages = 0; pages < 200; pages += 1) {
          const { data } = await c.getJson(
            `/library/sections/${section.key}/all?type=2&includeGuids=1`,
            { headers: { 'X-Plex-Container-Start': String(start), 'X-Plex-Container-Size': String(pageSize) } },
          );
          const mc = container(data, 'Plex');
          const items = Array.isArray(mc.Metadata) ? mc.Metadata : [];
          for (const item of items) {
            const show = toShow(item);
            if (show && !byKey.has(show.ratingKey)) byKey.set(show.ratingKey, show);
          }
          start += items.length;
          const total = Number.isInteger(mc.totalSize) ? mc.totalSize : null;
          if (items.length === 0 || (total !== null ? start >= total : items.length < pageSize)) break;
        }
      }
      for (const show of byKey.values()) {
        if (show.tvdbId || show.imdbId || show.tmdbId) continue;
        try {
          const detail = await this.getShow(show.ratingKey);
          if (detail) Object.assign(show, { tvdbId: detail.tvdbId, imdbId: detail.imdbId, tmdbId: detail.tmdbId });
        } catch (err) {
          if (!(err instanceof UpstreamError) || err.kind === 'auth') throw err;
          log.warn('Plex-Einzelabruf fehlgeschlagen', { ratingKey: show.ratingKey, kind: err.kind });
        }
      }
      return [...byKey.values()];
    },
  };
}
