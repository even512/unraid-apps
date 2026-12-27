// Ereignisse speichern (Dedup), Feed je Nutzer mit gelesen/ungelesen, Schnittstelle fuer den Push,
// Kalender "Demnaechst" der Watchlist.
import { localDate, addDays } from './detect.js';

const nowSec = () => Math.floor(Date.now() / 1000);

// Sichtbar fuer ein Konto: an alle (NULL) oder genau an dieses Konto
const VISIBLE = '(e.recipient_user_id IS NULL OR e.recipient_user_id = ?)';

function parseData(text) {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * Ereignisse speichern; bereits bekannte (kind, dedupKey) werden still uebergangen.
 * @param {object[]} events {kind, dedupKey, showId?, requestId?, recipientUserId?, title, body?, data?, eventAt?}
 * @returns {object[]} nur die neu gespeicherten Ereignisse (mit id)
 */
export function insertEvents(db, events, now = nowSec()) {
  if (!events.length) return [];
  return db.transaction((d) => {
    const inserted = [];
    for (const ev of events) {
      const row = d.get(
        `INSERT OR IGNORE INTO events (kind, dedup_key, show_id, request_id, recipient_user_id, title, body, data, event_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        ev.kind, ev.dedupKey, ev.showId ?? null, ev.requestId ?? null, ev.recipientUserId ?? null,
        String(ev.title).slice(0, 300), String(ev.body ?? '').slice(0, 1000), JSON.stringify(ev.data ?? {}),
        ev.eventAt ?? null, now,
      );
      if (row) inserted.push({ ...ev, id: row.id, createdAt: now });
    }
    return inserted;
  });
}

function feedItem(r) {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    body: r.body,
    data: parseData(r.data),
    eventAt: r.event_at,
    createdAt: r.created_at,
    read: r.read_at !== null,
    requestId: r.request_id,
    show: r.show_id === null ? null : {
      id: r.show_id,
      title: r.show_title,
      posterUrl: r.poster_url,
    },
  };
}

/**
 * Feed eines Kontos, neueste oben. Blaettern ueber `beforeId`.
 * @returns {{events: object[], unread: number}}
 */
export function listFeed(db, userId, { limit = 50, beforeId = null } = {}) {
  const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = db.all(
    `SELECT e.*, r.read_at,
            COALESCE(s.title_de, s.title) AS show_title, COALESCE(s.poster_url_de, s.poster_url) AS poster_url
       FROM events e
       LEFT JOIN shows s ON s.id = e.show_id
       LEFT JOIN event_reads r ON r.event_id = e.id AND r.user_id = ?
      WHERE ${VISIBLE} AND (? IS NULL OR e.id < ?)
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ?`,
    userId, userId, beforeId, beforeId, n,
  );
  return { events: rows.map(feedItem), unread: unreadCount(db, userId) };
}

export function unreadCount(db, userId) {
  return db.get(
    `SELECT COUNT(*) AS n FROM events e
      WHERE ${VISIBLE} AND NOT EXISTS (SELECT 1 FROM event_reads r WHERE r.event_id = e.id AND r.user_id = ?)`,
    userId, userId,
  ).n;
}

/** Einzelne Ereignisse als gelesen markieren (nur fuer das Konto sichtbare). @returns {number} neu markiert */
export function markRead(db, userId, ids, now = nowSec()) {
  return db.transaction((d) => {
    let changed = 0;
    for (const id of ids) {
      changed += d.run(
        `INSERT OR IGNORE INTO event_reads (user_id, event_id, read_at)
         SELECT ?, e.id, ? FROM events e WHERE e.id = ? AND ${VISIBLE}`,
        userId, now, id, userId,
      ).changes;
    }
    return changed;
  });
}

export function markAllRead(db, userId, now = nowSec()) {
  return db.run(
    `INSERT OR IGNORE INTO event_reads (user_id, event_id, read_at)
     SELECT ?, e.id, ? FROM events e WHERE ${VISIBLE}`,
    userId, now, userId,
  ).changes;
}

// ---------------------------------------------------------------- Schnittstelle fuer den Push (Schritt 6)

/** Noch nicht zugestellte Ereignisse, aelteste zuerst. */
export function pendingPush(db, limit = 100) {
  return db.all(
    `SELECT e.*, COALESCE(s.title_de, s.title) AS show_title, COALESCE(s.poster_url_de, s.poster_url) AS poster_url,
            NULL AS read_at
       FROM events e LEFT JOIN shows s ON s.id = e.show_id
      WHERE e.pushed_at IS NULL ORDER BY e.id LIMIT ?`,
    limit,
  ).map((r) => ({ ...feedItem(r), recipientUserId: r.recipient_user_id }));
}

/** Empfaenger-Konten eines Ereignisses (NULL = alle aktiven Konten). */
export function recipientsOf(db, event) {
  if (event.recipientUserId == null) {
    return db.all('SELECT id FROM users WHERE disabled = 0 ORDER BY id').map((r) => r.id);
  }
  const u = db.get('SELECT id FROM users WHERE id = ? AND disabled = 0', event.recipientUserId);
  return u ? [u.id] : [];
}

export function markPushed(db, ids, now = nowSec()) {
  return db.transaction((d) => {
    let n = 0;
    for (const id of ids) n += d.run('UPDATE events SET pushed_at = ? WHERE id = ? AND pushed_at IS NULL', now, id).changes;
    return n;
  });
}

// ---------------------------------------------------------------- Demnaechst

/**
 * Kommende Folgen (gebuendelt je Serie/Staffel/Tag) und Staffelstarts der Watchlist-Serien.
 * @returns {Array<object>} nach Datum sortiert; type 'episodes' | 'season_start'
 */
export function upcoming(db, { now = nowSec(), tz = 'Europe/Berlin', days = 60 } = {}) {
  const today = localDate(now, tz);
  const endDate = addDays(today, days);
  const end = now + days * 86400;
  const rows = db.all(
    `SELECT e.tvmaze_id, e.season, e.number, e.name, e.airdate, e.release_at, s.id AS show_id,
            COALESCE(s.title_de, s.title) AS show_title, COALESCE(s.poster_url_de, s.poster_url) AS poster_url
       FROM episodes e
       JOIN watchlist w ON w.show_id = e.show_id
       JOIN shows s ON s.id = e.show_id
      WHERE e.type IN ('regular', 'significant_special')
        AND ((e.release_at IS NOT NULL AND e.release_at > ? AND e.release_at <= ?)
          OR (e.release_at IS NULL AND e.airdate >= ? AND e.airdate <= ?))
      ORDER BY COALESCE(e.release_at, 0), e.season, e.number`,
    now, end, today, endDate,
  );
  const groups = new Map();
  for (const r of rows) {
    const date = r.release_at !== null ? localDate(r.release_at, tz) : r.airdate;
    const key = `${r.show_id}|${r.season}|${date}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        type: 'episodes', date, releaseAt: r.release_at, season: r.season,
        show: { id: r.show_id, title: r.show_title, posterUrl: r.poster_url }, episodes: [],
      };
      groups.set(key, g);
    }
    if (r.release_at !== null && (g.releaseAt === null || r.release_at < g.releaseAt)) g.releaseAt = r.release_at;
    g.episodes.push({ id: r.tvmaze_id, number: r.number, name: r.name });
  }
  // Staffelstart: lokaler Termin der ersten Folge (release_at), sonst premiere_date (US-Datum).
  // Weiteres Abfragefenster, weil der lokale Termin um einen Tag vom premiere_date abweichen kann.
  const seasons = db.all(
    `SELECT se.number, se.premiere_date, se.episode_order, s.id AS show_id,
            COALESCE(s.title_de, s.title) AS show_title, COALESCE(s.poster_url_de, s.poster_url) AS poster_url,
            (SELECT e.release_at FROM episodes e
              WHERE e.show_id = se.show_id AND e.season = se.number AND e.release_at IS NOT NULL
                AND e.type IN ('regular', 'significant_special')
              ORDER BY e.number IS NULL, e.number, e.release_at LIMIT 1) AS first_release_at
       FROM seasons se
       JOIN watchlist w ON w.show_id = se.show_id
       JOIN shows s ON s.id = se.show_id
      WHERE se.premiere_date >= ? AND se.premiere_date <= ?`,
    addDays(today, -2), addDays(endDate, 2),
  ).map((r) => ({
    type: 'season_start',
    date: r.first_release_at !== null ? localDate(r.first_release_at, tz) : r.premiere_date,
    releaseAt: r.first_release_at,
    season: r.number, episodeOrder: r.episode_order,
    show: { id: r.show_id, title: r.show_title, posterUrl: r.poster_url },
  })).filter((i) => i.date >= today && i.date <= endDate && (i.releaseAt === null || i.releaseAt > now));
  return [...groups.values(), ...seasons].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    || (a.type === b.type ? 0 : a.type === 'season_start' ? -1 : 1)
    || (a.releaseAt ?? 0) - (b.releaseAt ?? 0));
}
