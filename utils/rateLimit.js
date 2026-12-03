// Rate limiting (no extra packages). Everything is kept in memory, which is right for a
// single server such as one Render instance. Behind a proxy, server.js sets 'trust proxy' so
// req.ip is the visitor's real address, not the proxy's.
//
//  - createAttemptLimiter: counts FAILED attempts per key in a time window.
//  - loginProtection: wraps a login route. Blocks an address that keeps failing, on a given
//    account (8 failures / 15 min) or overall (100 failures / 15 min), answering 429.
//  - requestLimiter: a generous cap on ALL requests from one address (floods / scripts).

function createAttemptLimiter({ windowMs, max }) {
  const entries = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, e] of entries) if (e.resetAt <= now) entries.delete(key);
  }, 60 * 1000);
  if (cleanup.unref) cleanup.unref();

  return {
    // { blocked, retryAfterSec }
    check(key, now = Date.now()) {
      const e = entries.get(key);
      if (e && e.resetAt > now && e.count >= max) {
        return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((e.resetAt - now) / 1000)) };
      }
      return { blocked: false, retryAfterSec: 0 };
    },
    fail(key, now = Date.now()) {
      const e = entries.get(key);
      if (!e || e.resetAt <= now) entries.set(key, { count: 1, resetAt: now + windowMs });
      else e.count += 1;
    },
    reset(key) { entries.delete(key); },
    size() { return entries.size; }
  };
}

function tooMany(res, retryAfterSec, what) {
  res.set('Retry-After', String(retryAfterSec));
  const minutes = Math.max(1, Math.ceil(retryAfterSec / 60));
  return res.status(429).json({
    error: `Too many ${what}. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`,
    code: 'RATE_LIMIT',
    retry_after_seconds: retryAfterSec
  });
}

// identify(req) returns the account being tried (an email, an admission number...).
function loginProtection(identify, options = {}) {
  const windowMs = options.windowMs || 15 * 60 * 1000;
  const byAccount = createAttemptLimiter({ windowMs, max: options.maxPerAccount || 8 });
  const byAddress = createAttemptLimiter({ windowMs, max: options.maxPerAddress || 100 });

  return function (req, res, next) {
    const who = String(identify(req) || '').trim().toLowerCase().slice(0, 200);
    const accountKey = req.ip + '|' + who;
    const addressKey = req.ip;

    const blocked = [byAccount.check(accountKey), byAddress.check(addressKey)].find((c) => c.blocked);
    if (blocked) {
      console.warn(`[rate limit] login blocked for ${req.ip} (${who || 'no account'})`);
      return tooMany(res, blocked.retryAfterSec, 'failed login attempts');
    }

    res.on('finish', () => {
      if (res.statusCode === 200) {
        byAccount.reset(accountKey);
      } else if ([400, 401, 403, 404].includes(res.statusCode)) {
        byAccount.fail(accountKey);
        byAddress.fail(addressKey);
      }
    });
    next();
  };
}

// Counts every request from an address; blocks the address when it goes over `max` in the window.
function requestLimiter({ windowMs, max, what = 'requests' }) {
  const entries = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, e] of entries) if (e.resetAt <= now) entries.delete(key);
  }, 60 * 1000);
  if (cleanup.unref) cleanup.unref();

  return function (req, res, next) {
    const now = Date.now();
    const key = req.ip;
    let e = entries.get(key);
    if (!e || e.resetAt <= now) { e = { count: 0, resetAt: now + windowMs }; entries.set(key, e); }
    e.count += 1;
    if (e.count > max) return tooMany(res, Math.max(1, Math.ceil((e.resetAt - now) / 1000)), what);
    next();
  };
}

module.exports = { createAttemptLimiter, loginProtection, requestLimiter };
