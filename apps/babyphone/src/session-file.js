// Kamera-Sitzung in $DATA_DIR/philips_avent_bridge.json. Format wie build_bridge_config aus aventproxy, damit
// die Bruecke sie liest und auch eine Datei aus avent_login.py direkt funktioniert.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { errorCode, log, registerSecrets } from './log.js';
import { APP_KEY, PACKAGE_NAME, SIGNING_KEY } from './tuya/client.js';
import { isAllowedApiHost } from './tuya/regions.js';

export const SESSION_FILE = 'philips_avent_bridge.json';

/** Ganz oder gar nicht schreiben, nur fuer den eigenen Benutzer lesbar. */
export function writeFileAtomic(file, content) {
  const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/** Auch eine von Hand hineingelegte Sitzungsdatei soll sonst niemand lesen. Laeuft ohne root-Rechte. */
export function protectFiles(dataDir, fsImpl = fs) {
  for (const [name, mode] of [['', 0o700], [SESSION_FILE, 0o600]]) {
    try {
      fsImpl.chmodSync(path.join(dataDir, name), mode);
    } catch (err) {
      if (err.code !== 'ENOENT') log.warn('Dateirechte im Datenordner nicht gesetzt', { code: errorCode(err) });
    }
  }
}

/** Reste eines Absturzes mitten im Schreiben entfernen: Sie enthalten womoeglich eine Sitzung. */
export function removeLeftovers(dataDir) {
  for (const name of fs.readdirSync(dataDir)) {
    if (/\.[0-9a-f]{12}\.tmp$/.test(name)) fs.rmSync(path.join(dataDir, name), { force: true });
  }
}

const isText = (v, max = 512) => typeof v === 'string' && v.length > 0 && v.length <= max;
const text = (v, max = 512) => (isText(v, max) ? v : '');

/** Die Bruecke verbindet sich dorthin: nur Adressen im eigenen Netz. */
const privateIp = (v) => (net.isIPv4(v) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(v) ? v : '');

function cleanName(value) {
  const name = String(value ?? '').replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').trim().slice(0, 64);
  return name || 'Kamera';
}

/** Gepruefte Sitzung samt unseren Ports, oder null, wenn etwas Noetiges fehlt. */
export function buildSession(raw, { bridgePort, bridgeStatusPort }) {
  if (!raw || typeof raw !== 'object') return null;
  if (![raw.sid, raw.ecode, raw.partner, raw.device_id].every((v) => isText(v))) return null;
  if (!isAllowedApiHost(raw.api_host)) return null;
  const cameras = (Array.isArray(raw.cameras) ? raw.cameras : [])
    .filter((c) => /^[A-Za-z0-9_-]{1,64}$/.test(c?.camera_id ?? ''))
    .map((c) => ({
      camera_id: c.camera_id,
      camera_name: cleanName(c.camera_name),
      product_id: text(c.product_id),
      local_key: text(c.local_key),
      p2p_password: text(c.p2p_password),
      lan_ip: privateIp(c.lan_ip),
      lan_protocol: text(c.lan_protocol),
    }));
  if (cameras.length === 0) return null;
  return {
    signing_key: SIGNING_KEY,
    sid: raw.sid,
    ecode: raw.ecode,
    partner: raw.partner,
    app_key: APP_KEY,
    device_id: raw.device_id,
    package_name: PACKAGE_NAME,
    api_host: raw.api_host,
    talkback: false, // Gegensprechen wuerde laufende Musik anhalten
    uid: text(raw.uid),
    lan_streaming: true,
    bridge_port: bridgePort,
    cameras,
    status_port: bridgeStatusPort,
    status_token: text(raw.status_token) || crypto.randomBytes(24).toString('hex'),
  };
}

function remember(session) {
  registerSecrets(session.sid, session.ecode, session.status_token, session.uid, session.device_id);
  for (const c of session.cameras) registerSecrets(c.local_key, c.p2p_password, c.camera_id);
  return session;
}

export function saveSession(raw, config) {
  const session = buildSession(raw, config);
  if (!session) return null;
  writeFileAtomic(path.join(config.dataDir, SESSION_FILE), JSON.stringify(session, null, 2));
  return remember(session);
}

/** Sitzung laden. Eine importierte Datei wird ergaenzt und dabei auf 0600 gebracht. */
export function loadSession(config) {
  const file = path.join(config.dataDir, SESSION_FILE);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') log.error('Kamera-Sitzung ist nicht lesbar, bitte neu verbinden', { code: errorCode(err) });
    return null;
  }
  const session = buildSession(raw, config);
  if (!session) {
    log.error('Kamera-Sitzung ist unvollstaendig, bitte neu verbinden');
    return null;
  }
  try {
    return saveSession(session, config);
  } catch (err) {
    log.warn('Kamera-Sitzung konnte nicht ergaenzt werden', { code: errorCode(err) });
    return remember(session);
  }
}
