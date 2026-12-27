// Sicherheits-Header fuer jede Antwort.
export const CSP = [
  "default-src 'self'",
  "img-src 'self' https://static.tvmaze.com https://image.tmdb.org data:",
  "script-src 'self'",
  "style-src 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

/** Setzt die festen Header; dynamische Antworten sind standardmaessig no-store. */
export function applySecurityHeaders(res, { proto = 'http' } = {}) {
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (proto === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
}
