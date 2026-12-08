// "Which class was this student in during that term?"
//
// Students move class every session, so a student's CURRENT class (students.class) is the wrong
// answer for an old term. The right answer, in order of trust:
//   1. the class recorded for them for that term (student_term_enrollments), else
//   2. the class written on their scores for that term (results, then mid_term_results), else
//   3. their current class (nothing else is known).
// Every list of "the students of class X in term T" and every position / highest-mark calculation
// should use this, so last session's JSS2A sheet still shows everyone who was in JSS2A then.

// An SQL expression. alias = the students table alias in the query (e.g. 's'); termRef and
// sessionRef = the query placeholders for the term and session (e.g. '$2', '$3').
function classInTermSql(alias, termRef, sessionRef) {
  const t = `${termRef}::text`;
  const s = `${sessionRef}::text`;
  return `COALESCE(
    (SELECT e.class FROM student_term_enrollments e WHERE e.student_id = ${alias}.id AND e.term = ${t} AND e.session = ${s}),
    (SELECT r.class FROM results r WHERE r.student_id = ${alias}.id AND r.term = ${t} AND r.session = ${s} LIMIT 1),
    (SELECT m.class FROM mid_term_results m WHERE m.student_id = ${alias}.id AND m.term = ${t} AND m.session = ${s} LIMIT 1),
    ${alias}.class)`;
}

// db = pool or a transaction client. Returns the class name, or null if the student does not exist.
async function getClassInTerm(db, studentId, term, session) {
  const { rows } = await db.query(
    `SELECT ${classInTermSql('s', '$2', '$3')} AS class FROM students s WHERE s.id = $1`,
    [studentId, term, session]
  );
  return rows[0] ? rows[0].class : null;
}

module.exports = { classInTermSql, getClassInTerm };
