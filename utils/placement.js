// Rules for "New session class placement": the exam officer uploads one class list at a time.
// Everything here is plain logic (no database, no web), so it can be tested on its own.
//
// Each row of the uploaded list is sorted into one of:
//   move     an existing student, in another class now, who will move into this class
//   same     an existing student already in this class (a repeater) - recorded for the session
//   new      a student who is not in the system yet: added as a new intake
//   decide   could be an existing student OR a new one: the exam officer must choose
//   problem  cannot be used (blank name, listed twice...)

const MAX_ROWS = 400;

// --- names and numbers --------------------------------------------------------------------------
function clean(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}
// For comparing names: ignore case, accents and extra spaces.
function normName(value) {
  return clean(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}
function normAdm(value) {
  return clean(value).toUpperCase();
}
const nameKey = (surname, first) => normName(surname) + '|' + normName(first);

// --- reading the uploaded sheet -----------------------------------------------------------------
const HEADERS = {
  surname: ['surname', 'last name', 'lastname', 'family name', 'sur name'],
  first_name: ['first name', 'firstname', 'given name', 'first'],
  middle_name: ['middle name', 'middlename', 'other names', 'other name', 'othernames', 'middle'],
  admission_no: ['admission no', 'admission no.', 'admission number', 'admission', 'adm no', 'adm no.', 'adm. no', 'adm. no.', 'admission num', 'reg no', 'reg. no', 'registration no', 'registration number'],
  full_name: ['name', 'full name', 'fullname', 'student name', 'names']
};

function headerField(cell) {
  const text = normName(cell).replace(/[_*]/g, ' ').replace(/\s+/g, ' ').trim();
  for (const [field, names] of Object.entries(HEADERS)) if (names.includes(text)) return field;
  return null;
}

// sheetRows = array of arrays (what a spreadsheet gives us). Returns { rows, error }.
function parseSheetRows(sheetRows) {
  let headerAt = -1;
  let columns = {};
  for (let i = 0; i < Math.min(sheetRows.length, 15); i++) {
    const found = {};
    (sheetRows[i] || []).forEach((cell, col) => {
      const field = headerField(cell);
      if (field && found[field] === undefined) found[field] = col;
    });
    const usable = (found.surname !== undefined && found.first_name !== undefined) || found.full_name !== undefined;
    if (usable) { headerAt = i; columns = found; break; }
  }
  if (headerAt < 0) {
    return { rows: [], error: 'I could not find the columns. The first row must have: Surname, First name, Middle name, Admission No.' };
  }

  const rows = [];
  for (let i = headerAt + 1; i < sheetRows.length; i++) {
    const line = sheetRows[i] || [];
    const get = (field) => (columns[field] === undefined ? '' : clean(line[columns[field]]));
    let surname = get('surname');
    let first_name = get('first_name');
    let middle_name = get('middle_name');
    if (columns.surname === undefined && columns.full_name !== undefined) {
      // one "Name" column: surname first, then first name, then the rest (the usual order on school lists)
      const parts = get('full_name').split(' ').filter(Boolean);
      surname = parts[0] || '';
      first_name = parts[1] || '';
      middle_name = parts.slice(2).join(' ');
    }
    const admission_no = get('admission_no');
    if (!surname && !first_name && !middle_name && !admission_no) continue;   // empty line
    rows.push({ row: i + 1, surname, first_name, middle_name, admission_no });
  }
  if (rows.length === 0) return { rows: [], error: 'The file has no students in it.' };
  if (rows.length > MAX_ROWS) return { rows: [], error: `That file has ${rows.length} students. Upload one class at a time (at most ${MAX_ROWS}).` };
  return { rows, error: null };
}

// --- sorting the rows ---------------------------------------------------------------------------
// students = every student of the school: { id, surname, first_name, middle_name, admission_no, class, status }
function buildLookups(students) {
  const byAdmission = new Map();
  const byName = new Map();
  for (const s of students) {
    byAdmission.set(normAdm(s.admission_no), s);
    const key = nameKey(s.surname, s.first_name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(s);
  }
  return { byAdmission, byName };
}

const brief = (s) => ({ id: s.id, surname: s.surname, first_name: s.first_name, middle_name: s.middle_name || '', admission_no: s.admission_no, class: s.class, status: s.status });

function classify(rows, students, targetClass) {
  const { byAdmission, byName } = buildLookups(students);
  const seen = new Map();   // key -> row number that used it first
  const items = [];

  for (const row of rows) {
    const item = { row: row.row, input: row, kind: null, student: null, candidates: [], reason: null, warnings: [], problem: null };
    items.push(item);

    if (!row.surname || !row.first_name) {
      item.kind = 'problem';
      item.problem = !row.surname && !row.first_name ? 'Name is missing' : (!row.surname ? 'Surname is missing' : 'First name is missing');
      continue;
    }

    const adm = normAdm(row.admission_no);
    const key = adm ? 'adm:' + adm : 'name:' + nameKey(row.surname, row.first_name);
    if (seen.has(key)) {
      item.kind = 'problem';
      item.problem = `Listed twice (same as row ${seen.get(key)})`;
      continue;
    }
    seen.set(key, row.row);

    if (adm) {
      const found = byAdmission.get(adm);
      if (!found) {
        item.kind = 'new';
        item.warnings.push('number_not_found');           // will be created WITH the number he typed
        continue;
      }
      if (normName(found.surname) !== normName(row.surname)) {
        item.kind = 'decide';
        item.reason = 'name_differs';
        item.candidates = [brief(found)];
        continue;
      }
      item.student = brief(found);
      item.kind = found.class === targetClass ? 'same' : 'move';
      if (found.status !== 'active') item.warnings.push('reactivated');
      continue;
    }

    // a name and no admission number: never merged automatically
    const sameName = byName.get(nameKey(row.surname, row.first_name)) || [];
    if (sameName.length === 0) {
      item.kind = 'new';
    } else {
      item.kind = 'decide';
      item.reason = 'same_name';
      item.candidates = sameName.map(brief);
    }
  }
  return items;
}

function summarize(items) {
  const summary = { move: 0, same: 0, new: 0, decide: 0, problem: 0 };
  for (const it of items) summary[it.kind] += 1;
  return summary;
}

// --- admission numbers for new students --------------------------------------------------------
// Format: SCHOOLCODE/YY/0001, where YY = the starting year of the session (2026/2027 -> 26).
function admissionPrefix(schoolCode, session) {
  const m = /^(\d{4})\/(\d{4})$/.exec(String(session || ''));
  if (!m) return null;
  return `${String(schoolCode).toUpperCase()}/${m[1].slice(2)}/`;
}

// existingNumbers = every admission number the school already has. Returns `count` new ones.
function nextAdmissionNumbers(schoolCode, session, existingNumbers, count) {
  const prefix = admissionPrefix(schoolCode, session);
  if (!prefix) throw new Error('Session must look like 2026/2027');
  let max = 0;
  for (const n of existingNumbers) {
    const upper = normAdm(n);
    if (upper.startsWith(prefix)) {
      const serial = /^\d+$/.test(upper.slice(prefix.length)) ? parseInt(upper.slice(prefix.length), 10) : 0;
      if (serial > max) max = serial;
    }
  }
  const taken = new Set(existingNumbers.map(normAdm));
  const out = [];
  let next = max;
  while (out.length < count) {
    next += 1;
    const candidate = prefix + String(next).padStart(4, '0');
    if (!taken.has(candidate)) out.push(candidate);
  }
  return out;
}

// --- turning the exam officer's choices into a plan ---------------------------------------------
// decisions: { [rowNumber]: { action: 'existing', student_id } | { action: 'new' } | { action: 'skip' } }
// Returns { plan, errors }. A plan entry: { row, kind: 'existing'|'new'|'skip', student?, change?, input }
function buildPlan(items, decisions, options = {}) {
  const errors = [];
  const plan = [];
  const usedStudents = new Map();

  for (const it of items) {
    if (it.kind === 'problem') {
      if (options.skipProblems) { plan.push({ row: it.row, kind: 'skip', input: it.input, why: it.problem }); continue; }
      errors.push(`Row ${it.row}: ${it.problem}`);
      continue;
    }

    let entry;
    if (it.kind === 'move' || it.kind === 'same') {
      entry = { row: it.row, kind: 'existing', student: it.student, change: it.kind, input: it.input };
    } else if (it.kind === 'new') {
      entry = { row: it.row, kind: 'new', input: it.input };
    } else {                                   // decide
      const d = decisions && decisions[it.row];
      if (!d) { errors.push(`Row ${it.row}: you still need to choose what to do with ${it.input.surname} ${it.input.first_name}`); continue; }
      if (d.action === 'skip') { plan.push({ row: it.row, kind: 'skip', input: it.input, why: 'Skipped' }); continue; }
      if (d.action === 'new') {
        if (normAdm(it.input.admission_no) && it.reason === 'name_differs') {
          errors.push(`Row ${it.row}: that admission number already belongs to another student, so this cannot be added as a new student`);
          continue;
        }
        entry = { row: it.row, kind: 'new', input: it.input };
      } else if (d.action === 'existing') {
        const chosen = it.candidates.find((c) => c.id === Number(d.student_id));
        if (!chosen) { errors.push(`Row ${it.row}: the chosen student is not one of the matches`); continue; }
        entry = { row: it.row, kind: 'existing', student: chosen, change: chosen.class === options.targetClass ? 'same' : 'move', input: it.input };
      } else {
        errors.push(`Row ${it.row}: unknown choice`);
        continue;
      }
    }

    if (entry.kind === 'existing') {
      if (usedStudents.has(entry.student.id)) {
        errors.push(`Row ${entry.row}: ${entry.student.surname} ${entry.student.first_name} is already placed by row ${usedStudents.get(entry.student.id)}`);
        continue;
      }
      usedStudents.set(entry.student.id, entry.row);
    }
    plan.push(entry);
  }
  return { plan, errors };
}

module.exports = { MAX_ROWS, clean, normName, normAdm, parseSheetRows, classify, summarize, admissionPrefix, nextAdmissionNumbers, buildPlan };
