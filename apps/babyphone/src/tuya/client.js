// Tuya-Zugang wie in der Baby-Monitor+-App. Nach api.py aus aventproxy (MIT, siehe THIRD-PARTY-LICENSES.txt).
import crypto from 'node:crypto';
import { errorCode, registerSecrets } from '../log.js';
import { isAllowedApiHost } from './regions.js';

// Feste Kennungen der Philips-App, fuer alle Nutzer gleich und oeffentlich bekannt. Keine Zugangsdaten.
export const SIGNING_KEY = 'com.philips.ph.babymonitorplus'
  + '_D2:D6:95:A1:1D:1B:84:F9:25:A9:45:6E:27:F4:45:E9:FD:87:C3:74:63:AA:8A:34:32:A6:6A:23:3B:0F:D5:0F'
  + '_8n459nxk9g98gqgcwrpk3csv97uuwajm'
  + '_a3nfht4ufwfw9cmkspaftv4x89cx58qx';
export const APP_KEY = 'wx3at9qprkhskvkcsyhm';
export const PACKAGE_NAME = 'com.philips.ph.babymonitorplus';
const CH_KEY = '071d81fa';

const SIGNED_PARAMS = new Set([
  'a', 'v', 'lat', 'lon', 'lang', 'deviceId', 'appVersion', 'ttid', 'isH5', 'h5Token', 'os', 'clientId',
  'postData', 'time', 'requestId', 'et', 'n4h5', 'sid', 'chKey', 'sp',
]);
const TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const md5Hex = (text) => crypto.createHash('md5').update(text, 'utf8').digest('hex');

/** Die Cloud hat geantwortet und abgelehnt. `code` ist ihr Fehlercode, bereinigt. */
export class TuyaError extends Error {
  constructor(code) {
    super('Tuya hat abgelehnt');
    this.name = 'TuyaError';
    this.code = typeof code === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(code) ? code.toUpperCase() : 'UNKNOWN';
  }

  /** Sitzung abgelaufen oder widerrufen: Hilft nur eine neue Anmeldung. */
  get sessionRejected() {
    return /SID_INVALID|USER_SESSION_(LOSS|INVALID)/.test(this.code);
  }
}

/** Keine brauchbare Antwort der Cloud: Netz, Zeitlimit, kaputtes Format. */
export class CloudUnreachable extends Error {
  constructor(cause) {
    super('Tuya nicht erreichbar');
    this.name = 'CloudUnreachable';
    this.code = errorCode(cause);
  }
}

export function sign(params) {
  const filtered = Object.fromEntries(Object.entries(params).filter(([k, v]) => SIGNED_PARAMS.has(k) && v));
  if (filtered.postData) {
    const m = md5Hex(filtered.postData);
    filtered.postData = m.slice(8, 16) + m.slice(0, 8) + m.slice(24, 32) + m.slice(16, 24);
  }
  const text = Object.keys(filtered).sort().map((k) => `${k}=${filtered[k]}`).join('||');
  return crypto.createHmac('sha256', SIGNING_KEY).update(text, 'utf8').digest('hex');
}

export const newDeviceId = () => crypto.randomUUID().replaceAll('-', '');

export const hashAccountPassword = md5Hex;

/** MD5 des Passworts mit dem frischen RSA-Schluessel der Cloud verschluesseln. */
export function encryptPasswordHash(passwordHash, pbKey) {
  const der = Buffer.from(String(pbKey), 'base64');
  let key;
  try {
    key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    try {
      key = crypto.createPublicKey({ key: der, format: 'der', type: 'pkcs1' });
    } catch (err) {
      throw new CloudUnreachable(err);
    }
  }
  return crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(passwordHash)).toString('hex');
}

async function readJson(res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) throw new Error('Antwort zu gross');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export class TuyaClient {
  constructor({ host, sid = '', deviceId, callingCode = '', fetchImpl = fetch }) {
    this.host = host;
    this.sid = sid;
    this.deviceId = deviceId;
    this.callingCode = callingCode;
    this.fetch = fetchImpl;
  }

  async call(action, version = '1.0', postData = undefined, { extra = {}, sid = this.sid } = {}) {
    if (!isAllowedApiHost(this.host)) throw new CloudUnreachable({ code: 'HOST_NOT_ALLOWED' });
    const params = {
      a: action,
      v: version,
      time: String(Math.floor(Date.now() / 1000)),
      appVersion: '1.8.0',
      appRnVersion: '5.92',
      channel: 'oem',
      chKey: CH_KEY,
      clientId: APP_KEY,
      cp: 'gzip',
      deviceCoreVersion: '6.7.0',
      deviceId: this.deviceId,
      et: '0.0.1',
      nd: '1',
      lang: 'en_US',
      os: 'Android',
      osSystem: '14',
      platform: 'ha_integration',
      requestId: crypto.randomUUID(),
      sdkVersion: '6.7.0',
      sid,
      timeZoneId: 'Europe/Rome',
      ttid: `sdk_international@${APP_KEY}`,
    };
    if (postData !== undefined) params.postData = JSON.stringify(postData);
    params.sign = sign(params);

    let body;
    try {
      const res = await this.fetch(`https://${this.host}/api.json`, {
        method: 'POST',
        headers: {
          'User-Agent': 'Thing-UA=APP/Android/1.8.0/SDK/6.7.0',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ ...params, ...extra }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      body = await readJson(res);
    } catch (err) {
      throw new CloudUnreachable(err);
    }
    if (!body || typeof body !== 'object') throw new CloudUnreachable();
    if (!body.success) throw new TuyaError(body.errorCode);
    return body.result;
  }

  // ---------------------------------------------------------------- Anmeldung (immer ohne alte Sitzung)

  async #credentials(email, passwordHash) {
    const token = await this.call('thing.m.user.username.token.get', '2.0', {
      countryCode: this.callingCode, username: email, isUid: false,
    });
    if (!token?.token || !token?.pbKey) throw new CloudUnreachable();
    return { countryCode: this.callingCode, passwd: encryptPasswordHash(passwordHash, token.pbKey), token: token.token, ifencrypt: 1 };
  }

  async loginPassword(email, passwordHash, mfaCode = '') {
    const credentials = await this.#credentials(email, passwordHash);
    return this.call('thing.m.user.email.password.login', '3.0', {
      ...credentials, email, options: JSON.stringify({ group: 1, mfaCode }),
    }, { sid: '' });
  }

  async sendLoginCode(email, passwordHash) {
    const credentials = await this.#credentials(email, passwordHash);
    await this.call('thing.m.user.username.mfa.code.get', '1.0', {
      ...credentials, username: email, options: JSON.stringify({ group: 1, mfaCode: 'null' }),
    }, { sid: '' });
  }

  // ---------------------------------------------------------------- Kamera

  /** Enthaelt neben den Werten auch `localKey`, den Schluessel der Kamera. */
  async getDevice(devId) {
    const device = await this.call('tuya.m.device.get', '1.0', { devId });
    registerSecrets(device?.localKey);
    return device;
  }

  /** `password` darin ist das P2P-Passwort der Kamera. */
  async getRtcConfig(devId) {
    const config = await this.call('smartlife.m.rtc.config.get', '1.0', { devId });
    registerSecrets(config?.password);
    return config;
  }

  setDps(devId, dps) {
    return this.call('tuya.m.device.dp.publish', '1.0', { devId, gwId: devId, dps });
  }

  getAudioCatalogue(devId, code) {
    return this.call('tuya.m.audio.by.code.get', '1.0', { devId, code });
  }

  /** Kameras des Kontos, eigene und mit ihm geteilte, ohne Doppelte. */
  async discoverCameras() {
    const found = new Map();
    const add = (list) => {
      for (const dev of Array.isArray(list) ? list : []) {
        const id = dev?.devId ?? dev?.deviceId ?? dev?.id;
        if (typeof id === 'string' && id && !found.has(id)) {
          found.set(id, {
            camera_id: id,
            camera_name: dev.name ?? dev.deviceName,
            product_id: dev.productId ?? dev.productKey,
            category: dev.category,
          });
        }
      }
    };
    // Eine abgelehnte Liste ist nur ein Fehlversuch, ein Netzausfall bricht ab
    const list = async (...args) => {
      try {
        return await this.call(...args);
      } catch (err) {
        if (err instanceof TuyaError) return [];
        throw err;
      }
    };

    const homes = await list('m.life.home.space.list');
    const gids = (Array.isArray(homes) ? homes : []).map((h) => String(h?.gid ?? '')).filter(Boolean);
    for (const gid of gids) {
      const before = found.size;
      for (const version of ['2.0', '1.0']) {
        const rooms = await list('tuya.m.location.get', version, { gid }, { extra: { gid } });
        for (const room of Array.isArray(rooms) ? rooms : []) add(room?.deviceList);
        if (found.size > before) break;
      }
      if (found.size === before) add(await list('tuya.m.my.group.device.list', '1.0', undefined, { extra: { gid } }));
    }
    if (found.size === 0) {
      for (const gid of gids) add(await list('tuya.m.my.group.device.relation.list', '1.0', undefined, { extra: { gid } }));
    }
    if (found.size === 0) add(await list('tuya.m.device.list.get'));
    add(await list('tuya.m.my.shared.device.list'));

    // "sp" ist Tuyas Kategorie fuer Kameras. Traegt kein Geraet sie, gelten alle.
    const devices = [...found.values()];
    const cameras = devices.filter((d) => d.category === 'sp');
    return cameras.length > 0 ? cameras : devices;
  }
}
