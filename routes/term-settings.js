const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth } = require('../utils/auth');

function toTimestampOrNull(val, fieldName) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const d = new Date(val);
  if (isNaN(d.getTime())) throw new Error(`${fieldName} is not a valid date`);
  return d.toISOString();
}

router.get('/', async (req, res) => {
  const { term, session, school_id } = req.query;
  if (!term || !session || !school_id) {
    return res.status(400).json({ error: 'term, session and school_id are required' });
  }
  try {
    const { rows } = await pool.query(
      'SELECT * FROM term_settings WHERE term = $1 AND session = $2 AND school_id = $3',
      [term, session, school_id]
    );
    res.json({ settings: rows[0] || { term, session, teacher_deadline: null, result_release_at: null, midterm_release_at: null, midterm_deadline: null } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load term settings' });
  }
});

// Only a logged-in exam officer can change deadlines, and only for their own school.
router.post('/', requireAuth('exam_officer'), async (req, res) => {
  const { term, session, teacher_deadline, result_release_at } = req.body;
  const school_id = req.user.school_id;
  // Older cached copies of the exam office page do not send the mid-term fields; in that
  // case leave the saved mid-term values alone instead of erasing them.
  const has = (key) => Object.prototype.hasOwnProperty.call(req.body, key);
  const hasMidtermRelease = has('midterm_release_at');
  const hasMidtermDeadline = has('midterm_deadline');
  if (!term || !session || !school_id) {
    return res.status(400).json({ error: 'term, session and school_id are required' });
  }

  let deadlineIso, releaseIso, midtermReleaseIso = null, midtermDeadlineIso = null;
  try {
    deadlineIso = toTimestampOrNull(teacher_deadline, 'teacher_deadline');
    releaseIso = toTimestampOrNull(result_release_at, 'result_release_at');
    if (hasMidtermRelease) midtermReleaseIso = toTimestampOrNull(req.body.midterm_release_at, 'midterm_release_at');
    if (hasMidtermDeadline) midtermDeadlineIso = toTimestampOrNull(req.body.midterm_deadline, 'midterm_deadline');
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  if (deadlineIso && releaseIso && new Date(releaseIso) <= new Date(deadlineIso)) {
    return res.status(400).json({
      error: 'Full-term result release date must be AFTER the full-term submission deadline.',
      validation: 'release_before_deadline'
    });
  }
  if (midtermDeadlineIso && midtermReleaseIso && new Date(midtermReleaseIso) <= new Date(midtermDeadlineIso)) {
    return res.status(400).json({
      error: 'Mid-term release date must be AFTER the mid-term submission deadline.',
      validation: 'midterm_release_before_deadline'
    });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO term_settings
         (term, session, teacher_deadline, result_release_at, midterm_release_at, midterm_deadline, school_id, updated_at)
       VALUES ($1, $2, $3, $4, $6, $8, $5, NOW())
       ON CONFLICT (term, session, school_id)
       DO UPDATE SET teacher_deadline = $3,
                     result_release_at = $4,
                     midterm_release_at = CASE WHEN $7::boolean THEN $6 ELSE term_settings.midterm_release_at END,
                     midterm_deadline   = CASE WHEN $9::boolean THEN $8 ELSE term_settings.midterm_deadline END,
                     updated_at = NOW()
       RETURNING *`,
      [term, session, deadlineIso, releaseIso, school_id, midtermReleaseIso, hasMidtermRelease, midtermDeadlineIso, hasMidtermDeadline]
    );
    res.json({ settings: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save term settings' });
  }
});

module.exports = router;