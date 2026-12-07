const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
require('dotenv').config();
const { requestLimiter } = require('./utils/rateLimit');
const { securityHeaders, apiNoStore, notFoundApi, errorHandler, corsOrigins } = require('./utils/security');

const app = express();
const PORT = process.env.PORT || 5000;

// Behind Render's proxy: trust ONE proxy hop so req.ip is the visitor's real address (the rate
// limits depend on this; without it everyone would look like the same visitor).
app.set('trust proxy', Number(process.env.TRUST_PROXY || 1));
app.disable('x-powered-by');

// Ensure the uploads directory exists on startup
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Middleware
app.use(securityHeaders);

// Cross-site requests are refused unless you list the websites in CORS_ORIGINS (comma separated).
// The pages are served by this same server, so normal use does not need CORS at all.
const allowedOrigins = corsOrigins(process.env.CORS_ORIGINS);
if (allowedOrigins.length > 0) app.use(cors({ origin: allowedOrigins }));

app.use(express.json({ limit: '200kb' }));
app.use(express.urlencoded({ extended: true, limit: '200kb' }));

// Serve static frontend files from public directory
// This MUST come before the HTML routes so icons and manifest are served
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Import API Routes
const studentRouter = require('./routes/student');
const verifyRouter = require('./routes/verify');
const verifyStudentRouter = require('./routes/verify-student');
const examOfficeRouter = require('./routes/exam-office');
const termSettingsRouter = require('./routes/term-settings');
const developerRouter = require('./routes/developer');
const teacherRouter = require('./routes/teacher');
const formTeacherRouter = require('./routes/form-teacher');
const settingsRouter = require('./routes/settings');

// Never cache API answers; cap how fast one address can call the API; cap the public lookups harder.
app.use('/api', apiNoStore);
app.use('/api', requestLimiter({ windowMs: 5 * 60 * 1000, max: 6000, what: 'requests' }));
app.use('/api/developer/public', requestLimiter({ windowMs: 60 * 1000, max: 120, what: 'school lookups' }));
app.use('/api/verify', requestLimiter({ windowMs: 60 * 1000, max: 60, what: 'verification requests' }));
app.use('/api/verify-student', requestLimiter({ windowMs: 60 * 1000, max: 60, what: 'verification requests' }));

// Mount API Routes
app.use('/api/student', studentRouter);
app.use('/api/verify', verifyRouter);
app.use('/api/verify-student', verifyStudentRouter);
app.use('/api/exam-office', examOfficeRouter);
app.use('/api/term-settings', termSettingsRouter);
app.use('/api/developer', developerRouter);
app.use('/api/teacher', teacherRouter);
app.use('/api/form-teacher', formTeacherRouter);
app.use('/api/settings', settingsRouter);

// Anything under /api that no route handled
app.use('/api', notFoundApi);

// Simple check Render (or you) can call to see the server is up
app.get('/healthz', (req, res) => res.json({ ok: true }));

// Frontend HTML Page Routes
app.get('/gateway', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'gateway.html'));
});

app.get('/student', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'student.html'));
});

app.get('/exam-office', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'exam-office.html'));
});

app.get('/teacher', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'teacher.html'));
});

app.get('/form-teacher', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'form-teacher.html'));
});

app.get('/verify', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'verify.html'));
});

// The page behind the QR code on a student ID card
app.get('/verify-student', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'verify-student.html'));
});

// Must be the last middleware: turns unexpected errors into a clean JSON answer
app.use(errorHandler);

// A forgotten catch in one request must not stop the whole server.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

// Start Server
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});