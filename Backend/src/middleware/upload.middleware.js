const multer = require("multer");
const path = require("path");
const fs = require("fs");

// create uploads folder if not exists
const uploadPath = path.join(__dirname, "../../uploads");

if (!fs.existsSync(uploadPath)) {
  fs.mkdirSync(uploadPath);
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadPath);
  },
  filename: function (req, file, cb) {
    const uniqueName =
      Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueName + path.extname(file.originalname));
  }
});

const fileFilter = (req, file, cb) => {
  const isInvoiceVision = req.baseUrl === "/api/invoice-vision";
  const isPdf = file.mimetype === "application/pdf" || /\.pdf$/i.test(file.originalname);
  const allowedMimes = ['image/jpeg', 'image/png', 'image/webp'];

  if (allowedMimes.includes(file.mimetype) || (isInvoiceVision && isPdf)) {
    cb(null, true);
  } else {
    cb(new Error(isInvoiceVision
      ? 'Invalid file type. Only PDF, JPG, PNG, and WEBP are allowed.'
      : 'Invalid file type. Only JPG, PNG, and WEBP are allowed.'), false);
  }
};

module.exports = multer({ 
  storage,
  fileFilter,
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB
  }
});