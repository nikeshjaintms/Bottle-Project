const express = require("express");
const router = express.Router();
const { auth } = require("../middleware/auth.middleware");
const checkAbility = require("../middleware/checkAbility");
const summaryStockEntryController = require("../controllers/summaryStockEntry.controller");

router.get("/connected-group-info", auth, checkAbility("read", "summary-stock-entry"), summaryStockEntryController.getConnectedGroupInfo);
router.get("/connected-groups", auth, checkAbility("read", "summary-stock-entry"), summaryStockEntryController.listConnectedGroups);
router.post("/connected-plain-stock", auth, checkAbility("create", "summary-stock-entry"), summaryStockEntryController.createConnectedPlainStock);
router.delete("/connected-group/:groupEntryId", auth, checkAbility("delete", "summary-stock-entry"), summaryStockEntryController.deleteConnectedGroupEntry);
router.get("/", auth, checkAbility("read", "summary-stock-entry"), summaryStockEntryController.listEntries);
router.post("/", auth, checkAbility("create", "summary-stock-entry"), summaryStockEntryController.createEntry);
router.put("/:id", auth, checkAbility("edit", "summary-stock-entry"), summaryStockEntryController.updateEntry);
router.delete("/:id", auth, checkAbility("delete", "summary-stock-entry"), summaryStockEntryController.deleteEntry);

module.exports = router;
