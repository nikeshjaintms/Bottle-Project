const router = require("express").Router();
const { login, logout, changePassword } = require("../controllers/login");
const { auth } = require("../middleware/auth.middleware");
const { loginRateLimit } = require("../middleware/loginRateLimit");

router.post("/login", loginRateLimit, login);
router.post("/logout", logout);
router.put("/change-password", auth, changePassword);

module.exports = router;