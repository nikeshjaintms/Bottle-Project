const mongoose = require("mongoose");
const SummaryStockEntry = require("../models/SummaryStockEntry");
const BottleConnection = require("../models/BottleConnection");
const { invalidateStockCache } = require("../utils/erpCache");

const VALID_TYPES = ["plain_stock", "plain_rejection", "process_rejection"];

function normalizeUtcDate(d) {
  const dt = new Date(d);
  dt.setUTCHours(0, 0, 0, 0);
  return dt;
}

exports.listEntries = async (req, res) => {
  try {
    const { type, companyId, bottleId, financialYear, page = 1, limit = 10 } = req.query;
    const filter = { isDeleted: { $ne: true } };

    if (type) {
      if (!VALID_TYPES.includes(type)) {
        return res.status(400).json({ success: false, message: "Invalid entry type" });
      }
      filter.type = type;
    }
    if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
      filter.companyId = new mongoose.Types.ObjectId(companyId);
    }
    if (bottleId && mongoose.Types.ObjectId.isValid(bottleId)) {
      filter.bottleId = new mongoose.Types.ObjectId(bottleId);
    }
    if (financialYear && !["all", "all years"].includes(String(financialYear).trim().toLowerCase())) {
      const { getFinancialYearRange } = require("../utils/financialYear");
      const fyRange = getFinancialYearRange(financialYear);
      if (!fyRange) {
        return res.status(400).json({ success: false, message: "Invalid financial year" });
      }
      filter.date = { $gte: fyRange.startDate, $lte: fyRange.endDate };
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const [items, total] = await Promise.all([
      SummaryStockEntry.find(filter)
        .sort({ date: -1, createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .populate("companyId", "name")
        .populate("bottleId", "bottleName")
        .populate("createdBy", "name")
        .lean(),
      SummaryStockEntry.countDocuments(filter),
    ]);

    return res.status(200).json({
      success: true,
      data: {
        items,
        total,
        page: pageNum,
        hasMore: skip + items.length < total,
      },
    });
  } catch (error) {
    console.error("Error listing summary stock entries:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.createEntry = async (req, res) => {
  try {
    const { type, companyId, bottleId, qty, date, remark } = req.body;

    if (!VALID_TYPES.includes(type)) {
      return res.status(400).json({ success: false, message: "Invalid entry type" });
    }
    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: "Valid companyId is required" });
    }
    if (!bottleId || !mongoose.Types.ObjectId.isValid(bottleId)) {
      return res.status(400).json({ success: false, message: "Valid bottleId is required" });
    }
    const numQty = Number(qty);
    if (!Number.isFinite(numQty) || numQty < 0 || !Number.isInteger(numQty)) {
      return res.status(400).json({ success: false, message: "Quantity must be a non-negative integer" });
    }
    if (!date) {
      return res.status(400).json({ success: false, message: "Date is required" });
    }

    const entry = await SummaryStockEntry.create({
      type,
      companyId,
      bottleId,
      qty: numQty,
      date: normalizeUtcDate(date),
      remark: (remark || "").trim(),
      createdBy: req.user._id,
    });

    invalidateStockCache();
    if (type === "plain_stock") {
      const { recomputePlainStock } = require("../utils/stockRecompute");
      await recomputePlainStock(bottleId, companyId, req.user._id);
    }

    return res.status(201).json({
      success: true,
      data: entry,
    });
  } catch (error) {
    console.error("Error creating summary stock entry:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateEntry = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid entry ID" });
    }
    const { qty, date, remark } = req.body;
    const numQty = Number(qty);
    if (!Number.isFinite(numQty) || numQty < 0 || !Number.isInteger(numQty)) {
      return res.status(400).json({ success: false, message: "Quantity must be a non-negative integer" });
    }
    if (!date) {
      return res.status(400).json({ success: false, message: "Date is required" });
    }

    const entry = await SummaryStockEntry.findOneAndUpdate(
      { _id: id, isDeleted: { $ne: true } },
      { $set: { qty: numQty, date: normalizeUtcDate(date), remark: (remark || "").trim() } },
      { new: true }
    );
    if (!entry) {
      return res.status(404).json({ success: false, message: "Entry not found" });
    }

    invalidateStockCache();
    if (entry.type === "plain_stock") {
      const { recomputePlainStock } = require("../utils/stockRecompute");
      await recomputePlainStock(entry.bottleId, entry.companyId, req.user._id);
    }
    return res.status(200).json({ success: true, data: entry });
  } catch (error) {
    console.error("Error updating summary stock entry:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteEntry = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid entry ID" });
    }

    const entry = await SummaryStockEntry.findOneAndUpdate(
      { _id: id, isDeleted: { $ne: true } },
      { $set: { isDeleted: true } },
      { new: true }
    );

    if (!entry) {
      return res.status(404).json({ success: false, message: "Entry not found" });
    }

    invalidateStockCache();
    if (entry.type === "plain_stock") {
      const { recomputePlainStock } = require("../utils/stockRecompute");
      await recomputePlainStock(entry.bottleId, entry.companyId, req.user._id);
    }

    return res.status(200).json({
      success: true,
      message: "Entry deleted",
      data: entry,
    });
  } catch (error) {
    console.error("Error deleting summary stock entry:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.listConnectedGroups = async (req, res) => {
  try {
    const { companyId } = req.query;
    const conns = await BottleConnection.find({ isDeleted: false }).populate("bottles").lean();
    const groups = [];
    for (const c of conns) {
      if (companyId && c.companyId && String(c.companyId) !== String(companyId)) continue;
      const validBottles = (c.bottles || []).filter((b) => b && !b.isDeleted);
      if (validBottles.length < 2) continue;
      const searchNames = Array.from(
        new Set(validBottles.flatMap((b) => [b.plainBottleName, b.bottleName, ...(b.bottleNames || [])].filter(Boolean)))
      );
      groups.push({
        _id: c._id,
        name: c.name || validBottles.map((b) => b.plainBottleName || b.bottleName).join(" + "),
        companyId: c.companyId || null,
        bottles: validBottles.map((b) => ({
          _id: b._id,
          bottleName: b.bottleName,
          plainBottleName: b.plainBottleName || b.bottleName,
        })),
        searchNames,
      });
    }
    return res.json({ success: true, data: groups });
  } catch (err) {
    console.error("listConnectedGroups error:", err);
    return res.status(500).json({ success: false, message: "Failed to load connected bottle groups" });
  }
};

exports.createConnectedPlainStock = async (req, res) => {
  try {
    const { companyId, connectionId, qty, date, remark = "", splits } = req.body;
    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: "Valid companyId is required" });
    }
    const cleanConnId = String(connectionId || "").replace(/^conn_/, "");
    if (!mongoose.Types.ObjectId.isValid(cleanConnId)) {
      return res.status(400).json({ success: false, message: "Valid connected bottle group is required" });
    }
    const totalQty = Number(qty);
    if (!Number.isInteger(totalQty) || totalQty < 0) {
      return res.status(400).json({ success: false, message: "Total stock must be a non-negative whole number" });
    }
    if (!date || isNaN(new Date(date).getTime())) {
      return res.status(400).json({ success: false, message: "Valid date is required" });
    }
    const normDate = normalizeUtcDate(date);

    const conn = await BottleConnection.findOne({ _id: cleanConnId, isDeleted: false }).populate("bottles").lean();
    if (!conn) {
      return res.status(404).json({ success: false, message: "Connected bottle group not found" });
    }
    const validBottles = (conn.bottles || []).filter((b) => b && !b.isDeleted);
    if (validBottles.length < 2) {
      return res.status(400).json({ success: false, message: "Only connected bottle groups with 2+ bottles are allowed" });
    }

    const validBottleIds = new Set(validBottles.map((b) => String(b._id)));
    if (!Array.isArray(splits) || splits.length !== validBottles.length) {
      return res.status(400).json({ success: false, message: "Provide an allocation for every bottle in the group" });
    }

    const finalSplits = [];
    const seenBottleIds = new Set();
    let splitTotal = 0;
    for (const split of splits) {
      const bottleRef = String(split.bottleId || "");
      if (!validBottleIds.has(bottleRef) || seenBottleIds.has(bottleRef)) {
        return res.status(400).json({ success: false, message: "Each group bottle must appear exactly once in the allocation" });
      }
      const splitQty = Number(split.qty);
      if (!Number.isInteger(splitQty) || splitQty < 0) {
        return res.status(400).json({ success: false, message: "Bottle allocations must be non-negative whole numbers" });
      }
      seenBottleIds.add(bottleRef);
      splitTotal += splitQty;
      finalSplits.push({ bottleId: bottleRef, qty: splitQty });
    }

    if (splitTotal !== totalQty) {
      return res.status(400).json({
        success: false,
        message: `Bottle allocations (${splitTotal}) must equal total stock (${totalQty})`,
      });
    }

    const { computeLivePlainStock } = require("../utils/stockRecompute");
    const liveStocks = await Promise.all(validBottles.map(async (bottle) => {
      const stock = await computeLivePlainStock(
        bottle._id,
        new mongoose.Types.ObjectId(companyId),
        normDate,
        null,
        null,
        { singleBottleOnly: true }
      );
      return {
        bottleId: String(bottle._id),
        available: Number(stock?.available ?? stock?.plainStock ?? stock) || 0,
      };
    }));
    const currentTotal = liveStocks.reduce((sum, stock) => sum + stock.available, 0);
    if (Math.abs(currentTotal - totalQty) > 0.000001) {
      return res.status(409).json({
        success: false,
        message: `Connected stock changed since it was loaded (current total: ${currentTotal}). Refresh and try again.`,
      });
    }

    const groupEntryId = new mongoose.Types.ObjectId().toString();
    const docs = finalSplits.map((s) => ({
      type: "plain_stock",
      companyId: new mongoose.Types.ObjectId(companyId),
      bottleId: new mongoose.Types.ObjectId(s.bottleId),
      qty: s.qty,
      allocatedQty: s.qty,
      date: normDate,
      remark: String(remark || "").trim(),
      groupEntryId,
      createdBy: req.user._id,
    }));

    const created = await SummaryStockEntry.insertMany(docs);
    invalidateStockCache();
    const { recomputePlainStock } = require("../utils/stockRecompute");
    await Promise.all(validBottles.map((bottle) =>
      recomputePlainStock(bottle._id, new mongoose.Types.ObjectId(companyId), req.user._id)
    ));
    const liveBottles = await Promise.all(validBottles.map(async (bottle) => {
      const stock = await computeLivePlainStock(
        bottle._id,
        new mongoose.Types.ObjectId(companyId),
        null,
        null,
        null,
        { singleBottleOnly: true }
      );
      return {
        _id: bottle._id,
        bottleName: bottle.bottleName,
        plainBottleName: bottle.plainBottleName || bottle.bottleName,
        plainStock: Number(stock?.available ?? stock?.plainStock ?? stock) || 0,
      };
    }));
    return res.status(201).json({
      success: true,
      data: {
        groupEntryId,
        items: created,
        bottles: liveBottles,
        totalPlainStock: liveBottles.reduce((sum, bottle) => sum + bottle.plainStock, 0),
      },
    });
  } catch (err) {
    console.error("createConnectedPlainStock error:", err);
    return res.status(500).json({ success: false, message: "Failed to save connected plain stock" });
  }
};

exports.deleteConnectedGroupEntry = async (req, res) => {
  try {
    const { groupEntryId } = req.params;
    if (!groupEntryId) {
      return res.status(400).json({ success: false, message: "groupEntryId is required" });
    }
    const entries = await SummaryStockEntry.find(
      { groupEntryId, isDeleted: { $ne: true } }
    ).select("companyId bottleId").lean();
    if (entries.length === 0) {
      return res.status(404).json({ success: false, message: "Connected group entry not found" });
    }
    const result = await SummaryStockEntry.updateMany(
      { groupEntryId, isDeleted: { $ne: true } },
      { $set: { isDeleted: true } }
    );
    invalidateStockCache();
    const { recomputePlainStock } = require("../utils/stockRecompute");
    await Promise.all(entries.map(entry =>
      recomputePlainStock(entry.bottleId, entry.companyId, req.user._id)
    ));
    return res.json({ success: true, message: "Deleted all parts of connected group entry", deletedCount: result.modifiedCount });
  } catch (err) {
    console.error("deleteConnectedGroupEntry error:", err);
    return res.status(500).json({ success: false, message: "Failed to delete connected group entry" });
  }
};

exports.getConnectedGroupInfo = async (req, res) => {
  try {
    const { companyId, bottleId, toDate, financialYear } = req.query;
    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId) || !bottleId || bottleId === "all") {
      return res.json({ success: true, data: null });
    }
    const asOfDate = toDate ? new Date(toDate) : null;
    if (toDate && Number.isNaN(asOfDate.getTime())) {
      return res.status(400).json({ success: false, message: "toDate must be a valid date." });
    }
    const strId = String(bottleId).trim();
    let conn = null;
    if (strId.startsWith("conn_")) {
      const cleanConnId = strId.replace(/^conn_/, "");
      if (mongoose.Types.ObjectId.isValid(cleanConnId)) {
        conn = await BottleConnection.findOne({ _id: cleanConnId, isDeleted: false }).populate("bottles").lean();
      }
    } else if (mongoose.Types.ObjectId.isValid(strId)) {
      conn = await BottleConnection.findOne({
        bottles: new mongoose.Types.ObjectId(strId),
        isDeleted: false,
        $or: [{ companyId: null }, { companyId: new mongoose.Types.ObjectId(companyId) }],
      })
        .populate("bottles")
        .lean();
    }
    if (!conn) {
      return res.json({ success: true, data: null });
    }
    const validBottles = (conn.bottles || []).filter((b) => b && !b.isDeleted);
    if (validBottles.length < 2) {
      return res.json({ success: true, data: null });
    }

    const compOid = new mongoose.Types.ObjectId(companyId);
    const { computeLivePlainStock } = require("../utils/stockRecompute");
    const bottlesWithStock = await Promise.all(
      validBottles.map(async (bottle) => {
        const stock = await computeLivePlainStock(
          bottle._id,
          compOid,
          null,
          null,
          null,
          { singleBottleOnly: true }
        );
        const liveStock = Number(stock?.available ?? stock?.plainStock ?? stock) || 0;
        return {
          _id: bottle._id,
          bottleName: bottle.bottleName,
          plainBottleName: bottle.plainBottleName || bottle.bottleName,
          plainStock: liveStock,
        };
      })
    );

    const totalPlainStock = bottlesWithStock.reduce((sum, b) => sum + b.plainStock, 0);
    const entryMatch = {
      type: "plain_stock",
      companyId: compOid,
      bottleId: { $in: validBottles.map((bottle) => bottle._id) },
      groupEntryId: { $type: "string", $ne: "" },
      isDeleted: { $ne: true },
    };
    if (financialYear && !["all", "all years"].includes(String(financialYear).trim().toLowerCase())) {
      const { getFinancialYearRange } = require("../utils/financialYear");
      const fyRange = getFinancialYearRange(financialYear);
      if (!fyRange) {
        return res.status(400).json({ success: false, message: "Invalid financial year" });
      }
      entryMatch.date = { $gte: fyRange.startDate, $lte: fyRange.endDate };
    }
    if (asOfDate) {
      const endOfDay = new Date(asOfDate);
      endOfDay.setUTCHours(23, 59, 59, 999);
      entryMatch.date = {
        ...(entryMatch.date || {}),
        $lte: entryMatch.date?.$lte && entryMatch.date.$lte < endOfDay
          ? entryMatch.date.$lte
          : endOfDay,
      };
    }
    const entries = await SummaryStockEntry.aggregate([
      { $match: entryMatch },
      { $sort: { date: -1, createdAt: -1, _id: -1 } },
      {
        $group: {
          _id: "$groupEntryId",
          date: { $first: "$date" },
          createdAt: { $first: "$createdAt" },
          remark: { $first: "$remark" },
          totalQty: { $sum: { $ifNull: ["$allocatedQty", "$qty"] } },
          bottles: {
            $push: {
              bottleId: "$bottleId",
              qty: { $ifNull: ["$allocatedQty", "$qty"] },
            },
          },
        },
      },
      { $sort: { date: -1, createdAt: -1 } },
      { $limit: 30 },
    ]);

    return res.json({
      success: true,
      data: {
        _id: conn._id,
        name: conn.name || validBottles.map((b) => b.plainBottleName || b.bottleName).join(" + "),
        bottles: bottlesWithStock,
        totalPlainStock,
        entries,
      },
    });
  } catch (err) {
    console.error("getConnectedGroupInfo error:", err);
    return res.status(500).json({ success: false, message: "Failed to load connected group info" });
  }
};
