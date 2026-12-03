const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');

// Configure Cloudinary with your environment variables
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Stream uploads straight to Cloudinary. Each school gets its own folder. The routes that use
// this check the login BEFORE the file is accepted, so req.user is already set here.
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: async (req) => ({
    folder: `resultpro/school_${req.user && req.user.school_id ? req.user.school_id : 'unknown'}`,
    allowed_formats: ['jpg', 'png', 'jpeg', 'webp'],
    transformation: [{ width: 500, height: 500, crop: 'limit' }] // resize large images
  })
});

const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB

const upload = multer({
  storage: storage,
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_TYPES.includes(file.mimetype)) return cb(null, true);
    cb(new Error('Only JPG, PNG or WebP images are allowed.'));
  }
});

// True for errors that are the user's fault (too big, wrong type): answer 400 instead of 500.
function isUploadRejection(err) {
  return Boolean(err) && (err.code === 'LIMIT_FILE_SIZE' || err.code === 'LIMIT_UNEXPECTED_FILE' || /images are allowed/.test(err.message || ''));
}

module.exports = { cloudinary, upload, isUploadRejection };
