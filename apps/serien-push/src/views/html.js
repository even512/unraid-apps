// HTML-Escaping und Tagged Template mit automatischem Escaping.

const ESCAPES = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
  '`': '&#96;',
});

/** Markiert HTML, das bereits sicher ist und nicht erneut escaped werden darf. */
export class SafeHtml {
  constructor(value) {
    this.value = value;
  }

  toString() {
    return this.value;
  }
}

/** Fremdtext fuer Text- und (gequotete) Attributkontexte escapen. */
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"'`]/g, (ch) => ESCAPES[ch]);
}

/** NUR fuer bereits sicheres HTML (eigene Konstanten, Ergebnis von html``). Nie mit Fremddaten. */
export function raw(value) {
  return new SafeHtml(String(value));
}

function renderValue(value) {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof SafeHtml) return value.toString();
  if (Array.isArray(value)) return value.map(renderValue).join('');
  return escapeHtml(value);
}

/** html`<p>${fremdtext}</p>`: alle Werte werden escaped, ausser SafeHtml und Listen daraus. */
export function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i += 1) {
    out += renderValue(values[i]) + strings[i + 1];
  }
  return new SafeHtml(out);
}
