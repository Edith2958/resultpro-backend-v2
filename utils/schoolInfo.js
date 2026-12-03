// One place that answers "what are this school's name, address, phone, email, logo
// and motto?". The result pages, the settings screen, the form teacher slips and
// the verification page all use it, so every page shows the SAME details for the
// SAME school.
//
// The school name comes from `schools`. Address/phone/email/logo/motto come from
// `school_settings` (what the exam office edits), falling back to the same fields
// on `schools` (what the developer entered when creating the school) if blank.

const BLANK = {
  school_name: 'ResultPro Academy',
  school_address: '',
  school_phone: '',
  school_email: '',
  logo_url: '',
  motto: ''
};

// Returns the school's details, or null if the school does not exist.
async function getSchoolProfile(db, schoolId) {
  const id = parseInt(schoolId, 10);
  if (!Number.isInteger(id)) return null;
  const { rows } = await db.query(
    `SELECT s.name AS school_name,
            COALESCE(NULLIF(st.school_address, ''), s.address, '') AS school_address,
            COALESCE(NULLIF(st.school_phone,   ''), s.phone,   '') AS school_phone,
            COALESCE(NULLIF(st.school_email,   ''), s.email,   '') AS school_email,
            COALESCE(NULLIF(st.logo_url,       ''), s.logo_url,'') AS logo_url,
            COALESCE(NULLIF(st.motto,          ''), s.motto,   '') AS motto
       FROM schools s
       LEFT JOIN school_settings st ON st.school_id = s.id
      WHERE s.id = $1
      ORDER BY st.id DESC
      LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

// Same, but never null and never throws: result pages must still load if this fails.
async function getSchoolProfileOrBlank(db, schoolId) {
  try {
    return (await getSchoolProfile(db, schoolId)) || { ...BLANK };
  } catch (err) {
    console.error('Failed to fetch school details:', err);
    return { ...BLANK };
  }
}

module.exports = { getSchoolProfile, getSchoolProfileOrBlank };
