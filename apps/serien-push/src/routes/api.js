// JSON-Endpunkte fuer Feed, Demnaechst, Watchlist, Suche/Anfragen und Admin-Status.
// Alles nur angemeldet, alle POST mit Origin + CSRF. Fremdtexte gehen nur als JSON-Daten raus (kein HTML).
import { requireUser, requireAdmin, requireCsrf, requireAdminCsrf } from '../auth.js';
import { UserError } from '../users.js';
import { HttpError, jsonResponse } from '../http/util.js';
import { listFeed, markRead, markAllRead, upcoming } from '../events.js';
import { addToWatchlist, removeFromWatchlist, listWatchlist, listPlexShows } from '../watchlist.js';
import {
  searchShows, createRequest, listRequests, setRequestStatus, parsePositiveInt, SEARCH_MAX,
} from '../requests.js';
import { readStatus } from '../jobs.js';
import { hitRateLimit, rateKey } from '../throttle.js';

/** Mengenbremsen je Konto: Anzahl im Zeitfenster (Sekunden). */
export const RATE_LIMITS = Object.freeze({
  search: { limit: 30, window: 60 },
  request: { limit: 10, window: 3600 },
});

const ERROR_STATUS = Object.freeze({
  INVALID: 400, NOT_FOUND: 404, NOT_IN_PLEX: 409, NOT_MATCHED: 409, ALREADY_IN_PLEX: 409,
  ALREADY_REQUESTED: 409, FINAL: 409, TOO_MANY: 409, BUSY: 429, RATE_LIMITED: 429, UPSTREAM: 502, OVERLOADED: 503,
  CONFLICT: 409, NO_DEVICE: 409, UNAVAILABLE: 503,
});

/** Fachlichen Fehler als JSON-Antwort; alles andere weiterwerfen. */
export function fail(err) {
  if (!(err instanceof UserError)) throw err;
  const body = { error: err.message, code: err.code };
  if (err.requestId) body.requestId = err.requestId;
  const headers = err.retryAfter ? { 'Retry-After': String(err.retryAfter) } : {};
  return jsonResponse(body, ERROR_STATUS[err.code] ?? 400, headers);
}

function idParam(ctx) {
  const id = parsePositiveInt(ctx.params.id);
  if (!id) throw new HttpError(404, 'ungueltige ID');
  return id;
}

/** Liste von IDs aus JSON-Array oder kommagetrennter Formular-Angabe; leer/fehlend -> INVALID. */
function parseIds(value) {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) {
    throw new UserError('INVALID', 'Bitte Ereignisse angeben oder „alle“ wählen.');
  }
  const list = Array.isArray(value) ? value : String(value).split(',');
  if (list.length > 500) throw new UserError('INVALID', 'Zu viele Einträge.');
  const ids = list.map((v) => parsePositiveInt(v));
  if (ids.some((v) => v === null)) throw new UserError('INVALID', 'Ungültige Ereignis-ID.');
  return [...new Set(ids)];
}

function intQuery(ctx, name, { min, max, fallback }) {
  const raw = ctx.query.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^\d{1,6}$/.test(raw)) throw new HttpError(400, `${name} ungueltig`);
  return Math.min(Math.max(Number(raw), min), max);
}

/**
 * @param {object} router
 * @param {{config: object, db: object, sources: {plex, tvmaze, tmdb}, jobs?: object|null, pushAvailable?: boolean}} deps
 */
export function registerApiRoutes(router, { config, db, sources, jobs = null, pushAvailable = false }) {
  const nowSec = () => Math.floor(Date.now() / 1000);
  const notify = (events) => {
    if (jobs && events?.length) jobs.notify(events);
  };
  const searching = new Set(); // je Konto hoechstens eine Suche gleichzeitig (Upstream-Schonung)
  const requesting = new Set(); // je Konto hoechstens eine Anfrage gleichzeitig

  /** Mengenbremse; ueberschritten -> RATE_LIMITED mit Retry-After. */
  function limit(kind, userId) {
    const { limit: max, window } = RATE_LIMITS[kind];
    const wait = hitRateLimit(db, rateKey(kind, userId), max, window, nowSec());
    if (wait > 0) {
      throw new UserError('RATE_LIMITED', `Zu viele Versuche. Bitte warte ${wait} Sekunden.`, { retryAfter: wait });
    }
  }

  // ------------------------------------------------------------ Feed
  router.get('/api/feed', (ctx) => {
    const { user } = requireUser(ctx);
    const limit = intQuery(ctx, 'limit', { min: 1, max: 200, fallback: 50 });
    const before = ctx.query.get('before');
    const beforeId = before ? parsePositiveInt(before) : null;
    if (before && !beforeId) throw new HttpError(400, 'before ungueltig');
    return jsonResponse(listFeed(db, user.id, { limit, beforeId }));
  });

  router.post('/api/feed/gelesen', async (ctx) => {
    const { user, body } = await requireCsrf(ctx);
    try {
      const all = body.all === true || body.all === 'true' || body.all === '1';
      const marked = all ? markAllRead(db, user.id) : markRead(db, user.id, parseIds(body.ids));
      return jsonResponse({ ok: true, marked });
    } catch (err) {
      return fail(err);
    }
  });

  // ------------------------------------------------------------ Demnaechst
  router.get('/api/demnaechst', (ctx) => {
    requireUser(ctx);
    const days = intQuery(ctx, 'tage', { min: 1, max: 120, fallback: 60 });
    return jsonResponse({ items: upcoming(db, { now: nowSec(), tz: config.tz, days }), days });
  });

  // ------------------------------------------------------------ Watchlist
  router.get('/api/watchlist', (ctx) => {
    requireUser(ctx);
    return jsonResponse({ shows: listWatchlist(db, { now: nowSec(), tz: config.tz }) });
  });

  router.get('/api/plex-serien', (ctx) => {
    requireUser(ctx);
    return jsonResponse({ plexConfigured: config.plexConfigured, shows: listPlexShows(db) });
  });

  router.post('/api/watchlist', async (ctx) => {
    const { user, body } = await requireCsrf(ctx);
    const showId = parsePositiveInt(body.show_id ?? body.showId);
    if (!showId) return fail(new UserError('INVALID', 'Bitte eine Serie auswählen.'));
    try {
      const r = addToWatchlist(db, showId, user.id);
      if (r.added) jobs?.queueRefresh(showId); // sofortiger Abruf mit stiller Grundaufnahme
      return jsonResponse({ ok: true, added: r.added, showId }, r.added ? 201 : 200);
    } catch (err) {
      return fail(err);
    }
  });

  router.post('/api/watchlist/:id/entfernen', async (ctx) => {
    await requireCsrf(ctx);
    const showId = idParam(ctx);
    const removed = removeFromWatchlist(db, showId);
    if (!removed) return fail(new UserError('NOT_FOUND', 'Diese Serie steht nicht auf der Watchlist.'));
    return jsonResponse({ ok: true, removed: true, showId });
  });

  // ------------------------------------------------------------ Suche und Anfragen
  router.get('/api/suche', async (ctx) => {
    const { user } = requireUser(ctx);
    const q = ctx.query.get('q') ?? '';
    if (q.length > SEARCH_MAX * 2) return fail(new UserError('INVALID', 'Der Suchbegriff ist zu lang.'));
    if (searching.has(user.id)) return fail(new UserError('BUSY', 'Es läuft schon eine Suche.'));
    searching.add(user.id);
    try {
      limit('search', user.id);
      return jsonResponse(await searchShows(db, q, sources));
    } catch (err) {
      return fail(err);
    } finally {
      searching.delete(user.id);
    }
  });

  router.post('/api/anfragen', async (ctx) => {
    const { user, body } = await requireCsrf(ctx);
    if (requesting.has(user.id)) return fail(new UserError('BUSY', 'Es läuft schon eine Anfrage.'));
    requesting.add(user.id);
    try {
      limit('request', user.id);
      const { request, events } = await createRequest(db, user.id, {
        tvmazeId: body.tvmaze_id ?? body.tvmazeId,
        tmdbId: body.tmdb_id ?? body.tmdbId,
      }, sources);
      notify(events);
      return jsonResponse({ ok: true, request }, 201);
    } catch (err) {
      // Verweis auf eine fremde Anfrage nur fuer Admin oder Besitzerin
      if (err instanceof UserError && err.requestId && user.role !== 'admin') {
        const owner = db.get('SELECT user_id FROM requests WHERE id = ?', err.requestId)?.user_id;
        if (owner !== user.id) delete err.requestId;
      }
      return fail(err);
    } finally {
      requesting.delete(user.id);
    }
  });

  router.get('/api/anfragen', (ctx) => {
    const { user } = requireUser(ctx);
    const isAdmin = user.role === 'admin';
    return jsonResponse({ requests: listRequests(db, { userId: isAdmin ? null : user.id }), all: isAdmin });
  });

  router.post('/api/anfragen/:id/status', async (ctx) => {
    const { user, body } = await requireAdminCsrf(ctx);
    const id = idParam(ctx);
    try {
      const { request, events } = setRequestStatus(db, user.id, id, {
        status: typeof body.status === 'string' ? body.status : '',
        note: typeof body.note === 'string' ? body.note : undefined,
      });
      notify(events);
      return jsonResponse({ ok: true, request });
    } catch (err) {
      return fail(err);
    }
  });

  // ------------------------------------------------------------ Admin-Status
  router.get('/api/admin/status', (ctx) => {
    requireAdmin(ctx);
    const n = (sql) => db.get(sql).n;
    return jsonResponse({
      ...readStatus(db, config),
      counts: {
        plexShows: n('SELECT COUNT(*) AS n FROM shows WHERE in_plex = 1'),
        unmatched: n("SELECT COUNT(*) AS n FROM shows WHERE in_plex = 1 AND match_state = 'unmatched'"),
        pendingMatch: n("SELECT COUNT(*) AS n FROM shows WHERE in_plex = 1 AND match_state = 'pending'"),
        watchlist: n('SELECT COUNT(*) AS n FROM watchlist'),
        openRequests: n("SELECT COUNT(*) AS n FROM requests WHERE status = 'open'"),
        events: n('SELECT COUNT(*) AS n FROM events'),
        pendingPush: n('SELECT COUNT(*) AS n FROM events WHERE pushed_at IS NULL'),
      },
      pushAvailable,
      jobsRunning: jobs ? jobs.running : false,
    });
  });
}
