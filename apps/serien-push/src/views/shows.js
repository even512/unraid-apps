// Serien-Auswahl: alles aus Plex; Cover/Titel oeffnet die Detailseite, der Knopf schaltet die Watchlist um.
import { html } from './html.js';
import { renderPage } from './layout.js';
import { ICON, cover } from './parts.js';

function showTile(s) {
  const search = `${s.title} ${s.originalTitle}`;
  const text = html`${cover(s.title, s.posterUrl)}<span class="pick-title">${s.title}</span><span class="meta">${s.year ?? ''}</span>`;
  if (!s.selectable && !s.onWatchlist) {
    return html`<li class="pick-item off" data-search="${search}"><div class="pick">${text}
<span class="meta">${s.matchState === 'pending' ? 'Wird noch vorbereitet' : 'Keine Termine bekannt'}</span></div></li>`;
  }
  return html`<li class="pick-item" data-search="${search}">
${s.selectable ? html`<a class="pick" href="/serie/${s.id}">${text}</a>` : html`<div class="pick">${text}</div>`}
<button type="button" class="pick-state" data-pick="${s.id}" data-title="${s.title}" data-on="${s.onWatchlist ? '1' : '0'}">${ICON.check}<span data-state>${s.onWatchlist ? 'Auf der Watchlist' : 'Hinzufügen'}</span><span class="sr-only">: ${s.title}</span><span class="sr-only" data-off-hint${s.onWatchlist ? '' : html` hidden`}>, antippen zum Entfernen</span></button></li>`;
}

function emptyText({ shell, plexConfigured, plexOk }) {
  if (plexConfigured && plexOk !== false) {
    return html`<p>Die Serien werden gerade aus Plex geholt. Beim ersten Mal dauert das ein paar Minuten.</p>
<p><a class="btn" href="/serien">Neu laden</a></p>`;
  }
  if (shell.isAdmin) {
    return html`<p>${plexConfigured ? 'Plex ist gerade nicht erreichbar. Einzelheiten stehen in der Verwaltung.'
      : 'Plex ist noch nicht eingerichtet. Was fehlt, steht in der Verwaltung.'}</p>
<p><a class="btn primary" href="/admin/status">Zur Verwaltung</a></p>`;
  }
  return html`<p>Die Serien aus Plex lassen sich gerade nicht laden. ${shell.adminName
    ? `Sag ${shell.adminName} kurz Bescheid.` : 'Bitte versuche es später noch einmal.'}</p>`;
}

export function showsPage({ shell, shows, plexConfigured, plexOk }) {
  const picked = shows.filter((s) => s.onWatchlist).length;
  const list = html`<p class="lead">Setz mit dem Knopf auf eure gemeinsame Watchlist, was ihr verfolgen wollt. Ein Tipp aufs Cover zeigt alle Folgen. <span data-picked-text>${
    picked === 1 ? '1 Serie ist drauf.' : `${picked} Serien sind drauf.`}</span></p>
<div class="searchbar"><label for="filter" class="sr-only">Serien filtern</label>${ICON.search}
<input id="filter" type="search" placeholder="Titel eingeben" autocomplete="off" spellcheck="false" enterkeyhint="search"></div>
<ul class="grid" data-shows>${shows.map(showTile)}</ul>
<div class="empty" data-no-match role="status" hidden><p>In Plex ist keine Serie mit diesem Namen.</p>
<p><a class="btn primary" href="/anfragen" data-wish-link>Als neue Serie suchen</a></p></div>
<p class="after-list">Nicht dabei? <a href="/anfragen">Wünsch dir eine neue Serie</a>.</p>`;
  return renderPage({
    title: 'Serien',
    shell,
    body: html`<h1>Serien aus Plex</h1>
${shows.length ? list : html`<div class="empty">${emptyText({ shell, plexConfigured, plexOk })}</div>`}`,
  });
}
