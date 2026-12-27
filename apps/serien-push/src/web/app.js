// Client-Skript aller Seiten. Fremdtexte nur ueber textContent/Attribute, nie als HTML.
'use strict';

(() => {
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const csrf = $('meta[name="csrf-token"]')?.content ?? '';
  const signedIn = csrf !== '';

  // ---------------------------------------------------------------- Server-Aufrufe

  class ApiError extends Error {
    constructor(message, code = '') {
      super(message);
      this.code = code;
    }
  }

  const GENERIC_ERROR = 'Das hat nicht geklappt. Bitte versuche es gleich noch einmal.';
  // Verstaendlicher als die Server-Texte, die auch fuer den Admin gedacht sind
  const ERROR_TEXT = {
    NOT_MATCHED: 'Zu dieser Serie sind noch keine Termine bekannt.',
    UPSTREAM: 'Die Seriendaten sind gerade nicht erreichbar. Bitte versuche es später noch einmal.',
    UNAVAILABLE: 'Meldungen sind gerade nicht möglich.',
  };

  async function api(path, body) {
    const init = { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(45_000) };
    if (body) {
      init.method = 'POST';
      init.headers['Content-Type'] = 'application/json';
      init.headers['X-CSRF-Token'] = csrf;
      init.body = JSON.stringify(body);
    }
    let response;
    let data = null;
    try {
      response = await fetch(path, init);
      data = await response.json();
    } catch {
      if (!response) throw new ApiError('Keine Verbindung. Prüfe dein Internet und versuche es noch einmal.', 'OFFLINE');
    }
    if (response.ok && data) return data;
    if (response.status === 401) {
      location.assign('/login');
      throw new ApiError('Du bist abgemeldet.', 'SIGNED_OUT');
    }
    if (response.status === 403) throw new ApiError('Die Seite ist veraltet. Bitte lade sie neu.', 'STALE');
    throw new ApiError(ERROR_TEXT[data?.code] ?? (data?.code ? data.error : GENERIC_ERROR), data?.code);
  }

  const messageOf = (err) => (err instanceof ApiError ? err.message : GENERIC_ERROR);

  // ---------------------------------------------------------------- Kurzmeldung unten

  const snackBox = $('#snack');
  let snackTimer = null;

  function hideSnack() {
    clearTimeout(snackTimer);
    snackBox.replaceChildren();
    snackBox.classList.remove('show', 'error');
  }

  function snack(message, { action = null, error = false } = {}) {
    hideSnack();
    snackBox.append(el('span', {}, message));
    if (action) {
      snackBox.append(el('button', { type: 'button', class: 'btn quiet', onclick: () => { hideSnack(); action.run(); } }, action.label));
    }
    snackBox.classList.add('show');
    snackBox.classList.toggle('error', error);
    const arm = () => {
      clearTimeout(snackTimer);
      snackTimer = setTimeout(() => (snackBox.matches(':hover, :focus-within') ? arm() : hideSnack()), action ? 9000 : 5000);
    };
    arm();
  }

  const fail = (err) => {
    if (err.code !== 'SIGNED_OUT') snack(messageOf(err), { error: true });
  };

  /** Knopf waehrend einer Aktion sperren; Doppeltippen loest nichts doppelt aus. */
  async function busy(button, fn) {
    if (button.getAttribute('aria-busy') === 'true') return;
    button.setAttribute('aria-busy', 'true');
    try {
      await fn();
    } catch (err) {
      fail(err);
    } finally {
      button.removeAttribute('aria-busy');
    }
  }

  // ---------------------------------------------------------------- DOM-Hilfen

  /** Element bauen: Attribute, on*-Handler, Kinder als Text oder Knoten (nie HTML). */
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
      if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
      else if (value !== null && value !== false) node.setAttribute(name, value === true ? '' : value);
    }
    node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
    return node;
  }

  const POSTER_HOSTS = ['static.tvmaze.com', 'image.tmdb.org'];

  function safePoster(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && POSTER_HOSTS.includes(url.host) ? url.href : null;
    } catch {
      return null;
    }
  }

  function cover(title, posterUrl) {
    const src = safePoster(posterUrl);
    return el('span', { class: 'cover' },
      el('span', { class: 'cover-title', 'aria-hidden': 'true' }, title),
      src ? el('img', { src, alt: '', loading: 'lazy', decoding: 'async' }) : null);
  }

  // Nicht ladbares Cover: Bild weg, der Platzhalter mit Titel kommt zum Vorschein
  const dropCover = (img) => { if (img.closest('.cover')) img.remove(); };
  document.addEventListener('error', (e) => { if (e.target instanceof HTMLImageElement) dropCover(e.target); }, true);
  for (const img of $$('.cover img')) if (img.complete && img.naturalWidth === 0 && img.currentSrc) dropCover(img);

  function addToBadge(id, delta) {
    const badge = $(`[data-badge="${id}"]`);
    if (!badge) return;
    const count = $('[data-count]', badge);
    const next = Math.max(0, Number(count.textContent) + delta);
    count.textContent = String(next);
    badge.hidden = next === 0;
  }

  // ---------------------------------------------------------------- Startseite: gelesen

  function showAsRead(item) {
    item.classList.remove('unread');
    $('[data-new]', item)?.remove();
    $('[data-read]', item)?.remove();
  }

  for (const button of $$('[data-read]')) {
    button.addEventListener('click', () => busy(button, async () => {
      const { marked } = await api('/api/feed/gelesen', { ids: [Number(button.dataset.read)] });
      const item = button.closest('.feed-item');
      showAsRead(item);
      item.tabIndex = -1;
      item.focus({ preventScroll: true });
      addToBadge('start', -marked);
      if (!$('.feed-item.unread')) $('[data-read-all]')?.remove();
    }));
  }

  $('[data-read-all]')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
    const { marked } = await api('/api/feed/gelesen', { all: true });
    $$('.feed-item.unread').forEach(showAsRead);
    $('[data-read-all]').remove();
    addToBadge('start', -marked);
    snack('Alles gelesen.');
  }));

  // ---------------------------------------------------------------- Watchlist

  const addShow = (id) => api('/api/watchlist', { show_id: Number(id) });
  const removeShow = (id) => api(`/api/watchlist/${Number(id)}/entfernen`, {});

  for (const button of $$('[data-remove]')) {
    button.addEventListener('click', () => busy(button, async () => {
      const tile = button.closest('.tile');
      const { title, gone } = tile.dataset;
      // Was nicht mehr in Plex ist, laesst sich nicht zurueckholen: hier vorher fragen
      if (gone && !window.confirm(`„${title}“ ist nicht mehr in Plex und lässt sich danach nicht wieder hinzufügen. Trotzdem entfernen?`)) return;
      await removeShow(button.dataset.remove);
      tile.hidden = true;
      $('#liste').tabIndex = -1;
      $('#liste').focus({ preventScroll: true });
      snack(`„${title}“ ist von der Watchlist runter.`, gone ? {} : {
        action: {
          label: 'Rückgängig',
          run: () => addShow(button.dataset.remove).then(() => { tile.hidden = false; button.focus({ preventScroll: true }); }, fail),
        },
      });
    }));
  }

  // ---------------------------------------------------------------- Serienseite

  const watchButton = $('[data-watch]');
  if (watchButton) {
    const toggleWatch = () => busy(watchButton, async () => {
      const { watch, title, gone } = watchButton.dataset;
      const on = watchButton.dataset.on === '1';
      // Was nicht mehr in Plex ist, laesst sich nicht zurueckholen
      if (on && gone && !window.confirm(`„${title}“ ist nicht mehr in Plex und lässt sich danach nicht wieder hinzufügen. Trotzdem entfernen?`)) return;
      if (on) await removeShow(watch);
      else await addShow(watch);
      watchButton.dataset.on = on ? '0' : '1';
      watchButton.classList.toggle('primary', on);
      watchButton.textContent = on ? 'Auf die Watchlist' : 'Von der Watchlist nehmen';
      if (on && gone) watchButton.hidden = true;
      snack(on ? `„${title}“ ist von der Watchlist runter.` : `„${title}“ ist auf der Watchlist.`,
        on && gone ? {} : { action: { label: 'Rückgängig', run: toggleWatch } });
    });
    watchButton.addEventListener('click', toggleWatch);
  }

  // ---------------------------------------------------------------- Serien aus Plex

  const showList = $('[data-shows]');
  if (showList) {
    const updatePicked = () => {
      const n = $$('[data-pick][data-on="1"]').length;
      $('[data-picked-text]').textContent = n === 1 ? '1 Serie ist drauf.' : `${n} Serien sind drauf.`;
    };
    const toggle = (button) => busy(button, async () => {
      const on = button.dataset.on === '1';
      const { pick, title } = button.dataset;
      if (on) await removeShow(pick);
      else await addShow(pick);
      button.dataset.on = on ? '0' : '1';
      $('[data-off-hint]', button).hidden = on;
      $('[data-state]', button).textContent = on ? 'Hinzufügen' : 'Auf der Watchlist';
      updatePicked();
      snack(on ? `„${title}“ ist von der Watchlist runter.` : `„${title}“ ist auf der Watchlist.`, {
        action: { label: 'Rückgängig', run: () => toggle(button) },
      });
    });
    for (const button of $$('[data-pick]')) button.addEventListener('click', () => toggle(button));

    const fold = (s) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim();
    const items = $$('.pick-item').map((node) => ({ node, search: fold(node.dataset.search) }));
    const input = $('#filter');
    const applyFilter = () => {
      const q = fold(input.value);
      let hits = 0;
      for (const { node, search } of items) {
        node.hidden = !search.includes(q);
        if (!node.hidden) hits += 1;
      }
      $('[data-no-match]').hidden = hits > 0;
      $('.after-list').hidden = hits === 0;
      $('[data-wish-link]').href = `/anfragen?q=${encodeURIComponent(input.value.trim().slice(0, 100))}`;
    };
    input.addEventListener('input', applyFilter);
    if (input.value) applyFilter(); // vom Browser wiederhergestellte Eingabe
  }

  // ---------------------------------------------------------------- Suche und Anfragen

  const searchForm = $('[data-search-form]');
  const results = $('[data-results]');

  function showRequest(item, request) {
    const label = request.statusText;
    item.dataset.status = request.status;
    $('[data-pill]', item).textContent = label[0].toUpperCase() + label.slice(1);
    const quote = $('[data-quote]', item);
    quote.textContent = request.adminNote;
    quote.hidden = !request.adminNote;
  }

  function addRequest(request) {
    const item = $('[data-request-template]').content.firstElementChild.cloneNode(true);
    item.dataset.request = request.id;
    $('[data-title]', item).textContent = request.title;
    $('[data-year]', item).textContent = request.year ?? '';
    $('.cover', item).replaceWith(cover(request.title, request.posterUrl));
    const note = $('[data-note]', item);
    if (note) {
      note.id = `nachricht-${Number(request.id)}`;
      $('label', item).htmlFor = note.id;
    }
    showRequest(item, request);
    $('[data-requests] .requests').prepend(item);
    $('[data-requests-empty]').hidden = true;
    addToBadge('anfragen', 1);
  }

  function resultAction(show) {
    const state = (message) => el('p', { class: 'result-state' }, message);
    if (show.inPlex) {
      if (show.onWatchlist) return state('Steht schon auf eurer Watchlist.');
      const button = el('button', { type: 'button', class: 'btn primary' }, 'Auf die Watchlist');
      button.addEventListener('click', () => busy(button, async () => {
        await addShow(show.showId);
        button.replaceWith(state('Steht jetzt auf eurer Watchlist.'));
        snack(`„${show.title}“ ist auf der Watchlist.`);
      }));
      return el('div', {}, state('Ist schon in Plex.'), button);
    }
    if (show.requested) return state(show.requested.status === 'obtained' ? 'Ist besorgt und kommt bald.' : 'Wurde schon angefragt.');
    if (!show.requestable) return state('Zu dieser Serie fehlen uns die Termine. Sie lässt sich leider nicht anfragen.');
    const button = el('button', { type: 'button', class: 'btn primary', 'aria-label': `${show.title} anfragen` }, 'Anfragen');
    button.addEventListener('click', () => busy(button, async () => {
      const { request } = await api('/api/anfragen', { tvmaze_id: show.tvmazeId, tmdb_id: show.tmdbId });
      addRequest(request);
      button.replaceWith(state('Angefragt. Du findest sie unten in der Liste.'));
      snack(`„${request.title}“ ist angefragt.`);
    }));
    return button;
  }

  function resultItem(show) {
    const facts = [show.year, show.network].filter(Boolean).join(', ');
    return el('li', { class: 'request result' }, cover(show.title, show.posterUrl),
      el('div', { class: 'request-text' },
        el('h3', {}, show.title),
        facts ? el('p', { class: 'meta' }, facts) : null,
        show.overview ? el('p', { class: 'overview' }, show.overview) : null,
        resultAction(show)));
  }

  async function runSearch(query) {
    results.replaceChildren(el('p', { class: 'loading' }, 'Wird gesucht …'));
    try {
      const { results: found, warnings } = await api(`/api/suche?q=${encodeURIComponent(query)}`);
      const nodes = found.length
        ? [el('h2', {}, `Gefunden zu „${query}“`), el('ul', { class: 'requests' }, ...found.map(resultItem))]
        : [el('p', { class: 'empty' }, `Nichts gefunden zu „${query}“. Prüfe die Schreibweise oder versuche es mit dem Originaltitel.`)];
      if (warnings.length) nodes.push(el('p', { class: 'notice' }, 'Die Suche war gerade nicht vollständig. Fehlt etwas, versuche es später noch einmal.'));
      results.replaceChildren(...nodes);
    } catch (err) {
      results.replaceChildren(el('p', { class: 'notice error' }, messageOf(err)));
    }
  }

  if (searchForm) {
    const button = $('button', searchForm);
    const submit = () => {
      const query = $('#suche').value.trim();
      if (query.length < 2) return results.replaceChildren(el('p', { class: 'notice' }, 'Bitte gib mindestens zwei Buchstaben ein.'));
      history.replaceState(null, '', `/anfragen?q=${encodeURIComponent(query)}`);
      $('#suche').blur(); // Tastatur zu, damit die Treffer zu sehen sind
      return busy(button, () => runSearch(query));
    };
    searchForm.addEventListener('submit', (e) => {
      e.preventDefault();
      submit();
    });
    if ($('#suche').value) submit();
  }

  $('[data-requests]')?.addEventListener('click', (e) => {
    const button = e.target.closest('[data-set]');
    if (!button) return;
    busy(button, async () => {
      const item = button.closest('[data-request]');
      const before = item.dataset.status;
      const { request } = await api(`/api/anfragen/${Number(item.dataset.request)}/status`, {
        status: button.dataset.set, note: $('[data-note]', item).value,
      });
      showRequest(item, request);
      addToBadge('anfragen', (request.status === 'open') - (before === 'open'));
      const details = $('.answer', item);
      details.open = request.status === 'open';
      $('summary', details).focus({ preventScroll: true });
      snack({ open: 'Die Anfrage ist wieder offen.', obtained: 'Als besorgt markiert.', rejected: 'Die Anfrage ist abgelehnt.' }[request.status]);
    });
  });

  // ---------------------------------------------------------------- Benachrichtigungen

  const standalone = matchMedia('(display-mode: standalone)').matches;
  const pushCapable = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const SYNCED = 'push-abo-gemeldet'; // einmal je Browser-Sitzung
  const HINT_HIDDEN = 'push-hinweis-bis';
  const HINT_PAUSE_MS = 14 * 86_400_000;

  /** Speicher kann gesperrt sein (privater Modus): dann eben ohne. */
  const store = (area, key, value) => {
    try {
      if (value === undefined) return window[area].getItem(key);
      if (value === null) window[area].removeItem(key);
      else window[area].setItem(key, value);
    } catch {
      // ohne Speicher weiter
    }
    return null;
  };

  const registration = 'serviceWorker' in navigator
    ? navigator.serviceWorker.register('/sw.js').catch(() => null) : Promise.resolve(null);

  /** Push-Aufrufe des Browsers koennen ohne Netz endlos warten. */
  const within = (promise, ms) => Promise.race([
    promise, new Promise((_, reject) => { setTimeout(() => reject(new Error('Zeit abgelaufen')), ms); }),
  ]);

  async function readyRegistration() {
    if (!await registration) throw new Error('kein Service Worker');
    return navigator.serviceWorker.ready;
  }

  function keyBytes(base64url) {
    const binary = atob(base64url.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  }

  function sameKey(subscription, key) {
    const current = subscription.options?.applicationServerKey;
    if (!current) return false;
    const a = new Uint8Array(current);
    return a.length === key.length && a.every((v, i) => v === key[i]);
  }

  /** Abo mit dem aktuellen Schluessel sicherstellen und dem Server melden. */
  async function subscribe(publicKey, { force = false } = {}) {
    const { pushManager } = await readyRegistration();
    const key = keyBytes(publicKey);
    let subscription = await pushManager.getSubscription();
    const replace = async () => {
      if (subscription) await subscription.unsubscribe();
      subscription = await within(pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }), 20_000);
    };
    const fresh = !subscription || !sameKey(subscription, key);
    if (fresh) await replace();
    if (!fresh && !force && store('sessionStorage', SYNCED)) return;
    try {
      await api('/api/push/abo', subscription.toJSON());
    } catch (err) {
      if (err.code !== 'CONFLICT') throw err;
      await replace(); // gehoerte einem anderen Konto: frisch anmelden
      await api('/api/push/abo', subscription.toJSON());
    }
    store('sessionStorage', SYNCED, '1');
  }

  /** @returns {Promise<'on'|'off'|'blocked'|'unsupported'|'unavailable'|'error'>} */
  async function checkPush() {
    if (!pushCapable) return 'unsupported';
    const { available, publicKey } = await api('/api/push/schluessel');
    if (!available || !publicKey) return 'unavailable';
    if (Notification.permission === 'denied') return 'blocked';
    if (Notification.permission !== 'granted') return 'off';
    const reg = await readyRegistration();
    if (!await reg.pushManager.getSubscription()) return 'off';
    await subscribe(publicKey);
    return 'on';
  }

  const PUSH_TEXT = {
    on: ['Eingeschaltet', 'Neue Folgen, Staffeln und Starttermine kommen als Meldung auf dieses Gerät.'],
    off: ['Meldungen sind aus', 'Schalte sie ein, dann erfährst du auf diesem Gerät sofort, wenn es Neues gibt.'],
    blocked: ['Meldungen sind blockiert', 'Dein Gerät lässt für DropWatch keine Meldungen zu. Das kannst du ändern:'],
    unsupported: ['Hier nicht möglich', 'Dieser Browser kann keine Meldungen anzeigen. Öffne DropWatch auf dem Handy in Chrome.'],
    unavailable: ['Gerade nicht möglich', 'Meldungen sind im Moment für alle ausgeschaltet. Neuigkeiten findest du weiter auf der Startseite.'],
    error: ['Gerade nicht zu prüfen', 'Es ließ sich nicht feststellen, ob Meldungen an sind. Bitte lade die Seite später neu.'],
  };
  const UNBLOCK_STEPS = standalone
    ? ['Halte das Symbol von DropWatch auf dem Startbildschirm gedrückt und tippe auf „App-Info“.', 'Tippe auf „Benachrichtigungen“ und schalte sie ein.', 'Öffne DropWatch neu und tippe hier auf „Einschalten“.']
    : ['Tippe in Chrome auf das Symbol links neben der Adresse.', 'Wähle „Berechtigungen“ und dann „Benachrichtigungen“.', 'Erlaube sie und lade diese Seite neu.'];

  const pushBox = $('[data-push]');
  let pushJob = Promise.resolve(); // laufende Abo-Arbeit; Abmelden wartet darauf

  function renderPush(state) {
    if (!pushBox) return;
    const isHint = pushBox.dataset.push === 'hint';
    if (isHint && (state === 'on' || state === 'error' || Number(store('localStorage', HINT_HIDDEN)) > Date.now())) {
      pushBox.hidden = true;
      return;
    }
    const [title, message] = PUSH_TEXT[state];
    pushBox.dataset.state = state;
    $('[data-push-title]', pushBox).textContent = title;
    $('[data-push-text]', pushBox).textContent = isHint && state === 'blocked' ? 'Dein Gerät lässt für DropWatch keine Meldungen zu.' : message;
    const show = (name, visible) => { const node = $(name, pushBox); if (node) node.hidden = !visible; };
    show('[data-push-on]', state === 'off');
    show('[data-push-test]', state === 'on');
    show('[data-push-off]', state === 'on');
    show('[data-push-help]', state === 'blocked');
    const steps = $('[data-push-steps]', pushBox);
    if (steps) {
      steps.hidden = state !== 'blocked';
      steps.replaceChildren(...UNBLOCK_STEPS.map((s) => el('li', {}, s)));
    }
    pushBox.hidden = false;
  }

  async function refreshPush() {
    try {
      renderPush(await checkPush());
    } catch (err) {
      renderPush('error');
    }
  }

  async function turnOn() {
    const permission = await Notification.requestPermission(); // muss direkt auf den Tipp folgen
    if (permission === 'denied') return renderPush('blocked');
    if (permission !== 'granted') return snack('Ohne deine Erlaubnis kann das Handy keine Meldungen zeigen.');
    const { available, publicKey } = await api('/api/push/schluessel');
    if (!available || !publicKey) return renderPush('unavailable');
    try {
      await subscribe(publicKey, { force: true });
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError('Der Browser konnte die Meldungen nicht einschalten. Prüfe dein Internet und versuche es noch einmal.');
    }
    store('localStorage', HINT_HIDDEN, null);
    renderPush('on');
    return snack('Meldungen sind eingeschaltet.');
  }

  /** Zuerst im Browser abbestellen, dann den Server aufraeumen lassen. */
  async function unsubscribe() {
    const reg = pushCapable ? await navigator.serviceWorker.getRegistration('/') : null;
    const subscription = await reg?.pushManager.getSubscription();
    store('sessionStorage', SYNCED, null);
    if (!subscription) return;
    const { endpoint } = subscription;
    await subscription.unsubscribe();
    await api('/api/push/abo/entfernen', { endpoint });
  }

  const pushAction = (name, fn) => $(name, pushBox ?? document)?.addEventListener('click', (e) => busy(e.currentTarget, () => {
    const job = fn();
    pushJob = job.catch(() => {});
    return job;
  }));

  if (signedIn && pushBox) {
    pushAction('[data-push-on]', turnOn);
    pushAction('[data-push-off]', async () => {
      await unsubscribe();
      renderPush('off');
      snack('Auf diesem Gerät kommen keine Meldungen mehr.');
    });
    pushAction('[data-push-test]', async () => {
      const { ok } = await api('/api/push/test', {});
      if (!ok) throw new ApiError('Die Testnachricht kam nicht durch. Schalte die Meldungen einmal aus und wieder ein.');
      snack('Die Testnachricht ist unterwegs.');
    });
    $('[data-hint-close]')?.addEventListener('click', () => {
      store('localStorage', HINT_HIDDEN, String(Date.now() + HINT_PAUSE_MS));
      pushBox.hidden = true;
    });
    pushJob = refreshPush();
  } else if (signedIn && $('.tabs') && !store('sessionStorage', SYNCED)) {
    pushJob = checkPush().catch(() => {}); // Abo erneut melden, auch wenn die Seite keinen Hinweis zeigt
  }

  // Neue Anmeldung: Abo danach erneut melden
  if ($('[data-login]')) store('sessionStorage', SYNCED, null);

  $('[data-logout]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    $('button', form).disabled = true;
    const tidy = pushJob.then(unsubscribe).catch(() => {});
    // Abmelden geht immer, auch wenn das Abbestellen haengt
    await Promise.race([tidy, new Promise((resolve) => { setTimeout(resolve, 3000); })]);
    form.submit();
  });

  // ---------------------------------------------------------------- Installieren

  const installBox = $('[data-install]');
  if (installBox && standalone) installBox.hidden = true;
  let installPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault(); // kein Banner des Browsers, der Knopf unter „Konto“ uebernimmt
    installPrompt = e;
    if (!installBox) return;
    $('[data-install-ready]').hidden = false;
    $('[data-install-manual]').hidden = true;
  });
  window.addEventListener('appinstalled', () => { if (installBox) installBox.hidden = true; });
  $('[data-install-now]')?.addEventListener('click', async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null; // laesst sich nur einmal verwenden
    $('[data-install-ready]').hidden = true;
    $('[data-install-manual]').hidden = false;
  });

  // Die App bleibt am Handy lange offen liegen: beim Zurueckkehren die Startseite auffrischen
  const loadedAt = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && location.pathname === '/' && Date.now() - loadedAt > 5 * 60_000) location.reload();
  });
})();
