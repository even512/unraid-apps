// Anfragen: Suche nach neuen Serien, eigene bzw. (Admin) alle Anfragen mit Bearbeitung.
import { html } from './html.js';
import { renderPage } from './layout.js';
import { ICON, cover, foldedList } from './parts.js';
import { dayLabel, capitalize, nameOf } from './format.js';
import { localDate } from '../detect.js';
import { SEARCH_MIN, SEARCH_MAX } from '../requests.js';

const LIST_FIRST = 15;

/** Was der Status fuer die anfragende Person bedeutet. */
const USER_HINT = Object.freeze({
  open: 'Ist angekommen, du bekommst Bescheid.',
  obtained: 'Ist besorgt und kommt bald in Plex.',
  rejected: 'Klappt leider nicht.',
  in_plex: 'Ist da und steht auf der Watchlist.',
});

function adminActions(r) {
  const field = `nachricht-${r.id}`;
  return html`<details class="answer"${r.status === 'open' ? html` open` : ''}><summary>Antworten</summary>
<label for="${field}">Nachricht dazu (optional)</label>
<input id="${field}" data-note maxlength="500" autocomplete="off" value="${r.adminNote}">
<div class="actions"><button type="button" class="btn primary" data-set="obtained">Besorgt</button>
<button type="button" class="btn" data-set="rejected">Ablehnen</button>
<button type="button" class="btn" data-set="open">Wieder öffnen</button></div></details>`;
}

function requestItem(r, { shell, today, tz }) {
  const day = dayLabel(localDate(r.createdAt, tz), today);
  return html`<li class="request" data-request="${r.id}" data-status="${r.status}">
${cover(r.title, r.posterUrl)}
<div class="request-text">
<h3><span data-title>${r.title}</span> <span class="year" data-year>${r.year ?? ''}</span></h3>
<p><span class="pill" data-pill>${capitalize(r.statusText)}</span></p>
<p class="meta">${shell.isAdmin ? `${capitalize(r.requester ?? 'jemand')}, ${day}` : capitalize(day)}</p>
${shell.isAdmin ? '' : html`<p>${USER_HINT[r.status] ?? ''}</p>`}
<p class="quote" data-quote${r.adminNote ? '' : html` hidden`}>${r.adminNote}</p>
${shell.isAdmin && r.status !== 'in_plex' ? adminActions(r) : ''}
</div></li>`;
}

export function requestsPage({ shell, requests, query = '', now, tz }) {
  const ctx = { shell, today: localDate(now, tz), tz };
  // Vorlage fuer app.js: eine eben gestellte Anfrage erscheint ohne Neuladen in der Liste
  const blank = {
    id: 0, title: '', year: '', posterUrl: null, status: 'open', statusText: 'offen', adminNote: '',
    requester: nameOf(shell.user), createdAt: now,
  };
  const items = requests.map((r) => requestItem(r, ctx));
  return renderPage({
    title: 'Anfragen',
    shell,
    body: html`<h1>Neue Serie wünschen</h1>
<p class="lead">Such eine Serie, die noch nicht in Plex ist.${shell.isAdmin ? '' : shell.adminName ? ` ${shell.adminName} bekommt dann Bescheid.` : ' Dein Wunsch wird dann weitergegeben.'}</p>
<form class="searchbar" role="search" action="/anfragen" data-search-form>
<label for="suche" class="sr-only">Serie suchen</label>${ICON.search}
<input id="suche" name="q" type="search" value="${query}" placeholder="Name der Serie" required minlength="${SEARCH_MIN}" maxlength="${SEARCH_MAX}" autocomplete="off" enterkeyhint="search">
<button type="submit" class="btn primary">Suchen</button>
</form>
<div data-results aria-live="polite"></div>
<section aria-labelledby="anfragen"><div class="section-head"><h2 id="anfragen">${shell.isAdmin ? 'Alle Anfragen' : 'Deine Anfragen'}</h2></div>
<div data-requests>${foldedList(items, { first: LIST_FIRST, className: 'requests', label: (n) => `${n} weitere anzeigen` })}</div>
<p class="empty" data-requests-empty${requests.length ? html` hidden` : ''}>${shell.isAdmin
    ? 'Noch keine Anfragen. Neue Wünsche erscheinen hier, du bekommst eine Meldung.'
    : 'Noch nichts angefragt. Was du dir oben aussuchst, steht danach hier.'}</p>
</section>
<template data-request-template>${requestItem(blank, ctx)}</template>`,
  });
}
