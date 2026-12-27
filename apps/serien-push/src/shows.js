// Datenhaltung fuer Serien, Staffeln und Folgen. Reine Speicherung, KEINE Ereigniserkennung.
import { log } from './log.js';

const nowSec = () => Math.floor(Date.now() / 1000);

const normTitle = (t) => String(t ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const bothSet = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined;

/**
 * Ist die Plex-Serie `p` dieselbe Serie wie die DB-Zeile `row`? Bewusst vorsichtig: nur ein klarer Widerspruch
 * macht sie zu einer anderen Serie; Titelaenderungen und erstmals ergaenzte IDs sind kein Wechsel.
 *  1. gleiche plex_guid -> dieselbe Serie (auch wenn TVmaze/Plex-IDs auseinanderlaufen)
 *  2. widersprechende tvdb-/imdb-/tmdb-ID -> andere Serie
 *  3. uebereinstimmende ID -> dieselbe Serie
 *  4. ohne vergleichbare IDs: andere plex_guid UND anderer Titel bzw. anderes Jahr -> andere Serie
 */
function sameShow(row, p) {
  if (bothSet(row.plex_guid, p.guid) && row.plex_guid === p.guid) return true;
  const pairs = [[row.tvdb_id, p.tvdbId], [row.imdb_id, p.imdbId], [row.tmdb_id, p.tmdbId]].filter(([a, b]) => bothSet(a, b));
  if (pairs.some(([a, b]) => a !== b)) return false;
  if (pairs.length > 0) return true;
  if (bothSet(row.plex_guid, p.guid) && row.plex_guid !== p.guid) {
    const titleDiffers = normTitle(row.title) !== normTitle(p.title);
    const yearDiffers = bothSet(row.plex_year, p.year) && row.plex_year !== p.year;
    return !(titleDiffers || yearDiffers);
  }
  return true;
}

/**
 * Plex-Serien uebernehmen/aktualisieren (eine Transaktion, zwei Durchgaenge).
 * 1. Loesen: Zeilen, deren ratingKey in Plex fehlt oder jetzt zu einer anderen Serie gehoert (siehe sameShow),
 *    verlieren den ratingKey. Damit uebernimmt ein neu vergebener Key (Bibliothek neu aufgebaut, Zuordnung
 *    in Plex korrigiert, Keys vertauscht) nie still Titel/IDs einer fremden Serie.
 * 2. Zuordnen: bekannte ratingKeys aktualisieren ihre Zeile; neue Keys haengen sich an eine Zeile ohne Plex-Bezug
 *    (gleiche tvdb/imdb/tmdb/plex_guid, z. B. aus einer Anfrage oder eben geloest) oder legen eine neue an.
 *    So behaelt dieselbe Serie unter neuem Key ihre Zeile samt Watchlist und Ereignissen.
 * @returns {{appeared: string[], removed: number[]}} neue ratingKeys (nicht: nur umgezogene Serien) /
 *   Show-IDs, die am Ende wirklich nicht mehr in Plex sind
 */
export function upsertPlexShows(db, plexShows) {
  // Leere Plex-Liste bei vorhandenen Serien ist fast sicher ein Fehler (Bibliothek offline/neu scannen):
  // nichts als "verschwunden" markieren, sonst gingen alle Serien auf in_plex = 0
  if (plexShows.length === 0) {
    const existing = db.get('SELECT COUNT(*) AS n FROM shows WHERE plex_rating_key IS NOT NULL').n;
    if (existing > 0) {
      log.warn('Plex liefert keine Serien, vorhandene bleiben unveraendert', { vorhanden: existing });
      return { appeared: [], removed: [] };
    }
  }
  return db.transaction((d) => {
    const byKey = new Map();
    for (const p of plexShows) if (!byKey.has(p.ratingKey)) byKey.set(p.ratingKey, p);

    // Durchgang 1: loesen
    const detached = new Map(); // show id -> war vorher in Plex
    for (const r of d.all('SELECT * FROM shows WHERE plex_rating_key IS NOT NULL')) {
      const p = byKey.get(r.plex_rating_key);
      if (p && sameShow(r, p)) continue;
      detached.set(r.id, r.in_plex === 1);
      d.run('UPDATE shows SET plex_rating_key = NULL, in_plex = 0 WHERE id = ?', r.id);
    }

    // Durchgang 2: zuordnen
    const appeared = [];
    for (const p of byKey.values()) {
      const row = d.get('SELECT id FROM shows WHERE plex_rating_key = ?', p.ratingKey);
      if (row) {
        d.run(
          `UPDATE shows SET title = ?, plex_guid = ?, plex_year = ?, in_plex = 1,
             tvdb_id = COALESCE(?, tvdb_id), imdb_id = COALESCE(?, imdb_id), tmdb_id = COALESCE(?, tmdb_id)
           WHERE id = ?`,
          p.title, p.guid, p.year, p.tvdbId, p.imdbId, p.tmdbId, row.id,
        );
        continue;
      }
      const known = d.all(
        `SELECT * FROM shows WHERE plex_rating_key IS NULL
           AND ((?1 IS NOT NULL AND tvdb_id = ?1) OR (?2 IS NOT NULL AND imdb_id = ?2)
             OR (?3 IS NOT NULL AND tmdb_id = ?3) OR (?4 IS NOT NULL AND plex_guid = ?4))
         ORDER BY (?4 IS NOT NULL AND plex_guid = ?4) DESC, id`,
        p.tvdbId, p.imdbId, p.tmdbId, p.guid,
      ).find((c) => sameShow(c, p));
      if (known) {
        // nur umgezogen (war vorher schon in Plex): keine "neu in Plex"-Meldung
        if (detached.get(known.id) !== true) appeared.push(p.ratingKey);
        d.run(
          `UPDATE shows SET plex_rating_key = ?, plex_guid = ?, plex_year = ?, title = ?, in_plex = 1,
             tvdb_id = COALESCE(?, tvdb_id), imdb_id = COALESCE(?, imdb_id), tmdb_id = COALESCE(?, tmdb_id)
           WHERE id = ?`,
          p.ratingKey, p.guid, p.year, p.title, p.tvdbId, p.imdbId, p.tmdbId, known.id,
        );
      } else {
        appeared.push(p.ratingKey);
        d.run(
          `INSERT INTO shows (plex_rating_key, plex_guid, plex_year, title, in_plex, tvdb_id, imdb_id, tmdb_id)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
          p.ratingKey, p.guid, p.year, p.title, p.tvdbId, p.imdbId, p.tmdbId,
        );
      }
    }

    // Verschwunden ist nur, was nach beiden Durchgaengen keinen Plex-Bezug mehr hat
    const removed = [...detached.keys()].filter((id) => d.get('SELECT plex_rating_key FROM shows WHERE id = ?', id)?.plex_rating_key == null);
    return { appeared, removed };
  });
}

/** Plex-Serien, die noch einer TVmaze-Serie zugeordnet werden muessen (unzugeordnete nach `retryAfterSeconds` erneut). */
export function showsToMatch(db, now = nowSec(), limit = 40, retryAfterSeconds = 24 * 3600) {
  return db.all(
    `SELECT id, title, plex_year AS year, tvdb_id AS tvdbId, imdb_id AS imdbId, tmdb_id AS tmdbId, plex_rating_key AS ratingKey
       FROM shows
      WHERE plex_rating_key IS NOT NULL AND tvmaze_id IS NULL
        AND (match_state = 'pending' OR (match_state = 'unmatched' AND COALESCE(match_checked_at, 0) < ?))
      ORDER BY match_state = 'pending' DESC, id LIMIT ?`,
    now - retryAfterSeconds, limit,
  );
}

export function markUnmatched(db, showId, now = nowSec()) {
  db.run("UPDATE shows SET match_state = 'unmatched', match_checked_at = ? WHERE id = ?", now, showId);
}

/**
 * Zuordnung speichern. Existiert die TVmaze-Serie schon als eigene Zeile (z. B. aus einer Anfrage),
 * wird der Plex-Bezug dorthin uebernommen und die leere Plex-Zeile entfernt.
 * @returns {{showId: number, merged: boolean, duplicate: boolean}}
 */
export function applyMatch(db, showId, tv, now = nowSec()) {
  return db.transaction((d) => {
    const self = d.get('SELECT * FROM shows WHERE id = ?', showId);
    const other = d.get('SELECT * FROM shows WHERE tvmaze_id = ? AND id != ?', tv.tvmazeId, showId);
    if (other) {
      if (other.plex_rating_key && self.plex_rating_key) {
        // zweiter Plex-Eintrag derselben Serie (z. B. in zwei Bibliotheken): bleibt unzugeordnet
        markUnmatched(d, showId, now);
        return { showId, merged: false, duplicate: true };
      }
      // Alles, was an der Plex-Zeile haengt, auf die behaltene Zeile umhaengen, bevor sie geloescht wird
      d.run(
        `INSERT OR IGNORE INTO watchlist (show_id, added_by, added_at)
         SELECT ?, added_by, added_at FROM watchlist WHERE show_id = ?`,
        other.id, showId,
      );
      d.run('DELETE FROM watchlist WHERE show_id = ?', showId);
      d.run('UPDATE events SET show_id = ? WHERE show_id = ?', other.id, showId);
      d.run('UPDATE requests SET show_id = ? WHERE show_id = ?', other.id, showId);
      d.run('UPDATE seasons SET show_id = ? WHERE show_id = ? AND number NOT IN (SELECT number FROM seasons WHERE show_id = ?)', other.id, showId, other.id);
      d.run('UPDATE episodes SET show_id = ? WHERE show_id = ?', other.id, showId);
      d.run('UPDATE shows SET plex_rating_key = NULL WHERE id = ?', showId);
      d.run(
        `UPDATE shows SET plex_rating_key = ?, plex_guid = ?, plex_year = ?, title = ?, in_plex = 1,
           tmdb_id = COALESCE(?, tmdb_id), match_state = 'matched', match_checked_at = ? WHERE id = ?`,
        self.plex_rating_key, self.plex_guid, self.plex_year, self.title, self.tmdb_id, now, other.id,
      );
      d.run('DELETE FROM shows WHERE id = ?', showId);
      return { showId: other.id, merged: true, duplicate: false };
    }
    d.run(
      `UPDATE shows SET tvmaze_id = ?, match_state = 'matched', match_checked_at = ?,
         summary = COALESCE(?, summary), premiered = COALESCE(?, premiered), status = COALESCE(?, status),
         language = COALESCE(?, language), network = COALESCE(?, network), poster_url = COALESCE(?, poster_url),
         tvdb_id = COALESCE(?, tvdb_id), imdb_id = COALESCE(?, imdb_id), genres = COALESCE(?, genres)
       WHERE id = ?`,
      tv.tvmazeId, now, tv.summary, tv.premiered, tv.status, tv.language, tv.network, tv.posterUrl,
      tv.tvdbId, tv.imdbId, tv.genres?.length ? JSON.stringify(tv.genres) : null, showId,
    );
    return { showId, merged: false, duplicate: false };
  });
}

/**
 * Deutsche Anreicherung speichern (leere Werte bleiben NULL; Anzeige faellt dann auf TVmaze zurueck).
 * genres: deutsche Genre-Liste (auch leer = "von TMDB geprueft"); undefined laesst genres_de unveraendert.
 */
export function saveEnrichment(db, showId, { tmdbId, title, overview, posterUrl, genres }) {
  db.run(
    `UPDATE shows SET tmdb_id = ?, title_de = ?, summary_de = ?, poster_url_de = ?,
       genres_de = COALESCE(?, genres_de) WHERE id = ?`,
    tmdbId, title ?? null, overview ?? null, posterUrl ?? null,
    Array.isArray(genres) ? JSON.stringify(genres) : null, showId,
  );
}

/**
 * Serie samt Staffeln und Folgen aus normalisierten TVmaze-Daten speichern (idempotent).
 * Plex-Serien behalten den Plex-Titel. Nicht mehr gelieferte Folgen/Staffeln werden entfernt.
 * release_at wird bei geaenderten Zeitangaben auf NULL gesetzt (Berechnung: Erkennung, Schritt 5).
 * @param {{show: object, seasons: object[], episodes: object[]}} data
 */
export function storeShowFull(db, data, { now = nowSec() } = {}) {
  const { show, seasons, episodes } = data;
  return db.transaction((d) => {
    const existing = d.get('SELECT id FROM shows WHERE tvmaze_id = ?', show.tvmazeId);
    let showId;
    if (existing) {
      showId = existing.id;
      d.run(
        `UPDATE shows SET title = CASE WHEN plex_rating_key IS NOT NULL THEN title ELSE ? END,
           summary = ?, premiered = ?, status = ?, language = ?, network = ?, poster_url = ?,
           tvdb_id = COALESCE(?, tvdb_id), imdb_id = COALESCE(?, imdb_id), genres = ?,
           tvmaze_updated = ?, fetched_at = ?, match_state = 'matched', updated_at = ?
         WHERE id = ?`,
        show.title, show.summary, show.premiered, show.status, show.language, show.network, show.posterUrl,
        show.tvdbId, show.imdbId, JSON.stringify(show.genres ?? []), show.updated, now, now, showId,
      );
    } else {
      showId = d.get(
        `INSERT INTO shows (tvmaze_id, title, summary, premiered, status, language, network, poster_url,
           tvdb_id, imdb_id, genres, tvmaze_updated, fetched_at, match_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'matched') RETURNING id`,
        show.tvmazeId, show.title, show.summary, show.premiered, show.status, show.language, show.network,
        show.posterUrl, show.tvdbId, show.imdbId, JSON.stringify(show.genres ?? []), show.updated, now,
      ).id;
    }

    const stats = { showId, created: !existing, seasons: { inserted: 0, updated: 0, removed: 0 }, episodes: { inserted: 0, updated: 0, removed: 0 } };

    const oldSeasons = new Set(d.all('SELECT number FROM seasons WHERE show_id = ?', showId).map((r) => r.number));
    const newSeasons = new Set();
    for (const s of seasons) {
      if (newSeasons.has(s.number)) continue;
      newSeasons.add(s.number);
      d.run(
        `INSERT INTO seasons (show_id, number, tvmaze_season_id, premiere_date, end_date, episode_order)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(show_id, number) DO UPDATE SET tvmaze_season_id = excluded.tvmaze_season_id,
           premiere_date = excluded.premiere_date, end_date = excluded.end_date, episode_order = excluded.episode_order`,
        showId, s.number, s.tvmazeSeasonId, s.premiereDate, s.endDate, s.episodeOrder,
      );
      stats.seasons[oldSeasons.has(s.number) ? 'updated' : 'inserted'] += 1;
    }
    for (const n of oldSeasons) {
      if (!newSeasons.has(n)) {
        d.run('DELETE FROM seasons WHERE show_id = ? AND number = ?', showId, n);
        stats.seasons.removed += 1;
      }
    }

    const oldEps = new Set(d.all('SELECT tvmaze_id FROM episodes WHERE show_id = ?', showId).map((r) => r.tvmaze_id));
    const newEps = new Set();
    for (const e of episodes) {
      if (newEps.has(e.tvmazeId)) continue;
      newEps.add(e.tvmazeId);
      d.run(
        `INSERT INTO episodes (show_id, tvmaze_id, season, number, name, type, airdate, airtime, airstamp, runtime, image_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tvmaze_id) DO UPDATE SET show_id = excluded.show_id, season = excluded.season,
           number = excluded.number, name = excluded.name, type = excluded.type, runtime = excluded.runtime,
           image_url = excluded.image_url,
           release_at = CASE WHEN episodes.airdate IS excluded.airdate AND episodes.airtime = excluded.airtime
                              AND episodes.airstamp IS excluded.airstamp THEN episodes.release_at ELSE NULL END,
           airdate = excluded.airdate, airtime = excluded.airtime, airstamp = excluded.airstamp`,
        showId, e.tvmazeId, e.season, e.number, e.name, e.type, e.airdate, e.airtime, e.airstamp, e.runtime, e.imageUrl,
      );
      stats.episodes[oldEps.has(e.tvmazeId) ? 'updated' : 'inserted'] += 1;
    }
    for (const id of oldEps) {
      if (!newEps.has(id)) {
        d.run('DELETE FROM episodes WHERE tvmaze_id = ?', id);
        stats.episodes.removed += 1;
      }
    }
    return stats;
  });
}
