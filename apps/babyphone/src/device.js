// Temperatur und Musik der Kamera ueber die Tuya-Cloud: regelmaessig lesen, Musik steuern.
// Geschrieben werden ausschliesslich die Musikwerte 201, 202, 209, 243 und 244.
import { EventEmitter } from 'node:events';
import { errorCode, log } from './log.js';
import { TuyaClient, TuyaError } from './tuya/client.js';

const DPS = {
  control: '201', play: '202', temperature: '207', volume: '209',
  timerOn: '243', timer: '244', state: '246', current: '248',
};
const BIZ_CODE = 'phi-no-bm';
const MAX_TIMER = 5400;
const MAX_QUEUED = 5;

// Namen und Gruppen aus const.py der Vorlage; der Katalog der Cloud nennt keine Gruppe
const GROUPS = {
  lullabies: ['Baa Baa Black Sheep', "Brahms' Lullaby", 'Rock-a-Bye Baby', 'Golden Slumbers', 'Hush Little Baby'],
  noise: ["Mother's Shh", 'Calming River', 'Heartbeat', 'Vacuum Cleaner', 'White Noise'],
  nature_sounds: ['Garden Bird Song', 'Valley Wind', 'Ocean Shore', 'Night-time Nature', 'Rain Shower'],
};
const normalName = (name) => name.replaceAll('\u2019', "'").toLowerCase().trim();
const KNOWN = new Map(Object.entries(GROUPS).flatMap(([group, names]) => names.map((name) => [normalName(name), { name, group }])));

const DEFAULT_TIMINGS = {
  poll: 60_000,
  pollPlaying: 15_000,
  afterCommand: 3_000,
  recheckSession: 10_000, // abgelaufene Sitzung erst beim zweiten Mal glauben
  expired: 300_000,
  backoffMax: 300_000,
  stale: 180_000,
  catalogue: 30 * 60_000,
};

export class CommandError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const isKey = (v) => typeof v === 'string' && /^[\x21-\x7e]{1,128}$/.test(v);
const isSeconds = (v) => Number.isInteger(v) && v >= 0 && v <= 86_400;

/** Titel-Id aus DPS 248: JSON, je nach Firmware mit maskierten Anfuehrungszeichen oder doppelt verpackt. */
export function reportedTrackId(raw) {
  let value = raw;
  for (let i = 0; i < 2 && typeof value === 'string'; i += 1) {
    try {
      value = JSON.parse(value);
    } catch {
      try {
        value = JSON.parse(value.replaceAll('\\"', '"'));
      } catch {
        return null;
      }
    }
  }
  return Number.isSafeInteger(value?.id) ? value.id : null;
}

export function parseCatalogue(result) {
  const entries = (Array.isArray(result?.audioInfoVOList) ? result.audioInfoVOList : [])
    .filter((e) => Number.isSafeInteger(e?.id) && typeof e.name === 'string')
    .map((e) => ({ id: e.id, preset: Boolean(e.isPreset), name: e.name.slice(0, 80), known: KNOWN.get(normalName(e.name)) }));
  return entries.filter((e) => e.preset || e.known)
    .map((e) => ({ id: e.id, name: e.known?.name ?? e.name, group: e.known?.group ?? 'lullabies' }));
}

/** Eingabe der Schnittstelle in ein Kommando uebersetzen, null wenn sie nicht genau passt. */
export function parseMusicCommand(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body).sort().join();
  if (keys === 'action' && (body.action === 'play' || body.action === 'stop')) return { type: body.action };
  if (keys === 'action,trackId' && body.action === 'play' && Number.isSafeInteger(body.trackId)) return { type: 'play', trackId: body.trackId };
  if (keys === 'volume' && Number.isInteger(body.volume) && body.volume >= 0 && body.volume <= 100) return { type: 'volume', volume: body.volume };
  if (keys === 'timerSeconds' && Number.isInteger(body.timerSeconds) && body.timerSeconds >= 0 && body.timerSeconds <= MAX_TIMER) {
    return { type: 'timer', seconds: body.timerSeconds };
  }
  return null;
}

export class Device extends EventEmitter {
  #client = null;
  #cameraId = null;
  #timer = null;
  #failures = 0;
  #rejected = 0;
  #commands = 0; // Zaehler: Eine Abfrage von vor dem Befehl darf seine Wirkung nicht ueberschreiben
  #queue = Promise.resolve();
  #queued = 0;
  #catalogue = null;
  #endsAt = null;
  #keys = { local_key: '', p2p_password: '' };
  #passwordFresh = false;
  #wasStale = true;

  constructor({ fetchImpl, timings = {}, now = Date.now }) {
    super();
    this.fetch = fetchImpl;
    this.t = { ...DEFAULT_TIMINGS, ...timings };
    this.now = now;
    this.expired = false;
    this.#clear();
  }

  #clear() {
    this.temperature = null;
    this.music = { available: false, playing: false, trackId: null, volume: null, timerSeconds: null, timerOn: false };
    this.updatedAt = null;
    this.offline = false;
    this.#endsAt = null;
    this.#catalogue = null;
    this.#failures = 0;
    this.#rejected = 0;
    this.expired = false;
  }

  start(session) {
    this.stop();
    this.#clear();
    const camera = session.cameras[0];
    this.#cameraId = camera.camera_id;
    this.#keys = { local_key: camera.local_key, p2p_password: camera.p2p_password };
    this.#passwordFresh = false;
    this.#client = new TuyaClient({
      host: session.api_host, sid: session.sid, deviceId: session.device_id, fetchImpl: this.fetch,
    });
    this.emit('change');
    this.#schedule(0);
  }

  stop() {
    clearTimeout(this.#timer);
    this.#client = null;
  }

  #schedule(ms) {
    clearTimeout(this.#timer);
    if (!this.#client) return;
    this.#timer = setTimeout(() => { void this.#poll(); }, ms);
  }

  async #poll() {
    const client = this.#client;
    const commands = this.#commands;
    try {
      const device = await client.getDevice(this.#cameraId);
      if (client !== this.#client) return;
      if (!device?.dps || typeof device.dps !== 'object') throw new TuyaError('NO_DPS');
      if (this.#failures > 0) log.info('Kamerawerte sind wieder lesbar');
      this.#failures = 0;
      this.#rejected = 0;
      this.#setExpired(false);
      this.#setOffline((device.moduleMap?.wifi?.isOnline ?? device.isOnline) === false);
      if (!this.offline) this.#read(device.dps, commands === this.#commands);
      await this.#updateKeys(client, device.localKey);
      if (client !== this.#client) return;
      this.#schedule(this.music.playing ? this.t.pollPlaying : this.t.poll);
    } catch (err) {
      if (client !== this.#client) return;
      this.#failures += 1;
      if (this.#failures === 1) log.warn('Kamerawerte nicht lesbar', { code: errorCode(err) });
      if (err instanceof TuyaError && err.sessionRejected) {
        this.#rejected += 1;
        if (this.#rejected >= 2) {
          this.#setExpired(true);
          this.#schedule(this.t.expired);
        } else this.#schedule(this.t.recheckSession);
      } else {
        this.#schedule(Math.min(this.t.backoffMax, this.t.pollPlaying * 2 ** (this.#failures - 1)));
      }
    }
    this.emit('polled');
  }

  /**
   * Schluessel und P2P-Passwort der Kamera: Ohne beide kann die Bruecke nur WebRTC. Nach einem neuen Koppeln
   * gilt ein anderer Schluessel. Das Passwort wird einmal je Start und nach jedem Schluesselwechsel geholt.
   * Ein Fehler hier zaehlt nicht als misslungene Abfrage, die naechste versucht es wieder.
   */
  async #updateKeys(client, localKey) {
    const next = { ...this.#keys };
    if (isKey(localKey) && localKey !== next.local_key) {
      next.local_key = localKey;
      this.#passwordFresh = false;
    }
    if (!this.#passwordFresh || !next.p2p_password) {
      try {
        const password = (await client.getRtcConfig(this.#cameraId))?.password;
        if (client !== this.#client) return;
        if (isKey(password)) {
          next.p2p_password = password;
          this.#passwordFresh = true;
        } else log.warn('P2P-Passwort fehlt in der Antwort der Cloud');
      } catch (err) {
        if (client !== this.#client) return;
        log.warn('P2P-Passwort nicht lesbar', { code: errorCode(err) });
      }
    }
    if (next.local_key === this.#keys.local_key && next.p2p_password === this.#keys.p2p_password) return;
    try {
      this.emit('keys', next);
      this.#keys = next;
    } catch (err) {
      this.#passwordFresh = false; // beim naechsten Mal vollstaendig neu versuchen
      log.error('Kameraschluessel nicht gespeichert', { code: errorCode(err) });
    }
  }

  #setExpired(expired) {
    if (this.expired === expired) return;
    this.expired = expired;
    if (expired) log.warn('Die Anmeldung der Kamera ist abgelaufen');
    this.emit('expired', expired);
  }

  /** Ist die Kamera nicht am Netz, liefert die Cloud ihre letzten Werte weiter. Die gelten nicht als frisch. */
  #setOffline(offline) {
    if (this.offline === offline) return;
    this.offline = offline;
    log[offline ? 'warn' : 'info'](offline ? 'Die Kamera ist laut Cloud nicht am Netz' : 'Die Kamera ist wieder am Netz');
    this.tick();
  }

  #read(dps, includeMusic) {
    const raw = dps[DPS.temperature];
    this.temperature = Number.isFinite(raw) && raw > -4000 && raw < 8000 ? Math.round(raw / 10) / 10 : null;
    if (includeMusic) {
      this.#applyMusic({
        available: DPS.state in dps || DPS.control in dps,
        playing: dps[DPS.state] === 'playing',
        trackId: reportedTrackId(dps[DPS.current]),
        volume: Number.isInteger(dps[DPS.volume]) && dps[DPS.volume] >= 0 && dps[DPS.volume] <= 100 ? dps[DPS.volume] : null,
        timerSeconds: isSeconds(dps[DPS.timer]) ? dps[DPS.timer] : null,
        timerOn: dps[DPS.timerOn] === true,
      });
    }
    this.updatedAt = this.now();
    this.#wasStale = false;
    this.emit('change');
  }

  /** Die Kamera zaehlt ihren Timer nicht sichtbar herunter. Gerechnet wird ab dem Beginn, den wir selbst sahen. */
  #applyMusic(next) {
    const before = this.music;
    const timed = next.playing && next.timerOn && next.timerSeconds > 0;
    if (!timed) this.#endsAt = null;
    else if (this.updatedAt !== null) {
      const changed = !before.playing || !before.timerOn || before.timerSeconds !== next.timerSeconds;
      if (changed) this.#endsAt = this.now() + next.timerSeconds * 1000;
    }
    this.music = next;
  }

  async tracks() {
    if (!this.#client) throw new CommandError('not_connected');
    if (this.#catalogue && this.now() - this.#catalogue.at < this.t.catalogue) return this.#catalogue.tracks;
    const client = this.#client;
    let tracks;
    try {
      tracks = parseCatalogue(await client.getAudioCatalogue(this.#cameraId, BIZ_CODE));
    } catch (err) {
      log.warn('Musikliste nicht lesbar', { code: errorCode(err) });
      if (this.#catalogue) return this.#catalogue.tracks;
      throw new CommandError('cloud_unreachable');
    }
    if (client === this.#client && tracks.length > 0) this.#catalogue = { at: this.now(), tracks };
    return tracks;
  }

  /** Befehle nacheinander ausfuehren. Liefert den erwarteten Stand, kurz darauf wird nachgelesen. */
  async command(command) {
    if (this.#queued >= MAX_QUEUED) throw new CommandError('too_many_attempts');
    this.#queued += 1;
    const run = this.#queue.then(() => this.#execute(command));
    this.#queue = run.catch(() => {});
    try {
      return await run;
    } finally {
      this.#queued -= 1;
    }
  }

  async #execute({ type, trackId, volume, seconds }) {
    if (!this.#client) throw new CommandError('not_connected');
    const change = {};
    const dps = {};
    if (type === 'play') {
      if (trackId !== undefined) {
        if (!(await this.tracks()).some((t) => t.id === trackId)) throw new CommandError('unknown_track');
        dps[DPS.play] = JSON.stringify({ bizcode: BIZ_CODE, id: trackId });
        change.trackId = trackId;
      }
      dps[DPS.control] = 'play';
      change.playing = true;
    } else if (type === 'stop') {
      dps[DPS.control] = 'stop';
      change.playing = false;
    } else if (type === 'volume') {
      change.volume = Math.max(1, volume); // Die Kamera kennt nur 1 bis 100
      dps[DPS.volume] = change.volume;
    } else if (seconds > 0) {
      dps[DPS.timerOn] = true;
      dps[DPS.timer] = seconds;
      Object.assign(change, { timerOn: true, timerSeconds: seconds });
    } else {
      dps[DPS.timerOn] = false;
      change.timerOn = false;
    }

    const client = this.#client;
    if (!client) throw new CommandError('not_connected');
    this.#commands += 1;
    try {
      await client.setDps(this.#cameraId, dps);
    } catch (err) {
      log.warn('Musikbefehl nicht angenommen', { type, code: errorCode(err) });
      this.#schedule(this.t.afterCommand);
      throw new CommandError('cloud_unreachable');
    }
    if (client !== this.#client) throw new CommandError('not_connected');
    this.#commands += 1;
    this.#applyMusic({ ...this.music, ...change });
    this.#schedule(this.t.afterCommand);
    this.emit('change');
    return this.snapshot().music;
  }

  get #stale() {
    return this.offline || this.updatedAt === null || this.now() - this.updatedAt > this.t.stale;
  }

  /** Regelmaessig aufrufen: Veralten ist ein Zeitablauf, kein Ereignis. */
  tick() {
    if (this.#stale === this.#wasStale) return;
    this.#wasStale = this.#stale;
    this.emit('change');
  }

  snapshot() {
    const { updatedAt } = this;
    const stale = this.#stale;
    let remainingSeconds = this.music.playing && this.music.timerOn ? null : 0;
    if (this.#endsAt !== null) remainingSeconds = Math.max(0, Math.ceil((this.#endsAt - this.now()) / 1000));
    return {
      climate: { temperature: this.temperature, updatedAt, stale },
      music: { ...this.music, remainingSeconds, updatedAt, stale },
    };
  }
}
