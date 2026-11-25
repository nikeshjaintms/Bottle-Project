const express = require("express");
const router = express.Router();
const { auth } = require("../middleware/auth.middleware");
const checkAbility = require("../middleware/checkAbility");

const {
  addProduction,
  getAllProduction,
  getSingleProduction,
  updateProduction,
  deleteProduction,
  getFinancialYears,
} = require("../controllers/coatingProduction.controller");

router.post("/", auth, checkAbility('create', 'coatingproduction'), addProduction);
router.get("/", auth, checkAbility('read', 'coatingproduction'), getAllProduction);
router.get("/financial-years", auth, checkAbility('read', 'coatingproduction'), getFinancialYears);
router.get("/:id", auth, checkAbility('read', 'coatingproductiondetail'), getSingleProduction);
router.put("/:id", auth, checkAbility('edit', 'coatingproduction'), updateProduction);
router.patch("/:id", auth, checkAbility('edit', 'coatingproduction'), updateProduction);
router.delete("/:id", auth, checkAbility('delete', 'coatingproduction'), deleteProduction);

module.exports = router;
