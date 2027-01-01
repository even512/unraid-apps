// Zustand des Livebilds und Ueberwachung: Schaut jemand zu und kommen keine Videodaten, werden beide Programme
// neu gestartet. Ohne Zuschauer laeuft kein Stream.
import { EventEmitter } from 'node:events';

const DEFAULT_TIMINGS = {
  tick: 1_000,
  mediaTimeout: 10_000, // laufender Stream ohne Videodaten
  startGrace: 45_000, // erster Start: Bruecke samt Rueckfall auf WebRTC bis etwa 20 s, dazu die Anmeldung
  startGraceMax: 180_000,
  fresh: 2_000, // juengere Videodaten: Der Zuschauer ging freiwillig
  demand: 20_000, // so lange gilt jemand nach einem Abbruch noch als Zuschauer, der gleich wiederkommt
  statusWatched: 3_000,
  statusIdle: 30_000,
};
const TRANSPORTS = new Set(['imm', 'local', 'webrtc']);
const HANG_LIMIT = 3;

export class Camera extends EventEmitter {
  #viewers = new Set();
  #demandUntil = 0;
  #waitingSince = null;
  #stalls = 0;
  #down = false;
  #flowing = false;
  #state = null;
  #timer = null;
  #statusAt = 0;
  #statusBusy = false;
  #statusMisses = null; // null: /status hat in diesem Lauf noch nie geantwortet

  constructor({ config, processes, timings = {}, fetchImpl = fetch, now = Date.now }) {
    super();
    this.config = config;
    this.processes = processes;
    this.t = { ...DEFAULT_TIMINGS, ...timings };
    this.fetch = fetchImpl;
    this.now = now;
    this.session = null;
    this.expired = false;
    this.lastMediaAt = null;
    this.transport = null;
    this.since = now();
    processes.on('change', () => {
      if (!processes.ready) {
        this.#statusMisses = null;
        this.transport = null;
      }
      this.#update();
    });
    this.#update();
  }

  start() {
    this.#timer = setInterval(() => this.tick(), this.t.tick);
  }

  stop() {
    clearInterval(this.#timer);
  }

  setSession(session) {
    this.session = session;
    this.expired = false;
    this.#update();
  }

  setExpired(expired) {
    this.expired = expired;
    this.#update();
  }

  get viewerCount() {
    return this.#viewers.size;
  }

  get #watched() {
    return this.#viewers.size > 0 || this.now() < this.#demandUntil;
  }

  addViewer(viewer) {
    this.#viewers.add(viewer);
    this.#update();
  }

  /**
   * `lost`: Der Videoserver hat getrennt, nicht der Zuschauer. Auch wer ohne frisches Bild geht, hat wohl nur
   * aufgegeben und verbindet sich neu (die Oberflaeche tut das nach wenigen Sekunden). Die Uhr laeuft dann weiter.
   */
  removeViewer(viewer, lost = false) {
    if (!this.#viewers.delete(viewer)) return;
    if (lost || !this.#flowing || this.now() - this.lastMediaAt > this.t.fresh) this.demand();
    this.#update();
  }

  /** Jemand wollte zuschauen, es ging aber gerade nicht. */
  demand() {
    this.#demandUntil = this.now() + this.t.demand;
    this.#update();
  }

  media() {
    this.lastMediaAt = this.now();
    this.#stalls = 0;
    this.#demandUntil = 0;
    if (!this.#flowing || this.#down) {
      this.#flowing = true;
      this.#down = false;
      this.#update();
    }
  }

  tick() {
    const now = this.now();
    if (!this.#watched || !this.session) {
      this.#waitingSince = null;
      this.#flowing = false;
      this.#down = false;
      this.#stalls = 0;
    } else if (this.#flowing) {
      if (now - this.lastMediaAt > this.t.mediaTimeout) this.#stalled();
    } else {
      this.#waitingSince ??= now;
      const grace = Math.min(this.t.startGraceMax, this.t.startGrace * 2 ** this.#stalls);
      if (now - this.#waitingSince > grace) this.#stalled();
    }
    this.#update();
    void this.#pollStatus();
  }

  #stalled() {
    this.#flowing = false;
    this.#down = true;
    this.#stalls += 1;
    this.#waitingSince = this.now();
    this.demand(); // der Neustart trennt alle Zuschauer
    this.processes.restart('keine Videodaten');
  }

  #currentState() {
    if (!this.session) return 'not_connected';
    if (this.#watched && this.#flowing) return 'live';
    if (this.expired) return 'login_expired';
    if (this.#down || (!this.processes.ready && this.processes.failures >= 2)) return 'down';
    return this.#watched ? 'starting' : 'idle';
  }

  #update() {
    const state = this.#currentState();
    if (state !== this.#state) {
      this.#state = state;
      this.since = this.now();
      if (state !== 'live') this.transport = null;
      this.emit('change');
    }
  }

  /** Uebertragungsweg erfragen. Nebenbei faellt auf, wenn die Bruecke laeuft, aber nicht mehr antwortet. */
  async #pollStatus() {
    const interval = this.#watched ? this.t.statusWatched : this.t.statusIdle;
    const now = this.now();
    if (!this.processes.ready || !this.session || this.#statusBusy || now - this.#statusAt < interval) return;
    this.#statusAt = now;
    this.#statusBusy = true;
    const { session } = this;
    try {
      const res = await this.fetch(`http://127.0.0.1:${this.config.bridgeStatusPort}/status`, {
        headers: { Authorization: `Bearer ${session.status_token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(2_500),
      });
      const body = await res.json();
      if (!this.processes.ready || session !== this.session) return;
      this.#statusMisses = 0;
      const own = Array.isArray(body?.cameras) ? body.cameras.find((c) => c?.camera_id === session.cameras[0].camera_id) : null;
      const transport = this.#state === 'live' && TRANSPORTS.has(own?.path) ? own.path : null;
      if (transport !== this.transport) {
        this.transport = transport;
        this.emit('change');
      }
    } catch {
      if (!this.processes.ready || this.#statusMisses === null) return;
      this.#statusMisses += 1;
      if (this.#statusMisses >= HANG_LIMIT) {
        this.#statusMisses = null;
        this.processes.restart('Bruecke antwortet nicht');
      }
    } finally {
      this.#statusBusy = false;
    }
  }

  snapshot() {
    return {
      state: this.#state,
      since: this.since,
      lastMediaAt: this.lastMediaAt,
      transport: this.transport,
      name: this.session?.cameras[0].camera_name ?? null,
    };
  }
}
