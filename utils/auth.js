// Login tokens and permission checks for every role.
//
// Roles: 'developer', 'exam_officer', 'teacher' (also used by the form teacher pages),
// 'student'. A successful login returns a signed token. Every protected route takes the
// person, the role and the SCHOOL from the verified token and never from what the browser
// sends in the request, so one school can no longer read or change another school's data.
//
// A token is  base64url(JSON) + "." + HMAC-SHA256 signature. It holds the user id, the role,
// the school id, an expiry time and a password fingerprint (pv). It cannot be edited without
// the secret.
//
// On every request the middleware also checks (using a one-minute cache):
//   - the person still exists,
//   - the password has not been changed or reset since the token was issued (old sessions
//     stop working as soon as a password changes),
//   - the school is not suspended,
//   - a temporary password has been replaced (until then only /change-password works).
//
// REQUIRED in production: set AUTH_TOKEN_SECRET (a long random string), e.g.
//   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
// DEV_TOKEN_SECRET is still accepted for compatibility. If neither is set a random secret is
// made at start-up: everything works, but everyone is logged out whenever the server restarts.
const crypto = require('crypto');

const HOUR = 60 * 60 * 1000;
const TOKEN_LIFETIME_MS = {
  developer: 8 * HOUR,
  exam_officer: 8 * HOUR,
  teacher: 8 * HOUR,
  student: 3 * HOUR
};
const PRINCIPAL_CACHE_MS = 60 * 1000;

let secret = process.env.AUTH_TOKEN_SECRET || process.env.DEV_TOKEN_SECRET || '';
if (!secret) {
  secret = crypto.randomBytes(32).toString('hex');
  console.warn('[auth] AUTH_TOKEN_SECRET is not set. Using a temporary secret: everyone will be logged out whenever the server restarts. Set AUTH_TOKEN_SECRET in your environment.');
}

function sign(data) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

// Short fingerprint of a password hash. It goes into the token, so changing or resetting the
// password makes every older token stop working.
function passwordVersion(passwordHash) {
  return crypto.createHash('sha256').update(String(passwordHash || '')).digest('hex').slice(0, 12);
}

function createToken({ sub, role, sid = null, pv = null }, now = Date.now(), lifetimeMs) {
  const life = lifetimeMs || TOKEN_LIFETIME_MS[role];
  if (!life) throw new Error('Unknown role: ' + role);
  const payload = Buffer.from(JSON.stringify({ sub, role, sid, pv, exp: now + life })).toString('base64url');
  return payload + '.' + sign(payload);
}

// Returns the token's data for a valid, unexpired token, otherwise null.
function verifyToken(token, now = Date.now()) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, signature] = parts;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || typeof data.exp !== 'number' || data.exp <= now) return null;
    if (!Number.isInteger(data.sub) || !TOKEN_LIFETIME_MS[data.role]) return null;
    return data;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Who is behind a token right now (cached for a minute)
// ---------------------------------------------------------------------------
const SQL = {
  teacher: {
    full: `SELECT t.id, t.school_id, t.password_hash, t.must_change_password, s.status AS school_status
             FROM teachers t JOIN schools s ON s.id = t.school_id WHERE t.id = $1`,
    basic: `SELECT t.id, t.school_id, t.password_hash, false AS must_change_password, s.status AS school_status
             FROM teachers t JOIN schools s ON s.id = t.school_id WHERE t.id = $1`
  },
  exam_officer: {
    full: `SELECT o.id, o.school_id, o.password_hash, o.must_change_password, s.status AS school_status
             FROM exam_officers o JOIN schools s ON s.id = o.school_id WHERE o.id = $1`,
    basic: `SELECT o.id, o.school_id, o.password_hash, false AS must_change_password, s.status AS school_status
             FROM exam_officers o JOIN schools s ON s.id = o.school_id WHERE o.id = $1`
  },
  student: {
    full: `SELECT st.id, st.school_id, s.status AS school_status
             FROM students st JOIN schools s ON s.id = st.school_id WHERE st.id = $1`
  },
  developer: {
    full: `SELECT id, password_hash FROM developer_admins WHERE id = $1`
  }
};

let loader = async function loadFromDatabase(role, id) {
  const pool = require('../db/pool');           // loaded here so this file can be tested without a database
  const sql = SQL[role];
  try {
    const { rows } = await pool.query(sql.full, [id]);
    return rows[0] || null;
  } catch (err) {
    // 42703 = column does not exist: migration 003 (must_change_password) has not been run yet.
    if (err.code === '42703' && sql.basic) {
      console.warn('[auth] Run db/003_midterm_deadline_and_password_reset.sql (must_change_password column is missing).');
      const { rows } = await pool.query(sql.basic, [id]);
      return rows[0] || null;
    }
    throw err;
  }
};

const cache = new Map();

async function getPrincipal(role, id, now = Date.now()) {
  const key = role + ':' + id;
  const hit = cache.get(key);
  if (hit && now - hit.at < PRINCIPAL_CACHE_MS) return hit.value;
  const row = await loader(role, id);
  const value = row
    ? {
        id: row.id,
        school_id: row.school_id === undefined ? null : row.school_id,
        school_status: row.school_status,
        pv: row.password_hash === undefined ? null : passwordVersion(row.password_hash),
        must_change_password: row.must_change_password === true
      }
    : null;
  cache.set(key, { at: now, value });
  return value;
}

// Call after a password change or reset so the change takes effect immediately.
function invalidatePrincipal(role, id) {
  cache.delete(role + ':' + id);
}

// Call when a school is suspended or re-activated so its users are affected straight away.
function invalidateSchool(schoolId) {
  for (const [key, entry] of cache) {
    if (entry.value && entry.value.school_id === Number(schoolId)) cache.delete(key);
  }
}

// Express middleware: requireAuth('teacher'), requireAuth('exam_officer'), ...
function requireAuth(...roles) {
  return async function (req, res, next) {
    try {
      const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
      const token = match ? verifyToken(match[1].trim()) : null;
      if (!token) {
        return res.status(401).json({ error: 'Please log in again.', code: 'AUTH' });
      }
      if (!roles.includes(token.role)) {
        return res.status(403).json({ error: 'You do not have access to this.', code: 'FORBIDDEN' });
      }

      const who = await getPrincipal(token.role, token.sub);
      if (!who || (who.pv !== null && token.pv !== who.pv) || (token.role !== 'developer' && token.sid !== who.school_id)) {
        return res.status(401).json({ error: 'Your session has ended. Please log in again.', code: 'AUTH' });
      }
      if (token.role !== 'developer' && who.school_status !== 'active') {
        return res.status(403).json({ error: 'This school\'s subscription has been suspended.', code: 'SUSPENDED' });
      }
      if (who.must_change_password && !/\/change-password$/.test(req.path)) {
        return res.status(403).json({ error: 'Please choose a new password first.', code: 'MUST_CHANGE_PASSWORD' });
      }

      req.user = { id: who.id, role: token.role, school_id: who.school_id };
      next();
    } catch (err) {
      next(err);
    }
  };
}

// Constant-time string comparison (used for the one-time upgrade of an old plain-text password).
function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

module.exports = {
  createToken,
  verifyToken,
  passwordVersion,
  requireAuth,
  invalidatePrincipal,
  invalidateSchool,
  safeEqual,
  TOKEN_LIFETIME_MS,
  // for tests only
  _setLoaderForTests(fn) { loader = fn; cache.clear(); },
  _clearCacheForTests() { cache.clear(); }
};
