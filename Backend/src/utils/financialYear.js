/**
 * financialYear.js
 * Unified Indian Financial Year (1 April - 31 March) helper and OLD STOCK calculator.
 */

const mongoose = require('mongoose');

/**
 * Get current date, allowing injectable test date in isolated test environments.
 * In production, process.env.TEST_CURRENT_DATE is unset and new Date() is used.
 */
function getNow() {
  if (process.env.TEST_CURRENT_DATE) {
    const d = new Date(process.env.TEST_CURRENT_DATE);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

/**
 * Get the Financial Year start year (e.g. 2026 for FY 2026-2027) for current date in IST.
 */
function getCurrentFinancialYearStart() {
  const now = getNow();
  const istTime = now.getTime() + (5.5 * 60 * 60 * 1000);
  const istDate = new Date(istTime);
  const year = istDate.getUTCFullYear();
  const month = istDate.getUTCMonth(); // 0 = Jan, 3 = Apr
  return month >= 3 ? year : year - 1;
}

/**
 * Get the Financial Year string (e.g. "2026-27") for a given date.
 * Handles both UTC midnight and IST midnight without off-by-one errors.
 */
function getFinancialYear(dateInput = getNow()) {
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;

  // Offset by +5h30m to evaluate in India Standard Time
  const istTime = d.getTime() + (5.5 * 60 * 60 * 1000);
  const istDate = new Date(istTime);
  const year = istDate.getUTCFullYear();
  const month = istDate.getUTCMonth(); // 0 = Jan, 3 = Apr

  const startYear = month >= 3 ? year : year - 1;
  const endYear = startYear + 1;
  return `${startYear}-${String(endYear).slice(-2)}`;
}

/**
 * Get current Financial Year (e.g. "2026-27")
 */
function getCurrentFinancialYear() {
  const startYear = getCurrentFinancialYearStart();
  const endYear = startYear + 1;
  return `${startYear}-${String(endYear).slice(-2)}`;
}

/**
 * Parse any FY string (e.g. "2026-27", "2026-2027", "FY 2026-2027", "FY 2026-27")
 * Returns startYear, endYear, startDate, endDate, prevClosingDate, labels
 */
function getFinancialYearRange(fyInput) {
  if (!fyInput || String(fyInput).trim().toLowerCase() === 'all') {
    return null;
  }

  const match = String(fyInput).match(/(\d{4})/);
  if (!match) return null;

  const startYear = parseInt(match[1], 10);
  const endYear = startYear + 1;

  // Start: 1 April startYear 00:00:00 IST (capturing IST midnight 31-Mar 18:30Z)
  const startDate = new Date(Date.UTC(startYear, 2, 31, 18, 30, 0, 0));
  // Standard UTC start for display/reference
  const utcStartDate = new Date(Date.UTC(startYear, 3, 1, 0, 0, 0, 0));

  // End: 31 March endYear 23:59:59.999 IST (31-Mar 18:29:59.999Z)
  const endDate = new Date(Date.UTC(endYear, 2, 31, 18, 29, 59, 999));

  // Previous FY closing date: 31 March startYear 23:59:59.999 IST
  const prevClosingDate = new Date(Date.UTC(startYear, 2, 31, 18, 29, 59, 999));

  const label = `${startYear}-${String(endYear).slice(-2)}`;
  const fullLabel = `FY ${startYear}-${endYear}`;

  return {
    startYear,
    endYear,
    startDate,
    utcStartDate,
    endDate,
    prevClosingDate,
    label,
    fullLabel,
    displayDate: `01-04-${startYear}`,
    startDateStr: `${startYear}-04-01`,
    endDateStr: `${endYear}-03-31`
  };
}

/**
 * Validate and parse financialYear parameter from req.query.
 * Handles missing parameter -> backward-compatible "All years".
 * Handles invalid parameter -> { isValid: false, message: "Invalid financial year parameter" }.
 * Handles valid parameter -> { isValid: true, isAll: false, fyRange, activeFY }.
 */
function parseFinancialYearParam(fyInput) {
  if (fyInput === undefined || fyInput === null || String(fyInput).trim() === '') {
    return { isValid: true, isAll: true, fyRange: null, activeFY: 'all' };
  }
  const str = String(fyInput).trim();
  if (str.toLowerCase() === 'all' || str.toLowerCase() === 'all years') {
    return { isValid: true, isAll: true, fyRange: null, activeFY: 'all' };
  }
  const match = str.match(/(\d{4})/);
  if (!match) {
    return { isValid: false, message: 'Invalid financial year parameter' };
  }
  const startYear = parseInt(match[1], 10);
  if (startYear < 1900 || startYear > 2200) {
    return { isValid: false, message: 'Invalid financial year parameter' };
  }
  const fyRange = getFinancialYearRange(str);
  if (!fyRange) {
    return { isValid: false, message: 'Invalid financial year parameter' };
  }
  return { isValid: true, isAll: false, fyRange, activeFY: fyRange.fullLabel };
}

/**
 * Core aggregation pipeline builder for financial year grouping with IST timezone.
 */
function buildFYPipeline(matchFilter, dateField, isStringDate = false) {
  return [
    { $match: matchFilter },
    {
      $project: {
        dateVal: isStringDate
          ? { $dateFromString: { dateString: `$${dateField}`, timezone: "Asia/Kolkata", onError: null } }
          : `$${dateField}`
      }
    },
    { $match: { dateVal: { $ne: null } } },
    {
      $project: {
        year: { $year: { date: "$dateVal", timezone: "Asia/Kolkata" } },
        month: { $month: { date: "$dateVal", timezone: "Asia/Kolkata" } }
      }
    },
    {
      $project: {
        startYear: {
          $cond: {
            if: { $gte: ["$month", 4] },
            then: "$year",
            else: { $subtract: ["$year", 1] }
          }
        }
      }
    },
    { $group: { _id: "$startYear" } },
    { $sort: { _id: -1 } }
  ];
}

/**
 * Scan database with a single aggregation on the module's date field to discover all
 * distinct Financial Years that have records, plus the current year.
 * Returns { currentYear, years: [...], currentFY, availableFYs }.
 */
async function getFinancialYearsForModule(moduleName) {
  const currentStartYear = getCurrentFinancialYearStart();
  const currentYearLabel = `FY ${currentStartYear}-${currentStartYear + 1}`;
  const currentFYShort = `${currentStartYear}-${String(currentStartYear + 1).slice(-2)}`;

  const db = mongoose.connection.db;
  if (!db) {
    return {
      currentYear: currentYearLabel,
      years: [currentYearLabel],
      currentFY: currentFYShort,
      availableFYs: [currentFYShort]
    };
  }

  const norm = String(moduleName || '').toLowerCase().trim();
  let dbYears = [];

  try {
    if (norm === 'incoming' || norm === 'incomings') {
      const pipeline = buildFYPipeline({ isDeleted: false, documentDate: { $ne: null } }, 'documentDate', false);
      const res = await db.collection('incomings').aggregate(pipeline).toArray();
      dbYears = res.map(r => r._id);
    } else if (norm === 'shreno-incoming' || norm === 'shrenoincoming' || norm === 'shrenoincomings') {
      const pipeline = buildFYPipeline({ isDeleted: { $ne: true }, date: { $ne: null } }, 'date', false);
      const res = await db.collection('shrenoincomings').aggregate(pipeline).toArray();
      dbYears = res.map(r => r._id);
    } else if (norm === 'dispatch' || norm === 'dispatches') {
      const pipeline = buildFYPipeline({ isDeleted: false, dispatchDate: { $ne: null } }, 'dispatchDate', false);
      const res = await db.collection('dispatches').aggregate(pipeline).toArray();
      dbYears = res.map(r => r._id);
    } else if (norm === 'coating-production' || norm === 'coatingproduction' || norm === 'coatingproductions') {
      const pipeline = buildFYPipeline({ isDeleted: { $ne: true }, date: { $ne: null } }, 'date', true);
      const res = await db.collection('coatingproductions').aggregate(pipeline).toArray();
      dbYears = res.map(r => r._id);
    } else if (norm === 'production' || norm === 'productions' || norm === 'printing-production') {
      const pipeline = buildFYPipeline({ isDeleted: { $ne: true }, date: { $ne: null } }, 'date', true);
      const res = await db.collection('productions').aggregate(pipeline).toArray();
      dbYears = res.map(r => r._id);
    } else if (norm === 'summary') {
      const summaryPipeline = [
        { $match: { isDeleted: false, documentDate: { $ne: null } } },
        { $project: { dateVal: "$documentDate" } },
        {
          $unionWith: {
            coll: 'dispatches',
            pipeline: [
              { $match: { isDeleted: false, dispatchDate: { $ne: null } } },
              { $project: { dateVal: "$dispatchDate" } }
            ]
          }
        },
        {
          $unionWith: {
            coll: 'shrenoincomings',
            pipeline: [
              { $match: { isDeleted: { $ne: true }, date: { $ne: null } } },
              { $project: { dateVal: "$date" } }
            ]
          }
        },
        {
          $unionWith: {
            coll: require('../models/ShayonaUse').collection.name,
            pipeline: [
              { $match: { isDeleted: { $ne: true }, status: 'active', date: { $ne: null } } },
              { $project: { dateVal: "$date" } }
            ]
          }
        },
        {
          $unionWith: {
            coll: require('../models/SummaryStockEntry').collection.name,
            pipeline: [
              { $match: { isDeleted: { $ne: true }, date: { $ne: null } } },
              { $project: { dateVal: "$date" } }
            ]
          }
        },
        { $match: { dateVal: { $ne: null } } },
        {
          $project: {
            year: { $year: { date: "$dateVal", timezone: "Asia/Kolkata" } },
            month: { $month: { date: "$dateVal", timezone: "Asia/Kolkata" } }
          }
        },
        {
          $project: {
            startYear: {
              $cond: {
                if: { $gte: ["$month", 4] },
                then: "$year",
                else: { $subtract: ["$year", 1] }
              }
            }
          }
        },
        { $group: { _id: "$startYear" } },
        { $sort: { _id: -1 } }
      ];
      const res = await db.collection('incomings').aggregate(summaryPipeline).toArray();
      dbYears = res.map(r => r._id);
    }
  } catch (err) {
    console.error(`Error in getFinancialYearsForModule(${norm}):`, err);
  }

  const validDbYears = dbYears.filter(y => typeof y === 'number' && !isNaN(y));
  const yearSet = new Set(validDbYears);
  // Current financial year is always in the list, even with no entries
  yearSet.add(currentStartYear);

  // Newest year first
  const sortedStartYears = Array.from(yearSet).sort((a, b) => b - a);
  const years = sortedStartYears.map(y => `FY ${y}-${y + 1}`);
  const availableFYs = sortedStartYears.map(y => `${y}-${String(y + 1).slice(-2)}`);

  return {
    success: true,
    currentYear: currentYearLabel,
    years,
    currentFY: currentFYShort,
    availableFYs
  };
}

/**
 * Backward compatibility wrapper.
 */
async function getAvailableFinancialYears(collectionName = null) {
  const result = await getFinancialYearsForModule(collectionName || 'incoming');
  return result.availableFYs || [];
}

/**
 * Helper to discover candidate bottles that had any activity on or before prevClosingDate
 */
async function getCandidateBottlesForCompany(companyId, prevClosingDate) {
  const db = mongoose.connection.db;
  if (!db || !companyId || !prevClosingDate) return [];
  const cObjId = mongoose.Types.ObjectId.isValid(companyId) ? new mongoose.Types.ObjectId(companyId) : companyId;

  const [incBottles, lpBottles, lpAllocBottles, ppBottles, ppAllocBottles] = await Promise.all([
    db.collection('incomings').distinct('items.bottleId', {
      billToId: cObjId,
      isDeleted: { $ne: true },
      $or: [
        { documentDate: { $lte: prevClosingDate } },
        { date: { $lte: prevClosingDate } },
        { createdAt: { $lte: prevClosingDate } }
      ]
    }),
    db.collection('lacquerplans').distinct('bottleId', {
      companyId: cObjId,
      isDeleted: { $ne: true },
      planDate: { $lte: prevClosingDate }
    }),
    db.collection('lacquerplans').distinct('stockAllocation.bottleId', {
      $or: [{ companyId: cObjId }, { 'stockAllocation.companyId': cObjId }],
      isDeleted: { $ne: true },
      planDate: { $lte: prevClosingDate }
    }),
    db.collection('printingplans').distinct('bottleId', {
      companyId: cObjId,
      isDeleted: { $ne: true },
      planDate: { $lte: prevClosingDate }
    }),
    db.collection('printingplans').distinct('stockAllocation.bottleId', {
      $or: [{ companyId: cObjId }, { 'stockAllocation.companyId': cObjId }],
      isDeleted: { $ne: true },
      planDate: { $lte: prevClosingDate }
    })
  ]);

  const all = new Set([...incBottles, ...lpBottles, ...lpAllocBottles, ...ppBottles, ...ppAllocBottles].filter(Boolean).map(id => id.toString()));
  return Array.from(all);
}

/**
 * Compute OLD STOCK for a company's plain bottle as of 31 March (prevClosingDate).
 * Uses the exact same computeLivePlainStock function used by Lacquer & Printing plans.
 */
async function computeOldStockForBottles(companyId, bottleNames = [], prevClosingDate) {
  if (!companyId || !prevClosingDate) {
    return [];
  }

  let targetBottles = Array.isArray(bottleNames) && bottleNames.length > 0 ? bottleNames : [];
  if (targetBottles.length === 0) {
    // If no bottle list provided, find bottles with activity on or before prevClosingDate
    const candidateIds = await getCandidateBottlesForCompany(companyId, prevClosingDate);
    if (candidateIds.length === 0) return [];
    targetBottles = candidateIds;
  }

  const { computeLivePlainStock, computeLivePlainStockForOldStock } = require('./stockRecompute');
  const results = [];
  const seenKeys = new Set();

  for (const bottle of targetBottles) {
    const canonicalBottle = typeof bottle === 'string'
      ? bottle
      : (bottle.plainBottleName || bottle.bottleName || (bottle._id ? bottle._id.toString() : String(bottle)));
    if (!canonicalBottle) continue;

    try {
      const stockFn = computeLivePlainStockForOldStock || computeLivePlainStock;
      const stockRes = await stockFn(
        canonicalBottle,
        [companyId.toString()],
        prevClosingDate,
        null,
        null,
        { includeNonSupplierSources: true, useResolvedBottleDoc: true, forOldStock: true }
      );

      const lines = stockRes.lines || [];
      // Look for the line matching this company and bottle
      for (const line of lines) {
        if (line.companyId === companyId.toString()) {
          const key = `${line.companyId}_${(line.bottleId?._id || line.bottleId || line.bottleName || '').toString().toLowerCase()}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);

          const availableStock = Number(line.available) || 0;
          if (availableStock !== 0) {
            let bpb = Number(line.bottlePerBox) > 0 ? Number(line.bottlePerBox) : null;
            if (!bpb) {
              const BottlePerBox = mongoose.models.BottlePerBox || mongoose.model('BottlePerBox');
              const bDoc = await BottlePerBox.findOne({
                $or: [
                  ...(line.bottleId && mongoose.Types.ObjectId.isValid(line.bottleId) ? [{ _id: line.bottleId }] : []),
                  { plainBottleName: line.bottleName || canonicalBottle },
                  { bottleName: line.bottleName || canonicalBottle },
                  { bottleNames: line.bottleName || canonicalBottle }
                ]
              }).select('bottlePerBox').lean();
              if (bDoc && Number(bDoc.bottlePerBox) > 0) {
                bpb = Number(bDoc.bottlePerBox);
              }
            }
            results.push({
              bottleId: line.bottleId,
              bottleName: line.bottleName || canonicalBottle,
              bottlePerBox: bpb,
              label: line.label,
              oldStock: availableStock,
              date: prevClosingDate
            });
          }
        }
      }
    } catch (err) {
      console.error(`Error computing old stock for ${canonicalBottle}:`, err);
    }
  }

  return results;
}

/**
 * Compute Shreno OLD STOCK for a Shreno product as of 31 March (prevClosingDate).
 * Defined as: Shreno Incoming (<= 31 March) minus Shreno Dispatch (<= 31 March).
 */
async function computeShrenoOldStock(bottleId, prevClosingDate) {
  if (!bottleId || !prevClosingDate) return 0;

  const db = mongoose.connection.db;
  if (!db) return 0;

  const bObjId = mongoose.Types.ObjectId.isValid(bottleId) ? new mongoose.Types.ObjectId(bottleId) : bottleId;

  // 1. Shreno Incoming total up to prevClosingDate
  const incomingAgg = await db.collection('shrenoincomings').aggregate([
    {
      $match: {
        date: { $lte: prevClosingDate },
        isDeleted: { $ne: true }
      }
    },
    { $unwind: '$items' },
    {
      $match: {
        'items.plainBottle': bObjId
      }
    },
    {
      $group: {
        _id: null,
        total: { $sum: '$items.quantity' }
      }
    }
  ]).toArray();

  const totalIncoming = incomingAgg[0]?.total || 0;

  // 2. Shreno Dispatch total up to prevClosingDate
  // Find Shreno Company
  const shrenoCompany = await db.collection('companies').findOne({ name: { $regex: /shreno/i }, isDeleted: { $ne: true } });
  let totalDispatch = 0;
  if (shrenoCompany) {
    const dispatchAgg = await db.collection('dispatches').aggregate([
      {
        $match: {
          companyId: shrenoCompany._id,
          dispatchDate: { $lte: prevClosingDate },
          isDeleted: { $ne: true }
        }
      },
      { $unwind: '$items' },
      {
        $match: {
          $or: [
            { 'items.bottleId': bObjId },
            { 'items.bottleId': String(bottleId) }
          ]
        }
      },
      {
        $group: {
          _id: null,
          total: { $sum: '$items.totalQty' }
        }
      }
    ]).toArray();
    totalDispatch = dispatchAgg[0]?.total || 0;
  }

  return totalIncoming - totalDispatch;
}

/**
 * Compute Shreno OLD STOCK for multiple or all Shreno products
 */
async function computeShrenoOldStockForBottles(bottleIds = [], prevClosingDate) {
  if (!prevClosingDate) return [];
  const db = mongoose.connection.db;
  if (!db) return [];

  let targetIds = Array.isArray(bottleIds) && bottleIds.length > 0 ? bottleIds : [];
  if (targetIds.length === 0) {
    // Discover distinct plainBottle IDs from shrenoincomings <= prevClosingDate
    const candidateIds = await db.collection('shrenoincomings').distinct('items.plainBottle', {
      date: { $lte: prevClosingDate },
      isDeleted: { $ne: true }
    });
    targetIds = candidateIds.filter(Boolean);
  }

  const results = [];
  const BottlePerBox = mongoose.model('BottlePerBox');

  for (const bId of targetIds) {
    const stock = await computeShrenoOldStock(bId, prevClosingDate);
    if (stock !== 0) {
      const bDoc = await BottlePerBox.findById(bId).select('bottleName plainBottleName').lean();
      results.push({
        bottleId: bId,
        bottleName: bDoc?.bottleName || bDoc?.plainBottleName || 'Product',
        oldStock: stock,
        date: prevClosingDate
      });
    }
  }

  return results;
}

module.exports = {
  getFinancialYear,
  getCurrentFinancialYear,
  getCurrentFinancialYearStart,
  getFinancialYearRange,
  getAvailableFinancialYears,
  getFinancialYearsForModule,
  getCandidateBottlesForCompany,
  computeOldStockForBottles,
  computeShrenoOldStock,
  computeShrenoOldStockForBottles,
  parseFinancialYearParam
};
