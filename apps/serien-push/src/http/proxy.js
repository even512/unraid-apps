// Vertrauen in X-Forwarded-*: nur wenn die direkte Gegenstelle zu TRUSTED_PROXY passt.
import net from 'node:net';

/** "::ffff:1.2.3.4" -> "1.2.3.4"; sonst unveraendert (getrimmt). */
export function normalizeIp(ip) {
  if (typeof ip !== 'string') return '';
  const s = ip.trim();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  return m && net.isIPv4(m[1]) ? m[1] : s;
}

function ipv4ToNumber(ip) {
  return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

/**
 * TRUSTED_PROXY lesen: kommagetrennte IPv4-Adressen oder IPv4-CIDR (auch als IPv4-mapped IPv6).
 * Praefixlaenge 0 (0.0.0.0/0, ::/0) vertraut jedem und wird abgelehnt (`tooBroad`).
 * @returns {{rules: Array<{base:number,bits:number}>, invalid: string[], tooBroad: string[]}}
 */
export function parseTrustedProxy(value) {
  const rules = [];
  const invalid = [];
  const tooBroad = [];
  const parts = String(value ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const [addrRaw, bitsRaw, ...rest] = part.split('/');
    const addr = normalizeIp(addrRaw);
    let bits = 32;
    if (bitsRaw !== undefined) {
      if (!/^\d{1,3}$/.test(bitsRaw)) {
        invalid.push(part);
        continue;
      }
      bits = Number(bitsRaw);
    }
    if (bitsRaw !== undefined && bits === 0 && !rest.length) {
      tooBroad.push(part); // z. B. 0.0.0.0/0 oder ::/0
      continue;
    }
    if (rest.length || bits > 32 || !net.isIPv4(addr)) {
      invalid.push(part);
      continue;
    }
    rules.push({ base: ipv4ToNumber(addr), bits });
  }
  return { rules, invalid, tooBroad };
}

export function isTrustedAddress(ip, rules) {
  const addr = normalizeIp(ip);
  if (!rules?.length || !net.isIPv4(addr)) return false;
  const n = ipv4ToNumber(addr);
  return rules.some(({ base, bits }) => {
    const div = 2 ** (32 - bits);
    return Math.floor(n / div) === Math.floor(base / div);
  });
}

/**
 * Client-IP und Protokoll bestimmen. X-Forwarded-* zaehlt nur, wenn die Socket-Gegenstelle
 * vertrauenswuerdig ist; dann wird die Kette von rechts gelesen (erste nicht vertraute Adresse).
 */
export function clientInfo(req, rules) {
  const socketIp = normalizeIp(req.socket?.remoteAddress ?? '');
  const direct = { ip: socketIp, proto: req.socket?.encrypted ? 'https' : 'http', viaProxy: false };
  if (!isTrustedAddress(socketIp, rules)) return direct;

  const xff = req.headers['x-forwarded-for'];
  let ip = socketIp;
  if (typeof xff === 'string' && xff.trim()) {
    const chain = xff.split(',').map(normalizeIp).filter(Boolean);
    let found = null;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      if (!net.isIP(chain[i])) break; // Muell in der Kette: Socket-Adresse behalten
      found = chain[i];
      if (!isTrustedAddress(chain[i], rules)) break;
    }
    if (found) ip = found;
  }

  const xfp = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  const proto = xfp === 'https' || xfp === 'http' ? xfp : direct.proto;
  return { ip, proto, viaProxy: true };
}
