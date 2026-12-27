// Zustellung der Ereignisse als Push: Texte, Warteschlange je Ereignis und Geraet (push_deliveries),
// Wiederholung mit wachsendem Abstand, Aufraeumen ungueltiger Abos. Es laeuft immer nur ein Durchgang.
import { pendingPush, recipientsOf, markPushed } from './events.js';
import { log } from './log.js';

export const DELIVERY = Object.freeze({
  maxAttempts: 12,
  maxAgeSeconds: 86400, // danach gilt ein Ereignis als erledigt (im Feed steht es weiterhin)
  baseDelaySeconds: 60,
  maxDelaySeconds: 4 * 3600,
  devicePauseSeconds: 60, // Geraet nach einem voruebergehenden Fehler mindestens so lange in Ruhe lassen
  maxFailures: 10, // endgueltige Ablehnungen in Folge, danach wird das Abo geloescht
});
const BATCH = 1000;
const ERROR_PAUSE_MS = 60_000;
const MAX_TIMER_MS = 3600_000;
const TITLE_BYTES = 200;
const BODY_BYTES = 600;

const nowSec = () => Math.floor(Date.now() / 1000);

// ---------------------------------------------------------------- Texte

/** Steuerzeichen entfernen und UTF-8-sicher auf `maxBytes` kuerzen (mit Auslassungszeichen). */
export function clip(value, maxBytes) {
  const text = String(value ?? '').toWellFormed().replace(/[\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim();
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let out = '';
  let size = 3; // Auslassungszeichen
  for (const ch of text) {
    size += Buffer.byteLength(ch);
    if (size > maxBytes) break;
    out += ch;
  }
  return `${out.trimEnd()}…`;
}

/** Titel je Ereignisart; `body` ist beim Erkennen schon fertig deutsch formuliert. */
function titleOf(ev) {
  const show = ev.show?.title;
  if (show && ev.kind === 'episode_aired') return `${show} – ${ev.data.episodes?.length > 1 ? 'neue Folgen' : 'neue Folge'}`;
  if (show && ev.kind === 'season_announced') return `${show} – Staffel ${ev.data.season} angekündigt`;
  if (show && ev.kind === 'premiere_date') return `${show} – Starttermin Staffel ${ev.data.season}`;
  return ev.title;
}

/** JSON-Nutzlast {title, body, url, tag, ts}. Durch die Kuerzung immer weit unter der Push-Grenze. */
function buildPayload({ title, body, url, tag, ts }) {
  return JSON.stringify({ title: clip(title, TITLE_BYTES), body: clip(body, BODY_BYTES), url, tag, ts });
}

export function eventPayload(ev) {
  return buildPayload({
    title: titleOf(ev),
    body: ev.body,
    url: ev.requestId === null ? '/' : '/anfragen',
    tag: `ereignis-${ev.id}`, // gleicher Tag ersetzt: auch eine doppelte Annahme zeigt nur eine Meldung
    ts: ev.eventAt ?? ev.createdAt,
  });
}

// ---------------------------------------------------------------- Zustellung

/** @param {{db: object, sender: {send: Function}, now?: () => number}} deps */
export function createDelivery({ db, sender, now = nowSec }) {
  let stopped = false;
  let running = null;
  let timer = null;

  /** An ein Abo senden und den Zustand des Abos fortschreiben. Geloggt wird nie der Endpunkt. */
  async function sendTo(sub, payload, options) {
    const r = await sender.send(sub, payload, options);
    const t = now();
    // id + endpoint: die ID koennte inzwischen neu vergeben sein
    if (r.outcome === 'ok') {
      db.run(
        'UPDATE push_subscriptions SET last_success_at = ?, failures = 0, paused_until = 0 WHERE id = ? AND endpoint = ?',
        t, sub.id, sub.endpoint,
      );
      return r;
    }
    log.warn('Push nicht zugestellt', { subscriptionId: sub.id, outcome: r.outcome, status: r.status, reason: r.reason });
    if (r.outcome === 'gone') {
      db.run('DELETE FROM push_subscriptions WHERE id = ? AND endpoint = ?', sub.id, sub.endpoint);
      return r;
    }
    if (r.outcome === 'retry') {
      // Voruebergehendes zaehlt nicht: ein Netzausfall darf keine Abos kosten
      const pause = Math.min(Math.max(r.retryAfter ?? 0, DELIVERY.devicePauseSeconds), DELIVERY.maxAgeSeconds);
      db.run('UPDATE push_subscriptions SET paused_until = ? WHERE id = ? AND endpoint = ?', t + pause, sub.id, sub.endpoint);
      return r;
    }
    const failures = db.get(
      'UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ? AND endpoint = ? RETURNING failures',
      sub.id, sub.endpoint,
    )?.failures ?? 0;
    if (failures >= DELIVERY.maxFailures) {
      db.run('DELETE FROM push_subscriptions WHERE id = ? AND endpoint = ?', sub.id, sub.endpoint);
      log.warn('Push-Abo nach wiederholter Ablehnung geloescht', { subscriptionId: sub.id, failures });
    }
    return r;
  }

  /** Offene Ereignisse auf Geraete verteilen; zu alte und vollstaendig bearbeitete abschliessen. */
  function prepare() {
    const t = now();
    return db.transaction((d) => {
      const open = new Map();
      const done = [];
      for (const ev of pendingPush(d, BATCH)) {
        const expired = t - ev.createdAt > DELIVERY.maxAgeSeconds;
        if (!expired) {
          for (const userId of recipientsOf(d, ev)) {
            // Geraete, die sich erst nach dem Ereignis angemeldet haben, bekommen nichts Altes
            d.run(
              `INSERT OR IGNORE INTO push_deliveries (event_id, subscription_id)
               SELECT ?, id FROM push_subscriptions WHERE user_id = ? AND created_at <= ?`,
              ev.id, userId, ev.createdAt,
            );
          }
        }
        const waiting = d.get("SELECT COUNT(*) AS n FROM push_deliveries WHERE event_id = ? AND status = 'pending'", ev.id).n;
        if (expired && waiting) log.warn('Push aufgegeben (zu alt)', { eventId: ev.id, devices: waiting });
        if (expired || !waiting) done.push(ev.id);
        else open.set(ev.id, eventPayload(ev));
      }
      markPushed(d, done, t);
      for (const id of done) d.run('DELETE FROM push_deliveries WHERE event_id = ?', id);
      return open;
    });
  }

  /** Naechste faellige Meldung eines Geraets (aelteste zuerst). */
  function nextDue(subscriptionId) {
    const t = now();
    return db.get(
      `SELECT p.event_id, p.attempts, s.id, s.endpoint, s.p256dh, s.auth
         FROM push_deliveries p
         JOIN push_subscriptions s ON s.id = p.subscription_id
         JOIN users u ON u.id = s.user_id AND u.disabled = 0
        WHERE p.subscription_id = ? AND p.status = 'pending' AND p.next_attempt_at <= ? AND s.paused_until <= ?
        ORDER BY p.event_id LIMIT 1`,
      subscriptionId, t, t,
    );
  }

  function settle(row, outcome) {
    const attempts = row.attempts + 1;
    let status = outcome === 'ok' ? 'sent' : 'failed';
    let next = 0;
    if (outcome === 'retry' && attempts < DELIVERY.maxAttempts) {
      status = 'pending';
      next = now() + Math.min(DELIVERY.baseDelaySeconds * 2 ** (attempts - 1), DELIVERY.maxDelaySeconds);
    }
    db.run(
      'UPDATE push_deliveries SET status = ?, attempts = ?, next_attempt_at = ? WHERE event_id = ? AND subscription_id = ?',
      status, attempts, next, row.event_id, row.id,
    );
  }

  /** Alles Faellige eines Geraets nacheinander; Zustand vor jedem Senden frisch lesen. */
  async function drainDevice(subscriptionId, payloads) {
    while (!stopped) {
      const row = nextDue(subscriptionId);
      if (!row) return;
      const { outcome } = await sendTo(row, payloads.get(row.event_id));
      settle(row, outcome);
    }
  }

  async function runAll() {
    while (!stopped) {
      const payloads = prepare();
      const devices = db.all("SELECT DISTINCT subscription_id AS id FROM push_deliveries WHERE status = 'pending'")
        .map((r) => r.id).filter((id) => nextDue(id));
      if (!devices.length) return;
      // Geraete unabhaengig voneinander: ein langsames oder defektes haelt die anderen nicht auf
      const results = await Promise.allSettled(devices.map((id) => drainDevice(id, payloads)));
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    }
  }

  function schedule(ms) {
    if (timer) clearTimeout(timer);
    timer = null;
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      kick();
    }, Math.min(Math.max(ms, 1000), MAX_TIMER_MS));
    timer.unref();
  }

  function scheduleNext() {
    const { at } = db.get(
      `SELECT MIN(MAX(p.next_attempt_at, s.paused_until)) AS at
         FROM push_deliveries p
         JOIN push_subscriptions s ON s.id = p.subscription_id
         JOIN users u ON u.id = s.user_id AND u.disabled = 0
        WHERE p.status = 'pending'`,
    );
    if (at !== null) schedule((at - now()) * 1000);
  }

  /** Durchgang anstossen. Laeuft schon einer, nimmt dieser neue Ereignisse mit. Wirft nie. */
  function kick() {
    if (stopped) return Promise.resolve();
    running ??= (async () => {
      try {
        await runAll();
        scheduleNext();
      } catch (err) {
        log.error('Push-Zustellung fehlgeschlagen', { error: err });
        schedule(ERROR_PAUSE_MS);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  return {
    kick,
    /** Testnachricht an alle Geraete eines Kontos (ohne Warteschlange). */
    async sendTest(userId) {
      const subs = db.all('SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?', userId);
      const payload = buildPayload({
        title: 'Serien-Push', body: 'Benachrichtigungen funktionieren auf diesem Gerät.', url: '/', tag: 'test', ts: now(),
      });
      const results = await Promise.all(subs.map((s) => sendTo(s, payload, { ttl: 300, topic: 'test' })));
      const count = (...outcomes) => results.filter((r) => outcomes.includes(r.outcome)).length;
      return { devices: subs.length, sent: count('ok'), removed: count('gone'), failed: count('retry', 'failed') };
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await running;
    },
  };
}
