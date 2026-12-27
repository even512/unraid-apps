// Gemeinsames Seitengeruest. Skripte und Styles nur als Dateien (CSP ohne Inline-Code).
import { html } from './html.js';
import { ICON } from './parts.js';

const ADMIN_TAB = { id: 'verwaltung', href: '/admin/status', label: 'Verwaltung', icon: ICON.admin };
const TABS = [
  { id: 'start', href: '/', label: 'Start', icon: ICON.home },
  { id: 'serien', href: '/serien', label: 'Serien', icon: ICON.shows },
  { id: 'anfragen', href: '/anfragen', label: 'Anfragen', icon: ICON.wish },
  { id: 'konto', href: '/konto', label: 'Konto', icon: ICON.user },
];

function navigation(shell) {
  const badges = { start: shell.unread, ...(shell.isAdmin ? { anfragen: shell.openRequests } : {}) };
  const spoken = { start: 'neu', anfragen: 'offen' };
  const tabs = shell.isAdmin ? [...TABS, ADMIN_TAB] : TABS;
  return html`<nav class="tabs" aria-label="Hauptmenü">
${tabs.map((t) => html`<a href="${t.href}"${t.id === shell.active ? html` aria-current="page"` : ''}>${t.icon}<span>${t.label}</span>${t.id in badges
    ? html`<span class="badge" data-badge="${t.id}"${badges[t.id] ? '' : html` hidden`}><span data-count>${badges[t.id]}</span><span class="sr-only"> ${spoken[t.id]}</span></span>` : ''}</a>`)}
</nav>`;
}

/**
 * @param {{title: string, body: object, shell?: object|null, narrow?: boolean}} page
 * shell (nur angemeldet): {user, csrf, active, isAdmin, unread, openRequests, tmdb}; siehe routes/shell.js
 */
export function renderPage({ title, body, shell = null, narrow = false }) {
  // Vor dem Pflichtwechsel des Passworts fuehren alle Menuepunkte nur zurueck, also weglassen
  const nav = shell && !shell.user.mustChangePassword ? navigation(shell) : '';
  return html`<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0c1517">
${shell ? html`<meta name="csrf-token" content="${shell.csrf}">` : ''}
<title>${title} – Serien-Push</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" href="/icons/icon-192.png">
<link rel="apple-touch-icon" href="/icons/icon-192.png">
<link rel="stylesheet" href="/style.css">
<script src="/app.js" defer></script>
</head>
<body${nav ? html` class="has-tabs"` : ''}>
<a class="skip" href="#inhalt">Zum Inhalt</a>
${shell ? html`<header class="top"><div class="top-inner"><a class="brand" href="/"><img src="/icons/icon-192.png" alt="" width="32" height="32">Serien-Push</a>${nav}</div></header>` : ''}
<main id="inhalt" class="${narrow ? 'page narrow' : 'page'}" tabindex="-1">
${body}
</main>
<footer class="page-footer">
<p>Seriendaten von <a href="https://www.tvmaze.com/" rel="noopener noreferrer">TVmaze</a> (<a href="https://creativecommons.org/licenses/by-sa/4.0/deed.de" rel="noopener noreferrer">CC BY-SA</a>)</p>
${shell?.tmdb ? html`<p><a href="https://www.themoviedb.org" rel="noopener noreferrer"><img class="tmdb-logo" src="/tmdb-logo.svg" alt="TMDB" width="92" height="12"></a></p>
<p lang="en">This product uses <a href="https://www.themoviedb.org/" rel="noopener noreferrer">TMDB</a> and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.</p>` : ''}
</footer>
<div id="snack" class="snack" role="status" aria-live="polite"></div>
</body>
</html>
`;
}

const ERROR_TITLE = Object.freeze({ 403: 'Das geht hier nicht', 404: 'Nicht gefunden', 429: 'Kurz durchatmen', 503: 'Gerade viel los' });

export function renderErrorPage(status, message) {
  const title = ERROR_TITLE[status] ?? 'Das hat nicht geklappt';
  return renderPage({
    title,
    narrow: true,
    body: html`<div class="solo"><h1>${title}</h1>
<p>${status === 405 ? 'Diese Seite lässt sich nicht direkt öffnen.' : message}</p>
<p><a class="btn primary" href="/">Zur Startseite</a></p></div>`,
  });
}
