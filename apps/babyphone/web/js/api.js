// Anfragen an den Server. Jeder Fehler wird zu einem ApiError mit bekanntem Code.
export class ApiError extends Error {
  constructor(code, retryAfter = null) {
    super(code);
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

async function request(path, options = {}, wait = 15000) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), wait);
  try {
    let response;
    try {
      response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal: abort.signal, ...options });
    } catch {
      throw new ApiError('server_unreachable');
    }
    const text = await response.text().catch(() => '');
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { /* keine lesbare Antwort */ }
    if (response.ok) return body;
    throw new ApiError(typeof body?.error === 'string' ? body.error : response.status === 401 ? 'not_logged_in' : 'unknown', body?.retryAfter);
  } finally {
    clearTimeout(timer);
  }
}

const post = (path, body, wait) => request(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body ?? {}),
}, wait);

export const api = {
  session: () => request('/api/session', {}, 6000),
  login: (password) => post('/api/login', { password }),
  status: () => request('/api/status', {}, 8000),
  cameraLogin: (email, password, country) => post('/api/camera/login', { email, password, country }, 45000),
  cameraCode: (code) => post('/api/camera/code', { code }, 60000),
  cameraRestart: () => post('/api/camera/restart'),
  tracks: () => request('/api/music/tracks'),
  music: (change) => post('/api/music', change, 20000),
};
