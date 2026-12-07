// Small security helpers used by server.js (kept here so they can be tested on their own).

// Headers that make browsers safer. (No Content-Security-Policy yet: the pages use inline
// scripts everywhere, so a strict policy would break them. That needs the scripts moved out first.)
function securityHeaders(req, res, next) {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');                      // no other website may embed these pages
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=15552000'); // HTTPS only, 6 months
  next();
}

// API answers (results, student lists, tokens...) must never be stored by a browser or a shared cache.
function apiNoStore(req, res, next) {
  res.set('Cache-Control', 'no-store');
  next();
}

function notFoundApi(req, res) {
  res.status(404).json({ error: 'Not found' });
}

// Last line of defence: anything a route did not handle becomes a clean JSON error, not a stack trace.
function errorHandler(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request was not valid JSON.' });
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'The request is too large.' });
  console.error('[unhandled error]', req.method, req.originalUrl, err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

// CORS_ORIGINS="https://a.example,https://b.example" -> allowed list. Empty = same-origin only.
function corsOrigins(value) {
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// The web address to put inside printed QR codes. Set PUBLIC_BASE_URL (for example
// https://yourdomain.com) so printed cards keep working; otherwise the address the request came to is used.
function publicBaseUrl(req, env = process.env) {
  const configured = String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\/[^\s]+$/i.test(configured)) return configured;
  return `${req.protocol}://${req.get('host')}`;
}

module.exports = { securityHeaders, apiNoStore, notFoundApi, errorHandler, corsOrigins, publicBaseUrl };
