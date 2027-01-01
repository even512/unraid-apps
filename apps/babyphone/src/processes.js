// Bruecke (Kamera -> RTSP) und go2rtc (RTSP -> Browser) als Kindprozesse: starten, auf Bereitschaft warten,
// nach Absturz mit wachsender Wartezeit neu starten, sauber beenden. Feste Argumente, nichts aus Eingaben.
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { errorCode, log } from './log.js';
import { SESSION_FILE, writeFileAtomic } from './session-file.js';

const GO2RTC_FILE = 'go2rtc.yaml';
const MAX_LINE = 8192;

const DEFAULT_TIMINGS = {
  bridgeReady: 60_000,
  go2rtcReady: 20_000,
  probe: 200,
  kill: 5_000,
  backoffBase: 1_000,
  backoffMax: 60_000,
  stable: 60_000, // so lange Laufzeit loescht die Fehlerzahl
};

/** RTSP-Pfad aus der Zeile "Camera registered: id=<id> name=<name> path=/<pfad>" der Bruecke. */
export function parseCameraPath(line, cameraId) {
  const m = /Camera registered: id=(\S+) name=.* path=\/(.+)$/.exec(line);
  return m && m[1] === cameraId ? m[2] : null;
}

/** JSON ist gueltiges YAML. Der Pfad wird ganz kodiert: go2rtc deutet sonst `#` und `${...}`. */
export function go2rtcConfig({ go2rtcPort, bridgePort }, cameraPath) {
  return JSON.stringify({
    app: { modules: ['api', 'ws', 'rtsp', 'mp4'] },
    api: { listen: `127.0.0.1:${go2rtcPort}` },
    rtsp: { listen: '' },
    log: { level: 'error' },
    streams: {
      // timeout: Die Bruecke braucht beim Rueckfall auf WebRTC rund 20 s. backchannel=0: nie Gegensprechen.
      baby: `rtsp://127.0.0.1:${bridgePort}/${encodeURIComponent(cameraPath)}#timeout=40#backchannel=0`,
    },
  }, null, 2);
}

export class Processes extends EventEmitter {
  #session = null;
  #children = new Set();
  #wake = () => {};
  #loop = null;
  #reason = null;

  constructor({ config, spawn = nodeSpawn, timings = {} }) {
    super();
    this.config = config;
    this.spawn = spawn;
    this.t = { ...DEFAULT_TIMINGS, ...timings };
    this.ready = false;
    this.failures = 0;
    this.bridgeStarts = 0; // jeder Start liest die Sitzungsdatei neu
  }

  get running() {
    return this.#session !== null;
  }

  /** Mit dieser Sitzung laufen. Laeuft schon etwas, wird es ersetzt. */
  start(session) {
    this.#session = session;
    this.failures = 0;
    if (this.#loop) this.restart('Sitzung');
    else this.#loop = this.#run().finally(() => { this.#loop = null; });
  }

  /** Beide neu starten, auch aus einer Wartezeit heraus. */
  restart(reason) {
    if (!this.#loop) return;
    this.#reason = reason;
    this.#setReady(false);
    this.#wake();
  }

  async stop() {
    this.#session = null;
    this.#setReady(false);
    this.#wake();
    await this.#loop;
  }

  /** Notbremse beim Prozessende: nichts zuruecklassen. */
  killAll() {
    for (const child of this.#children) child.kill('SIGKILL');
  }

  #setReady(ready) {
    if (this.ready === ready) return;
    this.ready = ready;
    this.emit('change');
  }

  async #run() {
    while (this.#session) {
      this.#reason = null;
      const startedAt = Date.now();
      let wanted = false;
      const own = [];
      const ended = this.#interrupted();
      const starting = this.#bringUp(own, ended);
      try {
        await Promise.race([starting, ended]);
        if (this.#session && !this.#reason) {
          this.#setReady(true);
          log.info('Kamera-Bruecke und Videoserver laufen');
          await Promise.race([...own.map((c) => c.exited), ended]);
        }
        wanted = Boolean(this.#reason) || !this.#session;
        if (!wanted) log.warn('Ein Videoprogramm hat sich beendet', { program: own.find((c) => c.done)?.label });
      } catch (err) {
        wanted = Boolean(this.#reason) || !this.#session;
        if (!wanted) log.warn('Videoprogramme nicht gestartet', { code: errorCode(err) });
      }
      this.#setReady(false);
      if (this.#reason) log.info('Videoprogramme werden neu gestartet', { reason: this.#reason });
      const uptime = Date.now() - startedAt;
      // Erst go2rtc, dann die Bruecke: So meldet sich go2rtc noch bei ihr ab
      for (const child of [...own].reverse()) await this.#terminate(child);
      await starting.catch(() => {}); // ein abgebrochener Start darf nichts nachreichen
      for (const child of own) await this.#terminate(child);
      if (wanted || this.#reason || !this.#session) continue;
      if (uptime > this.t.stable) this.failures = 0;
      this.failures += 1;
      this.emit('change');
      await this.#pause(Math.min(this.t.backoffMax, this.t.backoffBase * 2 ** (this.failures - 1)));
    }
  }

  /** Erfuellt sich bei restart() und stop(). */
  #interrupted() {
    return new Promise((resolve) => { this.#wake = resolve; });
  }

  async #pause(ms) {
    let timer;
    await Promise.race([new Promise((resolve) => { timer = setTimeout(resolve, ms); }), this.#interrupted()]);
    clearTimeout(timer);
  }

  async #bringUp(own, ended) {
    const { config } = this;
    const cameraId = this.#session.cameras[0].camera_id;
    let cancelled = false;
    ended.then(() => { cancelled = true; });

    let cameraPath = null;
    let serving;
    const isServing = new Promise((resolve) => { serving = resolve; });
    this.bridgeStarts += 1;
    const bridge = this.#launch('bridge', config.bridgeBin, [
      'addon', '--config', path.join(config.dataDir, SESSION_FILE), '--bind', 'localhost', '--cloud-transport', 'imm',
    ], (line) => {
      cameraPath ??= parseCameraPath(line, cameraId);
      if (/Serving \d+ cameras on port/.test(line)) serving();
    });
    own.push(bridge);
    await this.#within(this.t.bridgeReady, isServing, bridge);
    if (!cameraPath) throw Object.assign(new Error('kein Pfad'), { code: 'NO_CAMERA_PATH' });
    if (cancelled) return;

    const file = path.join(config.dataDir, GO2RTC_FILE);
    writeFileAtomic(file, go2rtcConfig(config, cameraPath));
    const go2rtc = this.#launch('go2rtc', config.go2rtcBin, ['-config', file]);
    own.push(go2rtc);
    const answering = (async () => {
      while (!cancelled && !go2rtc.done) {
        const ok = await fetch(`http://127.0.0.1:${config.go2rtcPort}/api`, { signal: AbortSignal.timeout(2000) })
          .then(async (r) => { await r.arrayBuffer(); return r.ok; }, () => false);
        if (ok) return;
        await new Promise((resolve) => { setTimeout(resolve, this.t.probe); });
      }
    })();
    await this.#within(this.t.go2rtcReady, answering, go2rtc);
  }

  /** Auf Bereitschaft warten; Ende des Programms oder Zeitlimit ist ein Fehler. */
  async #within(ms, ready, child) {
    let timer;
    const limit = new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('Zeitlimit'), { code: `${child.label}_TIMEOUT` })), ms);
    });
    const died = child.exited.then(() => { throw Object.assign(new Error('beendet'), { code: `${child.label}_EXITED` }); });
    try {
      await Promise.race([ready, died, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  #launch(label, bin, args, onLine = null) {
    // Bewusst nicht die eigene Umgebung: Darin steht das Passwort der Seite
    const env = { PATH: process.env.PATH ?? '', HOME: this.config.dataDir, TZ: this.config.timeZone };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const proc = this.spawn(bin, args, { cwd: this.config.dataDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const child = { label, proc, done: false, exited: null };
    child.exited = new Promise((resolve) => {
      const end = () => {
        child.done = true;
        this.#children.delete(proc);
        resolve();
      };
      proc.once('exit', end);
      proc.once('error', (err) => {
        log.error('Videoprogramm laesst sich nicht starten', { program: label, code: errorCode(err) });
        if (proc.pid === undefined) end();
      });
    });
    if (proc.pid !== undefined) this.#children.add(proc);
    proc.stderr?.resume();
    if (onLine) {
      let rest = '';
      proc.stdout?.setEncoding('utf8').on('data', (chunk) => {
        const lines = (rest + chunk).split(/\r?\n/);
        rest = lines.pop().slice(-MAX_LINE);
        lines.forEach((line) => onLine(line));
      });
    } else {
      proc.stdout?.resume();
    }
    return child;
  }

  async #terminate(child) {
    if (child.done) return;
    child.proc.kill('SIGTERM');
    const timer = setTimeout(() => child.proc.kill('SIGKILL'), this.t.kill);
    await child.exited;
    clearTimeout(timer);
  }
}
