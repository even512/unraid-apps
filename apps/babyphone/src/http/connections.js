// Verbindungen ohne Anmeldung sind begrenzt, damit stumme oder traege Gegenstellen niemanden aussperren.
// Ist die Grenze einer Adresse erreicht, weicht ihre aelteste, die gerade keine Anfrage bearbeitet: Hinter einem
// Router oder Proxy teilen sich viele Geraete eine Adresse, die Neuen sollen trotzdem hineinkommen.
// Sind alle Plaetze belegt, weicht die aelteste ueberhaupt, auch mitten in der Anfrage: Sonst sperren wenige
// Adressen mit absichtlich langsamen Anfragen alle anderen aus. Echte Anfragen sind laengst fertig.
import { addressBucket } from './throttle.js';

const MAX_PER_ADDRESS = 16;
const MAX_TOTAL = 128;

export class ConnectionGuard {
  #open = new Map(); // Socket -> { address, requests }, aelteste zuerst

  add(socket) {
    const address = addressBucket(socket.remoteAddress);
    const same = [...this.#open].filter(([, c]) => c.address === address);
    if (same.length >= MAX_PER_ADDRESS && !this.#evict(same)) {
      socket.destroy();
      return;
    }
    if (this.#open.size >= MAX_TOTAL) this.#drop(this.#open.keys().next().value);
    this.#open.set(socket, { address, requests: 0 });
    socket.once('close', () => this.#open.delete(socket));
  }

  #evict(candidates) {
    const idle = candidates.find(([, c]) => c.requests === 0);
    if (!idle) return false;
    this.#drop(idle[0]);
    return true;
  }

  #drop(socket) {
    this.#open.delete(socket);
    socket.destroy();
  }

  /** Anfrage laeuft, bis die Antwort fertig oder die Leitung zu ist. */
  busy(socket, res) {
    const entry = this.#open.get(socket);
    if (!entry) return;
    entry.requests += 1;
    res.once('close', () => { entry.requests -= 1; });
  }

  /** Gueltiges Cookie gesehen: Die Verbindung zaehlt nicht mehr mit und wird nie verdraengt. */
  trust(socket) {
    this.#open.delete(socket);
  }
}
