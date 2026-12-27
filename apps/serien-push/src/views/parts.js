// Wiederverwendbare Bausteine: Symbole, Cover, Hinweise, lange Listen.
import { html, raw } from './html.js';

const svg = (inner) => raw(`<svg class="icon" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`);

export const ICON = Object.freeze({
  home: svg('<path d="M4 11.5 12 4l8 7.5V20h-5.5v-5h-5v5H4z"/>'),
  shows: svg('<rect x="4" y="4" width="6.5" height="9" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="9" rx="1.5"/><path d="M4 17h16M4 20.5h10"/>'),
  wish: svg('<path d="M5 5h14a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 16h-6l-4.5 4V16H5a1.5 1.5 0 0 1-1.5-1.5v-8A1.5 1.5 0 0 1 5 5z"/><path d="M12 7.8v5.4M9.3 10.5h5.4"/>'),
  user: svg('<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c.8-4 3.700-6 7.500-6s6.700 2 7.500 6"/>'),
  admin: svg('<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>'),
  check: svg('<path d="m5 12.500 4.500 4.500L19 7.500"/>'),
  close: svg('<path d="M6 6l12 12M18 6 6 18"/>'),
  search: svg('<circle cx="10.500" cy="10.500" r="6"/><path d="m15 15 5 5"/>'),
});

const POSTER_HOSTS = new Set(['static.tvmaze.com', 'image.tmdb.org']);

/** Bild-Adresse nur von den beiden erlaubten Quellen, sonst null (passt zur CSP). */
export function safePoster(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.port && POSTER_HOSTS.has(u.hostname) ? u.href : null;
  } catch {
    return null;
  }
}

/** Cover mit Platzhalter dahinter; der Titel steht immer daneben, deshalb ist das Bild dekorativ. */
export function cover(title, url) {
  const src = safePoster(url);
  return html`<span class="cover"><span class="cover-title" aria-hidden="true">${title}</span>${src ? html`<img src="${src}" alt="" loading="lazy" decoding="async">` : ''}</span>`;
}

export const notice = (error, success) => html`${error ? html`<p class="notice error" role="alert">${error}</p>` : ''}${success ? html`<p class="notice ok" role="status">${success}</p>` : ''}`;

/** Gesehen-Fortschritt (nur bei verknuepftem Konto). <progress> statt Inline-Style (CSP). */
export function progressBar(p) {
  if (!p || !p.total) return '';
  return html`<span class="progress-box${p.complete ? ' complete' : ''}"><progress max="${p.total}" value="${p.watched}" aria-hidden="true"></progress><span class="progress-text">${
    p.complete ? 'Alles gesehen' : `${p.watched} von ${p.total} gesehen`}</span></span>`;
}

/** Haken „gesehen“ in der Akzentfarbe. */
export const seenMark = html`<span class="seen">${ICON.check}<span>gesehen</span></span>`;

/** Lange Liste: die ersten `first` Eintraege direkt, der Rest aufklappbar. */
export function foldedList(items, { first, className, label }) {
  const rest = items.length - first;
  return html`<ul class="${className}">${items.slice(0, first)}</ul>
${rest > 0 ? html`<details class="more"><summary class="btn">${label(rest)}</summary><ul class="${className}">${items.slice(first)}</ul></details>` : ''}`;
}
