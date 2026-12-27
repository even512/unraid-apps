// Hintergrund-Jobs ohne Bibliothek: eine setTimeout-Kette, Jobs laufen nie gleichzeitig.
//   plex    stuendlich  Plex-Sync + Anfrage-Uebernahme
//   tvmaze  stuendlich  /updates/shows -> geaenderte Watchlist-/Anfrage-Serien nachladen -> Erkennung
//   aired   15 min      lokale Auswertung "Folge erschienen" (ohne Netz)
//   daily   taeglich    Sicherung + Aufraeumen abgelaufener Sessions
// Letzter Lauf/Fehler je Job und je Quelle stehen in `meta` (Admin-Status).
import { syncPlex } from './sync.js';
import { storeShowFull } from './shows.js';
import { detectAired, detectSeasons, baselineEpisodes, computeReleaseAt, localDate } from './detect.js';
import { insertEvents } from './events.js';
import { adoptPlexArrivals } from './requests.js';
import { backupDatabase } from './db.js';
import { cleanupExpired } from './auth.js';
import { UpstreamError } from './net.js';
import { log } from './log.js';

const nowSec = () => Math.floor(Date.now() / 1000);

export const JOB_NAMES = Object.freeze(['refresh', 'plex', 'tvmaze', 'aired', 'daily']);
export const INTERVALS = Object.freeze({ plex: 3600, tvmaze: 3600, aired: 900, daily: 86400 });
const RETRY_AFTER_ERROR = 900; // nach einem Fehler frueher erneut versuchen
const DUE_SLACK = 30;
// TVmaze insgesamt nicht verfuegbar: Lauf abbrechen statt Serie fuer Serie scheitern
const OUTAGE_KINDS = new Set(['network', 'timeout', 'server', 'rate_limited', 'auth']);
const TMDB_PROBE_ID = 1396; // bekannte, kleine Abfrage (external_ids) nur fuer die Erreichbarkeitspruefung
const SOURCE_NAMES = Object.freeze(['plex', 'tvmaze', 'tmdb']);

// ---------------------------------------------------------------- Status in meta

function readJsonMeta(db, key) {
  const raw = db.getMeta(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Fehlertext fuer Status-Anzeige: Upstream-Meldungen sind URL-/Token-frei, alles andere bleibt im Log. */
function publicError(err) {
  return err instanceof UpstreamError ? err.message : 'Interner Fehler (Details im Server-Log)';
}

/**
 * Quellen so umhuellen, dass Erfolg/Fehler jedes Aufrufs als Quellenstatus in meta landet.
 * Schreibt nur bei Zustandswechsel oder hoechstens einmal pro Minute.
 */
export function instrumentSources(db, sources, { now = nowSec } = {}) {
  const out = {};
  for (const name of SOURCE_NAMES) {
    const src = sources[name];
    if (!src) continue;
    let last = null;
    const record = (ok, error = null) => {
      const t = now();
      if (last && last.ok === ok && last.error === error && t - last.at < 60) return;
      last = { ok, error, at: t };
      try {
        db.setMeta(`source:${name}`, JSON.stringify(last));
      } catch (err) {
        log.warn('Quellenstatus nicht gespeichert', { source: name, error: err });
      }
    };
    const wrapped = {};
    for (const [key, value] of Object.entries(src)) {
      if (typeof value !== 'function') {
        wrapped[key] = value;
        continue;
      }
      wrapped[key] = async (...args) => {
        try {
          const result = await value.apply(src, args);
          record(true);
          return result;
        } catch (err) {
          if (err instanceof UpstreamError && err.kind !== 'not_configured') record(false, err.message);
          throw err;
        }
      };
    }
    out[name] = wrapped;
  }
  return out;
}

/** Status fuer den Admin: Jobs und Quellen. */
export function readStatus(db, config) {
  const jobs = {};
  for (const name of JOB_NAMES) jobs[name] = readJsonMeta(db, `job:${name}`);
  const configured = { plex: config.plexConfigured, tvmaze: true, tmdb: config.tmdbConfigured };
  const sources = {};
  for (const name of SOURCE_NAMES) {
    const s = readJsonMeta(db, `source:${name}`);
    sources[name] = {
      configured: Boolean(configured[name]),
      ok: s ? s.ok : null,
      at: s?.at ?? null,
      error: s?.error ?? null,
    };
  }
  return { jobs, sources };
}

// ---------------------------------------------------------------- Erkennung auf der DB

/**
 * release_at fuer Folgen berechnen (nur fehlende oder alle bei geaenderter Regel).
 * @returns {number} geaenderte Zeilen
 */
export function updateReleaseTimes(db, { showId = null, all = false, releaseHour = 9, tz = 'Europe/Berlin' } = {}) {
  const rows = db.all(
    `SELECT id, airdate, airtime, airstamp, release_at FROM episodes
      WHERE (? IS NULL OR show_id = ?) AND (? = 1 OR release_at IS NULL)`,
    showId, showId, all ? 1 : 0,
  );
  let changed = 0;
  for (const r of rows) {
    const at = computeReleaseAt(r, { releaseHour, tz });
    if (at !== r.release_at) {
      db.run('UPDATE episodes SET release_at = ? WHERE id = ?', at, r.id);
      changed += 1;
    }
  }
  return changed;
}

function episodesOf(db, showId) {
  return db.all(
    `SELECT tvmaze_id, season, number, name, type, release_at, notified_at FROM episodes
      WHERE show_id = ? AND notified_at IS NULL`,
    showId,
  ).map((e) => ({
    tvmazeId: e.tvmaze_id, season: e.season, number: e.number, name: e.name, type: e.type,
    releaseAt: e.release_at, notifiedAt: e.notified_at,
  }));
}

function markNotified(db, ids, now) {
  for (const id of ids) db.run('UPDATE episodes SET notified_at = ? WHERE tvmaze_id = ? AND notified_at IS NULL', now, id);
}

const showInfo = (s) => ({ id: s.id, tvmazeId: s.tvmaze_id, title: s.title_de ?? s.title });

/** Stille Grundaufnahme: Erschienenes gilt als gemeldet, baseline_done = 1. */
export function applyBaseline(db, showId, now) {
  markNotified(db, baselineEpisodes(episodesOf(db, showId), now), now);
  db.run('UPDATE shows SET baseline_done = 1 WHERE id = ?', showId);
}

/** "Folge erschienen" fuer eine Serie auswerten, Folgen markieren, Ereignisse (noch nicht gespeichert) liefern. */
function airedEvents(db, show, now, tz) {
  const { events, notified } = detectAired({ show: showInfo(show), episodes: episodesOf(db, show.id), now, tz });
  markNotified(db, notified, now);
  return events;
}

/**
 * Serie mit neuem TVmaze-Stand speichern und vergleichen (eine Transaktion).
 * Alten Staffelstand VOR dem Speichern lesen; storeShowFull entfernt nicht mehr gelieferte Daten.
 * @returns {object[]} neu gespeicherte Ereignisse
 */
export function storeAndDetect(db, full, { now, releaseHour, tz }) {
  return db.transaction((d) => {
    const prev = d.get('SELECT id FROM shows WHERE tvmaze_id = ?', full.show.tvmazeId);
    const before = prev
      ? d.all('SELECT number, premiere_date AS premiereDate FROM seasons WHERE show_id = ?', prev.id)
      : [];
    const { showId } = storeShowFull(d, full, { now });
    updateReleaseTimes(d, { showId, releaseHour, tz });
    const show = d.get(
      `SELECT s.*, w.show_id IS NOT NULL AS on_watchlist FROM shows s
         LEFT JOIN watchlist w ON w.show_id = s.id WHERE s.id = ?`,
      showId,
    );
    if (show.on_watchlist !== 1) return [];
    if (show.baseline_done !== 1) {
      applyBaseline(d, showId, now);
      return [];
    }
    const after = d.all('SELECT number, premiere_date AS premiereDate FROM seasons WHERE show_id = ?', showId);
    const events = [
      ...detectSeasons({ show: showInfo(show), before, after, today: localDate(now, tz) }),
      ...airedEvents(d, show, now, tz),
    ];
    return insertEvents(d, events, now);
  });
}

/** Lokale Auswertung "erschienen" fuer alle Watchlist-Serien nach der Grundaufnahme. */
export function evaluateAired(db, { now, releaseHour, tz }) {
  return db.transaction((d) => {
    updateReleaseTimes(d, { releaseHour, tz });
    const shows = d.all(
      `SELECT s.* FROM watchlist w JOIN shows s ON s.id = w.show_id
        WHERE s.baseline_done = 1 AND s.tvmaze_id IS NOT NULL ORDER BY s.id`,
    );
    const events = [];
    for (const s of shows) events.push(...airedEvents(d, s, now, tz));
    return insertEvents(d, events, now);
  });
}

// ---------------------------------------------------------------- Jobs

/**
 * @param {{db: object, config: object, sources: {plex, tvmaze, tmdb}, onEvents?: (events: object[]) => any,
 *   now?: () => number, backupDir?: string|null, tickMs?: number, startDelayMs?: number}} deps
 */
export function createJobs({
  db, config, sources, onEvents = () => {}, now = nowSec, backupDir = null,
  tickMs = 60_000, startDelayMs = 5_000,
}) {
  const tz = config.tz;
  const releaseHour = config.releaseHour;
  const pendingRefresh = new Set();
  let stopped = true; // Zeitplan aus
  let halted = false; // stop() wurde gerufen: laufende Schleifen beenden
  let timer = null;
  let ticking = null;
  let wakeAgain = false;
  let chain = Promise.resolve();

  /** Exklusiv ausfuehren: nie zwei Jobs gleichzeitig (gemeinsame DB, gemeinsame TVmaze-Drossel). */
  function exclusive(fn) {
    const p = chain.then(fn);
    chain = p.catch(() => {});
    return p;
  }

  async function emit(events) {
    if (!events?.length) return;
    try {
      await onEvents(events);
    } catch (err) {
      log.error('Ereignis-Hook fehlgeschlagen', { error: err });
    }
  }

  async function runJob(name, fn) {
    const prev = readJsonMeta(db, `job:${name}`) ?? {};
    const started = now();
    const t0 = Date.now();
    const state = { ...prev, lastRun: started };
    try {
      const summary = await fn(started);
      Object.assign(state, { lastOk: started, ok: true, summary: summary ?? null, durationMs: Date.now() - t0 });
      return summary;
    } catch (err) {
      log.error('Job fehlgeschlagen', { job: name, error: err });
      Object.assign(state, { ok: false, lastError: publicError(err), lastErrorAt: started, durationMs: Date.now() - t0 });
      return null;
    } finally {
      try {
        db.setMeta(`job:${name}`, JSON.stringify(state));
      } catch (err) {
        log.error('Job-Status nicht gespeichert', { job: name, error: err });
      }
    }
  }

  // Bei geaenderter RELEASE_HOUR/TZ alle Erscheinungszeiten neu berechnen
  function ensureReleaseRule() {
    const rule = `${tz}|${releaseHour}`;
    if (db.getMeta('release_rule') === rule) return;
    db.transaction((d) => {
      updateReleaseTimes(d, { all: true, releaseHour, tz });
      d.setMeta('release_rule', rule);
    });
  }

  async function fetchShow(row, t) {
    const full = await sources.tvmaze.getShowFull(row.tvmaze_id);
    if (!full) {
      log.warn('Serie bei TVmaze nicht (mehr) vorhanden', { showId: row.id, tvmazeId: row.tvmaze_id });
      return [];
    }
    return storeAndDetect(db, full, { now: t, releaseHour, tz });
  }

  /** Mehrere Serien nacheinander laden; serienbezogene Fehler ueberspringen, Ausfall bricht ab. */
  async function fetchMany(rows, t) {
    const events = [];
    let fetched = 0;
    let failed = 0;
    for (const row of rows) {
      if (halted) break; // Herunterfahren: Rest im naechsten Lauf
      try {
        const evs = await fetchShow(row, t);
        events.push(...evs);
        await emit(evs);
        fetched += 1;
      } catch (err) {
        if (err instanceof UpstreamError && OUTAGE_KINDS.has(err.kind)) throw err;
        // serienbezogener Fehler (auch unerwartete Daten/Logikfehler): Serie ueberspringen, Lauf fortsetzen
        failed += 1;
        if (err instanceof UpstreamError) log.warn('Serie konnte nicht geladen werden', { showId: row.id, kind: err.kind });
        else log.error('Serie konnte nicht verarbeitet werden', { showId: row.id, error: err });
      }
    }
    return { fetched, failed, events: events.length };
  }

  async function doRefresh(t) {
    const ids = [...pendingRefresh];
    pendingRefresh.clear();
    const rows = ids
      .map((id) => db.get('SELECT id, tvmaze_id FROM shows WHERE id = ? AND tvmaze_id IS NOT NULL', id))
      .filter(Boolean);
    return fetchMany(rows, t);
  }

  // TMDB ist nur Zusatz: ein Ausfall bleibt sonst als "Fehler" stehen, bis zufaellig wieder ein Aufruf passiert.
  // Eine zuletzt fehlerhafte, konfigurierte Quelle wird daher stuendlich mit einem kleinen Aufruf neu geprueft
  // (der instrumentierte Aufruf schreibt Erfolg/Fehler selbst in den Quellenstatus).
  async function recheckTmdb() {
    if (!sources.tmdb?.configured) return;
    if (readJsonMeta(db, 'source:tmdb')?.ok !== false) return;
    try {
      await sources.tmdb.externalIds(TMDB_PROBE_ID);
    } catch (err) {
      if (!(err instanceof UpstreamError)) log.warn('TMDB-Pruefung fehlgeschlagen', { error: err });
    }
  }

  async function doPlex(t) {
    let sync = null;
    try {
      if (sources.plex.configured) {
        sync = await syncPlex(db, sources, { now: t });
      }
    } finally {
      await recheckTmdb();
    }
    const adopt = adoptPlexArrivals(db, { hints: sync ? [...sync.appeared, ...sync.newlyMatched] : [] }, t);
    await emit(adopt.events);
    return {
      skipped: sync ? null : 'not_configured',
      listed: sync?.listed ?? 0,
      matched: sync?.matched ?? 0,
      unmatched: sync?.unmatched ?? 0,
      appeared: sync?.appeared.length ?? 0,
      removed: sync?.removed.length ?? 0,
      matchError: sync?.matchError ?? null,
      adopted: adopt.adopted.length,
    };
  }

  async function doTvmaze(t) {
    ensureReleaseRule();
    const candidates = db.all(
      `SELECT s.id, s.tvmaze_id, s.tvmaze_updated, s.fetched_at, s.baseline_done, w.show_id IS NOT NULL AS on_watchlist
         FROM shows s LEFT JOIN watchlist w ON w.show_id = s.id
        WHERE s.tvmaze_id IS NOT NULL
          AND (w.show_id IS NOT NULL
            OR s.tvmaze_id IN (SELECT tvmaze_id FROM requests WHERE status IN ('open', 'obtained') AND tvmaze_id IS NOT NULL))
        ORDER BY s.id`,
    );
    if (!candidates.length) return { candidates: 0, fetched: 0, failed: 0, events: 0, since: null };

    // Fenster nach Abstand zum letzten erfolgreichen Lauf; zu alt -> alle Kandidaten neu laden
    const lastOk = readJsonMeta(db, 'job:tvmaze')?.lastOk ?? null;
    const gap = lastOk === null ? Infinity : t - lastOk;
    const since = gap < 20 * 3600 ? 'day' : gap < 6 * 86400 ? 'week' : gap < 29 * 86400 ? 'month' : null;
    const updates = since ? new Map((await sources.tvmaze.updates(since)).map((u) => [u.id, u.updated])) : null;

    const due = candidates.filter((c) => {
      if (c.fetched_at === null || !updates) return true;
      if (c.on_watchlist === 1 && c.baseline_done !== 1) return true;
      const upd = updates.get(c.tvmaze_id);
      return upd !== undefined && (c.tvmaze_updated === null || upd > c.tvmaze_updated);
    });
    const r = await fetchMany(due, t);
    return { candidates: candidates.length, since: since ?? 'all', ...r };
  }

  async function doAired(t) {
    ensureReleaseRule();
    const events = evaluateAired(db, { now: t, releaseHour, tz });
    await emit(events);
    return { events: events.length };
  }

  async function doDaily(t) {
    const out = { backup: null, cleanup: null };
    if (backupDir) out.backup = backupDatabase(db, backupDir, { now: new Date(t * 1000) }).file;
    out.cleanup = cleanupExpired(db, t);
    return out;
  }

  const runners = { refresh: doRefresh, plex: doPlex, tvmaze: doTvmaze, aired: doAired, daily: doDaily };
  const run = (name) => exclusive(() => runJob(name, runners[name]));

  function isDue(name, t) {
    const st = readJsonMeta(db, `job:${name}`);
    if (!st?.lastRun) return true;
    const failedLast = st.ok === false;
    const wait = failedLast ? Math.min(INTERVALS[name], RETRY_AFTER_ERROR) : INTERVALS[name];
    return t - st.lastRun >= wait - DUE_SLACK;
  }

  async function runDue() {
    if (pendingRefresh.size) await run('refresh');
    for (const name of ['plex', 'tvmaze', 'aired', 'daily']) {
      if (halted) break;
      if (isDue(name, now())) await run(name);
    }
  }

  function schedule(ms) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, ms);
    timer.unref?.();
  }

  async function tick() {
    timer = null;
    if (stopped) return;
    ticking = runDue().catch((err) => log.error('Job-Runde fehlgeschlagen', { error: err }));
    await ticking;
    ticking = null;
    if (!stopped) {
      schedule(wakeAgain ? 0 : tickMs);
      wakeAgain = false;
    }
  }

  function wake() {
    if (stopped) return;
    if (ticking) wakeAgain = true;
    else schedule(0);
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      halted = false;
      schedule(startDelayMs);
    },
    async stop() {
      stopped = true;
      halted = true;
      if (timer) clearTimeout(timer);
      timer = null;
      if (ticking) await ticking;
      await chain;
    },
    /** Serie bald neu laden (z. B. nach Hinzufuegen zur Watchlist: stille Grundaufnahme). */
    queueRefresh(showId) {
      pendingRefresh.add(showId);
      wake();
    },
    /** Ereignisse aus Routen (Anfragen) an den Hook weitergeben. */
    notify: (events) => emit(events),
    runRefresh: () => run('refresh'),
    runPlex: () => run('plex'),
    runTvmaze: () => run('tvmaze'),
    runAired: () => run('aired'),
    runDaily: () => run('daily'),
    runDue: () => runDue(),
    status: () => readStatus(db, config),
    get running() {
      return Boolean(ticking);
    },
  };
}
