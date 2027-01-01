// Einstellungen aus der Umgebung. Fehlendes oder Falsches faellt auf die Vorgabe zurueck und wird gemeldet.
import path from 'node:path';
import { COUNTRY_ROUTING } from './tuya/regions.js';

const MIN_PASSWORD = 8;
const MAX_PASSWORD = 200;

export function loadConfig(env = process.env) {
  const problems = [];
  const text = (name, fallback) => (env[name] ?? '').trim() || fallback;
  const port = (name, fallback) => {
    const raw = text(name, String(fallback));
    const n = Number(raw);
    if (/^\d+$/.test(raw) && n >= 1 && n <= 65535) return n;
    problems.push(`${name} ist kein gueltiger Port, es gilt ${fallback}`);
    return fallback;
  };

  let password = env.BABYPHONE_PASSWORD ?? '';
  let passwordProblem = null;
  if (!password.trim()) passwordProblem = 'missing';
  else if (password.length < MIN_PASSWORD) passwordProblem = 'too_short';
  else if (password.length > MAX_PASSWORD) passwordProblem = 'too_long';
  if (passwordProblem) {
    password = '';
    problems.push(`BABYPHONE_PASSWORD fehlt oder hat nicht ${MIN_PASSWORD} bis ${MAX_PASSWORD} Zeichen: Die Seite zeigt nur einen Hinweis`);
  }

  const allowedHosts = text('ALLOWED_HOSTS', '').toLowerCase().split(',').map((h) => h.trim()).filter((h) => {
    if (h && !/^[a-z0-9_.-]{1,253}$/.test(h)) problems.push('ALLOWED_HOSTS enthaelt einen ungueltigen Namen (ohne http:// und ohne Port angeben)');
    return /^[a-z0-9_.-]{1,253}$/.test(h);
  });

  let country = text('AVENT_COUNTRY', 'DE').toUpperCase();
  if (!Object.hasOwn(COUNTRY_ROUTING, country)) {
    problems.push('AVENT_COUNTRY ist kein bekannter Laendercode, es gilt DE');
    country = 'DE';
  }

  return {
    password,
    passwordProblem,
    allowedHosts,
    country,
    dataDir: path.resolve(text('DATA_DIR', '/data')),
    host: text('BIND_HOST', '0.0.0.0'),
    port: port('PORT', 8080),
    bridgeBin: text('BRIDGE_BIN', '/usr/local/bin/avent-webrtc-bridge'),
    go2rtcBin: text('GO2RTC_BIN', '/usr/local/bin/go2rtc'),
    bridgePort: port('BRIDGE_PORT', 38554),
    bridgeStatusPort: port('BRIDGE_STATUS_PORT', 38555),
    go2rtcPort: port('GO2RTC_PORT', 1984),
    timeZone: text('TZ', 'Europe/Berlin'),
    problems,
  };
}
