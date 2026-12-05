const express = require("express");
const router = express.Router();
const { auth } = require("../middleware/auth.middleware");
const checkAbility = require("../middleware/checkAbility");
const shayonaUseController = require("../controllers/shayonaUse.controller");

router.get("/", auth, checkAbility("read", "summary"), shayonaUseController.listShayonaUse);
router.post("/", auth, checkAbility("read", "summary"), checkAbility("create", "incoming"), shayonaUseController.createShayonaUse);
router.put("/:id", auth, checkAbility("read", "summary"), checkAbility("update", "incoming"), shayonaUseController.updateShayonaUse);
router.delete("/:id", auth, checkAbility("read", "summary"), checkAbility("delete", "incoming"), shayonaUseController.deleteShayonaUse);

module.exports = router;
