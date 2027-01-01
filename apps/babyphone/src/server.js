// Alles zusammenstecken: Sitzung der Kamera, Kindprozesse, Ueberwachung, Werteabfrage und die Seite.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Camera } from './camera.js';
import { loadConfig } from './config.js';
import { CommandError, Device } from './device.js';
import { createApp } from './http/app.js';
import { Auth } from './http/auth.js';
import { loadStatic } from './http/static.js';
import { StreamProxy } from './http/stream.js';
import { errorCode, log } from './log.js';
import { Processes } from './processes.js';
import { loadSession, protectFiles, removeLeftovers, saveSession } from './session-file.js';
import { CameraLogin } from './tuya/login.js';

const WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');

/** `fetchImpl` (Tuya-Cloud), `spawn` und `timings` ersetzen nur die Tests. */
export function createServer({ config, fetchImpl, spawn, webDir = WEB_DIR, timings = {} }) {
  const auth = new Auth(config);
  const processes = new Processes({ config, spawn, timings: timings.processes });
  const camera = new Camera({ config, processes, timings: timings.camera });
  const device = new Device({ fetchImpl, timings: timings.device });
  const login = new CameraLogin({ country: config.country, fetchImpl });
  const stream = new StreamProxy({ camera, port: config.go2rtcPort, timings: timings.stream });
  let session = null;
  let cancelWait = () => {};
  let keysSavedAt = null; // Zahl der Brueckenstarts, als neue Schluessel kamen; null: nichts offen

  device.on('expired', (expired) => camera.setExpired(expired));

  device.on('keys', (keys) => {
    const [first, ...others] = session.cameras;
    session = saveSession({ ...session, cameras: [{ ...first, ...keys }, ...others] }, config);
    log.info('Neue Kameraschluessel gespeichert');
    if (processes.running) keysSavedAt = processes.bridgeStarts;
    applyKeys();
  });

  /** Neue Schluessel gelten erst ab dem naechsten Brueckenstart. Schaut niemand zu, darf der gleich sein. */
  function applyKeys() {
    if (keysSavedAt === null) return;
    if (processes.bridgeStarts > keysSavedAt) keysSavedAt = null;
    else if (processes.ready && camera.snapshot().state === 'idle') {
      keysSavedAt = null;
      processes.restart('neue Kameraschluessel');
    }
  }
  camera.on('change', applyKeys);
  processes.on('change', applyKeys);

  function connect(next) {
    cancelWait();
    session = next;
    camera.setSession(session);
    device.start(session);
    const { local_key: key, p2p_password: password } = session.cameras[0];
    if (key && password) {
      processes.start(session);
      return;
    }
    // Erst die Schluessel holen, sonst beginnt die Bruecke mit WebRTC. Nach einem Versuch geht es so oder so los.
    const begin = () => {
      cancelWait();
      processes.start(session);
    };
    const timer = setTimeout(begin, timings.keys ?? 10_000);
    device.once('polled', begin);
    cancelWait = () => {
      clearTimeout(timer);
      device.off('polled', begin);
    };
  }

  const service = {
    cameraLogin: (input) => login.start({ ...input, deviceId: session?.device_id }),

    async cameraCode(input) {
      const result = await login.finish(input);
      let next;
      try {
        next = saveSession({ ...result, status_token: session?.status_token }, config);
      } catch (err) {
        log.error('Kamera-Sitzung konnte nicht gespeichert werden', { code: errorCode(err) });
        throw err;
      }
      if (!next) throw new CommandError('cloud_unreachable');
      log.info('Kamera verbunden');
      connect(next);
      return next.cameras[0].camera_name;
    },

    restartCamera() {
      if (!session) throw new CommandError('not_connected');
      processes.restart('von Hand');
    },

    streamReady: () => processes.ready,
  };

  const app = createApp({ auth, camera, device, stream, files: loadStatic(webDir), service, allowedHosts: config.allowedHosts, timings: timings.http });

  return {
    app,
    camera,
    processes,
    start(port = config.port, host = config.host) {
      // Ohne Passwort laeuft nur die Seite mit ihrem Hinweis, sonst nichts
      if (auth.configured) {
        camera.start();
        const stored = loadSession(config);
        if (stored) connect(stored);
      }
      return app.listen(port, host);
    },
    async stop() {
      cancelWait();
      camera.stop();
      device.stop();
      await app.close();
      await processes.stop();
    },
  };
}

export async function start(env = process.env, overrides = {}) {
  const config = loadConfig(env);
  for (const problem of config.problems) log.warn(problem);
  try {
    fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    protectFiles(config.dataDir);
    removeLeftovers(config.dataDir);
  } catch (err) {
    log.error('Datenordner nicht nutzbar', { code: errorCode(err) });
  }

  const server = createServer({ config, ...overrides });
  process.on('exit', () => server.processes.killAll());
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log.info('Babyphone wird beendet');
    setTimeout(() => process.exit(1), 9_000).unref();
    server.stop().then(() => process.exit(0), () => process.exit(1));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  try {
    const { port } = await server.start();
    log.info('Babyphone laeuft', { port });
  } catch (err) {
    log.error('Die Seite kann nicht lauschen', { code: errorCode(err) });
    await server.processes.stop();
    process.exit(1);
  }
  return server;
}
