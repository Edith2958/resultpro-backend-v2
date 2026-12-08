// "New session class placement" - mounted inside the exam office router, so every request has
// already passed the exam officer login (req.user). The school ALWAYS comes from the login, never
// from what the browser sends.
//
// The exam officer works one class at a time: upload the list for JSS3B, check the preview,
// apply; then JSS1A, and so on. Afterwards "not placed yet" lists everyone left over (leavers).
const express = require('express');
const router = express.Router();
const multer = require('multer');
const XLSX = require('xlsx');
const pool = require('../db/pool');
const { normalizeTerm, normalizeSession } = require('../utils/activeTerm');
const P = require('../utils/placement');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024, files: 1 } });

function acceptSheet(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'That file is too big (maximum 2 MB).' });
    console.error('Placement upload failed:', err);
    return res.status(400).json({ error: 'The file could not be uploaded. Please try again.' });
  });
}

// class + term + session from the request, checked
function readTarget(body) {
  const className = P.clean(body && body.class);
  const term = normalizeTerm(body && body.term);
  const session = normalizeSession(body && body.session);
  if (!className) return { error: 'Choose the class first.' };
  if (!term) return { error: 'Term must be First Term, Second Term or Third Term.' };
  if (!session) return { error: 'Session must look like 2026/2027.' };
  return { className, term, session };
}

async function classExists(db, schoolId, className) {
  const { rows } = await db.query('SELECT 1 FROM classes WHERE school_id = $1 AND name = $2', [schoolId, className]);
  return rows.length > 0;
}

function loadStudents(db, schoolId) {
  return db.query(
    'SELECT id, surname, first_name, middle_name, admission_no, class, status FROM students WHERE school_id = $1',
    [schoolId]
  ).then((r) => r.rows);
}

async function schoolCode(db, schoolId) {
  const { rows } = await db.query('SELECT code FROM schools WHERE id = $1', [schoolId]);
  return rows[0] ? rows[0].code : 'SCH';
}

// ---------------------------------------------------------------------------------------------
// Step 1: read the file and show what WOULD happen. Nothing is changed.
// ---------------------------------------------------------------------------------------------
router.post('/preview', acceptSheet, async (req, res) => {
  const school_id = req.user.school_id;
  const target = readTarget(req.body);
  if (target.error) return res.status(400).json({ error: target.error });
  if (!req.file || !req.file.buffer) return res.status(400).json({ error: 'Choose the Excel or CSV file first.' });

  let sheetRows;
  try {
    const workbook = XLSX.read(req.file.buffer, { type: 'buffer' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    sheetRows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  } catch (err) {
    return res.status(400).json({ error: 'That file could not be read. Please upload an .xlsx or .csv file.' });
  }
  const parsed = P.parseSheetRows(sheetRows);
  if (parsed.error) return res.status(400).json({ error: parsed.error });

  try {
    if (!(await classExists(pool, school_id, target.className))) {
      return res.status(400).json({ error: `The class "${target.className}" does not exist in your school. Add it under Classes first.` });
    }
    const students = await loadStudents(pool, school_id);
    const items = P.classify(parsed.rows, students, target.className);

    // show the admission numbers new students would get (final numbers are worked out when applying)
    const wantNumber = items.filter((it) => it.kind === 'new' && !it.input.admission_no);
    if (wantNumber.length) {
      const numbers = P.nextAdmissionNumbers(await schoolCode(pool, school_id), target.session, students.map((s) => s.admission_no), wantNumber.length);
      wantNumber.forEach((it, i) => { it.generated_admission_no = numbers[i]; });
    }
    res.json({ class: target.className, term: target.term, session: target.session, rows: parsed.rows, items, summary: P.summarize(items) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not check the file. Please try again.' });
  }
});

// ---------------------------------------------------------------------------------------------
// Step 2: do it. Everything is re-checked on the server (the browser's preview is not trusted),
// and it all happens together or not at all.
// ---------------------------------------------------------------------------------------------
router.post('/apply', async (req, res) => {
  const school_id = req.user.school_id;
  const target = readTarget(req.body);
  if (target.error) return res.status(400).json({ error: target.error });

  if (!Array.isArray(req.body.rows) || req.body.rows.length === 0 || req.body.rows.length > P.MAX_ROWS) {
    return res.status(400).json({ error: 'There is nothing to apply. Upload the file again.' });
  }
  const text = (v) => P.clean(v).slice(0, 100);
  const rows = req.body.rows.map((r) => ({
    row: Number.parseInt(r && r.row, 10) || 0,
    surname: text(r && r.surname), first_name: text(r && r.first_name),
    middle_name: text(r && r.middle_name), admission_no: text(r && r.admission_no)
  }));
  const decisions = req.body.decisions && typeof req.body.decisions === 'object' ? req.body.decisions : {};
  const skipProblems = req.body.skip_problems === true;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [school_id]);   // one placement at a time per school

    if (!(await classExists(client, school_id, target.className))) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `The class "${target.className}" does not exist in your school.` });
    }

    const students = await loadStudents(client, school_id);
    const items = P.classify(rows, students, target.className);
    const { plan, errors } = P.buildPlan(items, decisions, { targetClass: target.className, skipProblems });
    if (errors.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Some rows still need attention before this can be applied.', details: errors.slice(0, 25) });
    }

    // admission numbers for new students who were not given one
    const needNumber = plan.filter((p) => p.kind === 'new' && !p.input.admission_no);
    const numbers = needNumber.length
      ? P.nextAdmissionNumbers(await schoolCode(client, school_id), target.session, students.map((s) => s.admission_no), needNumber.length)
      : [];
    let nextNumber = 0;

    const changes = [];
    const counts = { moved: 0, already_here: 0, added: 0, skipped: 0 };
    const enroll = (studentId) => client.query(
      `INSERT INTO student_term_enrollments (student_id, class, term, session)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (student_id, term, session) DO UPDATE SET class = EXCLUDED.class`,
      [studentId, target.className, target.term, target.session]
    );

    for (const p of plan) {
      const name = `${p.input.surname} ${p.input.first_name}`.trim();
      if (p.kind === 'skip') {
        counts.skipped += 1;
        changes.push({ row: p.row, name, admission_no: p.input.admission_no || '', action: 'skipped', from_class: '', to_class: '', note: p.why || '' });
      } else if (p.kind === 'existing') {
        const s = p.student;
        if (s.class !== target.className || s.status !== 'active') {
          // only the class (and "active") changes; the student's name is never overwritten from the file
          await client.query('UPDATE students SET class = $1, status = $2 WHERE id = $3 AND school_id = $4', [target.className, 'active', s.id, school_id]);
        }
        await enroll(s.id);
        if (p.change === 'move') counts.moved += 1; else counts.already_here += 1;
        changes.push({ row: p.row, name: `${s.surname} ${s.first_name}`.trim(), admission_no: s.admission_no, action: p.change === 'move' ? 'moved' : 'already_here', from_class: s.class, to_class: target.className, note: s.status !== 'active' ? 'Set back to active' : '' });
      } else {
        const admission = p.input.admission_no || numbers[nextNumber++];
        const { rows: made } = await client.query(
          `INSERT INTO students (surname, first_name, middle_name, admission_no, class, school_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [p.input.surname, p.input.first_name, p.input.middle_name || null, admission, target.className, school_id]
        );
        await enroll(made[0].id);
        counts.added += 1;
        changes.push({ row: p.row, name, admission_no: admission, action: 'added', from_class: '', to_class: target.className, note: 'New student' });
      }
    }

    await client.query('COMMIT');
    res.json({ ok: true, class: target.className, term: target.term, session: target.session, counts, changes });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      return res.status(400).json({ error: 'One of the admission numbers already belongs to another student. Nothing was changed. Please check the list.' });
    }
    console.error(err);
    res.status(500).json({ error: 'Could not apply the placement. Nothing was changed.' });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------------------------
// After all the classes are done: who has not been placed in ANY class for this session yet?
// ---------------------------------------------------------------------------------------------
router.get('/unplaced', async (req, res) => {
  const school_id = req.user.school_id;
  const term = normalizeTerm(req.query.term);
  const session = normalizeSession(req.query.session);
  if (!term || !session) return res.status(400).json({ error: 'Choose the term and session.' });
  try {
    const { rows } = await pool.query(
      `SELECT s.id, s.surname, s.first_name, s.admission_no, s.class
         FROM students s
        WHERE s.school_id = $1 AND s.status = 'active'
          AND NOT EXISTS (SELECT 1 FROM student_term_enrollments e WHERE e.student_id = s.id AND e.term = $2 AND e.session = $3)
        ORDER BY s.class, s.surname, s.first_name
        LIMIT 3000`,
      [school_id, term, session]
    );
    const groups = new Map();
    for (const s of rows) {
      if (!groups.has(s.class)) groups.set(s.class, []);
      groups.get(s.class).push({ id: s.id, name: `${s.surname} ${s.first_name}`.trim(), admission_no: s.admission_no });
    }
    res.json({ term, session, total: rows.length, groups: [...groups].map(([className, students]) => ({ class: className, count: students.length, students })) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not load the students who have not been placed.' });
  }
});

// Mark the students who are STILL unplaced (in the chosen classes) as graduated or withdrawn.
router.post('/unplaced/status', async (req, res) => {
  const school_id = req.user.school_id;
  const term = normalizeTerm(req.body.term);
  const session = normalizeSession(req.body.session);
  const status = req.body.status;
  const classes = Array.isArray(req.body.classes) ? req.body.classes.map(P.clean).filter(Boolean) : [];
  if (!term || !session) return res.status(400).json({ error: 'Choose the term and session.' });
  if (!['graduated', 'withdrawn'].includes(status)) return res.status(400).json({ error: 'Status must be graduated or withdrawn.' });
  if (classes.length === 0) return res.status(400).json({ error: 'Choose at least one class.' });
  try {
    const result = await pool.query(
      `UPDATE students s SET status = $1
        WHERE s.school_id = $2 AND s.status = 'active' AND s.class = ANY($3::text[])
          AND NOT EXISTS (SELECT 1 FROM student_term_enrollments e WHERE e.student_id = s.id AND e.term = $4 AND e.session = $5)`,
      [status, school_id, classes, term, session]
    );
    res.json({ ok: true, changed: result.rowCount });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Could not update the students.' });
  }
});

module.exports = router;
