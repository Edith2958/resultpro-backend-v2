const express = require('express');
const router = express.Router();
const { getActiveTermSession } = require('../utils/activeTerm');
const { classInTermSql } = require('../utils/classInTerm');
const { getSchoolProfileOrBlank } = require('../utils/schoolInfo');
const pool = require('../db/pool');
const { getGrade, rankByTotal, ordinal } = require('../utils/grading');
const { upload, cloudinary, isUploadRejection } = require('../config/cloudinary');
const bcrypt = require('bcrypt');
const { requireAuth, createToken, passwordVersion } = require('../utils/auth');
const { loginProtection } = require('../utils/rateLimit');

// ==========================================
// LOGIN (Multi-School Enforced)
// ==========================================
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
// ==========================================
// HELPERS
// ==========================================
function getSchoolSettings(schoolId) {
  return getSchoolProfileOrBlank(pool, schoolId);
}

// Returns the student ids in an upload that are NOT in this class of this school.
async function findStudentsOutsideClass(rows, className, schoolId, term, session) {
  const ids = [...new Set(rows.map((r) => parseInt(r && r.student_id, 10)))];
  if (ids.length === 0) return [];
  if (ids.some((id) => Number.isNaN(id))) return ids;
  const { rows: found } = await pool.query(
    `SELECT s.id FROM students s
      WHERE s.school_id = $1 AND ${classInTermSql('s', '$3', '$4')} = $2 AND s.id = ANY($5::int[])`,
    [schoolId, className, term, session, ids]
  );
  const ok = new Set(found.map((r) => r.id));
  return ids.filter((id) => !ok.has(id));
}

async function isFormTeacherOf(teacherId, className) {
  const tId = parseInt(teacherId, 10);
  if (isNaN(tId)) return false;
  const { rows } = await pool.query(
    `SELECT 1 FROM form_teacher_classes WHERE teacher_id = $1 AND class = $2`,
    [tId, className]
  );
  return rows.length > 0;
}

// GET active session and term
router.get('/active-session', async (req, res) => {
  try {
    const { term, session, configured } = await getActiveTermSession(pool, req.query.school_id);
    res.json({ term, session, configured });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch active session and term' });
  }
});

// ==========================================
// ROUTES (Filtered by School)
// ==========================================
// Every route below needs a logged-in teacher. The teacher and the school come from the signed
// token (req.user), never from what the browser sends.
router.use(requireAuth('teacher'));

router.get('/my-class', async (req, res) => {
  let teacher_id = req.user.id;
  if (!teacher_id) return res.status(400).json({ error: 'teacher_id is required' });
  teacher_id = parseInt(teacher_id, 10);
  if (isNaN(teacher_id)) return res.status(400).json({ error: 'teacher_id must be a number' });

  try {
    const { rows } = await pool.query(
      `SELECT class FROM form_teacher_classes WHERE teacher_id = $1`,
      [teacher_id]
    );
    res.json({ class: rows[0]?.class || null });
  } catch (err) {
    res.status(500).json({ error: 'Failed to check form-teacher class' });
  }
});

router.get('/broadsheet', async (req, res) => {
  let { class: className, term, session } = req.query;
  let teacher_id = req.user.id;
  if (!className || !term || !session || !teacher_id) {
    return res.status(400).json({ error: 'class, term, session and teacher_id are required' });
  }
  teacher_id = parseInt(teacher_id, 10);

  try {
    if (!(await isFormTeacherOf(teacher_id, className))) {
      return res.status(403).json({ error: 'You are not the form teacher for this class' });
    }

    const subjectsRes = await pool.query(
      `SELECT DISTINCT sub.id, sub.name
       FROM teacher_subjects ts
       JOIN subjects sub ON sub.id = ts.subject_id
       JOIN teachers tt ON tt.id = ts.teacher_id
       WHERE ts.class = $1 AND tt.school_id = $2
       ORDER BY sub.name ASC`,
      [className, req.user.school_id]
    );
    const subjects = subjectsRes.rows;

    const studentsRes = await pool.query(
      `SELECT s.id, s.surname, s.first_name, s.middle_name, s.admission_no FROM students s
        WHERE ${classInTermSql('s', '$3', '$4')} = $1 AND s.school_id = $2 ORDER BY s.surname ASC`,
      [className, req.user.school_id, term, session]
    );
    const students = studentsRes.rows.map(s => ({
      ...s,
      name: `${s.surname} ${s.first_name}${s.middle_name ? ' ' + s.middle_name : ''}`
    }));

    const scoresRes = await pool.query(
      `SELECT r.student_id, r.subject_id,
              m.assignment_score, m.test_score, r.exam_score, r.manual_ca_override
       FROM results r
       LEFT JOIN mid_term_results m
         ON m.student_id = r.student_id AND m.subject_id = r.subject_id AND m.term = r.term AND m.session = r.session
       WHERE r.class = $1 AND r.term = $2 AND r.session = $3
         AND r.student_id IN (SELECT id FROM students WHERE school_id = $4)`,
      [className, term, session, req.user.school_id]
    );

    const scoreMap = {};
    for (const row of scoresRes.rows) {
      const midTermTotal = (row.assignment_score !== null || row.test_score !== null) ? Number(row.assignment_score || 0) + Number(row.test_score || 0) : null;
      const ca = midTermTotal !== null ? midTermTotal : Number(row.manual_ca_override || 0);
      const exam = Number(row.exam_score || 0);
      const total = ca + exam;
      scoreMap[`${row.student_id}-${row.subject_id}`] = { ca, exam, total, ...getGrade(total) };
    }

    const studentTotals = students.map((s) => {
      let total = 0; let subjectCount = 0;
      subjects.forEach((sub) => {
        const cell = scoreMap[`${s.id}-${sub.id}`];
        if (cell) { total += cell.total; subjectCount++; }
      });
      return { studentId: s.id, total, subjectCount };
    });
    const ranked = rankByTotal(studentTotals.map(t => ({ studentId: t.studentId, total: t.total })));
    const rankMap = {};
    ranked.forEach(r => { rankMap[r.studentId] = r.position; });

    const rows = students.map((s) => {
      const totals = studentTotals.find(t => t.studentId === s.id) || { total: 0, subjectCount: 0 };
      const maxObtainable = totals.subjectCount * 100;
      const average = maxObtainable ? Number(((totals.total / maxObtainable) * 100).toFixed(1)) : 0;

      const subjectScores = subjects.map((sub) => {
        const cell = scoreMap[`${s.id}-${sub.id}`];
        return cell ? { subject_id: sub.id, total: cell.total, grade: cell.grade } : { subject_id: sub.id, total: null, grade: null };
      });

      return {
        student_id: s.id, name: s.name, admission_no: s.admission_no, subject_scores: subjectScores,
        total_score: totals.total, max_obtainable: maxObtainable, average,
        class_position: ordinal(rankMap[s.id] || 1), class_position_rank: rankMap[s.id] || 1,
      };
    });

    res.json({ class: className, term, session, subjects, rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to build broadsheet' });
  }
});

router.get('/class-result-slips', async (req, res) => {
  let { class: className, term, session } = req.query;
  let teacher_id = req.user.id;
  if (!className || !term || !session || !teacher_id) return res.status(400).json({ error: 'Missing required fields' });
  teacher_id = parseInt(teacher_id, 10);

  try {
    if (!(await isFormTeacherOf(teacher_id, className))) return res.status(403).json({ error: 'You are not the form teacher for this class' });

    const schoolSettings = await getSchoolSettings(req.user.school_id);

    const [studentsRes, subjectsRes] = await Promise.all([
      pool.query(`SELECT id, surname, first_name, middle_name, admission_no, photo_url FROM students s WHERE ${classInTermSql('s', '$3', '$4')} = $1 AND s.school_id = $2 ORDER BY s.surname ASC`, [className, req.user.school_id, term, session]),
      pool.query(`SELECT DISTINCT sub.id, sub.name FROM teacher_subjects ts JOIN subjects sub ON sub.id = ts.subject_id JOIN teachers tt ON tt.id = ts.teacher_id WHERE ts.class = $1 AND tt.school_id = $2 ORDER BY sub.name ASC`, [className, req.user.school_id])
    ]);

    const students = studentsRes.rows.map(s => ({ ...s, name: `${s.surname} ${s.first_name}${s.middle_name ? ' ' + s.middle_name : ''}` }));
    const subjects = subjectsRes.rows;

    const scoresRes = await pool.query(
      `SELECT r.student_id, r.subject_id, m.assignment_score, m.test_score, r.exam_score, r.manual_ca_override
       FROM results r
       LEFT JOIN mid_term_results m ON m.student_id = r.student_id AND m.subject_id = r.subject_id AND m.term = r.term AND m.session = r.session
       WHERE r.class = $1 AND r.term = $2 AND r.session = $3
         AND r.student_id IN (SELECT id FROM students WHERE school_id = $4)`,
      [className, term, session, req.user.school_id]
    );

    const scoreMap = {};
    for (const row of scoresRes.rows) {
      const midTermTotal = (row.assignment_score !== null || row.test_score !== null) ? Number(row.assignment_score || 0) + Number(row.test_score || 0) : null;
      const ca = midTermTotal !== null ? midTermTotal : Number(row.manual_ca_override || 0);
      const exam = Number(row.exam_score || 0);
      const total = ca + exam;
      scoreMap[`${row.student_id}-${row.subject_id}`] = { ca, exam, total, ...getGrade(total) };
    }

    const subjectRankings = {};
    for (const sub of subjects) {
      const entries = students.map((s) => { const cell = scoreMap[`${s.id}-${sub.id}`]; return cell ? { studentId: s.id, total: cell.total } : null; }).filter(Boolean);
      const ranked = rankByTotal(entries);
      const highest = ranked.length ? ranked[0].total : null;
      const map = {};
      ranked.forEach((r) => { map[r.studentId] = { highest, position: ordinal(r.position) }; });
      subjectRankings[sub.id] = map;
    }

    const classTotals = students.map((s) => {
      let total = 0;
      subjects.forEach((sub) => { const cell = scoreMap[`${s.id}-${sub.id}`]; if (cell) total += cell.total; });
      return { studentId: s.id, total };
    });
    const classRanked = rankByTotal(classTotals);
    const classRankMap = {};
    classRanked.forEach((r) => { classRankMap[r.studentId] = r.position; });

    const termRecordsRes = await pool.query(
      `SELECT student_id, times_present, times_absent, total_days, form_teacher_comment, principal_comment FROM term_records WHERE class = $1 AND term = $2 AND session = $3
         AND student_id IN (SELECT id FROM students WHERE school_id = $4)`,
      [className, term, session, req.user.school_id]
    );
    const termRecordMap = {};
    termRecordsRes.rows.forEach((r) => { termRecordMap[r.student_id] = r; });

    const slips = students.map((s) => {
      const studentSubjects = subjects.map((sub) => {
        const cell = scoreMap[`${s.id}-${sub.id}`];
        if (!cell) return null;
        const rank = subjectRankings[sub.id]?.[s.id] || { highest: null, position: '-' };
        return { subject_name: sub.name, ca: cell.ca, exam: cell.exam, total: cell.total, grade: cell.grade, highest: rank.highest, position: rank.position };
      }).filter(Boolean);

      const totalScore = studentSubjects.reduce((sum, sub) => sum + sub.total, 0);
      const maxObtainable = studentSubjects.length * 100;
      const average = maxObtainable ? Number(((totalScore / maxObtainable) * 100).toFixed(1)) : 0;
      const termRecord = termRecordMap[s.id];

      return {
        student: { id: s.id, surname: s.surname, first_name: s.first_name, middle_name: s.middle_name, name: s.name, admission_no: s.admission_no, photo_url: s.photo_url },
        subjects: studentSubjects,
        summary: { total_score: totalScore, max_obtainable: maxObtainable, average, class_position: ordinal(classRankMap[s.id] || 1), class_size: students.length },
        attendance: termRecord ? { present: termRecord.times_present, absent: termRecord.times_absent, total_days: termRecord.total_days } : null,
        comments: termRecord ? { form_teacher: termRecord.form_teacher_comment, principal: termRecord.principal_comment } : null,
      };
    });

    res.json({ class: className, term, session, school: schoolSettings, slips });
  } catch (err) {
    res.status(500).json({ error: 'Failed to build class result slips' });
  }
});

router.get('/roster', async (req, res) => {
  let { class: className, term, session } = req.query;
  let teacher_id = req.user.id;
  if (!className || !term || !session || !teacher_id) return res.status(400).json({ error: 'Missing required fields' });
  teacher_id = parseInt(teacher_id, 10);

  try {
    if (!(await isFormTeacherOf(teacher_id, className))) return res.status(403).json({ error: 'You are not the form teacher for this class' });

    const { rows } = await pool.query(
      `SELECT s.id AS student_id, s.surname, s.first_name, s.middle_name, s.admission_no, s.photo_url,
              t.times_present, t.times_absent, t.total_days, t.form_teacher_comment, t.principal_comment
       FROM students s
       LEFT JOIN term_records t ON t.student_id = s.id AND t.term = $2 AND t.session = $3
       WHERE ${classInTermSql('s', '$2', '$3')} = $1 AND s.school_id = $4
       ORDER BY s.surname ASC`,
      [className, term, session, req.user.school_id]
    );

    const roster = rows.map(s => ({ ...s, name: `${s.surname} ${s.first_name}${s.middle_name ? ' ' + s.middle_name : ''}` }));
    res.json({ roster });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load form teacher roster' });
  }
});

router.post('/term-records', async (req, res) => {
  let { class: className, term, session, records } = req.body;
  let teacher_id = req.user.id;
  if (!className || !term || !session || !teacher_id || !Array.isArray(records)) return res.status(400).json({ error: 'Missing required fields' });
  teacher_id = parseInt(teacher_id, 10);

  try {
    if (!(await isFormTeacherOf(teacher_id, className))) return res.status(403).json({ error: 'You are not the form teacher for this class' });
    const strangers = await findStudentsOutsideClass(records, className, req.user.school_id, term, session);
    if (strangers.length > 0) return res.status(400).json({ error: 'Some of these students are not in this class.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Could not check your permissions. Please try again.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const r of records) {
      const studentIdInt = parseInt(r.student_id, 10);
      if (isNaN(studentIdInt)) throw new Error(`Invalid student_id: ${r.student_id}`);

      const toIntOrNull = (v) => {
        if (v === null || v === undefined || String(v).trim() === '') return null;
        const n = Number(v);
        if (!Number.isInteger(n)) throw new Error(`Invalid integer value: ${v}`);
        return n;
      };

      await client.query(
        `INSERT INTO term_records (student_id, class, term, session, times_present, times_absent, total_days, form_teacher_comment, principal_comment)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (student_id, term, session)
         DO UPDATE SET
           times_present = COALESCE(EXCLUDED.times_present, term_records.times_present),
           times_absent = COALESCE(EXCLUDED.times_absent, term_records.times_absent),
           total_days = COALESCE(EXCLUDED.total_days, term_records.total_days),
           form_teacher_comment = COALESCE(EXCLUDED.form_teacher_comment, term_records.form_teacher_comment),
           principal_comment = COALESCE(EXCLUDED.principal_comment, term_records.principal_comment)`,
        [studentIdInt, className, term, session, toIntOrNull(r.times_present), toIntOrNull(r.times_absent), toIntOrNull(r.total_days), r.form_teacher_comment ?? null, r.principal_comment ?? null]
      );
    }
    await client.query('COMMIT');
    res.json({ success: true, saved: records.length });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(400).json({ error: err.message || 'Failed to save term records' });
  } finally {
    client.release();
  }
});

router.post('/upload-photo', (req, res, next) => {
  upload.single('photo')(req, res, async (err) => {
    if (err) {
      if (isUploadRejection(err)) {
        return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That photo is too large (maximum 5 MB).' : err.message });
      }
      console.error('Photo upload failed:', err);
      return res.status(500).json({ error: 'Upload failed. Please try again.' });
    }

    let { student_id, class: className } = req.body;
    let teacher_id = req.user.id;
    if (!student_id || !className || !teacher_id) return res.status(400).json({ error: 'Missing required fields' });
    if (!req.file) return res.status(400).json({ error: 'No photo received.' });

    student_id = parseInt(student_id, 10);
    teacher_id = parseInt(teacher_id, 10);
    if (isNaN(student_id) || isNaN(teacher_id)) return res.status(400).json({ error: 'IDs must be numbers' });

    try {
      // The file is already stored by the time we get here, so if the request is not allowed
      // we remove it again instead of leaving stray uploads behind.
      const discardUpload = () => (req.file && req.file.filename
        ? cloudinary.uploader.destroy(req.file.filename).catch(() => {})
        : Promise.resolve());

      if (!(await isFormTeacherOf(teacher_id, className))) {
        await discardUpload();
        return res.status(403).json({ error: 'Not the form teacher' });
      }

      const cloudUrl = req.file.path || req.file.secure_url;
      if (!cloudUrl) throw new Error('Cloudinary did not return a path.');

      const updated = await pool.query(
        'UPDATE students SET photo_url = $1 WHERE id = $2 AND school_id = $3 AND class = $4',
        [cloudUrl, student_id, req.user.school_id, className]
      );
      if (updated.rowCount === 0) {
        await discardUpload();
        return res.status(404).json({ error: 'Student not found in this class' });
      }
      return res.json({ success: true, photo_url: cloudUrl });
    } catch (dbOrLogicErr) {
      return res.status(500).json({ error: 'Failed to save photo: ' + (dbOrLogicErr.message || dbOrLogicErr) });
    }
  });
});

module.exports = router;