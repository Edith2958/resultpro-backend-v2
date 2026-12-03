const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { upload, isUploadRejection } = require('../config/cloudinary');
const { requireAuth } = require('../utils/auth');
const { getSchoolProfile } = require('../utils/schoolInfo');

router.get('/', async (req, res) => {
  const { school_id } = req.query;
  if (!school_id) return res.status(400).json({ error: 'school_id is required' });

  try {
    const settings = await getSchoolProfile(pool, school_id);
    if (!settings) return res.status(404).json({ error: 'School not found' });

    res.json({ settings });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to load settings' });
  }
});

// Accepts the logo file, answering clearly when it is too big or the wrong type.
function acceptLogo(req, res, next) {
  upload.single('logo')(req, res, (err) => {
    if (!err) return next();
    if (isUploadRejection(err)) {
      return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That image is too large (maximum 5 MB).' : err.message });
    }
    console.error('Logo upload failed:', err);
    return res.status(500).json({ error: 'Upload failed. Please try again.' });
  });
}

// Only a logged-in exam officer can change settings, and only for their own school. The login
// check runs BEFORE the file is accepted, so nobody can upload to your storage anonymously.
router.post('/', requireAuth('exam_officer'), acceptLogo, async (req, res) => {
  const { school_name, school_address, school_phone, school_email, motto } = req.body;
  const school_id = req.user.school_id;

  try {
    // An address typed into the request is only kept if it is a normal web address.
    let logo_url = /^https?:\/\//i.test(req.body.logo_url || '') ? req.body.logo_url : '';
    if (req.file) {
      logo_url = req.file.path || req.file.secure_url;
    }

    // 1. Update the School Name in the main 'schools' table
    await pool.query(
      `UPDATE schools SET name = COALESCE(NULLIF($1::text, ''), name) WHERE id = $2`,
      [school_name, school_id]
    );

    // 2. Check if a row exists in school_settings for this school
    const check = await pool.query('SELECT id, logo_url FROM school_settings WHERE school_id = $1', [school_id]);
    
    if (check.rows.length === 0) {
      // Insert new settings row
      await pool.query(
        `INSERT INTO school_settings (school_id, school_address, school_phone, school_email, logo_url, motto)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [school_id, school_address || '', school_phone || '', school_email || '', logo_url || '', motto || '']
      );
    } else {
      // Update existing settings row
      const currentLogo = check.rows[0].logo_url;
      const finalLogo = logo_url || currentLogo; // Keep old logo if no new one uploaded

      await pool.query(
        `UPDATE school_settings
         SET school_address = $1, school_phone = $2, school_email = $3, logo_url = $4, motto = $5, updated_at = NOW()
         WHERE school_id = $6`,
        [school_address || '', school_phone || '', school_email || '', finalLogo, motto || '', school_id]
      );
    }

    const { rows } = await pool.query(
      `SELECT s.name AS school_name, st.school_address, st.school_phone, st.school_email, st.logo_url, st.motto
       FROM schools s
       LEFT JOIN school_settings st ON st.school_id = s.id
       WHERE s.id = $1`,
      [school_id]
    );
    
    res.json({ success: true, settings: rows[0] });
  } catch (err) {
    console.error('Failed to update settings:', err);
    res.status(500).json({ error: 'Failed to update settings' });
  }
});

module.exports = router;