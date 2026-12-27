// Konfiguration aus der Umgebung lesen und pruefen. Wirft nie; Probleme landen in `problems`.
import fs from 'node:fs';
import path from 'node:path';
import { parseTrustedProxy } from './http/proxy.js';

const DEFAULTS = Object.freeze({
  port: 8080,
  tz: 'Europe/Berlin',
  releaseHour: 9,
  tvmazeUrl: 'https://api.tvmaze.com',
  tmdbUrl: 'https://api.themoviedb.org/3',
  plextvUrl: 'https://plex.tv',
  plextvClientsUrl: 'https://clients.plex.tv',
});

function text(env, key) {
  const v = env[key];
  return typeof v === 'string' ? v.trim() : '';
}

/** http(s)-URL ohne Zugangsdaten parsen, sonst null. */
function parseHttpUrl(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('de-DE', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function detectContainer() {
  try {
    return fs.existsSync('/.dockerenv');
  } catch {
    return false;
  }
}

/**
 * @param {Record<string,string|undefined>} env
 * @param {{inContainer?: boolean, cwd?: string}} [opts]
 */
export function loadConfig(env = process.env, opts = {}) {
  const problems = [];
  const add = (level, code, message) => problems.push(Object.freeze({ level, code, message }));

  // PORT
  let port = DEFAULTS.port;
  const portRaw = text(env, 'PORT');
  if (portRaw) {
    const n = Number(portRaw);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) port = n;
    else add('warn', 'PORT_INVALID', `PORT ist ungueltig, Standard ${DEFAULTS.port} wird verwendet.`);
  }

  // TZ
  let tz = DEFAULTS.tz;
  const tzRaw = text(env, 'TZ');
  if (tzRaw) {
    if (validTimeZone(tzRaw)) tz = tzRaw;
    else add('warn', 'TZ_INVALID', `TZ ist ungueltig, Standard ${DEFAULTS.tz} wird verwendet.`);
  }

  // RELEASE_HOUR
  let releaseHour = DEFAULTS.releaseHour;
  const hourRaw = text(env, 'RELEASE_HOUR');
  if (hourRaw) {
    const n = Number(hourRaw);
    if (Number.isInteger(n) && n >= 0 && n <= 23) releaseHour = n;
    else add('warn', 'RELEASE_HOUR_INVALID', `RELEASE_HOUR muss 0-23 sein, Standard ${DEFAULTS.releaseHour} wird verwendet.`);
  }

  // DATA_DIR
  const inContainer = opts.inContainer ?? detectContainer();
  const cwd = opts.cwd ?? process.cwd();
  const dataDirRaw = text(env, 'DATA_DIR');
  const dataDir = dataDirRaw
    ? path.resolve(cwd, dataDirRaw)
    : inContainer ? '/data' : path.resolve(cwd, 'data');

  // Upstream-Adressen (Overrides fuer Tests)
  const upstream = (key, fallback) => {
    const raw = text(env, key);
    if (!raw) return fallback;
    const u = parseHttpUrl(raw);
    if (!u) {
      add('warn', `${key}_INVALID`, `${key} ist keine gueltige http(s)-Adresse, Standard wird verwendet.`);
      return fallback;
    }
    return u.href.replace(/\/+$/, '');
  };
  const tvmazeUrl = upstream('TVMAZE_URL', DEFAULTS.tvmazeUrl);
  const tmdbUrl = upstream('TMDB_URL', DEFAULTS.tmdbUrl);
  // plex.tv (Home-Nutzer, Tokens): feste https-Hosts. PLEXTV_URL nur fuer den Mock, gilt dann fuer beide.
  // Nur Loopback erlaubt (Mock); jedes andere Ziel bekaeme sonst PLEX_TOKEN zu sehen.
  let plextvOverride = upstream('PLEXTV_URL', null);
  if (plextvOverride) {
    const host = new URL(plextvOverride).hostname;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) {
      add('warn', 'PLEXTV_URL_INVALID', 'PLEXTV_URL ist nur fuer lokale Tests (127.0.0.1/localhost) erlaubt, Standard wird verwendet.');
      plextvOverride = null;
    }
  }
  const plextvUrl = plextvOverride ?? DEFAULTS.plextvUrl;
  const plextvClientsUrl = plextvOverride ?? DEFAULTS.plextvClientsUrl;

  // BASE_URL
  let baseUrl = '';
  let baseUrlOk = false;
  let isLocalDev = false;
  const baseRaw = text(env, 'BASE_URL');
  if (!baseRaw) {
    add('error', 'BASE_URL_MISSING', 'BASE_URL ist nicht gesetzt (oeffentliche https-Adresse des Portals).');
  } else {
    const u = parseHttpUrl(baseRaw);
    if (!u) {
      add('error', 'BASE_URL_INVALID', 'BASE_URL ist keine gueltige http(s)-Adresse.');
    } else {
      baseUrl = u.origin;
      isLocalDev = u.protocol === 'http:' && u.hostname === 'localhost';
      baseUrlOk = u.protocol === 'https:' || isLocalDev;
      if (!baseUrlOk) {
        add('error', 'BASE_URL_NOT_HTTPS', 'BASE_URL muss mit https:// beginnen (nur http://localhost ist lokal erlaubt).');
      }
    }
  }

  // Plex
  let plexUrl = '';
  const plexUrlRaw = text(env, 'PLEX_URL');
  const plexToken = text(env, 'PLEX_TOKEN');
  if (plexUrlRaw) {
    const u = parseHttpUrl(plexUrlRaw);
    if (u) plexUrl = u.href.replace(/\/+$/, '');
    else add('warn', 'PLEX_URL_INVALID', 'PLEX_URL ist keine gueltige http(s)-Adresse.');
  }
  const plexConfigured = Boolean(plexUrl && plexToken);
  if (!plexConfigured) add('warn', 'PLEX_NOT_CONFIGURED', 'Plex nicht konfiguriert (PLEX_URL und PLEX_TOKEN).');

  // TMDB
  const tmdbToken = text(env, 'TMDB_TOKEN');
  const tmdbConfigured = Boolean(tmdbToken);
  if (!tmdbConfigured) add('info', 'TMDB_NOT_CONFIGURED', 'TMDB_TOKEN fehlt: Titel und Texte erscheinen englisch (TVmaze).');

  // Reverse-Proxy
  const proxyRaw = text(env, 'TRUSTED_PROXY');
  const { rules, invalid, tooBroad } = parseTrustedProxy(proxyRaw);
  if (tooBroad.length) {
    add('warn', 'TRUSTED_PROXY_TOO_BROAD', 'TRUSTED_PROXY mit Praefixlaenge 0 (vertraut jedem) wird abgelehnt.');
  }
  if (invalid.length) {
    add('warn', 'TRUSTED_PROXY_INVALID', `TRUSTED_PROXY enthaelt ${invalid.length} ungueltigen Eintrag (erlaubt: IPv4 oder IPv4-CIDR).`);
  }
  if (!rules.length) {
    // Hinter einem https-Proxy ist das fast sicher ein Fehler (falsche Client-IP fuer die Login-Bremse)
    const behindProxy = baseUrl.startsWith('https://');
    add(behindProxy ? 'warn' : 'info', 'TRUSTED_PROXY_EMPTY',
      behindProxy
        ? 'TRUSTED_PROXY nicht gesetzt, aber BASE_URL ist https: X-Forwarded-* wird ignoriert, alle Anfragen erscheinen mit der Proxy-IP.'
        : 'TRUSTED_PROXY nicht gesetzt: X-Forwarded-* wird ignoriert.');
  }

  // Push-Allowlist-Erweiterung (nur Tests)
  const pushAllowHosts = [];
  for (const h of text(env, 'PUSH_ALLOW_HOSTS').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    if (/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(h)) pushAllowHosts.push(h);
    else add('warn', 'PUSH_ALLOW_HOSTS_INVALID', 'PUSH_ALLOW_HOSTS enthaelt einen ungueltigen Hostnamen (ignoriert).');
  }

  // Erst-Admin
  const adminUser = text(env, 'ADMIN_USER');
  const adminPassword = text(env, 'ADMIN_PASSWORD');
  const adminConfigured = Boolean(adminUser && adminPassword);

  return Object.freeze({
    port,
    tz,
    releaseHour,
    dataDir,
    tvmazeUrl,
    tmdbUrl,
    plextvUrl,
    plextvClientsUrl,
    baseUrl,
    baseUrlOk,
    isLocalDev,
    secureCookies: !isLocalDev,
    vapidSubject: baseUrl.startsWith('https://') ? baseUrl : 'https://localhost',
    plexUrl,
    plexToken,
    plexConfigured,
    tmdbToken,
    tmdbConfigured,
    trustedProxies: Object.freeze(rules.map((r) => Object.freeze(r))),
    pushAllowHosts: Object.freeze(pushAllowHosts),
    adminUser,
    adminPassword,
    adminConfigured,
    problems: Object.freeze(problems),
  });
}

/** Alle geheimen Werte (fuer die Log-Schwaerzung). */
export function secretsOf(config) {
  return [config.plexToken, config.tmdbToken, config.adminPassword].filter(Boolean);
}

/** Log-sichere Zusammenfassung ohne Secrets. */
export function describeConfig(config) {
  return {
    port: config.port,
    tz: config.tz,
    releaseHour: config.releaseHour,
    dataDir: config.dataDir,
    baseUrl: config.baseUrl || null,
    baseUrlOk: config.baseUrlOk,
    isLocalDev: config.isLocalDev,
    plexConfigured: config.plexConfigured,
    tmdbConfigured: config.tmdbConfigured,
    adminConfigured: config.adminConfigured,
    trustedProxyRules: config.trustedProxies.length,
  };
}
