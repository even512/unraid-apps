// Schlichtes Logging, eine JSON-Zeile je Eintrag. Nur eigene, feste Meldungen: nie Fehlertexte von aussen,
// nie Ausgaben der Kindprozesse. Registrierte Secrets werden zusaetzlich geschwaerzt.
const secrets = new Set();
let sink = null;

export function registerSecrets(...list) {
  for (const s of list) if (typeof s === 'string' && s.length >= 4) secrets.add(s);
}

/** Test-Hook: Zeilen an eine Funktion statt auf die Konsole (null = Konsole). */
export function setLogSink(fn) {
  sink = fn;
}

function redact(text) {
  let out = text;
  for (const s of secrets) out = out.split(s).join('***');
  return out;
}

/** Nur kurze Codes (ENOENT, MFA_ERROR, ...) ins Log, nie freie Fehlertexte. */
export function errorCode(err) {
  const code = err?.code ?? err?.cause?.code ?? err?.name;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(code) ? code : 'UNKNOWN';
}

function write(level, msg, fields = {}) {
  const line = JSON.stringify(
    { t: new Date().toISOString(), level, msg, ...fields },
    (_k, v) => (typeof v === 'string' ? redact(v) : v),
  );
  if (sink) sink(line, level);
  else if (level === 'info') console.log(line);
  else console.error(line);
}

export const log = {
  info: (msg, fields) => write('info', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  error: (msg, fields) => write('error', msg, fields),
};
