// Ereigniserkennung: reine Logik ohne I/O (keine DB, kein Netz, keine Uhr).
// Zeiten sind Unix-Sekunden; Kalendertage sind 'YYYY-MM-DD' in der konfigurierten Zeitzone.

/** Folgentypen, die gemeldet werden (insignificant_special bleibt still). */
export const NOTIFY_TYPES = Object.freeze(new Set(['regular', 'significant_special']));
/** Aeltere, noch nie gemeldete Folgen (z. B. nachgetragene Altdaten) werden still als gemeldet markiert. */
export const AIRED_LOOKBACK_SECONDS = 14 * 86400;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const formatters = new Map();

function formatter(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

function zoneParts(ms, tz) {
  const out = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out;
}

/** Abstand der Zeitzone zu UTC in Millisekunden zum Zeitpunkt `ms` (Berlin: +1 h Winter, +2 h Sommer). */
export function tzOffsetMs(ms, tz) {
  const whole = Math.floor(ms / 1000) * 1000;
  const p = zoneParts(whole, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - whole;
}

/** Ortszeit (Datum + Stunde) in der Zeitzone -> Unix-Sekunden. Sommer-/Winterzeit ueber Intl. */
export function zonedTimeToUnix(date, hour, tz, minute = 0) {
  const m = DATE_RE.exec(date ?? '');
  if (!m) return null;
  const guess = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hour, minute);
  const off1 = tzOffsetMs(guess, tz);
  let t = guess - off1;
  const off2 = tzOffsetMs(t, tz);
  if (off2 !== off1) t = guess - off2;
  return Math.floor(t / 1000);
}

/** Unix-Sekunden -> Kalendertag in der Zeitzone. */
export function localDate(unix, tz) {
  const p = zoneParts(unix * 1000, tz);
  return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function addDays(date, n) {
  const m = DATE_RE.exec(date);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n)).toISOString().slice(0, 10);
}

/** 'YYYY-MM-DD' -> 'TT.MM.JJJJ' */
export function germanDate(date) {
  const m = DATE_RE.exec(date ?? '');
  return m ? `${m[3]}.${m[2]}.${m[1]}` : '';
}

/**
 * Erscheinungszeitpunkt einer Folge.
 * Mit Uhrzeit (airtime) gilt der airstamp (UTC). Ohne Uhrzeit ist der airstamp ein Platzhalter und wird
 * ignoriert: dann airdate um `releaseHour`:00 in `tz`.
 * @param {{airdate?: string|null, airtime?: string, airstamp?: string|null}} ep
 * @returns {number|null}
 */
export function computeReleaseAt(ep, { releaseHour = 9, tz = 'Europe/Berlin' } = {}) {
  if (ep?.airtime && typeof ep.airstamp === 'string') {
    const ms = Date.parse(ep.airstamp);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return zonedTimeToUnix(ep?.airdate, releaseHour, tz);
}

const pad2 = (n) => String(n).padStart(2, '0');

export function episodeCode(season, number) {
  return number === null || number === undefined ? `S${pad2(season)} Special` : `S${pad2(season)}E${pad2(number)}`;
}

function singleText(ep) {
  const code = ep.number === null || ep.number === undefined ? 'Special' : episodeCode(ep.season, ep.number);
  return ep.name ? `${code} – ${ep.name}` : code;
}

function bundleText(season, eps) {
  const label = season === 0 ? 'Specials' : `Staffel ${season}`;
  const nums = eps.map((e) => e.number);
  if (nums.some((n) => n === null || n === undefined)) return `${label}: ${eps.length} neue Folgen`;
  const sorted = [...nums].sort((a, b) => a - b);
  const contiguous = sorted.every((n, i) => i === 0 || n === sorted[i - 1] + 1);
  if (contiguous) return `${label}: Folgen ${sorted[0]}–${sorted[sorted.length - 1]}`;
  return `${label}: Folgen ${sorted.join(', ')}`;
}

/**
 * Stille Grundaufnahme: alle bereits erschienenen, noch nicht markierten Folgen gelten als gemeldet.
 * @returns {number[]} TVmaze-IDs der Folgen
 */
export function baselineEpisodes(episodes, now) {
  return episodes
    .filter((e) => e.notifiedAt == null && e.releaseAt != null && e.releaseAt <= now)
    .map((e) => e.tvmazeId);
}

/**
 * "Folge erschienen": erschienene, noch nicht gemeldete Folgen einer Serie. Mehrere Folgen derselben
 * Staffel am selben Kalendertag (tz) werden zu einem Ereignis gebuendelt.
 * Dedup-Schluessel: einzelne Folge `<tvmazeShow>:e<episodeId>`, Buendel `<tvmazeShow>:s<S>:<Tag>:<kleinste ID>`.
 * Jede Folge gehoert nur einmal zu einem Ereignis; eine spaeter nachkommende Folge desselben Tages
 * ergibt ein eigenes Ereignis, die schon gemeldeten nicht erneut.
 * @param {{show: {id: number, tvmazeId: number, title: string}, episodes: object[], now: number, tz?: string, lookback?: number}} input
 *   episodes: {tvmazeId, season, number, name, type, releaseAt, notifiedAt}
 * @returns {{events: object[], notified: number[]}} notified = alle jetzt als gemeldet zu markierenden Folgen (inkl. stiller)
 */
export function detectAired({ show, episodes, now, tz = 'Europe/Berlin', lookback = AIRED_LOOKBACK_SECONDS }) {
  const due = episodes.filter((e) => e.notifiedAt == null && e.releaseAt != null && e.releaseAt <= now);
  const notified = [];
  const groups = new Map();
  for (const e of due) {
    notified.push(e.tvmazeId);
    if (!NOTIFY_TYPES.has(e.type) || e.releaseAt < now - lookback) continue;
    const day = localDate(e.releaseAt, tz);
    const key = `${e.season}|${day}`;
    if (!groups.has(key)) groups.set(key, { season: e.season, day, eps: [] });
    groups.get(key).eps.push(e);
  }
  const events = [];
  for (const g of groups.values()) {
    g.eps.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || a.tvmazeId - b.tvmazeId);
    const single = g.eps.length === 1;
    const minId = Math.min(...g.eps.map((e) => e.tvmazeId));
    events.push({
      kind: 'episode_aired',
      dedupKey: single ? `${show.tvmazeId}:e${g.eps[0].tvmazeId}` : `${show.tvmazeId}:s${g.season}:${g.day}:${minId}`,
      showId: show.id,
      recipientUserId: null,
      title: `${show.title}: ${single ? 'neue Folge' : 'neue Folgen'}`,
      body: single ? singleText(g.eps[0]) : bundleText(g.season, g.eps),
      data: {
        tvmazeId: show.tvmazeId,
        season: g.season,
        date: g.day,
        episodes: g.eps.map((e) => ({ id: e.tvmazeId, number: e.number ?? null, name: e.name ?? '' })),
      },
      eventAt: Math.max(...g.eps.map((e) => e.releaseAt)),
    });
  }
  events.sort((a, b) => a.eventAt - b.eventAt);
  return { events, notified };
}

/**
 * "Neue Staffel angekuendigt" und "Starttermin bekannt/geaendert" aus altem und neuem Staffelstand.
 * Staffeln mit Start heute oder frueher werden nicht als Ankuendigung gemeldet (das uebernimmt die
 * Folgen-Meldung). Dedup des Termins enthaelt das Datum: eine echte Verschiebung meldet erneut.
 * @param {{show: object, before: Array<{number: number, premiereDate: string|null}>, after: Array<{number: number, premiereDate: string|null}>, today: string}} input
 * @returns {object[]} Ereignisse
 */
export function detectSeasons({ show, before, after, today }) {
  const old = new Map(before.map((s) => [s.number, s]));
  const events = [];
  const sorted = [...after].sort((a, b) => a.number - b.number);
  for (const s of sorted) {
    if (s.number < 1) continue;
    const upcoming = Boolean(s.premiereDate) && s.premiereDate > today;
    const prev = old.get(s.number);
    if (!prev) {
      if (s.premiereDate && !upcoming) continue; // laeuft schon: Folgen-Meldung genuegt
      events.push({
        kind: 'season_announced',
        dedupKey: `${show.tvmazeId}:s${s.number}`,
        showId: show.id,
        recipientUserId: null,
        title: `${show.title}: Staffel ${s.number} angekündigt`,
        body: s.premiereDate ? `Start am ${germanDate(s.premiereDate)}` : 'Starttermin noch offen',
        data: { tvmazeId: show.tvmazeId, season: s.number, premiereDate: s.premiereDate ?? null },
        eventAt: null,
      });
      continue;
    }
    if (upcoming && s.premiereDate !== prev.premiereDate) {
      events.push({
        kind: 'premiere_date',
        dedupKey: `${show.tvmazeId}:s${s.number}:${s.premiereDate}`,
        showId: show.id,
        recipientUserId: null,
        title: `${show.title}: Starttermin Staffel ${s.number}`,
        body: prev.premiereDate
          ? `Verschoben auf ${germanDate(s.premiereDate)} (bisher ${germanDate(prev.premiereDate)})`
          : `Start am ${germanDate(s.premiereDate)}`,
        data: { tvmazeId: show.tvmazeId, season: s.number, premiereDate: s.premiereDate, previous: prev.premiereDate ?? null },
        eventAt: null,
      });
    }
  }
  return events;
}
