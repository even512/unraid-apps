// Alarmtöne als fertige Schleifen. Sie laufen ohne Timer, auch wenn die Seite gebremst wird.
function render(rate, seconds, notes) {
  const samples = new Float32Array(Math.round(rate * seconds));
  for (const { at, length, pitch, harmonics, gain } of notes) {
    const start = Math.round(at * rate);
    const count = Math.round(length * rate);
    for (let i = 0; i < count; i += 1) {
      const t = i / rate;
      const edge = Math.min(1, t / 0.008, (length - t) / 0.03);
      let value = 0;
      harmonics.forEach((share, index) => { value += share * Math.sin(2 * Math.PI * pitch * (index + 1) * t); });
      samples[start + i] += value * edge * gain;
    }
  }
  return samples;
}

// Ausfall: drei harte Doppeltöne, dann kurze Pause
export function outageTone(rate) {
  const notes = [];
  for (let i = 0; i < 3; i += 1) {
    notes.push({ at: i * 0.4, length: 0.19, pitch: 1480, harmonics: [0.7, 0, 0.3], gain: 0.95 });
    notes.push({ at: i * 0.4 + 0.2, length: 0.17, pitch: 1110, harmonics: [0.7, 0, 0.3], gain: 0.95 });
  }
  return render(rate, 1.7, notes);
}

// Geräusch: weicher Dreiklang, lässt viel Platz für den Ton aus dem Kinderzimmer
export function noiseTone(rate) {
  const note = (at, pitch) => ({ at, length: 0.34, pitch, harmonics: [0.8, 0.15, 0.05], gain: 0.55 });
  return render(rate, 5, [note(0, 659), note(0.24, 831), note(0.48, 988)]);
}

// Für die Reserve über ein <audio>-Element, falls WebAudio steht
export function wavBlob(samples, rate) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 32767, true));
  return new Blob([view.buffer], { type: 'audio/wav' });
}
