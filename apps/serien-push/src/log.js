// Schlichtes Logging (eine JSON-Zeile je Eintrag). Registrierte Secrets werden geschwaerzt.
const secrets = new Set();
let sink = null;

/** Secrets zusaetzlich registrieren (additiv); ihr Text wird in jeder Logzeile durch *** ersetzt. */
export function registerSecrets(list) {
  for (const s of list ?? []) {
    if (typeof s === 'string' && s.length >= 4) secrets.add(s);
  }
}

/** Test-Hook: alle registrierten Secrets vergessen. */
export function clearSecrets() {
  secrets.clear();
}

/** Test-Hook: Zeilen an eine Funktion statt auf die Konsole schicken (null = Konsole). */
export function setLogSink(fn) {
  sink = fn;
}

function redact(text) {
  let out = text;
  for (const s of secrets) {
    // Rohwert und JSON-escapte Form (Anfuehrungszeichen, Backslash, Steuerzeichen, Umlaute bleiben)
    const escaped = JSON.stringify(s).slice(1, -1);
    out = out.split(s).join('***');
    if (escaped !== s) out = out.split(escaped).join('***');
  }
  return out;
}

function plain(value) {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, code: value.code, stack: value.stack };
  }
  return value;
}

function write(level, msg, fields) {
  const entry = { t: new Date().toISOString(), level, msg };
  for (const [k, v] of Object.entries(fields ?? {})) entry[k] = plain(v);
  // Erst die Rohwerte im Objekt schwaerzen (Zeichenketten), dann die JSON-Zeile nochmals
  const line = redact(JSON.stringify(entry, (_k, v) => (typeof v === 'string' ? redact(v) : v)));
  if (sink) sink(line, level);
  else if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
}

export const log = {
  info: (msg, fields) => write('info', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  error: (msg, fields) => write('error', msg, fields),
};
