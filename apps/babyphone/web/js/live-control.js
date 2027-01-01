// Regeln für den Livepunkt und das Neuverbinden. Ohne Browser prüfbar.
export const TARGET_GAP = 1.2;
const DELAYS = [1000, 2000, 4000, 5000];

// gap = Sekunden zwischen Abspielstelle und Ende des Puffers
export function liveControl(gap, stalled) {
  if (gap > 4 || (stalled && gap > 0.5)) return { jump: true, rate: 1 };
  if (gap > 2) return { jump: false, rate: 1.2 };
  if (gap > 1.6) return { jump: false, rate: 1.08 };
  if (gap < 0.5) return { jump: false, rate: 0.88 };
  if (gap < 0.9) return { jump: false, rate: 0.96 };
  return { jump: false, rate: 1 };
}

// Alte Daten: bis wohin gelöscht werden darf, sonst null
export function trimEnd(start, end, current) {
  const limit = Math.min(end - 6, current - 2);
  return limit - start > 4 ? limit : null;
}

// Rückstand hinter dem Livepunkt: wie weit die Abspielstelle gegenüber der Wanduhr zurückfällt, gemessen am besten
// Stand dieser Verbindung. Sprünge ans Ende holen Rückstand wirklich auf und zählen deshalb mit.
//
// Setzt die Kamera kurz aus, zählen ihre Zeitstempel oft ohne die Lücke weiter. Das sieht aus wie Rückstand, wächst aber
// nicht. Darum verblasst Rückstand mit 1 % der Zeit, und ab LAG_RECONNECT holt ein frischer Strom den Livepunkt zurück,
// bevor der Ausfall-Alarm (5 s) das als Ausfall wertet. Ein zu langsames Netz fällt trotzdem auf: an fehlenden Sekunden.
export const LAG_RECONNECT = 4000;
const FADE = 0.01;

export class LagMeter {
  constructor() { this.reset(); }

  reset() {
    this.best = null;
    this.at = null;
    this.lag = null;
  }

  // now in Millisekunden, mediaTime in Sekunden
  update(now, mediaTime) {
    const delay = now - mediaTime * 1000;
    this.best = this.best === null ? delay : Math.min(delay, this.best + (now - this.at) * FADE);
    this.at = now;
    this.lag = delay - this.best;
    return this.lag;
  }
}

export class Reconnector {
  constructor() { this.reset(); }

  reset() {
    this.failures = 0;
    this.dueAt = null;
  }

  fail(now) {
    if (this.dueAt !== null) return;
    this.dueAt = now + DELAYS[Math.min(this.failures, DELAYS.length - 1)];
    this.failures += 1;
  }

  now(now) { this.dueAt = now; }

  // true genau einmal, wenn der nächste Versuch dran ist
  take(now) {
    if (this.dueAt === null || now < this.dueAt) return false;
    this.dueAt = null;
    return true;
  }
}
