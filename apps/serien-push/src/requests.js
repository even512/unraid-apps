// Anfragen neuer Serien: Suche, anlegen, Status durch den Admin, automatische Uebernahme bei Plex-Ankunft.
import { UserError } from './users.js';
import { UpstreamError } from './net.js';
import { log } from './log.js';
import { storeShowFull } from './shows.js';
import { normalizeTitle, matchTmdbResult, enrichGerman } from './matching.js';
import { insertEvents } from './events.js';

const nowSec = () => Math.floor(Date.now() / 1000);

export const REQUEST_STATUS = Object.freeze(['open', 'obtained', 'rejected', 'in_plex']);
export const ADMIN_SETTABLE = Object.freeze(['open', 'obtained', 'rejected']);
export const STATUS_LABEL = Object.freeze({ open: 'offen', obtained: 'besorgt', rejected: 'abgelehnt', in_plex: 'in Plex' });
export const SEARCH_MIN = 2;
export const SEARCH_MAX = 100;
export const MAX_ACTIVE_PER_USER = 20;
const OVERLOADED_TEXT = 'Gerade viel los, bitte später noch einmal versuchen.';

const NOTE_MAX = 500;
const isUnique = (err) => /UNIQUE constraint failed/i.test(String(err?.message));
// eslint-disable-next-line no-control-regex
const cleanNote = (v) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, NOTE_MAX) : '');
const yearOf = (date) => (typeof date === 'string' && /^\d{4}/.test(date) ? Number(date.slice(0, 4)) : null);

export function parsePositiveInt(value) {
  const s = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n >= 1 && n <= 2_147_483_647 ? n : null;
}

// ---------------------------------------------------------------- Suche

function flagsFor(db, tvmazeId) {
  if (!tvmazeId) return { inPlex: false, onWatchlist: false, requested: null, showId: null };
  const s = db.get(
    `SELECT s.id, s.in_plex, w.show_id IS NOT NULL AS on_watchlist
       FROM shows s LEFT JOIN watchlist w ON w.show_id = s.id WHERE s.tvmaze_id = ?`,
    tvmazeId,
  );
  const r = db.get("SELECT id, status FROM requests WHERE tvmaze_id = ? AND status IN ('open', 'obtained')", tvmazeId);
  return {
    showId: s?.id ?? null,
    inPlex: s?.in_plex === 1,
    onWatchlist: s?.on_watchlist === 1,
    requested: r ? { id: r.id, status: r.status } : null,
  };
}

function sameShow(tm, tv) {
  const titles = [tm.title, tm.originalTitle].filter(Boolean).map(normalizeTitle);
  if (!titles.includes(normalizeTitle(tv.title))) return false;
  const a = tm.year;
  const b = yearOf(tv.premiered);
  return !a || !b || Math.abs(a - b) <= 1;
}

/**
 * Suche ueber TVmaze und (wenn konfiguriert) TMDB deutsch. Ergebnis immer mit TVmaze-ID, wenn
 * zuordenbar; TMDB-Treffer ohne TVmaze-Zuordnung sind `requestable: false` und stehen am Ende.
 * @returns {Promise<{results: object[], warnings: string[]}>}
 */
export async function searchShows(db, q, { tvmaze, tmdb }, { maxResolve = 5, limit = 20 } = {}) {
  const text = typeof q === 'string' ? q.trim() : '';
  if (text.length < SEARCH_MIN || text.length > SEARCH_MAX) {
    throw new UserError('INVALID', `Der Suchbegriff muss ${SEARCH_MIN}–${SEARCH_MAX} Zeichen lang sein.`);
  }
  const warnings = [];
  const guard = async (source, fn) => {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      if (err.kind === 'busy') throw new UserError('OVERLOADED', OVERLOADED_TEXT);
      log.warn('Suche: Quelle nicht erreichbar', { source, kind: err.kind });
      warnings.push(source);
      return null;
    }
  };
  const [tvRes, tmRes] = await Promise.all([
    guard('tvmaze', () => tvmaze.search(text, { interactive: true })),
    tmdb?.configured ? guard('tmdb', () => tmdb.search(text, 'de-DE')) : Promise.resolve([]),
  ]);
  if (tvRes === null && (tmRes === null || !tmdb?.configured)) {
    throw new UserError('UPSTREAM', 'Die Suche ist gerade nicht erreichbar. Bitte später noch einmal versuchen.');
  }
  const tvList = (tvRes ?? []).map((r) => r.show);
  const tvById = new Map(tvList.map((s) => [s.tvmazeId, s]));

  const merged = [];
  const used = new Set();
  const unresolved = [];
  let resolves = 0;
  for (const tm of tmRes ?? []) {
    let tv = tvList.find((s) => !used.has(s.tvmazeId) && sameShow(tm, s)) ?? null;
    if (!tv && resolves < maxResolve) {
      resolves += 1;
      tv = await guard('tmdb', () => matchTmdbResult(tm.tmdbId, { tmdb, tvmaze }, { interactive: true }));
    }
    if (!tv) {
      unresolved.push(tm);
      continue;
    }
    if (used.has(tv.tvmazeId)) continue;
    used.add(tv.tvmazeId);
    merged.push({ tv: tvById.get(tv.tvmazeId) ?? tv, tm });
  }
  for (const tv of tvList) {
    if (!used.has(tv.tvmazeId)) {
      used.add(tv.tvmazeId);
      merged.push({ tv, tm: null });
    }
  }

  const results = merged.map(({ tv, tm }) => {
    const flags = flagsFor(db, tv.tvmazeId);
    return {
      tvmazeId: tv.tvmazeId,
      tmdbId: tm?.tmdbId ?? null,
      title: tm?.title ?? tv.title,
      originalTitle: tv.title,
      year: yearOf(tv.premiered) ?? tm?.year ?? null,
      overview: tm?.overview ?? tv.summary ?? '',
      posterUrl: tm?.posterUrl ?? tv.posterUrl ?? null,
      network: tv.network ?? null,
      status: tv.status ?? null,
      ...flags,
      requestable: !flags.inPlex && !flags.requested,
    };
  });
  for (const tm of unresolved) {
    results.push({
      tvmazeId: null, tmdbId: tm.tmdbId, title: tm.title ?? tm.originalTitle ?? '', originalTitle: tm.originalTitle ?? null,
      year: tm.year, overview: tm.overview ?? '', posterUrl: tm.posterUrl, network: null, status: null,
      showId: null, inPlex: false, onWatchlist: false, requested: null, requestable: false,
    });
  }
  return { results: results.slice(0, limit), warnings: [...new Set(warnings)] };
}

// ---------------------------------------------------------------- Anfragen

function requestView(r) {
  return {
    id: r.id,
    userId: r.user_id,
    requester: r.requester ?? null,
    showId: r.show_id,
    tvmazeId: r.tvmaze_id,
    tmdbId: r.tmdb_id,
    title: r.title,
    year: r.year,
    posterUrl: r.poster_url,
    overview: r.overview,
    status: r.status,
    statusText: STATUS_LABEL[r.status] ?? r.status,
    adminNote: r.admin_note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const REQUEST_SELECT = `SELECT r.*, COALESCE(NULLIF(u.display_name, ''), u.username) AS requester
  FROM requests r LEFT JOIN users u ON u.id = r.user_id`;

export function getRequest(db, id) {
  const r = db.get(`${REQUEST_SELECT} WHERE r.id = ?`, id);
  return r ? requestView(r) : null;
}

/** Nutzer: eigene Anfragen (userId); Admin: alle (userId = null). Offene zuerst, dann neueste. */
export function listRequests(db, { userId = null } = {}) {
  return db.all(
    `${REQUEST_SELECT} WHERE (? IS NULL OR r.user_id = ?)
      ORDER BY r.status = 'open' DESC, r.created_at DESC, r.id DESC`,
    userId, userId,
  ).map(requestView);
}

async function verifiedTmdbId(row, tmdbId, tmdb) {
  // Vom Client gemeldete TMDB-ID nur uebernehmen, wenn ihre externen IDs zur Serie passen
  if (!tmdbId || !tmdb?.configured || (!row.tvdb_id && !row.imdb_id)) return null;
  try {
    const ext = await tmdb.externalIds(tmdbId);
    if (ext && ((row.tvdb_id && ext.tvdbId === row.tvdb_id) || (row.imdb_id && ext.imdbId === row.imdb_id))) return tmdbId;
  } catch (err) {
    if (!(err instanceof UpstreamError)) throw err;
  }
  return null;
}

/**
 * Anfrage anlegen. Die Serie wird (falls unbekannt) als shows-Zeile ohne Plex gespeichert und deutsch angereichert.
 * Ereignis an jeden Admin (ausser an die anfragende Person selbst).
 * @returns {Promise<{request: object, events: object[]}>}
 */
export async function createRequest(db, userId, input, { tvmaze, tmdb }, now = nowSec()) {
  const tvmazeId = parsePositiveInt(input?.tvmazeId ?? input?.tvmaze_id);
  if (!tvmazeId) throw new UserError('INVALID', 'Bitte eine Serie aus der Suche auswählen.');
  const rawTmdb = input?.tmdbId ?? input?.tmdb_id;
  const tmdbId = rawTmdb === undefined || rawTmdb === null || rawTmdb === '' ? null : parsePositiveInt(rawTmdb);

  const precheck = () => {
    const f = flagsFor(db, tvmazeId);
    if (f.inPlex) throw new UserError('ALREADY_IN_PLEX', 'Diese Serie ist schon in Plex.');
    if (f.requested) throw new UserError('ALREADY_REQUESTED', 'Diese Serie wurde schon angefragt.', { requestId: f.requested.id });
    const active = db.get("SELECT COUNT(*) AS n FROM requests WHERE user_id = ? AND status IN ('open', 'obtained')", userId).n;
    if (active >= MAX_ACTIVE_PER_USER) {
      throw new UserError('TOO_MANY', `Du hast schon ${MAX_ACTIVE_PER_USER} offene Anfragen. Bitte warte, bis einige erledigt sind.`);
    }
  };
  precheck();

  let row = db.get('SELECT * FROM shows WHERE tvmaze_id = ?', tvmazeId);
  if (!row || row.fetched_at === null) {
    let full;
    try {
      full = await tvmaze.getShowFull(tvmazeId, { interactive: true });
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      if (err.kind === 'busy') throw new UserError('OVERLOADED', OVERLOADED_TEXT);
      throw new UserError('UPSTREAM', 'TVmaze ist gerade nicht erreichbar. Bitte später noch einmal versuchen.');
    }
    if (!full) throw new UserError('NOT_FOUND', 'Diese Serie gibt es bei TVmaze nicht.');
    storeShowFull(db, full, { now });
    row = db.get('SELECT * FROM shows WHERE tvmaze_id = ?', tvmazeId);
  }
  if (!row.title_de && tmdb?.configured) {
    const ok = await enrichGerman(db, row, { tmdb });
    if (!ok) {
      const verified = await verifiedTmdbId(row, tmdbId, tmdb);
      if (verified) await enrichGerman(db, { ...row, tmdb_id: verified }, { tmdb });
    }
    row = db.get('SELECT * FROM shows WHERE id = ?', row.id);
  }

  return db.transaction((d) => {
    precheck(); // Zustand kann sich waehrend der Abrufe geaendert haben
    let id;
    try {
      id = d.get(
        `INSERT INTO requests (user_id, show_id, tvmaze_id, tmdb_id, title, year, poster_url, overview, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?) RETURNING id`,
        userId, row.id, tvmazeId, row.tmdb_id ?? null, row.title_de ?? row.title, yearOf(row.premiered),
        row.poster_url_de ?? row.poster_url, row.summary_de ?? row.summary ?? null, now, now,
      ).id;
    } catch (err) {
      if (isUnique(err)) throw new UserError('ALREADY_REQUESTED', 'Diese Serie wurde schon angefragt.');
      throw err;
    }
    const request = getRequest(d, id);
    const admins = d.all("SELECT id FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?", userId);
    const events = insertEvents(d, admins.map((a) => ({
      kind: 'request_new',
      dedupKey: `${id}:${a.id}`,
      showId: row.id,
      requestId: id,
      recipientUserId: a.id,
      title: 'Neue Serien-Anfrage',
      body: `${request.requester ?? 'Jemand'} wünscht sich „${request.title}“`,
      data: { requestId: id, tvmazeId },
    })), now);
    return { request, events };
  });
}

function statusEvent(d, req, status, note, now) {
  const n = d.get("SELECT COUNT(*) AS n FROM events WHERE kind = 'request_status' AND request_id = ?", req.id).n;
  return {
    kind: 'request_status',
    dedupKey: `${req.id}:${n + 1}`,
    showId: req.show_id,
    requestId: req.id,
    recipientUserId: req.user_id,
    title: `Anfrage „${req.title}“: ${STATUS_LABEL[status]}`,
    body: note || `Der Status deiner Anfrage ist jetzt „${STATUS_LABEL[status]}“.`,
    data: { requestId: req.id, status },
    eventAt: now,
  };
}

/**
 * Status durch den Admin setzen (offen/besorgt/abgelehnt) mit optionaler Notiz.
 * Statuswechsel -> Ereignis an die anfragende Person (nicht, wenn sie selbst den Status setzt).
 * @returns {{request: object, events: object[]}}
 */
export function setRequestStatus(db, actingUserId, requestId, { status, note } = {}, now = nowSec()) {
  if (!ADMIN_SETTABLE.includes(status)) throw new UserError('INVALID', 'Ungültiger Status.');
  const cleaned = cleanNote(note);
  return db.transaction((d) => {
    const req = d.get('SELECT * FROM requests WHERE id = ?', requestId);
    if (!req) throw new UserError('NOT_FOUND', 'Diese Anfrage gibt es nicht.');
    if (req.status === 'in_plex') throw new UserError('FINAL', 'Die Serie ist bereits in Plex, der Status ist abgeschlossen.');
    const newNote = note === undefined ? req.admin_note : cleaned;
    if (req.status === status && req.admin_note === newNote) return { request: getRequest(d, requestId), events: [] };
    try {
      d.run('UPDATE requests SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?', status, newNote, now, requestId);
    } catch (err) {
      if (isUnique(err)) throw new UserError('ALREADY_REQUESTED', 'Für diese Serie läuft schon eine andere Anfrage.');
      throw err;
    }
    let events = [];
    if (req.status !== status && req.user_id !== actingUserId) {
      events = insertEvents(d, [statusEvent(d, req, status, newNote, now)], now);
    }
    return { request: getRequest(d, requestId), events };
  });
}

/**
 * Uebernahme: offene/besorgte/abgelehnte Anfragen, deren Serie jetzt in Plex ist -> Status in_plex, Serie auf die
 * Watchlist (still, Grundaufnahme folgt), Ereignis an die anfragende Person.
 * Quellen: Hinweise aus syncPlex (appeared/newlyMatched) UND die DB (robust bei verpassten Laeufen).
 * Je Konto und Serie wird nur die neueste Anfrage uebernommen und nur, solange dort noch keine in_plex ist.
 * @param {{hints?: Array<{tvmazeId?: number|null}>}} [opts]
 * @returns {{adopted: Array<{requestId: number, showId: number}>, watchlisted: number[], events: object[]}}
 */
export function adoptPlexArrivals(db, { hints = [] } = {}, now = nowSec()) {
  return db.transaction((d) => {
    const found = new Map();
    const select = `SELECT r.*, s.id AS plex_show_id FROM requests r JOIN shows s ON s.tvmaze_id = r.tvmaze_id
      WHERE r.status IN ('open', 'obtained', 'rejected') AND s.in_plex = 1
        AND NOT EXISTS (SELECT 1 FROM requests x WHERE x.user_id = r.user_id AND x.tvmaze_id = r.tvmaze_id
          AND (x.status = 'in_plex' OR (x.status IN ('open', 'obtained', 'rejected') AND x.id > r.id)))`;
    for (const h of hints) {
      if (!h?.tvmazeId) continue;
      for (const r of d.all(`${select} AND r.tvmaze_id = ?`, h.tvmazeId)) found.set(r.id, r);
    }
    for (const r of d.all(select)) found.set(r.id, r);

    const adopted = [];
    const watchlisted = [];
    const evs = [];
    for (const r of found.values()) {
      d.run("UPDATE requests SET status = 'in_plex', show_id = ?, updated_at = ? WHERE id = ?", r.plex_show_id, now, r.id);
      const added = d.run(
        'INSERT OR IGNORE INTO watchlist (show_id, added_by, added_at) VALUES (?, ?, ?)',
        r.plex_show_id, r.user_id, now,
      ).changes === 1;
      if (added) {
        d.run('UPDATE shows SET baseline_done = 0 WHERE id = ?', r.plex_show_id);
        watchlisted.push(r.plex_show_id);
      }
      adopted.push({ requestId: r.id, showId: r.plex_show_id });
      evs.push({
        kind: 'request_in_plex',
        dedupKey: String(r.id),
        showId: r.plex_show_id,
        requestId: r.id,
        recipientUserId: r.user_id,
        title: `„${r.title}“ ist jetzt in Plex`,
        body: 'Deine angefragte Serie ist da und steht auf der Watchlist.',
        data: { requestId: r.id, status: 'in_plex' },
        eventAt: now,
      });
    }
    return { adopted, watchlisted, events: insertEvents(d, evs, now) };
  });
}
