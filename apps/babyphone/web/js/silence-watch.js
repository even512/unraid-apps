// Ein Mikrofon rauscht immer. Kommen lange nur Nullen, ist es vielleicht aus. Manche Kameras schicken bei Ruhe
// aber selbst Nullen, darum nur ein Hinweis und kein Alarm. Uhr von außen.
const NOTICE_AFTER = 60000;

export class SilenceWatch {
  constructor() { this.reset(); }

  reset() {
    this.since = null;
    this.dismissed = false;
  }

  // silent = nur Nullen. Ohne laufenden Strom (live = false) sagt Stille nichts über das Mikrofon.
  update(now, silent, live) {
    if (!silent || !live) this.reset();
    else this.since ??= now;
    return this.since !== null && now - this.since >= NOTICE_AFTER && !this.dismissed;
  }

  dismiss() { this.dismissed = true; }
}
