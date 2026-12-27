// Kleiner Router: Methode + Pfad mit :parametern, HEAD faellt auf GET zurueck.
import { HttpError } from './util.js';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

function compile(pattern) {
  if (typeof pattern !== 'string' || !pattern.startsWith('/')) {
    throw new Error(`Ungueltiges Routenmuster: ${pattern}`);
  }
  const parts = pattern === '/' ? [] : pattern.slice(1).split('/');
  const segments = parts.map((p) => {
    if (p.startsWith(':')) {
      const name = p.slice(1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Ungueltiger Parametername: ${p}`);
      return { param: name };
    }
    if (!p || /[:*?]/.test(p)) throw new Error(`Ungueltiges Segment in ${pattern}`);
    return { literal: p };
  });
  return segments;
}

function decodeSegment(segment) {
  let value;
  try {
    value = decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'Pfad ungueltig codiert');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new HttpError(400, 'Steuerzeichen im Pfad');
  return value;
}

export class Router {
  #routes = [];

  add(method, pattern, handler) {
    const m = String(method).toUpperCase();
    if (!METHODS.includes(m)) throw new Error(`Methode nicht unterstuetzt: ${method}`);
    if (typeof handler !== 'function') throw new Error('Handler fehlt');
    this.#routes.push({ method: m, segments: compile(pattern), handler, pattern });
    return this;
  }

  get(pattern, handler) {
    return this.add('GET', pattern, handler);
  }

  post(pattern, handler) {
    return this.add('POST', pattern, handler);
  }

  /**
   * @returns {{handler: Function, params: object} | {allowed: string[]} | null}
   * `allowed` heisst: Pfad existiert, aber nicht mit dieser Methode (-> 405).
   */
  match(method, pathname) {
    if (!pathname.startsWith('/')) return null;
    const parts = pathname === '/' ? [] : pathname.slice(1).split('/');
    const allowed = new Set();
    let found = null;
    const wanted = method === 'HEAD' ? 'GET' : method;

    for (const route of this.#routes) {
      if (route.segments.length !== parts.length) continue;
      const params = Object.create(null);
      let ok = true;
      for (let i = 0; i < parts.length; i += 1) {
        const seg = route.segments[i];
        if (seg.literal !== undefined) {
          if (seg.literal !== parts[i]) {
            ok = false;
            break;
          }
        } else {
          if (!parts[i]) {
            ok = false;
            break;
          }
          params[seg.param] = decodeSegment(parts[i]);
        }
      }
      if (!ok) continue;
      allowed.add(route.method);
      if (route.method === wanted && !found) found = { handler: route.handler, params };
    }
    if (found) return found;
    if (allowed.size) {
      if (allowed.has('GET')) allowed.add('HEAD');
      return { allowed: [...allowed] };
    }
    return null;
  }
}
