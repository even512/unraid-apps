// Daten der Serien-Detailseite (/serie/:id) und Nachladen der Folgen fuer Serien ausserhalb der Watchlist.
// Nachladen erzeugt nie Ereignisse oder Push-Meldungen (Serien ausserhalb der Watchlist bleiben stumm).
import { STATUS_DE } from './watchlist.js';
import { localDate } from './detect.js';
import { storeQuiet } from './jobs.js';
import { enrichGerman } from './matching.js';
import { watchedEpisodeIds } from './watched.js';
import { UpstreamError } from './net.js';
import { log } from './log.js';

const nowSec = () => Math.floor(Date.now() / 1000);

/** Kleine feste Uebersetzung der TVmaze-Genres (Rueckfall ohne TMDB). Unbekannte bleiben, wie sie sind. */
export const GENRE_DE = Object.freeze({
  Action: 'Action', Adult: 'Erwachsene', Adventure: 'Abenteuer', Anime: 'Anime', Children: 'Kinder',
  Comedy: 'Komödie', Crime: 'Krimi', DIY: 'Heimwerken', Drama: 'Drama', Espionage: 'Spionage', Family: 'Familie',
  Fantasy: 'Fantasy', Food: 'Kochen', History: 'Geschichte', Horror: 'Horror', Legal: 'Justiz', Medical: 'Medizin',
  Music: 'Musik', Mystery: 'Mystery', Nature: 'Natur', Romance: 'Romantik', 'Science-Fiction': 'Science-Fiction',
  Sports: 'Sport', Supernatural: 'Übernatürliches', Thriller: 'Thriller', Travel: 'Reisen', War: 'Krieg',
  Western: 'Western',
});

export const LOAD_FAILED_NOTICE = 'Folgen konnten gerade nicht geladen werden.';

function parseList(text) {
  try {
    const v = JSON.parse(text ?? 'null');
    return Array.isArray(v) ? v.filter((g) => typeof g === 'string' && g) : null;
  } catch {
    return null;
  }
}

/** Genres fuer die Anzeige: deutsch aus TMDB, sonst TVmaze ueber GENRE_DE. */
export function displayGenres(row) {
  const de = parseList(row.genres_de);
  if (de?.length) return de;
  return (parseList(row.genres) ?? []).map((g) => GENRE_DE[g] ?? g);
}

function episodeView(e, seen, now) {
  return {
    id: e.tvmaze_id,
    season: e.season,
    number: e.number,
    name: e.name,
    type: e.type,
    airdate: e.airdate,
    releaseAt: e.release_at, // berechneter Erscheinungszeitpunkt wie bei den Push-Meldungen
    airtimeKnown: Boolean(e.airtime), // false: Uhrzeit ist nur die Standard-Stunde (RELEASE_HOUR)
    upcoming: e.release_at !== null ? e.release_at > now : e.airdate === null,
    watched: seen ? seen.has(e.tvmaze_id) : null, // null = Konto nicht verknuepft
  };
}

/**
 * Alles fuer die Detailseite einer zugeordneten Serie.
 * @param {{userId?: number|null, now?: number, tz?: string}} [opts]
 * @returns {null|{id: number, tvmazeId: number, title: string, originalTitle: string, year: number|null,
 *   network: string|null, status: string|null, statusText: string, ended: boolean, genres: string[],
 *   summary: string, posterUrl: string|null, inPlex: boolean, onWatchlist: boolean, selectable: boolean,
 *   fetchedAt: number|null, linked: boolean, progress: {watched: number, total: number, complete: boolean}|null,
 *   nextEpisode: object|null, openSeason: number|null,
 *   seasons: Array<{number: number, premiereDate: string|null, endDate: string|null, episodeOrder: number|null,
 *     episodes: object[], aired: number, watched: number|null}>}}
 *   null = unbekannt oder nicht zugeordnet (404). Folgen: {id, season, number, name, type, airdate, releaseAt,
 *   airtimeKnown, upcoming, watched}. Specials (Staffel 0) liefert TVmaze nicht mit.
 */
export function getShowDetail(db, showId, { userId = null, now = nowSec(), tz = 'Europe/Berlin' } = {}) {
  const s = db.get(
    `SELECT s.*, w.show_id IS NOT NULL AS on_watchlist FROM shows s
       LEFT JOIN watchlist w ON w.show_id = s.id WHERE s.id = ?`,
    showId,
  );
  if (!s || s.tvmaze_id === null) return null;
  const seen = userId ? watchedEpisodeIds(db, userId, { showId: s.id }) : null;
  const episodes = db.all(
    `SELECT * FROM episodes WHERE show_id = ?
      ORDER BY season, number IS NULL, number, airdate, tvmaze_id`,
    s.id,
  ).map((e) => episodeView(e, seen, now));

  const bySeason = new Map();
  for (const se of db.all('SELECT * FROM seasons WHERE show_id = ? AND number > 0 ORDER BY number', s.id)) {
    bySeason.set(se.number, {
      number: se.number, premiereDate: se.premiere_date, endDate: se.end_date, episodeOrder: se.episode_order, episodes: [],
    });
  }
  for (const e of episodes) {
    if (e.season === 0) continue;
    if (!bySeason.has(e.season)) {
      bySeason.set(e.season, { number: e.season, premiereDate: null, endDate: null, episodeOrder: null, episodes: [] });
    }
    bySeason.get(e.season).episodes.push(e);
  }
  const counted = (e) => e.type === 'regular' && e.number !== null && e.releaseAt !== null && e.releaseAt <= now;
  const seasons = [...bySeason.values()].sort((a, b) => a.number - b.number).map((se) => {
    const aired = se.episodes.filter(counted);
    return { ...se, aired: aired.length, watched: seen ? aired.filter((e) => e.watched).length : null };
  });

  const today = localDate(now, tz);
  // naechste Folge = frueheste kommende (wie die Watchlist-Kachel: nach Datum, dann Staffel/Folge)
  const nextEpisode = episodes
    .filter((e) => ['regular', 'significant_special'].includes(e.type) && e.season > 0
      && ((e.releaseAt !== null && e.releaseAt > now) || (e.releaseAt === null && e.airdate !== null && e.airdate >= today)))
    .sort((a, b) => (a.airdate ?? '').localeCompare(b.airdate ?? '') || a.season - b.season || (a.number ?? 0) - (b.number ?? 0))[0] ?? null;

  let progress = null;
  if (seen) {
    const all = seasons.reduce((acc, se) => ({ watched: acc.watched + se.watched, total: acc.total + se.aired }), { watched: 0, total: 0 });
    progress = { ...all, complete: all.total > 0 && all.watched >= all.total };
  }

  // Offen: erste Staffel mit ungesehener erschienener Folge, sonst die der naechsten Folge, sonst die letzte mit Folgen
  let openSeason = null;
  if (seen) openSeason = seasons.find((se) => se.episodes.some((e) => counted(e) && !e.watched))?.number ?? null;
  openSeason ??= nextEpisode?.season ?? null;
  openSeason ??= [...seasons].reverse().find((se) => se.aired > 0)?.number ?? seasons[0]?.number ?? null;

  const year = s.premiered ? Number(s.premiered.slice(0, 4)) : s.plex_year ?? null;
  return {
    id: s.id,
    tvmazeId: s.tvmaze_id,
    title: s.title_de ?? s.title,
    originalTitle: s.title,
    year: Number.isInteger(year) ? year : null,
    network: s.network,
    status: s.status,
    statusText: STATUS_DE[s.status] ?? (s.status ?? ''),
    ended: s.status === 'Ended',
    genres: displayGenres(s),
    summary: s.summary_de ?? s.summary ?? '',
    posterUrl: s.poster_url_de ?? s.poster_url,
    inPlex: s.in_plex === 1,
    onWatchlist: s.on_watchlist === 1,
    selectable: s.in_plex === 1,
    fetchedAt: s.fetched_at,
    linked: Boolean(seen),
    progress,
    nextEpisode,
    openSeason,
    seasons,
  };
}

/**
 * Nachlader fuer die Detailseite. Nur Serien ausserhalb der Watchlist (die laedt der Job mit Erkennung),
 * nur wenn nie oder vor mehr als `maxAgeSec` geladen. Ein Abruf je Serie gleichzeitig, ueber die
 * TVmaze-Drossel (interaktiv, begrenzte Warteschlange), mit Zeitlimit. Speichern ohne Ereignisse (storeQuiet).
 * Laeuft der Abruf ueber das Zeitlimit, speichert er im Hintergrund trotzdem. Nach einem Fehlversuch (auch 404)
 * wird die Serie `retryAfterSec` lang nicht erneut abgerufen (Hinweis ohne Netz).
 * @param {{db: object, config: object, sources: {tvmaze: object, tmdb?: object}, timeoutMs?: number, maxAgeSec?: number}} deps
 * @returns {{ensureEpisodes(showId: number, opts?: {now?: number}): Promise<{state: 'skipped'|'fresh'|'loaded'|'failed', notice: string|null}>}}
 */
export function createShowLoader({ db, config, sources, timeoutMs = 8000, maxAgeSec = 86400, retryAfterSec = 300 }) {
  const inflight = new Map();
  const failedAt = new Map(); // showId -> Zeitpunkt des letzten Fehlversuchs (404/Fehler); so lange kein neuer Abruf

  async function load(row, now) {
    const full = await sources.tvmaze.getShowFull(row.tvmaze_id, { interactive: true });
    if (!full) {
      log.warn('Serie bei TVmaze nicht (mehr) vorhanden', { showId: row.id, tvmazeId: row.tvmaze_id });
      return false;
    }
    storeQuiet(db, full, { now, releaseHour: config.releaseHour, tz: config.tz });
    const fresh = db.get('SELECT * FROM shows WHERE id = ?', row.id);
    if (fresh && fresh.genres_de === null && sources.tmdb?.configured) await enrichGerman(db, fresh, { tmdb: sources.tmdb });
    return true;
  }

  return {
    async ensureEpisodes(showId, { now = nowSec() } = {}) {
      const row = db.get(
        `SELECT s.id, s.tvmaze_id, s.fetched_at, w.show_id IS NOT NULL AS on_watchlist
           FROM shows s LEFT JOIN watchlist w ON w.show_id = s.id WHERE s.id = ?`,
        showId,
      );
      if (!row || row.tvmaze_id === null || row.on_watchlist === 1) return { state: 'skipped', notice: null };
      if (row.fetched_at !== null && now - row.fetched_at < maxAgeSec) return { state: 'fresh', notice: null };
      const lastFail = failedAt.get(row.id);
      if (lastFail !== undefined && now - lastFail < retryAfterSec) return { state: 'failed', notice: LOAD_FAILED_NOTICE };
      if (failedAt.size > 1000) failedAt.clear(); // Obergrenze fuer den Speicher

      let p = inflight.get(row.id);
      if (!p) {
        p = load(row, now)
          .then((ok) => {
            if (ok) failedAt.delete(row.id);
            else failedAt.set(row.id, now);
            return ok;
          }, (err) => {
            failedAt.set(row.id, now);
            throw err;
          })
          .finally(() => inflight.delete(row.id));
        inflight.set(row.id, p);
      }
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve('timeout'), timeoutMs);
        timer.unref?.();
      });
      try {
        const r = await Promise.race([p, timeout]);
        if (r === 'timeout') return { state: 'failed', notice: LOAD_FAILED_NOTICE };
        return r ? { state: 'loaded', notice: null } : { state: 'failed', notice: LOAD_FAILED_NOTICE };
      } catch (err) {
        if (err instanceof UpstreamError) log.warn('Folgen fuer Detailseite nicht geladen', { showId: row.id, kind: err.kind });
        else log.error('Folgen fuer Detailseite nicht verarbeitet', { showId: row.id, error: err });
        return { state: 'failed', notice: LOAD_FAILED_NOTICE };
      } finally {
        clearTimeout(timer);
        // Ergebnis eines im Hintergrund weiterlaufenden Abrufs nicht als unbehandelt melden
        p.catch(() => {});
      }
    },
  };
}
