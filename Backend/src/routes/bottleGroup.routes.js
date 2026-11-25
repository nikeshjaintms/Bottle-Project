const express = require("express");
const router = express.Router();
const bottleGroupController = require("../controllers/bottleGroup.controller");
const { auth } = require("../middleware/auth.middleware");
const checkAbility = require("../middleware/checkAbility");

router.get("/plain-bottles", auth, checkAbility("read", "bottlegroup"), bottleGroupController.getPlainBottlesForGroup);
router.get("/", auth, checkAbility("read", "bottlegroup"), bottleGroupController.getBottleGroups);
router.get("/:id", auth, checkAbility("read", "bottlegroup"), bottleGroupController.getBottleGroupById);
router.post("/", auth, checkAbility("create", "bottlegroup"), bottleGroupController.createBottleGroup);
router.put("/:id", auth, checkAbility("edit", "bottlegroup"), bottleGroupController.updateBottleGroup);
router.delete("/:id", auth, checkAbility("delete", "bottlegroup"), bottleGroupController.deleteBottleGroup);

module.exports = router;
