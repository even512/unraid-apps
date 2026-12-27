// Gemeinsame Watchlist des Haushalts: hinzufuegen, entfernen, Kacheln, Plex-Auswahl.
import { UserError } from './users.js';
import { localDate } from './detect.js';

const nowSec = () => Math.floor(Date.now() / 1000);

/** TVmaze-Status -> deutscher Anzeigetext (Kacheln, Detailseite). */
export const STATUS_DE = Object.freeze({
  Running: 'Läuft',
  Ended: 'Beendet',
  'To Be Determined': 'Ungewiss',
  'In Development': 'In Entwicklung',
});

/**
 * Serie auf die Watchlist setzen. Nur zugeordnete Serien, die in Plex sind.
 * Neu hinzugefuegt: baseline_done = 0, der naechste Abruf ist eine stille Grundaufnahme.
 * @returns {{added: boolean, showId: number}}
 */
export function addToWatchlist(db, showId, userId, now = nowSec()) {
  return db.transaction((d) => {
    const show = d.get('SELECT id, tvmaze_id, in_plex FROM shows WHERE id = ?', showId);
    if (!show) throw new UserError('NOT_FOUND', 'Diese Serie gibt es nicht.');
    if (show.in_plex !== 1) throw new UserError('NOT_IN_PLEX', 'Diese Serie ist nicht in Plex.');
    if (show.tvmaze_id === null) {
      throw new UserError('NOT_MATCHED', 'Diese Serie konnte noch keinem TVmaze-Eintrag zugeordnet werden.');
    }
    const added = d.run(
      'INSERT OR IGNORE INTO watchlist (show_id, added_by, added_at) VALUES (?, ?, ?)',
      showId, userId, now,
    ).changes === 1;
    if (added) d.run('UPDATE shows SET baseline_done = 0 WHERE id = ?', showId);
    return { added, showId };
  });
}

/** @returns {boolean} true, wenn die Serie auf der Watchlist stand */
export function removeFromWatchlist(db, showId) {
  return db.run('DELETE FROM watchlist WHERE show_id = ?', showId).changes === 1;
}

export function isOnWatchlist(db, showId) {
  return Boolean(db.get('SELECT 1 AS x FROM watchlist WHERE show_id = ?', showId));
}

function episodeView(e) {
  return e ? { id: e.tvmaze_id, season: e.season, number: e.number, name: e.name, airdate: e.airdate, releaseAt: e.release_at } : null;
}

/** Watchlist-Kacheln mit naechster/letzter Folge und naechstem Staffelstart. */
export function listWatchlist(db, { now = nowSec(), tz = 'Europe/Berlin' } = {}) {
  const today = localDate(now, tz);
  const shows = db.all(
    `SELECT s.*, w.added_at, w.added_by FROM watchlist w JOIN shows s ON s.id = w.show_id
      ORDER BY COALESCE(s.title_de, s.title) COLLATE NOCASE, s.id`,
  );
  return shows.map((s) => {
    const next = db.get(
      `SELECT * FROM episodes WHERE show_id = ? AND type IN ('regular', 'significant_special')
         AND ((release_at IS NOT NULL AND release_at > ?) OR (release_at IS NULL AND airdate >= ?))
       ORDER BY airdate, season, number LIMIT 1`,
      s.id, now, today,
    );
    const last = db.get(
      `SELECT * FROM episodes WHERE show_id = ? AND type IN ('regular', 'significant_special')
         AND release_at IS NOT NULL AND release_at <= ?
       ORDER BY release_at DESC, season DESC, number DESC LIMIT 1`,
      s.id, now,
    );
    const nextSeason = db.get(
      `SELECT number, premiere_date FROM seasons WHERE show_id = ?
         AND (premiere_date >= ? OR (premiere_date IS NULL AND number > ?))
       ORDER BY number LIMIT 1`,
      s.id, today, last?.season ?? 0,
    );
    return {
      id: s.id,
      tvmazeId: s.tvmaze_id,
      title: s.title_de ?? s.title,
      originalTitle: s.title,
      posterUrl: s.poster_url_de ?? s.poster_url,
      network: s.network,
      status: s.status,
      statusText: STATUS_DE[s.status] ?? (s.status ?? ''),
      inPlex: s.in_plex === 1,
      loading: s.baseline_done !== 1,
      addedAt: s.added_at,
      nextEpisode: episodeView(next),
      lastEpisode: episodeView(last),
      nextSeason: nextSeason ? { number: nextSeason.number, premiereDate: nextSeason.premiere_date } : null,
    };
  });
}

/** Plex-Serien zur Auswahl, mit Kennzeichen "auf Watchlist" und Zuordnungsstand. */
export function listPlexShows(db) {
  return db.all(
    `SELECT s.id, s.tvmaze_id, s.title, s.title_de, s.plex_year, s.premiered, s.poster_url, s.poster_url_de,
            s.match_state, w.show_id IS NOT NULL AS on_watchlist
       FROM shows s LEFT JOIN watchlist w ON w.show_id = s.id
      WHERE s.in_plex = 1
      ORDER BY COALESCE(s.title_de, s.title) COLLATE NOCASE, s.id`,
  ).map((s) => ({
    id: s.id,
    tvmazeId: s.tvmaze_id,
    title: s.title_de ?? s.title,
    originalTitle: s.title,
    year: s.plex_year ?? (s.premiered ? Number(s.premiered.slice(0, 4)) : null),
    posterUrl: s.poster_url_de ?? s.poster_url,
    matchState: s.match_state,
    selectable: s.tvmaze_id !== null,
    onWatchlist: s.on_watchlist === 1,
  }));
}
