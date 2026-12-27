// Passwort-Hashing mit Argon2id (node:crypto, ab Node 24.7), PHC-Format.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { HttpError } from './http/util.js';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 256;

/** m in KiB: 65536 = 64 MiB */
export const HASH_PARAMS = Object.freeze({ memory: 65536, passes: 3, parallelism: 1, tagLength: 32 });

const argon2 = crypto.argon2 ? promisify(crypto.argon2) : null;

/** Hoechstens `max` gleichzeitige Hashes (Speicher!), Warteschlange begrenzt. */
class Semaphore {
  #active = 0;
  #queue = [];

  constructor(max, maxQueue) {
    this.max = max;
    this.maxQueue = maxQueue;
  }

  async run(fn) {
    if (this.#active >= this.max) {
      if (this.#queue.length >= this.maxQueue) throw new HttpError(503, 'Hash-Warteschlange voll');
      await new Promise((resolve) => this.#queue.push(resolve));
    } else {
      this.#active += 1;
    }
    try {
      return await fn();
    } finally {
      const next = this.#queue.shift();
      if (next) next(); // Platz geht direkt an den naechsten Wartenden
      else this.#active -= 1;
    }
  }
}

export const hashLimiter = new Semaphore(2, 50);

const b64 = (buf) => buf.toString('base64').replace(/=+$/, '');

function derive(password, salt, { memory, passes, parallelism, tagLength }) {
  if (!argon2) throw new Error('crypto.argon2 fehlt (Node >= 24.7 noetig)');
  return hashLimiter.run(() => argon2('argon2id', {
    message: password, nonce: salt, parallelism, tagLength, memory, passes,
  }));
}

/** Mindestlaenge/Hoechstlaenge, keine Kompositionsregeln. @returns {string|null} Fehlertext */
export function validatePassword(password) {
  if (typeof password !== 'string') return 'Bitte ein Passwort angeben.';
  if (password.length < PASSWORD_MIN) return `Das Passwort muss mindestens ${PASSWORD_MIN} Zeichen lang sein.`;
  if (password.length > PASSWORD_MAX) return `Das Passwort darf höchstens ${PASSWORD_MAX} Zeichen lang sein.`;
  return null;
}

/** @returns {Promise<string>} $argon2id$v=19$m=...,t=...,p=...$salt$hash */
export async function hashPassword(password, params = HASH_PARAMS) {
  const salt = crypto.randomBytes(16);
  const hash = await derive(password, salt, params);
  return `$argon2id$v=19$m=${params.memory},t=${params.passes},p=${params.parallelism}$${b64(salt)}$${b64(hash)}`;
}

const PHC_RE = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

/** PHC-String lesen; Parameter werden begrenzt (Schutz vor manipulierten Hashes). */
export function parsePhc(phc) {
  const m = typeof phc === 'string' ? PHC_RE.exec(phc) : null;
  if (!m) return null;
  const memory = Number(m[1]);
  const passes = Number(m[2]);
  const parallelism = Number(m[3]);
  const salt = Buffer.from(m[4], 'base64');
  const hash = Buffer.from(m[5], 'base64');
  if (memory < 8 * parallelism || memory > 262144) return null; // <= 256 MiB
  if (passes < 1 || passes > 10 || parallelism < 1 || parallelism > 4) return null;
  if (salt.length < 8 || salt.length > 64 || hash.length < 16 || hash.length > 64) return null;
  return { memory, passes, parallelism, salt, hash };
}

/** Pruefung in konstanter Zeit. Unlesbarer Hash ergibt false. */
export async function verifyPassword(password, phc) {
  const p = parsePhc(phc);
  if (!p || typeof password !== 'string' || password.length > PASSWORD_MAX) return false;
  const actual = await derive(password, p.salt, { ...p, tagLength: p.hash.length });
  return actual.length === p.hash.length && crypto.timingSafeEqual(actual, p.hash);
}

let dummy = null;

/** Hash eines Zufallspassworts: bei unbekanntem Konto wird trotzdem gerechnet (Timing). */
export function dummyHash() {
  if (!dummy) {
    // Ein abgelehntes Promise wird nicht gecacht: der naechste Aufruf versucht es neu
    dummy = hashPassword(crypto.randomBytes(24).toString('hex')).catch((err) => {
      dummy = null;
      throw err;
    });
  }
  return dummy;
}
