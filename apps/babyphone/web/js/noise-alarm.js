// Geräusch-Alarm. Die Uhr kommt von außen (Millisekunden, stetig).
const QUIET_END = 8000;
const LONGEST_STEP = 250;

export class NoiseAlarm {
  constructor() { this.reset(); }

  reset() {
    this.active = false;
    this.since = null;
    this.loudFor = 0;
    this.lastLoud = 0;
    this.readyAt = -Infinity;
    this.lastNow = null;
  }

  // options: { on, threshold, minDuration, cooldown } – Zeiten in Millisekunden
  update(now, level, { on, threshold, minDuration, cooldown }) {
    const step = this.lastNow === null ? 0 : Math.min(LONGEST_STEP, now - this.lastNow);
    this.lastNow = now;
    if (!on) {
      this.reset();
      return false;
    }
    const loud = level >= threshold;
    if (loud) this.lastLoud = now;
    if (this.active) {
      if (now - this.lastLoud >= QUIET_END) this.#finish(now, cooldown);
      return this.active;
    }
    if (now < this.readyAt) return false;
    // Atempausen beim Weinen zehren nur halb so schnell, einzelne Knackser erreichen die Dauer nie.
    this.loudFor = loud ? this.loudFor + step : Math.max(0, this.loudFor - step / 2);
    if (this.loudFor >= minDuration) {
      this.active = true;
      this.since = now;
    }
    return this.active;
  }

  acknowledge(now, cooldown) {
    if (this.active) this.#finish(now, cooldown);
  }

  #finish(now, cooldown) {
    this.active = false;
    this.since = null;
    this.loudFor = 0;
    this.readyAt = now + cooldown;
  }
}
