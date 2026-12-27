// Plex-Abgleich: Serien uebernehmen, TVmaze zuordnen, neu aufgetauchte melden.
// Wird in Schritt 5 von jobs.js aufgerufen. Keine Ereigniserkennung.
import { createPlex } from './plex.js';
import { createTvmaze } from './tvmaze.js';
import { createTmdb } from './tmdb.js';
import { createPlexHome } from './plex-home.js';
import { UpstreamError } from './net.js';
import { log } from './log.js';
import { upsertPlexShows, showsToMatch, applyMatch, markUnmatched } from './shows.js';
import { matchPlexShow, enrichGerman } from './matching.js';

const nowSec = () => Math.floor(Date.now() / 1000);

// Fehlerarten, bei denen TVmaze insgesamt nicht antwortet: Zuordnung abbrechen statt Serie fuer Serie scheitern
const OUTAGE_KINDS = new Set(['network', 'timeout', 'server', 'rate_limited', 'auth']);

/**
 * Quellen aus der Konfiguration bauen (Tests koennen fetchImpl/sleep/minIntervalMs durchreichen).
 * plexHome haelt die Token-Map der Plex-Profile: dasselbe Objekt muss an Routen und Jobs gehen.
 */
export function createSources(config, deps = {}) {
  return {
    plex: createPlex(config, deps.plex ?? deps),
    tvmaze: createTvmaze(config, deps.tvmaze ?? deps),
    tmdb: createTmdb(config, deps.tmdb ?? deps),
    plexHome: createPlexHome(config, deps.plexHome ?? deps),
  };
}

/**
 * @param {object} db
 * @param {{plex: object, tvmaze: object, tmdb: object}} sources
 * @param {{now?: number, maxMatches?: number}} [opts]
 * @returns {Promise<{skipped?: string, listed: number, appeared: object[], newlyMatched: object[], removed: number[], matched: number, unmatched: number, pending: number, matchError: string|null}>}
 *   appeared: neu in Plex aufgetaucht, mit finaler showId/tvmazeId (nach der Zuordnung)
 * Plex-Fehler (UpstreamError) werden nach oben gereicht; TVmaze-Fehler beim Zuordnen beenden nur die Zuordnung.
 */
export async function syncPlex(db, sources, { now = nowSec(), maxMatches = 40 } = {}) {
  const { plex, tvmaze, tmdb } = sources;
  if (!plex.configured) {
    return { skipped: 'not_configured', listed: 0, appeared: [], newlyMatched: [], removed: [], matched: 0, unmatched: 0, pending: 0, matchError: null };
  }
  const listed = await plex.listShows();
  const { appeared: appearedKeys, removed } = upsertPlexShows(db, listed);

  let matched = 0;
  let unmatched = 0;
  let matchError = null;
  const newlyMatched = [];
  for (const row of showsToMatch(db, now, maxMatches)) {
    let result;
    try {
      result = await matchPlexShow(row, { tvmaze, tmdb });
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      if (OUTAGE_KINDS.has(err.kind)) {
        // TVmaze insgesamt nicht erreichbar/gedrosselt: Rest im naechsten Lauf
        matchError = err.message;
        log.warn('Zuordnung abgebrochen', { kind: err.kind });
        break;
      }
      // serienbezogener Fehler: diese Serie erst spaeter wieder versuchen, die uebrigen laufen weiter
      log.warn('Zuordnung fuer eine Serie fehlgeschlagen', { showId: row.id, kind: err.kind });
      markUnmatched(db, row.id, now);
      unmatched += 1;
      continue;
    }
    if (!result.tv) {
      markUnmatched(db, row.id, now);
      unmatched += 1;
      continue;
    }
    const applied = applyMatch(db, row.id, result.tv, now);
    if (applied.duplicate) {
      unmatched += 1;
      continue;
    }
    matched += 1;
    const merged = db.get('SELECT * FROM shows WHERE id = ?', applied.showId);
    await enrichGerman(db, merged, { tmdb });
    if (merged.in_plex === 1) {
      newlyMatched.push({ showId: merged.id, tvmazeId: result.tv.tvmazeId, ratingKey: merged.plex_rating_key, title: merged.title });
    }
  }

  const appeared = appearedKeys.map((ratingKey) => {
    const s = db.get('SELECT id, tvmaze_id, title, match_state FROM shows WHERE plex_rating_key = ?', ratingKey);
    return s ? { ratingKey, showId: s.id, tvmazeId: s.tvmaze_id, title: s.title, matchState: s.match_state } : null;
  }).filter(Boolean);
  const pending = db.get(
    "SELECT COUNT(*) AS n FROM shows WHERE plex_rating_key IS NOT NULL AND tvmaze_id IS NULL AND match_state = 'pending'",
  ).n;
  return { listed: listed.length, appeared, newlyMatched, removed, matched, unmatched, pending, matchError };
}
