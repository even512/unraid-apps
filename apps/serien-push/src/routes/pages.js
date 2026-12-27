// Seiten (HTML) fuer Start, Serien, Anfragen und Admin-Zustand. Nur Lesen; Aktionen laufen ueber /api.
import { requireUser, requireAdmin } from '../auth.js';
import { HttpError, htmlResponse, redirect } from '../http/util.js';
import { progressByShow, withFeedWatched } from '../watched.js';
import { getShowDetail, createShowLoader } from '../show-detail.js';
import { showPage } from '../views/show.js';
import { listFeed, upcoming } from '../events.js';
import { listWatchlist, listPlexShows } from '../watchlist.js';
import { listRequests, SEARCH_MAX } from '../requests.js';
import { readStatus } from '../jobs.js';
import { homePage } from '../views/home.js';
import { showsPage } from '../views/shows.js';
import { requestsPage } from '../views/requests.js';
import { statusPage } from '../views/status.js';
import { buildShell } from './shell.js';

const nowSec = () => Math.floor(Date.now() / 1000);

export function registerPageRoutes(router, { config, db, sources, pushAvailable = false }) {
  const { tz } = config;
  const shellFor = (session, active) => buildShell({ db, config }, session, active);
  const loader = createShowLoader({ db, config, sources });

  router.get('/', (ctx) => {
    const s = requireUser(ctx);
    const now = nowSec();
    const feed = listFeed(db, s.user.id, { limit: 50 });
    const watchlist = listWatchlist(db, { now, tz });
    return htmlResponse(homePage({
      shell: shellFor(s, 'start'),
      feed: { ...feed, events: withFeedWatched(db, s.user.id, feed.events) },
      upcoming: upcoming(db, { now, tz }),
      watchlist,
      progress: progressByShow(db, s.user.id, { now, showIds: watchlist.map((w) => w.id) }),
      now,
      tz,
    }));
  });

  router.get('/serien', (ctx) => {
    const s = requireUser(ctx);
    return htmlResponse(showsPage({
      shell: shellFor(s, 'serien'),
      shows: listPlexShows(db),
      plexConfigured: config.plexConfigured,
      plexOk: readStatus(db, config).sources.plex.ok,
    }));
  });

  router.get('/serie/:id', async (ctx) => {
    const s = requireUser(ctx);
    if (!/^[1-9]\d{0,9}$/.test(ctx.params.id)) throw new HttpError(404, 'ungueltige Serien-ID');
    const id = Number(ctx.params.id);
    // Nur Serien ausserhalb der Watchlist werden hier nachgeladen; ohne Ereignisse und Meldungen
    const { notice } = await loader.ensureEpisodes(id);
    const now = nowSec();
    const show = getShowDetail(db, id, { userId: s.user.id, now, tz });
    if (!show) throw new HttpError(404, 'keine Serie');
    return htmlResponse(showPage({ shell: shellFor(s, 'serien'), show, notice, now, tz }));
  });

  router.get('/anfragen', (ctx) => {
    const s = requireUser(ctx);
    const shell = shellFor(s, 'anfragen');
    return htmlResponse(requestsPage({
      shell,
      requests: listRequests(db, { userId: shell.isAdmin ? null : s.user.id }),
      query: (ctx.query.get('q') ?? '').slice(0, SEARCH_MAX),
      now: nowSec(),
      tz,
    }));
  });

  router.get('/admin/status', (ctx) => {
    const s = requireAdmin(ctx);
    const shell = shellFor(s, 'verwaltung');
    const shows = listPlexShows(db);
    const count = (sql) => db.get(sql).n;
    return htmlResponse(statusPage({
      shell,
      status: readStatus(db, config),
      counts: {
        plexShows: shows.length,
        watchlist: count('SELECT COUNT(*) AS n FROM watchlist'),
        openRequests: shell.openRequests,
        devices: count('SELECT COUNT(*) AS n FROM push_subscriptions'),
      },
      unmatched: shows.filter((x) => x.matchState === 'unmatched'),
      problems: config.problems,
      untrustedProxy: ctx.untrustedProxy,
      pushAvailable,
      now: nowSec(),
      tz,
    }));
  });

  // Formularziele erneut geoeffnet (Neu laden, wiederhergestellter Tab): zur passenden Seite statt Fehler
  router.get('/konto/passwort', () => redirect('/konto'));
  router.get('/logout', () => redirect('/konto'));
  router.get('/admin/konten/:id/passwort', () => redirect('/admin/konten'));
  router.get('/admin/konten/:id/loeschen', () => redirect('/admin/konten'));
}
