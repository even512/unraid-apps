// Tonweg: Kamera → Messung → Lautsprecher. Gemessen wird vor der Stummschaltung. Alarmtöne gehen daran vorbei.
import { levelFromSamples } from './level.js';
import { noiseTone, outageTone, wavBlob } from './tones.js';

const FALLBACK_RATE = 22050;

export class AudioEngine {
  constructor(video) {
    this.context = new (globalThis.AudioContext ?? globalThis.webkitAudioContext)();
    const source = this.context.createMediaElementSource(video);
    this.analyser = this.context.createAnalyser();
    this.analyser.fftSize = 8192; // deckt mehr als einen Takt ab, kein Geräusch fällt dazwischen
    this.samples = new Float32Array(this.analyser.fftSize);
    this.speaker = this.context.createGain();
    source.connect(this.analyser);
    this.analyser.connect(this.speaker);
    this.speaker.connect(this.context.destination);
    this.tones = { outage: this.#buffer(outageTone), noise: this.#buffer(noiseTone) };
    this.playing = { outage: null, noise: null };
    this.fallback = new Audio(URL.createObjectURL(wavBlob(outageTone(FALLBACK_RATE), FALLBACK_RATE)));
    this.fallback.loop = true;
    this.ringing = false;
  }

  #buffer(tone) {
    const samples = tone(this.context.sampleRate);
    const buffer = this.context.createBuffer(1, samples.length, this.context.sampleRate);
    buffer.getChannelData(0).set(samples);
    return buffer;
  }

  get running() { return this.context.state === 'running'; }
  // Uhr der Tonausgabe, null, solange sie steht
  get clock() { return this.running ? this.context.currentTime : null; }

  // Aus einem Tipp heraus: Ton freigeben, auch für die Reserve
  unlock() {
    this.resume();
    this.fallback.muted = true;
    this.fallback.play().then(() => {
      if (!this.fallbackOn) this.fallback.pause();
    }).catch(() => {}).finally(() => { this.fallback.muted = false; });
  }

  resume() {
    if (!this.running) this.context.resume().catch(() => {});
  }

  level() {
    this.silent = false;
    if (!this.running) return 0;
    this.analyser.getFloatTimeDomainData(this.samples);
    this.silent = this.samples.every((sample) => sample === 0);
    return levelFromSamples(this.samples);
  }

  setSpeaker(gain) {
    if (this.speakerGain === gain) return;
    this.speakerGain = gain;
    this.speaker.gain.setTargetAtTime(gain, this.context.currentTime, 0.03);
  }

  setTone(name, on) {
    const current = this.playing[name];
    if (on && !current) {
      const node = this.context.createBufferSource();
      node.buffer = this.tones[name];
      node.loop = true;
      node.connect(this.context.destination);
      node.start();
      this.playing[name] = node;
    } else if (!on && current) {
      current.stop();
      current.disconnect();
      this.playing[name] = null;
    }
    if (name === 'outage') this.#useFallback(on && !this.running);
    if (on) this.resume();
  }

  #useFallback(on) {
    if (on === Boolean(this.fallbackOn)) return;
    this.fallbackOn = on;
    if (on) {
      this.fallback.currentTime = 0;
      this.fallback.play().catch(() => { this.fallbackOn = false; });
    } else {
      this.fallback.pause();
    }
  }
}
