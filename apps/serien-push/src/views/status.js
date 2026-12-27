// Verwaltung (Admin): Zustand der Quellen, Abgleiche, Einrichtung.
import { html } from './html.js';
import { renderPage } from './layout.js';
import { whenLabel, nameOf } from './format.js';

export const adminTabs = (active) => html`<nav class="subtabs" aria-label="Verwaltung">
<a href="/admin/status"${active === 'status' ? html` aria-current="page"` : ''}>Zustand</a>
<a href="/admin/konten"${active === 'konten' ? html` aria-current="page"` : ''}>Konten</a></nav>`;

const SOURCES = [
  ['plex', 'Plex', 'Welche Serien da sind', 'Adresse (PLEX_URL) und Token (PLEX_TOKEN) fehlen noch.'],
  ['tvmaze', 'TVmaze', 'Folgen, Staffeln und Termine', ''],
  ['tmdb', 'TMDB', 'Deutsche Titel, Texte und Cover', 'Ohne TMDB_TOKEN bleiben Titel und Texte englisch.'],
];
const JOBS = [
  ['plex', 'Serien aus Plex abgleichen'],
  ['watched', 'Gesehen-Status aus Plex holen'],
  ['tvmaze', 'Nach neuen Terminen schauen'],
  ['aired', 'Erschienene Folgen melden'],
  ['refresh', 'Neu hinzugefügte Serien laden'],
  ['daily', 'Sicherung und Aufräumen'],
];
const PROBLEM = Object.freeze({
  PLEX_URL_INVALID: 'PLEX_URL ist keine gültige Adresse (Beispiel: http://PLEX-IP:32400).',
  TRUSTED_PROXY_EMPTY: 'TRUSTED_PROXY ist leer. Hier gehört die IP-Adresse des Nginx Proxy Managers hinein, sonst gilt der Schutz gegen Passwort-Raten für alle Geräte gemeinsam.',
  TRUSTED_PROXY_TOO_BROAD: 'TRUSTED_PROXY würde jedem vertrauen und wird deshalb ignoriert. Trag die IP-Adresse des Proxys ein.',
  TRUSTED_PROXY_INVALID: 'TRUSTED_PROXY enthält einen ungültigen Eintrag. Erlaubt sind IPv4-Adressen und Bereiche wie 172.18.0.0/16.',
  TZ_INVALID: 'TZ ist ungültig, es gilt die Zeitzone Europe/Berlin.',
  PORT_INVALID: 'PORT ist ungültig, es gilt 8080.',
  RELEASE_HOUR_INVALID: 'RELEASE_HOUR ist ungültig, es gilt 9 Uhr.',
  PUSH_ALLOW_HOSTS_INVALID: 'PUSH_ALLOW_HOSTS enthält einen ungültigen Eintrag.',
});
// Stehen schon bei den Quellen
const SHOWN_ELSEWHERE = new Set(['PLEX_NOT_CONFIGURED', 'TMDB_NOT_CONFIGURED']);

const row = (state, name, what, text) => html`<li class="state ${state}"><span class="state-dot" aria-hidden="true"></span>
<div><h3>${name}</h3>${what ? html`<p class="meta">${what}</p>` : ''}<p>${text}</p></div></li>`;

function sourceRow([id, name, what, missing], source, when) {
  if (!source.configured) return row(id === 'plex' ? 'bad' : 'idle', name, what, `Nicht eingerichtet. ${missing}`);
  if (source.ok === null) return row('idle', name, what, 'Noch nicht abgefragt.');
  if (source.ok) return row('good', name, what, `In Ordnung, zuletzt ${when(source.at)}.`);
  return row('bad', name, what, `Fehler ${when(source.at)}: ${source.error}`);
}

function jobRow([id, name], job, when, plexConfigured) {
  if (id === 'plex' && !plexConfigured) return row('idle', name, '', 'Wartet auf die Einrichtung von Plex.');
  if (!job?.lastRun) return row('idle', name, '', 'Noch nicht gelaufen.');
  if (job.ok === false) {
    const before = job.lastOk ? ` Zuletzt erfolgreich: ${when(job.lastOk)}.` : '';
    return row('bad', name, '', `Fehler ${when(job.lastRun)}: ${job.lastError}.${before} Wird von allein wiederholt.`);
  }
  return row('good', name, '', `Erledigt ${when(job.lastOk ?? job.lastRun)}.`);
}

function watchedRow(w, when) {
  const name = nameOf(w);
  const what = `Plex-Profil ${w.profileTitle}`;
  const last = w.syncedAt ? `Zuletzt abgeglichen ${when(w.syncedAt)}.` : 'Noch nicht abgeglichen.';
  if (w.error) return row('bad', name, what, `${w.error}. ${last}`);
  return row(w.syncedAt ? 'good' : 'idle', name, what, last);
}

export function statusPage({ shell, status, counts, unmatched, problems, untrustedProxy, pushAvailable, now, tz }) {
  const when = (ts) => whenLabel(ts, { now, tz });
  const hints = problems
    .filter((p) => p.level !== 'info' && !SHOWN_ELSEWHERE.has(p.code))
    .map((p) => PROBLEM[p.code] ?? p.message);
  if (untrustedProxy) hints.unshift(`Anfragen kommen über ${untrustedProxy}. Trage diese Adresse als TRUSTED_PROXY ein.`);
  if (!pushAvailable) {
    hints.unshift('Benachrichtigungen sind aus, weil der Push-Schlüssel (vapid.json im Datenordner) nicht lesbar ist. Einzelheiten stehen im Protokoll des Containers.');
  }
  return renderPage({
    title: 'Verwaltung',
    shell,
    body: html`<h1>Verwaltung</h1>${adminTabs('status')}
${hints.length ? html`<section class="hint" aria-labelledby="hinweise"><div><h2 id="hinweise">Einrichtung prüfen</h2>
<ul class="plain">${hints.map((h) => html`<li>${h}</li>`)}</ul></div></section>` : ''}
<dl class="numbers">
<div><dt>Serien in Plex</dt><dd>${counts.plexShows}</dd></div>
<div><dt>Auf der Watchlist</dt><dd>${counts.watchlist}</dd></div>
<div><dt>Offene Anfragen</dt><dd><a href="/anfragen">${counts.openRequests}</a></dd></div>
<div><dt>Geräte mit Meldungen</dt><dd>${counts.devices}</dd></div>
</dl>
<div class="columns"><section aria-labelledby="quellen"><h2 id="quellen">Quellen</h2>
<ul class="states">${SOURCES.map((s) => sourceRow(s, status.sources[s[0]], when))}</ul></section>
<section aria-labelledby="ablauf"><h2 id="ablauf">Letzte Abgleiche</h2>
<ul class="states">${JOBS.map((j) => jobRow(j, status.jobs[j[0]], when, status.sources.plex.configured))}</ul></section></div>
${status.watched?.length ? html`<section aria-labelledby="gesehen"><h2 id="gesehen">Gesehen-Status</h2>
<ul class="states">${status.watched.map((w) => watchedRow(w, when))}</ul></section>` : ''}
${unmatched.length ? html`<section aria-labelledby="ohne"><h2 id="ohne">Ohne Termine</h2>
<p>Zu diesen Serien in Plex wurde kein Eintrag bei TVmaze gefunden. Sie lassen sich deshalb nicht verfolgen. Meist hilft es, in Plex die Zuordnung der Serie zu korrigieren.</p>
<ul class="plain">${unmatched.map((s) => html`<li>${s.title}${s.year ? ` (${s.year})` : ''}</li>`)}</ul></section>` : ''}`,
  });
}
