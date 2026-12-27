// Serienseite /serie/:id: Kopf, naechste Folge, alle Staffeln mit allen Folgen.
import { html } from './html.js';
import { renderPage } from './layout.js';
import { cover, progressBar, seenMark } from './parts.js';
import { dateLabel, fullDateLabel, clockLabel, episodesLabel, capitalize, dayLabel } from './format.js';
import { localDate } from '../detect.js';

const dateOf = (ep, tz) => (ep.releaseAt !== null ? localDate(ep.releaseAt, tz) : ep.airdate);
/** Uhrzeit nur, wenn sie bekannt ist (sonst ist release_at nur die Standard-Stunde). */
const timeOf = (ep, tz) => (ep.releaseAt !== null && ep.airtimeKnown ? `, ${clockLabel(ep.releaseAt, tz)}` : '');
const episodeName = (ep) => ep.name || (ep.number === null ? 'Special' : `Folge ${ep.number}`);

function nextBlock(show, { today, tz }) {
  const ep = show.nextEpisode;
  let body;
  if (ep) {
    const date = dateOf(ep, tz);
    body = html`<p><strong>Staffel ${ep.season}, ${episodesLabel([ep.number])}</strong>${ep.name ? `: ${ep.name}` : ''}</p>
<p class="next-when">${date ? `${fullDateLabel(date)}${timeOf(ep, tz)}` : 'Termin noch offen'}</p>`;
  } else {
    if (show.ended) return '';
    const season = show.seasons.find((s) => s.premiereDate && s.premiereDate >= today);
    body = season
      ? html`<p><strong>Staffel ${season.number}</strong> startet</p><p class="next-when">${fullDateLabel(season.premiereDate)}</p>`
      : html`<p>Kein Termin bekannt</p>`;
  }
  return html`<section class="next-episode" aria-labelledby="naechste"><h2 id="naechste">Nächste Folge</h2>${body}</section>`;
}

function episodeRow(ep, { today, tz }) {
  const date = dateOf(ep, tz);
  let when = 'Termin noch offen';
  if (date && ep.upcoming) when = `erscheint am ${dateLabel(date, today)}${timeOf(ep, tz)}`;
  else if (date) when = dateLabel(date, today);
  return html`<li${ep.upcoming ? html` class="upcoming"` : ''}>
<span class="ep-number">${ep.number ?? '–'}</span>
<div class="ep-text"><p>${episodeName(ep)}</p><p class="ep-date">${when}</p></div>
${ep.watched === true ? seenMark : ''}</li>`;
}

function seasonSummary(season, today) {
  const count = season.episodes.length;
  if (!count) {
    const start = season.premiereDate ? `Start ${dayLabel(season.premiereDate, today)}` : 'Termin noch offen';
    return season.episodeOrder ? `${start}, ${season.episodeOrder} Folgen angekündigt` : start;
  }
  const total = count === 1 ? '1 Folge' : `${count} Folgen`;
  return season.watched !== null && season.aired ? `${total}, ${season.watched} von ${season.aired} gesehen` : total;
}

function seasonBlock(season, show, time) {
  return html`<details class="season"${season.number === show.openSeason ? html` open` : ''}>
<summary><h3>Staffel ${season.number}</h3><span class="meta">${capitalize(seasonSummary(season, time.today))}</span></summary>
${season.episodes.length ? html`<ul class="episodes">${season.episodes.map((e) => episodeRow(e, time))}</ul>`
    : html`<p class="meta">Zu dieser Staffel sind noch keine Folgen bekannt.</p>`}
</details>`;
}

function watchButton(show) {
  if (!show.onWatchlist && !show.selectable) return '';
  return html`<button type="button" class="btn${show.onWatchlist ? '' : ' primary'}" data-watch="${show.id}" data-title="${show.title}" data-on="${show.onWatchlist ? '1' : '0'}"${
    show.inPlex ? '' : html` data-gone="1"`}>${show.onWatchlist ? 'Von der Watchlist nehmen' : 'Auf die Watchlist'}</button>`;
}

/** @param {{shell: object, show: object, notice?: string|null, now: number, tz: string}} page show aus getShowDetail */
export function showPage({ shell, show, notice = null, now, tz }) {
  const time = { tz, today: localDate(now, tz) };
  const facts = [show.year, show.network, show.statusText].filter(Boolean).join(' · ');
  return renderPage({
    title: show.title,
    shell,
    body: html`<div class="show-head">${cover(show.title, show.posterUrl)}
<div class="show-info">
<h1>${show.title}</h1>
${facts ? html`<p class="meta">${facts}</p>` : ''}
${show.genres.length ? html`<ul class="genres" aria-label="Genres">${show.genres.map((g) => html`<li>${g}</li>`)}</ul>` : ''}
${show.inPlex ? '' : html`<p class="meta">Nicht in Plex</p>`}
${watchButton(show)}
${progressBar(show.progress)}
${show.summary ? html`<p>${show.summary}</p>` : ''}
</div></div>
${notice ? html`<p class="notice error" role="status">${notice}</p>` : ''}
${nextBlock(show, time)}
<section aria-labelledby="staffeln"><div class="section-head"><h2 id="staffeln">Staffeln</h2></div>
${show.seasons.length ? html`<div class="seasons">${show.seasons.map((s) => seasonBlock(s, show, time))}</div>`
    : html`<p class="empty">Noch keine Folgen bekannt. Schau später noch einmal vorbei.</p>`}
</section>`,
  });
}
