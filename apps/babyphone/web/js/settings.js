// Einstellungen dieses Geräts. Alles aus dem Speicher wird geprüft, Unbekanntes fällt auf die Vorgabe zurück.
const KEY = 'babyphone.settings';

export const MIN_DURATIONS = [500, 1000, 2000, 4000];
export const COOLDOWNS = [30000, 60000, 180000, 300000];

export const DEFAULTS = Object.freeze({
  soundOn: true, volume: 80, noiseOn: true, threshold: 55, minDuration: 1000, cooldown: 60000,
});

const number = (min, max) => (value) => Number.isFinite(value) && value >= min && value <= max;
const CHECKS = {
  soundOn: (value) => typeof value === 'boolean',
  volume: number(0, 100),
  noiseOn: (value) => typeof value === 'boolean',
  threshold: number(5, 95),
  minDuration: (value) => MIN_DURATIONS.includes(value),
  cooldown: (value) => COOLDOWNS.includes(value),
};

export function cleanSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, CHECKS[key](source[key]) ? source[key] : DEFAULTS[key]]));
}

export function loadSettings(storage) {
  try {
    return cleanSettings(JSON.parse(storage().getItem(KEY)));
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(storage, settings) {
  try {
    storage().setItem(KEY, JSON.stringify(settings));
  } catch { /* gesperrter Speicher: gilt dann nur bis zum Schließen */ }
}
