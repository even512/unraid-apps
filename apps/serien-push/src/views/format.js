// Deutsche Anzeige von Tagen, Uhrzeiten und Folgen.
import { localDate } from '../detect.js';

const DAY_MS = 86_400_000;
const dayMs = (date) => Date.parse(`${date}T12:00:00Z`);
const shortDay = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const longDay = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** 'YYYY-MM-DD' -> „Fr., 25. Dez.“, Jahr nur ausserhalb des laufenden und naechsten: „3. Feb. 2028“. */
export function dateLabel(date, today) {
  const ms = dayMs(date);
  if (!Number.isFinite(ms)) return '';
  const years = Number(date.slice(0, 4)) - Number(today.slice(0, 4));
  return (years === 0 || years === 1 ? shortDay : longDay).format(ms);
}

/** 'YYYY-MM-DD' -> „heute“, „morgen“, „gestern“, sonst wie dateLabel. */
export function dayLabel(date, today) {
  const ms = dayMs(date);
  if (!Number.isFinite(ms)) return '';
  const diff = Math.round((ms - dayMs(today)) / DAY_MS);
  if (diff === 0) return 'heute';
  if (diff === 1) return 'morgen';
  if (diff === -1) return 'gestern';
  return dateLabel(date, today);
}

/** Unix-Sekunden -> „heute, 09:00“. */
export function whenLabel(ts, { now, tz }) {
  const time = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(ts * 1000);
  return `${dayLabel(localDate(ts, tz), localDate(now, tz))}, ${time}`;
}

export const capitalize = (s) => (s ? s[0].toLocaleUpperCase('de') + s.slice(1) : '');

const weekdayDay = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** 'YYYY-MM-DD' -> „Freitag, 1. Januar 2027“. */
export function fullDateLabel(date) {
  const ms = dayMs(date);
  return Number.isFinite(ms) ? weekdayDay.format(ms) : '';
}

/** Unix-Sekunden -> „21:00 Uhr“ in der Zeitzone tz. */
export const clockLabel = (ts, tz) => `${new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(ts * 1000)} Uhr`;

/** Anzeigename eines Kontos; ohne eigenen Namen der Benutzername mit grossem Anfang. */
export const nameOf = (user) => capitalize(user.displayName || user.username);

/** Folgennummern -> „Folge 3“, „Folgen 1–4“, „Folgen 1, 3“, „Special“. */
export function episodesLabel(numbers) {
  const n = [...new Set(numbers.filter((v) => Number.isInteger(v)))].sort((a, b) => a - b);
  if (!n.length) return 'Special';
  if (n.length === 1) return `Folge ${n[0]}`;
  const run = n.at(-1) - n[0] === n.length - 1;
  return `Folgen ${run ? `${n[0]}–${n.at(-1)}` : n.join(', ')}`;
}
