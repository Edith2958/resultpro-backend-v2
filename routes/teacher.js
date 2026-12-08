const express = require('express');
const { checkNewPassword } = require('../utils/passwords');
const { requireAuth, createToken, passwordVersion, invalidatePrincipal } = require('../utils/auth');
const { loginProtection } = require('../utils/rateLimit');
const router = express.Router();
const { getActiveTermSession } = require('../utils/activeTerm');
const { classInTermSql } = require('../utils/classInTerm');
const pool = require('../db/pool');
const { getGrade, getMidTermRemark } = require('../utils/grading');
const bcrypt = require('bcrypt');

function parseScore(val, maxLimit, fieldName) {
  if (val === undefined) {
    return { provided: false, value: null };
  }
  if (val === null || String(val).trim() === '') {
    return { provided: true, value: null };
  }
  const num = Number(val);
  if (isNaN(num) || num < 0 || num > maxLimit) {
    throw new Error(`${fieldName} must be between 0 and ${maxLimit} marks.`);
  }
  return { provided: true, value: num };
}

// GET active session and term set by the Exam Office
router.get('/active-session', async (req, res) => {
  try {
    const { term, session, configured } = await getActiveTermSession(pool, req.query.school_id);
    res.json({ term, session, configured });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch active session and term' });
  }
});

router.post('/login', loginProtection((req) => req.body && req.body.email), async (req, res) => {
  const { email, password, school_code } = req.body;
  
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
  if (!school_code) return res.status(400).json({ error: 'School Code is required' });

  try {
    const schoolRes = await pool.query('SELECT id, status, name FROM schools WHERE code = $1', [school_code.trim().toUpperCase()]);
    if (schoolRes.rows.length === 0) return res.status(404).json({ error: 'Invalid School Code' });
    
    const school = schoolRes.rows[0];
    if (school.status === 'suspended') {
      return res.status(403).json({ error: 'This school\'s subscription has been suspended.' });
    }

    const { rows } = await pool.query(
      `SELECT id, name, email, password_hash, school_id, must_change_password FROM teachers
       WHERE lower(email) = lower($1) AND school_id = $2`,
      [String(email).trim(), school.id]
    );
    
    if (rows.length === 0) return res.status(401).json({ error: 'Incorrect email or password' });

    const teacher = rows[0];
    const isMatch = await bcrypt.compare(password, teacher.password_hash);
    if (!isMatch) return res.status(401).json({ error: 'Incorrect email or password' });

    const token = createToken({ sub: teacher.id, role: 'teacher', sid: school.id, pv: passwordVersion(teacher.password_hash) });
    delete teacher.password_hash;

    res.json({ teacher, school: { id: school.id, name: school.name, code: school_code.toUpperCase() }, token });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Every route below needs a logged-in teacher. Who the teacher is, and which school they are in,
// comes from the signed token (req.user), never from what the browser sends.
router.use(requireAuth('teacher'));

router.get('/my-subjects', async (req, res) => {
  let teacher_id = req.user.id;
  if (!teacher_id) {
    return res.status(400).json({ error: 'teacher_id is required' });
  }
  teacher_id = parseInt(teacher_id, 10);
  if (isNaN(teacher_id)) {
    return res.status(400).json({ error: 'teacher_id must be a number' });
  }

  try {
    const { rows } = await pool.query(
      `SELECT ts.class, ts.subject_id, sub.name AS subject_name
       FROM teacher_subjects ts
       JOIN subjects sub ON sub.id = ts.subject_id
       WHERE ts.teacher_id = $1
       ORDER BY ts.class ASC, sub.name ASC`,
      [teacher_id]
    );
    res.json({ assignments: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load assigned subjects' });
  }
});

async function isAssigned(teacherId, className, subjectId) {
  const tId = parseInt(teacherId, 10);
  const sId = parseInt(subjectId, 10);
  if (isNaN(tId) || isNaN(sId)) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM teacher_subjects WHERE teacher_id = $1 AND class = $2 AND subject_id = $3`,
    [tId, className, sId]
  );
  return rows.length > 0;
}

// Returns the student ids in a score upload that are NOT in this class of this school.
async function findStudentsOutsideClass(scores, className, schoolId, term, session) {
  const ids = [...new Set(scores.map((s) => parseInt(s && s.student_id, 10)))];
  if (ids.length === 0) return [];
  if (ids.some((id) => Number.isNaN(id))) return ids;
  const { rows } = await pool.query(
    `SELECT s.id FROM students s
      WHERE s.school_id = $1 AND ${classInTermSql('s', '$3', '$4')} = $2 AND s.id = ANY($5::int[])`,
    [schoolId, className, term, session, ids]
  );
  const found = new Set(rows.map((r) => r.id));
  return ids.filter((id) => !found.has(id));
}

// kind = 'midterm' or 'full'. Mid-term scores use the school's mid-term deadline; if no
// mid-term deadline has been set they follow the full-term one (the old behaviour).
async function checkDeadlineAllowsSave(teacherId, className, term, session, kind) {
  const tId = parseInt(teacherId, 10);
  if (isNaN(tId)) return 'Invalid teacher ID.';

  // Look up the deadline of THIS teacher's school. (Without the school filter this
  // picked up whichever school's row came first for the same term/session.)
  const settingsRes = await pool.query(
    `SELECT ts.teacher_deadline, ts.midterm_deadline
       FROM term_settings ts
       JOIN teachers t ON t.school_id = ts.school_id
      WHERE t.id = $3 AND ts.term = $1 AND ts.session = $2`,
    [term, session, tId]
  );
  const row = settingsRes.rows[0] || {};
  const deadline = kind === 'midterm'
    ? (row.midterm_deadline || row.teacher_deadline)
    : row.teacher_deadline;
  if (!deadline || new Date(deadline) > new Date()) {
    return null;
  }

  const overrideRes = await pool.query(
    'SELECT 1 FROM deadline_overrides WHERE teacher_id = $1 AND class = $2 AND term = $3 AND session = $4',
    [tId, className, term, session]
  );
  if (overrideRes.rows.length > 0) {
    return null;
  }

  return 'The deadline for submitting scores has passed. Contact the exam office for an extension.';
}

router.get('/roster', async (req, res) => {
  let { class: className, subject_id, term, session } = req.query;
  let teacher_id = req.user.id;
  if (!className || !subject_id || !term || !session || !teacher_id) {
    return res.status(400).json({ error: 'class, subject_id, term, session and teacher_id are required' });
  }
  teacher_id = parseInt(teacher_id, 10);
  subject_id = parseInt(subject_id, 10);
  if (isNaN(teacher_id) || isNaN(subject_id)) {
    return res.status(400).json({ error: 'teacher_id and subject_id must be numbers' });
  }

  try {
    if (!(await isAssigned(teacher_id, className, subject_id))) {
      return res.status(403).json({ error: 'You are not assigned to this subject for this class' });
    }
    const { rows } = await pool.query(
      `SELECT s.id AS student_id, s.surname, s.first_name, s.middle_name,
              CONCAT(s.surname, ' ', s.first_name, CASE WHEN s.middle_name IS NOT NULL AND s.middle_name != '' THEN CONCAT(' ', s.middle_name) ELSE '' END) AS name,
              s.admission_no, s.photo_url,
              m.assignment_score, m.test_score, m.status AS mid_term_status
       FROM students s
       LEFT JOIN student_term_enrollments ste ON ste.student_id = s.id AND ste.term = $3 AND ste.session = $4
       LEFT JOIN mid_term_results m
         ON m.student_id = s.id AND m.subject_id = $2 AND m.term = $3 AND m.session = $4
       WHERE ${classInTermSql('s', '$3', '$4')} = $1 AND s.school_id = $5
       ORDER BY s.surname ASC`,
      [className, subject_id, term, session, req.user.school_id]
    );

    const roster = rows.map((r) => {
      const assignment = r.assignment_score !== null ? Number(r.assignment_score) : null;
      const test = r.test_score !== null ? Number(r.test_score) : null;
      const hasAny = assignment !== null || test !== null;
      const total = hasAny ? (assignment || 0) + (test || 0) : null;
      return {
        student_id: r.student_id,
        name: r.name,
        admission_no: r.admission_no,
        photo_url: r.photo_url,
        assignment_score: assignment,
        test_score: test,
        total_score: total,
        remark: getMidTermRemark(total),
        status: r.mid_term_status || 'not_started',
      };
    });

    res.json({ roster });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load roster' });
  }
});

router.post('/midterm-scores', async (req, res) => {
  let { class: className, subject_id, term, session, scores } = req.body;
  let teacher_id = req.user.id;
  if (!className || !subject_id || !term || !session || !teacher_id || !Array.isArray(scores)) {
    return res.status(400).json({ error: 'class, subject_id, term, session, teacher_id and scores[] are required' });
  }
  teacher_id = parseInt(teacher_id, 10);
  subject_id = parseInt(subject_id, 10);
  if (isNaN(teacher_id) || isNaN(subject_id)) {
    return res.status(400).json({ error: 'teacher_id and subject_id must be numbers' });
  }

  try {
    if (!(await isAssigned(teacher_id, className, subject_id))) {
      return res.status(403).json({ error: 'You are not assigned to this subject for this class' });
    }

    // Every student in the upload must really be in this class of YOUR school.
    const strangers = await findStudentsOutsideClass(scores, className, req.user.school_id, term, session);
    if (strangers.length > 0) {
      return res.status(400).json({ error: 'Some of these students are not in this class.' });
    }

    const deadlineError = await checkDeadlineAllowsSave(teacher_id, className, term, session, 'midterm');
    if (deadlineError) {
      return res.status(403).json({ error: deadlineError, deadline_passed: true });
    }
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Could not check your permissions. Please try again.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const s of scores) {
      const studentIdInt = parseInt(s.student_id, 10);
      if (isNaN(studentIdInt)) {
        throw new Error(`Invalid student_id: ${s.student_id}`);
      }
      const assignParsed = parseScore(s.assignment_score, 15, 'Assignment score');
      const testParsed = parseScore(s.test_score, 15, 'Mid-term score');

      await client.query(
        `INSERT INTO mid_term_results
            (student_id, subject_id, teacher_id, class, term, session, assignment_score, test_score, status, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, NOW())
         ON CONFLICT (student_id, subject_id, term, session)
         DO UPDATE SET
            assignment_score = CASE WHEN $10 THEN $7 ELSE mid_term_results.assignment_score END,
            test_score = CASE WHEN $11 THEN $8 ELSE mid_term_results.test_score END,
            status = COALESCE(EXCLUDED.status, mid_term_results.status),
            teacher_id = EXCLUDED.teacher_id,
            updated_at = NOW()`,
        [
          studentIdInt,
          subject_id,
          teacher_id,
          className,
          term,
          session,
          assignParsed.value,
          testParsed.value,
          s.status || 'draft',
          assignParsed.provided,
          testParsed.provided,
        ]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true, saved: scores.length });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(400).json({ error: err.message || 'Failed to save mid-term scores' });
  } finally {
    client.release();
  }
});

router.get('/fullterm-roster', async (req, res) => {
  let { class: className, subject_id, term, session } = req.query;
  let teacher_id = req.user.id;
  if (!className || !subject_id || !term || !session || !teacher_id) {
    return res.status(400).json({ error: 'class, subject_id, term, session and teacher_id are required' });
  }
  teacher_id = parseInt(teacher_id, 10);
  subject_id = parseInt(subject_id, 10);
  if (isNaN(teacher_id) || isNaN(subject_id)) {
    return res.status(400).json({ error: 'teacher_id and subject_id must be numbers' });
  }

  try {
    if (!(await isAssigned(teacher_id, className, subject_id))) {
      return res.status(403).json({ error: 'You are not assigned to this subject for this class' });
    }
    const { rows } = await pool.query(
      `SELECT s.id AS student_id, s.surname, s.first_name, s.middle_name,
              CONCAT(s.surname, ' ', s.first_name, CASE WHEN s.middle_name IS NOT NULL AND s.middle_name != '' THEN CONCAT(' ', s.middle_name) ELSE '' END) AS name,
              s.admission_no,
              m.assignment_score, m.test_score,
              r.exam_score, r.manual_ca_override, r.status AS result_status
       FROM students s
       LEFT JOIN student_term_enrollments ste ON ste.student_id = s.id AND ste.term = $3 AND ste.session = $4
       LEFT JOIN mid_term_results m
         ON m.student_id = s.id AND m.subject_id = $2 AND m.term = $3 AND m.session = $4
       LEFT JOIN results r
         ON r.student_id = s.id AND r.subject_id = $2 AND r.term = $3 AND r.session = $4
       WHERE ${classInTermSql('s', '$3', '$4')} = $1 AND s.school_id = $5
       ORDER BY s.surname ASC`,
      [className, subject_id, term, session, req.user.school_id]
    );

    const roster = rows.map((r) => {
      const midTermTotal =
        r.assignment_score !== null || r.test_score !== null
          ? Number(r.assignment_score || 0) + Number(r.test_score || 0)
          : null;

      const needsManualCA = midTermTotal === null;
      const ca = needsManualCA
        ? (r.manual_ca_override !== null ? Number(r.manual_ca_override) : null)
        : midTermTotal;

      const exam = r.exam_score !== null ? Number(r.exam_score) : null;
      const total = ca !== null && exam !== null ? ca + exam : null;
      const { grade, remark } = getGrade(total);

      return {
        student_id: r.student_id,
        name: r.name,
        admission_no: r.admission_no,
        ca,
        needs_manual_ca: needsManualCA,
        exam_score: exam,
        total_score: total,
        grade,
        remark,
        status: r.result_status || 'not_started',
      };
    });

    res.json({ roster });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load full-term roster' });
  }
});

router.post('/fullterm-scores', async (req, res) => {
  let { class: className, subject_id, term, session, scores } = req.body;
  let teacher_id = req.user.id;
  if (!className || !subject_id || !term || !session || !teacher_id || !Array.isArray(scores)) {
    return res.status(400).json({ error: 'class, subject_id, term, session, teacher_id and scores[] are required' });
  }
  teacher_id = parseInt(teacher_id, 10);
  subject_id = parseInt(subject_id, 10);
  if (isNaN(teacher_id) || isNaN(subject_id)) {
    return res.status(400).json({ error: 'teacher_id and subject_id must be numbers' });
  }

  try {
    if (!(await isAssigned(teacher_id, className, subject_id))) {
      return res.status(403).json({ error: 'You are not assigned to this subject for this class' });
    }

    // Every student in the upload must really be in this class of YOUR school.
    const strangers = await findStudentsOutsideClass(scores, className, req.user.school_id, term, session);
    if (strangers.length > 0) {
      return res.status(400).json({ error: 'Some of these students are not in this class.' });
    }

    const deadlineError = await checkDeadlineAllowsSave(teacher_id, className, term, session, 'full');
    if (deadlineError) {
      return res.status(403).json({ error: deadlineError, deadline_passed: true });
    }
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Could not check your permissions. Please try again.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const s of scores) {
      const studentIdInt = parseInt(s.student_id, 10);
      if (isNaN(studentIdInt)) {
        throw new Error(`Invalid student_id: ${s.student_id}`);
      }
      const examParsed = parseScore(s.exam_score, 70, 'Exam score');
      const caOverrideParsed = parseScore(s.manual_ca_override, 30, 'Manual CA override');

      await client.query(
        `INSERT INTO results
            (student_id, subject_id, teacher_id, class, term, session, exam_score, manual_ca_override, status, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, NOW())
         ON CONFLICT (student_id, subject_id, term, session)
         DO UPDATE SET
            exam_score = CASE WHEN $10 THEN $7 ELSE results.exam_score END,
            manual_ca_override = CASE WHEN $11 THEN $8 ELSE results.manual_ca_override END,
            status = COALESCE(EXCLUDED.status, results.status),
            teacher_id = EXCLUDED.teacher_id,
            updated_at = NOW()`,
        [
          studentIdInt,
          subject_id,
          teacher_id,
          className,
          term,
          session,
          examParsed.value,
          caOverrideParsed.value,
          s.status || 'draft',
          examParsed.provided,
          caOverrideParsed.provided,
        ]
      );
    }

    await client.query('COMMIT');
    res.json({ success: true, saved: scores.length });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(400).json({ error: err.message || 'Failed to save full-term scores' });
  } finally {
    client.release();
  }
});

// ==========================================
// CHANGE PASSWORD
// ==========================================
router.put('/change-password', async (req, res) => {
  const { current_password, new_password } = req.body;
  const teacher_id = req.user.id;
  
  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'All fields are required' });
  }

  try {
    const { rows } = await pool.query('SELECT password_hash FROM teachers WHERE id = $1', [teacher_id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Teacher not found' });

    // Verify current password
    const isMatch = await bcrypt.compare(current_password, rows[0].password_hash);
    if (!isMatch) return res.status(401).json({ error: 'Current password is incorrect' });

    const passwordProblem = checkNewPassword(new_password, current_password);
    if (passwordProblem) return res.status(400).json({ error: passwordProblem });

    // Hash new password
    const salt = await bcrypt.genSalt(10);
    const newHash = await bcrypt.hash(new_password, salt);

    // Save
    await pool.query('UPDATE teachers SET password_hash = $1, must_change_password = false WHERE id = $2', [newHash, teacher_id]);
    
    invalidatePrincipal('teacher', teacher_id);
    // The old token carried the old password fingerprint, so send a fresh one.
    const token = createToken({ sub: teacher_id, role: 'teacher', sid: req.user.school_id, pv: passwordVersion(newHash) });
    res.json({ success: true, message: 'Password updated successfully', token });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to change password' });
  }
});

module.exports = router;
