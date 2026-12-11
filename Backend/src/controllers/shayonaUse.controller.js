const mongoose = require("mongoose");
const ShayonaUse = require("../models/ShayonaUse");
const Incoming = require("../models/Incoming");
const Company = require("../models/Company");
const BottlePerBox = require("../models/BottlePerBox");
const OpeningStock = require("../models/OpeningStock");
const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const {
  computeLivePlainStock,
  recomputePlainStock,
  replayStockAllocations,
} = require("../utils/stockRecompute");

const inFlightLocks = new Set();

function normalizeUtcDate(d) {
  const dt = new Date(d);
  dt.setUTCHours(0, 0, 0, 0);
  return dt;
}

async function findShayonaCompany() {
  return Company.findOne({
    name: /^shayona$/i,
    isDeleted: { $ne: true },
  }).lean();
}

function isShayonaCompany(company) {
  return Boolean(company && /^shayona$/i.test((company.name || "").trim()));
}

/**
 * Repair any pending ShayonaUse records left by a partial failure between
 * creating ShayonaUse (pending) and linking the auto-created Incoming.
 */
async function repairOrphanedShayonaUse() {
  const pendingDocs = await ShayonaUse.find({
    status: "pending",
    isDeleted: { $ne: true },
  }).lean();

  let repaired = 0;
  for (const doc of pendingDocs) {
    const matchingIncoming = await Incoming.findOne({
      billToId: doc.targetCompanyId,
      source: "shayona_use",
      isDeleted: { $ne: true },
      documentDate: doc.date,
      "items.bottleId": doc.bottleId,
      "items.totalQty": doc.qty,
    })
      .sort({ createdAt: -1 })
      .lean();

    if (matchingIncoming) {
      await ShayonaUse.updateOne(
        { _id: doc._id },
        { $set: { incomingId: matchingIncoming._id, status: "active" } }
      );
      repaired++;
    } else {
      await ShayonaUse.updateOne(
        { _id: doc._id },
        { $set: { status: "deleted", isDeleted: true } }
      );
      repaired++;
    }
  }
  return repaired;
}

async function validateTransferStock({ sourceCompanyId, bottleId, targetDate, deltaQty }) {
  if (deltaQty <= 0) return { ok: true };

  // 1. Check OpeningStock date
  const activeOpening = await OpeningStock.findOne({
    company: sourceCompanyId,
    bottleId,
    isActive: true,
  }).lean();

  if (activeOpening && activeOpening.asOfDate) {
    const openingDate = normalizeUtcDate(activeOpening.asOfDate);
    if (targetDate < openingDate) {
      const openingStr = openingDate.toISOString().split("T")[0];
      return {
        ok: false,
        message: `Date cannot be before the latest OpeningStock date (${openingStr}); entries before opening are already included in opening stock.`,
      };
    }
  }

  // 2. Check available stock on targetDate
  const liveAtDate = await computeLivePlainStock(
    bottleId,
    sourceCompanyId,
    targetDate,
    null,
    null,
    { singleBottleOnly: true }
  );
  const availAtDate = Number(liveAtDate?.available ?? liveAtDate?.plainStock ?? liveAtDate) || 0;
  if (deltaQty > availAtDate) {
    return {
      ok: false,
      message: `Insufficient plain stock on ${targetDate.toISOString().split("T")[0]}. Available: ${availAtDate}, requested: ${deltaQty}.`,
    };
  }

  // 3. Check that no later day goes negative
  const futureDates = new Set();
  futureDates.add(normalizeUtcDate(new Date()).toISOString().split("T")[0]);

  const [futureLacquer, futurePrinting, futureShayona] = await Promise.all([
    LacquerPlan.find({
      isDeleted: { $ne: true },
      planDate: { $gt: targetDate },
      $or: [
        { companyId: sourceCompanyId },
        { canonicalCompanyId: sourceCompanyId },
        { stockSources: sourceCompanyId },
        { "stockAllocation.companyId": sourceCompanyId },
      ],
    })
      .select("planDate")
      .lean(),
    PrintingPlan.find({
      isDeleted: { $ne: true },
      planDate: { $gt: targetDate },
      $or: [
        { companyId: sourceCompanyId },
        { canonicalCompanyId: sourceCompanyId },
        { stockSources: sourceCompanyId },
        { "stockAllocation.companyId": sourceCompanyId },
      ],
    })
      .select("planDate")
      .lean(),
    ShayonaUse.find({
      sourceCompanyId,
      bottleId,
      isDeleted: { $ne: true },
      status: "active",
      date: { $gt: targetDate },
    })
      .select("date")
      .lean(),
  ]);

  for (const d of [...futureLacquer, ...futurePrinting]) {
    if (d.planDate) futureDates.add(normalizeUtcDate(d.planDate).toISOString().split("T")[0]);
  }
  for (const d of futureShayona) {
    if (d.date) futureDates.add(normalizeUtcDate(d.date).toISOString().split("T")[0]);
  }

  const targetStr = targetDate.toISOString().split("T")[0];
  for (const dateStr of futureDates) {
    if (dateStr <= targetStr) continue;
    const fDate = new Date(dateStr + "T00:00:00.000Z");
    const liveFuture = await computeLivePlainStock(
      bottleId,
      sourceCompanyId,
      fDate,
      null,
      null,
      { singleBottleOnly: true }
    );
    const availFuture = Number(liveFuture?.available ?? liveFuture?.plainStock ?? liveFuture) || 0;
    if (availFuture - deltaQty < 0) {
      return {
        ok: false,
        message: `This transfer would make plain stock negative on ${dateStr} (available: ${availFuture}, deduction: ${deltaQty}).`,
      };
    }
  }

  return { ok: true };
}

exports.listShayonaUse = async (req, res) => {
  try {
    const { companyId, bottleId, financialYear, page = 1, limit = 10 } = req.query;
    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: "Invalid companyId" });
    }
    let bottleFilter = bottleId;
    if (bottleId && String(bottleId).startsWith("conn_")) {
      const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
      const info = await getConnectedBottleInfo(companyId, bottleId);
      if (!info || !info.bottleIds || info.bottleIds.length === 0) {
        return res.status(200).json({ success: true, data: { items: [], total: 0, page: 1, limit: 10, hasMore: false } });
      }
      bottleFilter = { $in: info.bottleIds };
    } else if (!bottleId || !mongoose.Types.ObjectId.isValid(bottleId)) {
      return res.status(400).json({ success: false, message: "Invalid bottleId" });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
    const skip = (pageNum - 1) * limitNum;

    const filter = {
      sourceCompanyId: companyId,
      bottleId: bottleFilter,
      isDeleted: { $ne: true },
      status: "active",
    };
    if (financialYear && !["all", "all years"].includes(String(financialYear).trim().toLowerCase())) {
      const { getFinancialYearRange } = require("../utils/financialYear");
      const fyRange = getFinancialYearRange(financialYear);
      if (!fyRange) {
        return res.status(400).json({ success: false, message: "Invalid financial year" });
      }
      filter.date = { $gte: fyRange.startDate, $lte: fyRange.endDate };
    }

    const [items, total] = await Promise.all([
      ShayonaUse.find(filter)
        .sort({ date: -1, createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      ShayonaUse.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      data: {
        items,
        total,
        page: pageNum,
        limit: limitNum,
        hasMore: skip + items.length < total,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.createShayonaUse = async (req, res) => {
  const { sourceCompanyId, bottleId, qty, date, remark = "" } = req.body;
  const lockKey = `${req.user?._id || "anon"}:${sourceCompanyId}:${bottleId}`;

  if (inFlightLocks.has(lockKey)) {
    return res.status(409).json({
      success: false,
      message: "A Shayona use save is already in progress for this bottle.",
    });
  }
  inFlightLocks.add(lockKey);

  try {
    if (!sourceCompanyId || !mongoose.Types.ObjectId.isValid(sourceCompanyId)) {
      return res.status(400).json({ success: false, message: "Invalid sourceCompanyId" });
    }
    let resolvedBottleId = bottleId;
    if (bottleId && String(bottleId).startsWith("conn_")) {
      const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
      const info = await getConnectedBottleInfo(sourceCompanyId, bottleId);
      if (!info || !info.primaryBottle) {
        return res.status(400).json({ success: false, message: "Connected bottle group not found" });
      }
      resolvedBottleId = info.primaryBottle._id;
    } else if (!bottleId || !mongoose.Types.ObjectId.isValid(bottleId)) {
      return res.status(400).json({ success: false, message: "Invalid bottleId" });
    }

    const qtyNum = Number(qty);
    if (!Number.isInteger(qtyNum) || qtyNum <= 0) {
      return res.status(400).json({
        success: false,
        message: "Quantity must be a positive whole number.",
      });
    }

    const parsedDate = date ? normalizeUtcDate(date) : normalizeUtcDate(new Date());
    if (isNaN(parsedDate.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid date." });
    }

    const [sourceCompany, shayonaCompany, bottle] = await Promise.all([
      Company.findOne({ _id: sourceCompanyId, isDeleted: { $ne: true } }).lean(),
      findShayonaCompany(),
      BottlePerBox.findOne({ _id: resolvedBottleId, isDeleted: { $ne: true } }).lean(),
    ]);

    if (!sourceCompany) {
      return res.status(404).json({ success: false, message: "Source company not found." });
    }
    if (!shayonaCompany) {
      return res.status(404).json({ success: false, message: "Shayona company not found." });
    }
    if (isShayonaCompany(sourceCompany) || String(sourceCompany._id) === String(shayonaCompany._id)) {
      return res.status(400).json({
        success: false,
        message: "Shayona use is only allowed from another company into Shayona.",
      });
    }
    if (!bottle) {
      return res.status(404).json({ success: false, message: "Matching bottle record not found." });
    }

    const stockCheck = await validateTransferStock({
      sourceCompanyId: sourceCompany._id,
      bottleId: bottle._id,
      targetDate: parsedDate,
      deltaQty: qtyNum,
    });
    if (!stockCheck.ok) {
      return res.status(400).json({ success: false, message: stockCheck.message });
    }

    // Step 1: Create pending ShayonaUse
    const shayonaUseDoc = await ShayonaUse.create({
      sourceCompanyId: sourceCompany._id,
      targetCompanyId: shayonaCompany._id,
      bottleId: bottle._id,
      qty: qtyNum,
      date: parsedDate,
      remark: (remark || "").trim(),
      status: "pending",
      isDeleted: false,
      createdBy: req.user._id,
    });

    // Step 2: Create auto Incoming for Shayona
    let incomingDoc;
    try {
      incomingDoc = await Incoming.create({
        documentDate: parsedDate,
        deliveryNumber: "",
        vehicleNo: "",
        billToId: shayonaCompany._id,
        items: [
          {
            bottleId: bottle._id,
            box: 0,
            qty: qtyNum,
            totalQty: qtyNum,
          },
        ],
        remark: `Shayona use from ${sourceCompany.name}`,
        source: "shayona_use",
        createdBy: req.user._id,
      });
    } catch (incomingErr) {
      await ShayonaUse.updateOne(
        { _id: shayonaUseDoc._id },
        { $set: { status: "deleted", isDeleted: true } }
      );
      throw incomingErr;
    }

    // Step 3: Link Incoming and activate ShayonaUse
    shayonaUseDoc.incomingId = incomingDoc._id;
    shayonaUseDoc.status = "active";
    await shayonaUseDoc.save();

    await Promise.all([
      recomputePlainStock(bottle._id, sourceCompany._id, req.user._id, req),
      recomputePlainStock(bottle._id, shayonaCompany._id, req.user._id, req),
      replayStockAllocations(bottle._id, parsedDate, [sourceCompany._id, shayonaCompany._id], req.user._id),
    ]);

    return res.status(201).json({
      success: true,
      data: shayonaUseDoc,
      message: "Shayona use saved successfully.",
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  } finally {
    inFlightLocks.delete(lockKey);
  }
};

exports.updateShayonaUse = async (req, res) => {
  try {
    const { id } = req.params;
    const { qty, date, remark } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid id" });
    }

    const doc = await ShayonaUse.findOne({ _id: id, isDeleted: { $ne: true }, status: "active" });
    if (!doc) {
      return res.status(404).json({ success: false, message: "Shayona use entry not found." });
    }

    const qtyNum = qty !== undefined ? Number(qty) : doc.qty;
    if (!Number.isInteger(qtyNum) || qtyNum <= 0) {
      return res.status(400).json({ success: false, message: "Quantity must be a positive whole number." });
    }

    const parsedDate = date ? normalizeUtcDate(date) : doc.date;
    if (isNaN(parsedDate.getTime())) {
      return res.status(400).json({ success: false, message: "Invalid date." });
    }

    const deltaQty = qtyNum - doc.qty;
    if (deltaQty > 0) {
      const stockCheck = await validateTransferStock({
        sourceCompanyId: doc.sourceCompanyId,
        bottleId: doc.bottleId,
        targetDate: parsedDate,
        deltaQty,
      });
      if (!stockCheck.ok) {
        return res.status(400).json({ success: false, message: stockCheck.message });
      }
    }

    const oldDate = doc.date;
    doc.qty = qtyNum;
    doc.date = parsedDate;
    if (remark !== undefined) doc.remark = String(remark).trim();
    await doc.save();

    if (doc.incomingId) {
      await Incoming.updateOne(
        { _id: doc.incomingId },
        {
          $set: {
            documentDate: parsedDate,
            "items.0.qty": qtyNum,
            "items.0.totalQty": qtyNum,
          },
        }
      );
    }

    const replayFrom = parsedDate < oldDate ? parsedDate : oldDate;
    await Promise.all([
      recomputePlainStock(doc.bottleId, doc.sourceCompanyId, req.user._id, req),
      recomputePlainStock(doc.bottleId, doc.targetCompanyId, req.user._id, req),
      replayStockAllocations(doc.bottleId, replayFrom, [doc.sourceCompanyId, doc.targetCompanyId], req.user._id),
    ]);

    return res.json({ success: true, data: doc, message: "Shayona use updated." });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.deleteShayonaUse = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid id" });
    }

    const doc = await ShayonaUse.findOne({ _id: id, isDeleted: { $ne: true }, status: "active" });
    if (!doc) {
      return res.status(404).json({ success: false, message: "Shayona use entry not found." });
    }

    doc.isDeleted = true;
    doc.status = "deleted";
    await doc.save();

    if (doc.incomingId) {
      await Incoming.updateOne({ _id: doc.incomingId }, { $set: { isDeleted: true } });
    }

    await Promise.all([
      recomputePlainStock(doc.bottleId, doc.sourceCompanyId, req.user._id, req),
      recomputePlainStock(doc.bottleId, doc.targetCompanyId, req.user._id, req),
      replayStockAllocations(doc.bottleId, doc.date, [doc.sourceCompanyId, doc.targetCompanyId], req.user._id),
    ]);

    return res.json({ success: true, message: "Shayona use deleted and reversed." });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

exports.repairOrphanedShayonaUse = repairOrphanedShayonaUse;
