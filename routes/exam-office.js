const bcrypt = require('bcrypt');
const { generateTempPassword, checkNewPassword } = require('../utils/passwords');
const express = require('express');
const router = express.Router();
const { requireAuth, createToken, passwordVersion, invalidatePrincipal } = require('../utils/auth');
const { loginProtection } = require('../utils/rateLimit');
const { getActiveTermSession, normalizeSession, normalizeTerm } = require('../utils/activeTerm');
const { classInTermSql } = require('../utils/classInTerm');
const pool = require('../db/pool');
const multer = require('multer');
const XLSX = require('xlsx');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

function friendlyDeleteError(err, whatYoureDeleting) {
  if (err.code === '23503') {
    return `Can't delete this ${whatYoureDeleting} — it's already linked to existing records (scores, assignments, etc). Remove those first.`;
  }
  return `Failed to delete ${whatYoureDeleting}`;
}

// ==========================================
// LOGIN & SETTINGS
// ==========================================
router.post('/login', loginProtection((req) => req.body && req.body.email), async (req, res) => {
  const { email, password, school_code } = req.body;
  
  if (!email || !password) return res.status(400).json({ error: 'email and password are required' });
  if (!school_code) return res.status(400).json({ error: 'School Code is required' });

  try {
    const schoolRes = await pool.query('SELECT id, status, name, code FROM schools WHERE code = $1', [school_code.trim().toUpperCase()]);
    if (schoolRes.rows.length === 0) return res.status(404).json({ error: 'Invalid School Code' });
    
    const school = schoolRes.rows[0];
    if (school.status === 'suspended') {
      return res.status(403).json({ error: 'This school\'s subscription has been suspended.' });
    }

    const { rows } = await pool.query(
      `SELECT id, name, email, password_hash, school_id, must_change_password FROM exam_officers
       WHERE lower(email) = lower($1) AND school_id = $2`,
      [String(email).trim(), school.id]
    );
    
    if (rows.length === 0) return res.status(401).json({ error: 'Incorrect email or password' });

    const officer = rows[0];
    const isMatch = await bcrypt.compare(password, officer.password_hash);
    if (!isMatch) return res.status(401).json({ error: 'Incorrect email or password' });

    const token = createToken({ sub: officer.id, role: 'exam_officer', sid: school.id, pv: passwordVersion(officer.password_hash) });
    delete officer.password_hash;

    res.json({ officer, school: { id: school.id, name: school.name, code: school.code }, token });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// Every route below needs a logged-in exam officer. The school and the officer come from the
// signed token (req.user), never from what the browser sends.
router.use(requireAuth('exam_officer'));

// New session class placement (class-by-class upload of the reshuffled lists)
router.use('/placement', require('./placement'));

router.get('/settings', async (req, res) => {
  const school_id = req.user.school_id;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });
  try {
    const { term, session, configured } = await getActiveTermSession(pool, school_id);
    res.json({ settings: { current_term: term, current_session: session, configured } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load school settings' });
  }
});

router.post('/settings', async (req, res) => {
  const school_id = req.user.school_id;
  if (!req.body.current_term || !req.body.current_session || !school_id) {
    return res.status(400).json({ error: 'current_term, current_session and school_id are required' });
  }
  // Only the three real terms and a YYYY/YYYY session are accepted, because results
  // are stored under these exact text values. "2026-27" or "first term " would
  // silently split a school's results across different sessions.
  const current_term = normalizeTerm(req.body.current_term);
  const current_session = normalizeSession(req.body.current_session);
  if (!current_term) {
    return res.status(400).json({ error: 'Term must be First Term, Second Term or Third Term.' });
  }
  if (!current_session) {
    return res.status(400).json({ error: 'Session must look like 2026/2027 (the second year is the first year plus one).' });
  }
  try {
    const checkRes = await pool.query('SELECT id FROM school_settings WHERE school_id = $1 LIMIT 1', [school_id]);
    
    let rows;
    if (checkRes.rows.length > 0) {
      const updateRes = await pool.query(
        `UPDATE school_settings SET current_term = $1, current_session = $2, updated_at = NOW() WHERE school_id = $3 RETURNING current_term, current_session`,
        [current_term, current_session, school_id]
      );
      rows = updateRes.rows;
    } else {
      const insertRes = await pool.query(
        `INSERT INTO school_settings (current_term, current_session, school_id) VALUES ($1, $2, $3) RETURNING current_term, current_session`,
        [current_term, current_session, school_id]
      );
      rows = insertRes.rows;
    }
    res.json({ success: true, settings: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update school settings' });
  }
});

router.post('/term-records', async (req, res) => {
  const school_id = req.user.school_id;
  let { student_id, term, session, principal_comment } = req.body;
  if (!student_id || !term || !session || !principal_comment) {
    return res.status(400).json({ error: 'student_id, term, session, and principal_comment are required' });
  }
  student_id = parseInt(student_id, 10);

  try {
    const studentRes = await pool.query(
      `SELECT ${classInTermSql('s', '$3', '$4')} AS class FROM students s WHERE s.id = $1 AND s.school_id = $2`,
      [student_id, school_id, term, session]
    );
    if (studentRes.rows.length === 0) return res.status(404).json({ error: 'Student not found in your school' });
    const studentClass = studentRes.rows[0].class || null;

    const { rows } = await pool.query(
      `INSERT INTO term_records (student_id, class, term, session, principal_comment, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (student_id, term, session)
       DO UPDATE SET principal_comment = $5, class = COALESCE(EXCLUDED.class, term_records.class), updated_at = NOW()
       RETURNING *`,
      [student_id, studentClass, term, session, principal_comment]
    );
    res.json({ termRecord: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to save principal comment override' });
  }
});

// ==========================================
// FEES
// ==========================================
router.get('/fee-status', async (req, res) => {
  const school_id = req.user.school_id;
  const { term, session, class: className, search, page = 1, pageSize = 25 } = req.query;
  if (!term || !session || !school_id) {
    return res.status(400).json({ error: 'term, session and school_id are required' });
  }

  const limit = Math.min(Number(pageSize) || 25, 100);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  const conditions = [`s.school_id = $1`];
  const params = [school_id];

  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(s.surname ILIKE $${params.length} OR s.first_name ILIKE $${params.length} OR s.middle_name ILIKE $${params.length} OR s.admission_no ILIKE $${params.length})`);
  }
  if (className) {
    params.push(className);
    conditions.push(`s.class = $${params.length}`);
  }
  const whereClause = `WHERE ${conditions.join(' AND ')}`;

  try {
    const countRes = await pool.query(`SELECT COUNT(*) FROM students s ${whereClause}`, params);
    const total = Number(countRes.rows[0].count);

    params.push(term, session, limit, offset);
    const { rows } = await pool.query(
      `SELECT s.id, s.surname, s.first_name, s.middle_name,
              CONCAT(s.surname, ' ', s.first_name, CASE WHEN s.middle_name IS NOT NULL AND s.middle_name != '' THEN CONCAT(' ', s.middle_name) ELSE '' END) AS name,
              s.admission_no, s.class,
              COALESCE(f.cleared, true) AS cleared
       FROM students s
       LEFT JOIN fee_status f
         ON f.student_id = s.id AND f.term = $${params.length - 3} AND f.session = $${params.length - 2}
       ${whereClause}
       ORDER BY s.class ASC, s.surname ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ students: rows, total, page: Number(page), pageSize: limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load fee status' });
  }
});

router.post('/fee-status', async (req, res) => {
  const school_id = req.user.school_id;
  let { student_id, term, session, cleared } = req.body;
  if (!student_id || !term || !session || typeof cleared !== 'boolean') {
    return res.status(400).json({ error: 'student_id, term, session and cleared (true/false) are required' });
  }
  student_id = parseInt(student_id, 10);

  try {
    const own = await pool.query('SELECT 1 FROM students WHERE id = $1 AND school_id = $2', [student_id, school_id]);
    if (own.rows.length === 0) return res.status(404).json({ error: 'Student not found in your school' });

    const { rows } = await pool.query(
      `INSERT INTO fee_status (student_id, term, session, cleared, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (student_id, term, session)
       DO UPDATE SET cleared = $4, updated_at = NOW()
       RETURNING *`,
      [student_id, term, session, cleared]
    );
    res.json({ feeStatus: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update fee status' });
  }
});

// ==========================================
// PINS & DEADLINES
// ==========================================
router.get('/pins', async (req, res) => {
  const school_id = req.user.school_id;
  const { status, search, page = 1, pageSize = 25 } = req.query;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  const limit = Math.min(Number(pageSize) || 25, 100);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  const conditions = [`p.school_id = $1`];
  const params = [school_id];

  if (status === 'unused') conditions.push(`p.student_id IS NULL`);
  if (status === 'active') conditions.push(`p.student_id IS NOT NULL AND p.uses_count < p.max_uses`);
  if (status === 'exhausted') conditions.push(`p.uses_count >= p.max_uses`);
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(p.code ILIKE $${params.length} OR s.admission_no ILIKE $${params.length} OR s.surname ILIKE $${params.length} OR s.first_name ILIKE $${params.length})`);
  }
  const whereClause = `WHERE ${conditions.join(' AND ')}`;

  try {
    const countRes = await pool.query(
      `SELECT COUNT(*) FROM result_pins p LEFT JOIN students s ON s.id = p.student_id ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0].count);

    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT p.id, p.code, p.max_uses, p.uses_count, p.created_at, p.first_used_at,
              s.surname AS student_surname, s.first_name AS student_first_name, s.middle_name AS student_middle_name,
              CONCAT(s.surname, ' ', s.first_name, CASE WHEN s.middle_name IS NOT NULL AND s.middle_name != '' THEN CONCAT(' ', s.middle_name) ELSE '' END) AS student_name,
              s.admission_no AS student_admission_no
       FROM result_pins p
       LEFT JOIN students s ON s.id = p.student_id
       ${whereClause}
       ORDER BY p.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ pins: rows, total, page: Number(page), pageSize: limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load PINs' });
  }
});

router.get('/deadline-overrides', async (req, res) => {
  const school_id = req.user.school_id;
  const { term, session } = req.query;
  if (!term || !session || !school_id) {
    return res.status(400).json({ error: 'term, session and school_id are required' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT d.id, d.class, t.id AS teacher_id, t.name AS teacher_name
       FROM deadline_overrides d
       JOIN teachers t ON t.id = d.teacher_id
       WHERE d.term = $1 AND d.session = $2 AND t.school_id = $3
       ORDER BY d.class ASC, t.name ASC`,
      [term, session, school_id]
    );
    res.json({ overrides: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load deadline overrides' });
  }
});

router.post('/deadline-overrides', async (req, res) => {
  const school_id = req.user.school_id;
  let { teacher_id, class: className, term, session } = req.body;
  if (!teacher_id || !className || !term || !session) {
    return res.status(400).json({ error: 'teacher_id, class, term and session are required' });
  }
  teacher_id = parseInt(teacher_id, 10);

  try {
    const own = await pool.query('SELECT 1 FROM teachers WHERE id = $1 AND school_id = $2', [teacher_id, school_id]);
    if (own.rows.length === 0) return res.status(404).json({ error: 'Teacher not found in your school' });

    const { rows } = await pool.query(
      `INSERT INTO deadline_overrides (teacher_id, class, term, session) VALUES ($1, $2, $3, $4)
       ON CONFLICT (teacher_id, class, term, session) DO NOTHING RETURNING *`,
      [teacher_id, className, term, session]
    );
    res.json({ override: rows[0] || { already_granted: true } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to grant extension' });
  }
});

router.delete('/deadline-overrides/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const id = parseInt(req.params.id, 10);
  try {
    const del = await pool.query('DELETE FROM deadline_overrides WHERE id = $1 AND teacher_id IN (SELECT id FROM teachers WHERE school_id = $2)', [id, school_id]);
    if (del.rowCount === 0) return res.status(404).json({ error: 'Not found in your school' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to revoke extension' });
  }
});

// ==========================================
// STUDENTS
// ==========================================
const STUDENT_STATUSES = ['active', 'graduated', 'withdrawn'];

router.get('/students', async (req, res) => {
  const school_id = req.user.school_id;
  const { search, class: className, status, page = 1, pageSize = 25 } = req.query;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  const limit = Math.min(Number(pageSize) || 25, 100);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  const conditions = [`school_id = $1`];
  const params = [school_id];

  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(surname ILIKE $${params.length} OR first_name ILIKE $${params.length} OR middle_name ILIKE $${params.length} OR admission_no ILIKE $${params.length})`);
  }
  if (className) {
    params.push(className);
    conditions.push(`class = $${params.length}`);
  }
  if (status) {
    if (!STUDENT_STATUSES.includes(status)) return res.status(400).json({ error: 'Status must be active, graduated or withdrawn' });
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  const whereClause = `WHERE ${conditions.join(' AND ')}`;

  try {
    const countRes = await pool.query(`SELECT COUNT(*) FROM students ${whereClause}`, params);
    const total = Number(countRes.rows[0].count);

    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT id, surname, first_name, middle_name,
              CONCAT(surname, ' ', first_name, CASE WHEN middle_name IS NOT NULL AND middle_name != '' THEN CONCAT(' ', middle_name) ELSE '' END) AS name,
              admission_no, class, photo_url, status, created_at
       FROM students
       ${whereClause}
       ORDER BY class ASC, surname ASC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    res.json({ students: rows, total, page: Number(page), pageSize: limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load students' });
  }
});

router.post('/students', async (req, res) => {
  const school_id = req.user.school_id;
  let { surname, first_name, middle_name, admission_no, class: className, term, session } = req.body;
  if (!surname || !first_name || !admission_no || !className || !school_id) {
    return res.status(400).json({ error: 'Missing required fields including school_id' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const existingRes = await client.query('SELECT id, class FROM students WHERE admission_no = $1 AND school_id = $2', [admission_no.trim(), school_id]);
    
    let studentId;
    
    if (existingRes.rows.length > 0) {
      const existing = existingRes.rows[0];
      
      if (existing.class === className) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Student with admission number ${admission_no} is already in ${className}` });
      }

      await client.query(
        `UPDATE students 
         SET surname = $1, first_name = $2, middle_name = $3, class = $4
         WHERE id = $5`,
        [surname.trim(), first_name.trim(), middle_name ? middle_name.trim() : null, className, existing.id]
      );
      studentId = existing.id;
      
    } else {
      const insertRes = await client.query(
        `INSERT INTO students (surname, first_name, middle_name, admission_no, class, school_id)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [surname.trim(), first_name.trim(), middle_name ? middle_name.trim() : null, admission_no.trim(), className, school_id]
      );
      studentId = insertRes.rows[0].id;
    }

    if (!term || !session) {
      const active = await getActiveTermSession(client, school_id);
      // Only fill in from the school's real settings, never from the date-based guess.
      if (active.configured) {
        term = term || active.term;
        session = session || active.session;
      }
    }

    if (term && session) {
      await client.query(
        `INSERT INTO student_term_enrollments (student_id, class, term, session, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         ON CONFLICT (student_id, term, session) 
         DO UPDATE SET class = $2, status = 'ACTIVE'`,
        [studentId, className, term, session]
      );
    }

    await client.query('COMMIT');
    
    const finalStudent = await pool.query('SELECT id, surname, first_name, middle_name, admission_no, class, photo_url FROM students WHERE id = $1', [studentId]);
    res.json({ student: finalStudent.rows[0], message: 'Student saved successfully' });
    
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Failed to save student' });
  } finally {
    client.release();
  }
});

router.delete('/students/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const id = parseInt(req.params.id, 10);
  try {
    const del = await pool.query('DELETE FROM students WHERE id = $1 AND school_id = $2', [id, school_id]);
    if (del.rowCount === 0) return res.status(404).json({ error: 'Not found in your school' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'student') });
  }
});

router.put('/students/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const id = parseInt(req.params.id, 10);
  const { surname, first_name, middle_name, admission_no, class: className, status } = req.body;
  if (!surname && !first_name && !middle_name && !admission_no && !className && !status) {
    return res.status(400).json({ error: 'Provide at least one student field to update' });
  }
  if (status !== undefined && !STUDENT_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Status must be active, graduated or withdrawn' });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE students SET
         surname = COALESCE($1, surname),
         first_name = COALESCE($2, first_name),
         middle_name = COALESCE($3, middle_name),
         admission_no = COALESCE($4, admission_no),
         class = COALESCE($5, class),
         status = COALESCE($8, status)
       WHERE id = $6 AND school_id = $7
       RETURNING id, surname, first_name, middle_name,
                 CONCAT(surname, ' ', first_name, CASE WHEN middle_name IS NOT NULL AND middle_name != '' THEN CONCAT(' ', middle_name) ELSE '' END) AS name,
                 admission_no, class, photo_url, status`,
      [
        surname?.trim() || null,
        first_name?.trim() || null,
        middle_name !== undefined ? (middle_name ? middle_name.trim() : null) : null,
        admission_no?.trim() || null,
        className || null,
        id,
        school_id,
        status || null
      ]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Student not found' });

    // Remember which class the student is in for the current term, so their old terms keep their old class.
    if (className) {
      const active = await getActiveTermSession(pool, school_id);
      if (active.configured) {
        await pool.query(
          `INSERT INTO student_term_enrollments (student_id, class, term, session)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (student_id, term, session) DO UPDATE SET class = EXCLUDED.class`,
          [id, className, active.term, active.session]
        );
      }
    }
    res.json({ student: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'A student with that admission number already exists' });
    console.error(err);
    res.status(500).json({ error: 'Failed to update student' });
  }
});

router.post('/students/bulk-import', upload.single('file'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No file received. Upload an .xlsx or .csv file.' });
  }

  const school_id = req.user.school_id;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  let rows;
  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
    rows = XLSX.utils.sheet_to_json(firstSheet, { defval: '' });
  } catch (err) {
    return res.status(400).json({ error: 'Could not read that file. Make sure it is a valid .xlsx or .csv file.' });
  }

  if (rows.length === 0) {
    return res.status(400).json({ error: 'The file has no rows to import.' });
  }

  let activeTerm;
  let activeSession;
  try {
    const active = await getActiveTermSession(pool, school_id);
    activeTerm = active.term;
    activeSession = active.session;
  } catch (e) {
    return res.status(500).json({ error: 'Could not read the school\'s current term and session.' });
  }

  const normalize = (key) => String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  function extractField(row, candidates) {
    const keys = Object.keys(row);
    for (const key of keys) {
      if (candidates.includes(normalize(key))) return String(row[key]).trim();
    }
    return '';
  }

  const results = { processed: 0, skipped: [] };

  for (let i = 0; i < rows.length; i++) {
    const rowNum = i + 2;
    const row = rows[i];

    let surname = extractField(row, ['surname', 'last name', 'familyname']);
    let firstName = extractField(row, ['firstname', 'first name', 'givenname']);
    let middleName = extractField(row, ['middlename', 'middle name', 'othername']);
    let admissionNo = extractField(row, ['admissionno', 'admno', 'admissionnumber']);
    const className = extractField(row, ['class']);

    if (!surname || !firstName) {
      const fullName = extractField(row, ['name', 'studentname', 'fullname']);
      if (fullName) {
        const parts = fullName.split(/\s+/);
        if (parts.length >= 2) {
          surname = parts[0];
          firstName = parts[1];
          if (parts.length > 2) middleName = parts.slice(2).join(' ');
        } else if (parts.length === 1) {
          surname = parts[0];
          firstName = '';
        }
      }
    }

    if (!surname || !firstName || !className) {
      results.skipped.push({ row: rowNum, reason: 'Missing surname, first name, or class' });
      continue;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (!admissionNo) {
        const year = new Date().getFullYear();
        const random = Math.floor(1000 + Math.random() * 9000);
        admissionNo = `ADM-${year}-${random}`;
      }

      const existingRes = await client.query('SELECT id, class FROM students WHERE admission_no = $1 AND school_id = $2', [admissionNo, school_id]);
      
      let studentId;

      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];
        
        if (existing.class === className) {
          await client.query('ROLLBACK');
          results.skipped.push({ row: rowNum, reason: `Student is already in ${className}` });
          continue;
        }

        await client.query(
          `UPDATE students SET surname = $1, first_name = $2, middle_name = $3, class = $4 WHERE id = $5`,
          [surname, firstName, middleName || null, className, existing.id]
        );
        studentId = existing.id;
        
      } else {
        const studentRes = await client.query(
          `INSERT INTO students (surname, first_name, middle_name, admission_no, class, school_id) 
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [surname, firstName, middleName || null, admissionNo, className, school_id]
        );
        studentId = studentRes.rows[0].id;
      }

      await client.query(
        `INSERT INTO student_term_enrollments (student_id, class, term, session, status)
         VALUES ($1, $2, $3, $4, 'ACTIVE')
         ON CONFLICT (student_id, term, session) 
         DO UPDATE SET class = $2, status = 'ACTIVE'`,
        [studentId, className, activeTerm, activeSession]
      );

      await client.query('COMMIT');
      results.processed++;
    } catch (err) {
      await client.query('ROLLBACK');
      console.error(`BULK IMPORT FAILED — Row ${rowNum}:`, err.message, '| Code:', err.code);
      results.skipped.push({ row: rowNum, reason: `DB Error: ${err.message}` });
    } finally {
      client.release();
    }
  }

  res.json(results);
});

// ==========================================
// SUBJECTS / TEACHERS / CLASSES
// ==========================================
router.get('/subjects', async (req, res) => {
  const school_id = req.user.school_id;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  try {
    const { rows } = await pool.query('SELECT * FROM subjects WHERE school_id = $1 ORDER BY name ASC', [school_id]);
    res.json({ subjects: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load subjects' });
  }
});

router.post('/subjects', async (req, res) => {
  const school_id = req.user.school_id;
  const { name } = req.body;
  if (!name || !school_id) return res.status(400).json({ error: 'name and school_id are required' });
  
  try {
    const { rows } = await pool.query(
      'INSERT INTO subjects (name, school_id) VALUES ($1, $2) RETURNING *',
      [name.trim(), school_id]
    );
    res.json({ subject: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'That subject already exists' });
    console.error(err);
    res.status(500).json({ error: 'Failed to add subject' });
  }
});

router.delete('/subjects/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const id = parseInt(req.params.id, 10);
  try {
    const del = await pool.query('DELETE FROM subjects WHERE id = $1 AND school_id = $2', [id, school_id]);
    if (del.rowCount === 0) return res.status(404).json({ error: 'Not found in your school' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'subject') });
  }
});

router.get('/teachers', async (req, res) => {
  const school_id = req.user.school_id;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  try {
    const { rows } = await pool.query('SELECT id, name, email, created_at FROM teachers WHERE school_id = $1 ORDER BY name ASC', [school_id]);
    res.json({ teachers: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load teachers' });
  }
});

router.post('/teachers', async (req, res) => {
  const school_id = req.user.school_id;
  const { name, email, password } = req.body;
  if (!name || !email || !password || !school_id) {
    return res.status(400).json({ error: 'name, email, password and school_id are required' });
  }
  if (String(password).length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }
  
  try {
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const { rows } = await pool.query(
      'INSERT INTO teachers (name, email, password_hash, school_id, must_change_password) VALUES ($1, $2, $3, $4, true) RETURNING id, name, email',
      [name.trim(), email.trim(), hashedPassword, school_id]
    );
    res.json({ teacher: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'A teacher with that email already exists' });
    console.error(err);
    res.status(500).json({ error: 'Failed to add teacher' });
  }
});

router.delete('/teachers/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const id = parseInt(req.params.id, 10);
  try {
    const del = await pool.query('DELETE FROM teachers WHERE id = $1 AND school_id = $2', [id, school_id]);
    if (del.rowCount === 0) return res.status(404).json({ error: 'Not found in your school' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'teacher') });
  }
});

const VALID_LEVELS = ['JSS1', 'JSS2', 'JSS3', 'SS1', 'SS2', 'SS3'];
const VALID_ARMS = ['A', 'B', 'C', 'D', 'E'];

router.get('/classes', async (req, res) => {
  const school_id = req.user.school_id;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  try {
    const { rows } = await pool.query('SELECT * FROM classes WHERE school_id = $1 ORDER BY level ASC, arm ASC', [school_id]);
    res.json({ classes: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load classes' });
  }
});

router.post('/classes', async (req, res) => {
  const school_id = req.user.school_id;
  const { level, arm } = req.body;
  if (!VALID_LEVELS.includes(level) || !VALID_ARMS.includes(arm) || !school_id) {
    return res.status(400).json({ error: 'level, arm and school_id are required' });
  }
  const name = `${level}${arm}`;
  try {
    const { rows } = await pool.query(
      'INSERT INTO classes (level, arm, name, school_id) VALUES ($1, $2, $3, $4) RETURNING *',
      [level, arm, name, school_id]
    );
    res.json({ class: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: `${name} already exists` });
    console.error(err);
    res.status(500).json({ error: 'Failed to add class' });
  }
});

router.delete('/classes/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const id = parseInt(req.params.id, 10);
  try {
    const del = await pool.query('DELETE FROM classes WHERE id = $1 AND school_id = $2', [id, school_id]);
    if (del.rowCount === 0) return res.status(404).json({ error: 'Not found in your school' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'class') });
  }
});

// ==========================================
// ASSIGNMENTS & FORM TEACHERS
// ==========================================
router.get('/assignments', async (req, res) => {
  const school_id = req.user.school_id;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  try {
    const { rows } = await pool.query(
      `SELECT ts.id, ts.class, t.id AS teacher_id, t.name AS teacher_name, sub.id AS subject_id, sub.name AS subject_name
       FROM teacher_subjects ts
       JOIN teachers t ON t.id = ts.teacher_id
       JOIN subjects sub ON sub.id = ts.subject_id
       WHERE t.school_id = $1
       ORDER BY ts.class ASC, t.name ASC`,
      [school_id]
    );
    res.json({ assignments: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load assignments' });
  }
});

router.post('/assignments', async (req, res) => {
  const school_id = req.user.school_id;
  let { teacher_id, subject_id, class: className } = req.body;
  if (!teacher_id || !subject_id || !className) {
    return res.status(400).json({ error: 'teacher_id, subject_id and class are required' });
  }
  teacher_id = parseInt(teacher_id, 10);
  subject_id = parseInt(subject_id, 10);

  try {
    const { rows } = await pool.query(
      `INSERT INTO teacher_subjects (teacher_id, subject_id, class)
       SELECT t.id, sub.id, $3 FROM teachers t, subjects sub
        WHERE t.id = $1 AND t.school_id = $4 AND sub.id = $2 AND sub.school_id = $4
       RETURNING *`,
      [teacher_id, subject_id, className, school_id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Teacher or subject not found in your school' });
    res.json({ assignment: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'That teacher is already assigned to this subject and class' });
    console.error(err);
    res.status(500).json({ error: 'Failed to add assignment' });
  }
});

router.delete('/assignments/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const id = parseInt(req.params.id, 10);
  try {
    const del = await pool.query('DELETE FROM teacher_subjects WHERE id = $1 AND teacher_id IN (SELECT id FROM teachers WHERE school_id = $2)', [id, school_id]);
    if (del.rowCount === 0) return res.status(404).json({ error: 'Not found in your school' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'assignment') });
  }
});

router.get('/form-teachers', async (req, res) => {
  const school_id = req.user.school_id;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  try {
    const { rows } = await pool.query(
      `SELECT ftc.id, ftc.class, t.id AS teacher_id, t.name AS teacher_name
       FROM form_teacher_classes ftc
       JOIN teachers t ON t.id = ftc.teacher_id
       WHERE t.school_id = $1
       ORDER BY ftc.class ASC`,
      [school_id]
    );
    res.json({ formTeachers: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load form teachers' });
  }
});

router.post('/form-teachers', async (req, res) => {
  const school_id = req.user.school_id;
  let { teacher_id, class: className } = req.body;
  if (!teacher_id || !className) {
    return res.status(400).json({ error: 'teacher_id and class are required' });
  }
  teacher_id = parseInt(teacher_id, 10);

  try {
    // school_id is NOT NULL on this table; take it from the teacher so a
    // class can never be assigned a teacher from a different school.
    const { rows } = await pool.query(
      `INSERT INTO form_teacher_classes (teacher_id, class, school_id)
       SELECT t.id, $2, t.school_id FROM teachers t WHERE t.id = $1 AND t.school_id = $3
       RETURNING *`,
      [teacher_id, className, school_id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Teacher not found' });
    res.json({ formTeacher: rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'This class already has a form teacher — remove them first' });
    console.error(err);
    res.status(500).json({ error: 'Failed to assign form teacher' });
  }
});

router.delete('/form-teachers/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const id = parseInt(req.params.id, 10);
  try {
    const del = await pool.query('DELETE FROM form_teacher_classes WHERE id = $1 AND school_id = $2', [id, school_id]);
    if (del.rowCount === 0) return res.status(404).json({ error: 'Not found in your school' });
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: friendlyDeleteError(err, 'form teacher assignment') });
  }
});
// ==========================================
// CHANGE PASSWORD
// ==========================================
router.put('/change-password', async (req, res) => {
  const school_id = req.user.school_id;
  const { current_password, new_password } = req.body;
  const officer_id = req.user.id;
  
  if (!current_password || !new_password) {
    return res.status(400).json({ error: 'All fields are required' });
  }

  try {
    const { rows } = await pool.query('SELECT password_hash FROM exam_officers WHERE id = $1', [officer_id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Officer not found' });

    const isMatch = await bcrypt.compare(current_password, rows[0].password_hash);
    if (!isMatch) return res.status(401).json({ error: 'Current password is incorrect' });

    const passwordProblem = checkNewPassword(new_password, current_password);
    if (passwordProblem) return res.status(400).json({ error: passwordProblem });

    const salt = await bcrypt.genSalt(10);
    const newHash = await bcrypt.hash(new_password, salt);

    await pool.query('UPDATE exam_officers SET password_hash = $1, must_change_password = false WHERE id = $2', [newHash, officer_id]);
    
    invalidatePrincipal('exam_officer', officer_id);
    // The old token carried the old password fingerprint, so send a fresh one.
    const token = createToken({ sub: officer_id, role: 'exam_officer', sid: req.user.school_id, pv: passwordVersion(newHash) });
    res.json({ success: true, message: 'Password updated successfully', token });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to change password' });
  }
});
// ==========================================
// RESET TEACHER PASSWORD
// ==========================================
router.put('/teachers/:id/reset-password', async (req, res) => {
  const teacherId = parseInt(req.params.id, 10);
  const schoolId = req.user.school_id;

  if (!schoolId) return res.status(400).json({ error: 'school_id is required' });

  try {
    // 1. Verify the teacher belongs to this school
    const checkRes = await pool.query(
      'SELECT id FROM teachers WHERE id = $1 AND school_id = $2',
      [teacherId, schoolId]
    );
    if (checkRes.rows.length === 0) {
      return res.status(404).json({ error: 'Teacher not found in your school' });
    }

    // 2. A random one-time password (never a fixed default like "password123")
    const temporaryPassword = generateTempPassword();
    const salt = await bcrypt.genSalt(10);
    const newHash = await bcrypt.hash(temporaryPassword, salt);

    // 3. Save it, and make the teacher choose their own at next login
    await pool.query(
      'UPDATE teachers SET password_hash = $1, must_change_password = true WHERE id = $2 AND school_id = $3',
      [newHash, teacherId, schoolId]
    );
    invalidatePrincipal('teacher', teacherId);   // their old sessions stop working immediately

    // The temporary password is only ever shown here, once. It is not stored in readable form.
    res.json({
      success: true,
      temporary_password: temporaryPassword,
      message: 'Password reset. Give the teacher the temporary password; they will be asked to choose a new one at login.'
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});
// ==========================================
// UPDATE TEACHER
// ==========================================
router.put('/teachers/:id', async (req, res) => {
  const school_id = req.user.school_id;
  const teacherId = parseInt(req.params.id, 10);
  const { name, email } = req.body;

  if (!name || !email || !school_id) {
    return res.status(400).json({ error: 'name, email and school_id are required' });
  }

  try {
    // Ensure the teacher belongs to this school before updating
    const result = await pool.query(
      `UPDATE teachers SET name = $1, email = $2 
       WHERE id = $3 AND school_id = $4 
       RETURNING id, name, email`,
      [name.trim(), email.trim(), teacherId, school_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Teacher not found in your school' });
    }

    res.json({ teacher: result.rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'A teacher with that email already exists' });
    }
    console.error(err);
    res.status(500).json({ error: 'Failed to update teacher' });
  }
});

module.exports = router;