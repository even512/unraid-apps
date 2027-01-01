// HTTP-Seite: Anmeldung, Zustand, Musik, Kamera verbinden, Oberflaeche. Vertrag: docs/schnittstelle.md
import http from 'node:http';
import { ConnectionGuard } from './connections.js';
import { errorCode, log } from '../log.js';
import { CommandError, parseMusicCommand } from '../device.js';
import { LoginError } from '../tuya/login.js';
import { sameOrigin } from './auth.js';
import { isAllowedHost } from './hosts.js';
import { LoginThrottle } from './throttle.js';

const BODY_LIMIT = 4 * 1024;
const MAX_EVENT_STREAMS = 32;
const MAX_EVENT_BACKLOG = 64 * 1024;
const RESTART_PAUSE_MS = 5_000;

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; media-src 'self' blob:; connect-src 'self'; img-src 'self' data:; "
    + "style-src 'self'; script-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cache-Control': 'no-store',
};

const UNKNOWN_HOST = `Diese Adresse ist dem Babyphone nicht bekannt.

Rufe die Seite über die IP-Adresse des Servers auf. Soll sie unter einem eigenen Namen erreichbar sein, trage
diesen Namen beim Container in die Variable ALLOWED_HOSTS ein und starte ihn neu.
`;

const STATUS = {
  invalid_input: 400, wrong_credentials: 400, wrong_code: 400, code_expired: 400, no_camera: 404, unknown_track: 404,
  not_connected: 409, too_many_attempts: 429, cloud_unreachable: 502,
};

class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code);
    Object.assign(this, { status, code, extra });
  }
}

async function readBody(req) {
  const tooLarge = () => new HttpError(413, 'invalid_input');
  if (Number(req.headers['content-length'] ?? 0) > BODY_LIMIT) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** JSON-Objekt aus dem Rumpf. Der Inhaltstyp ist Pflicht: Ein fremdes Formular kann ihn nicht setzen. */
async function readJson(req) {
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'invalid_input');
  const raw = await readBody(req);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_input');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_input');
  return body;
}

export function createApp({ auth, camera, device, stream, files, service, allowedHosts = [], timings = {} }) {
  const throttle = new LoginThrottle();
  const eventStreams = new Set();
  let restartedAt = 0;

  const status = () => ({ camera: camera.snapshot(), ...device.snapshot(), viewers: stream.usage, serverTime: Date.now() });

  // ---------------------------------------------------------------- Routen. Rueckgabe: [Status, Rumpf, Kopfzeilen]

  const open = {
    'GET /health': () => [200, { ok: true }],

    'GET /api/session': (req) => {
      const session = auth.session(req);
      const headers = session?.renew ? { 'Set-Cookie': auth.issue(session.id) } : {};
      return [200, {
        configured: auth.configured,
        loggedIn: session !== null,
        ...(auth.passwordProblem ? { passwordProblem: auth.passwordProblem } : {}),
      }, headers];
    },

    'POST /api/login': async (req) => {
      const { password } = await readJson(req);
      if (!auth.configured) throw new HttpError(503, 'not_configured');
      const ip = req.socket.remoteAddress;
      // Ab hier ohne Unterbrechung: Gleichzeitige Versuche koennen die Bremse nicht ueberholen
      const retryAfter = throttle.wait(ip);
      if (retryAfter > 0) throw new HttpError(429, 'too_many_attempts', { retryAfter });
      if (!auth.checkPassword(password)) {
        throttle.failed(ip);
        log.warn('Falsches Passwort an der Seite');
        throw new HttpError(401, 'wrong_password');
      }
      throttle.succeeded(ip);
      return [204, null, { 'Set-Cookie': auth.issue() }];
    },
  };

  const closed = {
    'POST /api/logout': async (req, session) => {
      await readBody(req);
      auth.revoke(session.id);
      stream.closeSession(session.id);
      for (const s of eventStreams) if (s.sessionId === session.id) s.res.end();
      return [204, null, { 'Set-Cookie': auth.clear() }];
    },

    'GET /api/status': () => [200, status()],
    'GET /api/events': (req, session, res) => openEvents(req, session, res),

    'POST /api/camera/login': async (req, session) => {
      const { email, password, country } = await readJson(req);
      await service.cameraLogin({ email, password, country, owner: session.id });
      return [200, { next: 'code' }];
    },

    'POST /api/camera/code': async (req, session) => {
      const { code } = await readJson(req);
      return [200, { next: 'done', cameraName: await service.cameraCode({ code, owner: session.id }) }];
    },

    'POST /api/camera/restart': async (req) => {
      await readBody(req);
      if (Date.now() - restartedAt >= RESTART_PAUSE_MS) {
        service.restartCamera();
        restartedAt = Date.now();
      }
      return [202, {}];
    },

    'GET /api/music/tracks': async () => [200, { tracks: await device.tracks() }],

    'POST /api/music': async (req) => {
      const command = parseMusicCommand(await readJson(req));
      if (!command) throw new HttpError(400, 'invalid_input');
      return [200, await device.command(command)];
    },

    'GET /api/stream': () => { throw new HttpError(426, 'invalid_input'); },
  };

  // ---------------------------------------------------------------- Ereignisstrom

  /** Ohne die staendig laufenden Werte: Sonst waere jede Sekunde eine Aenderung. */
  function essence() {
    const s = status();
    return JSON.stringify([{ ...s.camera, lastMediaAt: 0 }, s.climate, { ...s.music, remainingSeconds: 0 }, s.viewers]);
  }

  function push(target, event, data) {
    target.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    if (target.res.writableLength > MAX_EVENT_BACKLOG) target.res.destroy();
  }

  function openEvents(req, session, res) {
    if (eventStreams.size >= MAX_EVENT_STREAMS) throw new HttpError(503, 'too_many_attempts');
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    const target = { res, sessionId: session.id };
    eventStreams.add(target);
    res.on('close', () => eventStreams.delete(target));
    push(target, 'status', status());
    return null;
  }

  let lastEssence = '';
  const broadcast = () => {
    const now = essence();
    if (now === lastEssence) return;
    lastEssence = now;
    for (const target of eventStreams) push(target, 'status', status());
  };
  camera.on('change', broadcast);
  device.on('change', broadcast);
  stream.onChange = broadcast;
  const pingTimer = setInterval(() => {
    device.tick();
    for (const target of eventStreams) {
      push(target, 'ping', {});
      // Laufende Werte (letztes Bild, Restzeit) gehen nur im Takt mit
      if (camera.viewerCount > 0 || device.snapshot().music.remainingSeconds > 0) push(target, 'status', status());
    }
  }, timings.ping ?? 5_000);

  // ---------------------------------------------------------------- Server

  function send(req, res, code, body, headers = {}) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body === null ? '' : JSON.stringify(body));
    const all = { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...headers };
    if (code === 204 || code === 304) delete all['Content-Type'];
    else all['Content-Length'] = buf.length;
    // Bricht die Antwort einen Rumpf ab, den niemand liest, muss die Verbindung zu
    if (!req.complete) all.Connection = 'close';
    res.writeHead(code, all);
    res.end(req.method === 'HEAD' || code === 204 || code === 304 ? undefined : buf);
  }

  function toHttpError(err) {
    if (err instanceof HttpError) return err;
    if (err instanceof LoginError || err instanceof CommandError) {
      return new HttpError(STATUS[err.code] ?? 500, err.code, err.retryAfter ? { retryAfter: err.retryAfter } : {});
    }
    return new HttpError(500, 'internal');
  }

  async function handle(req, res) {
    const pathname = (req.url ?? '').split(/[?#]/)[0];
    if (pathname !== '/health' && !isAllowedHost(req.headers.host, allowedHosts)) {
      send(req, res, 421, Buffer.from(UNKNOWN_HOST), { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    const session = auth.session(req);
    if (session) guard.trust(req.socket);
    const file = req.method === 'GET' || req.method === 'HEAD' ? files.get(pathname) : null;
    if (file) {
      const headers = { 'Content-Type': file.type, 'Cache-Control': 'no-cache', ETag: file.etag };
      const fresh = req.headers['if-none-match'] === file.etag;
      send(req, res, fresh ? 304 : 200, file.body, headers);
      return;
    }

    const route = `${req.method} ${pathname}`;
    const isOpen = Object.hasOwn(open, route);
    if (!isOpen && pathname.startsWith('/api/') && !session) throw new HttpError(401, 'not_logged_in');
    const handler = isOpen ? open[route] : Object.hasOwn(closed, route) && closed[route];
    if (!handler) throw new HttpError(404, 'not_found');
    if (req.method !== 'GET' && !sameOrigin(req)) throw new HttpError(403, 'bad_origin');

    const result = isOpen ? await handler(req) : await handler(req, session, res);
    if (result) send(req, res, ...result);
  }

  const guard = new ConnectionGuard();
  const server = http.createServer({ maxHeaderSize: 16 * 1024, connectionsCheckingInterval: 5_000 }, (req, res) => {
    guard.busy(req.socket, res);
    handle(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const known = toHttpError(err);
      if (known.status === 500) log.error('Anfrage fehlgeschlagen', { code: errorCode(err) });
      const headers = known.extra.retryAfter ? { 'Retry-After': String(known.extra.retryAfter) } : {};
      send(req, res, known.status, { error: known.code, ...known.extra }, headers);
    });
  });
  server.on('connection', (socket) => guard.add(socket));
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 512; // weit ueber dem, was Unangemeldete belegen duerfen
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    else socket.destroy();
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const refuse = (code, error) => {
      const body = JSON.stringify({ error });
      socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nConnection: close\r\nContent-Type: application/json\r\n`
        + `Content-Length: ${body.length}\r\n\r\n${body}`);
      setTimeout(() => socket.destroy(), 2_000).unref();
    };
    const { headers } = req;
    if (req.method !== 'GET' || (req.url ?? '').split('?')[0] !== '/api/stream') return refuse(404, 'not_found');
    if (!isAllowedHost(headers.host, allowedHosts)) return refuse(421, 'unknown_host');
    const session = auth.session(req);
    if (!session) return refuse(401, 'not_logged_in');
    if (!sameOrigin(req)) return refuse(403, 'bad_origin');
    if (!/^websocket$/i.test(headers.upgrade ?? '') || headers['sec-websocket-version'] !== '13'
      || !/^[A-Za-z0-9+/]{22}==$/.test(headers['sec-websocket-key'] ?? '')) return refuse(400, 'invalid_input');
    if (stream.full) return refuse(503, 'too_many_viewers');
    if (!service.streamReady()) {
      camera.demand();
      return refuse(503, 'not_ready');
    }
    guard.trust(socket);
    return stream.accept(req, socket, head, session.id);
  });

  return {
    server,
    listen: (port, host) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(server.address());
      });
    }),
    async close() {
      clearInterval(pingTimer);
      stream.onChange = () => {};
      camera.off('change', broadcast);
      device.off('change', broadcast);
      stream.closeAll();
      for (const { res } of eventStreams) res.end();
      await new Promise((resolve) => {
        server.close(resolve);
        setTimeout(() => server.closeAllConnections(), 1_000).unref();
      });
    },
  };
}
