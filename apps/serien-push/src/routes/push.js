// Push-Abos: oeffentlicher Schluessel, an-/abmelden, Testnachricht. Alles nur angemeldet, POST mit CSRF.
// Endpunkte sind geheim: sie werden weder geloggt noch ausgegeben.
import { requireUser, requireCsrf } from '../auth.js';
import { UserError } from '../users.js';
import { HttpError, jsonResponse } from '../http/util.js';
import { parseEndpoint, validSubscriptionKeys } from '../webpush.js';
import { hitRateLimit, rateKey } from '../throttle.js';
import { fail } from './api.js';

export const MAX_SUBSCRIPTIONS = 10;
export const PUSH_RATE_LIMITS = Object.freeze({
  subscribe: { limit: 30, window: 600 },
  test: { limit: 5, window: 600 },
});

const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * Abo speichern (Upsert). Meldet sich auf demselben Geraet ein anderes Konto an, geht das Abo auf dieses
 * ueber; offene Meldungen des bisherigen Kontos verfallen dabei (neue Zeile, Cascade).
 * `sessionHash`: anlegende Session, fuer das Entfernen bei Logout und Passwortwechsel.
 * @returns {boolean} true = neu angelegt oder uebernommen
 */
export function saveSubscription(db, userId, { endpoint, p256dh, auth, userAgent = '', sessionHash = null }, now = nowSec()) {
  return db.transaction((d) => {
    // Session kann geendet haben, waehrend der Anfragekoerper noch gelesen wurde
    if (sessionHash !== null && !d.get('SELECT 1 FROM sessions WHERE id_hash = ? AND user_id = ?', sessionHash, userId)) {
      throw new HttpError(401, 'Sitzung beendet');
    }
    const prev = d.get('SELECT id, user_id, p256dh, auth FROM push_subscriptions WHERE endpoint = ?', endpoint);
    if (prev?.user_id === userId) {
      d.run(
        'UPDATE push_subscriptions SET p256dh = ?, auth = ?, user_agent = ?, session_hash = ? WHERE id = ?',
        p256dh, auth, userAgent, sessionHash, prev.id,
      );
      return false;
    }
    if (prev && (prev.p256dh !== p256dh || prev.auth !== auth)) {
      // Nur das Geraet selbst kennt die Schluessel; die Adresse allein genuegt nicht zur Uebernahme
      throw new UserError('CONFLICT', 'Dieses Gerät konnte nicht übernommen werden. Bitte aktiviere Benachrichtigungen im Browser neu.');
    }
    if (d.get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', userId).n >= MAX_SUBSCRIPTIONS) {
      throw new UserError('TOO_MANY', `Es sind schon ${MAX_SUBSCRIPTIONS} Geräte angemeldet. Bitte melde zuerst ein anderes Gerät ab.`);
    }
    if (prev) d.run('DELETE FROM push_subscriptions WHERE id = ?', prev.id);
    d.run(
      'INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, session_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      userId, endpoint, p256dh, auth, userAgent, sessionHash, now,
    );
    return true;
  });
}

/**
 * @param {object} router
 * @param {{config: object, db: object, push?: {publicKey: string, delivery: object}|null}} deps push = null: Push ist aus
 */
export function registerPushRoutes(router, { config, db, push = null }) {
  function requirePush() {
    if (!push) throw new UserError('UNAVAILABLE', 'Benachrichtigungen sind gerade nicht verfügbar. Details stehen im Server-Log.');
  }

  function limit(kind, userId) {
    const { limit: max, window } = PUSH_RATE_LIMITS[kind];
    const wait = hitRateLimit(db, rateKey(`push-${kind}`, userId), max, window, nowSec());
    if (wait > 0) {
      throw new UserError('RATE_LIMITED', `Zu viele Versuche. Bitte warte ${wait} Sekunden.`, { retryAfter: wait });
    }
  }

  function endpointOf(body) {
    const url = parseEndpoint(body.endpoint, config);
    if (!url) throw new UserError('INVALID', 'Dieser Push-Dienst wird nicht unterstützt.');
    return url.href;
  }

  router.get('/api/push/schluessel', (ctx) => {
    const { user } = requireUser(ctx);
    return jsonResponse({
      available: Boolean(push),
      publicKey: push?.publicKey ?? null,
      devices: db.get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', user.id).n,
    });
  });

  // Nimmt auch die Form von PushSubscription.toJSON() an: {endpoint, keys: {p256dh, auth}}
  router.post('/api/push/abo', async (ctx) => {
    const { user, session, body } = await requireCsrf(ctx);
    try {
      requirePush();
      limit('subscribe', user.id);
      const endpoint = endpointOf(body);
      const p256dh = body.p256dh ?? body.keys?.p256dh;
      const auth = body.auth ?? body.keys?.auth;
      if (!validSubscriptionKeys(p256dh, auth)) throw new UserError('INVALID', 'Die Anmeldung des Geräts ist ungültig.');
      const added = saveSubscription(db, user.id, {
        endpoint, p256dh, auth, userAgent: String(ctx.req.headers['user-agent'] ?? '').slice(0, 200),
        sessionHash: session.idHash,
      });
      return jsonResponse({ ok: true, added }, added ? 201 : 200);
    } catch (err) {
      return fail(err);
    }
  });

  // Geht auch bei ausgeschaltetem Push; unbekannte und fremde Abos ergeben gleichermassen removed: false
  router.post('/api/push/abo/entfernen', async (ctx) => {
    const { user, body } = await requireCsrf(ctx);
    try {
      const { changes } = db.run('DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?', endpointOf(body), user.id);
      return jsonResponse({ ok: true, removed: changes > 0 });
    } catch (err) {
      return fail(err);
    }
  });

  router.post('/api/push/test', async (ctx) => {
    const { user } = await requireCsrf(ctx);
    try {
      requirePush();
      limit('test', user.id);
      const r = await push.delivery.sendTest(user.id);
      if (!r.devices) throw new UserError('NO_DEVICE', 'Auf keinem deiner Geräte sind Benachrichtigungen aktiviert.');
      return jsonResponse({ ok: r.sent > 0, ...r });
    } catch (err) {
      return fail(err);
    }
  });
}
