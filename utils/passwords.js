// Temporary passwords and new-password rules.
const crypto = require('crypto');

// No 0/O, 1/l/I: a temporary password gets read aloud, copied by hand or typed on a phone.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';

// A random one-time password, e.g. "Kx7mPq4RtW". Always has an upper-case letter,
// a lower-case letter and a digit. Uses crypto.randomInt (not Math.random).
function generateTempPassword(length = 10) {
  for (;;) {
    let pw = '';
    for (let i = 0; i < length; i++) pw += ALPHABET[crypto.randomInt(ALPHABET.length)];
    if (/[A-Z]/.test(pw) && /[a-z]/.test(pw) && /[0-9]/.test(pw)) return pw;
  }
}

// Returns an error message, or null if the new password is acceptable.
function checkNewPassword(newPassword, currentPassword) {
  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    return 'New password must be at least 8 characters.';
  }
  if (newPassword.length > 72) {
    return 'New password must be 72 characters or fewer.';   // bcrypt ignores anything longer
  }
  if (newPassword === currentPassword) {
    return 'New password must be different from the current one.';
  }
  return null;
}

module.exports = { generateTempPassword, checkNewPassword };
