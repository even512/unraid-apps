// Musik an der Kamera: Anzeige folgt immer dem Zustand vom Server.
import { api } from './api.js';
import { $, buildChips, pickChip, setIcon, setText } from './dom.js';
import { clockSpan, errorText } from './texts.js';

const GROUPS = [['lullabies', 'Schlaflieder'], ['noise', 'Rauschen'], ['nature_sounds', 'Naturklänge']];
const TIMERS = [[0, 'Aus'], [600, '10 min'], [1200, '20 min'], [1800, '30 min'], [3600, '60 min'], [5400, '90 min']];

export class MusicPanel {
  constructor(server, { onReconnect }) {
    this.server = server;
    this.tracks = null;
    this.busy = false;
    this.pending = null;
    this.receivedAt = 0;
    this.seenMusic = null;
    buildChips($('music-timer'), 'music-timer', TIMERS, (timerSeconds) => this.#send({ timerSeconds }));
    $('music-toggle').addEventListener('click', () => this.#send({ action: this.server.status?.music?.playing ? 'stop' : 'play' }));
    const volume = $('music-volume');
    volume.addEventListener('input', () => {
      this.dragging = true;
      setText($('music-volume-value'), `${volume.value} %`);
    });
    volume.addEventListener('change', () => this.#send({ volume: Number(volume.value) }).finally(() => { this.dragging = false; this.render(); }));
    $('music-reconnect').addEventListener('click', async () => {
      try {
        await api.cameraRestart();
        onReconnect();
      } catch (error) { this.#fail(error); }
    });
  }

  async open() {
    this.#fail(null);
    this.render();
    if (this.tracks) return;
    try {
      const answer = await api.tracks();
      this.tracks = Array.isArray(answer?.tracks) ? answer.tracks : [];
      this.#buildTracks();
    } catch (error) { this.#fail(error); }
    this.render();
  }

  #buildTracks() {
    const list = $('music-tracks');
    list.replaceChildren();
    const known = GROUPS.map(([id]) => id);
    const groups = [...GROUPS, ['other', 'Weitere']];
    for (const [id, title] of groups) {
      const tracks = this.tracks.filter((track) => (known.includes(track.group) ? track.group : 'other') === id);
      if (!tracks.length) continue;
      const heading = document.createElement('h3');
      heading.textContent = title;
      const items = document.createElement('ul');
      items.className = 'tracks';
      for (const track of tracks) {
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.track = track.id;
        button.textContent = track.name;
        button.addEventListener('click', () => this.#send({ action: 'play', trackId: track.id }));
        const item = document.createElement('li');
        item.append(button);
        items.append(item);
      }
      list.append(heading, items);
    }
  }

  async #send(change) {
    if (this.busy) return this.render();
    this.busy = true;
    this.pending = change; // die Auswahl bleibt stehen, während die Kamera noch antwortet
    this.#fail(null);
    this.render();
    try {
      const music = await api.music(change);
      if (music && this.server.status) this.server.status.music = music;
    } catch (error) {
      this.#fail(error);
    } finally {
      this.busy = false;
      this.pending = null;
      this.render();
    }
  }

  #fail(error) {
    $('music-error').hidden = !error;
    $('music-error').textContent = error ? errorText(error) : '';
  }

  // Auch im Sekundentakt, für die Restzeit
  render() {
    const music = this.server.status?.music ?? null;
    if (music !== this.seenMusic) {
      this.seenMusic = music;
      this.receivedAt = performance.now();
    }
    const usable = Boolean(music?.available) && this.server.alive;
    const playing = usable && music.playing;
    $('tool-music').classList.toggle('on', Boolean(playing));
    if ($('panel-music').hidden) return;

    $('music-webrtc').hidden = this.server.camera?.transport !== 'webrtc';
    setText($('music-state'), !this.server.alive ? 'Server antwortet nicht' : !usable ? 'Gerade nicht verfügbar'
      : `${playing ? 'Läuft' : 'Aus'}${music.stale ? ', Stand vielleicht veraltet' : ''}`);
    setText($('music-title'), this.tracks?.find((track) => track.id === music?.trackId)?.name ?? (playing ? 'Unbekannter Titel' : 'Kein Titel gewählt'));
    const left = playing && music.timerOn && music.remainingSeconds > 0 ? music.remainingSeconds - (performance.now() - this.receivedAt) / 1000 : 0;
    setText($('music-remaining'), left > 0 ? `noch ${clockSpan(left)}` : '');
    setIcon($('music-toggle-icon'), playing ? 'stop' : 'play');
    $('music-toggle').setAttribute('aria-label', playing ? 'Musik stoppen' : 'Musik starten');
    if (!this.dragging) {
      $('music-volume').value = music?.volume ?? 0;
      setText($('music-volume-value'), Number.isFinite(music?.volume) ? `${music.volume} %` : '–');
    }
    pickChip($('music-timer'), this.pending?.timerSeconds ?? (music ? (music.timerOn ? music.timerSeconds : 0) : null));
    for (const control of $('panel-music').querySelectorAll('.panel-body button, .panel-body input')) {
      if (control.id !== 'music-reconnect') control.disabled = !usable || this.busy;
      if (control.dataset.track) control.setAttribute('aria-current', String(playing && Number(control.dataset.track) === music.trackId));
    }
  }
}
