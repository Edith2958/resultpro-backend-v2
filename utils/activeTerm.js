// Single source of truth for a school's CURRENT term and session.
// Every route that needs "the current term/session" must call
// getActiveTermSession(db, schoolId) so it always reads the right school's row.

const TERMS = ['First Term', 'Second Term', 'Third Term'];

// Only used when a school has not set its term/session yet. Based on the usual
// Nigerian school calendar (Sep-Dec, Jan-Apr, May-Aug) instead of a hardcoded year,
// so it does not silently go stale. Callers can check `configured` to tell.
function fallbackTermSession(now = new Date()) {
  const m = now.getMonth() + 1;
  const y = now.getFullYear();
  if (m >= 9) return { term: 'First Term', session: `${y}/${y + 1}` };
  if (m <= 4) return { term: 'Second Term', session: `${y - 1}/${y}` };
  return { term: 'Third Term', session: `${y - 1}/${y}` };
}

// "2026/2027" (also accepts "2026-2027" or "2026 / 2027"). Returns null if invalid.
function normalizeSession(input) {
  const s = String(input == null ? '' : input).trim().replace(/\s+/g, '').replace(/[-\u2013\u2014\\]/g, '/');
  const m = /^(\d{4})\/(\d{4})$/.exec(s);
  if (!m || Number(m[2]) !== Number(m[1]) + 1) return null;
  return s;
}

// Case-insensitive match to one of the three allowed terms. Returns null if invalid.
function normalizeTerm(input) {
  const t = String(input == null ? '' : input).trim().toLowerCase();
  return TERMS.find((x) => x.toLowerCase() === t) || null;
}

// db can be the pool or a transaction client. Always returns { term, session, configured }.
async function getActiveTermSession(db, schoolId) {
  const id = parseInt(schoolId, 10);
  if (Number.isInteger(id)) {
    const { rows } = await db.query(
      'SELECT current_term, current_session FROM school_settings WHERE school_id = $1 ORDER BY id DESC LIMIT 1',
      [id]
    );
    const r = rows[0];
    if (r && r.current_term && r.current_session) {
      return { term: r.current_term, session: r.current_session, configured: true };
    }
  }
  return { ...fallbackTermSession(), configured: false };
}

module.exports = { TERMS, fallbackTermSession, normalizeSession, normalizeTerm, getActiveTermSession };
