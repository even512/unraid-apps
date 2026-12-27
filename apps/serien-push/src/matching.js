// Zuordnung Plex-Serie / TMDB-Treffer -> TVmaze, deutsche Anreicherung aus TMDB.
import { UpstreamError } from './net.js';
import { log } from './log.js';
import { saveEnrichment } from './shows.js';

/** Titel vergleichbar machen: ohne Akzente, Satzzeichen, Jahr in Klammern; klein. */
export function normalizeTitle(title) {
  return String(title ?? '')
    .replace(/\(\s*\d{4}\s*\)/g, ' ')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

async function lookupByIds(tvmaze, { tvdbId, imdbId }, tried, opts) {
  if (tvdbId && !tried.has(`tvdb:${tvdbId}`)) {
    tried.add(`tvdb:${tvdbId}`);
    const tv = await tvmaze.lookup({ thetvdb: tvdbId }, opts);
    if (tv) return { tv, how: 'tvdb' };
  }
  if (imdbId && !tried.has(`imdb:${imdbId}`)) {
    tried.add(`imdb:${imdbId}`);
    const tv = await tvmaze.lookup({ imdb: imdbId }, opts);
    if (tv) return { tv, how: 'imdb' };
  }
  return null;
}

/**
 * Plex-Serie -> TVmaze: tvdb, imdb, (TMDB-ID ueber external_ids), zuletzt Titelsuche mit Jahr,
 * nur bei genau einem passenden Treffer. UpstreamError wird nicht abgefangen (Aufrufer entscheidet).
 * @param {{title: string, year?: number|null, tvdbId?: number|null, imdbId?: string|null, tmdbId?: number|null}} plexShow
 * @returns {Promise<{tv: object|null, how: string|null}>}
 */
export async function matchPlexShow(plexShow, { tvmaze, tmdb }) {
  const tried = new Set();
  const direct = await lookupByIds(tvmaze, plexShow, tried);
  if (direct) return direct;

  if (plexShow.tmdbId && tmdb?.configured) {
    // TMDB ist optional: ein TMDB-Fehler darf die Zuordnung nicht verhindern (weiter mit Titelsuche)
    let ext = null;
    try {
      ext = await tmdb.externalIds(plexShow.tmdbId);
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      log.warn('TMDB-Zuordnung uebersprungen', { kind: err.kind });
    }
    if (ext) {
      const viaTmdb = await lookupByIds(tvmaze, ext, tried);
      if (viaTmdb) return { tv: viaTmdb.tv, how: 'tmdb' };
    }
  }

  const wanted = normalizeTitle(plexShow.title);
  if (wanted) {
    const results = await tvmaze.search(plexShow.title);
    const same = results.map((r) => r.show).filter((s) => normalizeTitle(s.title) === wanted);
    const year = plexShow.year ?? null;
    const fitting = same.filter((s) => {
      if (!year || !s.premiered) return true;
      return Math.abs(Number(s.premiered.slice(0, 4)) - year) <= 1;
    });
    if (fitting.length === 1) return { tv: fitting[0], how: 'search' };
  }
  return { tv: null, how: null };
}

/**
 * TMDB-Treffer (z. B. aus der Suche) -> TVmaze ueber external_ids.
 * `interactive`: Aufruf aus einer Nutzeranfrage (begrenzte TVmaze-Warteschlange).
 * @returns {Promise<object|null>}
 */
export async function matchTmdbResult(tmdbId, { tmdb, tvmaze }, { interactive = false } = {}) {
  if (!tmdb?.configured) return null;
  const ext = await tmdb.externalIds(tmdbId);
  if (!ext) return null;
  return (await lookupByIds(tvmaze, ext, new Set(), { interactive }))?.tv ?? null;
}

/**
 * Deutsche Texte und Genres aus TMDB holen und speichern. Ohne TMDB oder ohne Treffer: false (kein Fehler).
 * Ohne Treffer gilt die Serie als geprueft (genres_de = '[]'), damit sie nicht bei jedem Abruf erneut gesucht wird.
 * Upstream-Fehler werden geloggt und ergeben false (die Anzeige faellt auf TVmaze zurueck).
 */
export async function enrichGerman(db, show, { tmdb }) {
  if (!tmdb?.configured) return false;
  try {
    let tmdbId = show.tmdb_id ?? show.tmdbId ?? null;
    const tvdbId = show.tvdb_id ?? show.tvdbId ?? null;
    const imdbId = show.imdb_id ?? show.imdbId ?? null;
    if (!tmdbId && tvdbId) tmdbId = (await tmdb.find({ tvdb: tvdbId }))[0]?.tmdbId ?? null;
    if (!tmdbId && imdbId) tmdbId = (await tmdb.find({ imdb: imdbId }))[0]?.tmdbId ?? null;
    const checked = () => db.run("UPDATE shows SET genres_de = '[]' WHERE id = ? AND genres_de IS NULL", show.id);
    if (!tmdbId) {
      checked();
      return false;
    }
    const d = await tmdb.details(tmdbId, 'de-DE');
    if (!d) {
      checked();
      return false;
    }
    saveEnrichment(db, show.id, { tmdbId, title: d.title, overview: d.overview, posterUrl: d.posterUrl, genres: d.genres ?? [] });
    return true;
  } catch (err) {
    if (!(err instanceof UpstreamError)) throw err;
    log.warn('TMDB-Anreicherung fehlgeschlagen', { showId: show.id, kind: err.kind });
    return false;
  }
}
