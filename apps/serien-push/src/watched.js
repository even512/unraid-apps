// Gesehen-Status je Konto aus Plex (verknuepftes Plex-Home-Profil): Verknuepfung, Abgleich, Auswertung.
// Nur Anzeige: Push und Ereignisse bleiben davon unberuehrt. Tokens kennt nur plex-home.js.
import { UpstreamError } from './net.js';
import { UserError } from './users.js';
import { HOME_USER_ID } from './plex-home.js';
import { log } from './log.js';

const nowSec = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- Verknuepfung

/** Verknuepftes Profil eines Kontos. @returns {{homeUserId: string, title: string}|null} */
export function linkedProfile(db, userId) {
  const r = db.get('SELECT plex_home_user_id, plex_home_title FROM users WHERE id = ?', userId);
  return r?.plex_home_user_id ? { homeUserId: r.plex_home_user_id, title: r.plex_home_title ?? '' } : null;
}

/** Gesehen-Stand und Abgleich-Zeile eines Kontos loeschen. */
function clearState(db, userId) {
  db.run('DELETE FROM watched WHERE user_id = ?', userId);
  db.run('DELETE FROM watched_sync WHERE user_id = ?', userId);
}

/**
 * Konto vom Plex-Profil trennen; loescht den Gesehen-Stand des Kontos und vergisst das Token des Profils.
 * @param {object|null} [plexHome] aus createPlexHome (fuer forget)
 * @returns {boolean} true, wenn das Konto verknuepft war
 */
export function unlinkPlexProfile(db, userId, plexHome = null) {
  const was = db.transaction((d) => {
    const before = linkedProfile(d, userId);
    d.run('UPDATE users SET plex_home_user_id = NULL, plex_home_title = NULL, updated_at = unixepoch() WHERE id = ?', userId);
    clearState(d, userId);
    return before;
  });
  if (was) plexHome?.forget?.(was.homeUserId);
  return Boolean(was);
}

/**
 * Konto mit einem Plex-Home-Profil verknuepfen (oder mit homeUserId leer/null trennen).
 * Prueft das Profil gegen die aktuelle Home-Liste; Profile mit PIN sind nicht waehlbar (ausser dem Admin selbst,
 * der direkt PLEX_TOKEN nutzt). Ein Profilwechsel loescht den alten Gesehen-Stand.
 * Danach sollte der Aufrufer sofort abgleichen: `jobs.syncWatchedNow(userId)` (nicht abwarten).
 * Fuer Seitenaufrufe gebaut: plex.tv mit 5 s Zeitlimit und ohne Wiederholung.
 * @param {object} plexHome aus createPlexHome
 * @param {string|number|null} homeUserId
 * @returns {Promise<{linked: boolean, changed: boolean, title: string|null}>}
 * @throws {UserError} NOT_FOUND (Konto), INVALID (Profil), UNAVAILABLE (Plex nicht eingerichtet), UPSTREAM (plex.tv)
 */
export async function setPlexProfile(db, plexHome, userId, homeUserId) {
  if (!db.get('SELECT 1 AS x FROM users WHERE id = ?', userId)) throw new UserError('NOT_FOUND', 'Dieses Konto gibt es nicht.');
  const raw = homeUserId === null || homeUserId === undefined ? '' : String(homeUserId).trim();
  if (raw === '' || raw === 'none') {
    const changed = unlinkPlexProfile(db, userId, plexHome);
    return { linked: false, changed, title: null };
  }
  if (!HOME_USER_ID.test(raw)) throw new UserError('INVALID', 'Ungültiges Plex-Profil.');
  if (!plexHome?.configured) throw new UserError('UNAVAILABLE', 'Plex ist nicht eingerichtet.');
  let users;
  try {
    users = await plexHome.listHomeUsers({ fresh: true, interactive: true });
  } catch (err) {
    if (!(err instanceof UpstreamError)) throw err;
    throw new UserError('UPSTREAM', 'Plex Home ist gerade nicht erreichbar. Bitte später noch einmal versuchen.');
  }
  const profile = users.find((u) => u.id === raw);
  if (!profile) throw new UserError('INVALID', 'Dieses Plex-Profil gibt es nicht (mehr).');
  if (profile.protected && !profile.admin) throw new UserError('INVALID', 'Plex-Profile mit PIN werden nicht unterstützt.');

  const before = db.transaction((d) => {
    const prev = linkedProfile(d, userId);
    d.run(
      'UPDATE users SET plex_home_user_id = ?, plex_home_title = ?, updated_at = unixepoch() WHERE id = ?',
      profile.id, profile.title, userId,
    );
    if (prev?.homeUserId !== profile.id) clearState(d, userId);
    return prev;
  });
  const changed = before?.homeUserId !== profile.id;
  if (changed && before) plexHome.forget?.(before.homeUserId);
  return { linked: true, changed, title: profile.title };
}

/**
 * Profil-Auswahl fuer die Verwaltung. Rendert auch bei plex.tv-Ausfall (available false + Hinweis).
 * Fuer Seitenaufrufe gebaut: plex.tv mit 5 s Zeitlimit und ohne Wiederholung.
 * @returns {Promise<{available: boolean, reason: 'not_configured'|'error'|null, error: string|null,
 *   profiles: Array<{id: string, title: string, admin: boolean, managed: boolean, protected: boolean,
 *   selectable: boolean, linkedUserIds: number[]}>}>}
 */
export async function listPlexProfiles(db, plexHome) {
  if (!plexHome?.configured) return { available: false, reason: 'not_configured', error: null, profiles: [] };
  let users;
  try {
    users = await plexHome.listHomeUsers({ interactive: true });
  } catch (err) {
    if (!(err instanceof UpstreamError)) throw err;
    log.warn('Plex-Home-Liste nicht abrufbar', { kind: err.kind });
    return { available: false, reason: 'error', error: err.message, profiles: [] };
  }
  const links = new Map();
  for (const r of db.all('SELECT id, plex_home_user_id FROM users WHERE plex_home_user_id IS NOT NULL ORDER BY id')) {
    if (!links.has(r.plex_home_user_id)) links.set(r.plex_home_user_id, []);
    links.get(r.plex_home_user_id).push(r.id);
  }
  return {
    available: true,
    reason: null,
    error: null,
    profiles: users.map((u) => ({
      id: u.id,
      title: u.title,
      admin: u.admin,
      managed: u.restricted,
      protected: u.protected,
      selectable: !u.protected || u.admin,
      linkedUserIds: links.get(u.id) ?? [],
    })),
  };
}

// ---------------------------------------------------------------- Abgleich

/** Echter Zugangsfehler: Plex/plex.tv hat mit 401/403 abgelehnt (nicht: Ausfall, Zeitlimit, kaputte Antwort). */
export function isAccessError(err) {
  return err instanceof UpstreamError && (err.kind === 'auth' || err.kind === 'no_access') && [401, 403].includes(err.status);
}

/** Fehlertext fuer Admin-Status (ohne URL/Token). */
function syncErrorText(title, err) {
  const name = title || 'unbekannt';
  if (!(err instanceof UpstreamError)) return `Plex-Profil ${name}: interner Fehler (Details im Server-Log)`;
  if (isAccessError(err)) return `Plex-Profil ${name}: kein Zugang`;
  if (err.kind === 'pin_required') return `Plex-Profil ${name}: mit PIN, nicht unterstützt`;
  if (err.kind === 'profile_missing') return `Plex-Profil ${name}: nicht mehr in Plex Home`;
  return `Plex-Profil ${name}: ${err.message}`;
}

/**
 * Gesehen-Stand eines Kontos neu holen. Nur ein vollstaendiger Abruf ersetzt den Stand (eine Transaktion);
 * bei Fehler/Teilabruf bleibt der alte Stand, der Fehler steht in watched_sync.
 * @returns {Promise<{ok: boolean, episodes?: number, error?: string, skipped?: string}>}
 */
export async function syncWatchedForUser(db, plexHome, userId, { now = nowSec() } = {}) {
  const profile = linkedProfile(db, userId);
  if (!profile) return { ok: false, skipped: 'not_linked' };
  let items;
  try {
    items = await plexHome.listWatchedEpisodes(profile.homeUserId);
  } catch (err) {
    if (!(err instanceof UpstreamError)) log.error('Gesehen-Abgleich fehlgeschlagen', { userId, error: err });
    else log.warn('Gesehen-Abgleich fehlgeschlagen', { userId, kind: err.kind });
    const error = syncErrorText(profile.title, err);
    db.run(
      `INSERT INTO watched_sync (user_id, synced_at, error) VALUES (?, NULL, ?)
       ON CONFLICT(user_id) DO UPDATE SET error = excluded.error`,
      userId, error,
    );
    return { ok: false, error, accessError: isAccessError(err) };
  }
  return db.transaction((d) => {
    // Waehrend des Abrufs entknuepft oder umgestellt: Ergebnis verwerfen
    const current = linkedProfile(d, userId);
    if (current?.homeUserId !== profile.homeUserId) return { ok: false, skipped: 'relinked' };
    const showByKey = new Map(
      d.all('SELECT id, plex_rating_key FROM shows WHERE plex_rating_key IS NOT NULL').map((r) => [r.plex_rating_key, r.id]),
    );
    d.run('DELETE FROM watched WHERE user_id = ?', userId);
    let stored = 0;
    for (const ep of items) {
      const showId = showByKey.get(ep.ratingKey);
      // Specials (Staffel 0) zaehlen nicht; ohne Folgennummer keine Zuordnung
      if (!showId || ep.season === 0 || ep.number === null) continue;
      stored += d.run(
        'INSERT OR IGNORE INTO watched (user_id, show_id, season, number, airdate, viewed_at) VALUES (?, ?, ?, ?, ?, ?)',
        userId, showId, ep.season, ep.number, ep.airdate, ep.viewedAt,
      ).changes;
    }
    d.run(
      `INSERT INTO watched_sync (user_id, synced_at, error) VALUES (?, ?, NULL)
       ON CONFLICT(user_id) DO UPDATE SET synced_at = excluded.synced_at, error = NULL`,
      userId, now,
    );
    return { ok: true, episodes: stored };
  });
}

/**
 * Alle verknuepften, aktiven Konten abgleichen (oder nur `userId`). Fehler je Konto stoppen die anderen nicht.
 * backoff (Map userId -> Unix-Sekunden): ein fehlgeschlagenes Konto wird erst ab der naechsten vollen Stunde
 * wieder versucht (kein switch bei jeder 15-min-Wiederholung). Ein gezielter Abgleich (userId) ignoriert ihn.
 * @param {{now?: number, userId?: number|null, shouldStop?: () => boolean, backoff?: Map<number, number>|null}} [opts]
 * @returns {Promise<{skipped?: string, users: number, synced: number, failed: number, accessErrors: number, waiting: number}>}
 */
export async function syncWatched(db, plexHome, {
  now = nowSec(), userId = null, shouldStop = () => false, backoff = null,
} = {}) {
  if (!plexHome?.configured) return { skipped: 'not_configured', users: 0, synced: 0, failed: 0, accessErrors: 0, waiting: 0 };
  const users = db.all(
    `SELECT id FROM users WHERE plex_home_user_id IS NOT NULL AND disabled = 0 AND (? IS NULL OR id = ?) ORDER BY id`,
    userId, userId,
  );
  let synced = 0;
  let failed = 0;
  let accessErrors = 0;
  let waiting = 0;
  for (const u of users) {
    if (shouldStop()) break;
    if (backoff && userId === null && (backoff.get(u.id) ?? 0) > now) {
      waiting += 1;
      continue;
    }
    const r = await syncWatchedForUser(db, plexHome, u.id, { now });
    if (r.ok) {
      synced += 1;
      backoff?.delete(u.id);
    } else if (r.error) {
      failed += 1;
      if (r.accessError) accessErrors += 1;
      backoff?.set(u.id, Math.floor(now / 3600) * 3600 + 3600);
    }
  }
  return { users: users.length, synced, failed, accessErrors, waiting };
}

/**
 * Abgleich-Zustand je verknuepftem Konto fuer den Admin-Status.
 * @returns {Array<{userId: number, username: string, displayName: string, profileTitle: string,
 *   syncedAt: number|null, error: string|null}>}
 */
export function listWatchedSync(db) {
  return db.all(
    `SELECT u.id, u.username, u.display_name, u.plex_home_title, ws.synced_at, ws.error
       FROM users u LEFT JOIN watched_sync ws ON ws.user_id = u.id
      WHERE u.plex_home_user_id IS NOT NULL ORDER BY u.username`,
  ).map((r) => ({
    userId: r.id,
    username: r.username,
    displayName: r.display_name,
    profileTitle: r.plex_home_title ?? '',
    syncedAt: r.synced_at ?? null,
    error: r.error ?? null,
  }));
}

// ---------------------------------------------------------------- Auswertung

/**
 * TVmaze-IDs der Folgen, die das Konto gesehen hat. Zuordnung ueber Staffel/Folge; passt die Nummer zu keiner
 * Folge, ueber das Ausstrahlungsdatum, aber nur bei genau einem Treffer.
 * @param {{showId?: number|null}} [opts] nur eine Serie
 * @returns {Set<number>|null} null = Konto nicht verknuepft (dann keinen Status anzeigen)
 */
export function watchedEpisodeIds(db, userId, { showId = null } = {}) {
  if (!linkedProfile(db, userId)) return null;
  const rows = db.all(
    `SELECT e.tvmaze_id FROM watched w
       JOIN episodes e ON e.show_id = w.show_id AND e.season = w.season AND e.number = w.number
      WHERE w.user_id = ?1 AND (?2 IS NULL OR w.show_id = ?2)
     UNION
     SELECT e.tvmaze_id FROM watched w
       JOIN episodes e ON e.show_id = w.show_id AND e.airdate = w.airdate
      WHERE w.user_id = ?1 AND (?2 IS NULL OR w.show_id = ?2) AND w.airdate IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM episodes x WHERE x.show_id = w.show_id AND x.season = w.season AND x.number = w.number)
        AND (SELECT COUNT(*) FROM episodes y WHERE y.show_id = w.show_id AND y.airdate = w.airdate) = 1`,
    userId, showId,
  );
  return new Set(rows.map((r) => r.tvmaze_id));
}

/** Folgen, die fuer den Fortschritt zaehlen: regulaer, mit Nummer, bereits erschienen. */
const COUNTED = "type = 'regular' AND number IS NOT NULL AND season > 0 AND release_at IS NOT NULL AND release_at <= ?";

/**
 * Fortschritt je Serie fuer ein Konto.
 * @param {{now?: number, showIds?: number[]|null}} [opts] showIds: nur diese Serien (z. B. Watchlist)
 * @returns {Map<number, {watched: number, total: number, complete: boolean}>|null} null = nicht verknuepft
 */
export function progressByShow(db, userId, { now = nowSec(), showIds = null } = {}) {
  const seen = watchedEpisodeIds(db, userId);
  if (!seen) return null;
  const wanted = showIds ? new Set(showIds) : null;
  const out = new Map();
  for (const e of db.all(`SELECT show_id, tvmaze_id FROM episodes WHERE ${COUNTED}`, now)) {
    if (wanted && !wanted.has(e.show_id)) continue;
    let p = out.get(e.show_id);
    if (!p) {
      p = { watched: 0, total: 0, complete: false };
      out.set(e.show_id, p);
    }
    p.total += 1;
    if (seen.has(e.tvmaze_id)) p.watched += 1;
  }
  for (const p of out.values()) p.complete = p.total > 0 && p.watched >= p.total;
  return out;
}

/**
 * Feed-Eintraege um `watched` ergaenzen: true/false bei Folgen-Ereignissen (data.episodes[].id = TVmaze-ID),
 * ein Buendel nur dann true, wenn alle Folgen gesehen sind; sonst null (kein Haken-Platz).
 * Ohne Verknuepfung ist `watched` ueberall null.
 * @param {object[]} events aus listFeed().events
 * @returns {object[]} flache Kopien mit `watched`
 */
export function withFeedWatched(db, userId, events) {
  const seen = watchedEpisodeIds(db, userId);
  return events.map((ev) => {
    const eps = Array.isArray(ev?.data?.episodes) ? ev.data.episodes : [];
    const ids = eps.map((e) => e?.id).filter((id) => Number.isInteger(id));
    const watched = !seen || !ids.length || ids.length !== eps.length ? null : ids.every((id) => seen.has(id));
    return { ...ev, watched };
  });
}
