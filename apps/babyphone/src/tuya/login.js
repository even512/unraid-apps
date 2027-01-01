// Anmeldung am Philips-Konto in zwei Schritten: Passwort, dann der Code aus der E-Mail.
// Der Zwischenstand lebt nur im Speicher und verfaellt. Das Passwort wird nie gespeichert, gemerkt wird
// bis zum Code nur sein MD5, weil die Cloud es im zweiten Schritt noch einmal verlangt.
import { errorCode, log, registerSecrets } from '../log.js';
import { CloudUnreachable, TuyaClient, TuyaError, hashAccountPassword, newDeviceId } from './client.js';
import { COUNTRY_ROUTING, dataCenter, reportedApiHost } from './regions.js';

const PENDING_MS = 10 * 60_000;
const MAX_CODE_ATTEMPTS = 3;
const START_WINDOW_MS = 15 * 60_000;
const MAX_STARTS = 5; // jeder Start verschickt eine E-Mail und zaehlt beim Konto als Anmeldeversuch

/** Fehler mit dem Code aus der Schnittstelle. */
export class LoginError extends Error {
  constructor(code, retryAfter = undefined) {
    super(code);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function translate(err, step) {
  if (err instanceof LoginError) return err;
  log.warn('Kamera-Anmeldung abgelehnt', { step, code: errorCode(err) });
  if (!(err instanceof TuyaError)) return new LoginError('cloud_unreachable');
  if (/LIMIT|TOO_MANY|FREQUEN|OFTEN/.test(err.code)) return new LoginError('too_many_attempts');
  if (step === 'code' && /MFA|CODE/.test(err.code)) return new LoginError('wrong_code');
  // Unbekanntes Konto heisst oft: falsches Land gewaehlt
  if (/PASSWD|NOT_EXIST|REGION/.test(err.code)) return new LoginError('wrong_credentials');
  return new LoginError('cloud_unreachable');
}

export class CameraLogin {
  #pending = null;
  #expiry = null;
  #busy = false;
  #starts = [];

  constructor({ country, fetchImpl, now = Date.now }) {
    this.country = country;
    this.fetch = fetchImpl;
    this.now = now;
  }

  async #exclusive(step, fn) {
    if (this.#busy) throw new LoginError('too_many_attempts', 5);
    this.#busy = true;
    try {
      return await fn();
    } catch (err) {
      throw translate(err, step);
    } finally {
      this.#busy = false;
    }
  }

  #forget() {
    clearTimeout(this.#expiry);
    this.#pending = null;
  }

  /** Schritt 1. `owner` ist die Sitzung der Seite: Nur sie darf den Code eingeben. */
  start({ email, password, country = this.country, deviceId, owner }) {
    const valid = typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(email.trim())
      && typeof password === 'string' && password.length >= 1 && password.length <= 200
      && typeof country === 'string' && Object.hasOwn(COUNTRY_ROUTING, country);
    if (!valid) throw new LoginError('invalid_input');
    return this.#exclusive('password', async () => {
      this.#forget();
      this.#starts = this.#starts.filter((t) => this.now() - t < START_WINDOW_MS);
      if (this.#starts.length >= MAX_STARTS) {
        throw new LoginError('too_many_attempts', Math.ceil((this.#starts[0] + START_WINDOW_MS - this.now()) / 1000));
      }
      this.#starts.push(this.now());

      const account = email.trim();
      const passwordHash = hashAccountPassword(password);
      registerSecrets(account, password, passwordHash);
      const client = await this.#requestCode(account, passwordHash, country, deviceId || newDeviceId());
      this.#pending = { client, account, passwordHash, owner, attempts: 0 };
      this.#expiry = setTimeout(() => this.#forget(), PENDING_MS);
      this.#expiry.unref();
    });
  }

  async #requestCode(account, passwordHash, country, deviceId) {
    const client = new TuyaClient({ ...dataCenter(country), deviceId, fetchImpl: this.fetch });
    try {
      await client.loginPassword(account, passwordHash);
    } catch (err) {
      if (err.code !== 'MFA_NEED_SEND_CODE') throw err; // der Normalfall: Die Cloud verlangt einen Code
    }
    await client.sendLoginCode(account, passwordHash);
    return client;
  }

  /** Schritt 2. Liefert alles fuer die Sitzungsdatei. */
  finish({ code, owner }) {
    if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) throw new LoginError('invalid_input');
    return this.#exclusive('code', async () => {
      const pending = this.#pending;
      if (!pending || pending.owner !== owner) throw new LoginError('code_expired');
      const { client, account, passwordHash } = pending;
      let result;
      try {
        result = await client.loginPassword(account, passwordHash, code.trim());
      } catch (err) {
        pending.attempts += 1;
        if (pending.attempts >= MAX_CODE_ATTEMPTS) this.#forget();
        throw err;
      }
      this.#forget();
      const text = (v) => (typeof v === 'string' ? v : '');
      const session = {
        sid: text(result?.sid), ecode: text(result?.ecode), partner: text(result?.partnerIdentity), uid: text(result?.uid),
      };
      registerSecrets(session.sid, session.ecode);
      if (!session.sid || !session.ecode || !session.partner) throw new CloudUnreachable();

      const reported = reportedApiHost(result.domain);
      if (reported) client.host = reported;
      else if (result.domain?.mobileApiUrl) log.warn('Von der Cloud gemeldeter Server steht nicht auf der Liste, es bleibt beim bisherigen');
      client.sid = session.sid;
      const cameras = await client.discoverCameras();
      if (cameras.length === 0) throw new LoginError('no_camera');
      return { ...session, device_id: client.deviceId, api_host: client.host, cameras };
    });
  }
}
