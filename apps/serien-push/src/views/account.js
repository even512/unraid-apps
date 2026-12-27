// Anmeldung, eigenes Konto und Kontenverwaltung. Alle Formulare gehen auch ohne JavaScript.
import { html } from './html.js';
import { renderPage } from './layout.js';
import { notice } from './parts.js';
import { adminTabs } from './status.js';
import { nameOf, whenLabel } from './format.js';

const csrfField = (csrf) => html`<input type="hidden" name="_csrf" value="${csrf}">`;

export function loginPage({ error = '', username = '' } = {}) {
  return renderPage({
    title: 'Anmelden',
    narrow: true,
    body: html`<div class="solo" data-login><img class="solo-icon" src="/icons/icon-192.png" alt="" width="72" height="72">
<h1>DropWatch</h1>
<p>Neues von euren Serien, direkt aufs Handy.</p>
${notice(error)}
<form method="post" action="/login">
<p class="field"><label for="username">Benutzername</label><input id="username" name="username" value="${username}" autocomplete="username" autocapitalize="none" spellcheck="false" required maxlength="64"></p>
<p class="field"><label for="password">Passwort</label><input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256"></p>
<p><button type="submit" class="btn primary wide">Anmelden</button></p>
</form></div>`,
  });
}

export function hintPage(title, text) {
  return renderPage({ title, narrow: true, body: html`<div class="solo"><h1>${title}</h1><p>${text}</p></div>` });
}

/** `first`: Pflichtwechsel nach Startpasswort oder Zuruecksetzen. */
const passwordForm = (csrf, { first = false } = {}) => html`<form method="post" action="/konto/passwort">
${csrfField(csrf)}
<p class="field"><label for="pw-old">${first ? 'Startpasswort, das du bekommen hast' : 'Aktuelles Passwort'}</label><input id="pw-old" name="current_password" type="password" autocomplete="current-password" required maxlength="256"></p>
<p class="field"><label for="pw-new">Neues Passwort (mindestens 10 Zeichen)</label><input id="pw-new" name="new_password" type="password" autocomplete="new-password" required minlength="10" maxlength="256"></p>
<p class="field"><label for="pw-new2">Neues Passwort wiederholen</label><input id="pw-new2" name="new_password2" type="password" autocomplete="new-password" required minlength="10" maxlength="256"></p>
<p><button type="submit" class="btn primary">Passwort ändern</button></p>
</form>`;

const pushCard = html`<section class="card" data-push="card" aria-labelledby="meldungen">
<h2 id="meldungen">Benachrichtigungen</h2>
<p class="push-state"><span class="state-dot" aria-hidden="true"></span><strong data-push-title>Wird geprüft …</strong></p>
<p data-push-text></p>
<ol data-push-steps hidden></ol>
<p class="actions"><button type="button" class="btn primary" data-push-on hidden>Einschalten</button>
<button type="button" class="btn" data-push-test hidden>Testnachricht schicken</button>
<button type="button" class="btn quiet" data-push-off hidden>Auf diesem Gerät ausschalten</button></p>
<noscript><p>Zum Einschalten muss JavaScript im Browser erlaubt sein.</p></noscript>
</section>`;

const installCard = html`<section class="card" data-install aria-labelledby="app">
<h2 id="app">Als App aufs Handy</h2>
<p>Dann liegt DropWatch wie jede andere App auf dem Startbildschirm.</p>
<p data-install-ready hidden><button type="button" class="btn primary" data-install-now>App installieren</button></p>
<p data-install-manual>Öffne in Chrome das Menü mit den drei Punkten und wähle „Zum Startbildschirm hinzufügen“.</p>
</section>`;

export function accountPage({ shell, error = '', success = '' }) {
  const { user, csrf } = shell;
  const logout = html`<form method="post" action="/logout" data-logout>${csrfField(csrf)}<button type="submit" class="btn">Abmelden</button></form>`;
  if (user.mustChangePassword) {
    return renderPage({
      title: 'Neues Passwort',
      shell,
      narrow: true,
      body: html`<h1>Willkommen, ${nameOf(user)}!</h1>
<p class="lead">Bitte vergib jetzt ein neues Passwort, das nur du kennst. Danach geht es los.</p>
${notice(error, success)}
<section class="card">${passwordForm(csrf, { first: true })}</section>
${logout}`,
    });
  }
  return renderPage({
    title: 'Konto',
    shell,
    narrow: true,
    body: html`<h1>Konto</h1>
<p class="lead">Angemeldet als <strong>${nameOf(user)}</strong></p>
${notice(error, success)}
${success ? html`<p><a class="btn primary" href="/">Zur Startseite</a></p>` : ''}
${pushCard}
${installCard}
<details class="card"${error ? html` open` : ''}><summary><h2>Passwort ändern</h2></summary>${passwordForm(csrf)}</details>
${logout}`,
  });
}

/** Auswahl „Plex-Profil“ je Konto. Ohne Liste (plex.tv-Ausfall) bleibt nur das Trennen. */
function plexForm(u, csrf, plex) {
  const current = u.plexHomeUserId ?? '';
  const open = (inner) => html`<form method="post" action="/admin/konten/${u.id}/plex">${csrfField(csrf)}${inner}</form>`;
  if (!plex?.available) {
    if (!current) return '';
    return open(html`<p class="meta">Plex-Profil: ${u.plexHomeTitle}</p>
<input type="hidden" name="home_user_id" value=""><button type="submit" class="btn">Verknüpfung trennen</button>`);
  }
  const known = plex.profiles.some((p) => p.id === current);
  const option = (p) => {
    const note = !p.selectable ? ' (mit PIN, nicht unterstützt)' : p.admin ? ' (Admin)' : p.managed ? ' (verwaltet)' : '';
    return html`<option value="${p.id}"${p.id === current ? html` selected` : ''}${p.selectable ? '' : html` disabled`}>${p.title}${note}</option>`;
  };
  return open(html`<p class="field"><label for="plex-${u.id}">Plex-Profil von ${nameOf(u)}</label>
<select id="plex-${u.id}" name="home_user_id"><option value="">keins</option>${plex.profiles.map(option)}${
  current && !known ? html`<option value="${current}" selected disabled>${u.plexHomeTitle} (nicht mehr in Plex Home)</option>` : ''}</select></p>
<button type="submit" class="btn">Profil speichern</button>`);
}

function userCard(u, { user: me, csrf }, time, plex) {
  const name = nameOf(u);
  const self = u.id === me.id;
  return html`<li class="card">
<h3>${name}${self ? ' (du)' : ''}</h3>
<p class="meta">Benutzername ${u.username}, ${u.role === 'admin' ? 'Admin' : 'Nutzer'}</p>
<p class="meta">${u.lastLoginAt ? `Zuletzt angemeldet: ${whenLabel(u.lastLoginAt, time)}` : 'Noch nie angemeldet'}</p>
${plexForm(u, csrf, plex)}
${self ? html`<p>Dein eigenes Passwort änderst du unter <a href="/konto">Konto</a>.</p>` : html`
<details><summary>Neues Passwort setzen</summary>
<form method="post" action="/admin/konten/${u.id}/passwort">${csrfField(csrf)}
<p class="field"><label for="pw-${u.id}">Neues Passwort für ${name} (mindestens 10 Zeichen)</label>
<input id="pw-${u.id}" name="new_password" type="password" autocomplete="new-password" required minlength="10" maxlength="256"></p>
<p class="meta">${name} wird überall abgemeldet und wählt beim nächsten Anmelden ein eigenes Passwort.</p>
<button type="submit" class="btn primary">Passwort setzen</button>
</form></details>
<details><summary>Konto löschen</summary>
<form method="post" action="/admin/konten/${u.id}/loeschen">${csrfField(csrf)}
<p>Soll das Konto von ${name} wirklich weg? Die Anfragen von ${name} werden mitgelöscht. Die gemeinsame Watchlist bleibt.</p>
<button type="submit" class="btn danger">Ja, endgültig löschen</button>
</form></details>`}
</li>`;
}

export function adminUsersPage({ shell, users, plex = null, now, tz, error = '', success = '' }) {
  return renderPage({
    title: 'Konten',
    shell,
    narrow: true,
    body: html`<h1>Verwaltung</h1>${adminTabs('konten')}
${notice(error, success)}
<h2>Konten</h2>
${plex?.reason === 'error' ? html`<p class="notice error">Die Plex-Profile lassen sich gerade nicht laden (plex.tv nicht erreichbar). Bitte später noch einmal versuchen.</p>` : ''}
${plex?.available ? html`<p class="meta">Mit einem Plex-Profil zeigt die App diesem Konto, was dort schon gesehen wurde.</p>` : ''}
<ul class="cards">${users.map((u) => userCard(u, shell, { now, tz }, plex))}</ul>
<section class="card" aria-labelledby="neu"><h2 id="neu">Konto anlegen</h2>
<form method="post" action="/admin/konten">${csrfField(shell.csrf)}
<p class="field"><label for="new-user">Benutzername</label><input id="new-user" name="username" required minlength="3" maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false"></p>
<p class="field"><label for="new-name">Anzeigename (optional)</label><input id="new-name" name="display_name" maxlength="40" autocomplete="off"></p>
<p class="field"><label for="new-pw">Startpasswort (mindestens 10 Zeichen)</label><input id="new-pw" name="password" type="password" required minlength="10" maxlength="256" autocomplete="new-password"></p>
<p class="field"><label for="new-role">Rolle</label><select id="new-role" name="role"><option value="user">Nutzer</option><option value="admin">Admin (darf alles verwalten)</option></select></p>
<button type="submit" class="btn primary">Konto anlegen</button>
</form></section>`,
  });
}
