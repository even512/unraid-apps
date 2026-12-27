// Routen fuer Anmeldung, eigenes Konto und Kontenverwaltung (Admin).
import {
  login, logout, readSessionId, buildSessionCookie, clearSessionCookie,
  currentSession, requireUser, requireAdmin, requireCsrf, requireAdminCsrf, requireOrigin,
} from '../auth.js';
import {
  UserError, countUsers, getUserById, listUsers, createUser, resetPassword, changeOwnPassword, deleteUser,
} from '../users.js';
import { listPlexProfiles, setPlexProfile } from '../watched.js';
import { HttpError, htmlResponse, jsonResponse, redirect } from '../http/util.js';
import { loginPage, hintPage, accountPage, adminUsersPage } from '../views/account.js';
import { buildShell } from './shell.js';

const ERROR_STATUS = Object.freeze({
  USERNAME_TAKEN: 409, LAST_ADMIN: 409, NOT_FOUND: 404, THROTTLED: 429, CURRENT_WRONG: 400,
  UPSTREAM: 502, UNAVAILABLE: 503,
});

// Erfolgsmeldungen nach POST -> 303: nur feste Codes aus der Query, nie freier Text
const KONTO_OK = Object.freeze({
  pw: 'Das Passwort wurde geändert. Andere Geräte sind abgemeldet.',
});
const ADMIN_OK = Object.freeze({
  angelegt: 'Das Konto wurde angelegt. Beim ersten Anmelden muss ein neues Passwort vergeben werden.',
  pw: 'Das Passwort wurde gesetzt. Das Konto muss es beim nächsten Anmelden ändern.',
  geloescht: 'Das Konto wurde gelöscht.',
  plex: 'Das Plex-Profil ist gespeichert. Der Gesehen-Status wird jetzt geholt.',
  plexaus: 'Das Konto ist mit keinem Plex-Profil verknüpft.',
});
const okText = (map, ctx) => {
  const code = ctx.query.get('ok');
  return typeof code === 'string' && Object.hasOwn(map, code) ? map[code] : '';
};

const isJsonRequest = (ctx) => String(ctx.req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json');
const str = (v) => (typeof v === 'string' ? v : '');

async function fail(ctx, err, render) {
  if (!(err instanceof UserError)) throw err;
  const status = ERROR_STATUS[err.code] ?? 400;
  const headers = err.retryAfter ? { 'Retry-After': String(err.retryAfter) } : {};
  if (isJsonRequest(ctx)) return jsonResponse({ error: err.message, code: err.code }, status, headers);
  return htmlResponse(await render(err.message), status, headers);
}

function withCookie(response, cookie) {
  return { ...response, headers: { ...response.headers, 'Set-Cookie': cookie } };
}

function parseId(ctx) {
  if (!/^\d{1,10}$/.test(ctx.params.id)) throw new HttpError(404, 'ungueltige Konto-ID');
  return Number(ctx.params.id);
}

export function registerAccountRoutes(router, { config, db, sources, jobs = null }) {
  // ------------------------------------------------------------ Anmeldung
  router.get('/login', (ctx) => {
    if (!config.baseUrlOk) {
      return htmlResponse(hintPage('Nicht konfiguriert', 'Das Portal ist noch nicht vollständig konfiguriert (BASE_URL). Details stehen im Server-Log.'), 503);
    }
    if (countUsers(db) === 0) {
      return htmlResponse(hintPage('Noch kein Konto', 'Es gibt noch kein Konto. Der erste Admin wird beim Start aus ADMIN_USER und ADMIN_PASSWORD angelegt.'), 503);
    }
    if (currentSession(ctx)) return redirect('/');
    return htmlResponse(loginPage());
  });

  router.post('/login', async (ctx) => {
    requireOrigin(ctx);
    const body = await ctx.body();
    const result = await login(db, {
      username: str(body.username),
      password: str(body.password),
      ip: ctx.ip,
      userAgent: str(ctx.req.headers['user-agent']),
      oldSessionId: readSessionId(ctx.req, config),
    });
    if (!result.ok) {
      const throttled = result.reason === 'throttled';
      const message = throttled
        ? `Zu viele Fehlversuche. Bitte warte ${result.retryAfter} Sekunden.`
        : 'Benutzername oder Passwort falsch.';
      const status = throttled ? 429 : 401;
      const headers = throttled ? { 'Retry-After': String(result.retryAfter) } : {};
      if (isJsonRequest(ctx)) return jsonResponse({ error: message }, status, headers);
      return htmlResponse(loginPage({ error: message, username: str(body.username).slice(0, 64) }), status, headers);
    }
    const cookie = buildSessionCookie(config, result.sessionId);
    if (isJsonRequest(ctx)) return withCookie(jsonResponse({ ok: true, csrfToken: result.csrfToken }), cookie);
    return withCookie(redirect(result.user.mustChangePassword ? '/konto' : '/'), cookie);
  });

  router.post('/logout', async (ctx) => {
    await requireCsrf(ctx, { allowMustChange: true });
    logout(db, readSessionId(ctx.req, config));
    const cookie = clearSessionCookie(config);
    if (isJsonRequest(ctx)) return withCookie(jsonResponse({ ok: true }), cookie);
    return withCookie(redirect('/login'), cookie);
  });

  // ------------------------------------------------------------ eigenes Konto
  router.get('/konto', (ctx) => {
    const s = requireUser(ctx, { allowMustChange: true });
    return htmlResponse(accountPage({ shell: buildShell({ db, config }, s, 'konto'), success: okText(KONTO_OK, ctx) }));
  });

  router.post('/konto/passwort', async (ctx) => {
    const { user, session, body } = await requireCsrf(ctx, { allowMustChange: true });
    const render = (error = '', success = '') => accountPage({
      shell: buildShell({ db, config }, { user: getUserById(db, user.id), session }, 'konto'), error, success,
    });
    if (str(body.new_password) !== str(body.new_password2 ?? body.new_password)) {
      return htmlResponse(render('Die beiden neuen Passwörter sind nicht gleich.'), 400);
    }
    try {
      await changeOwnPassword(db, user.id, str(body.current_password), str(body.new_password), {
        keepSessionHash: session.idHash, ip: ctx.ip,
      });
    } catch (err) {
      return fail(ctx, err, render);
    }
    if (isJsonRequest(ctx)) return jsonResponse({ ok: true });
    return redirect('/konto?ok=pw');
  });

  // ------------------------------------------------------------ Kontenverwaltung (Admin)
  const adminPost = (ctx) => requireAdminCsrf(ctx);
  const usersPage = async (s, error = '', success = '') => adminUsersPage({
    // rendert auch bei plex.tv-Ausfall (dann Hinweis statt Liste)
    plex: await listPlexProfiles(db, sources.plexHome),
    shell: buildShell({ db, config }, s, 'verwaltung'), users: listUsers(db),
    now: Math.floor(Date.now() / 1000), tz: config.tz, error, success,
  });

  router.get('/admin/konten', async (ctx) => {
    const s = requireAdmin(ctx);
    return htmlResponse(await usersPage(s, '', okText(ADMIN_OK, ctx)));
  });

  router.post('/admin/konten', async (ctx) => {
    const s = await adminPost(ctx);
    const { body } = s;
    try {
      const created = await createUser(db, {
        username: str(body.username),
        password: str(body.password),
        role: str(body.role) || 'user',
        displayName: str(body.display_name),
      });
      if (isJsonRequest(ctx)) return jsonResponse({ ok: true, user: created }, 201);
      return redirect('/admin/konten?ok=angelegt');
    } catch (err) {
      return fail(ctx, err, (m) => usersPage(s, m));
    }
  });

  router.post('/admin/konten/:id/passwort', async (ctx) => {
    const s = await adminPost(ctx);
    const id = parseId(ctx);
    if (id === s.user.id) {
      return htmlResponse(await usersPage(s, 'Das eigene Passwort änderst du unter „Konto“.'), 400);
    }
    try {
      await resetPassword(db, id, str(s.body.new_password));
      if (isJsonRequest(ctx)) return jsonResponse({ ok: true });
      return redirect('/admin/konten?ok=pw');
    } catch (err) {
      return fail(ctx, err, (m) => usersPage(s, m));
    }
  });

  router.post('/admin/konten/:id/plex', async (ctx) => {
    const s = await adminPost(ctx);
    const id = parseId(ctx);
    const value = s.body.home_user_id;
    try {
      // fehlt das Feld (gesperrte Option ausgewaehlt), darf nichts getrennt werden
      if (typeof value !== 'string') throw new UserError('INVALID', 'Bitte ein Plex-Profil wählen.');
      const r = await setPlexProfile(db, sources.plexHome, id, value);
      // sofort abgleichen, aber nicht darauf warten
      if (r.linked) jobs?.syncWatchedNow(id);
      if (isJsonRequest(ctx)) return jsonResponse({ ok: true, linked: r.linked });
      return redirect(`/admin/konten?ok=${r.linked ? 'plex' : 'plexaus'}`);
    } catch (err) {
      return fail(ctx, err, (m) => usersPage(s, m));
    }
  });

  router.get('/admin/konten/:id/plex', () => redirect('/admin/konten'));

  router.post('/admin/konten/:id/loeschen', async (ctx) => {
    const s = await adminPost(ctx);
    const id = parseId(ctx);
    try {
      deleteUser(db, id, { actingUserId: s.user.id });
      if (isJsonRequest(ctx)) return jsonResponse({ ok: true });
      return redirect('/admin/konten?ok=geloescht');
    } catch (err) {
      return fail(ctx, err, (m) => usersPage(s, m));
    }
  });
}
