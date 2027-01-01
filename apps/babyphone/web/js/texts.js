// Texte und Zahlen für die Anzeige.
const ERRORS = {
  wrong_password: 'Das Passwort stimmt nicht.',
  wrong_credentials: 'E-Mail oder Passwort stimmt nicht. Nimm die Daten aus der App „Baby Monitor+“ und prüfe das Land.',
  wrong_code: 'Der Code stimmt nicht. Schau noch einmal in die neueste E-Mail.',
  code_expired: 'Der Code ist abgelaufen. Fordere einen neuen an.',
  no_camera: 'In diesem Konto ist keine Kamera. Nimm das Konto, mit dem die App die Kamera zeigt.',
  cloud_unreachable: 'Die Philips-Cloud antwortet nicht. Prüfe das Internet und versuch es gleich noch einmal.',
  invalid_input: 'Da fehlt etwas oder es ist falsch geschrieben. Prüfe deine Eingabe.',
  unknown_track: 'Diesen Titel kennt die Kamera nicht mehr. Lade die Seite neu.',
  not_connected: 'Die Kamera ist nicht verbunden.',
  not_logged_in: 'Du bist abgemeldet. Melde dich neu an.',
  too_many_viewers: 'Es schauen schon zu viele Geräte zu. Beende das Babyphone auf einem anderen Gerät.',
  not_ready: 'Der Server ist noch nicht so weit. Warte einen Moment und versuch es noch einmal.',
  bad_origin: 'Der Server lehnt diese Adresse ab. Öffne die Seite direkt über die Adresse des Babyphone-Servers.',
  server_unreachable: 'Der Babyphone-Server antwortet nicht. Prüfe WLAN und Server.',
};

export function errorText(error) {
  if (error?.code === 'too_many_attempts') {
    const wait = Number(error.retryAfter);
    return `Zu viele Versuche. Warte ${wait > 0 ? spanText(wait) : 'ein paar Minuten'} und versuch es dann noch einmal.`;
  }
  return ERRORS[error?.code] ?? 'Das hat nicht geklappt. Versuch es gleich noch einmal.';
}

export function spanText(seconds) {
  const whole = Math.max(1, Math.round(seconds));
  if (whole < 60) return `${whole} ${whole === 1 ? 'Sekunde' : 'Sekunden'}`;
  const minutes = Math.ceil(whole / 60);
  return `${minutes} ${minutes === 1 ? 'Minute' : 'Minuten'}`;
}

export function clockSpan(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  const pad = (value) => String(value).padStart(2, '0');
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor(whole / 60) % 60;
  return hours ? `${hours}:${pad(minutes)}:${pad(whole % 60)}` : `${minutes}:${pad(whole % 60)}`;
}

export function temperatureText(value) {
  return Number.isFinite(value) ? value.toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '–';
}

export function climateView(climate, serverAlive, now) {
  const text = temperatureText(climate?.temperature);
  if (text === '–') return { text, stale: true, note: 'Temperatur fehlt' };
  if (!climate.stale && serverAlive) return { text, stale: false, note: 'im Kinderzimmer' };
  const age = Number.isFinite(climate.updatedAt) ? (now - climate.updatedAt) / 1000 : NaN;
  return { text, stale: true, note: age >= 60 ? `Alter Wert, vor ${age >= 7200 ? `${Math.floor(age / 3600)} Stunden` : spanText(age)}` : 'Alter Wert' };
}

const PASSWORD_PROBLEMS = {
  too_short: ['Passwort zu kurz', 'Das Seitenpasswort braucht mindestens 8 Zeichen. Trage in BABYPHONE_PASSWORD ein längeres ein und starte den Container neu.'],
  too_long: ['Passwort zu lang', 'Trage in BABYPHONE_PASSWORD ein kürzeres Seitenpasswort ein und starte den Container neu.'],
};

export function setupText(problem) {
  const [title, text] = Object.hasOwn(PASSWORD_PROBLEMS, problem ?? '') ? PASSWORD_PROBLEMS[problem]
    : ['Passwort fehlt noch', 'Der Server hat kein Seitenpasswort. Trage im Container die Einstellung BABYPHONE_PASSWORD ein und starte ihn neu.'];
  return { title, text };
}

export function viewersFull(viewers) {
  return Number.isFinite(viewers?.count) && viewers.max > 0 && viewers.count >= viewers.max;
}

// watch: OutageWatch, server: { alive, loggedOut, camera, viewers }
export function outageText(watch, server) {
  if (server.loggedOut) return { title: 'Abgemeldet', text: 'Der Server nimmt dieses Gerät nicht mehr an. Gib das Passwort der Seite neu ein.' };
  if (watch.unsteady && !watch.missing.length) return { title: 'Bild und Ton stocken', text: 'Zuletzt fehlte zu viel oder es kam zu langsam an. Prüfe das WLAN an diesem Gerät und an der Kamera.' };
  const title = watch.pictureMissing && watch.audioMissing ? 'Kein Bild und kein Ton'
    : watch.pictureMissing ? 'Kein Bild' : watch.audioMissing ? 'Kein Ton' : 'Verbindung kommt zurück';
  const only = (sign) => watch.missing.length === 1 && watch.missing[0] === sign;
  if (!watch.missing.length) return { title, text: 'Bild und Ton laufen wieder an. Die Meldung verschwindet gleich.' };
  if (only('audioClock')) return { title, text: 'Dieses Gerät gibt keinen Ton aus. Tippe auf den Bildschirm und prüfe den Lautsprecher.' };
  if (only('audioTrack')) return { title, text: 'Die Kamera schickt nur das Bild. Das Babyphone verbindet sich weiter neu.' };
  if (!server.alive) return { title, text: 'Der Babyphone-Server antwortet nicht. Prüfe WLAN und Server.' };
  if (only('lag')) return { title: 'Bild und Ton hängen hinterher', text: 'Du siehst und hörst nicht, was gerade passiert. Prüfe das WLAN an diesem Gerät.' };
  if (watch.missing.includes('data') && viewersFull(server.viewers)) return { title, text: ERRORS.too_many_viewers };
  const state = server.camera?.state;
  if (state === 'login_expired') return { title, text: 'Die Anmeldung bei Philips ist abgelaufen. Melde die Kamera neu an.' };
  if (state === 'not_connected') return { title, text: 'Die Kamera ist nicht mehr verbunden. Melde sie neu an.' };
  return { title, text: 'Von der Kamera kommt nichts an. Prüfe ihren Strom und ihr WLAN. Das Babyphone verbindet sich weiter neu.' };
}
