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
const { getOrLoadMaster } = require("../utils/erpCache");

const SHRENO_COMPANY_ID = "6a17d6d3e933dc474615eb92";

// Pagination defaults
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;

/**
 * Decode row cursor format: "docId|itemIndex"
 */
function decodeRowCursor(cursor) {
  if (!cursor || typeof cursor !== "string") return null;
  const sepIdx = cursor.lastIndexOf("|");
  if (sepIdx <= 0) return null;
  const docId = cursor.slice(0, sepIdx);
  const itemIndex = Number(cursor.slice(sepIdx + 1));
  if (!docId || !Number.isFinite(itemIndex)) return null;
  return { docId, itemIndex };
}

/**
 * Encode row cursor format: "docId|itemIndex"
 */
function encodeRowCursor(row) {
  if (!row || row.docId === undefined || row.docId === null) return null;
  const itemIndex = Number.isFinite(Number(row.itemIndex)) ? Number(row.itemIndex) : 0;
  return `${String(row.docId)}|${itemIndex}`;
}

/**
 * Shared row-level cursor pagination helper for Incoming, Dispatch, and Shreno Incoming.
 * Cuts by flattened row (document + itemIndex) so multi-item documents split cleanly across loads.
 */
function paginateSummaryRows(allItems, { cursor, page = 1, limit = DEFAULT_LIMIT } = {}) {
  const parsedLimit = Math.min(Math.max(1, parseInt(limit, 10) || DEFAULT_LIMIT), MAX_LIMIT);
  const parsedPage = Math.max(1, parseInt(page, 10) || 1);
  const total = allItems.length;
  const totalPages = Math.max(1, Math.ceil(total / parsedLimit));

  let startIndex = 0;
  const decoded = decodeRowCursor(cursor);
  if (decoded) {
    const matchIdx = allItems.findIndex(
      (r) => String(r.docId) === decoded.docId && Number(r.itemIndex ?? 0) === decoded.itemIndex
    );
    startIndex = matchIdx >= 0 ? matchIdx + 1 : total;
  } else {
    startIndex = (parsedPage - 1) * parsedLimit;
  }

  const pagedItems = allItems.slice(startIndex, startIndex + parsedLimit);
  const hasMore = startIndex + pagedItems.length < total;
  const nextCursor = hasMore && pagedItems.length > 0
    ? encodeRowCursor(pagedItems[pagedItems.length - 1])
    : null;

  return {
    items: pagedItems,
    total,
    page: parsedPage,
    limit: parsedLimit,
    totalPages,
    nextCursor,
    hasMore
  };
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
 * Helper to build bottle resolver cache (BottlePerBox + BottleSpec fallback mapping)
 */
async function getBottleMasterData() {
  return getOrLoadMaster("summary_bottle_master_v1", async () => {
    const [allBottlePerBoxes, allBottleSpecs] = await Promise.all([
      BottlePerBox.find({ isDeleted: { $ne: true } }).lean(),
      BottleSpec.find({ isDeleted: { $ne: true } }).select("_id bottleName").lean()
    ]);
    const idMap = new Map();
    for (const b of allBottlePerBoxes) {
      idMap.set(b._id.toString(), b);
    }
    const specIdMap = new Map();
    for (const s of allBottleSpecs) {
      specIdMap.set(s._id.toString(), s);
    }
    return { allBottlePerBoxes, idMap, allBottleSpecs, specIdMap };
  });
}

/**
 * Request-scoped memoized bottle reference resolver.
 * Avoids repeated linear scans over allBottlePerBoxes for identical bottle references.
 */
function createBottleResolver(masterData) {
  const { allBottlePerBoxes, idMap, specIdMap } = masterData;
  const memo = new Map();
  return function resolveCached(bottleRef) {
    if (!bottleRef) {
      return resolveBottleReference(null, allBottlePerBoxes, idMap, specIdMap);
    }
    const key = typeof bottleRef === "object" && bottleRef._id
      ? bottleRef._id.toString()
      : String(bottleRef).trim();
    if (memo.has(key)) return memo.get(key);
    const resolved = resolveBottleReference(bottleRef, allBottlePerBoxes, idMap, specIdMap);
    memo.set(key, resolved);
    return resolved;
  };
}

/**
 * Resolve a bottle reference (ObjectId, BottleSpec ID, string, or null) to a canonical BottlePerBox or unmatched entry
 */
function resolveBottleReference(bottleRef, allBottlePerBoxes, idMap, specIdMap = null) {
  if (!bottleRef) {
    return {
      bottleId: "unspecified",
      bottleName: "Unspecified Bottle",
      plainBottleName: "Unspecified Bottle",
      isUnmatched: true,
      rawRef: null
    };
  }

  // 1. If it's an ObjectId or 24-hex string in BottlePerBox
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

  // 1b. If it's a BottleSpec._id saved by an import, resolve via spec.bottleName -> BottlePerBox
  if (mongoose.Types.ObjectId.isValid(strRef) && specIdMap && specIdMap.has(strRef)) {
    const specDoc = specIdMap.get(strRef);
    const specName = specDoc?.bottleName ? String(specDoc.bottleName).trim() : "";
    if (specName) {
      const specMatch = matchBottleNameFromMaster(specName, allBottlePerBoxes);
      if (!specMatch.unmatched && specMatch.bottleName && specMatch.bottleName !== 'MISSING') {
        const matchedDoc = specMatch.matchedBottle || allBottlePerBoxes.find(b => b.bottleName === specMatch.bottleName);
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
      return {
        bottleId: `unmatched_${encodeURIComponent(specName)}`,
        bottleName: specName,
        plainBottleName: specName,
        isUnmatched: true,
        rawRef: strRef
      };
    }
  }

  // 2. If it's a string name or text (or populated object)
  const nameToMatch = (typeof bottleRef === 'object' && (bottleRef.plainBottleName || bottleRef.bottleName))
    ? String(bottleRef.plainBottleName || bottleRef.bottleName).trim()
    : strRef;
  const matchResult = matchBottleNameFromMaster(nameToMatch, allBottlePerBoxes);
  if (!matchResult.unmatched && matchResult.bottleName && matchResult.bottleName !== 'MISSING') {
    const matchedDoc = matchResult.matchedBottle || allBottlePerBoxes.find(b => b.bottleName === matchResult.bottleName);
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
  const cleanName = nameToMatch.length > 50 ? nameToMatch.substring(0, 50) + "..." : nameToMatch;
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
async function buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, companyId = null, specIdMap = null) {
  if (!bottleId || bottleId === 'all') {
    return () => true;
  }

  if (String(bottleId).startsWith("unmatched_") || bottleId === "unspecified") {
    const targetBottleName = bottleId === "unspecified"
      ? "Unspecified Bottle"
      : decodeURIComponent(String(bottleId).replace("unmatched_", ""));
    return (bottleRef) => {
      const resolved = resolveBottleReference(bottleRef, allBottlePerBoxes, idMap, specIdMap);
      if (!resolved) return false;
      return resolved.bottleId === bottleId || resolved.bottleName.toLowerCase() === targetBottleName.toLowerCase();
    };
  }

  const { getConnectedBottleInfo, normalizeName } = require('../utils/connectedBottlesHelper');
  const connectedInfo = await getConnectedBottleInfo(companyId, bottleId);

  if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
    return (bottleRef) => {
      const resolved = resolveBottleReference(bottleRef, allBottlePerBoxes, idMap, specIdMap);
      if (!resolved) return false;
      if (connectedInfo.bottleIdStrings.includes(resolved.bottleId)) return true;
      if (connectedInfo.bottleNames.includes(resolved.bottleName) || connectedInfo.bottleNames.includes(resolved.plainBottleName)) return true;
      const norm = normalizeName(resolved.bottleName || resolved.plainBottleName);
      if (connectedInfo.normalizedNames.includes(norm)) return true;
      return false;
    };
  }

  const targetBottleName = String(bottleId);
  return (bottleRef) => {
    const resolved = resolveBottleReference(bottleRef, allBottlePerBoxes, idMap, specIdMap);
    return resolved && (resolved.bottleId === bottleId || resolved.bottleName.toLowerCase() === targetBottleName.toLowerCase());
  };
}

function buildEffectiveDateQuery(fieldName, effectiveFrom, effectiveTo, allowNullDates) {
  if (!effectiveFrom && !effectiveTo) return null;
  const dateRange = {};
  if (effectiveFrom) dateRange.$gte = effectiveFrom;
  if (effectiveTo) dateRange.$lte = effectiveTo;
  if (allowNullDates) {
    return {
      $or: [
        { [fieldName]: dateRange },
        { [fieldName]: null },
        { [fieldName]: { $exists: false } }
      ]
    };
  }
  return { [fieldName]: dateRange };
}

function resolveFyDateWindow({ financialYear, fromDate, toDate }) {
  const { getFinancialYearRange, getCurrentFinancialYear } = require('../utils/financialYear');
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
  return { activeFY, fyRange, effectiveFrom, effectiveTo, allowNullDates: !fromDate && !toDate };
}

async function computeSummaryIncomingData({ companyId, bottleId, fromDate, toDate, search, financialYear }) {
  const { computeOldStockForBottles } = require('../utils/financialYear');
  const { activeFY, fyRange, effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
  const { allBottlePerBoxes, idMap, specIdMap, allBottleSpecs } = await getBottleMasterData();
  const matchesTargetBottle = await buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, companyId, specIdMap);

  const billToIdCondition = mongoose.Types.ObjectId.isValid(companyId)
    ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
    : companyId;
  const query = { billToId: billToIdCondition, isDeleted: { $ne: true } };

  let targetBottlesForOldStock = [];
  if (bottleId && bottleId !== 'all') {
    if (!String(bottleId).startsWith('unmatched_') && bottleId !== 'unspecified') {
      const { getConnectedBottleInfo } = require('../utils/connectedBottlesHelper');
      const connInfo = await getConnectedBottleInfo(companyId, bottleId);
      if (connInfo && connInfo.bottles && connInfo.bottles.length > 0) {
        targetBottlesForOldStock = connInfo.bottles;
      } else {
        targetBottlesForOldStock = [bottleId];
      }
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
        const nameSet = new Set((connInfo.bottleNames || []).map(n => String(n).trim().toLowerCase()));
        for (const sp of allBottleSpecs) {
          if (sp.bottleName && nameSet.has(sp.bottleName.trim().toLowerCase())) {
            bottleIdsArr.push(sp._id);
            bottleIdsArr.push(String(sp._id));
          }
        }
        query["items.bottleId"] = { $in: bottleIdsArr };
      }
    }
  }

  const dateQuery = buildEffectiveDateQuery('documentDate', effectiveFrom, effectiveTo, allowNullDates);
  if (dateQuery) {
    Object.assign(query, dateQuery);
  }

  const oldStockMatchExpr = {
    $or: [
      { $eq: ["$isOpeningBalance", true] },
      { $eq: ["$isOldStock", true] },
      { $regexMatch: { input: { $ifNull: ["$deliveryNumber", ""] }, regex: "^\\s*old\\s*stock\\s*$", options: "i" } },
      { $regexMatch: { input: { $ifNull: ["$challanNo", ""] }, regex: "^\\s*old\\s*stock\\s*$", options: "i" } }
    ]
  };

  const docs = await Incoming.aggregate([
    { $match: query },
    { $addFields: { isOldStockSort: { $cond: [oldStockMatchExpr, 0, 1] } } },
    { $sort: { isOldStockSort: 1, documentDate: 1, createdAt: 1, _id: 1 } }
  ]);

  const searchLower = search && search.trim() ? search.trim().toLowerCase() : '';
  const processedItems = [];

  for (const inc of docs) {
    const isOldStockRow = Boolean(
      inc.isOldStock ||
      inc.isOpeningBalance ||
      /^\s*old\s*stock\s*$/i.test(String(inc.deliveryNumber || inc.challanNo || ''))
    );
    for (let itemIdx = 0; itemIdx < (inc.items || []).length; itemIdx++) {
      const item = inc.items[itemIdx];
      const ref = item.bottleId || item.bottleName;
      const resolved = resolveBottleReference(ref, allBottlePerBoxes, idMap, specIdMap);
      if (!matchesTargetBottle(ref)) continue;

      if (searchLower) {
        const matchB = resolved.bottleName.toLowerCase().includes(searchLower);
        const matchC = String(inc.deliveryNumber || '').toLowerCase().includes(searchLower);
        if (!matchB && !matchC) continue;
      }

      const totalQty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;
      const poOrderQty = Number(inc.poOrderQty) || null;

      processedItems.push({
        _id: `${inc._id}_${item._id || itemIdx}`,
        docId: inc._id,
        itemIndex: itemIdx,
        date: isOldStockRow ? null : (inc.documentDate || inc.createdAt),
        challanNo: inc.deliveryNumber || "-",
        documentDate: isOldStockRow ? null : (inc.documentDate || inc.createdAt),
        deliveryNumber: inc.deliveryNumber || "-",
        poNo: inc.poNo || "-",
        poDate: inc.poDate || null,
        poOrderQty,
        remark: inc.remark || "",
        bottleId: resolved.bottleId,
        bottleName: resolved.bottleName,
        box: Number(item.box) || 0,
        qty: Number(item.qty) || 0,
        totalQty,
        isImported: Boolean(inc.isImported),
        isOldStock: isOldStockRow
      });
    }
  }

  processedItems.sort((a, b) => {
    const aOld = a.isOldStock || /^\s*old\s*stock\s*$/i.test(String(a.challanNo || a.deliveryNumber || ''));
    const bOld = b.isOldStock || /^\s*old\s*stock\s*$/i.test(String(b.challanNo || b.deliveryNumber || ''));
    if (aOld && !bOld) return -1;
    if (!aOld && bOld) return 1;
    return 0;
  });

  const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
  const isUnmatchedTarget = bottleId && (String(bottleId).startsWith('unmatched_') || bottleId === 'unspecified');
  const includeOldStock = !searchLower && fyRange && !isFromAfterFyStart && !isUnmatchedTarget;

  let oldStockItems = [];
  if (includeOldStock) {
    const oldStockResults = await computeOldStockForBottles(companyId, targetBottlesForOldStock, fyRange.prevClosingDate);
    oldStockItems = oldStockResults.map(r => {
      const bPerBox = Number(r.bottlePerBox) > 0 ? Number(r.bottlePerBox) : null;
      const totalQty = Number(r.oldStock) || 0;
      const box = (bPerBox && bPerBox > 0) ? parseFloat((totalQty / bPerBox).toFixed(2)) : 0;
      const qty = bPerBox || 0;
      return {
        _id: `old-stock-${(r.bottleId?._id || r.bottleId || r.bottleName).toString()}`,
        docId: `old-stock-${(r.bottleId?._id || r.bottleId || r.bottleName).toString()}`,
        itemIndex: 0,
        date: null,
        documentDate: null,
        displayDate: null,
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
        totalQty,
        isOldStock: true,
        isImported: false
      };
    });
  }

  const allItems = [...oldStockItems, ...processedItems];
  return { allItems, oldStockItems, processedItems, activeFY };
}

async function computeSummaryDispatchData({ companyId, bottleId, fromDate, toDate, search, financialYear }) {
  const { activeFY, effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
  const { allBottlePerBoxes, idMap, specIdMap, allBottleSpecs } = await getBottleMasterData();
  const matchesTargetBottle = await buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, companyId, specIdMap);

  const companyIdCondition = mongoose.Types.ObjectId.isValid(companyId)
    ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
    : companyId;
  const query = { companyId: companyIdCondition, isDeleted: { $ne: true } };

  if (bottleId && bottleId !== 'all' && !String(bottleId).startsWith('unmatched_') && bottleId !== 'unspecified') {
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
      const nameSet = new Set((connInfo.bottleNames || []).map(n => String(n).trim().toLowerCase()));
      for (const sp of allBottleSpecs) {
        if (sp.bottleName && nameSet.has(sp.bottleName.trim().toLowerCase())) {
          bottleIdsArr.push(sp._id);
          bottleIdsArr.push(String(sp._id));
        }
      }
      query.$and = query.$and || [];
      query.$and.push({
        $or: [
          { "items.bottleId": { $in: bottleIdsArr } },
          { "items.productName": { $in: connInfo.bottleNames } },
          { plainBottleKeys: { $in: connInfo.normalizedNames } }
        ]
      });
    }
  }

  const dateQuery = buildEffectiveDateQuery('dispatchDate', effectiveFrom, effectiveTo, allowNullDates);
  if (dateQuery) {
    query.$and = query.$and || [];
    query.$and.push(dateQuery);
  }

  const docs = await Dispatch.find(query)
    .populate("items.variantId", "variantName")
    .populate("items.printingTypeId", "name")
    .sort({ dispatchDate: 1, createdAt: 1, _id: 1 })
    .lean();

  const searchLower = search && search.trim() ? search.trim().toLowerCase() : '';
  const allItems = [];

  for (const disp of docs) {
    for (let itemIdx = 0; itemIdx < (disp.items || []).length; itemIdx++) {
      const item = disp.items[itemIdx];
      const ref = item.bottleId || item.productName;
      const resolved = resolveBottleReference(ref, allBottlePerBoxes, idMap, specIdMap);
      if (!matchesTargetBottle(ref)) continue;

      if (searchLower) {
        const matchB = resolved.bottleName.toLowerCase().includes(searchLower);
        const matchG = String(disp.gatePassNo || '').toLowerCase().includes(searchLower);
        const matchP = String(item.productName || '').toLowerCase().includes(searchLower);
        const matchV = String((item.variantId && item.variantId.variantName) || item.printing || '').toLowerCase().includes(searchLower);
        if (!matchB && !matchG && !matchP && !matchV) continue;
      }

      const totalQty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;

      allItems.push({
        _id: `${disp._id}_${item._id || itemIdx}`,
        docId: disp._id,
        itemIndex: itemIdx,
        itemId: item._id,
        date: disp.dispatchDate || disp.createdAt,
        gatePassNo: disp.gatePassNo || "-",
        coating: item.coatingShade || "-",
        printing: (item.variantId && item.variantId.variantName) || item.printing || "-",
        detectedTextColor: item.detectedTextColor || (item.printingTypeId && item.printingTypeId.name) || "-",
        productName: item.productName || (item.variantId && item.variantId.variantName) || resolved.bottleName || "-",
        remarks: item.remarks || "-",
        dispatchDate: disp.dispatchDate || disp.createdAt,
        bottleId: resolved.bottleId,
        bottleName: resolved.bottleName,
        box: Number(item.box) || 0,
        qty: Number(item.qty) || 0,
        totalQty,
        isImported: Boolean(disp.isImported)
      });
    }
  }

  return { allItems, activeFY };
}

async function computeSummaryShrenoData({ bottleId, fromDate, toDate, search, financialYear }) {
  const { computeShrenoOldStockForBottles } = require('../utils/financialYear');
  const { activeFY, fyRange, effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
  const { allBottlePerBoxes, idMap, specIdMap } = await getBottleMasterData();
  const matchesTargetBottle = await buildBottleMatcher(bottleId, allBottlePerBoxes, idMap, SHRENO_COMPANY_ID, specIdMap);

  const query = { isDeleted: { $ne: true }, isStockSupplier: { $ne: true } };
  const dateQuery = buildEffectiveDateQuery('date', effectiveFrom, effectiveTo, allowNullDates);
  if (dateQuery) {
    Object.assign(query, dateQuery);
  }

  const oldStockMatchExprShreno = {
    $or: [
      { $eq: ["$isOpeningBalance", true] },
      { $eq: ["$isOldStock", true] },
      { $regexMatch: { input: { $ifNull: ["$challanNo", ""] }, regex: "^\\s*old\\s*stock\\s*$", options: "i" } },
      { $regexMatch: { input: { $ifNull: ["$deliveryNumber", ""] }, regex: "^\\s*old\\s*stock\\s*$", options: "i" } }
    ]
  };

  const docs = await ShrenoIncoming.aggregate([
    { $match: query },
    { $addFields: { isOldStockSort: { $cond: [oldStockMatchExprShreno, 0, 1] } } },
    { $sort: { isOldStockSort: 1, date: 1, createdAt: 1, _id: 1 } }
  ]);
  await ShrenoIncoming.populate(docs, [{ path: 'items.itemType', select: 'name' }]);

  const searchLower = search && search.trim() ? search.trim().toLowerCase() : '';
  const processedItems = [];

  for (const inc of docs) {
    const isOldStockRow = Boolean(
      inc.isOldStock ||
      inc.isOpeningBalance ||
      /^\s*old\s*stock\s*$/i.test(String(inc.challanNo || inc.deliveryNumber || ''))
    );
    for (let itemIdx = 0; itemIdx < (inc.items || []).length; itemIdx++) {
      const item = inc.items[itemIdx];
      const resolved = resolveBottleReference(item.plainBottle, allBottlePerBoxes, idMap, specIdMap);
      if (bottleId && bottleId !== 'all' && !matchesTargetBottle(item.plainBottle)) continue;
      if (searchLower) {
        const matchB = resolved.bottleName.toLowerCase().includes(searchLower);
        const matchC = String(inc.challanNo || '').toLowerCase().includes(searchLower);
        const matchT = String((item.itemType && item.itemType.name) || '').toLowerCase().includes(searchLower);
        if (!matchB && !matchC && !matchT) continue;
      }

      processedItems.push({
        _id: `${inc._id}_${item._id || itemIdx}`,
        docId: inc._id,
        itemIndex: itemIdx,
        date: isOldStockRow ? null : (inc.date || inc.createdAt),
        createdAt: isOldStockRow ? null : inc.createdAt,
        challanNo: inc.challanNo || "-",
        poNo: inc.poNo || "-",
        itemType: (item.itemType && item.itemType.name) || "-",
        configuration: item.configuration || "-",
        bottleId: resolved.bottleId,
        bottleName: resolved.bottleName,
        quantity: Number(item.quantity) || 0,
        totalQty: Number(item.quantity) || 0,
        isImported: Boolean(inc.isImported),
        isOldStock: isOldStockRow
      });
    }
  }

  processedItems.sort((a, b) => {
    const aOld = a.isOldStock || /^\s*old\s*stock\s*$/i.test(String(a.challanNo || a.deliveryNumber || ''));
    const bOld = b.isOldStock || /^\s*old\s*stock\s*$/i.test(String(b.challanNo || b.deliveryNumber || ''));
    if (aOld && !bOld) return -1;
    if (!aOld && bOld) return 1;
    return 0;
  });

  const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
  const isUnmatchedTarget = bottleId && (String(bottleId).startsWith('unmatched_') || bottleId === 'unspecified');
  const includeOldStock = !searchLower && fyRange && !isFromAfterFyStart && !isUnmatchedTarget;

  let oldStockItems = [];
  if (includeOldStock) {
    let targetBottles = [];
    if (bottleId && bottleId !== 'all') {
      const { getConnectedBottleInfo } = require('../utils/connectedBottlesHelper');
      const connInfo = await getConnectedBottleInfo(SHRENO_COMPANY_ID, bottleId);
      targetBottles = (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0)
        ? connInfo.bottleIds
        : [bottleId];
    }
    const oldStockResults = await computeShrenoOldStockForBottles(targetBottles, fyRange.prevClosingDate);
    oldStockItems = oldStockResults.map(r => ({
      _id: `old-stock-${r.bottleId}`,
      docId: `old-stock-${r.bottleId}`,
      itemIndex: 0,
      date: null,
      createdAt: null,
      challanNo: "—",
      poNo: "—",
      itemType: "—",
      configuration: "—",
      bottleId: r.bottleId,
      bottleName: r.bottleName,
      quantity: r.oldStock,
      totalQty: r.oldStock,
      isOldStock: true,
      isImported: false
    }));
  }

  const allItems = [...oldStockItems, ...processedItems];
  return { allItems, oldStockItems, processedItems, activeFY };
}

exports.getIncomingPaginated = async (req, res) => {
  try {
    const { companyId, bottleId, page = 1, limit = DEFAULT_LIMIT, cursor, fromDate, toDate, search, financialYear, includeTotals } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const parsedLimit = Math.min(Math.max(1, parseInt(limit, 10) || DEFAULT_LIMIT), MAX_LIMIT);
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const searchLower = search && search.trim() ? search.trim().toLowerCase() : "";
    const isUnmatchedTarget = Boolean(bottleId && (String(bottleId).startsWith("unmatched_") || bottleId === "unspecified"));

    // For unmatched/unspecified or text search on resolved bottleName, fall back to full matcher if needed,
    // otherwise use true database-backed aggregation + $unwind + limit + 1.
    if (isUnmatchedTarget || searchLower) {
      const { allItems, processedItems, oldStockItems } = await computeSummaryIncomingData({
        companyId, bottleId, fromDate, toDate, search, financialYear
      });
      const paged = paginateSummaryRows(allItems, { cursor, page: parsedPage, limit: parsedLimit });
      const data = {
        ...paged,
        oldStockItems: (!cursor && paged.page === 1) ? oldStockItems : []
      };
      if (includeTotals === "1") {
        data.totals = buildIncomingTotalsFromRows(processedItems, oldStockItems, allItems.length);
      }
      return res.json({ success: true, data });
    }

    const { computeOldStockForBottles } = require("../utils/financialYear");
    const { fyRange, effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
    const masterData = await getBottleMasterData();
    const resolveCached = createBottleResolver(masterData);

    const billToIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;
    const matchQuery = { billToId: billToIdCondition, isDeleted: { $ne: true } };

    let targetBottlesForOldStock = [];
    let bottleIdsArr = null;
    if (bottleId && bottleId !== "all") {
      const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
      const connInfo = await getConnectedBottleInfo(companyId, bottleId);
      targetBottlesForOldStock = (connInfo && connInfo.bottles && connInfo.bottles.length > 0)
        ? connInfo.bottles
        : [bottleId];
      if (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0) {
        bottleIdsArr = [];
        for (const bId of connInfo.bottleIds) {
          if (mongoose.Types.ObjectId.isValid(bId)) {
            bottleIdsArr.push(new mongoose.Types.ObjectId(bId));
            bottleIdsArr.push(String(bId));
          } else {
            bottleIdsArr.push(bId);
          }
        }
        const nameSet = new Set((connInfo.bottleNames || []).map(n => String(n).trim().toLowerCase()));
        for (const sp of masterData.allBottleSpecs) {
          if (sp.bottleName && nameSet.has(sp.bottleName.trim().toLowerCase())) {
            bottleIdsArr.push(sp._id);
            bottleIdsArr.push(String(sp._id));
          }
        }
        matchQuery["items.bottleId"] = { $in: bottleIdsArr };
      }
    }

    const dateQuery = buildEffectiveDateQuery("documentDate", effectiveFrom, effectiveTo, allowNullDates);
    if (dateQuery) Object.assign(matchQuery, dateQuery);

    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const includeOldStock = Boolean(fyRange && !isFromAfterFyStart);

    const oldStockPromise = includeOldStock
      ? computeOldStockForBottles(companyId, targetBottlesForOldStock, fyRange.prevClosingDate).then(results =>
          results.map(r => {
            const bPerBox = Number(r.bottlePerBox) > 0 ? Number(r.bottlePerBox) : null;
            const totalQty = Number(r.oldStock) || 0;
            const box = (bPerBox && bPerBox > 0) ? parseFloat((totalQty / bPerBox).toFixed(2)) : 0;
            const qty = bPerBox || 0;
            return {
              _id: `old-stock-${(r.bottleId?._id || r.bottleId || r.bottleName).toString()}`,
              docId: `old-stock-${(r.bottleId?._id || r.bottleId || r.bottleName).toString()}`,
              itemIndex: 0,
              date: null,
              documentDate: null,
              displayDate: null,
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
              totalQty,
              isOldStock: true,
              isImported: false
            };
          })
        )
      : Promise.resolve([]);

    const oldStockMatchExpr = {
      $or: [
        { $eq: ["$isOpeningBalance", true] },
        { $eq: ["$isOldStock", true] },
        { $regexMatch: { input: { $ifNull: ["$deliveryNumber", ""] }, regex: "^\\s*old\\s*stock\\s*$", options: "i" } },
        { $regexMatch: { input: { $ifNull: ["$challanNo", ""] }, regex: "^\\s*old\\s*stock\\s*$", options: "i" } }
      ]
    };

    const basePipeline = [
      { $match: matchQuery },
      { $addFields: { isOldStockSort: { $cond: [oldStockMatchExpr, 0, 1] } } },
      { $sort: { isOldStockSort: 1, documentDate: 1, createdAt: 1, _id: 1 } },
      { $unwind: { path: "$items", includeArrayIndex: "itemIndex" } }
    ];
    if (bottleIdsArr) {
      basePipeline.push({ $match: { "items.bottleId": { $in: bottleIdsArr } } });
    }

    const decoded = decodeRowCursor(cursor);
    let cursorMatch = null;
    let oldStockSlice = [];
    const oldStockItems = await oldStockPromise;

    if (decoded && String(decoded.docId).startsWith("old-stock-")) {
      const idx = oldStockItems.findIndex(r => String(r.docId) === decoded.docId);
      oldStockSlice = idx >= 0 ? oldStockItems.slice(idx + 1) : [];
    } else if (!decoded && parsedPage === 1) {
      oldStockSlice = oldStockItems;
    } else if (decoded && mongoose.Types.ObjectId.isValid(decoded.docId)) {
      const cDoc = await Incoming.findById(decoded.docId)
        .select("isOpeningBalance isOldStock deliveryNumber challanNo documentDate createdAt")
        .lean();
      if (cDoc) {
        const cIsOld = (cDoc.isOpeningBalance || cDoc.isOldStock ||
          /^\s*old\s*stock\s*$/i.test(String(cDoc.deliveryNumber || "")) ||
          /^\s*old\s*stock\s*$/i.test(String(cDoc.challanNo || ""))) ? 0 : 1;
        const cDocDate = cDoc.documentDate ?? null;
        const cCreatedAt = cDoc.createdAt ?? null;
        const cId = cDoc._id;
        const cItemIdx = decoded.itemIndex;
        cursorMatch = {
          $or: [
            { isOldStockSort: { $gt: cIsOld } },
            { isOldStockSort: cIsOld, documentDate: { $gt: cDocDate } },
            { isOldStockSort: cIsOld, documentDate: cDocDate, createdAt: { $gt: cCreatedAt } },
            { isOldStockSort: cIsOld, documentDate: cDocDate, createdAt: cCreatedAt, _id: { $gt: cId } },
            { isOldStockSort: cIsOld, documentDate: cDocDate, createdAt: cCreatedAt, _id: cId, itemIndex: { $gt: cItemIdx } }
          ]
        };
      } else {
        cursorMatch = { _id: null }; // Cursor doc not found -> empty
      }
    }

    const fromOldStock = oldStockSlice.slice(0, parsedLimit);
    const dbNeeded = Math.max(0, parsedLimit - fromOldStock.length);
    const dbSkip = (!decoded && parsedPage > 1)
      ? Math.max(0, (parsedPage - 1) * parsedLimit - oldStockItems.length)
      : 0;

    const rowsPipeline = [...basePipeline];
    if (cursorMatch) rowsPipeline.push({ $match: cursorMatch });
    if (dbSkip > 0) rowsPipeline.push({ $skip: dbSkip });
    rowsPipeline.push({ $limit: dbNeeded + 1 });

    const countPipeline = bottleIdsArr
      ? [
          { $match: matchQuery },
          { $unwind: "$items" },
          { $match: { "items.bottleId": { $in: bottleIdsArr } } },
          { $count: "count" }
        ]
      : [
          { $match: matchQuery },
          { $unwind: "$items" },
          { $count: "count" }
        ];

    const [dbRowsRaw, countRes] = await Promise.all([
      dbNeeded > 0 ? Incoming.aggregate(rowsPipeline) : Promise.resolve([]),
      Incoming.aggregate(countPipeline)
    ]);

    const dbTotal = countRes[0]?.count || 0;
    const total = oldStockItems.length + dbTotal;
    const totalPages = Math.max(1, Math.ceil(total / parsedLimit));

    const dbHasMore = dbRowsRaw.length > dbNeeded;
    const dbRows = dbHasMore ? dbRowsRaw.slice(0, dbNeeded) : dbRowsRaw;

    const mappedDbRows = dbRows.map(inc => {
      const item = inc.items || {};
      const isOldStockRow = Boolean(
        inc.isOpeningBalance ||
        inc.isOldStock ||
        /^\s*old\s*stock\s*$/i.test(String(inc.deliveryNumber || inc.challanNo || ""))
      );
      const ref = item.bottleId || item.bottleName;
      const resolved = resolveCached(ref);
      const totalQty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;
      return {
        _id: `${inc._id}_${item._id || inc.itemIndex}`,
        docId: inc._id,
        itemIndex: inc.itemIndex,
        date: isOldStockRow ? null : (inc.documentDate || inc.createdAt),
        challanNo: inc.deliveryNumber || "-",
        documentDate: isOldStockRow ? null : (inc.documentDate || inc.createdAt),
        deliveryNumber: inc.deliveryNumber || "-",
        poNo: inc.poNo || "-",
        poDate: inc.poDate || null,
        poOrderQty: Number(inc.poOrderQty) || null,
        remark: inc.remark || "",
        bottleId: resolved.bottleId,
        bottleName: resolved.bottleName,
        box: Number(item.box) || 0,
        qty: Number(item.qty) || 0,
        totalQty,
        isWashing: Boolean(item.isWashing),
        isImported: Boolean(inc.isImported),
        isOldStock: isOldStockRow
      };
    });

    const items = [...fromOldStock, ...mappedDbRows];
    const hasMore = (oldStockSlice.length > parsedLimit) || dbHasMore || (dbNeeded === 0 && dbTotal > 0);
    const nextCursor = hasMore && items.length > 0 ? encodeRowCursor(items[items.length - 1]) : null;

    const data = {
      items,
      total,
      page: parsedPage,
      limit: parsedLimit,
      totalPages,
      nextCursor,
      hasMore,
      oldStockItems: (!cursor && parsedPage === 1) ? oldStockItems : []
    };

    if (includeTotals === "1") {
      // Only compute totals if explicitly requested
      const { processedItems } = await computeSummaryIncomingData({
        companyId, bottleId, fromDate, toDate, search, financialYear
      });
      data.totals = buildIncomingTotalsFromRows(processedItems, oldStockItems, total);
    }

    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

function buildIncomingTotalsFromRows(processedItems, oldStockItems, recordCount) {
  let totalQty = 0;
  let totalBoxes = 0;
  let oldStockTotal = 0;
  const bottleMap = new Map();
  for (const row of processedItems) {
    totalQty += Number(row.totalQty) || 0;
    totalBoxes += Number(row.box) || 0;
    if (!bottleMap.has(row.bottleId)) {
      bottleMap.set(row.bottleId, { name: row.bottleName, qty: 0, boxes: 0 });
    }
    const bData = bottleMap.get(row.bottleId);
    bData.qty += Number(row.totalQty) || 0;
    bData.boxes += Number(row.box) || 0;
  }
  for (const r of oldStockItems) {
    oldStockTotal += Number(r.totalQty) || 0;
  }
  totalQty += oldStockTotal;
  return {
    totalCount: recordCount,
    totalQty,
    totalBoxes,
    recordCount,
    oldStockTotal,
    bottleCount: bottleMap.size,
    bottles: Array.from(bottleMap.entries()).map(([id, b]) => ({
      bottleId: id,
      bottleName: b.name,
      qty: b.qty,
      boxes: b.boxes
    }))
  };
}

/**
 * GET /api/summary/dispatch-paginated?companyId=&bottleId=&page=&limit=&fromDate=&toDate=&search=
 * Row-level pagination for Dispatch records with filters, optionally filtered by bottle
 */
exports.getDispatchPaginated = async (req, res) => {
  try {
    const { companyId, bottleId, page = 1, limit = DEFAULT_LIMIT, cursor, fromDate, toDate, search, financialYear, includeTotals } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const parsedLimit = Math.min(Math.max(1, parseInt(limit, 10) || DEFAULT_LIMIT), MAX_LIMIT);
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const searchLower = search && search.trim() ? search.trim().toLowerCase() : "";
    const isUnmatchedTarget = Boolean(bottleId && (String(bottleId).startsWith("unmatched_") || bottleId === "unspecified"));

    if (isUnmatchedTarget || searchLower) {
      const { allItems } = await computeSummaryDispatchData({
        companyId, bottleId, fromDate, toDate, search, financialYear
      });
      const paged = paginateSummaryRows(allItems, { cursor, page: parsedPage, limit: parsedLimit });
      const data = { ...paged };
      if (includeTotals === "1") {
        data.totals = buildDispatchTotalsFromRows(allItems);
      }
      return res.json({ success: true, data });
    }

    const { effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
    const masterData = await getBottleMasterData();
    const resolveCached = createBottleResolver(masterData);

    const companyIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;
    const matchQuery = { companyId: companyIdCondition, isDeleted: { $ne: true } };

    let bottleIdsArr = null;
    let bottleNamesArr = null;
    if (bottleId && bottleId !== "all") {
      const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
      const connInfo = await getConnectedBottleInfo(companyId, bottleId);
      if (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0) {
        bottleIdsArr = [];
        for (const bId of connInfo.bottleIds) {
          if (mongoose.Types.ObjectId.isValid(bId)) {
            bottleIdsArr.push(new mongoose.Types.ObjectId(bId));
            bottleIdsArr.push(String(bId));
          } else {
            bottleIdsArr.push(bId);
          }
        }
        const nameSet = new Set((connInfo.bottleNames || []).map(n => String(n).trim().toLowerCase()));
        for (const sp of masterData.allBottleSpecs) {
          if (sp.bottleName && nameSet.has(sp.bottleName.trim().toLowerCase())) {
            bottleIdsArr.push(sp._id);
            bottleIdsArr.push(String(sp._id));
          }
        }
        bottleNamesArr = connInfo.bottleNames || [];
        matchQuery.$and = matchQuery.$and || [];
        matchQuery.$and.push({
          $or: [
            { "items.bottleId": { $in: bottleIdsArr } },
            { "items.productName": { $in: bottleNamesArr } },
            { plainBottleKeys: { $in: connInfo.normalizedNames || [] } }
          ]
        });
      }
    }

    const dateQuery = buildEffectiveDateQuery("dispatchDate", effectiveFrom, effectiveTo, allowNullDates);
    if (dateQuery) {
      matchQuery.$and = matchQuery.$and || [];
      matchQuery.$and.push(dateQuery);
    }

    const basePipeline = [
      { $match: matchQuery },
      { $sort: { dispatchDate: 1, createdAt: 1, _id: 1 } },
      { $unwind: { path: "$items", includeArrayIndex: "itemIndex" } }
    ];
    if (bottleIdsArr) {
      basePipeline.push({
        $match: {
          $or: [
            { "items.bottleId": { $in: bottleIdsArr } },
            ...(bottleNamesArr && bottleNamesArr.length > 0 ? [{ "items.productName": { $in: bottleNamesArr } }] : [])
          ]
        }
      });
    }

    const decoded = decodeRowCursor(cursor);
    let cursorMatch = null;
    if (decoded && mongoose.Types.ObjectId.isValid(decoded.docId)) {
      const cDoc = await Dispatch.findById(decoded.docId).select("dispatchDate createdAt").lean();
      if (cDoc) {
        const cDate = cDoc.dispatchDate ?? null;
        const cCreatedAt = cDoc.createdAt ?? null;
        const cId = cDoc._id;
        const cItemIdx = decoded.itemIndex;
        cursorMatch = {
          $or: [
            { dispatchDate: { $gt: cDate } },
            { dispatchDate: cDate, createdAt: { $gt: cCreatedAt } },
            { dispatchDate: cDate, createdAt: cCreatedAt, _id: { $gt: cId } },
            { dispatchDate: cDate, createdAt: cCreatedAt, _id: cId, itemIndex: { $gt: cItemIdx } }
          ]
        };
      } else {
        cursorMatch = { _id: null };
      }
    }

    const dbSkip = (!decoded && parsedPage > 1) ? (parsedPage - 1) * parsedLimit : 0;
    const rowsPipeline = [...basePipeline];
    if (cursorMatch) rowsPipeline.push({ $match: cursorMatch });
    if (dbSkip > 0) rowsPipeline.push({ $skip: dbSkip });
    rowsPipeline.push({ $limit: parsedLimit + 1 });

    const countPipeline = bottleIdsArr
      ? [
          { $match: matchQuery },
          { $unwind: "$items" },
          { $match: { "items.bottleId": { $in: bottleIdsArr } } },
          { $count: "count" }
        ]
      : [
          { $match: matchQuery },
          { $unwind: "$items" },
          { $count: "count" }
        ];

    const [dbRowsRaw, countRes] = await Promise.all([
      Dispatch.aggregate(rowsPipeline),
      Dispatch.aggregate(countPipeline)
    ]);

    const total = countRes[0]?.count || 0;
    const totalPages = Math.max(1, Math.ceil(total / parsedLimit));
    const hasMore = dbRowsRaw.length > parsedLimit;
    const dbRows = hasMore ? dbRowsRaw.slice(0, parsedLimit) : dbRowsRaw;

    // Populate variantId and printingTypeId only for the small page of rows
    if (dbRows.length > 0) {
      await Dispatch.populate(dbRows, [
        { path: "items.variantId", select: "variantName" },
        { path: "items.printingTypeId", select: "name" }
      ]);
    }

    const items = dbRows.map(disp => {
      const item = disp.items || {};
      const ref = item.bottleId || item.productName;
      const resolved = resolveCached(ref);
      const totalQty = Number(item.totalQty) || (Number(item.box || 0) * Number(item.qty || 0)) || 0;
      return {
        _id: `${disp._id}_${item._id || disp.itemIndex}`,
        docId: disp._id,
        itemIndex: disp.itemIndex,
        itemId: item._id,
        date: disp.dispatchDate || disp.createdAt,
        gatePassNo: disp.gatePassNo || "-",
        coating: item.coatingShade || "-",
        printing: (item.variantId && item.variantId.variantName) || item.printing || "-",
        detectedTextColor: item.detectedTextColor || (item.printingTypeId && item.printingTypeId.name) || "-",
        productName: item.productName || (item.variantId && item.variantId.variantName) || resolved.bottleName || "-",
        remarks: item.remarks || "-",
        dispatchDate: disp.dispatchDate || disp.createdAt,
        bottleId: resolved.bottleId,
        bottleName: resolved.bottleName,
        box: Number(item.box) || 0,
        qty: Number(item.qty) || 0,
        totalQty,
        isImported: Boolean(disp.isImported)
      };
    });

    const nextCursor = hasMore && items.length > 0 ? encodeRowCursor(items[items.length - 1]) : null;
    const data = {
      items,
      total,
      page: parsedPage,
      limit: parsedLimit,
      totalPages,
      nextCursor,
      hasMore
    };

    if (includeTotals === "1") {
      const { allItems } = await computeSummaryDispatchData({
        companyId, bottleId, fromDate, toDate, search, financialYear
      });
      data.totals = buildDispatchTotalsFromRows(allItems);
    }

    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

function buildDispatchTotalsFromRows(allItems) {
  let totalQty = 0;
  let totalBoxes = 0;
  const bottleMap = new Map();
  for (const row of allItems) {
    totalQty += Number(row.totalQty) || 0;
    totalBoxes += Number(row.box) || 0;
    if (!bottleMap.has(row.bottleId)) {
      bottleMap.set(row.bottleId, { name: row.bottleName, qty: 0, boxes: 0 });
    }
    const bData = bottleMap.get(row.bottleId);
    bData.qty += Number(row.totalQty) || 0;
    bData.boxes += Number(row.box) || 0;
  }
  const recordCount = allItems.length;
  return {
    totalCount: recordCount,
    totalQty,
    totalBoxes,
    recordCount,
    bottleCount: bottleMap.size,
    bottles: Array.from(bottleMap.entries()).map(([id, b]) => ({
      bottleId: id,
      bottleName: b.name,
      qty: b.qty,
      boxes: b.boxes
    }))
  };
}

/**
 * GET /api/summary/shreno-incoming-paginated?page=&limit=&fromDate=&toDate=&search=
 * Row-level pagination for SHRENO Incoming records
 */
exports.getShrenoIncomingPaginated = async (req, res) => {
  try {
    const { page = 1, limit = DEFAULT_LIMIT, cursor, fromDate, toDate, search, bottleId, financialYear, includeTotals } = req.query;
    const parsedLimit = Math.min(Math.max(1, parseInt(limit, 10) || DEFAULT_LIMIT), MAX_LIMIT);
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const searchLower = search && search.trim() ? search.trim().toLowerCase() : "";
    const isUnmatchedTarget = Boolean(bottleId && (String(bottleId).startsWith("unmatched_") || bottleId === "unspecified"));

    if (isUnmatchedTarget || searchLower) {
      const { allItems, processedItems, oldStockItems } = await computeSummaryShrenoData({
        bottleId, fromDate, toDate, search, financialYear
      });
      const paged = paginateSummaryRows(allItems, { cursor, page: parsedPage, limit: parsedLimit });
      const data = {
        ...paged,
        oldStockItems: (!cursor && paged.page === 1) ? oldStockItems : []
      };
      if (includeTotals === "1") {
        data.totals = buildShrenoTotalsFromRows(processedItems, oldStockItems, allItems.length);
      }
      return res.json({ success: true, data });
    }

    const { computeShrenoOldStockForBottles } = require("../utils/financialYear");
    const { fyRange, effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
    const masterData = await getBottleMasterData();
    const resolveCached = createBottleResolver(masterData);

    const matchQuery = { isDeleted: { $ne: true }, isStockSupplier: { $ne: true } };
    const dateQuery = buildEffectiveDateQuery("date", effectiveFrom, effectiveTo, allowNullDates);
    if (dateQuery) Object.assign(matchQuery, dateQuery);

    let bottleIdsArr = null;
    let targetBottlesForOldStock = [];
    if (bottleId && bottleId !== "all") {
      const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
      const connInfo = await getConnectedBottleInfo(SHRENO_COMPANY_ID, bottleId);
      targetBottlesForOldStock = (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0)
        ? connInfo.bottleIds
        : [bottleId];
      if (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0) {
        bottleIdsArr = [];
        for (const bId of connInfo.bottleIds) {
          if (mongoose.Types.ObjectId.isValid(bId)) {
            bottleIdsArr.push(new mongoose.Types.ObjectId(bId));
            bottleIdsArr.push(String(bId));
          } else {
            bottleIdsArr.push(bId);
          }
        }
        const nameSet = new Set((connInfo.bottleNames || []).map(n => String(n).trim().toLowerCase()));
        for (const sp of masterData.allBottleSpecs) {
          if (sp.bottleName && nameSet.has(sp.bottleName.trim().toLowerCase())) {
            bottleIdsArr.push(sp._id);
            bottleIdsArr.push(String(sp._id));
          }
        }
        matchQuery["items.plainBottle"] = { $in: bottleIdsArr };
      }
    }

    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const includeOldStock = Boolean(fyRange && !isFromAfterFyStart);

    const oldStockPromise = includeOldStock
      ? computeShrenoOldStockForBottles(targetBottlesForOldStock, fyRange.prevClosingDate).then(results =>
          results.map(r => ({
            _id: `old-stock-${r.bottleId}`,
            docId: `old-stock-${r.bottleId}`,
            itemIndex: 0,
            date: null,
            createdAt: null,
            challanNo: "—",
            poNo: "—",
            itemType: "—",
            configuration: "—",
            bottleId: r.bottleId,
            bottleName: r.bottleName,
            quantity: r.oldStock,
            totalQty: r.oldStock,
            isOldStock: true,
            isImported: false
          }))
        )
      : Promise.resolve([]);

    const oldStockMatchExprShreno = {
      $or: [
        { $eq: ["$isOpeningBalance", true] },
        { $eq: ["$isOldStock", true] },
        { $regexMatch: { input: { $ifNull: ["$challanNo", ""] }, regex: "^\\s*old\\s*stock\\s*$", options: "i" } },
        { $regexMatch: { input: { $ifNull: ["$deliveryNumber", ""] }, regex: "^\\s*old\\s*stock\\s*$", options: "i" } }
      ]
    };

    const basePipeline = [
      { $match: matchQuery },
      { $addFields: { isOldStockSort: { $cond: [oldStockMatchExprShreno, 0, 1] } } },
      { $sort: { isOldStockSort: 1, date: 1, createdAt: 1, _id: 1 } },
      { $unwind: { path: "$items", includeArrayIndex: "itemIndex" } }
    ];
    if (bottleIdsArr) {
      basePipeline.push({ $match: { "items.plainBottle": { $in: bottleIdsArr } } });
    }

    const decoded = decodeRowCursor(cursor);
    let cursorMatch = null;
    let oldStockSlice = [];
    const oldStockItems = await oldStockPromise;

    if (decoded && String(decoded.docId).startsWith("old-stock-")) {
      const idx = oldStockItems.findIndex(r => String(r.docId) === decoded.docId);
      oldStockSlice = idx >= 0 ? oldStockItems.slice(idx + 1) : [];
    } else if (!decoded && parsedPage === 1) {
      oldStockSlice = oldStockItems;
    } else if (decoded && mongoose.Types.ObjectId.isValid(decoded.docId)) {
      const cDoc = await ShrenoIncoming.findById(decoded.docId)
        .select("isOpeningBalance isOldStock challanNo deliveryNumber date createdAt")
        .lean();
      if (cDoc) {
        const cIsOld = (cDoc.isOpeningBalance || cDoc.isOldStock ||
          /^\s*old\s*stock\s*$/i.test(String(cDoc.challanNo || "")) ||
          /^\s*old\s*stock\s*$/i.test(String(cDoc.deliveryNumber || ""))) ? 0 : 1;
        const cDate = cDoc.date ?? null;
        const cCreatedAt = cDoc.createdAt ?? null;
        const cId = cDoc._id;
        const cItemIdx = decoded.itemIndex;
        cursorMatch = {
          $or: [
            { isOldStockSort: { $gt: cIsOld } },
            { isOldStockSort: cIsOld, date: { $gt: cDate } },
            { isOldStockSort: cIsOld, date: cDate, createdAt: { $gt: cCreatedAt } },
            { isOldStockSort: cIsOld, date: cDate, createdAt: cCreatedAt, _id: { $gt: cId } },
            { isOldStockSort: cIsOld, date: cDate, createdAt: cCreatedAt, _id: cId, itemIndex: { $gt: cItemIdx } }
          ]
        };
      } else {
        cursorMatch = { _id: null };
      }
    }

    const fromOldStock = oldStockSlice.slice(0, parsedLimit);
    const dbNeeded = Math.max(0, parsedLimit - fromOldStock.length);
    const dbSkip = (!decoded && parsedPage > 1)
      ? Math.max(0, (parsedPage - 1) * parsedLimit - oldStockItems.length)
      : 0;

    const rowsPipeline = [...basePipeline];
    if (cursorMatch) rowsPipeline.push({ $match: cursorMatch });
    if (dbSkip > 0) rowsPipeline.push({ $skip: dbSkip });
    rowsPipeline.push({ $limit: dbNeeded + 1 });

    const countPipeline = bottleIdsArr
      ? [
          { $match: matchQuery },
          { $unwind: "$items" },
          { $match: { "items.bottleId": { $in: bottleIdsArr } } },
          { $count: "count" }
        ]
      : [
          { $match: matchQuery },
          { $unwind: "$items" },
          { $count: "count" }
        ];

    const [dbRowsRaw, countRes] = await Promise.all([
      dbNeeded > 0 ? ShrenoIncoming.aggregate(rowsPipeline) : Promise.resolve([]),
      ShrenoIncoming.aggregate(countPipeline)
    ]);

    const dbTotal = countRes[0]?.count || 0;
    const total = oldStockItems.length + dbTotal;
    const totalPages = Math.max(1, Math.ceil(total / parsedLimit));

    const dbHasMore = dbRowsRaw.length > dbNeeded;
    const dbRows = dbHasMore ? dbRowsRaw.slice(0, dbNeeded) : dbRowsRaw;

    if (dbRows.length > 0) {
      await ShrenoIncoming.populate(dbRows, [{ path: "items.itemType", select: "name" }]);
    }

    const mappedDbRows = dbRows.map(inc => {
      const item = inc.items || {};
      const isOldStockRow = Boolean(
        inc.isOpeningBalance ||
        inc.isOldStock ||
        /^\s*old\s*stock\s*$/i.test(String(inc.deliveryNumber || inc.challanNo || ""))
      );
      const resolved = resolveCached(item.plainBottle);
      return {
        _id: `${inc._id}_${item._id || inc.itemIndex}`,
        docId: inc._id,
        itemIndex: inc.itemIndex,
        date: isOldStockRow ? null : (inc.date || inc.createdAt),
        createdAt: isOldStockRow ? null : inc.createdAt,
        challanNo: inc.challanNo || "-",
        poNo: inc.poNo || "-",
        itemType: (item.itemType && item.itemType.name) || "-",
        configuration: item.configuration || "-",
        bottleId: resolved.bottleId,
        bottleName: resolved.bottleName,
        quantity: Number(item.quantity) || 0,
        totalQty: Number(item.quantity) || 0,
        isImported: Boolean(inc.isImported),
        isOldStock: isOldStockRow
      };
    });

    const items = [...fromOldStock, ...mappedDbRows];
    const hasMore = (oldStockSlice.length > parsedLimit) || dbHasMore || (dbNeeded === 0 && dbTotal > 0);
    const nextCursor = hasMore && items.length > 0 ? encodeRowCursor(items[items.length - 1]) : null;

    const data = {
      items,
      total,
      page: parsedPage,
      limit: parsedLimit,
      totalPages,
      nextCursor,
      hasMore,
      oldStockItems: (!cursor && parsedPage === 1) ? oldStockItems : []
    };

    if (includeTotals === "1") {
      const { processedItems } = await computeSummaryShrenoData({
        bottleId, fromDate, toDate, search, financialYear
      });
      data.totals = buildShrenoTotalsFromRows(processedItems, oldStockItems, total);
    }

    res.json({ success: true, data });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

function buildShrenoTotalsFromRows(processedItems, oldStockItems, recordCount) {
  let totalQty = 0;
  let oldStockTotal = 0;
  const bottleMap = new Map();
  for (const row of processedItems) {
    totalQty += Number(row.totalQty) || 0;
    if (!bottleMap.has(row.bottleId)) {
      bottleMap.set(row.bottleId, { name: row.bottleName, qty: 0 });
    }
    bottleMap.get(row.bottleId).qty += Number(row.totalQty) || 0;
  }
  for (const r of oldStockItems) {
    oldStockTotal += Number(r.totalQty) || 0;
  }
  totalQty += oldStockTotal;
  return {
    totalCount: recordCount,
    totalQty,
    recordCount,
    oldStockTotal,
    bottleCount: bottleMap.size,
    bottles: Array.from(bottleMap.entries()).map(([id, b]) => ({
      bottleId: id,
      bottleName: b.name,
      qty: b.qty
    }))
  };
}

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

    const searchLower = search && search.trim() ? search.trim().toLowerCase() : "";
    const isUnmatchedTarget = Boolean(bottleId && (String(bottleId).startsWith("unmatched_") || bottleId === "unspecified"));

    if (isUnmatchedTarget || searchLower) {
      const { allItems, processedItems, oldStockItems } = await computeSummaryIncomingData({
        companyId, bottleId, fromDate, toDate, search, financialYear
      });
      return res.json({
        success: true,
        data: buildIncomingTotalsFromRows(processedItems, oldStockItems, allItems.length)
      });
    }

    const { computeOldStockForBottles } = require("../utils/financialYear");
    const { fyRange, effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
    const masterData = await getBottleMasterData();
    const resolveCached = createBottleResolver(masterData);

    const billToIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;
    const matchQuery = { billToId: billToIdCondition, isDeleted: { $ne: true } };

    let targetBottlesForOldStock = [];
    let bottleIdsArr = null;
    if (bottleId && bottleId !== "all") {
      const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
      const connInfo = await getConnectedBottleInfo(companyId, bottleId);
      targetBottlesForOldStock = (connInfo && connInfo.bottles && connInfo.bottles.length > 0)
        ? connInfo.bottles
        : [bottleId];
      if (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0) {
        bottleIdsArr = [];
        for (const bId of connInfo.bottleIds) {
          if (mongoose.Types.ObjectId.isValid(bId)) {
            bottleIdsArr.push(new mongoose.Types.ObjectId(bId));
            bottleIdsArr.push(String(bId));
          } else {
            bottleIdsArr.push(bId);
          }
        }
        const nameSet = new Set((connInfo.bottleNames || []).map(n => String(n).trim().toLowerCase()));
        for (const sp of masterData.allBottleSpecs) {
          if (sp.bottleName && nameSet.has(sp.bottleName.trim().toLowerCase())) {
            bottleIdsArr.push(sp._id);
            bottleIdsArr.push(String(sp._id));
          }
        }
        matchQuery["items.bottleId"] = { $in: bottleIdsArr };
      }
    }

    const dateQuery = buildEffectiveDateQuery("documentDate", effectiveFrom, effectiveTo, allowNullDates);
    if (dateQuery) Object.assign(matchQuery, dateQuery);

    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const includeOldStock = Boolean(fyRange && !isFromAfterFyStart);

    const pipeline = [
      { $match: matchQuery },
      { $unwind: "$items" }
    ];
    if (bottleIdsArr) {
      pipeline.push({ $match: { "items.bottleId": { $in: bottleIdsArr } } });
    }
    pipeline.push({
      $group: {
        _id: { $ifNull: ["$items.bottleId", "$items.bottleName"] },
        qty: {
          $sum: {
            $cond: [
              { $ne: [{ $ifNull: ["$items.totalQty", 0] }, 0] },
              { $toDouble: "$items.totalQty" },
              { $multiply: [{ $toDouble: { $ifNull: ["$items.box", 0] } }, { $toDouble: { $ifNull: ["$items.qty", 0] } }] }
            ]
          }
        },
        boxes: { $sum: { $toDouble: { $ifNull: ["$items.box", 0] } } },
        count: { $sum: 1 }
      }
    });

    const [aggGroups, oldStockResults] = await Promise.all([
      Incoming.aggregate(pipeline),
      includeOldStock ? computeOldStockForBottles(companyId, targetBottlesForOldStock, fyRange.prevClosingDate) : Promise.resolve([])
    ]);

    let totalQty = 0;
    let totalBoxes = 0;
    let processedCount = 0;
    const bottleMap = new Map();

    for (const g of aggGroups) {
      const resolved = resolveCached(g._id);
      const q = Number(g.qty) || 0;
      const b = Number(g.boxes) || 0;
      totalQty += q;
      totalBoxes += b;
      processedCount += g.count || 0;
      if (!bottleMap.has(resolved.bottleId)) {
        bottleMap.set(resolved.bottleId, { name: resolved.bottleName, qty: 0, boxes: 0 });
      }
      const bData = bottleMap.get(resolved.bottleId);
      bData.qty += q;
      bData.boxes += b;
    }

    let oldStockTotal = 0;
    for (const r of oldStockResults) {
      oldStockTotal += Number(r.oldStock) || 0;
    }
    totalQty += oldStockTotal;
    const recordCount = processedCount + oldStockResults.length;

    res.json({
      success: true,
      data: {
        totalCount: recordCount,
        totalQty,
        totalBoxes,
        recordCount,
        oldStockTotal,
        bottleCount: bottleMap.size,
        bottles: Array.from(bottleMap.entries()).map(([id, b]) => ({
          bottleId: id,
          bottleName: b.name,
          qty: b.qty,
          boxes: b.boxes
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

    const searchLower = search && search.trim() ? search.trim().toLowerCase() : "";
    const isUnmatchedTarget = Boolean(bottleId && (String(bottleId).startsWith("unmatched_") || bottleId === "unspecified"));

    if (isUnmatchedTarget || searchLower) {
      const { allItems } = await computeSummaryDispatchData({
        companyId, bottleId, fromDate, toDate, search, financialYear
      });
      return res.json({ success: true, data: buildDispatchTotalsFromRows(allItems) });
    }

    const { effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
    const masterData = await getBottleMasterData();
    const resolveCached = createBottleResolver(masterData);

    const companyIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;
    const matchQuery = { companyId: companyIdCondition, isDeleted: { $ne: true } };

    let bottleIdsArr = null;
    let bottleNamesArr = null;
    if (bottleId && bottleId !== "all") {
      const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
      const connInfo = await getConnectedBottleInfo(companyId, bottleId);
      if (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0) {
        bottleIdsArr = [];
        for (const bId of connInfo.bottleIds) {
          if (mongoose.Types.ObjectId.isValid(bId)) {
            bottleIdsArr.push(new mongoose.Types.ObjectId(bId));
            bottleIdsArr.push(String(bId));
          } else {
            bottleIdsArr.push(bId);
          }
        }
        const nameSet = new Set((connInfo.bottleNames || []).map(n => String(n).trim().toLowerCase()));
        for (const sp of masterData.allBottleSpecs) {
          if (sp.bottleName && nameSet.has(sp.bottleName.trim().toLowerCase())) {
            bottleIdsArr.push(sp._id);
            bottleIdsArr.push(String(sp._id));
          }
        }
        bottleNamesArr = connInfo.bottleNames || [];
        matchQuery.$and = matchQuery.$and || [];
        matchQuery.$and.push({
          $or: [
            { "items.bottleId": { $in: bottleIdsArr } },
            { "items.productName": { $in: bottleNamesArr } },
            { plainBottleKeys: { $in: connInfo.normalizedNames || [] } }
          ]
        });
      }
    }

    const dateQuery = buildEffectiveDateQuery("dispatchDate", effectiveFrom, effectiveTo, allowNullDates);
    if (dateQuery) {
      matchQuery.$and = matchQuery.$and || [];
      matchQuery.$and.push(dateQuery);
    }

    const pipeline = [
      { $match: matchQuery },
      { $unwind: "$items" }
    ];
    if (bottleIdsArr) {
      pipeline.push({
        $match: {
          $or: [
            { "items.bottleId": { $in: bottleIdsArr } },
            ...(bottleNamesArr && bottleNamesArr.length > 0 ? [{ "items.productName": { $in: bottleNamesArr } }] : [])
          ]
        }
      });
    }
    pipeline.push({
      $group: {
        _id: { $ifNull: ["$items.bottleId", "$items.productName"] },
        qty: {
          $sum: {
            $cond: [
              { $ne: [{ $ifNull: ["$items.totalQty", 0] }, 0] },
              { $toDouble: "$items.totalQty" },
              { $multiply: [{ $toDouble: { $ifNull: ["$items.box", 0] } }, { $toDouble: { $ifNull: ["$items.qty", 0] } }] }
            ]
          }
        },
        boxes: { $sum: { $toDouble: { $ifNull: ["$items.box", 0] } } },
        count: { $sum: 1 }
      }
    });

    const aggGroups = await Dispatch.aggregate(pipeline);
    let totalQty = 0;
    let totalBoxes = 0;
    let recordCount = 0;
    const bottleMap = new Map();

    for (const g of aggGroups) {
      const resolved = resolveCached(g._id);
      const q = Number(g.qty) || 0;
      const b = Number(g.boxes) || 0;
      totalQty += q;
      totalBoxes += b;
      recordCount += g.count || 0;
      if (!bottleMap.has(resolved.bottleId)) {
        bottleMap.set(resolved.bottleId, { name: resolved.bottleName, qty: 0, boxes: 0 });
      }
      const bData = bottleMap.get(resolved.bottleId);
      bData.qty += q;
      bData.boxes += b;
    }

    res.json({
      success: true,
      data: {
        totalCount: recordCount,
        totalQty,
        totalBoxes,
        recordCount,
        bottleCount: bottleMap.size,
        bottles: Array.from(bottleMap.entries()).map(([id, b]) => ({
          bottleId: id,
          bottleName: b.name,
          qty: b.qty,
          boxes: b.boxes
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
    const searchLower = search && search.trim() ? search.trim().toLowerCase() : "";
    const isUnmatchedTarget = Boolean(bottleId && (String(bottleId).startsWith("unmatched_") || bottleId === "unspecified"));

    if (isUnmatchedTarget || searchLower) {
      const { allItems, oldStockItems, processedItems } = await computeSummaryShrenoData({
        bottleId, fromDate, toDate, search, financialYear
      });
      return res.json({
        success: true,
        data: buildShrenoTotalsFromRows(processedItems, oldStockItems, allItems.length)
      });
    }

    const { computeShrenoOldStockForBottles } = require("../utils/financialYear");
    const { fyRange, effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });
    const masterData = await getBottleMasterData();
    const resolveCached = createBottleResolver(masterData);

    const matchQuery = { isDeleted: { $ne: true }, isStockSupplier: { $ne: true } };
    const dateQuery = buildEffectiveDateQuery("date", effectiveFrom, effectiveTo, allowNullDates);
    if (dateQuery) Object.assign(matchQuery, dateQuery);

    let bottleIdsArr = null;
    let targetBottlesForOldStock = [];
    if (bottleId && bottleId !== "all") {
      const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
      const connInfo = await getConnectedBottleInfo(SHRENO_COMPANY_ID, bottleId);
      targetBottlesForOldStock = (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0)
        ? connInfo.bottleIds
        : [bottleId];
      if (connInfo && connInfo.bottleIds && connInfo.bottleIds.length > 0) {
        bottleIdsArr = [];
        for (const bId of connInfo.bottleIds) {
          if (mongoose.Types.ObjectId.isValid(bId)) {
            bottleIdsArr.push(new mongoose.Types.ObjectId(bId));
            bottleIdsArr.push(String(bId));
          } else {
            bottleIdsArr.push(bId);
          }
        }
        const nameSet = new Set((connInfo.bottleNames || []).map(n => String(n).trim().toLowerCase()));
        for (const sp of masterData.allBottleSpecs) {
          if (sp.bottleName && nameSet.has(sp.bottleName.trim().toLowerCase())) {
            bottleIdsArr.push(sp._id);
            bottleIdsArr.push(String(sp._id));
          }
        }
        matchQuery["items.plainBottle"] = { $in: bottleIdsArr };
      }
    }

    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const includeOldStock = Boolean(fyRange && !isFromAfterFyStart);

    const pipeline = [
      { $match: matchQuery },
      { $unwind: "$items" }
    ];
    if (bottleIdsArr) {
      pipeline.push({ $match: { "items.plainBottle": { $in: bottleIdsArr } } });
    }
    pipeline.push({
      $group: {
        _id: "$items.plainBottle",
        qty: { $sum: { $toDouble: { $ifNull: ["$items.quantity", 0] } } },
        count: { $sum: 1 }
      }
    });

    const [aggGroups, oldStockResults] = await Promise.all([
      ShrenoIncoming.aggregate(pipeline),
      includeOldStock ? computeShrenoOldStockForBottles(targetBottlesForOldStock, fyRange.prevClosingDate) : Promise.resolve([])
    ]);

    let totalQty = 0;
    let processedCount = 0;
    const bottleMap = new Map();

    for (const g of aggGroups) {
      const resolved = resolveCached(g._id);
      const q = Number(g.qty) || 0;
      totalQty += q;
      processedCount += g.count || 0;
      if (!bottleMap.has(resolved.bottleId)) {
        bottleMap.set(resolved.bottleId, { name: resolved.bottleName, qty: 0 });
      }
      bottleMap.get(resolved.bottleId).qty += q;
    }

    let oldStockTotal = 0;
    for (const r of oldStockResults) {
      oldStockTotal += Number(r.oldStock) || 0;
    }
    totalQty += oldStockTotal;
    const recordCount = processedCount + oldStockResults.length;

    res.json({
      success: true,
      data: {
        totalCount: recordCount,
        recordCount,
        totalQty,
        oldStockTotal,
        bottleCount: bottleMap.size,
        bottles: Array.from(bottleMap.entries()).map(([id, b]) => ({
          bottleId: id,
          bottleName: b.name,
          qty: b.qty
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
    const masterData = await getBottleMasterData();
    const resolveCached = createBottleResolver(masterData);

    const companyIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;

    const BottleConnection = require("../models/BottleConnection");

    const [incomingRefs, dispatchRefs, shrenoRefs, bottleSpecs, activeConnections] = await Promise.all([
      Incoming.aggregate([
        { $match: { billToId: companyIdCondition, isDeleted: { $ne: true } } },
        { $unwind: "$items" },
        {
          $group: {
            _id: { $ifNull: ["$items.bottleId", "$items.bottleName"] },
            latestDate: { $max: { $ifNull: ["$documentDate", { $ifNull: ["$date", "$createdAt"] }] } }
          }
        }
      ]),
      Dispatch.aggregate([
        { $match: { companyId: companyIdCondition, isDeleted: { $ne: true } } },
        { $unwind: "$items" },
        {
          $group: {
            _id: { $ifNull: ["$items.bottleId", "$items.productName"] },
            latestDate: { $max: { $ifNull: ["$dispatchDate", "$createdAt"] } }
          }
        }
      ]),
      isShreno
        ? ShrenoIncoming.aggregate([
            { $match: { isDeleted: { $ne: true } } },
            { $unwind: "$items" },
            {
              $group: {
                _id: "$items.plainBottle",
                latestDate: { $max: { $ifNull: ["$date", "$createdAt"] } }
              }
            }
          ])
        : Promise.resolve([]),
      BottleSpec.find({ companyId: companyId, isDeleted: { $ne: true } })
        .select("plainBottle bottleName updatedAt createdAt")
        .lean()
        .catch(() => []),
      BottleConnection.find({ isDeleted: false })
        .populate("bottles", "plainBottleName bottleName bottlePerBox boxWeight bottleNames")
        .lean()
    ]);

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

    for (const r of incomingRefs) recordBottleUsage(resolveCached(r._id), r.latestDate);
    for (const r of dispatchRefs) recordBottleUsage(resolveCached(r._id), r.latestDate);
    for (const r of shrenoRefs) recordBottleUsage(resolveCached(r._id), r.latestDate);
    for (const spec of bottleSpecs) {
      const ref = spec.plainBottle || spec.bottleName;
      if (ref) recordBottleUsage(resolveCached(ref), spec.updatedAt || spec.createdAt);
    }

    const allRecordedBottles = Array.from(companyBottleMap.values());
    const rawBottles = allRecordedBottles.filter(b => !b.isUnmatched);
    const unmatchedBottles = allRecordedBottles.filter(b => b.isUnmatched);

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

    for (const ub of unmatchedBottles) {
      finalBottles.push({
        ...ub,
        searchNames: [ub.bottleName, ub.plainBottleName].filter(Boolean)
      });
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
    const { companyId, fromDate, toDate, search, financialYear } = req.query;
    if (!companyId) {
      return res.status(400).json({ success: false, message: "companyId parameter is required" });
    }

    const company = await Company.findById(companyId).lean();
    const isShreno = isShrenoCompany(companyId, company);
    const masterData = await getBottleMasterData();
    const resolveCached = createBottleResolver(masterData);
    const { effectiveFrom, effectiveTo, allowNullDates } = resolveFyDateWindow({ financialYear, fromDate, toDate });

    const companyIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;

    // Prepare date query filters (consistent with bottle view FY & date rules)
    const incomingQuery = { billToId: companyIdCondition, isDeleted: { $ne: true } };
    const dispatchQuery = { companyId: companyIdCondition, isDeleted: { $ne: true } };
    const shrenoQuery = { isDeleted: { $ne: true } };

    const incDateFilter = buildEffectiveDateQuery('documentDate', effectiveFrom, effectiveTo, allowNullDates);
    const dispDateFilter = buildEffectiveDateQuery('dispatchDate', effectiveFrom, effectiveTo, allowNullDates);
    const shrenoDateFilter = buildEffectiveDateQuery('date', effectiveFrom, effectiveTo, allowNullDates);
    if (incDateFilter) Object.assign(incomingQuery, incDateFilter);
    if (dispDateFilter) Object.assign(dispatchQuery, dispDateFilter);
    if (shrenoDateFilter) Object.assign(shrenoQuery, shrenoDateFilter);

    const BottleConnection = require("../models/BottleConnection");

    // Run MongoDB aggregations + BottleConnection in parallel
    const [incomingAgg, dispatchAgg, shrenoAgg, activeConns] = await Promise.all([
      Incoming.aggregate([
        { $match: incomingQuery },
        { $unwind: "$items" },
        {
          $group: {
            _id: { $ifNull: ["$items.bottleId", "$items.bottleName"] },
            qty: {
              $sum: {
                $cond: [
                  { $ne: [{ $ifNull: ["$items.totalQty", 0] }, 0] },
                  { $toDouble: "$items.totalQty" },
                  { $multiply: [{ $toDouble: { $ifNull: ["$items.box", 0] } }, { $toDouble: { $ifNull: ["$items.qty", 0] } }] }
                ]
              }
            },
            boxes: { $sum: { $toDouble: { $ifNull: ["$items.box", 0] } } },
            count: { $sum: 1 }
          }
        }
      ]),
      Dispatch.aggregate([
        { $match: dispatchQuery },
        { $unwind: "$items" },
        {
          $group: {
            _id: { $ifNull: ["$items.bottleId", "$items.productName"] },
            qty: {
              $sum: {
                $cond: [
                  { $ne: [{ $ifNull: ["$items.totalQty", 0] }, 0] },
                  { $toDouble: "$items.totalQty" },
                  { $multiply: [{ $toDouble: { $ifNull: ["$items.box", 0] } }, { $toDouble: { $ifNull: ["$items.qty", 0] } }] }
                ]
              }
            },
            boxes: { $sum: { $toDouble: { $ifNull: ["$items.box", 0] } } },
            count: { $sum: 1 }
          }
        }
      ]),
      isShreno
        ? ShrenoIncoming.aggregate([
            { $match: shrenoQuery },
            { $unwind: "$items" },
            {
              $group: {
                _id: "$items.plainBottle",
                qty: { $sum: { $toDouble: { $ifNull: ["$items.quantity", 0] } } },
                count: { $sum: 1 }
              }
            }
          ])
        : Promise.resolve([]),
      BottleConnection.find({ isDeleted: false })
        .populate("bottles", "plainBottleName bottleName bottlePerBox boxWeight bottleNames")
        .lean()
    ]);

    // Map: bottleId -> aggregated row
    const bottleRows = new Map();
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
    for (const g of incomingAgg) {
      const resolved = resolveCached(g._id);
      const row = getOrCreateRow(resolved);
      row.incomingTotal += Number(g.qty) || 0;
      row.incomingBoxes += Number(g.boxes) || 0;
      row.incomingCount += g.count || 0;
      row.modulesPresent.add("incoming");
    }

    // 2. Aggregate Dispatch
    for (const g of dispatchAgg) {
      const resolved = resolveCached(g._id);
      const row = getOrCreateRow(resolved);
      row.dispatchTotal += Number(g.qty) || 0;
      row.dispatchBoxes += Number(g.boxes) || 0;
      row.dispatchCount += g.count || 0;
      row.modulesPresent.add("dispatch");
    }

    // 3. Aggregate SHRENO Incoming
    if (isShreno) {
      for (const g of shrenoAgg) {
        const resolved = resolveCached(g._id);
        const row = getOrCreateRow(resolved);
        row.shrenoIncomingTotal += Number(g.qty) || 0;
        row.shrenoCount += g.count || 0;
        row.modulesPresent.add("shrenoIncoming");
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
    const { allBottlePerBoxes, idMap, specIdMap } = await getBottleMasterData();

    const companyIdCondition = mongoose.Types.ObjectId.isValid(companyId)
      ? { $in: [new mongoose.Types.ObjectId(companyId), String(companyId)] }
      : companyId;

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
      const isOldStockRow = Boolean(
        inc.isOldStock ||
        inc.isOpeningBalance ||
        /^\s*old\s*stock\s*$/i.test(String(inc.deliveryNumber || inc.challanNo || ''))
      );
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
            date: isOldStockRow ? null : docDate,
            challanNo: inc.deliveryNumber || "-",
            poNo: inc.poNo || "-",
            poDate: inc.poDate || null,
            poOrderQty: inc.poOrderQty || null,
            box,
            qty,
            totalQty,
            isImported: Boolean(inc.isImported),
            isOldStock: isOldStockRow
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
        const isOldStockRow = Boolean(
          inc.isOldStock ||
          inc.isOpeningBalance ||
          /^\s*old\s*stock\s*$/i.test(String(inc.challanNo || inc.deliveryNumber || ''))
        );
        for (const item of inc.items || []) {
          if (matchesTargetBottle(item.plainBottle)) {
            const quantity = Number(item.quantity) || 0;
            shrenoTotalQty += quantity;

            allShrenoRows.push({
              _id: `${inc._id}_${item._id || allShrenoRows.length}`,
              docId: inc._id,
              date: isOldStockRow ? null : docDate,
              challanNo: inc.challanNo || "-",
              poNo: inc.poNo || "-",
              poDate: inc.poDate || null,
              itemType: (item.itemType && item.itemType.name) || "-",
              configuration: item.configuration || "-",
              quantity,
              isImported: Boolean(inc.isImported),
              isOldStock: isOldStockRow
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

    const BottleConnection = require("../models/BottleConnection");
    const connectionId = String(bottleId).startsWith("conn_")
      ? String(bottleId).slice(5)
      : bottleId;

    if (mongoose.Types.ObjectId.isValid(connectionId)) {
      const connection = await BottleConnection.findOne({
        _id: connectionId,
        isDeleted: false
      }).populate("bottles", "plainBottleName bottleName bottlePerBox bottleNames").lean();

      if (connection) {
        const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
          ? new mongoose.Types.ObjectId(companyId)
          : null;
        if (!companyObjectId) {
          return res.status(200).json({
            success: true,
            data: {
              isConnection: true,
              totalAvailable: 0,
              availableBoxes: 0,
              bottles: [],
              bottleId,
              companyId
            }
          });
        }

        const asOfDate = toDate ? new Date(toDate) : null;
        if (toDate && Number.isNaN(asOfDate.getTime())) {
          return res.status(400).json({ success: false, message: "toDate must be a valid date." });
        }

        const members = (connection.bottles || []).filter(bottle => bottle && !bottle.isDeleted);
        const memberStocks = await Promise.all(members.map(async (bottle) => {
          const stock = await computeLivePlainStock(
            bottle._id,
            companyObjectId,
            asOfDate,
            null,
            null,
            { singleBottleOnly: true }
          );
          const totalAvailable = Number(stock?.available ?? stock?.plainStock ?? stock) || 0;
          const bottlePerBox = Number(bottle.bottlePerBox);
          const availableBoxes = Number.isFinite(bottlePerBox) && bottlePerBox > 0
            ? Math.max(0, Math.floor(totalAvailable / bottlePerBox))
            : 0;

          return {
            bottleId: bottle._id.toString(),
            bottleName: bottle.plainBottleName || bottle.bottleName || "Unnamed Bottle",
            totalAvailable,
            availableBoxes
          };
        }));

        const totalAvailable = memberStocks.reduce((sum, bottle) => sum + bottle.totalAvailable, 0);
        const availableBoxes = memberStocks.reduce((sum, bottle) => sum + bottle.availableBoxes, 0);

        return res.status(200).json({
          success: true,
          data: {
            isConnection: true,
            connectionId: connection._id.toString(),
            connectionName: connection.name || memberStocks.map(bottle => bottle.bottleName).join(" + "),
            totalAvailable,
            availableBoxes,
            bottles: memberStocks,
            bottleId,
            companyId
          }
        });
      }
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
      companyId: companyObjectId,
      bottleName: { $in: bottleRegexes }
    }).select("planDate").lean();
    const asOfDate = toDate ? new Date(toDate) : null;
    if (toDate && Number.isNaN(asOfDate.getTime())) {
      return res.status(400).json({ success: false, message: "toDate must be a valid date." });
    }
    const stockCompanyId = companyObjectId;
    const stock = await computeLivePlainStock(
      bp._id,
      stockCompanyId,
      asOfDate,
      null,
      null,
      { singleBottleOnly: true }
    );
    const totalAvailable = Number(stock?.available ?? stock?.plainStock ?? stock) || 0;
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

async function computeLiveStockForBottles(companyId, bottleIds, asOfDate) {
  const stockResults = await Promise.all(
    bottleIds.map((id) =>
      computeLivePlainStock(id, companyId, asOfDate, null, null, { singleBottleOnly: true })
    )
  );
  return stockResults.reduce(
    (total, stock) => total + (Number(stock?.available ?? stock?.plainStock ?? stock) || 0),
    0
  );
}

/**
 * Compute live totalIncoming, totalDispatch, and readyToDispatch for a company & bottle group.
 */
async function computeLiveSummaryMovements(companyId, targetBottleIds, financialYear, targetBottleNames = []) {
  if (!targetBottleIds || targetBottleIds.length === 0) {
    return { totalIncoming: 0, totalDispatch: 0, readyToDispatch: 0 };
  }
  const Dispatch = require("../models/Dispatch");
  const ReadyToDispatch = require("../models/ReadyToDispatch");
  const { normalizeBottleName } = require("../utils/computePlainBottleKeys");
  const bottleNames = [...new Set((targetBottleNames || []).filter(Boolean).map(String))];
  const normalizedBottleNames = new Set(bottleNames.map(normalizeBottleName));
  const bottleNameRegexes = bottleNames.map(name =>
    new RegExp(`^${String(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i")
  );
  const matchingSpecs = bottleNameRegexes.length > 0
    ? await BottleSpec.find({ bottleName: { $in: bottleNameRegexes }, isDeleted: { $ne: true } }).select("_id").lean()
    : [];
  const targetBottleRefIds = [...targetBottleIds, ...matchingSpecs.map((spec) => spec._id)];
  const targetBottleIdSet = new Set(targetBottleRefIds.map((id) => String(id?._id || id)));
  const fyFilter = {};
  if (financialYear && /^\d{4}-\d{4}$/.test(financialYear)) {
    const [startY, endY] = financialYear.split("-").map(Number);
    fyFilter.$gte = new Date(Date.UTC(startY, 3, 1, 0, 0, 0, 0));
    fyFilter.$lte = new Date(Date.UTC(endY, 2, 31, 23, 59, 59, 999));
  }
  const incMatch = { billToId: companyId, isDeleted: { $ne: true }, "items.bottleId": { $in: targetBottleRefIds } };
  if (Object.keys(fyFilter).length) incMatch.documentDate = fyFilter;
  const dispatchBottleConditions = [{ "items.bottleId": { $in: targetBottleRefIds } }];
  if (bottleNameRegexes.length > 0) {
    dispatchBottleConditions.push({ "items.productName": { $in: bottleNameRegexes } });
  }
  if (normalizedBottleNames.size > 0) {
    dispatchBottleConditions.push({ plainBottleKeys: { $in: [...normalizedBottleNames] } });
  }
  const dispMatch = {
    isDeleted: { $ne: true },
    $and: [
      { $or: [{ companyId }, { billToId: companyId }] },
      { $or: dispatchBottleConditions },
    ],
  };
  if (Object.keys(fyFilter).length) dispMatch.dispatchDate = fyFilter;
  const rtdMatch = { companyId, isDeleted: { $ne: true }, bottleId: { $in: targetBottleIds } };
  if (Object.keys(fyFilter).length) rtdMatch.date = fyFilter;

  const [incDocs, dispDocs, rtdDocs] = await Promise.all([
    Incoming.find(incMatch).select("items").lean(),
    Dispatch.find(dispMatch).select("items").lean(),
    ReadyToDispatch.find(rtdMatch).select("totalQty qty").lean(),
  ]);
  const totalIncoming = incDocs.reduce(
    (s, d) =>
      s +
      (d.items || [])
        .filter((it) => {
          const itemBottleId = it.bottleId?._id || it.bottleId;
          return itemBottleId && targetBottleIdSet.has(String(itemBottleId));
        })
        .reduce((a, it) => a + (Number(it.totalQty) || (Number(it.qty) * Number(it.box || 1)) || 0), 0),
    0
  );
  const totalDispatch = dispDocs.reduce((sum, doc) => {
    const matchedItems = (doc.items || []).filter((item) => {
      const itemBottleId = item.bottleId?._id || item.bottleId;
      if (itemBottleId && targetBottleIdSet.has(String(itemBottleId))) return true;
      const itemBottleName = item.plainBottleName || item.bottleName || item.productName || "";
      return normalizedBottleNames.has(normalizeBottleName(itemBottleName));
    });
    return sum + matchedItems.reduce(
      (itemSum, item) => itemSum + (Number(item.totalQty) || (Number(item.qty) * Number(item.box || 1)) || 0),
      0
    );
  }, 0);
  const readyToDispatch = rtdDocs.reduce(
    (s, d) => s + (Number(d.totalQty) || Number(d.qty) || 0),
    0
  );
  return { totalIncoming, totalDispatch, readyToDispatch };
}

/**
 * Compute manual SummaryStockEntry rejections and plan rejections (Lacquer -> Plain, Printing -> Process).
 */
async function computeLiveRejections(companyId, targetBottleIds, targetNames, financialYear, afterDate = null) {
  if (!targetBottleIds || targetBottleIds.length === 0) {
    return {
      manualPlainRejection: 0,
      lacquerPlanRejection: 0,
      manualProcessRejection: 0,
      printingPlanRejection: 0,
    };
  }
  const SummaryStockEntry = require("../models/SummaryStockEntry");
  const LacquerPlan = require("../models/LacquerPlan");
  const PrintingPlan = require("../models/PrintingPlan");
  const {
    getStockRejectionQtyForCompany,
    getPrintingReadyRejectionAllocations,
  } = require("../utils/stockRecompute");

  const { getFinancialYearRange } = require("../utils/financialYear");
  const fyRange = getFinancialYearRange(financialYear);
  const endOfSnapshot = afterDate ? new Date(afterDate) : null;
  if (endOfSnapshot) endOfSnapshot.setUTCHours(23, 59, 59, 999);
  const rejectionDateFilter = {};
  if (endOfSnapshot) rejectionDateFilter.$gt = endOfSnapshot;
  if (fyRange) rejectionDateFilter.$lte = fyRange.endDate;
  const rejectionDateRange = Object.keys(rejectionDateFilter).length ? rejectionDateFilter : null;

  const entryMatch = {
    companyId,
    bottleId: { $in: targetBottleIds },
    isDeleted: { $ne: true },
    type: { $in: ["plain_rejection", "process_rejection"] },
  };
  if (fyRange) {
    entryMatch.date = { $gte: fyRange.startDate, $lte: fyRange.endDate };
  }

  const lacquerMatch = {
    isDeleted: { $ne: true },
    $or: [
      { companyId },
      { canonicalCompanyId: companyId },
      { stockSources: companyId },
      { "stockAllocation.companyId": companyId },
    ],
  };
  if (rejectionDateRange) lacquerMatch.planDate = rejectionDateRange;

  const printingMatch = {
    isDeleted: { $ne: true },
    $or: [
      { companyId },
      { canonicalCompanyId: companyId },
      { stockSources: companyId },
      { "stockAllocation.companyId": companyId },
    ],
  };
  if (rejectionDateRange) printingMatch.planDate = rejectionDateRange;

  const [entries, lacquerPlans, printingPlans] = await Promise.all([
    SummaryStockEntry.find(entryMatch).select("type qty").lean(),
    LacquerPlan.find(lacquerMatch).select("companyId canonicalCompanyId plainBottleId bottleId plainBottleName plainBottle bottleName boxQty stockAllocation qtyEntries").lean(),
    PrintingPlan.find(printingMatch).select("companyId canonicalCompanyId plainBottleId bottleId plainBottleName plainBottle bottleName boxQty coatingShade stockAllocation qtyEntries").lean(),
  ]);

  let manualPlainRejection = 0;
  let manualProcessRejection = 0;
  for (const e of entries) {
    if (e.type === "plain_rejection") manualPlainRejection += Number(e.qty) || 0;
    else if (e.type === "process_rejection") manualProcessRejection += Number(e.qty) || 0;
  }

  const bottleRef = {
    _id: targetBottleIds[0],
    bottleNames: targetNames || [],
  };

  let lacquerPlanRejection = 0;
  for (const plan of lacquerPlans) {
    lacquerPlanRejection += getStockRejectionQtyForCompany(plan, companyId, bottleRef);
  }

  let printingPlanRejection = 0;
  const companyIdStr = String(companyId);
  const targetIdSet = new Set(targetBottleIds.map((id) => String(id)));
  for (const plan of printingPlans) {
    const allocs = getPrintingReadyRejectionAllocations(plan);
    for (const a of allocs) {
      if (String(a.companyId) !== companyIdStr) continue;
      if (a.bottleId && !targetIdSet.has(String(a.bottleId))) continue;
      printingPlanRejection += Number(a.qty) || 0;
    }
  }

  return {
    manualPlainRejection,
    lacquerPlanRejection,
    manualProcessRejection,
    printingPlanRejection,
  };
}

/**
 * GET /api/summary/company/:companyId/bottle/:bottleId/stock-positions
 * Get stock positions for a specific bottle
 */
exports.getBottleStockPositions = async (req, res) => {
  try {
    const { companyId, bottleId } = req.params;
    const { financialYear, toDate } = req.query;

    if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
      return res.status(400).json({ success: false, message: "Invalid companyId" });
    }

    const company = await Company.findById(companyId).lean();
    if (!company) {
      return res.status(404).json({ success: false, message: "Company not found" });
    }
    const stockAsOfDate = toDate ? new Date(toDate) : null;
    if (toDate && Number.isNaN(stockAsOfDate.getTime())) {
      return res.status(400).json({ success: false, message: "toDate must be a valid date." });
    }
    const { getFinancialYearRange } = require("../utils/financialYear");
    const selectedFYRange = getFinancialYearRange(financialYear);

    // 1. Resolve connected bottles if any
    const BottleConnection = require("../models/BottleConnection");
    const bottleRefId = String(bottleId).replace(/^conn_/, "");
    let connection = null;
    if (mongoose.Types.ObjectId.isValid(bottleRefId)) {
      connection = await BottleConnection.findOne({
        _id: bottleRefId,
        isDeleted: { $ne: true },
      }).populate("bottles").lean();
      if (!connection) {
        connection = await BottleConnection.findOne({
          bottles: new mongoose.Types.ObjectId(bottleRefId),
          isDeleted: { $ne: true },
        }).populate("bottles").lean();
      }
    }
    const connectedMembers = (connection?.bottles || []).filter((bottle) => bottle && !bottle.isDeleted);
    const selectedBottle = connectedMembers.find((bottle) => String(bottle._id) === bottleRefId);
    const isConnectionSelection = Boolean(
      connectedMembers.length > 1 && (String(bottleId).startsWith("conn_") || !selectedBottle)
    );
    const selectedBottleMembers = isConnectionSelection
      ? connectedMembers
      : (selectedBottle ? [selectedBottle] : []);
    const targetBottleIds = selectedBottleMembers.length > 0
      ? selectedBottleMembers.map((bottle) => bottle._id)
      : (mongoose.Types.ObjectId.isValid(bottleRefId) ? [new mongoose.Types.ObjectId(bottleRefId)] : []);
    const targetBottleNames = Array.from(new Set(selectedBottleMembers.flatMap((bottle) => [
      bottle.plainBottleName,
      bottle.bottleName,
      ...(bottle.bottleNames || [])
    ].filter(Boolean))));

    // 2. Check for active OpeningStock for this bottle or connected group (include BottleSpec IDs for legacy rows)
    const OpeningStock = require("../models/OpeningStock");
    let activeOpenings = [];
    if (targetBottleIds.length > 0) {
      const matchingSpecs = targetBottleNames.length > 0
        ? await BottleSpec.find({ bottleName: { $in: targetBottleNames }, isDeleted: { $ne: true } }).select('_id').lean()
        : [];
      const lookupIds = [...targetBottleIds, ...matchingSpecs.map(s => s._id)];
      activeOpenings = await OpeningStock.find({
        company: companyId,
        bottleId: { $in: lookupIds },
        isActive: true
      }).lean();
    }

    if (activeOpenings.length > 0) {
      // Show imported values for all selected bottle lines.
      let totalIncoming = 0;
      let totalDispatch = 0;
      let coated = 0;
      let readyToDispatch = 0;
      let pendingOrders = 0;
      let shayonaUse = 0;
      let sample = 0;
      let plainRejectionBroken = 0;
      let processRejectionBroken = 0;
      let latestAsOf = null;

      for (const op of activeOpenings) {
        const sn = op.snapshot || {};
        totalIncoming += Number(sn.totalIncoming || 0);
        totalDispatch += Number(sn.totalDispatch || 0);
        coated += Number(sn.coated || 0);
        readyToDispatch += Number(sn.readyToDispatch || 0);
        pendingOrders += Number(sn.pendingOrders || sn.pendingOrder || 0);
        shayonaUse += Number(sn.shayonaUse || 0);
        sample += Number(sn.sample || 0);
        plainRejectionBroken += Number(sn.plainRejectionBroken || sn.plainRejection || 0);
        processRejectionBroken += Number(sn.processRejectionBroken || sn.processRejection || 0);
        if (!latestAsOf || (op.asOfDate && new Date(op.asOfDate) > new Date(latestAsOf))) {
          latestAsOf = op.asOfDate;
        }
      }

      const liveQty = await computeLiveStockForBottles(companyId, targetBottleIds, stockAsOfDate);

      if (totalIncoming === 0 || totalDispatch === 0 || readyToDispatch === 0 || financialYear) {
        const liveMovements = await computeLiveSummaryMovements(
          companyId,
          targetBottleIds,
          financialYear,
          targetBottleNames
        );
        if (totalIncoming === 0 || financialYear) totalIncoming = liveMovements.totalIncoming;
        if (totalDispatch === 0 || financialYear) totalDispatch = liveMovements.totalDispatch;
        if (readyToDispatch === 0 || financialYear) readyToDispatch = liveMovements.readyToDispatch;
      }

      const shayonaUseMatch = {
          sourceCompanyId: companyId,
          bottleId: { $in: targetBottleIds },
          isDeleted: { $ne: true },
          status: "active",
      };
      const endOfSnapshot = latestAsOf ? new Date(latestAsOf) : null;
      if (endOfSnapshot) endOfSnapshot.setUTCHours(23, 59, 59, 999);
      const shayonaUseDateRange = {};
      if (endOfSnapshot) shayonaUseDateRange.$gt = endOfSnapshot;
      if (selectedFYRange) shayonaUseDateRange.$lte = selectedFYRange.endDate;
      if (Object.keys(shayonaUseDateRange).length) shayonaUseMatch.date = shayonaUseDateRange;
      const [shayonaUseDocs, liveRejections] = await Promise.all([
        require("../models/ShayonaUse").find(shayonaUseMatch).select("qty").lean(),
        computeLiveRejections(companyId, targetBottleIds, targetBottleNames, financialYear, latestAsOf),
      ]);
      const dynamicShayonaUse = shayonaUseDocs.reduce((sum, d) => sum + (Number(d.qty) || 0), 0);
      shayonaUse += dynamicShayonaUse;

      const snapshotPlainRej = plainRejectionBroken;
      const snapshotProcessRej = processRejectionBroken;
      plainRejectionBroken += liveRejections.manualPlainRejection + liveRejections.lacquerPlanRejection;
      processRejectionBroken += liveRejections.manualProcessRejection + liveRejections.printingPlanRejection;

      const asOfFormatted = latestAsOf ? new Date(latestAsOf).toISOString().split('T')[0] : null;

      return res.status(200).json({
        success: true,
        data: {
          companyId,
          bottleId,
          asOfDate: asOfFormatted,
          hasImportedSnapshot: true,
          stock_positions: {
            totalIncoming,
            totalDispatch,
            coated,
            readyToDispatch,
            pendingOrders,
            shayonaUse,
            plainBottleAvailable: liveQty,
            sample,
            plainRejectionBroken,
            processRejectionBroken
          },
          stock_positions_breakdown: {
            plainRejectionBroken: {
              snapshot: snapshotPlainRej,
              manual: liveRejections.manualPlainRejection,
              fromPlans: liveRejections.lacquerPlanRejection,
            },
            processRejectionBroken: {
              snapshot: snapshotProcessRej,
              manual: liveRejections.manualProcessRejection,
              fromPlans: liveRejections.printingPlanRejection,
            },
          }
        }
      });
    }

    // Bottles without an import: live stock from shared function (non-imported incoming - consumption)
    const shayonaUseMatch = {
      sourceCompanyId: companyId,
      bottleId: { $in: targetBottleIds },
      isDeleted: { $ne: true },
      status: "active",
    };
    if (selectedFYRange) shayonaUseMatch.date = { $lte: selectedFYRange.endDate };
    const [liveQty, liveMovements, shayonaUseDocs, liveRejections] = await Promise.all([
      computeLiveStockForBottles(companyId, targetBottleIds, stockAsOfDate),
      computeLiveSummaryMovements(companyId, targetBottleIds, financialYear, targetBottleNames),
      require("../models/ShayonaUse").find(shayonaUseMatch).select("qty").lean(),
      computeLiveRejections(companyId, targetBottleIds, targetBottleNames, financialYear),
    ]);
    const dynamicShayonaUse = shayonaUseDocs.reduce((sum, d) => sum + (Number(d.qty) || 0), 0);

    const savedPos = company.bottle_stock_positions?.[bottleId] || {};
    const savedPlainRej = savedPos.plainRejectionBroken || 0;
    const savedProcessRej = savedPos.processRejectionBroken || 0;
    const bottleStockPos = {
      totalIncoming: (!financialYear && savedPos.totalIncoming) ? savedPos.totalIncoming : liveMovements.totalIncoming,
      totalDispatch: (!financialYear && savedPos.totalDispatch) ? savedPos.totalDispatch : liveMovements.totalDispatch,
      coated: savedPos.coated || 0,
      readyToDispatch: (!financialYear && savedPos.readyToDispatch) ? savedPos.readyToDispatch : liveMovements.readyToDispatch,
      pendingOrders: savedPos.pendingOrders || 0,
      shayonaUse: (savedPos.shayonaUse || 0) + dynamicShayonaUse,
      plainBottleAvailable: liveQty,
      sample: savedPos.sample || 0,
      plainRejectionBroken: savedPlainRej + liveRejections.manualPlainRejection + liveRejections.lacquerPlanRejection,
      processRejectionBroken: savedProcessRej + liveRejections.manualProcessRejection + liveRejections.printingPlanRejection
    };

    res.status(200).json({
      success: true,
      data: {
        companyId,
        bottleId,
        asOfDate: null,
        hasImportedSnapshot: false,
        stock_positions: bottleStockPos,
        stock_positions_breakdown: {
          plainRejectionBroken: {
            snapshot: savedPlainRej,
            manual: liveRejections.manualPlainRejection,
            fromPlans: liveRejections.lacquerPlanRejection,
          },
          processRejectionBroken: {
            snapshot: savedProcessRej,
            manual: liveRejections.manualProcessRejection,
            fromPlans: liveRejections.printingPlanRejection,
          },
        }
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
    const { totalIncoming, totalDispatch, coated, readyToDispatch, pendingOrders, shayonaUse, plainBottleAvailable, sample, plainRejectionBroken, processRejectionBroken } = req.body;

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
      totalIncoming: totalIncoming !== undefined ? Number(totalIncoming) : (currentPos.totalIncoming || 0),
      totalDispatch: totalDispatch !== undefined ? Number(totalDispatch) : (currentPos.totalDispatch || 0),
      coated: coated !== undefined ? Number(coated) : (currentPos.coated || 0),
      readyToDispatch: readyToDispatch !== undefined ? Number(readyToDispatch) : (currentPos.readyToDispatch || 0),
      pendingOrders: pendingOrders !== undefined ? Number(pendingOrders) : (currentPos.pendingOrders || 0),
      shayonaUse: shayonaUse !== undefined ? Number(shayonaUse) : (currentPos.shayonaUse || 0),
      plainBottleAvailable: plainBottleAvailable !== undefined ? Number(plainBottleAvailable) : (currentPos.plainBottleAvailable || 0),
      sample: sample !== undefined ? Number(sample) : (currentPos.sample || 0),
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
