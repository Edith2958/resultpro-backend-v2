// PUBLIC route behind the QR code on a student ID card.
//
// It only answers "is this a real student of this school, and are they still active?".
// It reveals the minimum: first name + surname initial, class, status, photo, school name and
// logo. Never the admission number, the full surname, the PIN or any result.
//
// The QR holds a random card code (students.card_code), not the admission number, because
// admission numbers follow a pattern and could be counted through to collect names.
const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { createAttemptLimiter } = require('../utils/rateLimit');
const { getSchoolProfileOrBlank } = require('../utils/schoolInfo');

// An address that keeps asking for codes that do not exist is guessing: slow it down.
const misses = createAttemptLimiter({ windowMs: 15 * 60 * 1000, max: 30 });

const NOT_RECOGNISED = { valid: false, error: 'This card is not recognised.' };

router.get('/', async (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');

  const gate = misses.check(req.ip);
  if (gate.blocked) {
    res.set('Retry-After', String(gate.retryAfterSec));
    return res.status(429).json({ valid: false, error: 'Too many unrecognised cards. Please wait a few minutes and try again.', code: 'RATE_LIMIT' });
  }

  const code = String(req.query.c || '').trim().toUpperCase();
  if (!/^[A-F0-9]{16}$/.test(code)) {
    misses.fail(req.ip);
    return res.status(404).json(NOT_RECOGNISED);
  }

  try {
    const { rows } = await pool.query(
      'SELECT first_name, surname, class, photo_url, status, school_id FROM students WHERE card_code = $1',
      [code]
    );
    if (rows.length === 0) {
      misses.fail(req.ip);
      return res.status(404).json(NOT_RECOGNISED);
    }
    const s = rows[0];
    const school = await getSchoolProfileOrBlank(pool, s.school_id);
    const initial = String(s.surname || '').trim().charAt(0).toUpperCase();

    res.json({
      valid: true,
      student: {
        name: initial ? `${String(s.first_name).trim()} ${initial}.` : String(s.first_name).trim(),
        class: s.class,
        status: s.status,
        photo_url: s.photo_url || null
      },
      school: { name: school.school_name, logo_url: school.logo_url || null },
      checked_at: new Date().toISOString()
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ valid: false, error: 'Could not check this card right now. Please try again.' });
  }
});

module.exports = router;
