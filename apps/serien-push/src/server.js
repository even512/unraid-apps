// HTTP-Server: Router, Sicherheits-Header, Limits, statische Whitelist, Fehlerseiten.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, secretsOf, describeConfig } from './config.js';
import { openDatabase } from './db.js';
import { log, registerSecrets } from './log.js';
import { Router } from './http/router.js';
import { applySecurityHeaders } from './http/security.js';
import { clientInfo } from './http/proxy.js';
import { createStaticHandler, DEFAULT_WEB_DIR } from './http/static.js';
import {
  HttpError, BODY_LIMIT, parseBody, statusText, htmlResponse, jsonResponse, redirect,
} from './http/util.js';
import { registerAccountRoutes } from './routes/account.js';
import { registerApiRoutes } from './routes/api.js';
import { registerPushRoutes } from './routes/push.js';
import { registerPageRoutes } from './routes/pages.js';
import { createSources } from './sync.js';
import { createJobs, instrumentSources } from './jobs.js';
import { loadOrCreateVapidKeys, createPushSender, VapidKeyError } from './webpush.js';
import { createDelivery } from './push-delivery.js';
import { ensureInitialAdmin } from './users.js';
import { dummyHash } from './password.js';
import { cleanupExpired } from './auth.js';
import { renderErrorPage } from './views/layout.js';
import { hintPage } from './views/account.js';

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);

function wantsJson(pathname, req) {
  if (pathname.startsWith('/api/')) return true;
  const accept = String(req.headers.accept ?? '');
  return accept.includes('application/json') && !accept.includes('text/html');
}

/** Antwort-Objekt {status, headers, body} schreiben. */
function send(req, res, r) {
  const body = r.body ?? '';
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
  res.statusCode = r.status ?? 200;
  const noBody = res.statusCode === 204 || res.statusCode === 304;
  if (!noBody) res.setHeader('Content-Length', buf.length);
  if (res.statusCode === 413) res.setHeader('Connection', 'close');
  res.end(noBody || req.method === 'HEAD' ? undefined : buf);
}

function errorResponse(status, pathname, req, headers = {}) {
  const text = statusText(status);
  if (wantsJson(pathname, req)) return jsonResponse({ error: text }, status, headers);
  return htmlResponse(renderErrorPage(status, text), status, headers);
}

/**
 * App bauen, ohne zu lauschen. Tests und start() nutzen dieselbe Funktion.
 * @param {{config: object, db?: object|null, webDir?: string, sources?: object|null, jobs?: object|null,
 *   push?: {publicKey: string, delivery: object}|null}} deps
 */
export function createApp({ config, db = null, webDir = DEFAULT_WEB_DIR, sources = null, jobs = null, push = null }) {
  const router = new Router();
  router.get('/health', () => jsonResponse({ ok: true }));
  if (db) {
    // Ein Quellen-Objekt fuer alle Routen (und in start() auch fuer die Jobs): gemeinsame Token-Map der Plex-Profile
    const src = sources ?? createSources(config);
    registerPageRoutes(router, { config, db, sources: src, jobs, pushAvailable: Boolean(push) });
    registerAccountRoutes(router, { config, db, sources: src, jobs });
    registerApiRoutes(router, { config, db, sources: src, jobs, pushAvailable: Boolean(push) });
    registerPushRoutes(router, { config, db, push });
  } else {
    router.get('/', () => htmlResponse(hintPage('DropWatch', 'Das Portal ist gerade nicht bereit.')));
  }
  const statics = createStaticHandler(webDir);
  const closeHooks = [];

  async function handle(req, res) {
    let pathname = '/';
    try {
      const client = clientInfo(req, config.trustedProxies);
      applySecurityHeaders(res, { proto: client.proto });

      const target = req.url ?? '';
      if (!/^\/(?!\/)/.test(target)) throw new HttpError(400, 'Anfrageziel ungueltig');
      const cut = target.search(/[?#]/);
      pathname = cut === -1 ? target : target.slice(0, cut);
      const rawQuery = cut !== -1 && target[cut] === '?' ? target.slice(cut + 1).split('#')[0] : '';

      if (!KNOWN_METHODS.has(req.method)) {
        throw new HttpError(405, 'Methode unbekannt', { Allow: 'GET, HEAD, POST' });
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && statics.has(pathname)) {
        const r = await statics.serve(pathname, req);
        if (r) return send(req, res, r);
      }

      const m = router.match(req.method, pathname);
      if (!m) throw new HttpError(404, 'keine Route');
      if (m.allowed) throw new HttpError(405, 'Methode nicht erlaubt', { Allow: m.allowed.join(', ') });

      let bodyPromise = null;
      const ctx = {
        req,
        res,
        config,
        db,
        pathname,
        query: new URLSearchParams(rawQuery),
        params: m.params,
        ip: client.ip,
        proto: client.proto,
        // Gegenstelle, die X-Forwarded-For schickt, ohne TRUSTED_PROXY zu sein (nur die Socket-Adresse)
        untrustedProxy: !client.viaProxy && req.headers['x-forwarded-for'] !== undefined ? client.ip : null,
        body: (limit = BODY_LIMIT) => {
          bodyPromise ??= parseBody(req, limit);
          return bodyPromise;
        },
      };
      const result = await m.handler(ctx);
      if (res.writableEnded) return undefined;
      return send(req, res, result ?? { status: 204, headers: {}, body: '' });
    } catch (err) {
      if (res.headersSent || res.writableEnded) {
        res.destroy();
        return undefined;
      }
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500 && !(err instanceof HttpError && status === 503)) {
        log.error('Anfrage fehlgeschlagen', { method: req.method, path: pathname, error: err });
      }
      // z. B. nicht angemeldet: Browser zur Anmeldeseite leiten, API-Clients bekommen den Status
      if (err instanceof HttpError && err.location && !wantsJson(pathname, req) && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        return send(req, res, redirect(err.location));
      }
      return send(req, res, errorResponse(status, pathname, req, err instanceof HttpError ? err.headers : {}));
    }
  }

  const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
    handle(req, res).catch((err) => {
      log.error('Unbehandelter Fehler im Request-Handler', { error: err });
      res.destroy();
    });
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 256; // Grundschutz gegen Verbindungsflut
  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });

  return {
    server,
    router,
    /** Funktion, die beim Herunterfahren vor dem Schliessen der DB laeuft (z. B. Jobs stoppen). */
    onClose: (fn) => closeHooks.push(fn),
    listen: (port, host) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(server.address());
      });
    }),
    async close() {
      for (const fn of closeHooks) {
        try {
          await fn();
        } catch (err) {
          log.error('Fehler beim Herunterfahren', { error: err });
        }
      }
      await new Promise((resolve) => {
        const force = setTimeout(() => server.closeAllConnections(), 5000);
        force.unref();
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        server.closeIdleConnections();
      });
      if (db?.isOpen) db.close();
    },
  };
}

/** Web-Push vorbereiten. Ohne brauchbaren Schluessel laeuft das Portal ohne Push weiter (null). */
export function setupPush({ db, config }) {
  try {
    const keys = loadOrCreateVapidKeys(config.dataDir);
    if (keys.created) {
      log.info('VAPID-Schluessel erzeugt');
      // Alte Abos sind an den verlorenen Schluessel gebunden und koennen nichts mehr empfangen
      const { changes } = db.run('DELETE FROM push_subscriptions');
      if (changes) log.warn('Neuer VAPID-Schluessel: alte Abos geloescht, Geraete muessen Benachrichtigungen neu aktivieren', { devices: changes });
    }
    return { publicKey: keys.publicKey, delivery: createDelivery({ db, sender: createPushSender({ config, keys }) }) };
  } catch (err) {
    if (!(err instanceof VapidKeyError)) throw err;
    log.error(`Push ist aus: ${err.message}`);
    return null;
  }
}

/** Konfiguration lesen, DB oeffnen, lauschen, Signale behandeln. */
export async function start(env = process.env) {
  const config = loadConfig(env);
  registerSecrets(secretsOf(config));
  for (const p of config.problems) {
    log[p.level === 'error' ? 'error' : p.level === 'warn' ? 'warn' : 'info'](p.message, { code: p.code });
  }
  log.info('DropWatch startet', describeConfig(config));

  let db;
  try {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    db = openDatabase(path.join(config.dataDir, 'serien-push.sqlite'));
  } catch (err) {
    log.error('Datenbank konnte nicht geoeffnet werden', { error: err, dataDir: config.dataDir });
    process.exitCode = 1;
    return null;
  }

  try {
    await dummyHash(); // vorberechnen: erste Anmeldung mit unbekanntem Konto soll nicht langsamer sein
    await ensureInitialAdmin(db, config);
    cleanupExpired(db);
  } catch (err) {
    log.error('Konten-Initialisierung fehlgeschlagen', { error: err });
    db.close();
    process.exitCode = 1;
    return null;
  }

  // Zeitplan (Sync, Gesehen-Abgleich, Erkennung, Sicherung, Aufraeumen) laeuft in jobs.js.
  // Dieselben Quellen (inkl. plexHome-Token-Map) bekommen Routen und Jobs.
  const sources = instrumentSources(db, createSources(config));
  const push = setupPush({ db, config });
  const jobs = createJobs({
    db, config, sources, backupDir: path.join(config.dataDir, 'backups'),
    onEvents: () => { push?.delivery.kick(); }, // nicht warten: Jobs sollen nicht am Push haengen
  });
  const app = createApp({ config, db, sources, jobs, push });
  app.onClose(() => jobs.stop());
  if (push) app.onClose(() => push.delivery.stop());
  const host = config.isLocalDev ? '127.0.0.1' : '0.0.0.0';
  try {
    await app.listen(config.port, host);
  } catch (err) {
    log.error('Server konnte nicht lauschen', { error: err, port: config.port });
    db.close();
    process.exitCode = 1;
    return null;
  }
  log.info('DropWatch laeuft', { host, port: config.port });
  jobs.start();
  push?.delivery.kick(); // beim letzten Lauf liegengebliebene Ereignisse nachholen

  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    log.info('Herunterfahren', { signal });
    app.close().then(
      () => process.exit(0),
      (err) => {
        log.error('Herunterfahren fehlgeschlagen', { error: err });
        process.exit(1);
      },
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  return app;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(fs.realpathSync(entry)).href) {
  start();
}
