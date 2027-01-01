// Zustand vom Server über SSE. Erkennt am Ausbleiben der Pings einen toten Server.
import { api } from './api.js';

const SILENT_AFTER = 13000;
const RETRY_AFTER = 5000;

export class ServerState {
  constructor(onChange) {
    this.onChange = onChange;
    this.status = null;
    this.loggedOut = false;
    this.clockOffset = 0;
    this.lastEventAt = -Infinity;
    this.source = null;
    this.retryAt = null;
    this.checking = false;
  }

  get alive() { return performance.now() - this.lastEventAt < SILENT_AFTER; }
  get viewers() { return this.status?.viewers ?? null; }
  get camera() { return this.status?.camera ?? null; }
  serverNow() { return Date.now() + this.clockOffset; }

  apply(status) {
    if (!status || typeof status !== 'object') return;
    this.status = status;
    this.lastEventAt = performance.now();
    if (Number.isFinite(status.serverTime)) this.clockOffset = status.serverTime - Date.now();
    this.onChange();
  }

  open() {
    this.close();
    this.openedAt = performance.now();
    this.source = new EventSource('/api/events');
    this.source.addEventListener('status', (event) => {
      try { this.apply(JSON.parse(event.data)); } catch { /* unlesbar: der nächste Zustand kommt */ }
    });
    this.source.addEventListener('ping', () => { this.lastEventAt = performance.now(); });
    this.source.onerror = () => {
      this.close();
      this.retryAt = performance.now() + RETRY_AFTER;
      this.check();
    };
  }

  close() {
    this.source?.close();
    this.source = null;
    this.retryAt = null;
  }

  tick(now) {
    if (this.loggedOut) return;
    if (this.source && now - Math.max(this.openedAt, this.lastEventAt) > SILENT_AFTER) this.open();
    if (this.retryAt !== null && now >= this.retryAt) this.open();
  }

  // Nach jedem Abbruch: Ist der Server weg oder sind wir abgemeldet?
  async check() {
    if (this.checking) return;
    this.checking = true;
    try {
      const session = await api.session();
      if (session && !session.loggedIn) {
        this.loggedOut = true;
        this.close();
      } else if (session?.loggedIn && this.loggedOut) {
        this.loggedIn(); // in einem anderen Tab angemeldet
      }
    } catch { /* nicht erreichbar, tick versucht es weiter */ } finally {
      this.checking = false;
      this.onChange();
    }
  }

  loggedIn() {
    this.loggedOut = false;
    this.open();
  }
}
