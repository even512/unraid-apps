// Oberflaeche ausliefern: Der Ordner wird einmal beim Start gelesen. Anfragen schlagen nur in dieser Liste
// nach, aus einer Adresse entsteht nie ein Dateipfad.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { errorCode, log } from '../log.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

export function loadStatic(webDir) {
  const files = new Map();
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      const url = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(full, url);
      else if (entry.isFile() && TYPES[path.extname(entry.name)]) {
        const body = fs.readFileSync(full);
        const etag = `"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
        files.set(url, { body, etag, type: TYPES[path.extname(entry.name)] });
      }
    }
  };
  try {
    walk(webDir, '');
  } catch (err) {
    log.error('Oberflaeche nicht lesbar', { code: errorCode(err) });
  }
  const index = files.get('/index.html');
  if (index) files.set('/', index);
  else log.error('Oberflaeche fehlt: web/index.html');
  return files;
}
