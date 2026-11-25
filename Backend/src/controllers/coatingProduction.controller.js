const CoatingProduction = require("../models/CoatingProduction");
const Unit = require("../models/Unit");

const checkValidUnit = async (unitNumber) => {
  const unit = await Unit.findOne({ 
    name: new RegExp(`^Unit\\s+${unitNumber}$`, 'i'), 
    status: { $ne: false }, 
    isDeleted: false 
  });
  return !!unit;
};

const hasDateValidationPermission = (user, permissionName) => {
  if (user && user.role && Array.isArray(user.role.permissions)) {
    return user.role.permissions.some(p => p.name === permissionName);
  }
  return false;
};

const validateDateConstraint = (user, date, permissionName) => {
  if (hasDateValidationPermission(user, permissionName)) {
    const today = new Date();
    const tomorrow = new Date(today);
    tomorrow.setDate(today.getDate() + 1);
    const maxDate = tomorrow.toISOString().split('T')[0];

    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const minDate = yesterday.toISOString().split('T')[0];

    if (date < minDate || date > maxDate) {
      return false;
    }
  }
  return true;
};

const checkRecordLockConstraint = (user, existingDate, unlockPermissionName) => {
  const hasLockPermission = user && user.role && Array.isArray(user.role.permissions) && user.role.permissions.some(p => p.name === unlockPermissionName);
  
  if (!hasLockPermission) return true; // Permission OFF -> No lock, can edit any record.

  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const minDate = yesterday.toISOString().split('T')[0];

  const recordDate = new Date(existingDate).toISOString().split('T')[0];

  if (recordDate < minDate) {
    return false; // Permission ON -> Old records are locked.
  }
  return true;
};

// ✅ CREATE
const addProduction = async (req, res) => {
  try {
    const {
      unit,
      brandId,
      coatingSpecId,
      coatingShade,
      shift,
      operatorId,
      actualQuantity,
      rejectionQuantity,
      bottlePerBox,
      rejectionReason,
      totalActualCoatedBottle,
      totalBottleCoated,
      date: reqDate
    } = req.body;

    if (
      !unit ||
      !brandId ||
      !coatingSpecId ||
      !coatingShade ||
      !shift ||
      !operatorId ||
      !bottlePerBox ||
      actualQuantity === undefined ||
      rejectionQuantity === undefined
    ) {
      return res.status(400).json({ message: "All required fields must be provided" });
    }

    const date = reqDate || new Date().toISOString().split("T")[0];

    if (!validateDateConstraint(req.user, date, 'coating-production-date-validation')) {
      return res.status(400).json({ message: "Invalid date. You are only allowed to select Yesterday, Today, or Tomorrow." });
    }

    const isValidUnit = await checkValidUnit(unit);
    if (!isValidUnit) {
      return res.status(400).json({ message: "Invalid or inactive unit" });
    }

    // Prevent duplicate entry for same coatingSpec + date + unit + shift
    const exists = await CoatingProduction.findOne({ unit, coatingSpecId, date, shift, isDeleted: { $ne: true } });
    if (exists) {
      return res.status(400).json({
        message: `Coating production for Shift ${shift} already exists for this spec in Unit ${unit} on ${date}`,
      });
    }

    const production = await CoatingProduction.create({
      unit,
      brandId,
      coatingSpecId,
      coatingShade,
      shift,
      operatorId,
      date,
      actualQuantity,
      rejectionQuantity,
      bottlePerBox,
      rejectionReason,
      totalActualCoatedBottle,
      totalBottleCoated
    });

    const populated = await CoatingProduction.findById(production._id)
      .populate({
        path: "brandId",
        populate: { path: "companyId" }
      })
      .populate({
        path: "coatingSpecId",
        populate: ["coatingTypeId"]
      })
      .populate("shift")
      .populate("operatorId");

    res.status(201).json({ success: true, data: populated });

  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ✅ GET ALL
const getAllProduction = async (req, res) => {
  try {
    let {
      page,
      limit,
      search,
      companyId,
      brandId,
      coatingSpecId,
      variantId,
      unit,
      shift,
      startDate,
      endDate,
      pagination,
      financialYear
    } = req.query;

    const {
      getFinancialYearRange,
      getCurrentFinancialYear,
      getAvailableFinancialYears,
      parseFinancialYearParam
    } = require('../utils/financialYear');

    const fyParsed = parseFinancialYearParam(financialYear);
    if (!fyParsed.isValid) {
      return res.status(400).json({ success: false, message: fyParsed.message });
    }

    const fyRange = fyParsed.fyRange;
    const activeFY = fyParsed.activeFY;

    let effectiveStartStr = null;
    let effectiveEndStr = null;

    if (fyRange) {
      effectiveStartStr = fyRange.startDateStr;
      effectiveEndStr = fyRange.endDateStr;
    }

    if (startDate) {
      effectiveStartStr = effectiveStartStr ? (startDate > effectiveStartStr ? startDate : effectiveStartStr) : startDate;
    }

    if (endDate) {
      effectiveEndStr = effectiveEndStr ? (endDate < effectiveEndStr ? endDate : effectiveEndStr) : endDate;
    }

    let parsedPage = 1;
    if (page && page !== '') {
      parsedPage = parseInt(page) || 1;
      res.cookie('coatingProductionsPage', parsedPage, { maxAge: 86400000, httpOnly: true });
    } else if (req.cookies.coatingProductionsPage) {
      parsedPage = parseInt(req.cookies.coatingProductionsPage) || 1;
    }

    const parsedLimit = parseInt(limit) || 10;
    const skip = (parsedPage - 1) * parsedLimit;

    let filter = { isDeleted: { $ne: true } };

    if (unit) filter.unit = Number(unit);
    if (req.query.shift) filter.shift = req.query.shift;
    if (brandId) filter.brandId = brandId;

    if (req.query.variantId) {
      const BottleSpec = require("../models/Bottlespecs");
      const specsWithVariant = await BottleSpec.find({ variantId: req.query.variantId }).select('_id');
      const specIds = specsWithVariant.map(s => s._id);

      if (coatingSpecId) {
        if (!specIds.map(id => id.toString()).includes(coatingSpecId.toString())) {
          filter.coatingSpecId = null; // Force empty result
        } else {
          filter.coatingSpecId = coatingSpecId;
        }
      } else {
        filter.coatingSpecId = { $in: specIds };
      }
    } else if (coatingSpecId) {
      filter.coatingSpecId = coatingSpecId;
    }

    if (effectiveStartStr || effectiveEndStr) {
      filter.date = {};
      if (effectiveStartStr) filter.date.$gte = effectiveStartStr;
      if (effectiveEndStr) filter.date.$lte = effectiveEndStr;
    }

    let productions = await CoatingProduction.find(filter)
      .populate({
        path: "brandId",
        populate: { path: "companyId" }
      })
      .populate({
        path: "coatingSpecId",
        populate: ["coatingTypeId", "variantId"]
      })
      .populate("shift")
      .populate("operatorId")
      .sort({ createdAt: -1 });

    if (companyId) {
      productions = productions.filter(p => p.brandId?.companyId?._id?.toString() === companyId);
    }

    if (search && search.trim() !== "") {
      const searchWord = search.trim();
      
      const searchTokens = searchWord.split(/[\W_]+/).filter(Boolean);
      let regexStr = "";
      
      if (searchTokens.length > 0) {
        const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        regexStr = searchTokens.map(escapeRegExp).join('[\\W_]+');
      } else {
        regexStr = searchWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }
      
      const wholeWordRegex = new RegExp(`(?:^|\\W)${regexStr}(?:\\W|$)`, "i");

      productions = productions.filter((p) => {
        const brandName = p.brandId?.name || "";
        const companyName = p.brandId?.companyId?.name || "";
        const bottleName = p.coatingSpecId?.bottleName || "";
        const variantName = p.coatingSpecId?.variantId?.variantName || "";
        const opName = p.operatorId?.name || "";
        const shade = p.coatingShade || "";
        const shiftName = p.shift?.name || "";

        return (
          wholeWordRegex.test(brandName) ||
          wholeWordRegex.test(companyName) ||
          wholeWordRegex.test(bottleName) ||
          wholeWordRegex.test(variantName) ||
          wholeWordRegex.test(opName) ||
          wholeWordRegex.test(shade) ||
          wholeWordRegex.test(shiftName)
        );
      });
    }

    const total = productions.length;
    const availableFYs = await getAvailableFinancialYears('coatingproductions');

    if (pagination === "false") {
      return res.json({
        success: true,
        data: productions,
        total,
        financialYear: activeFY,
        availableFinancialYears: availableFYs
      });
    }

    const paginatedProductions = productions.slice(skip, skip + parsedLimit);

    res.json({
      success: true,
      data: paginatedProductions,
      total,
      page: parsedPage,
      totalPages: Math.ceil(total / parsedLimit),
      financialYear: activeFY,
      availableFinancialYears: availableFYs
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ✅ GET SINGLE
const getSingleProduction = async (req, res) => {
  try {
    const { id } = req.params;
    const production = await CoatingProduction.findById(id)
      .populate({
        path: "brandId",
        populate: { path: "companyId" }
      })
      .populate({
        path: "coatingSpecId",
        populate: ["coatingTypeId"]
      })
      .populate("shift")
      .populate("operatorId");

    if (!production || production.isDeleted) {
      return res.status(404).json({ message: "Production log not found" });
    }

    res.status(200).json({ success: true, data: production });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ✅ UPDATE
const updateProduction = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      unit, brandId, coatingSpecId, coatingShade, shift, operatorId,
      actualQuantity, rejectionQuantity, totalActualCoatedBottle,
      totalBottleCoated, date, bottlePerBox, rejectionReason
    } = req.body;

    const existingProduction = await CoatingProduction.findById(id);
    if (!existingProduction || existingProduction.isDeleted) {
      return res.status(404).json({ message: "Production log not found" });
    }

    if (!checkRecordLockConstraint(req.user, existingProduction.date, 'coating-production-record-unlock')) {
      return res.status(403).json({ message: "Record Locked - This production record is older than yesterday and can no longer be edited." });
    }

    if (date && date !== existingProduction.date && !validateDateConstraint(req.user, date, 'coating-production-date-validation')) {
      return res.status(400).json({ message: "Invalid date. You are only allowed to select Yesterday, Today, or Tomorrow." });
    }

    if (unit && unit !== existingProduction.unit) {
      const isValidUnit = await checkValidUnit(unit);
      if (!isValidUnit) {
        return res.status(400).json({ message: "Invalid or inactive unit" });
      }
    }

    if (unit && coatingSpecId && date && shift) {
      const duplicate = await CoatingProduction.findOne({
        _id: { $ne: id },
        unit,
        coatingSpecId,
        date,
        shift,
        isDeleted: { $ne: true }
      });
      if (duplicate) {
        return res.status(400).json({ message: `Coating production for Shift ${shift} already exists for this spec in Unit ${unit} on ${date}` });
      }
    }

    const updated = await CoatingProduction.findByIdAndUpdate(
      id,
      { unit, brandId, coatingSpecId, coatingShade, shift, operatorId, actualQuantity, rejectionQuantity, totalActualCoatedBottle, totalBottleCoated, date, bottlePerBox, rejectionReason },
      { returnDocument: 'after' }
    )
      .populate({
        path: "brandId",
        populate: { path: "companyId" }
      })
      .populate({
        path: "coatingSpecId",
        populate: ["coatingTypeId"]
      })
      .populate("shift")
      .populate("operatorId");

    res.status(200).json({ success: true, data: updated });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// ✅ DELETE (Soft Delete)
const deleteProduction = async (req, res) => {
  try {
    const { id } = req.params;
    const production = await CoatingProduction.findByIdAndUpdate(id, { isDeleted: true }, { returnDocument: 'after' });

    if (!production) {
      return res.status(404).json({ message: "Production log not found" });
    }

    res.status(200).json({ success: true, message: "Production log deleted successfully" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

const getFinancialYears = async (req, res) => {
  try {
    const { getFinancialYearsForModule } = require('../utils/financialYear');
    const data = await getFinancialYearsForModule('coating-production');
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

module.exports = {
  addProduction,
  getAllProduction,
  getSingleProduction,
  updateProduction,
  deleteProduction,
  getFinancialYears,
};
