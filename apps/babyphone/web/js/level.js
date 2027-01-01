// Lautstärke des Kameratons als Zahl von 0 (still) bis 100 (sehr laut).
const FLOOR_DB = -70;
const CEILING_DB = -10;

export function levelFromSamples(samples) {
  if (!samples.length) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample;
  const offset = sum / samples.length; // Gleichanteil der Kamera zählt nicht als Geräusch
  let energy = 0;
  for (const sample of samples) energy += (sample - offset) ** 2;
  const db = 10 * Math.log10(energy / samples.length + 1e-12);
  return Math.min(100, Math.max(0, ((db - FLOOR_DB) / (CEILING_DB - FLOOR_DB)) * 100));
}
