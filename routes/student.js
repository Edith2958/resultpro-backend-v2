const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { getActiveTermSession } = require('../utils/activeTerm');
const { getClassInTerm } = require('../utils/classInTerm');
const { getSchoolProfileOrBlank } = require('../utils/schoolInfo');
const { getGrade, rankByTotal, ordinal } = require('../utils/grading');
const { requireAuth, createToken } = require('../utils/auth');
const { loginProtection, createAttemptLimiter } = require('../utils/rateLimit');

// Wrong-PIN attempts per student: 10 in 15 minutes, then a wait.
const pinGuard = createAttemptLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

function getPrincipalComment(average) {
  if (average >= 90) return "An outstanding performance! Keep up the brilliant work.";
  if (average >= 75) return "Very good result. Consistency will bring even greater success.";
  if (average >= 60) return "A satisfactory performance. Put in more effort next term.";
  if (average >= 50) return "Fair attempt, but you need to dedicate more time to your studies.";
  return "Poor performance. Immediate consultation with teachers and parents is required.";
}



// Public — used by student.html to prefill the form with the exam office's
// active term and session, so students land on the right default without
// having to remember what term the school is in.
router.get('/active-session', async (req, res) => {
  try {
    const { term, session, configured } = await getActiveTermSession(pool, req.query.school_id);
    res.json({ term, session, configured });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load active session' });
  }
});

router.post('/login', loginProtection((req) => `${req.body && req.body.school_code}|${req.body && req.body.admission_no}`), async (req, res) => {
  const { admission_no, surname, school_code } = req.body;
  
  if (!admission_no || !surname || typeof admission_no !== 'string' || typeof surname !== 'string') {
    return res.status(400).json({ error: 'admission_no and surname are required' });
  }
  if (surname.trim().length < 2) {
    return res.status(400).json({ error: 'Please type your full surname.' });
  }
  if (!school_code) {
    return res.status(400).json({ error: 'School Code is required' });
  }

  try {
    // 1. Find the school
    const schoolRes = await pool.query('SELECT id, status FROM schools WHERE code = $1', [school_code.trim().toUpperCase()]);
    if (schoolRes.rows.length === 0) return res.status(404).json({ error: 'Invalid School Code' });
    
    const school = schoolRes.rows[0];
    if (school.status === 'suspended') {
      return res.status(403).json({ error: 'Your school\'s portal is temporarily unavailable.' });
    }

    // 2. Find the student IN THAT SCHOOL
    const { rows } = await pool.query(
      // The surname must match the whole surname, or one whole part of a double-barrelled one
      // (e.g. "Adebayo" for "Adebayo-Williams"). It used to match any piece of text, so typing
      // a single letter was enough to get in.
      `SELECT id, surname, first_name, middle_name, admission_no, class, photo_url FROM students
       WHERE lower(admission_no) = lower($1) AND school_id = $3
         AND ( lower(btrim(surname)) = lower($2)
               OR lower($2) = ANY (regexp_split_to_array(lower(btrim(surname)), '[[:space:]-]+')) )`,
      [admission_no.trim(), surname.trim(), school.id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'No matching student found for this school' });
    }

    const token = createToken({ sub: rows[0].id, role: 'student', sid: school.id });
    res.json({ student: rows[0], token });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Everything below needs a logged-in student. WHICH student comes from the signed token, never from
// the request, so one student can no longer read another student's results by changing an id.
router.use(requireAuth('student'));

// Returns every (term, session) pair that has scores for this student,
// plus the current active term/session and the release status of each.
router.get('/available-terms', async (req, res) => {
  let student_id = req.user.id;
  if (!student_id) {
    return res.status(400).json({ error: 'student_id is required' });
  }
  student_id = parseInt(student_id, 10);
  if (isNaN(student_id)) {
    return res.status(400).json({ error: 'student_id must be a number' });
  }

  try {
    const studentRes = await pool.query('SELECT id, class, school_id FROM students WHERE id = $1', [student_id]);

    if (studentRes.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found' });
    }
    const active = await getActiveTermSession(pool, studentRes.rows[0].school_id);

    const { rows } = await pool.query(
      `SELECT DISTINCT term, session
       FROM results
       WHERE student_id = $1
       ORDER BY session DESC, term ASC`,
      [student_id]
    );

    const releaseRes = await pool.query(
      'SELECT term, session, result_release_at, midterm_release_at FROM term_settings WHERE school_id = $1',
      [studentRes.rows[0].school_id]
    );
    const releaseByTerm = new Map(
      releaseRes.rows.map((x) => [`${x.term}|${x.session}`, x])
    );

    const terms = [];
    for (const r of rows) {
      const rel = releaseByTerm.get(`${r.term}|${r.session}`) || {};
      const releaseAt = rel.result_release_at || null;
      const midtermReleaseAt = rel.midterm_release_at || null;
      const isReleased = !releaseAt || new Date(releaseAt) <= new Date();
      const isMidtermReleased = !midtermReleaseAt || new Date(midtermReleaseAt) <= new Date();

      terms.push({
        term: r.term,
        session: r.session,
        is_released: isReleased,
        result_release_at: releaseAt,
        is_midterm_released: isMidtermReleased,
        midterm_release_at: midtermReleaseAt,
        is_active: r.term === active.term && r.session === active.session
      });
    }

    res.json({
      active: { term: active.term, session: active.session },
      terms
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load available terms' });
  }
});

router.get('/midterm-result', async (req, res) => {
  let { term, session } = req.query;
  let student_id = req.user.id;
  if (!student_id) {
    return res.status(400).json({ error: 'student_id is required' });
  }
  student_id = parseInt(student_id, 10);
  if (isNaN(student_id)) {
    return res.status(400).json({ error: 'student_id must be a number' });
  }

  try {
    const studentRes = await pool.query('SELECT * FROM students WHERE id::integer = $1', [student_id]);
    if (studentRes.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found' });
    }
    const student = studentRes.rows[0];

    if (!term || !session) {
      const active = await getActiveTermSession(pool, student.school_id);
      term = term || active.term;
      session = session || active.session;
    }

    // Mid-term results can be held back until the exam office's release date.
    const [releaseRes, schoolSettings] = await Promise.all([
      pool.query(
        'SELECT midterm_release_at FROM term_settings WHERE term = $1 AND session = $2 AND school_id = $3',
        [term, session, student.school_id]
      ),
      getSchoolProfileOrBlank(pool, student.school_id)
    ]);
    const midtermReleaseAt = releaseRes.rows[0]?.midterm_release_at;
    if (midtermReleaseAt && new Date(midtermReleaseAt) > new Date()) {
      return res.status(403).json({
        error: 'Mid-term results have not been released yet',
        result_release_at: midtermReleaseAt,
        midterm: true
      });
    }

    // The class this student was in during THAT term (not today's class, which changes every session).
    student.class = (await getClassInTerm(pool, student.id, term, session)) || student.class;

    const { rows } = await pool.query(
      `SELECT sub.id AS subject_id, sub.name AS subject_name, 
              m.assignment_score::numeric AS assignment_score, 
              m.test_score::numeric AS test_score
       FROM mid_term_results m
       JOIN subjects sub ON sub.id = m.subject_id::integer
       WHERE m.student_id::integer = $1 AND m.term = $2 AND m.session = $3
       ORDER BY sub.name ASC`,
      [student_id, term, session]
    );

    const subjects = rows.map((row) => {
      const assignment = row.assignment_score !== null ? Number(row.assignment_score) : null;
      const test = row.test_score !== null ? Number(row.test_score) : null;
      const hasAny = assignment !== null || test !== null;
      const total = hasAny ? (assignment || 0) + (test || 0) : null;
      const remark = total === null ? null : (total >= 15 ? 'Pass' : 'Fail');
      return { subject_id: row.subject_id, subject_name: row.subject_name, assignment, test, total, remark };
    });

    res.json({
      school: schoolSettings,
      student: { 
        id: student.id, 
        surname: student.surname,
        first_name: student.first_name,
        middle_name: student.middle_name,
        name: `${student.surname} ${student.first_name}${student.middle_name ? ' ' + student.middle_name : ''}`, 
        admission_no: student.admission_no, 
        class: student.class, 
        photo_url: student.photo_url 
      },
      term, session, subjects,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load mid-term result' });
  }
});

router.get('/result', async (req, res) => {
  let { term, session, pin_code } = req.query;
  let student_id = req.user.id;
  if (!student_id) {
    return res.status(400).json({ error: 'student_id is required' });
  }
  if (!pin_code) {
    return res.status(400).json({ error: 'A result PIN is required to view the full-term result', pin_required: true });
  }
  student_id = parseInt(student_id, 10);
  if (isNaN(student_id)) {
    return res.status(400).json({ error: 'student_id must be a number' });
  }

  try {
    const studentSchool = await pool.query('SELECT school_id FROM students WHERE id = $1', [student_id]);
    const schoolId = studentSchool.rows[0]?.school_id;

    if (!term || !session) {
      const active = await getActiveTermSession(pool, schoolId);
      term = term || active.term;
      session = session || active.session;
    }

    const [settingsRes, feeRes, schoolSettings] = await Promise.all([
      pool.query('SELECT result_release_at FROM term_settings WHERE term = $1 AND session = $2 AND school_id = $3', [term, session, schoolId]),
      pool.query('SELECT cleared FROM fee_status WHERE student_id::integer = $1 AND term = $2 AND session = $3', [student_id, term, session]),
      getSchoolProfileOrBlank(pool, schoolId)
    ]);

    const releaseAt = settingsRes.rows[0]?.result_release_at;
    if (releaseAt && new Date(releaseAt) > new Date()) {
      return res.status(403).json({
        error: 'Results have not been released yet',
        result_release_at: releaseAt,
      });
    }

    if (feeRes.rows.length > 0 && feeRes.rows[0].cleared === false) {
      return res.status(403).json({
        error: 'Your result is on hold due to an outstanding balance. Please contact the school\'s accounts office.',
        fee_hold: true,
      });
    }

    const pinGate = pinGuard.check(String(student_id));
    if (pinGate.blocked) {
      const minutes = Math.max(1, Math.ceil(pinGate.retryAfterSec / 60));
      res.set('Retry-After', String(pinGate.retryAfterSec));
      return res.status(429).json({
        error: `Too many wrong PIN attempts. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`,
        code: 'RATE_LIMIT',
        retry_after_seconds: pinGate.retryAfterSec
      });
    }

    // 1. We need to find the student's school_id first
    const studentSchoolRes = await pool.query('SELECT school_id FROM students WHERE id::integer = $1', [student_id]);
    if (studentSchoolRes.rows.length === 0) return res.status(404).json({ error: 'Student not found' });
    const studentSchoolId = studentSchoolRes.rows[0].school_id;

    // 2. Now check the PIN, ensuring it belongs to the SAME school
    const pinUpdateRes = await pool.query(
      `UPDATE result_pins
       SET uses_count = COALESCE(uses_count, 0) + 1,
           student_id = COALESCE(student_id::integer, $2),
           first_used_at = COALESCE(first_used_at, NOW())
       WHERE code = $1
         AND COALESCE(uses_count, 0) < COALESCE(max_uses, 5)
         AND (student_id IS NULL OR student_id::integer = $2)
         AND school_id = $3
       RETURNING *`,
      [pin_code, student_id, studentSchoolId]
    );

    if (pinUpdateRes.rows.length > 0) pinGuard.reset(String(student_id));

    if (pinUpdateRes.rows.length === 0) {
      pinGuard.fail(String(student_id));
      const pinCheckRes = await pool.query('SELECT * FROM result_pins WHERE code = $1', [pin_code]);
      if (pinCheckRes.rows.length === 0) {
        return res.status(403).json({ error: 'Invalid PIN. Please check the code and try again.' });
      }
      const pin = pinCheckRes.rows[0];
      if (pin.uses_count >= pin.max_uses) {
        return res.status(403).json({ error: 'This PIN has reached its maximum number of uses. Please get a new one.' });
      }
      if (pin.student_id && String(pin.student_id) !== String(student_id)) {
        return res.status(403).json({ error: 'This PIN is already registered to another student.' });
      }
      return res.status(403).json({ error: 'This PIN could not be used. Please check the code and try again.' });
    }

    const studentRes = await pool.query('SELECT * FROM students WHERE id::integer = $1', [student_id]);
    if (studentRes.rows.length === 0) {
      return res.status(404).json({ error: 'Student not found' });
    }
    const student = studentRes.rows[0];
    // The class this student was in during THAT term: positions and "highest" are worked out among
    // that term's classmates, and the slip shows that class, even after the student has moved up.
    student.class = (await getClassInTerm(pool, student.id, term, session)) || student.class;

    const scoresRes = await pool.query(
      `SELECT sub.id AS subject_id, sub.name AS subject_name,
              m.assignment_score::numeric AS assignment_score, 
              m.test_score::numeric AS test_score,
              r.exam_score::numeric AS exam_score, 
              r.manual_ca_override::numeric AS manual_ca_override
       FROM results r
       JOIN subjects sub ON sub.id = r.subject_id::integer
       LEFT JOIN mid_term_results m
         ON m.student_id::integer = r.student_id::integer
        AND m.subject_id::integer = r.subject_id::integer
        AND m.term::text = r.term::text
        AND m.session::text = r.session::text
       WHERE r.student_id::integer = $1 AND r.term = $2 AND r.session = $3
       ORDER BY sub.name ASC`,
      [student_id, term, session]
    );

    const subjects = scoresRes.rows.map((row) => {
      const assignment = row.assignment_score !== null ? Number(row.assignment_score) : null;
      const test = row.test_score !== null ? Number(row.test_score) : null;
      const midTermTotal =
        assignment !== null || test !== null
          ? (assignment || 0) + (test || 0)
          : null;
      const ca = midTermTotal !== null ? midTermTotal : Number(row.manual_ca_override || 0);
      const exam = Number(row.exam_score || 0);
      const total = ca + exam;
      const { grade, remark } = getGrade(total);
      return { subject_id: row.subject_id, subject_name: row.subject_name, ca, exam, total, grade, remark };
    });

    const totalScore = subjects.reduce((sum, s) => sum + s.total, 0);
    const maxObtainable = subjects.length * 100;
    const average = maxObtainable ? Number(((totalScore / maxObtainable) * 100).toFixed(1)) : 0;

    const subjectStats = {};
    for (const s of subjects) {
      const classScoresRes = await pool.query(
        `SELECT r.student_id,
                (COALESCE(m.assignment_score::numeric, 0)
                 + COALESCE(m.test_score::numeric, 0)
                 + COALESCE(r.exam_score::numeric, 0)) AS total
         FROM results r
         LEFT JOIN mid_term_results m
           ON m.student_id::integer = r.student_id::integer
          AND m.subject_id::integer = r.subject_id::integer
          AND m.term::text = r.term::text
          AND m.session::text = r.session::text
         WHERE r.class = $1
           AND r.subject_id::integer = $2
           AND r.term = $3
           AND r.session = $4`,
        [student.class, s.subject_id, term, session]
      );
      const entries = classScoresRes.rows.map((r) => ({ studentId: r.student_id, total: Number(r.total) }));
      const ranked = rankByTotal(entries);
      const mine = ranked.find((e) => String(e.studentId) === String(student.id));
      const highest = ranked.length ? ranked[0].total : null;
      subjectStats[s.subject_id] = { highest, position: mine ? ordinal(mine.position) : '-' };
    }

    const classTotalsRes = await pool.query(
      `SELECT r.student_id,
              SUM(COALESCE(m.assignment_score::numeric, 0)
                  + COALESCE(m.test_score::numeric, 0)
                  + COALESCE(r.exam_score::numeric, 0)) AS total
       FROM results r
       LEFT JOIN mid_term_results m
         ON m.student_id::integer = r.student_id::integer
        AND m.subject_id::integer = r.subject_id::integer
        AND m.term::text = r.term::text
        AND m.session::text = r.session::text
       WHERE r.class = $1 AND r.term = $2 AND r.session = $3
       GROUP BY r.student_id`,
      [student.class, term, session]
    );
    const classEntries = classTotalsRes.rows.map((r) => ({ studentId: r.student_id, total: Number(r.total) }));
    const classRanked = rankByTotal(classEntries);
    const myClassRank = classRanked.find((e) => String(e.studentId) === String(student.id));

    const termRecordRes = await pool.query(
      `SELECT * FROM term_records WHERE student_id::integer = $1 AND term = $2 AND session = $3`,
      [student_id, term, session]
    );
    const termRecord = termRecordRes.rows[0] || null;
    const pinData = pinUpdateRes.rows[0];

    const principalComment = termRecord?.principal_comment || getPrincipalComment(average);

    res.json({
      school: schoolSettings,
      student: { 
        id: student.id, 
        surname: student.surname,
        first_name: student.first_name,
        middle_name: student.middle_name,
        name: `${student.surname} ${student.first_name}${student.middle_name ? ' ' + student.middle_name : ''}`, 
        admission_no: student.admission_no, 
        class: student.class, 
        photo_url: student.photo_url 
      },
      term, session,
      subjects: subjects.map((s) => ({ ...s, highest: subjectStats[s.subject_id].highest, position: subjectStats[s.subject_id].position })),
      summary: {
        total_score: totalScore,
        max_obtainable: maxObtainable,
        average,
        class_position: myClassRank ? ordinal(myClassRank.position) : '-',
        class_size: classRanked.length,
      },
      attendance: termRecord
        ? { present: termRecord.times_present, absent: termRecord.times_absent, total_days: termRecord.total_days }
        : null,
      comments: {
        form_teacher: termRecord?.form_teacher_comment || null,
        principal: principalComment
      },
      pin_usage: {
        code: pinData.code,
        uses_count: pinData.uses_count,
        max_uses: pinData.max_uses
      }
    });
  } catch (err) {
    console.error('FAILED QUERY:', err.query);
    console.error('FAILED AT POSITION:', err.position);
    console.error(err);
    res.status(500).json({ error: 'Failed to load result' });
  }
});

module.exports = router;