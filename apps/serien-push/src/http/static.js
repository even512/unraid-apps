// Statische Dateien NUR aus fester Whitelist (Pfad -> Datei in src/web/). Keine Pfad-Berechnung
// aus Anfragedaten: Unbekanntes ist 404, Traversal-Versuche treffen nie das Dateisystem.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../log.js';

export const DEFAULT_WEB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web');

const JS = 'text/javascript; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
const MANIFEST = 'application/manifest+json';
const HTML = 'text/html; charset=utf-8';
const ICON_CACHE = 'public, max-age=604800';

/** Neue Dateien (z. B. Icons) hier eintragen. cache: 'no-cache' = immer per ETag pruefen. */
export const STATIC_FILES = Object.freeze([
  { path: '/style.css', file: 'style.css', type: CSS, cache: 'no-cache' },
  { path: '/app.js', file: 'app.js', type: JS, cache: 'no-cache' },
  { path: '/sw.js', file: 'sw.js', type: JS, cache: 'no-cache' },
  { path: '/manifest.webmanifest', file: 'manifest.webmanifest', type: MANIFEST, cache: 'no-cache' },
  { path: '/offline.html', file: 'offline.html', type: HTML, cache: 'no-cache' },
  { path: '/tmdb-logo.svg', file: 'tmdb-logo.svg', type: 'image/svg+xml', cache: ICON_CACHE },
  // Browser fragen /favicon.ico unaufgefordert ab; PNG-Inhalt ist dort erlaubt
  { path: '/favicon.ico', file: 'icons/icon-192.png', type: 'image/png', cache: ICON_CACHE },
  ...['icon-192.png', 'icon-512.png', 'icon-maskable-192.png', 'icon-maskable-512.png', 'badge-96.png']
    .map((name) => ({ path: `/icons/${name}`, file: `icons/${name}`, type: 'image/png', cache: ICON_CACHE })),
]);

export function createStaticHandler(webDir = DEFAULT_WEB_DIR, files = STATIC_FILES) {
  const table = new Map(files.map((f) => [f.path, f]));

  return {
    has: (pathname) => table.has(pathname),

    /** Liefert ein Antwort-Objekt (status/headers/body) oder 304. */
    async serve(pathname, req) {
      const entry = table.get(pathname);
      if (!entry) return null;
      let data;
      try {
        data = await readFile(path.join(webDir, entry.file));
      } catch (err) {
        log.warn('statische Datei nicht lesbar', { path: pathname, error: err });
        return { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: 'Not Found' };
      }
      const etag = `"${createHash('sha256').update(data).digest('base64url').slice(0, 22)}"`;
      const headers = { 'Content-Type': entry.type, 'Cache-Control': entry.cache, ETag: etag };
      if (req.headers['if-none-match'] === etag) return { status: 304, headers, body: '' };
      return { status: 200, headers, body: data };
    },
  };
}
