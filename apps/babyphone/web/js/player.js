// Livebild: fMP4-Stücke über WebSocket in eine MediaSource. Ablauf wie in go2rtc video-rtc.js, nur MSE.
import { LAG_RECONNECT, LagMeter, TARGET_GAP, liveControl, trimEnd } from './live-control.js';

const CODECS = ['avc1.640029', 'avc1.64002A', 'avc1.640033', 'hvc1.1.6.L153.B0', 'flac', 'mp4a.40.2', 'mp4a.40.5', 'opus'];
const AUDIO = /flac|mp4a|opus/i;
const FIRST_DATA = 20000;   // die Kamera darf beim Aufwachen länger brauchen
const SILENT_DATA = 5000;
const STUCK_MEDIA = 6000;
const QUEUE_LIMIT = 12 * 1024 * 1024;

const Source = globalThis.ManagedMediaSource ?? globalThis.MediaSource;

export class StreamPlayer {
  constructor(video, onDrop) {
    this.video = video;
    this.onDrop = onDrop;
    this.data = 0;        // empfangene Stücke, wächst über alle Verbindungen
    this.played = 0;      // wirklich abgespielte Sekunden, Sprünge zählen nicht
    this.hasAudio = false;
    this.lagMeter = new LagMeter();
    this.active = false;
    this.#clear();
    video.addEventListener('error', () => { if (this.active && this.video.error) this.#drop(); });
  }

  static get supported() { return Boolean(Source); }

  // Zahl gezeigter Bilder, null, wenn das Gerät gerade keine zählt
  get frames() {
    if (document.visibilityState !== 'visible' || !this.video.getVideoPlaybackQuality) return null;
    return this.frameBase + this.video.getVideoPlaybackQuality().totalVideoFrames;
  }

  // Rückstand in Millisekunden, null ohne laufendes Bild
  get lag() { return this.lagMeter.lag; }

  connect() {
    this.close();
    const now = performance.now();
    this.active = true;
    this.openedAt = now;
    this.dataAt = null;
    this.movedAt = now;
    const attempt = ++this.attempt;
    const alive = () => this.active && attempt === this.attempt;

    const source = new Source();
    const socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/stream`);
    socket.binaryType = 'arraybuffer';
    this.source = source;
    this.socket = socket;
    let greeted = false; // sind beide schon offen, kommen trotzdem zwei Ereignisse, der Server erlaubt nur eine Nachricht
    const greet = () => {
      if (greeted || !alive() || socket.readyState !== WebSocket.OPEN || source.readyState !== 'open') return;
      greeted = true;
      socket.send(JSON.stringify({ type: 'mse', value: CODECS.filter((codec) => Source.isTypeSupported(`video/mp4; codecs="${codec}"`)).join() }));
    };
    source.addEventListener('sourceopen', greet, { once: true });
    socket.addEventListener('open', greet);
    socket.addEventListener('close', () => { if (alive()) this.#drop(); });
    socket.addEventListener('message', ({ data }) => {
      if (!alive()) return;
      if (typeof data === 'string') this.#message(data);
      else this.#receive(data);
    });

    if (globalThis.ManagedMediaSource) {
      this.video.disableRemotePlayback = true;
      this.video.srcObject = source;
    } else {
      this.url = URL.createObjectURL(source);
      this.video.src = this.url;
    }
  }

  close() {
    this.active = false;
    this.attempt += 1;
    this.socket?.close();
    this.frameBase = this.frames ?? this.frameBase;
    if (this.url) URL.revokeObjectURL(this.url);
    if (this.source) {
      this.video.srcObject = null;
      this.video.removeAttribute('src');
      this.video.load();
    }
    this.#clear();
  }

  #clear() {
    this.attempt ??= 0;
    this.frameBase ??= 0;
    this.socket = null;
    this.source = null;
    this.buffer = null;
    this.url = null;
    this.queue = [];
    this.queued = 0;
    this.lastTime = null;
    this.lagMeter.reset();
    this.hasAudio = false;
  }

  #drop() {
    this.close();
    this.onDrop();
  }

  #message(text) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (message?.type === 'error') return this.#drop();
    if (message?.type !== 'mse' || this.buffer) return;
    const mime = String(message.value ?? '');
    try {
      if (!mime.startsWith('video/') || !Source.isTypeSupported(mime)) throw new Error('unsupported');
      this.buffer = this.source.addSourceBuffer(mime);
      this.buffer.mode = 'segments';
      this.buffer.addEventListener('updateend', () => this.#pump());
      this.buffer.addEventListener('error', () => this.#drop());
      this.hasAudio = AUDIO.test(mime);
      this.#pump();
    } catch {
      this.#drop();
    }
  }

  #receive(chunk) {
    this.data += 1;
    this.dataAt = performance.now();
    this.queue.push(chunk);
    this.queued += chunk.byteLength;
    if (this.queued > QUEUE_LIMIT) return this.#drop();
    this.#pump();
  }

  #range() {
    try {
      const ranges = this.buffer?.buffered;
      return ranges?.length ? { first: ranges.start(0), start: ranges.start(ranges.length - 1), end: ranges.end(ranges.length - 1) } : null;
    } catch {
      return null;
    }
  }

  #pump() {
    const buffer = this.buffer;
    if (!buffer || buffer.updating || this.source?.readyState !== 'open') return;
    const range = this.#range();
    const trim = range && trimEnd(range.first, range.end, this.video.currentTime);
    try {
      if (trim) return buffer.remove(range.first, trim);
      if (!this.queue.length) return;
      const joined = new Uint8Array(this.queued);
      let offset = 0;
      for (const chunk of this.queue) {
        joined.set(new Uint8Array(chunk), offset);
        offset += chunk.byteLength;
      }
      buffer.appendBuffer(joined);
      this.queue = [];
      this.queued = 0;
    } catch {
      this.#drop();
    }
  }

  // Zweimal je Sekunde: am Livepunkt bleiben, Fortschritt zählen, Hänger erkennen
  tick(now) {
    if (!this.active) return;
    if (this.dataAt === null ? now - this.openedAt > FIRST_DATA : now - this.dataAt > SILENT_DATA) return this.#drop();
    const range = this.#range();
    if (!range) {
      if (this.dataAt !== null && now - this.openedAt > FIRST_DATA) this.#drop();
      return;
    }

    const video = this.video;
    const time = video.currentTime;
    if (this.lastTime !== null && time > this.lastTime) {
      this.played += time - this.lastTime;
      this.movedAt = now;
    }
    this.lastTime = time;

    if (video.paused) {
      if (range.end - Math.max(range.start, time) < TARGET_GAP - 0.2) return;
      if (time < range.start) this.#jump(range);
      video.play().catch(() => {}); // verweigert der Browser das Abspielen, meldet es der Ausfall-Alarm
      return;
    }
    if (now - this.movedAt > STUCK_MEDIA) return this.#drop();
    if (this.lagMeter.update(now, time) > LAG_RECONNECT && this.movedAt === now) return this.#drop();
    const { jump, rate } = liveControl(range.end - time, now - this.movedAt > 900);
    if (jump) this.#jump(range);
    if (video.playbackRate !== rate) video.playbackRate = rate;
  }

  #jump(range) {
    this.video.currentTime = Math.max(range.start, range.end - TARGET_GAP);
    this.lastTime = this.video.currentTime;
  }
}
