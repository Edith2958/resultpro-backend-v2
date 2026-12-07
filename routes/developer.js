const bcrypt = require('bcrypt');
const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const crypto = require('crypto');
const { createToken, requireAuth, passwordVersion, safeEqual, invalidatePrincipal, invalidateSchool } = require('../utils/auth');
const { loginProtection } = require('../utils/rateLimit');
const { getSchoolProfile } = require('../utils/schoolInfo');
const { getActiveTermSession } = require('../utils/activeTerm');
const { publicBaseUrl } = require('../utils/security');

const requireDeveloper = requireAuth('developer');
const { generateTempPassword } = require('../utils/passwords');

// ==========================================
// DEVELOPER LOGIN
// ==========================================
router.post('/login', loginProtection((req) => req.body && req.body.email), async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password || typeof email !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'email and password are required' });
  }
  try {
    const { rows } = await pool.query(
      `SELECT id, name, email, password_hash FROM developer_admins WHERE lower(email) = lower($1)`,
      [email.trim()]
    );
    const admin = rows[0];

    let ok = false;
    let upgrade = false;
    if (admin && admin.password_hash) {
      if (admin.password_hash.startsWith('$2')) {
        ok = await bcrypt.compare(password, admin.password_hash);
      } else {
        // Older accounts stored the password as plain text. Accept it once, then store a hash.
        ok = safeEqual(admin.password_hash, password);
        upgrade = ok;
      }
    }
    if (!ok) return res.status(401).json({ error: 'Incorrect email or password' });

    let currentHash = admin.password_hash;
    if (upgrade) {
      currentHash = await bcrypt.hash(password, 10);
      await pool.query('UPDATE developer_admins SET password_hash = $1 WHERE id = $2', [currentHash, admin.id]);
    }

    res.json({
      admin: { id: admin.id, name: admin.name, email: admin.email },
      token: createToken({ sub: admin.id, role: 'developer', pv: passwordVersion(currentHash) })
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Login failed' });
  }
});

// ==========================================
// PIN MANAGEMENT (Now tied to schools)
// ==========================================
function generatePinCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  const bytes = crypto.randomBytes(9);
  for (let i = 0; i < 9; i++) {
    code += chars[bytes[i] % chars.length];
  }
  return code;
}

router.post('/pins/generate', requireDeveloper, async (req, res) => {
  const { count, max_uses = 5, school_id } = req.body;
  
  if (!school_id) return res.status(400).json({ error: 'school_id is required to generate PINs' });

  const howMany = Number(count);
  if (!howMany || howMany < 1 || howMany > 1000 || !Number.isInteger(howMany)) {
    return res.status(400).json({ error: 'count must be between 1 and 1000' });
  }

  const maxUsesInt = Number(max_uses);
  if (!Number.isInteger(maxUsesInt) || maxUsesInt < 1) {
    return res.status(400).json({ error: 'max_uses must be a positive integer' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const generated = [];

    const uniqueCodes = new Set();
    while (uniqueCodes.size < howMany) {
      uniqueCodes.add(generatePinCode());
    }

    for (const code of uniqueCodes) {
      const { rows } = await client.query(
        `INSERT INTO result_pins (code, max_uses, uses_count, generated_by, school_id) 
         VALUES ($1, $2, 0, $3, $4) 
         ON CONFLICT (code) DO NOTHING 
         RETURNING *`,
        [code, maxUsesInt, req.user.id, school_id]
      );

      if (rows.length > 0) {
        generated.push(rows[0]);
      }
    }

    await client.query('COMMIT');
    res.json({ pins: generated });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Failed to generate PINs' });
  } finally {
    client.release();
  }
});

router.get('/pins', requireDeveloper, async (req, res) => {
  const { status, search, page = 1, pageSize = 25, school_id } = req.query;
  
  if (!school_id) return res.status(400).json({ error: 'school_id is required to view PINs' });

  const limit = Math.min(Number(pageSize) || 25, 100);
  const offset = (Math.max(Number(page) || 1, 1) - 1) * limit;

  // Start by filtering by the school that generated the PIN
  const conditions = [`p.school_id = $1`];
  const params = [school_id];

  if (status === 'unused') conditions.push(`p.student_id IS NULL`);
  if (status === 'active') conditions.push(`p.student_id IS NOT NULL AND p.uses_count < p.max_uses`);
  if (status === 'exhausted') conditions.push(`p.uses_count >= p.max_uses`);
  
  if (search) {
    params.push(`%${search}%`);
    conditions.push(`(p.code ILIKE $${params.length} OR s.admission_no ILIKE $${params.length})`);
  }
  
  const whereClause = `WHERE ${conditions.join(' AND ')}`;

  try {
    const countRes = await pool.query(
      `SELECT COUNT(*) FROM result_pins p LEFT JOIN students s ON s.id = p.student_id ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0].count);

    params.push(limit, offset);
    const limitIndex = params.length - 1;
    const offsetIndex = params.length;

    const { rows } = await pool.query(
      `SELECT p.id, p.code, p.max_uses, p.uses_count, p.created_at, p.first_used_at,
              s.surname AS student_name, s.admission_no AS student_admission_no
       FROM result_pins p
       LEFT JOIN students s ON s.id = p.student_id
       ${whereClause}
       ORDER BY p.created_at DESC
       LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      params
    );

    res.json({ pins: rows, total, page: Number(page), pageSize: limit });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load PINs' });
  }
});

// ==========================================
// MULTI-SCHOOL (SAAS) MANAGEMENT
// ==========================================

// Get all schools
router.get('/schools', requireDeveloper, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM schools ORDER BY created_at DESC');
    res.json({ schools: rows });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load schools' });
  }
});

// Create a new school
router.post('/schools', requireDeveloper, async (req, res) => {
  const { name, code, admin_email, admin_password } = req.body;
  
  if (!name || !code || !admin_email || !admin_password) {
    return res.status(400).json({ error: 'School name, code, admin email, and admin password are required' });
  }
  
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 1. Create the school
    const schoolRes = await client.query(
      `INSERT INTO schools (name, code) VALUES ($1, $2) RETURNING *`,
      [name.trim(), code.trim().toUpperCase()]
    );
    const school = schoolRes.rows[0];

    // 2. Hash the admin password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(admin_password, salt);

    // 3. Create the first Exam Officer for this school
    await client.query(
      `INSERT INTO exam_officers (name, email, password_hash, school_id, must_change_password)
       VALUES ($1, $2, $3, $4, true)`,
      [name + ' Admin', admin_email.trim(), hashedPassword, school.id]
    );

    await client.query('COMMIT');
    res.json({ school });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') return res.status(400).json({ error: 'That School Code or Admin Email is already taken' });
    console.error(err);
    res.status(500).json({ error: 'Failed to create school' });
  } finally {
    client.release();
  }
});

// Toggle school status (Suspend / Activate)
router.put('/schools/:id/status', requireDeveloper, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { status } = req.body;
  
  if (!['active', 'suspended'].includes(status)) {
    return res.status(400).json({ error: 'Status must be active or suspended' });
  }

  try {
    const { rows } = await pool.query(
      'UPDATE schools SET status = $1 WHERE id = $2 RETURNING *',
      [status, id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'School not found' });
    invalidateSchool(id);   // suspending (or re-activating) takes effect for its users straight away
    res.json({ school: rows[0] });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update status' });
  }
});
// Delete a school permanently
router.delete('/schools/:id', requireDeveloper, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    // Because of ON DELETE CASCADE in the database, deleting the school
    // will automatically delete all their students, teachers, exams, etc.
    const { rows } = await pool.query('DELETE FROM schools WHERE id = $1 RETURNING *', [id]);
    
    if (rows.length === 0) return res.status(404).json({ error: 'School not found' });
    
    res.json({ success: true, message: 'School deleted.' });
  } catch (err) {
    // The database refuses to delete a school that still has students, teachers, an exam
    // officer or any other records pointing at it. That is a safety feature: say so clearly.
    if (err.code === '23503') {
      return res.status(409).json({
        error: 'This school still has accounts or records (exam officer, teachers, students, scores...). Suspend it instead, or remove its data first.'
      });
    }
    console.error(err);
    res.status(500).json({ error: 'Failed to delete school' });
  }
});
// Public route for the Gateway to verify a school code
router.get('/public/school-lookup', async (req, res) => {
  const { code } = req.query;
  if (!code) return res.status(400).json({ error: 'School code is required' });

  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.name, s.status, st.logo_url 
       FROM schools s
       LEFT JOIN school_settings st ON st.school_id = s.id
       WHERE s.code = $1`,
      [code.trim().toUpperCase()]
    );
    
    if (rows.length === 0) return res.status(404).json({ error: 'School not found' });
    
    const school = rows[0];
    if (school.status === 'suspended') {
      return res.status(403).json({ error: 'This school\'s subscription is suspended.' });
    }

    res.json({ school });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Lookup failed' });
  }
});
// ==========================================
// RESET EXAM OFFICER PASSWORD
// ==========================================
router.put('/schools/:schoolId/reset-admin-password', requireDeveloper, async (req, res) => {
  const schoolId = parseInt(req.params.schoolId, 10);
  const { admin_email } = req.body;

  if (!admin_email) return res.status(400).json({ error: 'admin_email is required' });

  try {
    // 1. A random one-time password (not a fixed default such as "password123")
    const temporaryPassword = generateTempPassword();
    const newHash = await bcrypt.hash(temporaryPassword, 10);

    // 2. Update the officer, who must choose a new password at next login
    const result = await pool.query(
      `UPDATE exam_officers SET password_hash = $1, must_change_password = true
       WHERE lower(email) = lower($2) AND school_id = $3 RETURNING id, name, email`,
      [newHash, admin_email.trim(), schoolId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Exam officer not found for this school' });
    }

    invalidatePrincipal('exam_officer', result.rows[0].id);   // their old sessions stop working immediately

    res.json({
      success: true,
      temporary_password: temporaryPassword,
      message: 'Password reset. Give the officer the temporary password; they must choose a new one at login.',
      officer: result.rows[0]
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to reset password' });
  }
});

// ==========================================
// DASHBOARD STATISTICS
// ==========================================
// All counts use ::int so the database driver returns numbers, not strings.
router.get('/stats', requireDeveloper, async (req, res) => {
  try {
    const [schoolsRes, resultsRes, midRes, growthRes, undatedRes] = await Promise.all([
      pool.query(
        `SELECT s.id, s.name, s.code, s.status, s.created_at,
                ss.current_term, ss.current_session,
                COALESCE(st.n, 0)  AS students,
                COALESCE(tc.n, 0)  AS teachers,
                COALESCE(cl.n, 0)  AS classes,
                COALESCE(sb.n, 0)  AS subjects,
                COALESCE(p.total, 0)     AS pins_total,
                COALESCE(p.used, 0)      AS pins_used,
                COALESCE(p.exhausted, 0) AS pins_exhausted
           FROM schools s
           LEFT JOIN school_settings ss ON ss.school_id = s.id
           LEFT JOIN (SELECT school_id, COUNT(*)::int AS n FROM students GROUP BY school_id) st ON st.school_id = s.id
           LEFT JOIN (SELECT school_id, COUNT(*)::int AS n FROM teachers GROUP BY school_id) tc ON tc.school_id = s.id
           LEFT JOIN (SELECT school_id, COUNT(*)::int AS n FROM classes  GROUP BY school_id) cl ON cl.school_id = s.id
           LEFT JOIN (SELECT school_id, COUNT(*)::int AS n FROM subjects GROUP BY school_id) sb ON sb.school_id = s.id
           LEFT JOIN (SELECT school_id,
                             COUNT(*)::int AS total,
                             (COUNT(*) FILTER (WHERE uses_count > 0))::int AS used,
                             (COUNT(*) FILTER (WHERE uses_count >= max_uses))::int AS exhausted
                        FROM result_pins GROUP BY school_id) p ON p.school_id = s.id
          ORDER BY COALESCE(st.n, 0) DESC, s.name`
      ),
      // Full-term scores entered for each school's CURRENT term and session
      pool.query(
        `SELECT stu.school_id,
                COUNT(DISTINCT r.student_id)::int AS students_with_results,
                COUNT(*)::int AS result_rows,
                MAX(r.updated_at) AS last_entry
           FROM results r
           JOIN students stu ON stu.id = r.student_id
           JOIN school_settings ss ON ss.school_id = stu.school_id
                                  AND ss.current_term = r.term AND ss.current_session = r.session
          GROUP BY stu.school_id`
      ),
      pool.query(
        `SELECT stu.school_id,
                COUNT(DISTINCT m.student_id)::int AS students_with_midterm,
                MAX(m.updated_at) AS last_entry
           FROM mid_term_results m
           JOIN students stu ON stu.id = m.student_id
           JOIN school_settings ss ON ss.school_id = stu.school_id
                                  AND ss.current_term = m.term AND ss.current_session = m.session
          GROUP BY stu.school_id`
      ),
      pool.query(
        `SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS month, COUNT(*)::int AS students
           FROM students
          WHERE created_at >= date_trunc('month', now()) - interval '11 months'
          GROUP BY 1 ORDER BY 1`
      ),
      pool.query('SELECT COUNT(*)::int AS n FROM students WHERE created_at IS NULL')
    ]);

    const full = new Map(resultsRes.rows.map((r) => [r.school_id, r]));
    const mid = new Map(midRes.rows.map((r) => [r.school_id, r]));

    const schools = schoolsRes.rows.map((s) => {
      const f = full.get(s.id) || {};
      const m = mid.get(s.id) || {};
      const latest = [f.last_entry, m.last_entry].filter(Boolean).map((d) => new Date(d).getTime());
      return {
        ...s,
        students_with_results: f.students_with_results || 0,
        result_rows: f.result_rows || 0,
        students_with_midterm: m.students_with_midterm || 0,
        results_pct: s.students ? Math.round((100 * (f.students_with_results || 0)) / s.students) : 0,
        midterm_pct: s.students ? Math.round((100 * (m.students_with_midterm || 0)) / s.students) : 0,
        last_activity: latest.length ? new Date(Math.max(...latest)).toISOString() : null,
        term_configured: Boolean(s.current_term && s.current_session)
      };
    });

    const sum = (key) => schools.reduce((total, s) => total + (s[key] || 0), 0);
    res.json({
      generated_at: new Date().toISOString(),
      totals: {
        schools: schools.length,
        active_schools: schools.filter((s) => s.status === 'active').length,
        suspended_schools: schools.filter((s) => s.status !== 'active').length,
        students: sum('students'),
        teachers: sum('teachers'),
        classes: sum('classes'),
        subjects: sum('subjects'),
        pins_total: sum('pins_total'),
        pins_used: sum('pins_used'),
        pins_exhausted: sum('pins_exhausted')
      },
      schools,
      growth: growthRes.rows,
      undated_students: undatedRes.rows[0].n
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load statistics' });
  }
});

// One school in detail: students per class, score progress per class, PINs, contacts.
router.get('/stats/schools/:id', requireDeveloper, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid school id' });
  try {
    const schoolRes = await pool.query(
      `SELECT s.id, s.name, s.code, s.status, s.created_at, ss.current_term, ss.current_session
         FROM schools s
         LEFT JOIN school_settings ss ON ss.school_id = s.id
        WHERE s.id = $1
        ORDER BY ss.id DESC
        LIMIT 1`,
      [id]
    );
    if (schoolRes.rows.length === 0) return res.status(404).json({ error: 'School not found' });
    const school = schoolRes.rows[0];

    const [classesRes, pinsRes, officersRes, teachersRes] = await Promise.all([
      pool.query(
        `SELECT stu.class AS class_name,
                COUNT(*)::int AS students,
                (COUNT(*) FILTER (WHERE EXISTS (
                   SELECT 1 FROM results r
                    WHERE r.student_id = stu.id AND r.term = $2::text AND r.session = $3::text)))::int AS with_results,
                (COUNT(*) FILTER (WHERE EXISTS (
                   SELECT 1 FROM mid_term_results m
                    WHERE m.student_id = stu.id AND m.term = $2::text AND m.session = $3::text)))::int AS with_midterm
           FROM students stu
          WHERE stu.school_id = $1
          GROUP BY stu.class
          ORDER BY stu.class`,
        [id, school.current_term, school.current_session]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total,
                (COUNT(*) FILTER (WHERE uses_count = 0))::int AS unused,
                (COUNT(*) FILTER (WHERE uses_count > 0 AND uses_count < max_uses))::int AS active,
                (COUNT(*) FILTER (WHERE uses_count >= max_uses))::int AS exhausted
           FROM result_pins WHERE school_id = $1`,
        [id]
      ),
      pool.query('SELECT name, email FROM exam_officers WHERE school_id = $1 ORDER BY id', [id]),
      pool.query(
        `SELECT COUNT(*)::int AS total,
                (COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM teacher_subjects x WHERE x.teacher_id = t.id)))::int AS with_subjects
           FROM teachers t WHERE t.school_id = $1`,
        [id]
      )
    ]);

    res.json({
      school,
      classes: classesRes.rows,
      pins: pinsRes.rows[0],
      officers: officersRes.rows,
      teachers: teachersRes.rows[0]
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load school statistics' });
  }
});


// ==========================================
// ID CARD PRINTING
// ==========================================
// The students of one school (optionally one class) for printing ID cards. Active students only.
router.get('/schools/:id/id-cards', requireDeveloper, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid school id' });
  const className = typeof req.query.class === 'string' && req.query.class.trim() ? req.query.class.trim() : null;
  try {
    const school = await getSchoolProfile(pool, id);
    if (!school) return res.status(404).json({ error: 'School not found' });
    const { session } = await getActiveTermSession(pool, id);

    const params = [id];
    let where = "school_id = $1 AND status = 'active'";
    if (className) {
      params.push(className);
      where += ` AND class = $${params.length}`;
    }
    const { rows } = await pool.query(
      `SELECT first_name, surname, middle_name, admission_no, class, photo_url, card_code
         FROM students WHERE ${where}
        ORDER BY class, surname, first_name
        LIMIT 601`,
      params
    );
    if (rows.length > 600) {
      return res.status(400).json({ error: 'That is more than 600 students. Choose one class at a time.' });
    }
    res.json({
      school: { id, name: school.school_name, logo_url: school.logo_url || null, session },
      base_url: publicBaseUrl(req),
      students: rows
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load students for ID cards' });
  }
});

module.exports = router;
