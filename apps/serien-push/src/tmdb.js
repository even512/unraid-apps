// TMDB (optional): deutsche Titel/Beschreibung/Poster und Verknuepfung ueber external_ids.
// Ohne TMDB_TOKEN liefern alle Funktionen null bzw. [] (kein Fehler).
import { createClient, UpstreamError } from './net.js';

const LANG = /^[a-z]{2}-[A-Z]{2}$/;
const POSTER = /^\/[A-Za-z0-9._-]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function normalize(r) {
  if (!Number.isInteger(r?.id) || r.id < 1) return null;
  const firstAirDate = DATE.test(r.first_air_date ?? '') ? r.first_air_date : null;
  return {
    tmdbId: r.id,
    title: str(r.name, 300),
    originalTitle: str(r.original_name, 300),
    overview: str(r.overview, 2000), // leer = keine Uebersetzung vorhanden
    firstAirDate,
    year: firstAirDate ? Number(firstAirDate.slice(0, 4)) : null,
    posterUrl: typeof r.poster_path === 'string' && POSTER.test(r.poster_path)
      ? `https://image.tmdb.org/t/p/w342${r.poster_path}` : null,
    status: str(r.status, 40),
    originCountry: Array.isArray(r.origin_country) ? r.origin_country.filter((c) => typeof c === 'string').slice(0, 5) : [],
    // nur in details() gefuellt (Suche liefert genre_ids); Namen in der angefragten Sprache
    genres: Array.isArray(r.genres)
      ? [...new Set(r.genres.map((g) => str(g?.name, 40)).filter(Boolean))].slice(0, 10)
      : [],
  };
}

function lang(value) {
  if (!LANG.test(value)) throw new TypeError('Sprache ungueltig (z. B. de-DE)');
  return value;
}

const intId = (id) => {
  if (!Number.isInteger(id) || id < 1) throw new TypeError('TMDB-ID ungueltig');
  return id;
};

/**
 * @param {object} config tmdbUrl, tmdbToken, tmdbConfigured
 * @param {{fetchImpl?: Function, sleep?: Function}} [deps]
 */
export function createTmdb(config, deps = {}) {
  const client = config.tmdbConfigured
    ? createClient({
      source: 'TMDB',
      baseUrl: config.tmdbUrl,
      headers: { Authorization: `Bearer ${config.tmdbToken}`, Accept: 'application/json' },
      ...deps,
    })
    : null;

  return {
    configured: Boolean(client),

    /** @returns {Promise<object[]>} */
    async search(q, language = 'de-DE') {
      if (!client) return [];
      const text = typeof q === 'string' ? q.trim().slice(0, 100) : '';
      if (!text) return [];
      const { data } = await client.getJson(`/search/tv?query=${encodeURIComponent(text)}&language=${lang(language)}&include_adult=false`);
      if (!Array.isArray(data?.results)) throw new UpstreamError('TMDB', 'parse');
      return data.results.map(normalize).filter(Boolean);
    },

    /** @returns {Promise<object|null>} */
    async details(id, language = 'de-DE') {
      if (!client) return null;
      const { data } = await client.getJson(`/tv/${intId(id)}?language=${lang(language)}`, { okStatuses: [404] });
      return data ? normalize(data) : null;
    },

    /** @returns {Promise<{tvdbId: number|null, imdbId: string|null}|null>} */
    async externalIds(id) {
      if (!client) return null;
      const { data } = await client.getJson(`/tv/${intId(id)}/external_ids`, { okStatuses: [404] });
      if (!data) return null;
      return {
        tvdbId: Number.isInteger(data.tvdb_id) && data.tvdb_id > 0 ? data.tvdb_id : null,
        imdbId: typeof data.imdb_id === 'string' && /^tt\d{5,10}$/.test(data.imdb_id) ? data.imdb_id : null,
      };
    },

    /** @param {{tvdb?: number, imdb?: string}} ids @returns {Promise<object[]>} */
    async find(ids, language = 'de-DE') {
      if (!client) return [];
      let path;
      if (ids?.tvdb !== undefined && /^\d{1,10}$/.test(String(ids.tvdb))) path = `/find/${ids.tvdb}?external_source=tvdb_id`;
      else if (typeof ids?.imdb === 'string' && /^tt\d{5,10}$/.test(ids.imdb)) path = `/find/${ids.imdb}?external_source=imdb_id`;
      else throw new TypeError('find braucht tvdb oder imdb');
      const { data } = await client.getJson(`${path}&language=${lang(language)}`);
      if (!Array.isArray(data?.tv_results)) throw new UpstreamError('TMDB', 'parse');
      return data.tv_results.map(normalize).filter(Boolean);
    },
  };
}
