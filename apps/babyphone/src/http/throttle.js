// Bremse fuer falsche Passwoerter, nur im Speicher. Je Adresse waechst die Wartezeit bis hoechstens eine
// Minute, insgesamt gibt es ein langsam nachfliessendes Kontingent. Beides sperrt nie dauerhaft aus, und eine
// Adresse mit frueherer erfolgreicher Anmeldung haengt nicht am gemeinsamen Kontingent.
import net from 'node:net';

const FREE_ATTEMPTS = 5;
const BASE_MS = 5_000;
const MAX_MS = 60_000;
const DECAY_MS = 60 * 60_000;
const GLOBAL_BURST = 30;
const GLOBAL_REFILL_MS = 5_000;
const MAX_ENTRIES = 2_000;

/** IPv6 zaehlt je /64, weil ein Geraet darin beliebig viele Adressen hat. */
export function addressBucket(ip = '') {
  const plain = ip.replace(/^::ffff:(?=\d+\.)/i, '').split('%')[0];
  if (!net.isIPv6(plain)) return plain;
  const [head, tail] = plain.split('::');
  const groups = head ? head.split(':') : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(':') : [];
    while (groups.length + last.length < 8) groups.push('0');
    groups.push(...last);
  }
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
}

export class LoginThrottle {
  #failures = new Map(); // Adresse -> { count, until, at }
  #known = new Set();
  #tokens = GLOBAL_BURST;
  #refilledAt;

  constructor({ now = Date.now } = {}) {
    this.now = now;
    this.#refilledAt = now();
  }

  /** Sekunden bis zum naechsten erlaubten Versuch, 0 = jetzt. */
  wait(ip) {
    const now = this.now();
    const key = addressBucket(ip);
    const own = this.#failures.get(key);
    let until = own?.until ?? 0;
    if (!this.#known.has(key)) {
      this.#refill(now);
      if (this.#tokens < 1) until = Math.max(until, this.#refilledAt + GLOBAL_REFILL_MS);
    }
    return until > now ? Math.ceil((until - now) / 1000) : 0;
  }

  failed(ip) {
    const now = this.now();
    const key = addressBucket(ip);
    this.#refill(now);
    if (!this.#known.has(key)) this.#tokens = Math.max(0, this.#tokens - 1);
    const old = this.#failures.get(key);
    const count = (old && now - old.at < DECAY_MS ? old.count : 0) + 1;
    const until = count >= FREE_ATTEMPTS ? now + Math.min(MAX_MS, BASE_MS * 2 ** (count - FREE_ATTEMPTS)) : 0;
    this.#failures.delete(key); // neu einreihen: Die aelteste Adresse faellt zuerst heraus
    this.#failures.set(key, { count, until, at: now });
    if (this.#failures.size > MAX_ENTRIES) this.#failures.delete(this.#failures.keys().next().value);
  }

  succeeded(ip) {
    const key = addressBucket(ip);
    this.#failures.delete(key);
    this.#known.delete(key);
    this.#known.add(key);
    if (this.#known.size > MAX_ENTRIES) this.#known.delete(this.#known.values().next().value);
  }

  #refill(now) {
    const gained = Math.floor((now - this.#refilledAt) / GLOBAL_REFILL_MS);
    if (gained <= 0) return;
    this.#tokens = Math.min(GLOBAL_BURST, this.#tokens + gained);
    this.#refilledAt += gained * GLOBAL_REFILL_MS;
  }
}
