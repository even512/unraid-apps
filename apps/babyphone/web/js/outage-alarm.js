// Ausfall-Alarm. Entscheidet allein aus dem, was auf diesem Gerät ankommt. Uhr von außen.
export const OUTAGE_TIMES = {
  stallAfter: 2500,      // so lange darf ein Zeichen fehlen, bevor es als Unterbrechung zählt
  alarmAfter: 12000,     // ab dem letzten guten Zeichen, lässt Luft bis zu den zugesagten 15 s
  startGrace: 25000,     // beim ersten Start
  stableFor: 3000,       // so lange muss alles laufen, bevor eine Unterbrechung als beendet gilt
  repeatAfter: 5 * 60000, // nach dem Ausschalten des Tons
  lossWindow: 60000,     // in diesem Zeitraum darf zusammen höchstens
  lossLimit: 12000,      // so viel fehlen, auch wenn jede Lücke für sich kurz ist
  slowWindow: 10000,     // Tempo: fehlt hier mehr als slowLimit, läuft das Bild unter 80 %
  slowLimit: 2000,
  lagLimit: 5000,        // Rückstand hinter dem Livepunkt, ab 4 s verbindet der Player schon neu
  steadyFor: 20000,      // nach stockendem Bild muss es länger gut laufen
  steadyLimit: 1500,     // und dabei darf in slowWindow höchstens so viel fehlen
};

const SIGNS = ['data', 'time', 'frames', 'audioClock', 'audioTrack', 'session', 'lag'];

export class OutageWatch {
  constructor(times = {}) {
    this.times = { ...OUTAGE_TIMES, ...times };
    this.start(0);
  }

  start(now) {
    this.values = {};
    this.seen = Object.fromEntries(SIGNS.map((sign) => [sign, -Infinity]));
    this.brokenSince = now;
    this.goodSince = null;
    this.startedAt = now;
    this.everLive = false;
    this.outage = false;
    this.acknowledgedAt = null;
    this.missing = [...SIGNS];
    this.lastGap = null;
    this.unsteady = false;
    this.#forget(null);
  }

  // time sind abgespielte Sekunden ohne Sprünge, lag ist der Rückstand in Millisekunden (null = nicht messbar).
  // sample: { data, time, frames, audioClock } sind Zähler, die wachsen müssen. frames und audioClock dürfen null sein:
  // frames null = Gerät zählt gerade keine Bilder (zählt nicht als Ausfall), audioClock null = Tonausgabe steht (Ausfall).
  update(now, sample) {
    const playedBefore = this.values.time;
    for (const key of ['data', 'time', 'frames', 'audioClock']) {
      const value = sample[key];
      if (key === 'frames' && value === null) this.seen.frames = now;
      else if (value !== null && this.values[key] !== undefined && value > this.values[key]) this.seen[key] = now;
      this.values[key] = value ?? this.values[key];
    }
    if (sample.hasAudio) this.seen.audioTrack = now;
    if (!sample.loggedOut) this.seen.session = now;
    if (!(sample.lag > this.times.lagLimit)) this.seen.lag = now;

    this.missing = SIGNS.filter((sign) => now - this.seen[sign] > this.times.stallAfter);
    if (this.everLive) this.#countLosses(now, sample.time - playedBefore);
    if (this.missing.length) {
      this.goodSince = null;
      // brokenSince zeigt auf das letzte gute Zeichen, nicht auf den Moment der Entdeckung.
      this.brokenSince ??= Math.min(...this.missing.map((sign) => this.seen[sign]));
    } else if (this.unsteady && this.#lost('played', now - this.times.slowWindow) > this.times.steadyLimit) {
      this.goodSince = null; // Bild und Ton sind da, stocken aber noch
    } else if (this.brokenSince !== null) {
      this.goodSince ??= now;
      if (now - this.goodSince >= (this.unsteady ? this.times.steadyFor : this.times.stableFor)) this.#recover(now);
    }

    if (!this.outage && Math.max(this.#lost('played'), this.#lost('signs')) > this.times.lossLimit) {
      // Macht eine einzelne lange Lücke fast alles aus, ist es ein gewöhnlicher Ausfall mit schneller Entwarnung.
      this.unsteady = this.brokenSince === null || now - this.brokenSince < this.times.lossLimit * 0.8;
      this.outage = true;
      this.goodSince = null;
      this.brokenSince ??= now;
    }

    if (this.brokenSince !== null) {
      const due = this.everLive ? this.brokenSince + this.times.alarmAfter : this.startedAt + this.times.startGrace;
      if (now >= due) this.outage = true;
      if (this.acknowledgedAt !== null && now - this.acknowledgedAt >= this.times.repeatAfter) this.acknowledgedAt = null;
    }
    return this.state;
  }

  // Zwei Sichten auf dieselbe Zeit, die größere zählt: Wanduhr gegen gespielte Sekunden (erkennt zu langsames Abspielen
  // und Sprünge) und Zeiten, in denen ein Zeichen fehlte (erkennt zum Beispiel Bild ohne Ton).
  #countLosses(now, played) {
    const elapsed = now - this.countedAt;
    this.countedAt = now;
    let signs = 0;
    if (this.missing.length) {
      signs = now - Math.max(this.signsUntil, Math.min(...this.missing.map((sign) => this.seen[sign])));
      this.signsUntil = now;
    }
    this.losses.push({ at: now, played: elapsed - (played > 0 ? played * 1000 : 0), signs });
    while (this.losses[0].at <= now - this.times.lossWindow) this.losses.shift();
  }

  #lost(kind, since = -Infinity) {
    return this.losses.reduce((sum, loss) => sum + (loss.at > since ? loss[kind] : 0), 0);
  }

  #forget(now) {
    this.losses = [];
    this.countedAt = now;
    this.signsUntil = now;
  }

  #recover(now) {
    // Gemeldete Ausfälle sind erledigt. Kurze, nicht gemeldete zählen für die nächste Minute weiter.
    if (this.outage || !this.everLive) this.#forget(now);
    this.steadySince = now;
    this.unsteady = false;
    if (this.everLive) this.lastGap = { endedAt: this.goodSince, duration: Math.max(0, this.goodSince - this.brokenSince) };
    this.everLive = true;
    this.goodSince = null;
    this.brokenSince = null;
    this.outage = false;
    this.acknowledgedAt = null;
  }

  acknowledge(now) {
    if (this.outage) this.acknowledgedAt = now;
  }

  get ringing() { return this.outage && this.acknowledgedAt === null; }

  get state() {
    if (this.outage) return 'outage';
    return this.brokenSince === null && !this.slow ? 'live' : 'connecting';
  }

  // Läuft, aber mit weniger als 80 % Tempo
  get slow() {
    return this.everLive && this.#lost('played', Math.max(this.countedAt - this.times.slowWindow, this.steadySince)) > this.times.slowLimit;
  }

  get pictureMissing() { return this.missing.some((sign) => ['data', 'time', 'frames'].includes(sign)); }
  get audioMissing() { return this.missing.some((sign) => ['data', 'time', 'audioTrack', 'audioClock'].includes(sign)); }
}
