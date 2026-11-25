const express = require("express");
const router = express.Router();
const bottleConnectionController = require("../controllers/bottleConnection.controller");
const { auth } = require("../middleware/auth.middleware");
const checkAbility = require("../middleware/checkAbility");

router.get("/plain-bottles", auth, checkAbility("read", "bottle-connection"), bottleConnectionController.getPlainBottles);
router.get("/company-plain-bottles", auth, checkAbility("read", "bottle-connection"), bottleConnectionController.getCompanyPlainBottles);
router.get("/", auth, checkAbility("read", "bottle-connection"), bottleConnectionController.getBottleConnections);
router.get("/:id", auth, checkAbility("read", "bottle-connection"), bottleConnectionController.getBottleConnectionById);
router.post("/", auth, checkAbility("create", "bottle-connection"), bottleConnectionController.createBottleConnection);
router.put("/:id", auth, checkAbility("edit", "bottle-connection"), bottleConnectionController.updateBottleConnection);
router.delete("/:id", auth, checkAbility("delete", "bottle-connection"), bottleConnectionController.deleteBottleConnection);

module.exports = router;
