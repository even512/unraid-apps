// Startseite: Neuigkeiten, Demnaechst, Watchlist-Kacheln.
import { html } from './html.js';
import { renderPage } from './layout.js';
import { ICON, cover, foldedList, progressBar, seenMark } from './parts.js';
import { dateLabel, dayLabel, whenLabel, capitalize, episodesLabel, nameOf } from './format.js';
import { localDate } from '../detect.js';

const FEED_FIRST = 6;
const UPCOMING_MAX = 30;

const KIND = Object.freeze({
  season_announced: 'Neue Staffel',
  premiere_date: 'Starttermin',
  request_new: 'Anfrage',
  request_status: 'Deine Anfrage',
  request_in_plex: 'Jetzt in Plex',
});

/** Text der Erkennung fuer die Anzeige: „S05E01 – Titel“ ausgeschrieben, Staffel bei Terminen genannt. */
function detailText(ev, today) {
  if ((ev.kind === 'season_announced' || ev.kind === 'premiere_date') && Number.isInteger(ev.data.season)) {
    // Der gespeicherte Text ist fuer den Push und nennt das volle Datum
    const body = ev.body.replace(/\b(\d{2})\.(\d{2})\.(\d{4})\b/g, (_, d, m, y) => dateLabel(`${y}-${m}-${d}`, today));
    return `Staffel ${ev.data.season}: ${body}`;
  }
  return ev.body.replace(/^S(\d+)E(\d+)/, (_, s, e) => `Staffel ${Number(s)}, Folge ${Number(e)}`);
}

function kindText(ev) {
  if (ev.kind === 'episode_aired') return ev.data.episodes?.length > 1 ? 'Neue Folgen' : 'Neue Folge';
  return KIND[ev.kind] ?? 'Neuigkeit';
}

function feedRow(ev, time) {
  const isRequest = ev.requestId !== null;
  const title = !isRequest && ev.show ? ev.show.title : ev.title;
  // Der Titel-Link liegt ueber dem ganzen Eintrag (CSS .stretch)
  let href = null;
  if (ev.show && (!isRequest || ev.kind === 'request_in_plex')) href = `/serie/${ev.show.id}`;
  else if (isRequest) href = '/anfragen';
  return html`<li class="feed-item${ev.read ? '' : ' unread'}" data-event="${ev.id}">
${cover(ev.show?.title ?? ev.title, ev.show?.posterUrl)}
<div class="feed-text">
<p class="feed-kind">${ev.read ? '' : html`<span class="new-mark" data-new>Neu</span> `}${kindText(ev)}</p>
<h3>${href ? html`<a class="stretch" href="${href}">${title}</a>` : title}</h3>
<p>${detailText(ev, time.today)}</p>
<p class="meta">${capitalize(whenLabel(ev.createdAt, time))}</p>
${ev.watched === true ? seenMark : ''}
</div>
${ev.read ? '' : html`<button type="button" class="icon-btn" data-read="${ev.id}" aria-label="Als gelesen markieren: ${title}">${ICON.check}</button>`}
</li>`;
}

/** Staffelstart und Folgen desselben Tages sind fuer die Anzeige ein Eintrag. */
export function mergeUpcoming(items) {
  const key = (i) => `${i.show.id}|${i.season}|${i.date}`;
  const starts = new Set(items.filter((i) => i.type === 'season_start').map(key));
  const withEpisodes = new Set(items.filter((i) => i.type === 'episodes').map(key));
  return items
    .filter((i) => i.type === 'episodes' || !withEpisodes.has(key(i)))
    .map((i) => ({ ...i, isStart: starts.has(key(i)) }));
}

function upcomingCard(item, today) {
  const what = item.type === 'episodes'
    ? `Staffel ${item.season}, ${episodesLabel(item.episodes.map((e) => e.number))}` : `Staffel ${item.season}`;
  return html`<li class="soon">
<p class="soon-day">${capitalize(dayLabel(item.date, today))}</p>
${cover(item.show.title, item.show.posterUrl)}
<h3><a class="stretch" href="/serie/${item.show.id}">${item.show.title}</a></h3>
<p class="meta">${what}</p>
${item.isStart ? html`<p class="soon-start">Staffelstart</p>` : ''}
</li>`;
}

function nextText(show, { today, tz }) {
  if (show.loading) return 'Termine werden gerade geholt';
  const ep = show.nextEpisode;
  if (ep) {
    const date = ep.releaseAt !== null ? localDate(ep.releaseAt, tz) : ep.airdate;
    return `${capitalize(dayLabel(date, today))}: Staffel ${ep.season}, ${episodesLabel([ep.number])}`;
  }
  const s = show.nextSeason;
  if (s?.premiereDate) return `Staffel ${s.number} startet ${dayLabel(s.premiereDate, today)}`;
  if (s) return `Staffel ${s.number} kommt, Termin noch offen`;
  return show.status === 'Ended' ? 'Alle Folgen sind erschienen' : 'Noch kein neuer Termin';
}

const WATCH_STATUS = Object.freeze({
  Running: 'Läuft noch', Ended: 'Abgeschlossen', 'To Be Determined': 'Fortsetzung ungewiss', 'In Development': 'In Arbeit',
});

function watchTile(show, time, progress) {
  return html`<li class="tile" data-title="${show.title}"${show.inPlex ? '' : html` data-gone="1"`}>
<a class="tile-link" href="/serie/${show.id}">${cover(show.title, show.posterUrl)}
<h3>${show.title}</h3>
${progressBar(progress)}
<p>${nextText(show, time)}</p>
<p class="meta">${show.inPlex ? WATCH_STATUS[show.status] ?? '' : 'Nicht mehr in Plex'}</p></a>
<button type="button" class="icon-btn tile-remove" data-remove="${show.id}" aria-label="${show.title} von der Watchlist nehmen">${ICON.close}</button>
</li>`;
}

function feedSection({ events, unread }, time, level) {
  const hiddenNew = events.slice(FEED_FIRST).filter((e) => !e.read).length;
  const label = (n) => `${n} ältere anzeigen${hiddenNew ? `, davon ${hiddenNew} neu` : ''}`;
  return html`<section aria-labelledby="neues">
<div class="section-head">${level === 1 ? html`<h1 id="neues">Neuigkeiten</h1>` : html`<h2 id="neues">Neuigkeiten</h2>`}
${unread ? html`<button type="button" class="btn quiet" data-read-all>Alle gelesen</button>` : ''}</div>
${events.length ? foldedList(events.map((e) => feedRow(e, time)), { first: FEED_FIRST, className: 'feed', label })
    : html`<p class="empty">Noch nichts Neues. Sobald eine Folge erscheint oder eine Staffel angekündigt wird, steht es hier.</p>`}
</section>`;
}

/** Hinweis „Meldungen sind aus“: app.js fuellt ihn je nach Zustand des Geraets und blendet ihn ein. */
const pushHint = html`<section class="hint" data-push="hint" aria-label="Benachrichtigungen" hidden>
<div><h2 data-push-title></h2><p data-push-text></p></div>
<div class="actions"><button type="button" class="btn primary" data-push-on hidden>Einschalten</button>
<a class="btn" href="/konto" data-push-help hidden>So geht es</a>
<button type="button" class="btn quiet" data-hint-close>Später</button></div>
</section>`;

export function homePage({ shell, feed, upcoming, watchlist, progress = null, now, tz }) {
  const today = localDate(now, tz);
  const time = { now, tz, today };
  const soon = mergeUpcoming(upcoming).slice(0, UPCOMING_MAX);
  const welcome = html`<section class="welcome">
<h1>Hallo ${nameOf(shell.user)}!</h1>
<p>Such dir aus, welche Serien ihr verfolgen wollt. Sobald es eine neue Folge, eine neue Staffel oder einen Starttermin gibt, erfährst du es hier und als Meldung aufs Handy.</p>
<p class="actions"><a class="btn primary" href="/serien">Serien aussuchen</a><a class="btn" href="/anfragen">Neue Serie wünschen</a></p>
</section>`;
  const lists = html`<section aria-labelledby="bald"><div class="section-head"><h2 id="bald">Demnächst</h2></div>
${soon.length ? html`<ul class="rail" tabindex="0" aria-labelledby="bald">${soon.map((i) => upcomingCard(i, today))}</ul>`
    : html`<p class="empty">In den nächsten Wochen ist kein Termin bekannt. Sobald einer feststeht, bekommst du Bescheid.</p>`}</section>
<section aria-labelledby="liste"><div class="section-head"><h2 id="liste">Unsere Watchlist</h2><a class="btn quiet" href="/serien">Serie hinzufügen</a></div>
<ul class="grid" data-watchlist>${watchlist.map((s) => watchTile(s, time, progress?.get(s.id)))}</ul></section>`;
  const filled = watchlist.length > 0;
  return renderPage({
    title: 'Start',
    shell,
    body: html`${pushHint}
${filled ? '' : welcome}
${filled || feed.events.length ? feedSection(feed, time, filled ? 1 : 2) : ''}
${filled ? lists : ''}`,
  });
}
