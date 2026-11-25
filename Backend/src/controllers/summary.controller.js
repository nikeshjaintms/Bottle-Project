const mongoose = require("mongoose");
const Company = require("../models/Company");
const Incoming = require("../models/Incoming");
const ShrenoIncoming = require("../models/ShrenoIncoming");
const Dispatch = require("../models/Dispatch");
const BottlePerBox = require("../models/BottlePerBox");
const BottleSpec = require("../models/Bottlespecs");
const Variant = require("../models/Variant");
const PrintingType = require("../models/PrintingType");
const { matchBottleNameFromMaster, normalizeBottleForMatching } = require("../utils/bottleMatching");
const { computeLivePlainStock } = require("../utils/stockRecompute");

const SHRENO_COMPANY_ID = "6a17d6d3e933dc474615eb92";

// Pagination defaults
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/**
 * Decode cursor format: "createdAt|_id"
 */
function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    const [createdAtStr, id] = cursor.split("|");
    return {
      createdAt: new Date(createdAtStr),
      _id: id
    };
  } catch {
    return null;
  }
}

/**
 * Encode cursor format: "createdAt|_id"
 */
function encodeCursor(doc) {
  if (!doc) return null;
  const createdAt = doc.createdAt || new Date();
  return `${createdAt.toISOString()}|${doc._id.toString()}`;
}

/**
 * Check if a company ID or company document corresponds to SHRENO
 */
function isShrenoCompany(companyId, companyDoc) {
  if (!companyId) return false;
  if (String(companyId) === SHRENO_COMPANY_ID) return true;
  if (companyDoc && companyDoc.name && /shreno/i.test(companyDoc.name)) return true;
  return false;
}

/**
 * Helper to build bottle resolver cache
 */
async function getBottleMasterData() {
  const allBottlePerBoxes = await BottlePerBox.find({ isDeleted: { $ne: true } }).lean();
  const idMap = new Map();
  for (const b of allBottlePerBoxes) {
    idMap.set(b._id.toString(), b);
  }
  return { allBottlePerBoxes, idMap };
}

/**
 * Resolve a bottle reference (ObjectId, string, or null) to a canonical BottlePerBox or unmatched entry
 */
function resolveBottleReference(bottleRef, allBottlePerBoxes, idMap) {
  if (!bottleRef) {
    return {
      bottleId: "unspecified",
      bottleName: "Unspecified Bottle",
      plainBottleName: "Unspecified Bottle",
      isUnmatched: true,
      rawRef: null
    };
  }

  // 1. If it's an ObjectId or 24-hex string
  const strRef = typeof bottleRef === 'object' && bottleRef._id ? bottleRef._id.toString() : String(bottleRef).trim();
  if (mongoose.Types.ObjectId.isValid(strRef) && idMap.has(strRef)) {
    const b = idMap.get(strRef);
    return {
      bottleId: b._id.toString(),
      bottleName: b.bottleName || b.plainBottleName || "Unnamed Bottle",
      plainBottleName: b.plainBottleName || b.bottleName || "Unnamed Bottle",
      isUnmatched: false,
      rawRef: strRef
    };
  }

  // 2. If it's a string name or text (or ObjectId not in BottlePerBox)
  const matchResult = matchBottleNameFromMaster(strRef, allBottlePerBoxes);
  if (!matchResult.unmatched && matchResult.bottleName && matchResult.bottleName !== 'MISSING') {
    const matchedDoc = allBottlePerBoxes.find(b => b.bottleName === matchResult.bottleName);
    if (matchedDoc) {
      return {
        bottleId: matchedDoc._id.toString(),
        bottleName: matchedDoc.bottleName,
        plainBottleName: matchedDoc.plainBottleName || matchedDoc.bottleName,
        isUnmatched: false,
        rawRef: strRef
      };
    }
  }

  // 3. Fallback: flag as unmatched bottle so it is NEVER silently dropped
  const cleanName = strRef.length > 50 ? strRef.substring(0, 50) + "..." : strRef;
  return {
    bottleId: `unmatched_${encodeURIComponent(cleanName)}`,
    bottleName: cleanName,
    plainBottleName: cleanName,
    isUnmatched: true,
    rawRef: strRef
  };
}

/**
 * Build a matcher function for a target bottle
 */
async function buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, companyId = null) {
  if (!bottleId || bottleId === 'all') {
    return () => true;
  }

  const { getConnectedBottleInfo, normalizeName } = require('../utils/connectedBottlesHelper');
  const connectedInfo = await getConnectedBottleInfo(companyId, bottleId);

  if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
    return (bottleRef) => {
      const resolved = resolveBottleReference(bottleRef, allBottlePerBoxes, idMap);
      if (!resolved) return false;
      if (connectedInfo.bottleIdStrings.includes(resolved.bottleId)) return true;
      if (connectedInfo.bottleNames.includes(resolved.bottleName) || connectedInfo.bottleNames.includes(resolved.plainBottleName)) return true;
      const norm = normalizeName(resolved.bottleName || resolved.plainBottleName);
      if (connectedInfo.normalizedNames.includes(norm)) return true;
      return false;
    };
  }

  let targetBottleName = "";
  if (bottleId.startsWith("unmatched_")) {
    targetBottleName = decodeURIComponent(bottleId.replace("unmatched_", ""));
  } else {
    targetBottleName = bottleId;
  }

  return (bottleRef) => {
    const resolved = resolveBottleReference(bottleRef, allBottlePerBoxes, idMap);
    return resolved && resolved.bottleName.toLowerCase() === targetBottleName.toLowerCase();
  };
}

exports.getIncomingPaginated = async (req, res) => {
  try {
    const { companyId, bottleId, limit = DEFAULT_LIMIT, cursor, fromDate, toDate, search, financialYear } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const {
      getFinancialYearRange,
      getCurrentFinancialYear,
      computeOldStockForBottles
    } = require('../utils/financialYear');

    const currentFY = getCurrentFinancialYear();
    const activeFY = financialYear !== undefined ? financialYear : currentFY;
    const fyRange = getFinancialYearRange(activeFY);

    let effectiveFrom = null;
    let effectiveTo = null;
    if (fyRange) {
      effectiveFrom = fyRange.startDate;
      effectiveTo = fyRange.endDate;
    }
    if (fromDate) {
      const from = new Date(fromDate);
      from.setHours(0, 0, 0, 0);
      effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), from.getTime())) : from;
    }
    if (toDate) {
      const to = new Date(toDate);
      to.setHours(23, 59, 59, 999);
      effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), to.getTime())) : to;
    }

    const parsedLimit = Math.min(parseInt(limit) || DEFAULT_LIMIT, MAX_LIMIT);
    const company = await Company.findById(companyId).lean();
    const isShreno = isShrenoCompany(companyId, company);
    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    // Build bottle matcher
    const matchesTargetBottle = await buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, companyId);

    // Build query
    const billToIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;
    const query = { billToId: billToIdCondition, isDeleted: { $ne: true } };
    if (bottleId && bottleId !== 'all') {
      const { getConnectedBottleInfo } = require('../utils/connectedBottlesHelper');
      const connInfo = await getConnectedBottleInfo(companyId, bottleId);
      if (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0) {
        const bottleIdsArr = [];
        for (const bId of connInfo.bottleIds) {
          if (mongoose.Types.ObjectId.isValid(bId)) {
            bottleIdsArr.push(new mongoose.Types.ObjectId(bId));
            bottleIdsArr.push(String(bId));
          } else {
            bottleIdsArr.push(bId);
          }
        }
        query["items.bottleId"] = { $in: bottleIdsArr };
      }
    }

    if (effectiveFrom || effectiveTo) {
      const dateRange = {};
      if (effectiveFrom) dateRange.$gte = effectiveFrom;
      if (effectiveTo) dateRange.$lte = effectiveTo;
      query.documentDate = dateRange;
    }

    // Keyset pagination: cursor-based
    const cursorData = decodeCursor(cursor);
    if (cursorData) {
      const cursorObjectId = mongoose.Types.ObjectId.isValid(cursorData._id)
        ? new mongoose.Types.ObjectId(cursorData._id)
        : cursorData._id;
      query.$or = [
        { createdAt: { $lt: cursorData.createdAt } },
        { createdAt: cursorData.createdAt, _id: { $lt: cursorObjectId } }
      ];
      // Exclude OLD STOCK on subsequent pages so it only ever appears on page 1
      query.deliveryNumber = { $not: /^\s*old\s*stock\s*$/i };
    }

    // Fetch more than limit to account for bottle/search filtering
    const fetchSize = parsedLimit * 3; // Fetch 3x to have buffer for filtering

    const oldStockMatchExpr = {
      $or: [
        { $eq: ["$isOpeningBalance", true] },
        { $eq: ["$isOldStock", true] },
        {
          $regexMatch: {
            input: { $ifNull: ["$deliveryNumber", ""] },
            regex: "^\\s*old\\s*stock\\s*$",
            options: "i"
          }
        },
        {
          $regexMatch: {
            input: { $ifNull: ["$challanNo", ""] },
            regex: "^\\s*old\\s*stock\\s*$",
            options: "i"
          }
        }
      ]
    };

    const incomingPipeline = [
      { $match: query },
      {
        $addFields: {
          isOldStockSort: {
            $cond: [
              oldStockMatchExpr,
              0,
              1
            ]
          }
        }
      },
      {
        $sort: {
          isOldStockSort: 1,
          createdAt: -1,
          _id: -1
        }
      },
      { $limit: fetchSize + 1 }
    ];

    const docs = await Incoming.aggregate(incomingPipeline);

    const hasMore = docs.length > fetchSize;

    // Process items (flatten bottle structure for display), filter by bottle
    const processedItems = [];
    let lastDoc = null;

    for (const inc of docs.slice(0, fetchSize)) {
      lastDoc = inc;
      for (const item of inc.items || []) {
        const resolved = resolveBottleReference(item.bottleId, allBottlePerBoxes, idMap);

        // Filter by target bottle
        if (!matchesTargetBottle(item.bottleId)) {
          continue;
        }

        // Apply search filter
        if (search && !resolved.bottleName.toLowerCase().includes(search.toLowerCase())) {
          continue;
        }

        const totalQty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;
        const poOrderQty = Number(inc.poOrderQty) || null;

        const isOldStockRow = Boolean(
          inc.isOldStock ||
          inc.isOpeningBalance ||
          /^\s*old\s*stock\s*$/i.test(String(inc.deliveryNumber || inc.challanNo || ''))
        );

        processedItems.push({
          _id: `${inc._id}_${item._id || processedItems.length}`,
          docId: inc._id,
          // New field names (what page reads)
          date: inc.documentDate || inc.createdAt,
          challanNo: inc.deliveryNumber || "-",
          // Old field names (backward compat)
          documentDate: inc.documentDate || inc.createdAt,
          deliveryNumber: inc.deliveryNumber || "-",
          poNo: inc.poNo || "-",
          poDate: inc.poDate || null,
          poOrderQty: poOrderQty,
          bottleId: resolved.bottleId,
          bottleName: resolved.bottleName,
          box: Number(item.box) || 0,
          qty: Number(item.qty) || 0,
          totalQty: totalQty,
          isImported: Boolean(inc.isImported),
          isOldStock: isOldStockRow
        });

        // Stop if we have enough items
        if (processedItems.length >= parsedLimit) {
          break;
        }
      }
      if (processedItems.length >= parsedLimit) {
        break;
      }
    }

    // Ensure any OLD STOCK rows in processedItems come first
    processedItems.sort((a, b) => {
      const aOld = a.isOldStock || /^\s*old\s*stock\s*$/i.test(String(a.challanNo || a.deliveryNumber || ''));
      const bOld = b.isOldStock || /^\s*old\s*stock\s*$/i.test(String(b.challanNo || b.deliveryNumber || ''));
      if (aOld && !bOld) return -1;
      if (!aOld && bOld) return 1;
      return 0;
    });

    let nextCursor = null;
    if ((hasMore || processedItems.length >= parsedLimit) && lastDoc) {
      nextCursor = encodeCursor(lastDoc);
    }

    // Check if OLD STOCK row should be prepended (only on initial load, no search, FY active)
    const isSearchActive = Boolean(search && search.trim());
    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const showOldStock = !cursor && !isSearchActive && fyRange && !isFromAfterFyStart;

    let oldStockItems = [];
    if (showOldStock) {
      let targetBottles = [];
      if (bottleId && bottleId !== 'all') {
        const { getConnectedBottleInfo } = require('../utils/connectedBottlesHelper');
        const connInfo = await getConnectedBottleInfo(companyId, bottleId);
        if (connInfo && connInfo.bottles && connInfo.bottles.length > 0) {
          targetBottles = connInfo.bottles;
        } else {
          targetBottles = [bottleId];
        }
      }
      const oldStockResults = await computeOldStockForBottles(companyId, targetBottles, fyRange.prevClosingDate);
      oldStockItems = oldStockResults.map(r => {
        const bPerBox = Number(r.bottlePerBox) > 0 ? Number(r.bottlePerBox) : null;
        const totalQty = Number(r.oldStock) || 0;
        const box = (bPerBox && bPerBox > 0) ? parseFloat((totalQty / bPerBox).toFixed(2)) : 0;
        const qty = bPerBox || 0;
        return {
          _id: `old-stock-${(r.bottleId?._id || r.bottleId || r.bottleName).toString()}`,
          docId: `old-stock-${(r.bottleId?._id || r.bottleId || r.bottleName).toString()}`,
          date: fyRange.utcStartDate,
          documentDate: fyRange.utcStartDate,
          displayDate: fyRange.displayDate,
          challanNo: "—",
          deliveryNumber: "—",
          poNo: "—",
          poDate: null,
          poOrderQty: null,
          bottleId: r.bottleId,
          bottleName: r.bottleName,
          bottlePerBox: bPerBox,
          box,
          qty,
          totalQty: r.oldStock,
          isOldStock: true,
          isImported: false
        };
      });
    }

    const finalItems = [...oldStockItems, ...processedItems.slice(0, parsedLimit)];

    res.json({
      success: true,
      data: {
        items: finalItems,
        nextCursor,
        hasMore: hasMore || processedItems.length > parsedLimit,
        oldStockItems
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/dispatch-paginated?companyId=&bottleId=&limit=&cursor=&fromDate=&toDate=&search=
 * Keyset pagination for Dispatch records with filters, optionally filtered by bottle
 */
exports.getDispatchPaginated = async (req, res) => {
  try {
    const { companyId, bottleId, limit = DEFAULT_LIMIT, cursor, fromDate, toDate, search, financialYear } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const {
      getFinancialYearRange,
      getCurrentFinancialYear
    } = require('../utils/financialYear');

    const currentFY = getCurrentFinancialYear();
    const activeFY = financialYear !== undefined ? financialYear : currentFY;
    const fyRange = getFinancialYearRange(activeFY);

    let effectiveFrom = null;
    let effectiveTo = null;
    if (fyRange) {
      effectiveFrom = fyRange.startDate;
      effectiveTo = fyRange.endDate;
    }
    if (fromDate) {
      const from = new Date(fromDate);
      from.setHours(0, 0, 0, 0);
      effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), from.getTime())) : from;
    }
    if (toDate) {
      const to = new Date(toDate);
      to.setHours(23, 59, 59, 999);
      effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), to.getTime())) : to;
    }

    const parsedLimit = Math.min(parseInt(limit) || DEFAULT_LIMIT, MAX_LIMIT);
    const company = await Company.findById(companyId).lean();
    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    // Build bottle matcher
    const matchesTargetBottle = await buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, companyId);

    // Build query
    const companyIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;
    const query = { companyId: companyIdCondition, isDeleted: { $ne: true } };

    if (effectiveFrom || effectiveTo) {
      const dateRange = {};
      if (effectiveFrom) dateRange.$gte = effectiveFrom;
      if (effectiveTo) dateRange.$lte = effectiveTo;
      query.dispatchDate = dateRange;
    }

    // Keyset pagination: cursor-based
    const cursorData = decodeCursor(cursor);
    if (cursorData) {
      query.$or = [
        { createdAt: { $lt: cursorData.createdAt } },
        { createdAt: cursorData.createdAt, _id: { $lt: new mongoose.Types.ObjectId(cursorData._id) } }
      ];
    }

    // Fetch more than limit to account for bottle/search filtering
    const fetchSize = parsedLimit * 3;
    const docs = await Dispatch.find(query)
      .populate("items.variantId", "variantName")
      .sort({ createdAt: -1, _id: -1 })
      .limit(fetchSize + 1)
      .lean();

    const hasMore = docs.length > fetchSize;

    // Process items
    const processedItems = [];
    let lastDoc = null;

    for (const disp of docs.slice(0, fetchSize)) {
      lastDoc = disp;
      for (const item of disp.items || []) {
        const ref = item.bottleId || item.productName;
        const resolved = resolveBottleReference(ref, allBottlePerBoxes, idMap);

        // Filter by target bottle
        if (!matchesTargetBottle(ref)) {
          continue;
        }

        // Apply search filter
        if (search && !resolved.bottleName.toLowerCase().includes(search.toLowerCase())) {
          continue;
        }

        const totalQty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;

        processedItems.push({
          _id: `${disp._id}_${item._id || processedItems.length}`,
          docId: disp._id,
          itemId: item._id,
          // New field names (what page reads)
          date: disp.dispatchDate || disp.createdAt,
          gatePassNo: disp.gatePassNo || "-",
          coating: item.coatingShade || "-",
          printing: (item.variantId && item.variantId.variantName) || item.printing || "-",
          detectedTextColor: item.detectedTextColor || (item.printingTypeId && item.printingTypeId.name) || "-",
          productName: item.productName || (item.variantId && item.variantId.variantName) || resolved.bottleName || "-",
          remarks: item.remarks || "-",
          // Old field names (backward compat)
          dispatchDate: disp.dispatchDate || disp.createdAt,
          bottleId: resolved.bottleId,
          bottleName: resolved.bottleName,
          box: Number(item.box) || 0,
          qty: Number(item.qty) || 0,
          totalQty: totalQty,
          isImported: Boolean(disp.isImported)
        });

        if (processedItems.length >= parsedLimit) {
          break;
        }
      }
      if (processedItems.length >= parsedLimit) {
        break;
      }
    }

    let nextCursor = null;
    if ((hasMore || processedItems.length >= parsedLimit) && lastDoc) {
      nextCursor = encodeCursor(lastDoc);
    }

    res.json({
      success: true,
      data: {
        items: processedItems.slice(0, parsedLimit),
        nextCursor,
        hasMore: hasMore || processedItems.length > parsedLimit
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/shreno-incoming-paginated?limit=&cursor=&fromDate=&toDate=&search=
 * Keyset pagination for SHRENO Incoming records
 */
exports.getShrenoIncomingPaginated = async (req, res) => {
  try {
    const { limit = DEFAULT_LIMIT, cursor, fromDate, toDate, search, bottleId, financialYear } = req.query;

    const {
      getFinancialYearRange,
      getCurrentFinancialYear,
      computeShrenoOldStockForBottles
    } = require('../utils/financialYear');

    const currentFY = getCurrentFinancialYear();
    const activeFY = financialYear !== undefined ? financialYear : currentFY;
    const fyRange = getFinancialYearRange(activeFY);

    let effectiveFrom = null;
    let effectiveTo = null;
    if (fyRange) {
      effectiveFrom = fyRange.startDate;
      effectiveTo = fyRange.endDate;
    }
    if (fromDate) {
      const from = new Date(fromDate);
      from.setHours(0, 0, 0, 0);
      effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), from.getTime())) : from;
    }
    if (toDate) {
      const to = new Date(toDate);
      to.setHours(23, 59, 59, 999);
      effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), to.getTime())) : to;
    }

    const parsedLimit = Math.min(parseInt(limit) || DEFAULT_LIMIT, MAX_LIMIT);
    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    // Build query
    const query = { isDeleted: { $ne: true }, isStockSupplier: { $ne: true } };

    if (effectiveFrom || effectiveTo) {
      const dateRange = {};
      if (effectiveFrom) dateRange.$gte = effectiveFrom;
      if (effectiveTo) dateRange.$lte = effectiveTo;
      query.date = dateRange;
    }

    // Keyset pagination
    const cursorData = decodeCursor(cursor);
    if (cursorData) {
      const cursorObjectId = mongoose.Types.ObjectId.isValid(cursorData._id)
        ? new mongoose.Types.ObjectId(cursorData._id)
        : cursorData._id;
      query.$or = [
        { createdAt: { $lt: cursorData.createdAt } },
        { createdAt: cursorData.createdAt, _id: { $lt: cursorObjectId } }
      ];
      // Exclude OLD STOCK on subsequent pages so it only ever appears on page 1
      query.challanNo = { $not: /^\s*old\s*stock\s*$/i };
    }

    // Fetch more than limit to account for search filtering
    const fetchSize = parsedLimit * 3;

    const oldStockMatchExprShreno = {
      $or: [
        { $eq: ["$isOpeningBalance", true] },
        { $eq: ["$isOldStock", true] },
        {
          $regexMatch: {
            input: { $ifNull: ["$challanNo", ""] },
            regex: "^\\s*old\\s*stock\\s*$",
            options: "i"
          }
        },
        {
          $regexMatch: {
            input: { $ifNull: ["$deliveryNumber", ""] },
            regex: "^\\s*old\\s*stock\\s*$",
            options: "i"
          }
        }
      ]
    };

    const shrenoPipeline = [
      { $match: query },
      {
        $addFields: {
          isOldStockSort: {
            $cond: [
              oldStockMatchExprShreno,
              0,
              1
            ]
          }
        }
      },
      {
        $sort: {
          isOldStockSort: 1,
          createdAt: -1,
          _id: -1
        }
      },
      { $limit: fetchSize + 1 }
    ];

    const docs = await ShrenoIncoming.aggregate(shrenoPipeline);

    const hasMore = docs.length > fetchSize;

    // Process items
    const processedItems = [];
    let lastDoc = null;

    for (const inc of docs.slice(0, fetchSize)) {
      lastDoc = inc;
      for (const item of inc.items || []) {
        const resolved = resolveBottleReference(item.plainBottle, allBottlePerBoxes, idMap);

        // Apply search filter
        if (search && !resolved.bottleName.toLowerCase().includes(search.toLowerCase())) {
          continue;
        }

        const isOldStockRow = Boolean(
          inc.isOldStock ||
          inc.isOpeningBalance ||
          /^\s*old\s*stock\s*$/i.test(String(inc.challanNo || inc.deliveryNumber || ''))
        );

        processedItems.push({
          _id: `${inc._id}_${item._id || processedItems.length}`,
          docId: inc._id,
          date: inc.date || inc.createdAt,
          createdAt: inc.createdAt,
          challanNo: inc.challanNo || "-",
          poNo: inc.poNo || "-",
          bottleId: resolved.bottleId,
          bottleName: resolved.bottleName,
          quantity: Number(item.quantity) || 0,
          totalQty: Number(item.quantity) || 0,
          isImported: Boolean(inc.isImported),
          isOldStock: isOldStockRow
        });

        if (processedItems.length >= parsedLimit) {
          break;
        }
      }
      if (processedItems.length >= parsedLimit) {
        break;
      }
    }

    // Ensure any OLD STOCK rows in processedItems come first
    processedItems.sort((a, b) => {
      const aOld = a.isOldStock || /^\s*old\s*stock\s*$/i.test(String(a.challanNo || a.deliveryNumber || ''));
      const bOld = b.isOldStock || /^\s*old\s*stock\s*$/i.test(String(b.challanNo || b.deliveryNumber || ''));
      if (aOld && !bOld) return -1;
      if (!aOld && bOld) return 1;
      return 0;
    });

    let nextCursor = null;
    if ((hasMore || processedItems.length >= parsedLimit) && lastDoc) {
      nextCursor = encodeCursor(lastDoc);
    }

    // Check if OLD STOCK row should be prepended
    const isSearchActive = Boolean(search && search.trim());
    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const showOldStock = !cursor && !isSearchActive && fyRange && !isFromAfterFyStart;

    let oldStockItems = [];
    if (showOldStock) {
      let targetBottles = [];
      if (bottleId && bottleId !== 'all') {
        targetBottles = [bottleId];
      }
      const oldStockResults = await computeShrenoOldStockForBottles(targetBottles, fyRange.prevClosingDate);
      oldStockItems = oldStockResults.map(r => ({
        _id: `old-stock-${r.bottleId}`,
        docId: `old-stock-${r.bottleId}`,
        date: fyRange.utcStartDate,
        createdAt: fyRange.utcStartDate,
        challanNo: "—",
        poNo: "—",
        bottleId: r.bottleId,
        bottleName: r.bottleName,
        quantity: r.oldStock,
        totalQty: r.oldStock,
        isOldStock: true,
        isImported: false
      }));
    }

    const finalItems = [...oldStockItems, ...processedItems.slice(0, parsedLimit)];

    res.json({
      success: true,
      data: {
        items: finalItems,
        nextCursor,
        hasMore: hasMore || processedItems.length > parsedLimit,
        oldStockItems
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/incoming-totals?companyId=&bottleId=&fromDate=&toDate=&search=
 * Get aggregated totals for Incoming (for display while paginating), optionally filtered by bottle
 */
exports.getIncomingTotals = async (req, res) => {
  try {
    const { companyId, bottleId, fromDate, toDate, search, financialYear } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const {
      getFinancialYearRange,
      getCurrentFinancialYear,
      computeOldStockForBottles
    } = require('../utils/financialYear');

    const currentFY = getCurrentFinancialYear();
    const activeFY = financialYear !== undefined ? financialYear : currentFY;
    const fyRange = getFinancialYearRange(activeFY);

    let effectiveFrom = null;
    let effectiveTo = null;
    if (fyRange) {
      effectiveFrom = fyRange.startDate;
      effectiveTo = fyRange.endDate;
    }
    if (fromDate) {
      const from = new Date(fromDate);
      from.setHours(0, 0, 0, 0);
      effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), from.getTime())) : from;
    }
    if (toDate) {
      const to = new Date(toDate);
      to.setHours(23, 59, 59, 999);
      effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), to.getTime())) : to;
    }

    const billToIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;
    const query = { billToId: billToIdCondition, isDeleted: { $ne: true } };

    if (effectiveFrom || effectiveTo) {
      const dateRange = {};
      if (effectiveFrom) dateRange.$gte = effectiveFrom;
      if (effectiveTo) dateRange.$lte = effectiveTo;
      query.documentDate = dateRange;
    }

    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    // Build bottle matcher
    const matchesTargetBottle = await buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, companyId);

    // Get all matching documents to aggregate
    const docs = await Incoming.find(query).lean();

    let totalQty = 0;
    let totalBoxes = 0;
    let recordCount = 0;
    const bottleMap = new Map();

    for (const inc of docs) {
      for (const item of inc.items || []) {
        const resolved = resolveBottleReference(item.bottleId, allBottlePerBoxes, idMap);

        // Filter by target bottle
        if (!matchesTargetBottle(item.bottleId)) {
          continue;
        }

        // Apply search filter
        if (search && !resolved.bottleName.toLowerCase().includes(search.toLowerCase())) {
          continue;
        }

        const qty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;
        const box = Number(item.box) || 0;

        totalQty += qty;
        totalBoxes += box;
        recordCount += 1;

        // Track per-bottle
        if (!bottleMap.has(resolved.bottleId)) {
          bottleMap.set(resolved.bottleId, { name: resolved.bottleName, qty: 0, boxes: 0 });
        }
        const bottleData = bottleMap.get(resolved.bottleId);
        bottleData.qty += qty;
        bottleData.boxes += box;
      }
    }

    // Include OLD STOCK in totalQty if conditions met
    let oldStockTotal = 0;
    const isSearchActive = Boolean(search && search.trim());
    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const includeOldStock = !isSearchActive && fyRange && !isFromAfterFyStart;

    if (includeOldStock) {
      let targetBottles = [];
      if (bottleId && bottleId !== 'all') {
        const { getConnectedBottleInfo } = require('../utils/connectedBottlesHelper');
        const connInfo = await getConnectedBottleInfo(companyId, bottleId);
        if (connInfo && connInfo.bottles && connInfo.bottles.length > 0) {
          targetBottles = connInfo.bottles;
        } else {
          targetBottles = [bottleId];
        }
      }
      const oldStockResults = await computeOldStockForBottles(companyId, targetBottles, fyRange.prevClosingDate);
      for (const r of oldStockResults) {
        oldStockTotal += (Number(r.oldStock) || 0);
      }
      totalQty += oldStockTotal;
    }

    res.json({
      success: true,
      data: {
        totalCount: recordCount,
        totalQty,
        totalBoxes,
        recordCount,
        oldStockTotal,
        bottleCount: bottleMap.size,
        bottles: Array.from(bottleMap.entries()).map(([id, data]) => ({
          bottleId: id,
          bottleName: data.name,
          qty: data.qty,
          boxes: data.boxes
        }))
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/dispatch-totals?companyId=&bottleId=&fromDate=&toDate=&search=
 * Get aggregated totals for Dispatch, optionally filtered by bottle
 */
exports.getDispatchTotals = async (req, res) => {
  try {
    const { companyId, bottleId, fromDate, toDate, search, financialYear } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const {
      getFinancialYearRange,
      getCurrentFinancialYear
    } = require('../utils/financialYear');

    const currentFY = getCurrentFinancialYear();
    const activeFY = financialYear !== undefined ? financialYear : currentFY;
    const fyRange = getFinancialYearRange(activeFY);

    let effectiveFrom = null;
    let effectiveTo = null;
    if (fyRange) {
      effectiveFrom = fyRange.startDate;
      effectiveTo = fyRange.endDate;
    }
    if (fromDate) {
      const from = new Date(fromDate);
      from.setHours(0, 0, 0, 0);
      effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), from.getTime())) : from;
    }
    if (toDate) {
      const to = new Date(toDate);
      to.setHours(23, 59, 59, 999);
      effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), to.getTime())) : to;
    }

    const companyIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;
    const query = { companyId: companyIdCondition, isDeleted: { $ne: true } };

    if (effectiveFrom || effectiveTo) {
      const dateRange = {};
      if (effectiveFrom) dateRange.$gte = effectiveFrom;
      if (effectiveTo) dateRange.$lte = effectiveTo;
      query.dispatchDate = dateRange;
    }

    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    // Build bottle matcher
    const matchesTargetBottle = await buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, companyId);

    const docs = await Dispatch.find(query).lean();

    let totalQty = 0;
    let totalBoxes = 0;
    let recordCount = 0;
    const bottleMap = new Map();

    for (const disp of docs) {
      for (const item of disp.items || []) {
        const ref = item.bottleId || item.productName;
        const resolved = resolveBottleReference(ref, allBottlePerBoxes, idMap);

        // Filter by target bottle
        if (!matchesTargetBottle(ref)) {
          continue;
        }

        if (search && !resolved.bottleName.toLowerCase().includes(search.toLowerCase())) {
          continue;
        }

        const qty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;
        const box = Number(item.box) || 0;

        totalQty += qty;
        totalBoxes += box;
        recordCount += 1;

        if (!bottleMap.has(resolved.bottleId)) {
          bottleMap.set(resolved.bottleId, { name: resolved.bottleName, qty: 0, boxes: 0 });
        }
        const bottleData = bottleMap.get(resolved.bottleId);
        bottleData.qty += qty;
        bottleData.boxes += box;
      }
    }

    res.json({
      success: true,
      data: {
        totalCount: recordCount,
        totalQty,
        totalBoxes,
        recordCount,
        bottleCount: bottleMap.size,
        bottles: Array.from(bottleMap.entries()).map(([id, data]) => ({
          bottleId: id,
          bottleName: data.name,
          qty: data.qty,
          boxes: data.boxes
        }))
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/shreno-incoming-totals?fromDate=&toDate=&search=
 * Get aggregated totals for SHRENO Incoming
 */
exports.getShrenoIncomingTotals = async (req, res) => {
  try {
    const { fromDate, toDate, search, bottleId, financialYear } = req.query;

    const {
      getFinancialYearRange,
      getCurrentFinancialYear,
      computeShrenoOldStockForBottles
    } = require('../utils/financialYear');

    const currentFY = getCurrentFinancialYear();
    const activeFY = financialYear !== undefined ? financialYear : currentFY;
    const fyRange = getFinancialYearRange(activeFY);

    let effectiveFrom = null;
    let effectiveTo = null;
    if (fyRange) {
      effectiveFrom = fyRange.startDate;
      effectiveTo = fyRange.endDate;
    }
    if (fromDate) {
      const from = new Date(fromDate);
      from.setHours(0, 0, 0, 0);
      effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), from.getTime())) : from;
    }
    if (toDate) {
      const to = new Date(toDate);
      to.setHours(23, 59, 59, 999);
      effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), to.getTime())) : to;
    }

    const query = { isDeleted: { $ne: true } };

    if (effectiveFrom || effectiveTo) {
      const dateRange = {};
      if (effectiveFrom) dateRange.$gte = effectiveFrom;
      if (effectiveTo) dateRange.$lte = effectiveTo;
      query.date = dateRange;
    }

    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    const docs = await ShrenoIncoming.find(query).lean();

    let totalQty = 0;
    let recordCount = 0;
    const bottleMap = new Map();

    for (const inc of docs) {
      for (const item of inc.items || []) {
        const resolved = resolveBottleReference(item.plainBottle, allBottlePerBoxes, idMap);

        if (bottleId && bottleId !== 'all') {
          if (resolved.bottleId !== bottleId && String(item.plainBottle) !== String(bottleId)) {
            continue;
          }
        }

        if (search && !resolved.bottleName.toLowerCase().includes(search.toLowerCase())) {
          continue;
        }

        const qty = Number(item.quantity) || 0;
        totalQty += qty;
        recordCount += 1;

        if (!bottleMap.has(resolved.bottleId)) {
          bottleMap.set(resolved.bottleId, { name: resolved.bottleName, qty: 0 });
        }
        const bottleData = bottleMap.get(resolved.bottleId);
        bottleData.qty += qty;
      }
    }

    // Include OLD STOCK in totalQty if conditions met
    let oldStockTotal = 0;
    const isSearchActive = Boolean(search && search.trim());
    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const includeOldStock = !isSearchActive && fyRange && !isFromAfterFyStart;

    if (includeOldStock) {
      let targetBottles = [];
      if (bottleId && bottleId !== 'all') {
        targetBottles = [bottleId];
      }
      const oldStockResults = await computeShrenoOldStockForBottles(targetBottles, fyRange.prevClosingDate);
      for (const r of oldStockResults) {
        oldStockTotal += (Number(r.oldStock) || 0);
      }
      totalQty += oldStockTotal;
    }

    res.json({
      success: true,
      data: {
        totalCount: recordCount,
        totalQty,
        oldStockTotal,
        bottleCount: bottleMap.size,
        bottles: Array.from(bottleMap.entries()).map(([id, data]) => ({
          bottleId: id,
          bottleName: data.name,
          qty: data.qty
        }))
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/companies
 * Get all active companies with SHRENO flag and record indicators
 */
exports.getSummaryCompanies = async (req, res) => {
  try {
    const { search } = req.query;
    const query = { isDeleted: { $ne: true } };
    if (search) {
      query.name = { $regex: search, $options: "i" };
    }

    const companies = await Company.find(query).sort({ name: 1 }).lean();

    const formatted = companies.map(c => ({
      _id: c._id,
      name: c.name,
      code: c.code || "",
      isShreno: isShrenoCompany(c._id, c),
    }));

    res.json({ success: true, data: formatted });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/bottles?companyId=
 * Lists only that company's bottles (not every bottle in the system)
 * Returns bottles sorted with the most recently saved bottle first
 */
exports.getSummaryBottles = async (req, res) => {
  try {
    const { companyId } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const company = await Company.findById(companyId).lean();
    const isShreno = isShrenoCompany(companyId, company);
    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    // Map: bottleId -> { _id, bottleName, plainBottleName, isUnmatched, latestDate }
    const companyBottleMap = new Map();

    const recordBottleUsage = (resolved, date) => {
      if (!resolved || !resolved.bottleId) return;
      const key = resolved.bottleId;
      const recordDate = date ? new Date(date).getTime() : 0;
      if (companyBottleMap.has(key)) {
        const existing = companyBottleMap.get(key);
        if (recordDate > existing.latestTimestamp) {
          existing.latestTimestamp = recordDate;
          existing.latestDate = date;
        }
      } else {
        companyBottleMap.set(key, {
          _id: resolved.bottleId,
          bottleName: resolved.bottleName,
          plainBottleName: resolved.plainBottleName,
          isUnmatched: resolved.isUnmatched,
          latestDate: date,
          latestTimestamp: recordDate
        });
      }
    };

    // 1. Check Incoming records for this company
    const incomingRecords = await Incoming.find({
      billToId: companyId,
      isDeleted: { $ne: true }
    }).select("documentDate date createdAt items").lean();

    for (const inc of incomingRecords) {
      const incDate = inc.documentDate || inc.date || inc.createdAt;
      for (const item of inc.items || []) {
        const resolved = resolveBottleReference(item.bottleId, allBottlePerBoxes, idMap);
        recordBottleUsage(resolved, incDate);
      }
    }

    // 2. Check Dispatch records for this company
    const dispatchRecords = await Dispatch.find({
      companyId: companyId,
      isDeleted: { $ne: true }
    }).select("dispatchDate createdAt items").lean();

    for (const disp of dispatchRecords) {
      const dispDate = disp.dispatchDate || disp.createdAt;
      for (const item of disp.items || []) {
        const ref = item.bottleId || item.productName;
        const resolved = resolveBottleReference(ref, allBottlePerBoxes, idMap);
        recordBottleUsage(resolved, dispDate);
      }
    }

    // 3. If SHRENO, check ShrenoIncoming records
    if (isShreno) {
      const shrenoRecords = await ShrenoIncoming.find({
        isDeleted: { $ne: true }
      }).select("date createdAt items").lean();

      for (const inc of shrenoRecords) {
        const incDate = inc.date || inc.createdAt;
        for (const item of inc.items || []) {
          const resolved = resolveBottleReference(item.plainBottle, allBottlePerBoxes, idMap);
          recordBottleUsage(resolved, incDate);
        }
      }
    }

    // 4. Also check BottleSpecs associated with company's brands
    try {
      const bottleSpecs = await BottleSpec.find({
        companyId: companyId,
        isDeleted: { $ne: true }
      }).populate('brand').lean();

      for (const spec of bottleSpecs) {
        const ref = spec.plainBottle || spec.bottleName;
        if (ref) {
          const resolved = resolveBottleReference(ref, allBottlePerBoxes, idMap);
          recordBottleUsage(resolved, spec.updatedAt || spec.createdAt);
        }
      }
    } catch (_) {
      // Ignore spec query errors if schema differs
    }

    // Group connected bottles into single dropdown entries
    let rawBottles = Array.from(companyBottleMap.values()).filter(b => !b.isUnmatched);
    const BottleConnection = require("../models/BottleConnection");
    const activeConnections = await BottleConnection.find({ isDeleted: false })
      .populate("bottles", "plainBottleName bottleName bottlePerBox boxWeight bottleNames")
      .lean();

    const usedBottleIds = new Set(rawBottles.map(b => b._id.toString()));
    const finalBottles = [];
    const handledBottleIds = new Set();

    for (const conn of activeConnections) {
      const validMembers = (conn.bottles || []).filter(b => b && !b.isDeleted);
      if (validMembers.length < 2) continue;

      const hasMember = validMembers.some(b => usedBottleIds.has(b._id.toString()));
      if (!hasMember) continue;

      const memberIds = validMembers.map(b => b._id.toString());
      const connName = conn.name || validMembers.map(b => b.plainBottleName || b.bottleName).join(" + ");
      const searchNames = validMembers.flatMap(b => [b.plainBottleName, b.bottleName, ...(b.bottleNames || [])].filter(Boolean));

      const memberTimestamps = rawBottles
        .filter(b => memberIds.includes(b._id.toString()))
        .map(b => b.latestTimestamp || 0);
      const maxTimestamp = memberTimestamps.length > 0 ? Math.max(...memberTimestamps) : 0;

      finalBottles.push({
        _id: `conn_${conn._id}`,
        bottleName: connName,
        plainBottleName: connName,
        isConnection: true,
        connectionId: conn._id.toString(),
        connectedBottleIds: memberIds,
        searchNames: Array.from(new Set(searchNames)),
        latestTimestamp: maxTimestamp
      });

      memberIds.forEach(id => handledBottleIds.add(id));
    }

    for (const b of rawBottles) {
      if (!handledBottleIds.has(b._id.toString())) {
        finalBottles.push({
          ...b,
          searchNames: [b.bottleName, b.plainBottleName].filter(Boolean)
        });
      }
    }

    const { compareBottleNames } = require("../utils/summaryExcelExport");
    finalBottles.sort((a, b) => compareBottleNames(a.bottleName, b.bottleName));

    let bottles = finalBottles;
    const mostRecentBottleId = bottles.length > 0 ? bottles[0]._id : null;

    res.json({
      success: true,
      data: {
        bottles,
        mostRecentBottleId,
        company: {
          _id: companyId,
          name: company ? company.name : (isShreno ? "SHRENO" : "Unknown Company"),
          isShreno,
          stock_positions: company?.stock_positions || {}
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/overview?companyId=&fromDate=&toDate=&search=
 * Overview: one row per bottle for the selected company with module totals side by side
 * and difference column.
 */
exports.getSummaryOverview = async (req, res) => {
  try {
    const { companyId, fromDate, toDate, search } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const company = await Company.findById(companyId).lean();
    const isShreno = isShrenoCompany(companyId, company);
    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    // Prepare date query filters
    const incomingQuery = { billToId: companyId, isDeleted: { $ne: true } };
    const dispatchQuery = { companyId: companyId, isDeleted: { $ne: true } };
    const shrenoQuery = { isDeleted: { $ne: true } };

    if (fromDate || toDate) {
      const incomingDate = {};
      const dispatchDate = {};
      const shrenoDate = {};

      if (fromDate) {
        const from = new Date(fromDate);
        from.setHours(0, 0, 0, 0);
        incomingDate.$gte = from;
        dispatchDate.$gte = from;
        shrenoDate.$gte = from;
      }
      if (toDate) {
        const to = new Date(toDate);
        to.setHours(23, 59, 59, 999);
        incomingDate.$lte = to;
        dispatchDate.$lte = to;
        shrenoDate.$lte = to;
      }

      incomingQuery.documentDate = incomingDate;
      dispatchQuery.dispatchDate = dispatchDate;
      shrenoQuery.date = shrenoDate;
    }

    // Run queries in parallel
    const [incomingDocs, dispatchDocs, shrenoDocs] = await Promise.all([
      Incoming.find(incomingQuery).select("documentDate date deliveryNumber items").lean(),
      Dispatch.find(dispatchQuery).select("dispatchDate gatePassNo items").lean(),
      isShreno ? ShrenoIncoming.find(shrenoQuery).select("date challanNo items").lean() : Promise.resolve([])
    ]);

    // Map: bottleId -> aggregated row
    const bottleRows = new Map();

    const BottleConnection = require("../models/BottleConnection");
    const activeConns = await BottleConnection.find({ isDeleted: false })
      .populate("bottles", "plainBottleName bottleName bottlePerBox boxWeight bottleNames")
      .lean();
    const connMap = new Map();
    for (const conn of activeConns) {
      const validMembers = (conn.bottles || []).filter(b => b && !b.isDeleted);
      if (validMembers.length >= 2) {
        const connLabel = conn.name || validMembers.map(b => b.plainBottleName || b.bottleName).join(" + ");
        const memberIds = validMembers.map(b => b._id.toString());
        for (const b of validMembers) {
          connMap.set(b._id.toString(), {
            key: `conn_${conn._id}`,
            label: connLabel,
            memberIds
          });
        }
      }
    }

    const getOrCreateRow = (resolved) => {
      let key = resolved.bottleId;
      let displayName = resolved.bottleName;
      let displayPlainName = resolved.plainBottleName;
      let isConn = false;
      let connMembers = [];

      if (connMap.has(resolved.bottleId)) {
        const cInfo = connMap.get(resolved.bottleId);
        key = cInfo.key;
        displayName = cInfo.label;
        displayPlainName = cInfo.label;
        isConn = true;
        connMembers = cInfo.memberIds;
      }

      if (!bottleRows.has(key)) {
        bottleRows.set(key, {
          bottleId: key,
          bottleName: displayName,
          plainBottleName: displayPlainName,
          isUnmatched: resolved.isUnmatched,
          isConnection: isConn,
          connectedBottleIds: connMembers,
          incomingTotal: 0,
          incomingBoxes: 0,
          incomingCount: 0,
          dispatchTotal: 0,
          dispatchBoxes: 0,
          dispatchCount: 0,
          shrenoIncomingTotal: 0,
          shrenoCount: 0,
          modulesPresent: new Set()
        });
      }
      return bottleRows.get(key);
    };

    // 1. Aggregate Incoming
    for (const inc of incomingDocs) {
      for (const item of inc.items || []) {
        const resolved = resolveBottleReference(item.bottleId, allBottlePerBoxes, idMap);
        const row = getOrCreateRow(resolved);
        const qty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;
        const box = Number(item.box) || 0;
        row.incomingTotal += qty;
        row.incomingBoxes += box;
        row.incomingCount += 1;
        row.modulesPresent.add("incoming");
      }
    }

    // 2. Aggregate Dispatch
    for (const disp of dispatchDocs) {
      for (const item of disp.items || []) {
        const ref = item.bottleId || item.productName;
        const resolved = resolveBottleReference(ref, allBottlePerBoxes, idMap);
        const row = getOrCreateRow(resolved);
        const qty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;
        const box = Number(item.box) || 0;
        row.dispatchTotal += qty;
        row.dispatchBoxes += box;
        row.dispatchCount += 1;
        row.modulesPresent.add("dispatch");
      }
    }

    // 3. Aggregate SHRENO Incoming
    if (isShreno) {
      for (const inc of shrenoDocs) {
        for (const item of inc.items || []) {
          const resolved = resolveBottleReference(item.plainBottle, allBottlePerBoxes, idMap);
          const row = getOrCreateRow(resolved);
          const qty = Number(item.quantity) || 0;
          row.shrenoIncomingTotal += qty;
          row.shrenoCount += 1;
          row.modulesPresent.add("shrenoIncoming");
        }
      }
    }

    // Calculate differences and format rows
    let rows = Array.from(bottleRows.values()).map(r => ({
      ...r,
      modulesPresent: Array.from(r.modulesPresent),
      difference: r.incomingTotal - r.dispatchTotal,
      shrenoDifference: isShreno ? (r.shrenoIncomingTotal - r.dispatchTotal) : 0
    }));

    // Filter by search string if provided
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      rows = rows.filter(r => r.bottleName.toLowerCase().includes(q));
    }

    // Sort rows in ascending order by bottle size
    const { compareBottleNames } = require("../utils/summaryExcelExport");
    rows.sort((a, b) => compareBottleNames(a.bottleName, b.bottleName));

    // Calculate grand totals across all bottles
    const grandTotals = {
      incomingTotal: rows.reduce((sum, r) => sum + r.incomingTotal, 0),
      incomingBoxes: rows.reduce((sum, r) => sum + r.incomingBoxes, 0),
      dispatchTotal: rows.reduce((sum, r) => sum + r.dispatchTotal, 0),
      dispatchBoxes: rows.reduce((sum, r) => sum + r.dispatchBoxes, 0),
      difference: rows.reduce((sum, r) => sum + r.difference, 0),
      shrenoIncomingTotal: isShreno ? rows.reduce((sum, r) => sum + r.shrenoIncomingTotal, 0) : 0,
      shrenoDifference: isShreno ? rows.reduce((sum, r) => sum + r.shrenoDifference, 0) : 0,
      bottleCount: rows.length
    };

    res.json({
      success: true,
      data: {
        overview: rows,
        grandTotals,
        company: {
          _id: companyId,
          name: company ? company.name : (isShreno ? "SHRENO" : "Unknown Company"),
          isShreno,
          stock_positions: company?.stock_positions || {}
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/logs?companyId=&bottleId=&fromDate=&toDate=
 * Returns bottle detail Excel-style side-by-side logs:
 * Normal company: Incoming | Dispatch
 * SHRENO company: SHRENO Incoming | Incoming | Dispatch
 * Returns all matching rows per block with complete totals footer and KPI strip.
 */
exports.getSummaryLogs = async (req, res) => {
  try {
    const {
      companyId,
      bottleId,
      fromDate,
      toDate
    } = req.query;

    if (!companyId || !bottleId) {
      return res.status(400).json({ success: false, message: "Both companyId and bottleId are required" });
    }

    const company = await Company.findById(companyId).lean();
    const isShreno = isShrenoCompany(companyId, company);
    const { allBottlePerBoxes, idMap } = await getBottleMasterData();

    // Check if the requested bottleId is an ObjectId in BottlePerBox, or an unmatched string
    let targetBottleDoc = null;
    let targetBottleName = "";
    let isUnmatchedTarget = false;

    if (mongoose.Types.ObjectId.isValid(bottleId) && idMap.has(bottleId)) {
      targetBottleDoc = idMap.get(bottleId);
      targetBottleName = targetBottleDoc.bottleName;
    } else if (bottleId.startsWith("unmatched_")) {
      targetBottleName = decodeURIComponent(bottleId.replace("unmatched_", ""));
      isUnmatchedTarget = true;
    } else {
      // Try matching by bottle name string
      const matched = matchBottleNameFromMaster(bottleId, allBottlePerBoxes);
      if (!matched.unmatched && matched.bottleName !== 'MISSING') {
        targetBottleDoc = allBottlePerBoxes.find(b => b.bottleName === matched.bottleName);
        targetBottleName = targetBottleDoc.bottleName;
      } else {
        targetBottleName = bottleId;
        isUnmatchedTarget = true;
      }
    }

    // Helper to test if a given bottleRef in a document matches the target bottle
    const matchesTargetBottle = (bottleRef) => {
      const resolved = resolveBottleReference(bottleRef, allBottlePerBoxes, idMap);
      if (targetBottleDoc) {
        return resolved.bottleId === targetBottleDoc._id.toString();
      }
      return resolved.bottleName.toLowerCase() === targetBottleName.toLowerCase();
    };

    // Date filters
    const incomingQuery = { billToId: companyId, isDeleted: { $ne: true } };
    const dispatchQuery = { companyId: companyId, isDeleted: { $ne: true } };
    const shrenoQuery = { isDeleted: { $ne: true } };

    if (fromDate || toDate) {
      const incomingDate = {};
      const dispatchDate = {};
      const shrenoDate = {};

      if (fromDate) {
        const from = new Date(fromDate);
        from.setHours(0, 0, 0, 0);
        incomingDate.$gte = from;
        dispatchDate.$gte = from;
        shrenoDate.$gte = from;
      }
      if (toDate) {
        const to = new Date(toDate);
        to.setHours(23, 59, 59, 999);
        incomingDate.$lte = to;
        dispatchDate.$lte = to;
        shrenoDate.$lte = to;
      }

      incomingQuery.documentDate = incomingDate;
      dispatchQuery.dispatchDate = dispatchDate;
      shrenoQuery.date = shrenoDate;
    }

    // Run parallel queries with population
    const [incomingDocs, dispatchDocs, shrenoDocs] = await Promise.all([
      Incoming.find(incomingQuery)
        .populate("items.bottleId", "bottleName plainBottleName")
        .sort({ documentDate: -1, createdAt: -1 })
        .lean(),
      Dispatch.find(dispatchQuery)
        .populate("items.printingTypeId", "name")
        .populate("items.variantId", "variantName")
        .sort({ dispatchDate: -1, createdAt: -1 }),
      isShreno
        ? ShrenoIncoming.find(shrenoQuery)
          .populate("items.itemType", "name")
          .populate("items.plainBottle", "bottleName plainBottleName")
          .sort({ date: -1, createdAt: -1 })
          .lean()
        : Promise.resolve([])
    ]);

    // Convert Dispatch docs to plain objects to ensure post-hook is applied
    const dispatchDocsPlain = dispatchDocs.map(doc => doc.toObject ? doc.toObject() : doc);

    // 1. Process Incoming rows matching target bottle
    // Excel columns: Sr, Date, Challan No, Box, Qty, Total
    const allIncomingRows = [];
    let incomingTotalQty = 0;
    let incomingTotalBoxes = 0;

    for (const inc of incomingDocs) {
      const docDate = inc.documentDate || inc.date;
      for (const item of inc.items || []) {
        if (matchesTargetBottle(item.bottleId)) {
          const qty = Number(item.qty) || 0;
          const box = Number(item.box) || 0;
          const totalQty = Number(item.totalQty) || (box * qty);
          incomingTotalQty += totalQty;
          incomingTotalBoxes += box;

          allIncomingRows.push({
            _id: `${inc._id}_${item._id || allIncomingRows.length}`,
            docId: inc._id,
            date: docDate,
            challanNo: inc.deliveryNumber || "-",
            poNo: inc.poNo || "-",
            poDate: inc.poDate || null,
            poOrderQty: inc.poOrderQty || null,
            box,
            qty,
            totalQty,
            isImported: Boolean(inc.isImported)
          });
        }
      }
    }

    // Ensure OLD STOCK comes first in incoming rows
    allIncomingRows.sort((a, b) => {
      const aOld = /^\s*old\s*stock\s*$/i.test(String(a.challanNo || ''));
      const bOld = /^\s*old\s*stock\s*$/i.test(String(b.challanNo || ''));
      if (aOld && !bOld) return -1;
      if (!aOld && bOld) return 1;
      return 0;
    });

    // 2. Process Dispatch rows matching target bottle
    // Columns: Date, D C NO, Product name, Box, Qty, Dispatch Qty
    const allDispatchRows = [];
    let dispatchTotalQty = 0;
    let dispatchTotalBoxes = 0;

    for (const disp of dispatchDocsPlain) {
      const docDate = disp.dispatchDate;
      for (const item of disp.items || []) {
        const ref = item.bottleId || item.productName;
        if (matchesTargetBottle(ref)) {
          const qty = Number(item.qty) || 0;
          const box = Number(item.box) || 0;
          const totalQty = Number(item.totalQty) || (box * qty);
          dispatchTotalQty += totalQty;
          dispatchTotalBoxes += box;

          const resolvedBottle = resolveBottleReference(ref, allBottlePerBoxes, idMap);
          const productName = item.productName || (item.variantId && item.variantId.variantName) || (resolvedBottle && resolvedBottle.bottleName) || "-";

          allDispatchRows.push({
            _id: `${disp._id}_${item._id || allDispatchRows.length}`,
            docId: disp._id,
            itemId: item._id,
            date: docDate,
            gatePassNo: disp.gatePassNo || "-",
            dcNo: disp.gatePassNo || "-",
            productName,
            coating: item.coatingShade || "-",
            printing: (item.variantId && item.variantId.variantName) || item.printing || "-",
            detectedTextColor: item.detectedTextColor || (item.printingTypeId && item.printingTypeId.name) || "-",
            type: (item.variantId && item.variantId.variantName) || item.productName || "-",
            box,
            qty,
            totalQty,
            remarks: item.remarks || "-",
            isImported: Boolean(disp.isImported)
          });
        }
      }
    }

    // 3. Process SHRENO Incoming rows matching target bottle
    // Columns: Date, Challan No, PO No, PO Date, Item Type, Configuration, Qty
    const allShrenoRows = [];
    let shrenoTotalQty = 0;

    if (isShreno) {
      for (const inc of shrenoDocs) {
        const docDate = inc.date;
        for (const item of inc.items || []) {
          if (matchesTargetBottle(item.plainBottle)) {
            const quantity = Number(item.quantity) || 0;
            shrenoTotalQty += quantity;

            allShrenoRows.push({
              _id: `${inc._id}_${item._id || allShrenoRows.length}`,
              docId: inc._id,
              date: docDate,
              challanNo: inc.challanNo || "-",
              poNo: inc.poNo || "-",
              poDate: inc.poDate || null,
              itemType: (item.itemType && item.itemType.name) || "-",
              configuration: item.configuration || "-",
              quantity,
              isImported: Boolean(inc.isImported)
            });
          }
        }
      }

      // Ensure OLD STOCK comes first in Shreno incoming rows
      allShrenoRows.sort((a, b) => {
        const aOld = /^\s*old\s*stock\s*$/i.test(String(a.challanNo || ''));
        const bOld = /^\s*old\s*stock\s*$/i.test(String(b.challanNo || ''));
        if (aOld && !bOld) return -1;
        if (!aOld && bOld) return 1;
        return 0;
      });
    }

    const withRowCount = (rows) => ({
      data: rows,
      total: rows.length
    });

    const allIncoming = withRowCount(allIncomingRows);
    const allDispatch = withRowCount(allDispatchRows);
    const allShreno = isShreno ? withRowCount(allShrenoRows) : null;

    // Calculate KPI values
    const kpis = {
      incomingTotal: incomingTotalQty,
      incomingBoxes: incomingTotalBoxes,
      dispatchTotal: dispatchTotalQty,
      dispatchBoxes: dispatchTotalBoxes,
      netDifference: incomingTotalQty - dispatchTotalQty,
      // Plain-language difference label
      differenceLabel: "Net Stock Balance (Incoming − Dispatch)",
      differenceLabelGu: "ઇનકમિંગ − ડિસ્પેચ બાકી સ્ટોક"
    };

    if (isShreno) {
      kpis.shrenoIncomingTotal = shrenoTotalQty;
      kpis.shrenoDifference = shrenoTotalQty - dispatchTotalQty;
      kpis.shrenoDifferenceLabel = "SHRENO Balance (SHRENO Incoming − Dispatch)";
      kpis.shrenoDifferenceLabelGu = "શ્રેણો − ડિસ્પેચ બાકી સ્ટોક";
    }

    res.json({
      success: true,
      data: {
        kpis,
        incoming: {
          ...allIncoming,
          totals: {
            totalQty: incomingTotalQty,
            totalBoxes: incomingTotalBoxes
          }
        },
        dispatch: {
          ...allDispatch,
          totals: {
            totalQty: dispatchTotalQty,
            totalBoxes: dispatchTotalBoxes
          }
        },
        shrenoIncoming: isShreno ? {
          ...allShreno,
          totals: {
            totalQty: shrenoTotalQty
          }
        } : null,
        bottle: {
          _id: bottleId,
          bottleName: targetBottleName,
          isUnmatched: isUnmatchedTarget
        },
        company: {
          _id: companyId,
          name: company ? company.name : (isShreno ? "SHRENO" : "Unknown Company"),
          isShreno
        }
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};


/**
 * Get the live plain-bottle stock remaining for a company and bottle.
 */
exports.getLiveStock = async (req, res) => {
  try {
    const { companyId, bottleId, toDate } = req.query;

    if (!companyId || !bottleId) {
      return res.status(400).json({ success: false, message: "companyId and bottleId are required" });
    }

    const validBottleId = String(bottleId || '').trim();
    const bp = mongoose.Types.ObjectId.isValid(validBottleId)
      ? await BottlePerBox.findOne({ _id: validBottleId, isDeleted: { $ne: true } }).lean()
      : null;

    if (!bp) {
      return res.status(200).json({
        success: true,
        data: {
          totalAvailable: 0,
          availableBoxes: 0,
          totalUsed: 0,
          totalBoxes: 0,
          bottleId,
          companyId
        }
      });
    }

    const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
      ? new mongoose.Types.ObjectId(companyId)
      : null;

    if (!companyObjectId) {
      return res.status(200).json({
        success: true,
        data: {
          totalAvailable: 0,
          availableBoxes: 0,
          totalUsed: 0,
          totalBoxes: 0,
          bottleId,
          companyId
        }
      });
    }

    const LacquerPlan = require("../models/LacquerPlan");
    const PrintingPlan = require("../models/PrintingPlan");
    const Brand = require("../models/Brand");
    const { normalizeBottleName } = require("../utils/lacquerGroupKey");
    const company = await Company.findById(companyObjectId).select("name").lean();
    const [brands, allCompanies] = await Promise.all([
      Brand.find({ companyId: companyObjectId, isDeleted: { $ne: true } }).select("_id companyId").lean(),
      Company.find({ isDeleted: { $ne: true } }).select("_id name").lean()
    ]);
    const brandCompanyIds = brands.map(brand => brand._id);
    const brandCompanyMap = new Map(brands.map(brand => [brand._id.toString(), brand.companyId]));
    const companyByName = new Map(allCompanies.map(item => [
      String(item.name || "").trim().toLowerCase(),
      item._id
    ]));
    const bottleNames = [...new Set([
      bp.bottleName,
      bp.plainBottleName,
      ...(bp.bottleNames || [])
    ].filter(Boolean))];
    const normalizedBottleNames = new Set(bottleNames.map(normalizeBottleName));
    const bottleRegexes = bottleNames.map(name =>
      new RegExp(`^\\s*${String(name).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i")
    );
    const bottleConditions = [
      { plainBottleId: bp._id },
      { bottleName: { $in: bottleRegexes } },
      { plainBottle: { $in: bottleRegexes } },
      { plainBottleName: { $in: bottleRegexes } }
    ];
    const companyConditions = [
      { companyId: companyObjectId },
      ...(brandCompanyIds.length > 0 ? [{ brandId: { $in: brandCompanyIds } }] : [])
    ];
    if (company?.name) {
      companyConditions.push({
        companyName: new RegExp(`^\\s*${company.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i")
      });
    }

    const rawLacquerPlans = await LacquerPlan.find({
      isDeleted: { $ne: true },
      isArchived: { $ne: true },
      isSoftRemoved: { $ne: true },
      isSibling: { $ne: true },
      $and: [
        { $or: companyConditions },
        { $or: bottleConditions }
      ]
    }).select("planDate companyId brandId companyName bottleName plainBottle plainBottleName plainBottleId").lean();

    const lacquerPlans = [];
    for (const plan of rawLacquerPlans) {
      const brandCompanyId = brandCompanyMap.get(plan.brandId?.toString());
      const namedCompanyId = companyByName.get(String(plan.companyName || "").trim().toLowerCase());
      const effectiveCompanyId = plan.companyId || namedCompanyId || brandCompanyId;
      if (!effectiveCompanyId || effectiveCompanyId.toString() !== companyObjectId.toString()) continue;

      const matchesBottle = plan.plainBottleId?.toString() === bp._id.toString() ||
        [plan.plainBottle, plan.plainBottleName, plan.bottleName]
          .some(name => normalizedBottleNames.has(normalizeBottleName(name)));
      if (!matchesBottle) continue;
      lacquerPlans.push({ ...plan, effectiveCompanyId });
    }

    const printingPlans = await PrintingPlan.find({
      isDeleted: { $ne: true },
      isExcelViewOnly: { $ne: true },
      companyId: companyObjectId,
      bottleName: { $in: bottleRegexes }
    }).select("planDate").lean();
    const latestLacquerPlan = lacquerPlans
      .filter(plan => !Number.isNaN(new Date(plan.planDate).getTime()))
      .sort((left, right) => new Date(right.planDate).getTime() - new Date(left.planDate).getTime())[0];
    const latestPrintingPlan = printingPlans
      .map(plan => new Date(plan.planDate))
      .filter(date => !Number.isNaN(date.getTime()))
      .sort((left, right) => right.getTime() - left.getTime())[0];
    const asOfDate = toDate
      ? new Date(toDate)
      : (latestLacquerPlan?.planDate || latestPrintingPlan || new Date());
    if (Number.isNaN(asOfDate.getTime())) {
      return res.status(400).json({ success: false, message: "toDate must be a valid date." });
    }
    const stockCompanyId = latestLacquerPlan
      ? latestLacquerPlan.effectiveCompanyId
      : companyObjectId;
    const stock = await computeLivePlainStock(bp._id, stockCompanyId, asOfDate);
    const totalAvailable = Number(stock?.available ?? stock) || 0;
    const bottlePerBox = Number(bp.bottlePerBox);
    const availableBoxes = Number.isFinite(bottlePerBox) && bottlePerBox > 0
      ? Math.max(0, Math.floor(totalAvailable / bottlePerBox))
      : 0;

    res.status(200).json({
      success: true,
      data: {
        totalAvailable,
        availableBoxes,
        totalUsed: totalAvailable,
        totalBoxes: availableBoxes,
        bottleId,
        companyId
      }
    });
  } catch (error) {
    console.error("Error fetching live stock:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/summary/company/:companyId/bottle/:bottleId/stock-positions
 * Get stock positions for a specific bottle
 */
exports.getBottleStockPositions = async (req, res) => {
  try {
    const { companyId, bottleId } = req.params;

    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: "Invalid companyId" });
    }

    const company = await Company.findById(companyId).lean();
    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }

    // 1. Resolve connected bottles if any
    const { getConnectedBottleInfo } = require('../utils/connectedBottlesHelper');
    const connectedInfo = await getConnectedBottleInfo(companyId, bottleId);
    const targetBottleIds = (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0)
      ? connectedInfo.bottleIds
      : (mongoose.Types.ObjectId.isValid(bottleId) ? [new mongoose.Types.ObjectId(bottleId)] : []);

    // 2. Check for active OpeningStock for this bottle or connected group
    const OpeningStock = require("../models/OpeningStock");
    let activeOpenings = [];
    if (targetBottleIds.length > 0) {
      activeOpenings = await OpeningStock.find({
        company: companyId,
        bottleId: { $in: targetBottleIds },
        isActive: true
      }).lean();
    }

    if (activeOpenings.length > 0) {
      // Show imported values for the 7 lines (summed over connected group)
      let totalDispatch = 0;
      let coated = 0;
      let readyToDispatch = 0;
      let pendingOrders = 0;
      let shayonaUse = 0;
      let plainRejectionBroken = 0;
      let processRejectionBroken = 0;
      let latestAsOf = null;

      for (const op of activeOpenings) {
        const sn = op.snapshot || {};
        totalDispatch += Number(sn.totalDispatch || 0);
        coated += Number(sn.coated || 0);
        readyToDispatch += Number(sn.readyToDispatch || 0);
        pendingOrders += Number(sn.pendingOrders || sn.pendingOrder || 0);
        shayonaUse += Number(sn.shayonaUse || 0);
        plainRejectionBroken += Number(sn.plainRejectionBroken || sn.plainRejection || 0);
        processRejectionBroken += Number(sn.processRejectionBroken || sn.processRejection || 0);
        if (!latestAsOf || (op.asOfDate && new Date(op.asOfDate) > new Date(latestAsOf))) {
          latestAsOf = op.asOfDate;
        }
      }

      // PLAIN BOTTLE AVL = live plain stock from shared function as of today
      const liveStockRes = await computeLivePlainStock(bottleId, companyId, new Date());
      const liveQty = liveStockRes.plainStock ?? liveStockRes.availableStock ?? 0;

      const asOfFormatted = latestAsOf ? new Date(latestAsOf).toISOString().split('T')[0] : null;

      return res.status(200).json({
        success: true,
        data: {
          companyId,
          bottleId,
          asOfDate: asOfFormatted,
          hasImportedSnapshot: true,
          stock_positions: {
            totalDispatch,
            coated,
            readyToDispatch,
            pendingOrders,
            shayonaUse,
            plainBottleAvailable: liveQty,
            plainRejectionBroken,
            processRejectionBroken
          }
        }
      });
    }

    // Bottles without an import keep the empty block
    const bottleStockPos = company.bottle_stock_positions?.[bottleId] || {
      totalDispatch: 0,
      coated: 0,
      readyToDispatch: 0,
      pendingOrders: 0,
      shayonaUse: 0,
      plainBottleAvailable: 0,
      plainRejectionBroken: 0,
      processRejectionBroken: 0
    };

    res.status(200).json({
      success: true,
      data: {
        companyId,
        bottleId,
        asOfDate: null,
        hasImportedSnapshot: false,
        stock_positions: bottleStockPos
      }
    });
  } catch (error) {
    console.error("Error fetching bottle stock positions:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/summary/company/:companyId/bottle/:bottleId/stock-positions
 * Update stock positions for a specific bottle
 */
exports.updateBottleStockPositions = async (req, res) => {
  try {
    const { companyId, bottleId } = req.params;
    const { totalDispatch, coated, readyToDispatch, pendingOrders, shayonaUse, plainBottleAvailable, plainRejectionBroken, processRejectionBroken } = req.body;

    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: "Invalid companyId" });
    }

    if (!bottleId) {
      return res.status(400).json({ success: false, message: "bottleId is required" });
    }

    // Find the company
    let company = await Company.findById(companyId);
    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }

    // Initialize bottle_stock_positions if it doesn't exist
    if (!company.bottle_stock_positions) {
      company.bottle_stock_positions = {};
    }

    // Get current values for this bottle
    const currentPos = company.bottle_stock_positions[bottleId] || {};

    // Update bottle-specific stock positions
    company.bottle_stock_positions[bottleId] = {
      totalDispatch: totalDispatch !== undefined ? Number(totalDispatch) : (currentPos.totalDispatch || 0),
      coated: coated !== undefined ? Number(coated) : (currentPos.coated || 0),
      readyToDispatch: readyToDispatch !== undefined ? Number(readyToDispatch) : (currentPos.readyToDispatch || 0),
      pendingOrders: pendingOrders !== undefined ? Number(pendingOrders) : (currentPos.pendingOrders || 0),
      shayonaUse: shayonaUse !== undefined ? Number(shayonaUse) : (currentPos.shayonaUse || 0),
      plainBottleAvailable: plainBottleAvailable !== undefined ? Number(plainBottleAvailable) : (currentPos.plainBottleAvailable || 0),
      plainRejectionBroken: plainRejectionBroken !== undefined ? Number(plainRejectionBroken) : (currentPos.plainRejectionBroken || 0),
      processRejectionBroken: processRejectionBroken !== undefined ? Number(processRejectionBroken) : (currentPos.processRejectionBroken || 0)
    };

    // Save the company document
    company.markModified('bottle_stock_positions');
    company = await company.save();

    res.status(200).json({
      success: true,
      data: {
        companyId: company._id,
        bottleId,
        stock_positions: company.bottle_stock_positions[bottleId]
      }
    });
  } catch (error) {
    console.error("Error updating bottle stock positions:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/summary/company/:companyId/stock-positions
 * Update stock positions for a company
 * Body: { totalDispatch, coated, readyToDispatch, pendingOrders, shayonaUse, plainBottleAvailable, plainRejectionBroken, processRejectionBroken }
 */
exports.updateStockPositions = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { totalDispatch, coated, readyToDispatch, pendingOrders, shayonaUse, plainBottleAvailable, plainRejectionBroken, processRejectionBroken } = req.body;

    // Validate companyId
    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: "Invalid companyId" });
    }

    // Find the company
    let company = await Company.findById(companyId);
    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }

    // Update stock_positions with provided fields
    company.stock_positions = {
      totalDispatch: totalDispatch !== undefined ? Number(totalDispatch) : (company.stock_positions?.totalDispatch || 0),
      coated: coated !== undefined ? Number(coated) : (company.stock_positions?.coated || 0),
      readyToDispatch: readyToDispatch !== undefined ? Number(readyToDispatch) : (company.stock_positions?.readyToDispatch || 0),
      pendingOrders: pendingOrders !== undefined ? Number(pendingOrders) : (company.stock_positions?.pendingOrders || 0),
      shayonaUse: shayonaUse !== undefined ? Number(shayonaUse) : (company.stock_positions?.shayonaUse || 0),
      plainBottleAvailable: plainBottleAvailable !== undefined ? Number(plainBottleAvailable) : (company.stock_positions?.plainBottleAvailable || 0),
      plainRejectionBroken: plainRejectionBroken !== undefined ? Number(plainRejectionBroken) : (company.stock_positions?.plainRejectionBroken || 0),
      processRejectionBroken: processRejectionBroken !== undefined ? Number(processRejectionBroken) : (company.stock_positions?.processRejectionBroken || 0)
    };

    // Save the company document
    company = await company.save();

    res.status(200).json({
      success: true,
      data: {
        companyId: company._id,
        stock_positions: company.stock_positions
      }
    });
  } catch (error) {
    console.error("Error updating stock positions:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Export Company Summary Excel
 * Non-Shreno: TPP format (one sheet per bottle/connected group)
 * Shreno: Trade format (one sheet per product)
 */
exports.exportCompanyExcel = async (req, res) => {
  try {
    const { companyId } = req.params;
    const { fromDate, toDate, financialYear } = req.query;

    const { generateCompanySummaryWorkbook } = require("../utils/summaryExcelExport");
    const result = await generateCompanySummaryWorkbook(companyId, fromDate, toDate, financialYear);

    if (!result || !result.success || !result.workbook || result.totalRecords === 0) {
      return res.status(404).json({
        success: false,
        message: "No data to export for this company."
      });
    }

    const buffer = await result.workbook.xlsx.writeBuffer();

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.setHeader("Content-Length", buffer.length);

    return res.status(200).send(Buffer.from(buffer));
  } catch (error) {
    console.error("Error in exportCompanyExcel:", error);
    if (error.message === "Company not found") {
      return res.status(404).json({ success: false, message: error.message });
    }
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to generate Excel export."
    });
  }
};

exports.getFinancialYears = async (req, res) => {
  try {
    const { getFinancialYearsForModule } = require('../utils/financialYear');
    const data = await getFinancialYearsForModule('summary');
    res.json(data);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

