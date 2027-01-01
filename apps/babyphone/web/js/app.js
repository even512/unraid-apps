import { api } from './api.js';
import { AudioEngine } from './audio.js';
import { $, buildChips, pickChip, setIcon, setText } from './dom.js';
import { setupConnect, setupLogin } from './forms.js';
import { History } from './history.js';
import { Reconnector } from './live-control.js';
import { MusicPanel } from './music.js';
import { NoiseAlarm } from './noise-alarm.js';
import { OutageWatch } from './outage-alarm.js';
import { StreamPlayer } from './player.js';
import { ServerState } from './server-state.js';
import { COOLDOWNS, MIN_DURATIONS, loadSettings, saveSettings } from './settings.js';
import { SilenceWatch } from './silence-watch.js';
import { climateView, clockSpan, outageText, setupText, spanText, viewersFull } from './texts.js';

const ALARM_SPEAKER = 0.8; // so laut ist das Kinderzimmer während eines Geräusch-Alarms mindestens
const TEST_LENGTH = 15000;
const WALL_IDLE = 6000;

const root = document.documentElement;
const storage = () => globalThis.localStorage;
const wall = new URLSearchParams(location.search).get('wand') === '1';
const settings = loadSettings(storage);
const video = $('video');
const watch = new OutageWatch();
const noise = new NoiseAlarm();
const silence = new SilenceWatch();
const reconnector = new Reconnector();
const history = new History($('history'));
const server = new ServerState(onServerChange);
const player = new StreamPlayer(video, () => {
  reconnector.fail(performance.now());
  server.check(); // Server weg oder abgemeldet?
});
const music = new MusicPanel(server, { onReconnect: () => toast('Die Verbindung zur Kamera wird neu aufgebaut.') });

let audio = null;
let running = false;
let night = false;
let level = 0;
let tickCount = 0;
let testUntil = null;
let activeAt = 0;
let opener = null;
let wakeLock = null;

// ---------- Eingang ----------

function showGate(view) {
  root.dataset.view = view;
  $('gate').hidden = false;
  $('monitor').hidden = true;
  for (const section of document.querySelectorAll('[data-gate]')) section.hidden = section.dataset.gate !== view;
  if (view === 'login') $('login-password').focus();
}

async function enter() {
  if (running) return; // ein später Versuch darf das laufende Babyphone nie verdecken
  try {
    const session = await api.session();
    if (running) return;
    if (!session.configured) {
      const { title, text } = setupText(session.passwordProblem);
      setText($('setup-title'), title);
      setText($('setup-text'), text);
      return showGate('setup');
    }
    if (!session.loggedIn) return showGate('login');
    const status = await api.status();
    if (running) return;
    server.apply(status);
    server.loggedIn();
    if (needsLogin()) return showConnect();
    showGate('start');
    renderStart();
    if (wall) startWithoutTap();
  } catch (error) {
    if (running) return;
    if (error.code === 'not_logged_in') return showGate('login');
    showGate('boot');
    setText($('boot-title'), 'Server nicht erreichbar');
    setText($('boot-text'), 'Der Babyphone-Server antwortet nicht. Prüfe WLAN und Server. Die Seite versucht es weiter.');
    setTimeout(enter, 3000);
  }
}

const needsLogin = () => ['not_connected', 'login_expired'].includes(server.camera?.state);

function showConnect() {
  setText($('connect-title'), server.camera?.state === 'not_connected' ? 'Kamera verbinden' : 'Kamera neu anmelden');
  showGate('connect');
}

function renderStart() {
  const { camera, climate } = server.status ?? {};
  const view = climateView(climate, server.alive, server.serverNow());
  const warm = view.stale ? '' : `${view.text} °C im Kinderzimmer.`;
  const state = camera?.state === 'down' ? 'Die Kamera antwortet gerade nicht.' : 'Die Kamera ist bereit.';
  setText($('start-status'), `${state} ${warm}`.trim());
}

function onServerChange() {
  if (running) return renderServer();
  if (server.loggedOut && root.dataset.view !== 'login') return showGate('login');
  if (root.dataset.view !== 'start') return;
  if (needsLogin()) showConnect();
  else renderStart();
}

// ---------- Start und Ende ----------

// Wandgerät im Kiosk: Erlaubt der Browser Ton ohne Tipp, läuft nach einem Neustart alles von selbst an.
function startWithoutTap() {
  audio ??= createAudio();
  if (!audio) return;
  const check = () => {
    if (audio.running && root.dataset.view === 'start') start();
  };
  audio.context.addEventListener('statechange', check, { once: true });
  check();
}

function createAudio() {
  try {
    return new AudioEngine(video);
  } catch {
    return null;
  }
}

function start() {
  if (running) return;
  if (!StreamPlayer.supported) return setText($('start-status'), 'Dieser Browser kann das Livebild nicht zeigen. Nimm ein aktuelles Chrome, Edge, Firefox oder Safari.');
  audio ??= createAudio();
  if (!audio) return setText($('start-status'), 'Dieses Gerät gibt keinen Ton frei, der Alarm könnte nicht klingen. Nimm einen anderen Browser.');
  audio.unlock();
  video.play().catch(() => {}); // Safari gibt das Element nur aus einem Tipp heraus frei
  video.pause();
  const now = performance.now();
  running = true;
  activeAt = now;
  watch.start(now);
  noise.reset();
  silence.reset();
  reconnector.reset();
  history.clear();
  $('gate').hidden = true;
  $('monitor').hidden = false;
  root.dataset.view = 'monitor';
  keepAwake();
  player.connect();
  renderSettings();
  renderServer();
  render(now);
}

function stop() {
  running = false;
  testUntil = null;
  player.close();
  audio.setTone('outage', false);
  audio.setTone('noise', false);
  setNight(false);
  closePanels();
  releaseForms();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  document.title = 'Babyphone';
  showGate('boot');
  setText($('boot-title'), 'Einen Moment');
  setText($('boot-text'), 'Die Seite fragt den Server.');
  enter();
}

// Nur hinter https verfügbar. Ohne hält das laufende Video den Bildschirm meistens wach.
async function keepAwake() {
  if (!navigator.wakeLock || document.visibilityState !== 'visible') return;
  wakeLock = await navigator.wakeLock.request('screen').catch(() => null);
}

// ---------- Takt ----------

function tick() {
  const now = performance.now();
  tickCount += 1;
  const slow = tickCount % 5 === 0;
  if (slow) server.tick(now);
  if (!running) return;

  level = audio.level();
  history.measure(level);
  noise.update(now, level, { on: settings.noiseOn && !(watch.outage && watch.audioMissing), ...settings });
  if (slow) check(now);
  renderLevel();
  renderSilence(now);
  renderAlarms(now);
}

function check(now) {
  player.tick(now);
  if (reconnector.take(now)) player.connect();
  const before = watch.state;
  watch.update(now, {
    data: player.data,
    time: player.played,
    frames: player.frames,
    audioClock: audio.clock,
    hasAudio: player.hasAudio,
    lag: player.lag,
    loggedOut: server.loggedOut,
  });
  if (watch.state === 'live') {
    if (before !== 'live') releaseForms();
    reconnector.failures = 0;
  }
  if (!audio.running) audio.resume();
  history.push(settings.threshold);
  render(now);
}

function reconnectNow() {
  player.close();
  reconnector.reset();
  player.connect();
}

// ---------- Anzeige ----------

function render(now) {
  const state = watch.state;
  root.dataset.state = state;
  setText($('badge-text'), { live: 'Live', connecting: 'Verbindet', outage: 'Ausfall' }[state]);
  setText($('night-state-text'), { live: 'Live', connecting: 'Verbindet', outage: 'Ausfall' }[state]);
  document.title = { live: 'Live · Babyphone', connecting: 'Verbindet · Babyphone', outage: 'AUSFALL · Babyphone' }[state];
  const starting = server.camera?.state === 'starting';
  setText($('stage-text'), state === 'outage' ? 'Kein Bild' : watch.everLive ? 'Verbindung unterbrochen' : viewersFull(server.viewers) ? 'Zu viele Geräte schauen zu' : starting ? 'Die Kamera wacht auf' : 'Bild wird geholt');
  $('stage').classList.toggle('covered', watch.pictureMissing);

  const gap = watch.lastGap;
  $('last-gap').hidden = !gap;
  if (gap) {
    const at = new Date(Date.now() - (now - gap.endedAt)).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    setText($('last-gap'), `Unterbrochen um ${at}, ${spanText(gap.duration / 1000)}`);
  }

  const clock = new Date();
  setText($('night-clock'), clock.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }));
  // Jede Minute ein Stück weiter, damit sich nichts einbrennt
  $('night-body').style.setProperty('--shift-x', `${(clock.getMinutes() % 5) * 6 - 12}px`);
  $('night-body').style.setProperty('--shift-y', `${(clock.getMinutes() % 7) * 5 - 15}px`);

  renderServer();
  if (!$('panel-music').hidden) music.render();
  root.classList.toggle('idle', wall && !openPanel() && now - activeAt > WALL_IDLE);
}

function renderServer() {
  const view = climateView(server.status?.climate, server.alive, server.serverNow());
  setText($('temperature'), view.text);
  setText($('climate-note'), view.note);
  $('climate').classList.toggle('stale', view.stale);
  setText($('night-temperature'), view.text === '–' ? '' : `${view.text} °C${view.stale ? ' (alt)' : ''}`);
  music.render();
}

function renderLevel() {
  const loud = settings.noiseOn && level >= settings.threshold;
  for (const fill of [$('meter-fill'), $('night-fill')]) {
    fill.style.setProperty('--value', (level / 100).toFixed(3));
    fill.classList.toggle('loud', loud);
  }
}

function renderSilence(now) {
  const show = silence.update(now, audio.silent, watch.state === 'live');
  $('silence').hidden = !show;
  if (show) setText($('silence-time'), clockSpan((now - silence.since) / 1000));
}

function renderAlarms(now) {
  if (testUntil !== null && (now >= testUntil || watch.outage)) testUntil = null;
  const testing = testUntil !== null;
  const showOutage = watch.outage || testing;
  const ringing = watch.ringing || testing;
  audio.setTone('outage', ringing);
  audio.setTone('noise', noise.active && !ringing);
  const wanted = settings.soundOn ? (settings.volume / 100) ** 2 : 0;
  audio.setSpeaker(noise.active ? Math.max(wanted, ALARM_SPEAKER) : wanted);

  const panel = $('outage');
  const opening = showOutage && panel.hidden;
  panel.hidden = !showOutage;
  panel.classList.toggle('ringing', ringing);
  panel.classList.toggle('picture', watch.outage && !watch.pictureMissing && !ringing);
  if (showOutage) renderOutage(now, testing, ringing);
  if (opening) $('outage-ack').focus();

  $('noise').hidden = !noise.active || ringing; // nach dem Quittieren auch über der Ausfallmeldung
  if (noise.active) setText($('noise-text'), now - noise.since < 10000 ? 'Gerade ist es laut geworden.' : `Seit ${clockSpan((now - noise.since) / 1000)} laut.`);
}

function renderOutage(now, testing, ringing) {
  const text = testing
    ? { title: 'Testalarm', text: 'So klingt es, wenn Bild oder Ton ausbleibt. Hörst du den Ton laut genug?' }
    : outageText(watch, { alive: server.alive, loggedOut: server.loggedOut, camera: server.camera, viewers: server.viewers });
  setText($('outage-title'), text.title);
  setText($('outage-text'), text.text);
  setText($('outage-time'), testing ? '' : `seit ${clockSpan((now - (watch.brokenSince ?? now)) / 1000)}`);
  setText($('outage-ack'), testing ? 'Test beenden' : 'Alarmton ausschalten');
  $('outage-ack').hidden = !ringing;
  if (!testing && server.loggedOut) $('outage-slot').append($('login-form'));
  $('outage-connect').hidden = testing || !needsLogin() || server.loggedOut || $('outage-slot').contains($('connect'));
  $('outage-retry').hidden = testing || server.loggedOut;
  $('outage-stop').hidden = testing;
}

// Formulare aus der Ausfallmeldung zurück in den Eingang
function releaseForms() {
  $('login-home').append($('login-form'));
  $('connect-home').append($('connect'));
}

function renderSettings() {
  $('threshold').value = settings.threshold;
  $('threshold').classList.toggle('off', !settings.noiseOn);
  setText($('threshold-note'), settings.noiseOn ? 'Alarm ab der Marke' : 'Geräusch-Alarm aus');
  $('night-mark').style.setProperty('--at', `${settings.threshold}%`);
  $('night-mark').hidden = !settings.noiseOn;
  $('volume').value = settings.volume;
  setText($('volume-value'), `${settings.volume} %`);
  $('noise-on').checked = settings.noiseOn;
  pickChip($('min-duration'), settings.minDuration);
  pickChip($('cooldown'), settings.cooldown);
  $('tool-sound').setAttribute('aria-pressed', String(settings.soundOn));
  setText($('tool-sound').querySelector('span'), settings.soundOn ? 'Ton an' : 'Ton aus');
  setIcon($('tool-sound-icon'), settings.soundOn ? 'sound' : 'mute');
}

function change(part) {
  Object.assign(settings, part);
  saveSettings(storage, settings);
  renderSettings();
}

// ---------- Bedienung ----------

const openPanel = () => document.querySelector('.panel:not([hidden])');

function closePanels() {
  const open = openPanel();
  for (const panel of document.querySelectorAll('.panel')) panel.hidden = true;
  for (const tool of [$('tool-alarm'), $('tool-music')]) tool.setAttribute('aria-expanded', 'false');
  if (open?.contains(document.activeElement)) opener?.focus();
}

function togglePanel(name) {
  const panel = $(`panel-${name}`);
  const show = panel.hidden;
  closePanels();
  if (!show) return;
  opener = $(`tool-${name}`);
  panel.hidden = false;
  opener.setAttribute('aria-expanded', 'true');
  $(`panel-${name}-title`).focus();
  if (name === 'music') music.open();
}

function setNight(on) {
  night = on;
  closePanels();
  $('night').hidden = !on;
  root.classList.toggle('is-night', on);
  if (on) $('night-exit').focus();
}

let toastTimer;
function toast(text) {
  setText($('toast'), text);
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
}

function setupControls() {
  $('setup-retry').addEventListener('click', enter);
  $('start-button').addEventListener('click', start);
  $('start-connect').addEventListener('click', showConnect);
  $('tool-sound').addEventListener('click', () => change({ soundOn: !settings.soundOn }));
  $('tool-alarm').addEventListener('click', () => togglePanel('alarm'));
  $('tool-music').addEventListener('click', () => togglePanel('music'));
  $('tool-night').addEventListener('click', () => setNight(true));
  $('night-exit').addEventListener('click', () => setNight(false));
  $('stage').addEventListener('click', closePanels);
  for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', closePanels);

  $('threshold').addEventListener('input', () => change({ threshold: Number($('threshold').value) }));
  $('volume').addEventListener('input', () => change({ volume: Number($('volume').value), soundOn: true }));
  $('noise-on').addEventListener('change', () => change({ noiseOn: $('noise-on').checked }));
  buildChips($('min-duration'), 'min-duration', MIN_DURATIONS.map((ms) => [ms, `${(ms / 1000).toLocaleString('de-DE')} s`]), (minDuration) => change({ minDuration }));
  buildChips($('cooldown'), 'cooldown', COOLDOWNS.map((ms) => [ms, ms < 60000 ? `${ms / 1000} s` : `${ms / 60000} min`]), (cooldown) => change({ cooldown }));

  $('alarm-test').addEventListener('click', () => { testUntil = performance.now() + TEST_LENGTH; });
  $('monitor-stop').addEventListener('click', stop);
  $('outage-stop').addEventListener('click', stop);
  $('outage-retry').addEventListener('click', reconnectNow);
  $('outage-connect').addEventListener('click', () => {
    $('outage-slot').append($('connect'));
    $('outage-connect').hidden = true;
    $('camera-email').focus();
  });
  $('outage-ack').addEventListener('click', () => {
    testUntil = null;
    watch.acknowledge(performance.now());
  });
  $('silence-ack').addEventListener('click', () => silence.dismiss());
  $('noise-ack').addEventListener('click', () => noise.acknowledge(performance.now(), settings.cooldown));

  const full = root.requestFullscreen ?? root.webkitRequestFullscreen;
  $('tool-full').hidden = !full;
  $('tool-full').addEventListener('click', () => {
    const on = document.fullscreenElement ?? document.webkitFullscreenElement;
    const result = on ? (document.exitFullscreen ?? document.webkitExitFullscreen).call(document) : full.call(root);
    result?.catch?.(() => toast('Vollbild geht auf diesem Gerät nicht.'));
  });

  for (const type of ['pointerdown', 'pointermove', 'keydown']) {
    document.addEventListener(type, () => {
      activeAt = performance.now();
      root.classList.remove('idle');
      if (running && type !== 'pointermove') audio.resume();
    }, { capture: true, passive: true });
  }
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !running) return;
    if (night) setNight(false);
    else closePanels();
  });
  document.addEventListener('visibilitychange', () => {
    if (!running || document.visibilityState !== 'visible') return;
    audio.resume();
    check(performance.now()); // sofort nachsehen, nicht auf den nächsten Takt warten
    renderAlarms(performance.now());
    keepAwake();
  });
  addEventListener('online', () => { if (running && reconnector.dueAt !== null) reconnector.now(performance.now()); });
}

function startTicker() {
  try {
    const worker = new Worker('/js/ticker.js');
    worker.onmessage = tick;
    worker.onerror = () => { worker.terminate(); setInterval(tick, 100); };
  } catch {
    setInterval(tick, 100);
  }
}

setupLogin(() => {
  if (!running) return enter();
  server.loggedIn();
  releaseForms();
  reconnectNow();
});
setupConnect((name) => {
  if (!running) return enter();
  releaseForms();
  toast(`${name || 'Die Kamera'} ist wieder verbunden.`);
  reconnectNow();
});
setupControls();
startTicker();
enter();
