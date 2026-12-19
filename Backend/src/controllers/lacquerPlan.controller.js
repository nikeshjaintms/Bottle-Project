
const LacquerPlan = require("../models/LacquerPlan");
const Incoming = require("../models/Incoming");
const Dispatch = require("../models/Dispatch");
const PlainBottleStock = require("../models/PlainBottleStock");
const { deriveRowLines, resolveEffectivePlanSplits, resolveBottlePerBoxDoc, recomputePlainStock, computeLivePlainStock, computeSelectedPlainStock, deductDraftQuantitiesFromLines, replayStockAllocations, validateStockBeforeSave, validateStockAllocation, getBottleSourcesInfo, computePlanBottleBreakdowns, evaluateStockWarning } = require("../utils/stockRecompute");
const { computePlanGroupKey, resolveCanonicalPlainBottle, normalizeBottleName: normalizeBottleCanonical } = require("../utils/lacquerGroupKey");
const BottlePerBox = require("../models/BottlePerBox");
const CoatingProduction = require("../models/CoatingProduction");
const PrintingPlan = require("../models/PrintingPlan");
const BottleSpec = require("../models/Bottlespecs");
const Company = require("../models/Company");
const Brand = require("../models/Brand");
const Variant = require("../models/Variant");
const mongoose = require("mongoose");
const { decodeCursor, encodeCursor, parseLimit } = require("../utils/keyset-pagination");
const { isPrintingProcess } = require("../utils/processRouting");
const { isVariantLinkedToPlainBottle } = require("../utils/variantLinkingHelper");
const { getVariantsForPlainBottle, resolvePlanVariants } = require("../utils/variantLinkingHelper");
const {
  calculateBalanceToMake,
  getCoatingCompletedQty,
  getStockCoatedQty,
  computeDeltaStockCoatedQty,
  applyDeltaToStockAllocation,
  getCoatingRejectedQty,
  getStockDeductibleRejectedQty,
  getActiveCoatingEntryQty,
  isCoatingHistoryEntry
} = require("../utils/lacquerPlanCalculations");
const {
  buildLacquerPrintingIdentity,
  getLacquerPrintingDayRange,
  normalizeLacquerPrintingId,
  shouldCreateLacquerPrintingRow
} = require("../utils/lacquerPrintingIdentity");
const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
const { addPlanMasterDisplay } = require("../utils/planMasterDisplay");
const { getFinancialYear, getFinancialYearRange } = require("../utils/financialYear");
const {
  attachChallanSoldAndPending,
  checkPlanQuantityNotBelowSold,
  isPlanRowFullySold,
  isPreviousImportLacquerCarryable,
  isPreviousImportLacquerCarryableWithPair,
  getSoldPieces,
  getActiveChallanItemsForPlans,
  adoptStoredSoldPendingPlans,
} = require("../utils/planChallanSync");

let mongoTransactionSupportPromise;
const planValidationError = message => {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
};
const supportsMongoTransactions = () => {
  if (!mongoTransactionSupportPromise) {
    mongoTransactionSupportPromise = (async () => {
      try {
        if (!mongoose.connection.db) {
          throw new Error("MongoDB connection is not ready");
        }
        const hello = await mongoose.connection.db.admin().command({ hello: 1 });
        const supported = Boolean(hello.setName) || hello.msg === "isdbgrid";
        console.info(`[MongoDB] Transaction support: ${supported ? "enabled" : "disabled"}`);
        return supported;
      } catch (error) {
        console.warn(`[MongoDB] Transaction support detection failed; using compensation: ${error.message}`);
        return false;
      }
    })();
  }
  return mongoTransactionSupportPromise;
};

mongoose.connection.on("connected", () => {
  void supportsMongoTransactions();
});
if (mongoose.connection.readyState === 1) {
  void supportsMongoTransactions();
}

const withMongoTransaction = async operation => {
  if (!(await supportsMongoTransactions())) {
    return operation(null);
  }
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await operation(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
};

const withLacquerPrintingCompensation = async (plans, operation) => {
  if (await supportsMongoTransactions()) {
    return withMongoTransaction(operation);
  }

  const planValues = plans.map(plan =>
    typeof plan.toObject === "function" ? plan.toObject() : plan
  );
  const planIds = [...new Map(
    planValues
      .filter(plan => plan?._id)
      .map(plan => [normalizeLacquerPrintingId(plan._id), plan._id])
  ).values()];
  const lacquerSnapshots = planIds.length
    ? await LacquerPlan.find({ _id: { $in: planIds } }).lean()
    : [];
  const printingSnapshots = new Map();
  const addPrintingSnapshots = rows => {
    for (const row of rows) {
      printingSnapshots.set(normalizeLacquerPrintingId(row._id), row);
    }
  };

  if (planIds.length) {
    addPrintingSnapshots(await PrintingPlan.find({ lacquerPlanId: { $in: planIds } }).lean());
  }
  for (const plan of planValues) {
    if (!plan?._id || !plan.planDate || !plan.companyId || !plan.brandId) continue;
    const identity = await buildLacquerPrintingIdentity(plan);
    if (!identity) continue;
    const { start, end } = getLacquerPrintingDayRange(plan.planDate);
    const candidates = await PrintingPlan.find({
      planDate: { $gte: start, $lte: end },
      companyId: plan.companyId,
      brandId: plan.brandId,
      isDeleted: { $ne: true },
      lacquerPlanId: null
    }).lean();
    for (const candidate of candidates) {
      if (await buildLacquerPrintingIdentity(candidate) === identity) {
        addPrintingSnapshots([candidate]);
      }
    }
  }

  try {
    return await operation(null);
  } catch (error) {
    const compensationFailures = [];
    const snapshotPrintingIds = [...printingSnapshots.values()].map(row => row._id);
    try {
      if (planIds.length) {
        await PrintingPlan.collection.deleteMany({
          lacquerPlanId: { $in: planIds },
          _id: { $nin: snapshotPrintingIds }
        });
      }
    } catch (compensationError) {
      compensationFailures.push({ ids: planIds.map(normalizeLacquerPrintingId), error: compensationError });
    }

    for (const snapshot of printingSnapshots.values()) {
      try {
        await PrintingPlan.collection.replaceOne(
          { _id: snapshot._id },
          snapshot,
          { upsert: true }
        );
      } catch (compensationError) {
        compensationFailures.push({ ids: [normalizeLacquerPrintingId(snapshot._id)], error: compensationError });
      }
    }

    const lacquerSnapshotIds = new Set(lacquerSnapshots.map(plan => normalizeLacquerPrintingId(plan._id)));
    for (const id of planIds) {
      const idString = normalizeLacquerPrintingId(id);
      try {
        const snapshot = lacquerSnapshots.find(plan => normalizeLacquerPrintingId(plan._id) === idString);
        if (snapshot) {
          await LacquerPlan.collection.replaceOne({ _id: snapshot._id }, snapshot, { upsert: true });
        } else if (!lacquerSnapshotIds.has(idString)) {
          await LacquerPlan.collection.deleteOne({ _id: id });
        }
      } catch (compensationError) {
        compensationFailures.push({ ids: [idString], error: compensationError });
      }
    }

    for (const failure of compensationFailures) {
      console.error(
        `[Lacquer/Printing compensation failed] document ids: ${failure.ids.join(", ")};`,
        failure.error
      );
    }
    if (compensationFailures.length > 0) {
      throw new Error(
        `${error.message}. Compensation also failed for ${compensationFailures.map(failure => failure.ids.join(", ")).join("; ")}.`
      );
    }
    throw error;
  }
};

const isPrintingSyncProcess = plan => isPrintingProcess(plan?.process);

const needsPrintingSyncTransaction = async plan => {
  if (isPrintingSyncProcess(plan)) return true;
  if (!plan?._id) return false;
  return Boolean(await PrintingPlan.exists({
    lacquerPlanId: plan._id,
    isDeleted: false
  }));
};

const savePlanWithPrintingSync = async (plan, userId, syncOptions = {}) => {
  if (!(await needsPrintingSyncTransaction(plan))) {
    await plan.save();
    return null;
  }
  return withLacquerPrintingCompensation([plan], async session => {
    await plan.save(session ? { session } : undefined);
    return syncPrintingPlanForLacquerPlan(plan, userId, { ...syncOptions, session });
  });
};


const {
  detectGujaratiHeaders,
  buildColumnMapFromGujarati,
  validateRequiredHeaders
} = require("../utils/gujaratiHeaderMapping");
const {
  DISPLAY_COLUMN_NAMES,
  getDisplayColumnName,
  verifyRowCompleteness,
  generatePreviewValidationReport
} = require("../utils/importPreviewVerification");

// Normalization and plan combination helpers
const normalizeBottleName = (text) => {
  if (!text) return '';
  return String(text).toUpperCase().replace(/[\s\-+]+/g, '');
};

const normalizePlanText = (text) => {
  if (!text) return '';
  return String(text).toUpperCase().replace(/[\s\.]+/g, '');
};

const normalizePlanProcess = (text) => {
  if (!text) return 'C';
  return String(text).toUpperCase().replace(/\s+/g, '');
};

const buildBrandResolver = (allBrands) => {
  const brandIdToName = new Map();
  const brandNameToId = new Map();

  if (Array.isArray(allBrands)) {
    allBrands.forEach(b => {
      const idStr = (b._id || b.id || '').toString();
      const normName = String(b.name || '').trim().toUpperCase().replace(/\s+/g, '');
      if (idStr) brandIdToName.set(idStr, normName);
      if (normName && idStr) brandNameToId.set(normName, idStr);
    });
  }

  return (brandId, brandName) => {
    if (brandId) {
      const idStr = brandId._id ? brandId._id.toString() : brandId.toString();
      if (brandIdToName.has(idStr)) {
        return brandIdToName.get(idStr);
      }
    }
    if (brandName) {
      const norm = String(brandName).trim().toUpperCase().replace(/\s+/g, '');
      if (brandNameToId.has(norm)) {
        const idStr = brandNameToId.get(norm);
        return brandIdToName.get(idStr) || norm;
      }
      return norm;
    }
    return '';
  };
};

const buildVariantResolver = (allVariants) => {
  const variantIdToName = new Map();
  const variantNameToId = new Map();

  if (Array.isArray(allVariants)) {
    allVariants.forEach(v => {
      const idStr = (v._id || v.id || '').toString();
      const normName = normalizePlanText(v.variantName);
      if (idStr && normName) {
        variantIdToName.set(idStr, normName);
        variantNameToId.set(normName, idStr);
      }
    });
  }

  return (variantId, variantName) => {
    if (variantName) {
      return normalizePlanText(variantName);
    }
    if (variantId) {
      if (typeof variantId === 'object' && variantId.variantName) {
        return normalizePlanText(variantId.variantName);
      }
      const idStr = (variantId._id || variantId).toString();
      if (variantIdToName.has(idStr)) {
        return variantIdToName.get(idStr);
      }
    }
    return '';
  };
};

const getPlanCombinationKeys = (item, resolveBrand = null, resolveVariant = null) => {
  if (!item) return [];
  const bottle = normalizeBottleName(item.bottleName || item.bottle || '');
  const brand = resolveBrand
    ? resolveBrand(item.brandId, item.brandName || item.brand)
    : String(item.brandName || item.brand || item.brandId || '').trim().toUpperCase().replace(/\s+/g, '');
  const shade = normalizePlanText(item.coatingShade || item.colour || '');
  const variant = resolveVariant
    ? resolveVariant(item.variantId, item.variantName || item.variant || '')
    : normalizePlanText(item.variantName || item.variant || (item.variantId && item.variantId.variantName) || '');
  const process = normalizePlanProcess(item.process);

  const keys = [];
  if (bottle && brand) {
    if (shade && variant) {
      // 1. Full combination key (bottle + brand + shade + variant + process)
      keys.push(`${bottle}__${brand}__${shade}__${variant}__${process}`);
      // Inverted order in case Excel header swapped shade and variant columns
      if (shade !== variant) {
        keys.push(`${bottle}__${brand}__${variant}__${shade}__${process}`);
      }
    } else if (shade) {
      // Shade-only key if variant was omitted
      keys.push(`${bottle}__${brand}__${shade}____${process}`);
    } else if (variant) {
      // Variant-only key if shade was omitted
      keys.push(`${bottle}__${brand}____${variant}__${process}`);
    } else {
      keys.push(`${bottle}__${brand}______${process}`);
    }
  }
  return keys;
};

// Backwards-compatible helper returning primary full key
const getPlanCombinationKey = (item, resolveBrand = null, resolveVariant = null) => {
  const keys = getPlanCombinationKeys(item, resolveBrand, resolveVariant);
  return keys[0] || '';
};

const getCoatedQty = getCoatingCompletedQty;
const getDisplayedBalanceToMake = (plan, calculatedBalance) => {
  const importedValues = plan?.originalImportedValues;
  const importedBalance = importedValues?.balanceToMake;
  if (
    importedBalance !== null &&
    importedBalance !== undefined &&
    String(importedBalance).trim() !== '' &&
    Number.isFinite(Number(importedBalance))
  ) {
    return Number(importedBalance);
  }
  if (importedValues) return calculatedBalance;

  const storedBalance = plan?.balanceToMake;
  return storedBalance !== null &&
    storedBalance !== undefined &&
    String(storedBalance).trim() !== '' &&
    Number.isFinite(Number(storedBalance))
    ? Number(storedBalance)
    : calculatedBalance;
};

const getInitialStockAllocation = (plan, currentCoatedQty) => {
  const currentAllocation = Array.isArray(plan.stockAllocation) ? plan.stockAllocation : [];
  const activeEntries = (plan.qtyEntries || []).filter(entry => !entry.isDeleted);
  if (currentAllocation.length > 0) {
    const initialByKey = new Map();
    const makeKey = alloc => {
      const cId = (alloc.companyId?._id || alloc.companyId)?.toString() || '';
      const bId = (alloc.bottleId?._id || alloc.bottleId)?.toString() || '';
      const bName = (alloc.bottleName || '').trim();
      return `${cId}__${bId || bName}`;
    };
    currentAllocation.forEach(allocation => {
      const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
      if (!companyId) return;
      const key = makeKey(allocation);
      if (!initialByKey.has(key)) {
        initialByKey.set(key, {
          companyId: new mongoose.Types.ObjectId(companyId),
          bottleId: allocation.bottleId ? new mongoose.Types.ObjectId(allocation.bottleId._id || allocation.bottleId) : undefined,
          bottleName: allocation.bottleName || undefined,
          bottlePerBox: Number(allocation.bottlePerBox) || undefined,
          qty: 0
        });
      }
      initialByKey.get(key).qty += Number(allocation.qty) || 0;
    });
    activeEntries.forEach(entry => {
      (entry.stockAllocation || []).forEach(allocation => {
        const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
        if (!companyId) return;
        const key = makeKey(allocation);
        if (initialByKey.has(key)) {
          initialByKey.get(key).qty -= Number(allocation.qty) || 0;
        }
      });
    });
    return Array.from(initialByKey.values()).filter(item => item.qty > 0);
  }

  const initialQty = Math.max(0, currentCoatedQty - getActiveCoatingEntryQty(activeEntries));
  const companyId = (plan.companyId?._id || plan.companyId)?.toString();
  return initialQty > 0 && companyId
    ? [{ companyId: new mongoose.Types.ObjectId(companyId), qty: initialQty }]
    : [];
};

const getStoredStockAllocation = (plan, currentCoatedQty = getStockCoatedQty(plan)) => {
  let currentAllocation = Array.isArray(plan.stockAllocation) ? plan.stockAllocation : [];
  const currentTotal = currentAllocation.reduce((sum, allocation) => sum + (Number(allocation.qty) || 0), 0);
  if (currentAllocation.length > 0 && currentTotal === currentCoatedQty) {
    if (Array.isArray(plan.bottleSplits) && plan.bottleSplits.length > 0 && currentAllocation.some(a => !a.bottleId && !a.bottleName)) {
      currentAllocation = currentAllocation.map((a, idx) => {
        const match = plan.bottleSplits[idx] || plan.bottleSplits.find(s => Number(s.qty) === Number(a.qty)) || plan.bottleSplits[0];
        return {
          companyId: a.companyId?._id || a.companyId,
          bottleId: a.bottleId?._id || a.bottleId || match.bottleId?._id || match.bottleId,
          bottleName: a.bottleName || match.bottleName || '',
          bottlePerBox: Number(a.bottlePerBox) || Number(match.bottlePerBox) || null,
          qty: Number(a.qty) || 0
        };
      });
    }
    return currentAllocation;
  }

  const entries = (plan.qtyEntries || []).filter(entry => !entry.isDeleted && isCoatingHistoryEntry(entry));
  const allocationByKey = new Map();
  const addAllocation = allocation => {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    if (!companyId) return;
    const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString() || '';
    const bottleName = allocation.bottleName || '';
    const bottlePerBox = Number(allocation.bottlePerBox) || null;
    const key = `${companyId}__${bottleId || bottleName || 'def'}`;
    if (!allocationByKey.has(key)) {
      allocationByKey.set(key, {
        companyId: mongoose.isValidObjectId(companyId) ? new mongoose.Types.ObjectId(companyId) : allocation.companyId,
        bottleId: bottleId && mongoose.isValidObjectId(bottleId) ? new mongoose.Types.ObjectId(bottleId) : (allocation.bottleId || null),
        bottleName,
        bottlePerBox,
        qty: 0
      });
    }
    allocationByKey.get(key).qty += (Number(allocation.qty) || 0);
  };
  const knownSources = new Set((plan.stockSources || [])
    .map(source => (source?._id || source)?.toString())
    .filter(source => source && mongoose.isValidObjectId(source)));
  entries.forEach(entry => (entry.stockAllocation || []).forEach(allocation => {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    if (companyId && mongoose.isValidObjectId(companyId)) knownSources.add(companyId);
  }));
  const initialAllocation = Array.isArray(plan.stockAllocationInitial) ? plan.stockAllocationInitial : [];
  initialAllocation.forEach(addAllocation);

  if (initialAllocation.length === 0) {
    const activeEntryQty = entries.reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
    const initialQty = Math.max(0, currentCoatedQty - activeEntryQty);
    const carriedAllocation = Array.isArray(plan.carriedStockAllocation) ? plan.carriedStockAllocation : [];
    const carriedTotal = carriedAllocation.reduce((sum, allocation) => sum + (Number(allocation.qty) || 0), 0);
    if (initialQty > 0 && carriedTotal === initialQty) {
      carriedAllocation.forEach(addAllocation);
    } else {
      const companyId = (plan.companyId?._id || plan.companyId)?.toString();
      if (initialQty > 0 && knownSources.size === 1) {
        addAllocation({ companyId: Array.from(knownSources)[0], qty: initialQty });
      } else if (initialQty > 0 && knownSources.size === 0 && companyId) {
        addAllocation({ companyId, qty: initialQty });
      }
    }
  }

  const allocationEntries = initialAllocation.length > 0
    ? entries.filter(entry => !(entry.type === 'coatingCompletedQty' && entry.subType === 'carried'))
    : entries;
  allocationEntries.forEach(entry => (entry.stockAllocation || []).forEach(addAllocation));
  const recoveredAllocation = Array.from(allocationByKey.values()).filter(allocation => allocation.qty > 0);
  const recoveredTotal = recoveredAllocation.reduce((sum, allocation) => sum + allocation.qty, 0);
  if (recoveredTotal === currentCoatedQty) return recoveredAllocation;

  const sources = Array.from(knownSources);
  const companyId = (plan.companyId?._id || plan.companyId)?.toString();
  if (sources.length === 0 && companyId && mongoose.isValidObjectId(companyId)) sources.push(companyId);
  if (sources.length === 1 && currentCoatedQty > 0) {
    return [{ companyId: new mongoose.Types.ObjectId(sources[0]), qty: currentCoatedQty }];
  }
  return currentCoatedQty === 0 ? [] : currentAllocation;
};

const buildStockAllocationDelta = (previousAllocations, nextAllocations) => {
  const collect = allocations => {
    const result = new Map();
    (Array.isArray(allocations) ? allocations : []).forEach(allocation => {
      const companyId = allocation.companyId?._id || allocation.companyId;
      const bottleId = allocation.bottleId?._id || allocation.bottleId;
      const bottleName = allocation.bottleName || '';
      const companyKey = companyId?.toString() || '';
      const bottleKey = bottleId?.toString() || bottleName.trim().toLowerCase();
      if (!companyKey) return;
      const key = `${companyKey}__${bottleKey}`;
      const existing = result.get(key);
      result.set(key, {
        companyId,
        bottleId: bottleId || null,
        bottleName,
        bottlePerBox: Number(allocation.bottlePerBox) || null,
        qty: (existing?.qty || 0) + (Number(allocation.qty) || 0)
      });
    });
    return result;
  };

  const previous = collect(previousAllocations);
  const next = collect(nextAllocations);
  const deltas = [];
  for (const key of new Set([...previous.keys(), ...next.keys()])) {
    const current = next.get(key) || previous.get(key);
    const qty = (next.get(key)?.qty || 0) - (previous.get(key)?.qty || 0);
    if (!qty || !mongoose.isValidObjectId(current.companyId)) continue;
    deltas.push({
      companyId: new mongoose.Types.ObjectId(current.companyId),
      ...(current.bottleId && mongoose.isValidObjectId(current.bottleId)
        ? { bottleId: new mongoose.Types.ObjectId(current.bottleId) }
        : {}),
      ...(current.bottleName ? { bottleName: current.bottleName } : {}),
      ...(current.bottlePerBox ? { bottlePerBox: current.bottlePerBox } : {}),
      qty
    });
  }
  return deltas;
};

const withStoredStockAllocation = (plan) => {
  const stockAllocation = getStoredStockAllocation(plan);
  const stockSources = new Set((plan.stockSources || [])
    .map(source => (source?._id || source)?.toString())
    .filter(source => source && mongoose.isValidObjectId(source)));
  stockAllocation.forEach(allocation => {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    if (companyId && mongoose.isValidObjectId(companyId)) stockSources.add(companyId);
  });
  const companyId = (plan.companyId?._id || plan.companyId)?.toString();
  if (stockSources.size === 0 && companyId && mongoose.isValidObjectId(companyId)) stockSources.add(companyId);
  return {
    ...plan,
    stockAllocation,
    stockSources: Array.from(stockSources, source => new mongoose.Types.ObjectId(source))
  };
};

const isPlanRowCompleted = (item) => {
  if (!item) return false;
  const order = Number(item.orderQty) || 0;
  const coated = getCoatedQty(item);

  // If order is <= 0 or coated is 0, it is not a completed production row
  if (order <= 0 || coated <= 0) {
    return false;
  }

  return calculateBalanceToMake(order, coated) <= 0;
};

const getCompletedCombinationsSet = async (targetDate = null, resolveBrand = null, resolveVariant = null, includeTargetDate = false) => {
  const query = {
    isDeleted: false,
    orderQty: { $gt: 0 },
    $or: [
      { $expr: { $gte: ["$coatingCompletedQty", "$orderQty"] }, coatingCompletedQty: { $gt: 0 } },
      { $expr: { $gte: ["$coatedQty", "$orderQty"] }, coatedQty: { $gt: 0 } }
    ]
  };

  if (targetDate) {
    const target = new Date(targetDate);
    if (includeTargetDate) {
      const endOfTarget = new Date(target);
      endOfTarget.setUTCHours(23, 59, 59, 999);
      query.planDate = { $lte: endOfTarget };
    } else {
      const startOfTarget = new Date(target);
      startOfTarget.setUTCHours(0, 0, 0, 0);
      query.planDate = { $lt: startOfTarget };
    }
  }

  const completedPlans = await LacquerPlan.find(query)
    .populate('brandId', 'name')
    .populate('variantId', 'variantName')
    .lean();

  const completedSet = new Set();
  completedPlans.forEach(p => {
    if (isPlanRowCompleted(p)) {
      const keys = getPlanCombinationKeys(p, resolveBrand, resolveVariant);
      keys.forEach(k => completedSet.add(k));
    }
  });

  return completedSet;
};

// Helper to get all rows marked as sent to Ready To Dispatch before target date
// Returns a Set of combination keys for rows that are fully sent or completed
// This is used to skip sent rows during import (similar to completed rows)
const getSentToDispatchCombinationsSet = async (targetDate = null, resolveBrand = null, resolveVariant = null, includeTargetDate = false) => {
  const query = {
    isDeleted: false,
    readyToDispatch: { $exists: true, $ne: null } // Only rows with the readyToDispatch mark
  };

  if (targetDate) {
    const target = new Date(targetDate);
    if (includeTargetDate) {
      const endOfTarget = new Date(target);
      endOfTarget.setUTCHours(23, 59, 59, 999);
      query.planDate = { $lte: endOfTarget };
    } else {
      const startOfTarget = new Date(target);
      startOfTarget.setUTCHours(0, 0, 0, 0);
      query.planDate = { $lt: startOfTarget };
    }
  }

  const sentPlans = await LacquerPlan.find(query)
    .populate('brandId', 'name')
    .populate('variantId', 'variantName')
    .lean();

  const sentSet = new Set();
  sentPlans.forEach(p => {
    const order = Number(p.orderQty || 0);
    const coated = getCoatedQty(p);
    const sent = Number(p.sentToReadyQty || 0);
    const isCompleted = order > 0 && coated >= order;
    const isFullySent = (order > 0 && sent >= order) || (coated > 0 && sent >= coated && isCompleted);

    // Only skip rows that are completed or sent in full.
    // Rows that still have balance (coated < order) must continue to come into the new date's plan!
    if (isCompleted || isFullySent) {
      const keys = getPlanCombinationKeys(p, resolveBrand, resolveVariant);
      keys.forEach(k => sentSet.add(k));
    }
  });

  return sentSet;
};

// Helper to find PlainBottleStock for a bottle, optionally scoped to a company
const findPlainBottleStockDoc = async (bottleName, companyId = null) => {
  if (!bottleName) return null;
  const result = await recomputePlainStock(bottleName, companyId);
  return result?.stockDoc || null;
};

// Stock sync helper
const syncLacquerPlanStockDeduction = async (planDocOrId, newCoatedQty, userId = null) => {
  let plan = typeof planDocOrId === 'object' && planDocOrId._id ? planDocOrId : await LacquerPlan.findById(planDocOrId);
  if (!plan) return;

  const targetDeduction = (newCoatedQty !== undefined && newCoatedQty !== null)
    ? (Number(newCoatedQty) || 0)
    : getStockCoatedQty(plan);

  plan.appliedStockDeduction = targetDeduction;
  await LacquerPlan.findByIdAndUpdate(plan._id, { $set: { appliedStockDeduction: targetDeduction } });

  if (plan.bottleName) {
    await recomputePlainStock(plan.bottleName, plan.canonicalCompanyId || plan.companyId, userId);
  }
};

// Revert applied stock deduction completely (e.g. on soft delete or replacing existing)
const revertLacquerPlanStockDeduction = async (planDocOrId, userId = null) => {
  let plan = typeof planDocOrId === 'object' && planDocOrId._id ? planDocOrId : await LacquerPlan.findById(planDocOrId);
  if (!plan) return;

  plan.appliedStockDeduction = 0;
  await LacquerPlan.findByIdAndUpdate(plan._id, { $set: { appliedStockDeduction: 0 } });

  if (plan.bottleName) {
    await recomputePlainStock(plan.bottleName, plan.canonicalCompanyId || plan.companyId, userId);
  }
};

// Helper to validate company, bottle, and variant integrity
const validatePlanCompanyBottleVariant = async (planData, isUpdate = false, existingPlan = null) => {
  let companyId = planData.companyId || (existingPlan && existingPlan.companyId);
  let companyName = planData.companyName || (existingPlan && existingPlan.companyName);

  let company = null;
  if (companyId) {
    company = await Company.findOne({ _id: companyId, isDeleted: { $ne: true } });
  }
  if (!company && companyName) {
    company = await Company.findOne({
      name: { $regex: new RegExp("^" + companyName.trim() + "$", "i") },
      isDeleted: { $ne: true }
    });
  }

  // Fallback to existing plan's brand's company if updating an older plan
  if (!company && existingPlan && existingPlan.brandId) {
    const brand = await Brand.findById(existingPlan.brandId).populate('companyId');
    if (brand && brand.companyId) {
      company = brand.companyId;
    }
  }

  if (!company) {
    if (!isUpdate || planData.companyId !== undefined || planData.companyName !== undefined || planData.bottleName !== undefined) {
      throw planValidationError("Company selection is required.");
    }
    return;
  }

  if (company.isStockSupplier) {
    throw planValidationError("Stock supplier companies cannot be used for Lacquer Plan.");
  }

  if (planData.stockSources !== undefined) {
    let sources = Array.isArray(planData.stockSources) ? planData.stockSources : [planData.stockSources];
    sources = sources.map(s => s ? (s._id || s).toString() : null).filter(Boolean);
    const sourceCompanies = await Company.find({
      _id: { $in: sources },
      isDeleted: { $ne: true }
    }).select('_id').lean();
    const validSourceIds = new Set(sourceCompanies.map(source => source._id.toString()));
    const compIdStr = company._id.toString();

    for (const src of sources) {
      if (src !== compIdStr && !validSourceIds.has(src)) {
        throw planValidationError("Invalid stock source company.");
      }
    }
    planData.stockSources = sources.filter(s => s && mongoose.isValidObjectId(s)).map(s => new mongoose.Types.ObjectId(s));
  } else if (!isUpdate) {
    planData.stockSources = [company._id];
  }

  planData.companyId = company._id;
  planData.companyName = company.name;

  const bottleName = planData.bottleName || (existingPlan && existingPlan.bottleName);
  if (!bottleName) {
    throw planValidationError("Bottle Name is required.");
  }

  // Get all active brands belonging to this company
  const companyBrands = await Brand.find({ companyId: company._id, isDeleted: { $ne: true } }).select('_id');
  const companyBrandIds = companyBrands.map(b => b._id);

  // Verify that the bottle belongs to this company via BottleSpec
  let matchingSpec = await BottleSpec.findOne({
    bottleName: bottleName.trim(),
    brandId: { $in: companyBrandIds },
    isDeleted: { $ne: true }
  });

  if (!matchingSpec) {
    const selectedPlainBottle = await BottlePerBox.findOne({
      $or: [
        { plainBottleName: bottleName.trim() },
        { bottleName: bottleName.trim() },
        { bottleNames: bottleName.trim() }
      ],
      isDeleted: false
    });
    if (selectedPlainBottle) {
      const aliasNames = [
        selectedPlainBottle.plainBottleName,
        selectedPlainBottle.bottleName,
        ...(Array.isArray(selectedPlainBottle.bottleNames) ? selectedPlainBottle.bottleNames : [])
      ].filter(Boolean);
      const regexList = aliasNames.map(n => new RegExp(`^${n.trim()}$`, 'i'));
      matchingSpec = await BottleSpec.findOne({
        bottleName: { $in: regexList },
        brandId: { $in: companyBrandIds },
        isDeleted: { $ne: true }
      });
    }
  }

  if (!matchingSpec) {
    throw planValidationError(`Bottle "${bottleName}" is not associated with company "${company.name}".`);
  }

  // Check if company is Shreno
  const isShreno = (company.name || '').toLowerCase().includes('shreno');

  // If variantId is provided, verify it belongs to the selected bottle and company
  const variantId = planData.variantId !== undefined ? planData.variantId : (existingPlan && existingPlan.variantId);
  if (!isShreno && !variantId) {
    const submittedTemporaryName = String(planData.variantName || '').trim();
    const existingTemporaryName = String(existingPlan?.variantName || '').trim();
    const isPreservedTemporaryName =
      isUpdate &&
      submittedTemporaryName &&
      existingTemporaryName &&
      submittedTemporaryName.toLowerCase() === existingTemporaryName.toLowerCase();
    if (!isPreservedTemporaryName) {
      throw planValidationError(`Variant is required for company "${company.name}".`);
    }
  }

  if (variantId) {
    const variant = await Variant.findOne({ _id: variantId, isDeleted: { $ne: true } }).populate('bottleSpecId');
    if (!variant) {
      throw planValidationError("Selected variant was not found.");
    }
    if (!variant.bottleSpecId) {
      throw planValidationError("Selected variant is not associated with any bottle specification.");
    }
    const connectedInfo = await getConnectedBottleInfo(company._id, bottleName);
    const allowedBottleNames = new Set([
      bottleName,
      ...(connectedInfo.bottleNames || [])
    ].filter(Boolean).map(name => String(name).trim().toUpperCase()));
    const vBName = (variant.bottleSpecId.bottleName?.trim() || '').toUpperCase();
    const isBottleMatch = allowedBottleNames.has(vBName);

    if (!isBottleMatch) {
      const currentVariantId = String(variant._id || "");
      const existingVariantId = String(existingPlan?.variantId?._id || existingPlan?.variantId || "");
      const isUnchangedStoredPair =
        isUpdate &&
        normalizeBottleCanonical(bottleName) === normalizeBottleCanonical(existingPlan?.bottleName) &&
        currentVariantId === existingVariantId;
      if (!isUnchangedStoredPair) {
        // Use shared linking helper to check if variant is linked to plain bottle
        const isLinked = await isVariantLinkedToPlainBottle(bottleName, variant._id, { 
          variantDoc: variant 
        });
        if (!isLinked) {
          throw planValidationError(`Variant "${variant.variantName}" belongs to bottle "${variant.bottleSpecId.bottleName}", not "${bottleName}".`);
        }
      }
    }
    const specBrandId = variant.bottleSpecId.brandId?._id || variant.bottleSpecId.brandId;
    if (specBrandId && !companyBrandIds.some(id => id.toString() === specBrandId.toString())) {
      throw planValidationError(`Variant "${variant.variantName}" does not belong to company "${company.name}".`);
    }
  }
};

const findMatchingPrintingPlan = async (plan, session = null) => {
  if (!plan?.planDate || !plan?.companyId || !plan?.brandId) return null;

  const { start, end } = getLacquerPrintingDayRange(plan.planDate);
  const baseQuery = {
    planDate: { $gte: start, $lte: end },
    companyId: plan.companyId,
    brandId: plan.brandId,
    isDeleted: { $ne: true },
  };

  const candidateQuery = PrintingPlan.find(baseQuery).sort({ createdAt: 1, _id: 1 });
  if (session) candidateQuery.session(session);

  const candidates = await candidateQuery.lean();
  const targetIdentity = await buildLacquerPrintingIdentity(
    {
      ...(typeof plan.toObject === 'function' ? plan.toObject() : plan),
      variantName: plan.variantName || plan.printingVariant || plan.printingToBeDone || "",
      coatingShade: plan.coatingShade || plan.colour || ""
    },
    session
  );
  if (!targetIdentity) return null;

  for (const candidate of candidates) {
    if (candidate?._id && candidate._id.toString() === String(plan._id || "")) continue;
    if (await buildLacquerPrintingIdentity(candidate, session) === targetIdentity) {
      return candidate;
    }
  }

  return null;
};

const reconcileOrderQtyHistory = (plan, referenceEntry = {}) => {
  plan.qtyEntries = Array.isArray(plan.qtyEntries) ? plan.qtyEntries : [];
  const activeOrderEntries = plan.qtyEntries.filter(entry =>
    !entry.isDeleted &&
    (entry.subType === 'order' || entry.type === 'orderQty' || (entry.type === 'edit-adjustment' && entry.subType === 'order'))
  );
  const activeOrderQty = activeOrderEntries.reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
  const currentOrderQty = Number(plan.orderQty) || 0;
  plan.orderQtyInitial = Math.max(0, currentOrderQty - activeOrderQty);
  return currentOrderQty;
};

// Helper to auto-create and synchronize PrintingPlan 1-to-1 with a LacquerPlan row
const syncPrintingPlanForLacquerPlan = async (plan, userId = null, {
  session = null,
  skipPrintingCreation = false,
  syncOrderQty = true,
  addOrderQtyOnAdoption = false,
  orderQtyDeltaEntry = null,
  removeOrderQtyEntry = null
} = {}) => {
  if (!plan) return null;
  if (plan.isSibling || plan.isSoftRemoved) return null;

  if (plan.isDeleted) {
    if (plan._id) {
      await PrintingPlan.updateMany(
        { lacquerPlanId: plan._id, isDeleted: { $ne: true } },
        { $set: { lacquerPlanId: null } },
        session ? { session } : {}
      );
    }
    return null;
  }

  if (plan.isClosed || plan.productionStatus === 'CLOSED' ||
    !isPrintingProcess(plan.process)) {
    if (plan._id) {
      await PrintingPlan.updateMany(
        { lacquerPlanId: plan._id, isDeleted: false },
        { $set: { isDeleted: true } },
        session ? { session } : {}
      );
    }
    return null;
  }

  let pToBeDone = plan.variantName || "";
  let tColor = "";
  if (plan.variantId) {
    let variantQuery = Variant.findOne({ _id: plan.variantId, isDeleted: { $ne: true } });
    if (session) variantQuery = variantQuery.session(session);
    const variant = await variantQuery;
    if (variant) {
      pToBeDone = variant.variantName || pToBeDone;
      tColor = variant.detectedTextColor || "";
    }
  }

  let specQuery = BottleSpec.findOne({ bottleName: plan.bottleName, isDeleted: false });
  if (session) specQuery = specQuery.session(session);
  let spec = await specQuery;
  if (!spec && plan.brandId) {
    let brandSpecQuery = BottleSpec.findOne({ bottleName: plan.bottleName, brandId: plan.brandId, isDeleted: false });
    if (session) brandSpecQuery = brandSpecQuery.session(session);
    spec = await brandSpecQuery;
  }
  if (!spec) {
    let plainBottleQuery = BottlePerBox.findOne({
      $or: [
        { plainBottleName: plan.bottleName.trim() },
        { bottleName: plan.bottleName.trim() },
        { bottleNames: plan.bottleName.trim() }
      ],
      isDeleted: false
    });
    if (session) plainBottleQuery = plainBottleQuery.session(session);
    const selectedPlainBottle = await plainBottleQuery;
    if (selectedPlainBottle?.bottleNames?.length > 0) {
      let selectedSpecQuery = BottleSpec.findOne({
        bottleName: { $in: selectedPlainBottle.bottleNames },
        brandId: plan.brandId,
        isDeleted: false
      });
      if (session) selectedSpecQuery = selectedSpecQuery.session(session);
      spec = await selectedSpecQuery;
    }
  }

  const shade = plan.coatingShade || plan.colour || "";
  let companyName = plan.companyName || "";
  if (!companyName && plan.companyId) {
    let companyQuery = Company.findById(plan.companyId).select("name");
    if (session) companyQuery = companyQuery.session(session);
    companyName = (await companyQuery.lean())?.name || "";
  }
  const keepLegacyStockSnapshot = String(companyName || "").toUpperCase().includes("SHRENO");
  const isPlainShade = String(shade || "").trim().toUpperCase() === "PLAIN";
  let plainStock = getStockCoatedQty(plan);
  if (isPlainShade && plan.process === 'P') {
    const liveStockRes = await computeLivePlainStock(
      plan.bottleName,
      (plan.stockSources || []).length > 0 ? plan.stockSources : [plan.companyId],
      plan.planDate
    );
    plainStock = Number(liveStockRes?.available ?? liveStockRes?.plainStock ?? liveStockRes) || 0;
  }
  const planData = typeof plan.toObject === 'function' ? plan.toObject() : plan;
  const targetIdentity = await buildLacquerPrintingIdentity({
    ...planData,
    variantName: pToBeDone,
    coatingShade: shade
  }, session, { includeDate: isPlainShade });

  let linkedQuery = PrintingPlan.findOne({ lacquerPlanId: plan._id, isDeleted: { $ne: true } });
  if (session) linkedQuery = linkedQuery.session(session);
  let existingPlan = await linkedQuery;
  let adoptedCandidateCount = 0;
  let leftUnlinkedCandidateCount = 0;
  let stockDisplayBeforeAdoption = null;

  if (!existingPlan && targetIdentity) {
    const matchingCandidates = [];
    const dateFilter = isPlainShade
      ? (() => {
        const { start, end } = getLacquerPrintingDayRange(plan.planDate);
        return { $gte: start, $lte: end };
      })()
      : undefined;
    let candidatesQuery = PrintingPlan.find({
      ...(dateFilter ? { planDate: dateFilter } : {}),
      companyId: plan.companyId,
      brandId: plan.brandId,
      isDeleted: { $ne: true },
    }).sort({ planDate: 1, createdAt: 1, _id: 1 });
    if (session) candidatesQuery = candidatesQuery.session(session);
    const candidates = await candidatesQuery;

    const activeLacquerIds = new Set();
    if (!isPlainShade) {
      const linkedLacquerIds = candidates
        .map(candidate => normalizeLacquerPrintingId(candidate.lacquerPlanId))
        .filter(Boolean);
      let activeLacquerQuery = LacquerPlan.find({
        _id: { $in: linkedLacquerIds },
        isDeleted: { $ne: true },
        isArchived: { $ne: true },
        isSoftRemoved: { $ne: true },
        isSibling: { $ne: true }
      }).select("_id");
      if (session) activeLacquerQuery = activeLacquerQuery.session(session);
      for (const lacquerPlan of await activeLacquerQuery.lean()) {
        activeLacquerIds.add(String(lacquerPlan._id));
      }
    }

    for (const candidate of candidates) {
      if (candidate?._id && String(candidate._id) === String(plan._id || "")) continue;
      const linkedLacquerId = normalizeLacquerPrintingId(candidate.lacquerPlanId);
      if (linkedLacquerId && activeLacquerIds.has(linkedLacquerId)) continue;
      const candidateIdentity = await buildLacquerPrintingIdentity(candidate, session, { includeDate: isPlainShade });
      if (candidateIdentity === targetIdentity) {
        matchingCandidates.push(candidate);
      }
    }

    matchingCandidates.sort((left, right) =>
      new Date(left.planDate || left.createdAt || 0) - new Date(right.planDate || right.createdAt || 0) ||
      new Date(left.createdAt || 0) - new Date(right.createdAt || 0) ||
      normalizeLacquerPrintingId(left._id).localeCompare(normalizeLacquerPrintingId(right._id))
    );

    if (matchingCandidates.length > 0) {
      existingPlan = matchingCandidates[0];
      adoptedCandidateCount = 1;
      leftUnlinkedCandidateCount = matchingCandidates.length - 1;
      if (!isPlainShade) {
        const {
          calculateCoatedStockLines,
          getPrintingStockWithAdjustment
        } = require("./printingPlan.controller");
        const previousStock = await calculateCoatedStockLines(
          existingPlan,
          null,
          session,
          null,
          { excludeLacquerPlanId: plan._id }
        );
        stockDisplayBeforeAdoption = Number(
          getPrintingStockWithAdjustment(existingPlan, previousStock).selectedAvailable
        );
        if (!Number.isFinite(stockDisplayBeforeAdoption)) {
          throw new Error("Could not calculate the existing Printing stock before Lacquer re-link.");
        }
      }
      existingPlan.lacquerPlanId = plan._id;
    }
  }

  if (existingPlan) {
    if (addOrderQtyOnAdoption && !plan.importedFromId && !isPlainShade &&
      adoptedCandidateCount > 0 && !orderQtyDeltaEntry && Number(plan.orderQty) > 0) {
      orderQtyDeltaEntry = {
        _id: new mongoose.Types.ObjectId(),
        qty: Number(plan.orderQty),
        at: plan.createdAt || new Date(),
        by: userId?.toString(),
        note: "Re-added from Lacquer Plan"
      };
    }
    existingPlan.planDate = plan.planDate;
    existingPlan.bottleName = plan.bottleName;
    existingPlan.companyId = plan.companyId;
    existingPlan.brandId = plan.brandId;
    if (plan.brandName) existingPlan.brandName = plan.brandName;
    existingPlan.coatingShade = shade;
    existingPlan.printingToBeDone = pToBeDone || existingPlan.printingToBeDone || "";
    existingPlan.printingVariant = pToBeDone || existingPlan.printingVariant || "";
    existingPlan.plainBottleStock = plainStock;
    existingPlan.process = plan.process;
    existingPlan.lacquerCoatingCompletedQty = getStockCoatedQty(plan);
    if (orderQtyDeltaEntry || removeOrderQtyEntry) {
      reconcileOrderQtyHistory(existingPlan, orderQtyDeltaEntry || removeOrderQtyEntry);
    }
    const activePrintingOrderEntries = (existingPlan.qtyEntries || [])
        .filter(entry => !entry.isDeleted && entry.subType === "order")
        .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);

    const initializePrintingOrderInitial = () => {
      if (existingPlan.orderQtyInitial === null || existingPlan.orderQtyInitial === undefined) {
        existingPlan.orderQtyInitial = (Number(existingPlan.orderQty) || 0) - activePrintingOrderEntries;
      }
    };

    let printingOrderChanged = false;
    if (orderQtyDeltaEntry) {
      initializePrintingOrderInitial();
      const delta = Number(orderQtyDeltaEntry.qty);
      const nextOrderQty = (Number(existingPlan.orderQty) || 0) + delta;
      if (!Number.isInteger(delta) || delta === 0 || nextOrderQty < 0) {
        const error = new Error("Order quantity cannot reduce the linked Printing total below zero.");
        error.statusCode = 400;
        throw error;
      }
      existingPlan.qtyEntries = Array.isArray(existingPlan.qtyEntries) ? existingPlan.qtyEntries : [];
      existingPlan.qtyEntries.push({
        _id: orderQtyDeltaEntry._id,
        type: "added",
        subType: "order",
        qty: delta,
        at: orderQtyDeltaEntry.at,
        by: orderQtyDeltaEntry.by,
        note: orderQtyDeltaEntry.note || "",
        runningTotal: nextOrderQty,
        isDeleted: false
      });
      existingPlan.orderQty = nextOrderQty;
      existingPlan.status = nextOrderQty > 0 && (Number(existingPlan.producedQty) || 0) >= nextOrderQty;
      printingOrderChanged = true;
    } else if (removeOrderQtyEntry) {
      existingPlan.qtyEntries = Array.isArray(existingPlan.qtyEntries) ? existingPlan.qtyEntries : [];
      const mirroredEntry = existingPlan.qtyEntries.find(entry =>
        entry._id?.toString() === removeOrderQtyEntry._id?.toString() &&
        entry.subType === "order" &&
        !entry.isDeleted
      );
      if (mirroredEntry) {
        initializePrintingOrderInitial();
        const delta = Number(removeOrderQtyEntry.qty) || 0;
        const nextOrderQty = (Number(existingPlan.orderQty) || 0) - delta;
        if (nextOrderQty < 0) {
          const error = new Error("Removing this entry would reduce the linked Printing total below zero.");
          error.statusCode = 400;
          throw error;
        }
        mirroredEntry.isDeleted = true;
        mirroredEntry.deletedAt = removeOrderQtyEntry.deletedAt || new Date();
        mirroredEntry.deletedBy = removeOrderQtyEntry.deletedBy || userId || "unknown";
        existingPlan.orderQty = nextOrderQty;
        existingPlan.status = nextOrderQty > 0 && (Number(existingPlan.producedQty) || 0) >= nextOrderQty;
        printingOrderChanged = true;
      }
    }

    if (!printingOrderChanged && syncOrderQty) {
      const printingOrderEntriesQty = (existingPlan.qtyEntries || [])
        .filter(entry => !entry.isDeleted && entry.subType === "order")
        .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
      existingPlan.orderQtyInitial = (Number(plan.orderQty) || 0) - printingOrderEntriesQty;
      existingPlan.orderQty = plan.orderQty;
      printingOrderChanged = true;
    }
    if (plan.boxQty !== undefined) existingPlan.boxQty = plan.boxQty;
    if (Number(existingPlan.boxQty) > 0) {
      existingPlan.noOfBoxes = Math.ceil((Number(existingPlan.orderQty) || 0) / Number(existingPlan.boxQty));
    }
    if (plan.remarks !== undefined) existingPlan.remarks = plan.remarks;
    if (plan.rowOrder !== undefined) existingPlan.rowOrder = plan.rowOrder;
    if (plan.rowSeq !== undefined) existingPlan.rowSeq = plan.rowSeq;
    if (plan.groupId !== undefined) existingPlan.groupId = plan.groupId;
    if (plan.importGroupId !== undefined) existingPlan.importGroupId = plan.importGroupId;
    if (plan.importGroupIndex !== undefined) existingPlan.importGroupIndex = plan.importGroupIndex;
    if (spec) existingPlan.itemId = spec._id;
    if (printingOrderChanged) {
      existingPlan.balanceToMake = calculateBalanceToMake(existingPlan.orderQty, existingPlan.producedQty);
    }
    existingPlan.isDeleted = false;
    await existingPlan.save(session ? { session } : undefined);
    if (adoptedCandidateCount > 0 && !isPlainShade) {
      const {
        calculateCoatedStockLines,
        getPrintingStockWithAdjustment
      } = require("./printingPlan.controller");
      const currentStock = await calculateCoatedStockLines(existingPlan, null, session);
      const liveStock = Number(getPrintingStockWithAdjustment(
        { ...existingPlan.toObject(), stockAdjustmentQty: null },
        currentStock
      ).selectedAvailable);
      if (!Number.isFinite(liveStock) || !Number.isFinite(stockDisplayBeforeAdoption)) {
        throw new Error("Could not calculate the Printing stock adjustment after Lacquer re-link.");
      }
      existingPlan.stockAdjustmentQty = stockDisplayBeforeAdoption - liveStock;
      await existingPlan.save(session ? { session } : undefined);
    }
    return { plan: existingPlan, adoptedCandidateCount, leftUnlinkedCandidateCount };
  }

  // Previous-day imports receive their Printing row from the separate Printing import.
  if (!shouldCreateLacquerPrintingRow(plan, existingPlan)) {
    return { plan: null, adoptedCandidateCount: 0, leftUnlinkedCandidateCount: 0 };
  }

  // Skip Printing row creation if explicitly requested (e.g., for Excel imports)
  if (skipPrintingCreation) {
    return { plan: null, adoptedCandidateCount: 0, leftUnlinkedCandidateCount: 0 };
  }

  const created = new PrintingPlan({
    lacquerPlanId: plan._id,
    planDate: plan.planDate,
    bottleName: plan.bottleName,
    itemId: spec ? spec._id : undefined,
    companyId: plan.companyId,
    brandId: plan.brandId,
    brandName: plan.brandName,
    rowOrder: plan.rowOrder !== undefined ? plan.rowOrder : 1,
    rowSeq: plan.rowSeq,
    groupId: plan.groupId,
    importGroupId: plan.importGroupId,
    importGroupIndex: plan.importGroupIndex,
    coatingShade: shade,
    printingToBeDone: pToBeDone,
    printingVariant: pToBeDone,
    textColor: tColor,
    plainBottleStock: plainStock,
    balanceToMake: calculateBalanceToMake(plan.orderQty, 0),
    producedQty: 0,
    process: plan.process,
    orderQty: plan.orderQty,
    lacquerCoatingCompletedQty: getStockCoatedQty(plan),
    boxQty: plan.boxQty,
    noOfBoxes: plan.noOfBoxes,
    status: plan.status !== false,
    remarks: plan.remarks,
    isDeleted: false,
    isEditedAfterImport: false,
    originalImportedValues: {
      orderQty: plan.orderQty,
      producedQty: 0,
      balanceToMake: 0,
      boxQty: plan.boxQty,
      noOfBoxes: plan.noOfBoxes,
      dispatchBalance: 0,
      soldQty: 0,
      readyBoxes: 0,
      ...(plainStock !== undefined ? { plainBottleStock: plainStock } : {}),
      remarks: plan.remarks,
      printingToBeDone: pToBeDone,
      printingVariant: "",
      textColor: tColor,
      coatingShade: shade
    }
  });
  await created.save(session ? { session } : undefined);
  return { plan: created, adoptedCandidateCount, leftUnlinkedCandidateCount };
};

const createPrintingPlanIfApplicable = syncPrintingPlanForLacquerPlan;

// ============= STOCK VALIDATION HELPERS =============
/**
 * Calculate available stock for a Plain Bottle considering allocations
 * @param {string} plainBottleName - Name of the plain bottle
 * @param {ObjectId} companyId - Company ID to scope the query
 * @param {Date} excludeDate - (optional) Date to exclude from allocation count
 * @returns {Promise<{totalStock, allocated, available, breakdown}>}
 */
const calculateAvailableStock = async (plainBottleName, companyId, excludeDate = null, planDate = null, excludePlanIds = null) => {
  try {
    if (!plainBottleName || !companyId) {
      return {
        totalStock: 0,
        openingStock: 0,
        totalCoatedToday: 0,
        allocated: 0,
        available: 0,
        breakdown: { lacquerPlans: 0, incomingPlan: 0, reserved: 0 }
      };
    }

    // 1. Get live shown stock computed as of target date (excluding excludePlanIds)
    const effectiveDate = planDate || (excludeDate ? new Date(excludeDate) : new Date());
    const availableStock = await computeLivePlainStock(plainBottleName, companyId, effectiveDate, excludePlanIds);
    const isPriorToOpening = Boolean(availableStock?.isPriorToOpening);
    const noTrackingStart = Boolean(availableStock?.noTrackingStart);
    const stockVal = Number(availableStock?.available ?? availableStock) || 0;
    const openVal = Number(availableStock?.openingStock ?? stockVal) || 0;

    return {
      totalStock: stockVal,
      openingStock: openVal,
      totalCoatedToday: 0,
      allocated: 0,
      available: stockVal,
      isPriorToOpening,
      noTrackingStart,
      breakdown: { lacquerPlans: 0, incomingPlan: 0, reserved: 0 }
    };
  } catch (error) {
    console.error('calculateAvailableStock error:', error);
    throw error;
  }
};

/**
 * Validate stock warning for a row
 * Rule: For a row, warning applies only when that row's own Order Qty > opening stock of its pool for that date.
 * Other rows' orders are never part of it. A blank or zero order never warns.
 * @param {string} plainBottleName - Name of the plain bottle
 * @param {ObjectId} companyId - Company ID
 * @param {number} orderQty - Quantity being ordered
 * @param {ObjectId} excludeRowId - (optional)
 * @param {Date|string} planDate - (optional) Target plan date
 * @param {Array|string} excludePlanIds - (optional)
 * @returns {Promise<{hasWarning, orderQty, availableStock, openingStock, overBy, details}>}
 */
const validateRowStockWarning = async (plainBottleName, companyId, orderQty, excludeRowId = null, planDate = null, excludePlanIds = null) => {
  try {
    const parsedOrder = parseFloat(orderQty) || 0;
    if (!plainBottleName || !companyId || parsedOrder <= 0) {
      return {
        hasWarning: false,
        orderQty: parsedOrder,
        availableStock: 0,
        openingStock: 0,
        overBy: 0,
        details: null
      };
    }

    let excludeDate = null;
    const effectiveExclude = excludePlanIds || excludeRowId;
    if (excludeRowId) {
      const rowToExclude = await LacquerPlan.findById(excludeRowId).select('planDate orderQty').lean();
      if (rowToExclude) {
        excludeDate = rowToExclude.planDate;
      }
    }

    const stock = await calculateAvailableStock(plainBottleName, companyId, excludeDate, planDate, effectiveExclude);
    const openingStock = stock.openingStock !== undefined ? stock.openingStock : stock.available;
    const skipWarning = Boolean(stock.isPriorToOpening || stock.noTrackingStart);
    const evalResult = evaluateStockWarning({
      orderTotal: parsedOrder,
      completedTotal: 0,
      availableStock: stock.available,
      skipWarning,
      completedLabel: "Coating completed",
      stockLabel: "Plain stock"
    });

    return {
      hasWarning: evalResult.hasWarning,
      orderQty: parsedOrder,
      availableStock: Number(stock.available) || 0,
      openingStock: Number(openingStock) || 0,
      overBy: evalResult.shortBy,
      warningMessage: evalResult.warningMessage,
      details: {
        totalStock: stock.totalStock,
        openingStock: Number(openingStock) || 0,
        totalCoatedToday: 0
      }
    };
  } catch (error) {
    console.error('validateRowStockWarning error:', error);
    throw error;
  }
};

const getReadyBoxFields = (row) => {
  const bottlePerBox = Number(row.boxQty);
  if (!Number.isFinite(bottlePerBox) || bottlePerBox <= 0) {
    return { readyBoxes: null, looseQty: null, showLooseQty: false };
  }

  const rawCoatedQty = getCoatedQty(row);
  const coatingCompletedQty = Number.isFinite(rawCoatedQty) ? rawCoatedQty : 0;
  const readyBoxes = Math.floor(coatingCompletedQty / bottlePerBox);
  const looseQty = coatingCompletedQty - (readyBoxes * bottlePerBox);

  return {
    readyBoxes,
    looseQty,
    showLooseQty: coatingCompletedQty !== 0
  };
};

const attachLacquerBottleBreakdowns = async plans => {
  const rows = (Array.isArray(plans) ? plans : [plans]).map(plan =>
    typeof plan.toObject === "function" ? plan.toObject() : plan
  );
  const breakdowns = await computePlanBottleBreakdowns(rows, {
    quantitySelector: getCoatedQty
  });
  const merged = rows.map((row, index) => ({ ...row, ...breakdowns[index] }));
  await attachChallanSoldAndPending(merged, "LacquerPlan");
  return merged;
};

const calculatePoolStockWarnings = async (
  targetRows,
  { planDate, draftRows = [], excludePlanIds = [], stockContext = null } = {}
) => {
  if (!Array.isArray(targetRows) || targetRows.length === 0) return [];

  const breakdownIndexes = [];
  const breakdownInputRows = [];
  targetRows.forEach((row, index) => {
    if (true) {
      breakdownIndexes.push(index);
      breakdownInputRows.push(row);
    }
  });
  const breakdownResults = await computePlanBottleBreakdowns(breakdownInputRows, {
    quantitySelector: getCoatedQty
  });
  const breakdownByIndex = new Map(breakdownIndexes.map((index, i) => [index, breakdownResults[i]]));

  const excludedIds = new Set(
    [
      ...(Array.isArray(excludePlanIds) ? excludePlanIds : String(excludePlanIds || "").split(",")),
      ...draftRows.map(r => r._id).filter(Boolean)
    ]
      .map(id => String(id?._id || id || "").trim())
      .filter(Boolean)
  );
  const dateStarts = new Map();
  for (const row of [...targetRows, ...draftRows]) {
    const date = new Date(row.planDate || planDate);
    if (!Number.isFinite(date.getTime())) continue;
    date.setUTCHours(0, 0, 0, 0);
    dateStarts.set(date.toISOString().slice(0, 10), date);
  }

  const [companies, brands, ...savedRowsByDate] = await Promise.all([
    Company.find({ isDeleted: { $ne: true } }).select("_id name").lean(),
    Brand.find({ isDeleted: { $ne: true } }).select("_id companyId").lean(),
    ...Array.from(dateStarts.values()).map(async start => {
      const end = new Date(start);
      end.setUTCHours(23, 59, 59, 999);
      return LacquerPlan.find({
        planDate: { $gte: start, $lte: end },
        isDeleted: { $ne: true },
        isArchived: { $ne: true },
        isSoftRemoved: { $ne: true },
        isSibling: { $ne: true }
      }).populate("brandId", "companyId").lean();
    })
  ]);
  const companyIdsByName = new Map(companies.map(company => [(company.name || "").trim().toLowerCase(), String(company._id)]));
  const companyIdsByBrand = new Map(brands.map(brand => [String(brand._id), String(brand.companyId)]));
  const canonicalBottleCache = new Map();
  const poolBottleCache = new Map();
  const dateKeys = Array.from(dateStarts.keys());
  const savedRows = savedRowsByDate.flatMap((rows, index) =>
    (rows || []).map(row => ({ row, dateKey: dateKeys[index] }))
  );

  const identityFor = async (row, fallbackDate) => {
    const date = new Date(row.planDate || fallbackDate);
    if (!Number.isFinite(date.getTime())) return null;
    const dateKey = date.toISOString().slice(0, 10);
    const directId = row.canonicalCompanyId?._id || row.canonicalCompanyId || row.companyId?._id || row.companyId;
    const brandRef = row.brandId?._id || row.brandId;
    const companyId = String(directId || row.brandId?.companyId?._id || row.brandId?.companyId ||
      companyIdsByBrand.get(String(brandRef || "")) ||
      companyIdsByName.get(String(row.companyName || "").trim().toLowerCase()) || "");
    const bottle = row.plainBottle || row.plainBottleName || row.bottleName;
    if (!companyId || !bottle) return null;
    const canonicalKey = `${companyId}::${normalizeBottleCanonical(bottle)}`;
    if (!canonicalBottleCache.has(canonicalKey)) {
      canonicalBottleCache.set(canonicalKey, resolveCanonicalPlainBottle(bottle, companyId));
    }
    const canonicalBottle = await canonicalBottleCache.get(canonicalKey);
    if (!canonicalBottle) return null;
    if (!poolBottleCache.has(canonicalKey)) {
      poolBottleCache.set(canonicalKey, require('../utils/stockRecompute').getPoolBottles(companyId, canonicalBottle));
    }
    const poolBottles = await poolBottleCache.get(canonicalKey);
    const poolKey = poolBottles.length > 1
      ? `conn_${poolBottles.map(member => member._id.toString()).sort().join('_')}`
      : normalizeBottleCanonical(canonicalBottle);
    return {
      dateKey,
      companyId,
      canonicalBottle,
      poolBottles,
      key: `${dateKey}::${companyId}::${poolKey}`
    };
  };

  const identityMap = new WeakMap();
  const getIdentity = async (row, fallbackDate) => {
    if (identityMap.has(row)) return identityMap.get(row);
    const identity = await identityFor(row, fallbackDate);
    identityMap.set(row, identity);
    return identity;
  };
  const candidatePools = new Map();
  const addCandidate = async (row, fallbackDate, isDraft) => {
    if (!isDraft && row._id && excludedIds.has(String(row._id))) return;
    const identity = await getIdentity(row, fallbackDate);
    if (!identity) return;
    if (!candidatePools.has(identity.key)) candidatePools.set(identity.key, { identity, rows: [] });
    candidatePools.get(identity.key).rows.push(row);
  };

  await Promise.all(savedRows.map(({ row, dateKey }) => addCandidate(row, dateStarts.get(dateKey), false)));
  await Promise.all(draftRows.map(row => addCandidate(row, planDate, true)));

  const targetPoolKeys = new Set(
    (await Promise.all(targetRows.map(row => getIdentity(row, planDate))))
      .filter(Boolean)
      .map(identity => identity.key)
  );
  const warningByPool = new Map();
  const reqStockContext = stockContext || new Map();
  const { getStockVersion } = require("../utils/erpCache");
  const stockContextVersion = getStockVersion();
  if (reqStockContext.get("stockVersion") !== stockContextVersion) {
    [
      "openingStockMap",
      "incomingStockDocs",
      "incomingStockCoverage",
      "lacquerPlanDocs",
      "printingPlanDocs",
      "planBatchCoverage",
    ].forEach(key => reqStockContext.delete(key));
    reqStockContext.set("stockVersion", stockContextVersion);
  }
  const { loadOpeningStockBatch, getPoolBottles, getCompaniesWithBottleIncoming } = require("../utils/stockRecompute");
  const opKeys = [];
  const seenOpKeys = new Set();
  for (const [key, pool] of candidatePools.entries()) {
    if (!targetPoolKeys.has(key)) continue;
    const bottleMaster = await resolveBottlePerBoxDoc(pool.identity.canonicalBottle);
    if (!bottleMaster) continue;
    const cids = new Set();
    if (pool.identity.companyId && mongoose.Types.ObjectId.isValid(String(pool.identity.companyId))) {
      cids.add(String(pool.identity.companyId));
    }
    for (const row of (pool.rows || [])) {
      for (const s of (row.stockSources || [])) {
        const sid = s?._id || s;
        if (sid && mongoose.Types.ObjectId.isValid(String(sid))) cids.add(String(sid));
      }
      for (const a of [...(row.stockAllocation || []), ...(row.stockAllocationInitial || [])]) {
        const aid = a?.companyId?._id || a?.companyId;
        if (aid && mongoose.Types.ObjectId.isValid(String(aid))) cids.add(String(aid));
      }
    }
    const poolBottles = await getPoolBottles(pool.identity.companyId, bottleMaster);
    const bottlesToLoad = Array.isArray(poolBottles) && poolBottles.length > 0 ? poolBottles : [bottleMaster];
    const dynSuppliers = await getCompaniesWithBottleIncoming(
      bottlesToLoad.map(b => b._id),
      dateStarts.get(pool.identity.dateKey)
    );
    for (const sup of (dynSuppliers || [])) {
      if (sup?._id) cids.add(String(sup._id));
    }
    for (const cid of cids) {
      for (const b of bottlesToLoad) {
        const opK = `${cid}:${b._id}`;
        if (!seenOpKeys.has(opK)) {
          seenOpKeys.add(opK);
          opKeys.push({
            key: opK,
            companyId: cid,
            bottleId: b._id,
            canonicalName: b.plainBottleName || b.bottleName
          });
        }
      }
    }
  }
  if (opKeys.length > 0) {
    const openingStockMap = await loadOpeningStockBatch(opKeys);
    reqStockContext.set('openingStockMap', openingStockMap);
    const Incoming = require("../models/Incoming");
    const incCompOids = [...new Set(opKeys.map(k => String(k.companyId)))].map(id => new mongoose.Types.ObjectId(id));
    const incBottleOids = [...new Set(opKeys.map(k => String(k.bottleId)))].map(id => new mongoose.Types.ObjectId(id));
    const [incomingStockDocs, lacquerPlanDocs, printingPlanDocs] = await Promise.all([
      Incoming.find({
        isDeleted: { $ne: true },
        isImported: { $ne: true },
        billToId: { $in: incCompOids },
        "items.bottleId": { $in: incBottleOids }
      })
        .select("billToId documentDate date createdAt isImported items.bottleId items.box items.qty items.totalQty")
        .lean(),
      LacquerPlan.find({
        isDeleted: { $ne: true },
        $or: [
          { canonicalCompanyId: { $in: incCompOids } },
          { companyId: { $in: incCompOids } },
          { stockSources: { $in: incCompOids } },
          { "stockAllocation.companyId": { $in: incCompOids } }
        ]
      }).lean(),
      PrintingPlan.find({
        isDeleted: { $ne: true },
        $or: [
          { canonicalCompanyId: { $in: incCompOids } },
          { companyId: { $in: incCompOids } },
          { stockSources: { $in: incCompOids } },
          { "stockAllocation.companyId": { $in: incCompOids } }
        ]
      }).lean()
    ]);
    reqStockContext.set('incomingStockDocs', incomingStockDocs);
    reqStockContext.set('incomingStockCoverage', {
      companyIds: new Set(incCompOids.map(id => String(id))),
      bottleIds: new Set(incBottleOids.map(id => String(id))),
      complete: true
    });
    reqStockContext.set('lacquerPlanDocs', lacquerPlanDocs);
    reqStockContext.set('printingPlanDocs', printingPlanDocs);
    reqStockContext.set('planBatchCoverage', {
      companyIds: new Set(incCompOids.map(id => String(id))),
      complete: true
    });
  }
  await Promise.all(Array.from(candidatePools.entries()).map(async ([key, pool]) => {
    if (!targetPoolKeys.has(key)) return;
    const bottleMaster = await resolveBottlePerBoxDoc(pool.identity.canonicalBottle);
    if (!bottleMaster) {
      const stockResolutionWarning = `Live plain stock is unavailable because "${pool.identity.canonicalBottle}" is not in the Bottle Per Box master.`;
      console.warn(`[Lacquer Plan stock unavailable] ${stockResolutionWarning}`);
      warningByPool.set(key, {
        stockWarning: false,
        poolOrderTotal: pool.rows.reduce((total, row) => total + (Number(row.orderQty) || 0), 0),
        poolCompletedTotal: pool.rows.reduce((total, row) => total + getStockCoatedQty(row, row.draftKey !== undefined), 0),
        openingStock: null,
        poolPlainStock: null,
        shortBy: 0,
        warningMessage: stockResolutionWarning,
        stockResolutionWarning,
        sourceStockBreakdown: [],
        lines: [],
        linesInUse: [],
        poolKey: key,
        badgeText: "",
        badgeCompanies: []
      });
      return;
    }
    const stockRows = pool.rows.map(row => ({
      ...row,
      companyId: row.canonicalCompanyId || row.companyId || companyIdsByBrand.get(String(row.brandId?._id || row.brandId || "")) || pool.identity.companyId
    }));
    const stock = await computeSelectedPlainStock(
      pool.identity.canonicalBottle,
      stockRows,
      dateStarts.get(pool.identity.dateKey),
      Array.from(excludedIds),
      null,
      { stockContext: reqStockContext }
    );
    const openingStock = Number.isFinite(Number(stock.openingStock)) ? Number(stock.openingStock) : null;
    const rawLines = stock?.stock?.lines || stock?.lines || [];

    // Deduct form's unsaved coating/rejection from lines
    const openingImportTime = stock?.openingImportTime ||
      (stock?.stock?.sources || stock?.sources || [])
        .map(source => source.openingImportTime)
        .find(Boolean) || null;
    const { lines: updatedLines } = await deductDraftQuantitiesFromLines(rawLines, draftRows, {
      openingTime: openingImportTime
    });

    // Lines used by the group's rows (union of their stored lines)
    const usedLineKeys = new Set();
    for (const r of pool.rows) {
      if (Array.isArray(r.lines) && r.lines.length > 0) {
        for (const l of r.lines) {
          if (l.totalQty > 0 || l.carriedQty > 0 || l.newQty > 0) {
            const matched = updatedLines.find(ul =>
              (l.key && ul.key === l.key) ||
              (ul.companyId === l.companyId && ((l.bottleId && ul.bottleId === l.bottleId) || (l.bottleName && ul.bottleName === l.bottleName)))
            );
            if (matched) usedLineKeys.add(matched.key);
          }
        }
      }
      if (Array.isArray(r.stockAllocation) && r.stockAllocation.length > 0) {
        r.stockAllocation.forEach((a, aIdx) => {
          if (Number(a.qty) > 0) {
            const aCid = (a.companyId?._id || a.companyId)?.toString();
            const aBid = (a.bottleId?._id || a.bottleId)?.toString() ||
              (r.bottleSplits && r.bottleSplits[aIdx]?.bottleId ? (r.bottleSplits[aIdx].bottleId._id || r.bottleSplits[aIdx].bottleId).toString() : null);
            const aBname = a.bottleName || (r.bottleSplits && r.bottleSplits[aIdx]?.bottleName);
            const matched = updatedLines.find(l =>
              l.companyId === aCid && ((aBid && l.bottleId === aBid) || (aBname && (l.bottleName === aBname || l.label?.includes(aBname))))
            );
            if (matched) {
              usedLineKeys.add(matched.key);
            } else if (!aBid && !aBname) {
              const fallback = updatedLines.find(l => l.companyId === aCid);
              if (fallback) usedLineKeys.add(fallback.key);
            }
          }
        });
      }
      if (Array.isArray(r.bottleSplits) && r.bottleSplits.length > 0) {
        for (const bs of r.bottleSplits) {
          if (Number(bs.qty) > 0) {
            const bsBid = (bs.bottleId?._id || bs.bottleId)?.toString();
            const matched = updatedLines.find(l =>
              (bsBid && l.bottleId === bsBid) ||
              (bs.bottleName && (l.bottleName === bs.bottleName || l.label?.includes(bs.bottleName)))
            );
            if (matched) usedLineKeys.add(matched.key);
          }
        }
      }
      if (Array.isArray(r.carriedStockAllocation) && r.carriedStockAllocation.length > 0) {
        for (const ca of r.carriedStockAllocation) {
          if (Number(ca.qty) > 0) {
            const caCid = (ca.companyId?._id || ca.companyId)?.toString();
            const caBid = (ca.bottleId?._id || ca.bottleId)?.toString();
            const matched = updatedLines.find(l =>
              l.companyId === caCid && ((caBid && l.bottleId === caBid) || (ca.bottleName && (l.bottleName === ca.bottleName || l.label?.includes(ca.bottleName))))
            );
            if (matched) usedLineKeys.add(matched.key);
          }
        }
      }
      if (r.stockLineKeys) {
        String(r.stockLineKeys).split(',').map(s => s.trim()).filter(Boolean).forEach(k => usedLineKeys.add(k));
      } else if (Array.isArray(r.stockSources) && r.stockSources.length > 0) {
        const srcSet = new Set(r.stockSources.map(s => String(s?._id || s || "").trim()).filter(Boolean));
        updatedLines.forEach(l => {
          if (srcSet.has(String(l.companyId))) usedLineKeys.add(l.key);
        });
      }
    }
    if (Array.isArray(stock?.selectedLineKeys)) {
      stock.selectedLineKeys.forEach(k => {
        if (k) usedLineKeys.add(String(k));
      });
    }
    if (usedLineKeys.size === 0) {
      const targetLines = updatedLines.filter(l => l.companyId === pool.identity.companyId || l.isDefault);
      (targetLines.length > 0 ? targetLines : updatedLines).forEach(l => usedLineKeys.add(l.key));
    }

    const linesInUse = updatedLines.filter(l => usedLineKeys.has(l.key));
    const poolPlainStock = linesInUse.length > 0
      ? linesInUse.reduce((sum, l) => sum + (Number(l.available) || 0), 0)
      : (updatedLines.length > 0
        ? updatedLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0)
        : (Number.isFinite(Number(stock.plainStock)) ? Number(stock.plainStock) : null));

    const poolOpeningStock = linesInUse.length > 0
      ? linesInUse.reduce((sum, l) => sum + (Number(l.openingStock) || 0), 0)
      : (openingStock !== null ? openingStock : null);

    const isPriorToOpening = Boolean(stock?.isPriorToOpening || stock?.stock?.isPriorToOpening || (linesInUse.length > 0 && linesInUse.some(l => l.isPriorToOpening)));
    const skipWarning = isPriorToOpening;

    const distinctCompaniesInUse = Array.from(new Set(linesInUse.map(l => l.companyName).filter(Boolean)));
    const badgeText = distinctCompaniesInUse.length > 1 ? distinctCompaniesInUse.join(' + ') : (distinctCompaniesInUse[0] || '');

    const poolOrderTotal = pool.rows.reduce((total, row) => total + (Number(row.orderQty) || 0), 0);
    const poolCompletedTotal = pool.rows.reduce((total, row) => total + getStockCoatedQty(row, row.draftKey !== undefined), 0);
    const sourceStockBreakdown = (stock?.sources || []).map(source => ({
      companyId: String(source.companyId || ""),
      companyName: source.companyName || "Company",
      openingStock: Math.max(Number(source.openingStock) || 0, Number(source.plainStock) || 0),
      plainStock: Number(source.plainStock) || 0
    }));
    const sourceMessage = sourceStockBreakdown
      .map(source => `${source.companyName}: ${source.plainStock}`)
      .join(" · ");
    const evalResult = evaluateStockWarning({
      orderTotal: poolOrderTotal,
      completedTotal: poolCompletedTotal,
      availableStock: poolPlainStock,
      skipWarning,
      completedLabel: "Coating completed",
      stockLabel: "Plain stock",
      sourceMessage
    });
    const stockWarning = evalResult.stockWarning;
    const shortBy = evalResult.shortBy;
    const warningMessage = evalResult.warningMessage;
    warningByPool.set(key, {
      stockWarning,
      poolOrderTotal,
      poolCompletedTotal,
      need: evalResult.need,
      openingStock: poolOpeningStock,
      poolPlainStock,
      shortBy,
      warningMessage,
      sourceStockBreakdown,
      lines: updatedLines,
      linesInUse,
      poolKey: key,
      badgeText,
      badgeCompanies: distinctCompaniesInUse
    });
  }));

  return Promise.all(targetRows.map(async (row, index) => {
    const identity = await getIdentity(row, planDate);
    const warning = identity ? warningByPool.get(identity.key) : null;
    const result = warning || {
      stockWarning: false,
      poolOrderTotal: 0,
      openingStock: null,
      poolPlainStock: null,
      shortBy: 0,
      warningMessage: "",
      sourceStockBreakdown: [],
      lines: []
    };

    const rowLineKeys = (row.stockLineKeys ? String(row.stockLineKeys).split(',') : []).map(s => s.trim()).filter(Boolean);
    let checkedLines = [];
    if (warning?.lines && warning.lines.length > 0) {
      if (rowLineKeys.length > 0) {
        checkedLines = warning.lines.filter(l => rowLineKeys.includes(l.key));
      }
      if (checkedLines.length === 0 && warning.lines.length > 1) {
        const planSources = new Set((Array.isArray(row.stockSources) && row.stockSources.length > 0 ? row.stockSources : [row.canonicalCompanyId || row.companyId]).map(s => (s?._id || s)?.toString()).filter(Boolean));
        const sourceMatched = warning.lines.filter(l => planSources.has(String(l.companyId)));
        checkedLines = sourceMatched.length > 0 ? sourceMatched : warning.lines;
      }
      if (checkedLines.length === 0 && Array.isArray(row.stockAllocation) && row.stockAllocation.length > 0) {
        checkedLines = warning.lines.filter(l => row.stockAllocation.some(a => {
          const aCid = (a.companyId?._id || a.companyId)?.toString();
          const aBid = (a.bottleId?._id || a.bottleId)?.toString();
          return aCid === l.companyId && (!l.bottleId || !aBid || aBid === l.bottleId || a.bottleName === l.bottleName);
        }));
      }
      if (checkedLines.length === 0) {
        checkedLines = (warning?.linesInUse && warning.linesInUse.length > 0) ? warning.linesInUse : warning.lines.filter(l => l.isDefault);
      }
      if (checkedLines.length === 0) {
        checkedLines = [warning.lines[0]];
      }
    }

    const rowPlainStock = checkedLines.length > 0
      ? checkedLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0)
      : (result.poolPlainStock !== null && result.poolPlainStock !== undefined ? result.poolPlainStock : null);

    const warnedRow = {
      ...row,
      ...result,
      stockResolutionWarning: result.stockResolutionWarning || null,
      lines: warning?.lines || [],
      checkedLines,
      checkedLineKeys: checkedLines.map(l => l.key),
      ...(breakdownByIndex.get(index) || getReadyBoxFields(row)),
      isYellow: result.stockWarning,
      stockWarningTooltip: result.warningMessage,
      groupStockWarning: result.stockWarning,
      groupStockWarningTooltip: result.warningMessage,
      poolOpeningStock: result.openingStock,
      poolTotalOrder: result.poolOrderTotal,
      badgeText: result.badgeText || '',
      badgeCompanies: result.badgeCompanies || [],
      ...(row.draftKey !== undefined ? {} : { warningRowIndex: index })
    };
    if (rowPlainStock !== null && rowPlainStock !== undefined) {
      warnedRow.plainStock = rowPlainStock;
      warnedRow.livePlainStock = rowPlainStock;
      warnedRow.remainingPlainStock = rowPlainStock;
      warnedRow.availableStock = rowPlainStock;
      warnedRow.plainBottleStock = rowPlainStock;
      warnedRow.plainBottleStockDisplay = rowPlainStock;
    }
    return warnedRow;
  }));
};

/**
 * Validates that the sum of Coating Completed Qty of all rows in the submission
 * for each pool (company + plain bottle) does not exceed available plain bottle stock.
 */
const validateCoatedQtyLimit = async (items, excludePlanIds = null) => {
  const pools = new Map();

  for (const item of items) {
    if (!item) continue;
    const compId = (item.canonicalCompanyId || (item.companyId?._id || item.companyId) || '').toString();
    const rawBottle = (item.plainBottle || item.plainBottleName || item.bottleName || '').trim();
    if (!compId || !rawBottle) continue;

    const canonicalBottle = await resolveCanonicalPlainBottle(rawBottle, compId);
    const rawCoated = getCoatedQty(item);
    const carriedCoated = Number(item.carriedFromCoatedQty) || 0;
    const newCoated = Math.max(0, rawCoated - carriedCoated);
    const dateStr = item.planDate ? new Date(item.planDate).toISOString().split('T')[0] : '';
    const poolKey = `${compId}::${canonicalBottle}::${dateStr}`;

    if (!pools.has(poolKey)) {
      let rawSources = (item.stockSources || []).map(s => s ? (s._id || s).toString() : null).filter(Boolean);
      if (rawSources.length === 0) rawSources = [compId];
      pools.set(poolKey, {
        companyId: compId,
        bottleName: canonicalBottle,
        planDate: item.planDate,
        stockSources: rawSources,
        totalCoated: 0
      });
    }
    pools.get(poolKey).totalCoated += newCoated;
  }

  for (const [key, pool] of pools.entries()) {
    if (pool.totalCoated > 0) {
      const stock = await computeLivePlainStock(pool.bottleName, pool.stockSources || pool.companyId, pool.planDate, excludePlanIds);
      const available = stock.available !== undefined ? stock.available : (stock.plainStock !== undefined ? stock.plainStock : stock);
      if (!stock.isPriorToOpening && !stock.noTrackingStart && pool.totalCoated > available) {
        const displayAvailable = Math.max(0, Number(available) || 0);
        const breakdownParts = (stock.sources || []).map(s => `${s.companyName}: ${Math.max(0, Number(s.available) || 0)}`);
        const breakdownText = breakdownParts.length > 0 ? `<${breakdownParts.join(', ')}>` : '';
        return {
          exceeded: true,
          available: displayAvailable,
          totalCoated: pool.totalCoated,
          plainBottle: pool.bottleName,
          message: breakdownText
            ? `Only ${displayAvailable} bottles available from the selected stock (${breakdownText})`
            : `Only ${displayAvailable} bottles available for ${pool.bottleName} (this entry adds up to ${pool.totalCoated}).`
        };
      }
    }
  }

  return null;
};

const assignGroupsAndSequences = async (items) => {
  const groupSeqMap = new Map();
  const promptJGroupMap = new Map();

  for (const item of items) {
    if (!item) continue;
    // 1. Legacy groupKey & rowSeq (for backward compatibility)
    const gKey = await computePlanGroupKey(item);
    item.groupKey = gKey;
    if (!groupSeqMap.has(gKey)) {
      const existingPlans = await LacquerPlan.find({ groupKey: gKey, isDeleted: false }).sort({ rowSeq: 1 });
      const maxSeq = existingPlans.length > 0 ? Math.max(...existingPlans.map(p => p.rowSeq || 0)) : 0;
      groupSeqMap.set(gKey, maxSeq);
    }
    const nextSeq = groupSeqMap.get(gKey) + 1;
    groupSeqMap.set(gKey, nextSeq);
    item.rowSeq = nextSeq;

    // 2. Prompt J groupId & rowOrder (same company, brand, and date joins existing group, next rowOrder)
    const dateStr = item.planDate ? new Date(item.planDate).toISOString().split('T')[0] : '';
    const compId = (item.canonicalCompanyId || (item.companyId?._id || item.companyId) || item.companyName || 'UNASSIGNED').toString().trim();
    const brandId = (item.brandId?._id || item.brandId || item.brandName || 'UNASSIGNED').toString().trim();
    const jKey = `${dateStr}__${compId}__${brandId}`;

    if (!promptJGroupMap.has(jKey)) {
      let existingGroupId = null;
      let maxOrder = 0;

      if (item.planDate && (item.companyId || item.companyName)) {
        const startOfDay = new Date(item.planDate);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(item.planDate);
        endOfDay.setUTCHours(23, 59, 59, 999);

        const q = {
          isDeleted: false,
          planDate: { $gte: startOfDay, $lte: endOfDay }
        };
        if (item.companyId) {
          q.companyId = item.companyId;
        } else if (item.companyName) {
          q.companyName = item.companyName;
        }
        if (item.brandId) {
          q.brandId = item.brandId;
        } else if (item.brandName) {
          q.brandName = item.brandName;
        }

        const existingPromptJPlans = await LacquerPlan.find(q).sort({ rowOrder: 1, rowSeq: 1 }).lean();
        for (const p of existingPromptJPlans) {
          if (p.groupId && !existingGroupId) {
            existingGroupId = p.groupId;
          }
          const ord = Number(p.rowOrder ?? p.rowSeq ?? 0);
          if (ord > maxOrder) maxOrder = ord;
        }
      }

      const assignedGroupId = existingGroupId || `grp_${jKey}`;
      promptJGroupMap.set(jKey, { groupId: assignedGroupId, maxOrder });
    }

    const jTracker = promptJGroupMap.get(jKey);
    jTracker.maxOrder += 1;
    item.groupId = item.groupId || jTracker.groupId;
    item.rowOrder = jTracker.maxOrder;
  }
};

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Synchronizes remaining plain stock across ALL plans sharing the same canonical bottle
 * and company on a given planDate.
 */
// Date-isolated stock synchronization:
// Recomputes and updates stored plainStock snapshot ONLY for plans with planDate >= targetDate
// for the given canonical plain bottle and company pool.
// Older plans (planDate < startOfDay(targetDate)) are NEVER queried for update and NEVER modified.
async function syncSameDayPlansPlainStock(bottleName, companyId, planDate, userId = null) {
  try {
    if (!bottleName || !companyId || !planDate) return;

    const startOfDay = new Date(planDate);
    startOfDay.setUTCHours(0, 0, 0, 0);

    const canonicalBottle = await resolveCanonicalPlainBottle(bottleName, companyId);
    if (!canonicalBottle) return;

    const nameTrimmed = String(canonicalBottle).trim();
    const bp = await BottlePerBox.findOne({
      $or: [
        { bottleName: { $regex: new RegExp("^" + escapeRegex(nameTrimmed) + "$", "i") } },
        { plainBottleName: { $regex: new RegExp("^" + escapeRegex(nameTrimmed) + "$", "i") } },
        { bottleNames: { $regex: new RegExp("^" + escapeRegex(nameTrimmed) + "$", "i") } }
      ],
      isDeleted: false
    });

    const names = Array.from(new Set([
      nameTrimmed,
      String(bottleName).trim(),
      bp?.bottleName,
      bp?.plainBottleName,
      ...(bp?.bottleNames || [])
    ].filter(Boolean).map(n => String(n).trim())));

    const bottleRegexes = names.map(n => new RegExp("^" + escapeRegex(n) + "$", "i"));
    const bottleMatchCondition = {
      $or: [
        { bottleName: { $in: bottleRegexes } },
        { plainBottle: { $in: bottleRegexes } }
      ]
    };

    let compCondition = { companyId: companyId };
    const cidStr = (companyId._id || companyId).toString();
    if (mongoose.Types.ObjectId.isValid(cidStr)) {
      compCondition = {
        $or: [
          { companyId: new mongoose.Types.ObjectId(cidStr) },
          { canonicalCompanyId: new mongoose.Types.ObjectId(cidStr) }
        ]
      };
    }

    // Find all distinct planDates >= startOfDay for this pool (date-isolated: older plans never queried)
    const affectedPlans = await LacquerPlan.find({
      planDate: { $gte: startOfDay },
      ...compCondition,
      ...bottleMatchCondition,
      isDeleted: false
    }).select('planDate').lean();

    const distinctDates = Array.from(new Set(affectedPlans.map(p => {
      const d = new Date(p.planDate);
      return d.toISOString().split('T')[0];
    })));

    for (const dStr of distinctDates) {
      const dDate = new Date(dStr);
      const dStart = new Date(dDate);
      dStart.setUTCHours(0, 0, 0, 0);
      const dEnd = new Date(dDate);
      dEnd.setUTCHours(23, 59, 59, 999);

      const stockRes = await computeLivePlainStock(canonicalBottle, companyId, dDate);
      const remainingPlainStock = stockRes.plainStock !== undefined ? stockRes.plainStock : Number(stockRes);

      await LacquerPlan.updateMany(
        {
          planDate: { $gte: dStart, $lte: dEnd },
          ...compCondition,
          ...bottleMatchCondition,
          isDeleted: false
        },
        { $set: { plainStock: remainingPlainStock } }
      );
    }

    // Also recompute overall live plain bottle stock document
    await recomputePlainStock(canonicalBottle, companyId, userId);
  } catch (err) {
    console.error("Error in syncSameDayPlansPlainStock:", err);
  }
}

// Create Plan
exports.createPlan = async (req, res) => {
  try {
    const submissionItems = Array.isArray(req.body) ? req.body : [req.body];

    // ENSURE VARIANT NAME IS SET for coloured stock matching
    // This is critical: without variantName/printingToBeDone set on Lacquer Plans,
    // stock calculation cannot differentiate between variants of the same bottle+shade combination
    for (const item of submissionItems) {
      delete item.manualSoldQty;
      delete item.manualPendingQty;
      delete item.manualBaseReadyQty;
      delete item.manualBaseReadyBreakdown;
      // If variantName is not set, try to get it from other variant fields
      if (!item.variantName && item.printingToBeDone) {
        item.variantName = item.printingToBeDone;
      }
      if (!item.variantName && item.printingVariant) {
        item.variantName = item.printingVariant;
      }
      if (!item.variantName && item.variantId) {
        // Load variant name from ID
        const variant = await Variant.findById(item.variantId).select("variantName").lean();
        if (variant) {
          item.variantName = variant.variantName;
        }
      }
    }

    // Validate stock allocation and source eligibility first
    for (const item of submissionItems) {
      const c = getCoatedQty(item);
      item.coatingCompletedQty = c;
      item.coatedQty = c;
      const allocRes = await validateStockAllocation(
        item.planDate,
        item.bottleName,
        item.companyId,
        item.stockSources,
        c,
        item.stockAllocation,
        null,
        null,
        item.carriedStockAllocation,
        { includeNonSupplierSources: true }
      );
      item.stockSources = allocRes.stockSources;
      item.stockAllocation = allocRes.stockAllocation;
      if (c > 0) {
        item.stockAllocationInitial = allocRes.stockAllocation;
        item.coatedQtyInitial = c;
      }
    }

    const coatedLimitError = await validateCoatedQtyLimit(submissionItems, null);
    if (coatedLimitError) {
      return res.status(400).json({
        success: false,
        message: coatedLimitError.message,
        available: coatedLimitError.available,
        totalCoated: coatedLimitError.totalCoated
      });
    }

    // Assign groupKey and sequential rowSeq per group
    await assignGroupsAndSequences(submissionItems);

    if (Array.isArray(req.body)) {
      const comboSet = new Set();

      for (const item of req.body) {
        await validatePlanCompanyBottleVariant(item, false);

        // Stock warning validation for array input
        if (item.orderQty && item.bottleName && item.companyId) {
          const warning = await validateRowStockWarning(
            item.bottleName,
            item.companyId,
            item.orderQty,
            null
          );

          // If warning is triggered, record details but never block saving
          if (warning.hasWarning) {
            item.stockWarningAcknowledged = true;
            item.acknowledgedAt = new Date();
            item.stockWarningDetails = warning;
          }
        }

        if (item.planDate && item.companyId && item.bottleName) {
          const varPart = item.variantId ? item.variantId.toString() : (item.colour || item.coatingShade || 'none').trim().toLowerCase();
          const brandPart = item.brandId ? item.brandId.toString() : '';
          const comboKey = `${item.planDate}-${item.companyId.toString()}-${brandPart}-${item.bottleName.trim().toLowerCase()}-${varPart}`;
          if (comboSet.has(comboKey)) {
            throw new Error(`Duplicate entry found in submission for Bottle: ${item.bottleName}`);
          }
          comboSet.add(comboKey);

          // Check DB for duplicates
          const startOfDay = new Date(item.planDate);
          startOfDay.setUTCHours(0, 0, 0, 0);
          const endOfDay = new Date(item.planDate);
          endOfDay.setUTCHours(23, 59, 59, 999);

          const dupQuery = {
            planDate: { $gte: startOfDay, $lte: endOfDay },
            companyId: item.companyId,
            bottleName: { $regex: new RegExp("^" + item.bottleName.trim() + "$", "i") },
            isDeleted: false
          };
          if (item.brandId) dupQuery.brandId = item.brandId;
          if (item.variantId) {
            dupQuery.variantId = item.variantId;
          } else {
            dupQuery.variantId = { $in: [null, undefined] };
            const shade = item.colour || item.coatingShade;
            if (shade) {
              dupQuery.$or = [{ colour: shade }, { coatingShade: shade }];
            }
          }

          const existing = await LacquerPlan.findOne(dupQuery).populate('variantId', 'variantName');
          if (existing) {
            const vName = existing.variantId?.variantName || (existing.variantId ? (await Variant.findById(existing.variantId))?.variantName : '') || item.variantName;
            const shade = item.colour || item.coatingShade || existing.colour || existing.coatingShade;
            const detail = vName ? `with variant "${vName}"` : (shade ? `with shade "${shade}"` : 'with this variant');
            throw new Error(`A plan for Bottle "${item.bottleName}" ${detail} already exists for this date, company and brand.`);
          }
        }
      }
      for (const item of req.body) {
        const c = getCoatedQty(item);
        item.stockCoatedQty = c;
        const o = Number(item.orderQty) || 0;
        item.balanceToMake = calculateBalanceToMake(o, c);
        item.status = (Number(o) > 0 && Number(c) >= Number(o));
      }
      let plans;
      const printingSyncResults = [];
      if (req.body.some(isPrintingSyncProcess)) {
        const lacquerDocs = req.body.map(item => new LacquerPlan(item));
        await withLacquerPrintingCompensation(lacquerDocs, async session => {
          plans = await LacquerPlan.insertMany(
            lacquerDocs,
            session ? { session } : undefined
          );
          for (const plan of plans) {
            printingSyncResults.push(await createPrintingPlanIfApplicable(plan, req.user?._id, {
              session,
              addOrderQtyOnAdoption: true
            }));
          }
        });
      } else {
        plans = await LacquerPlan.insertMany(req.body);
      }
      for (const plan of plans) {
        await syncLacquerPlanStockDeduction(plan, Math.max(0, getCoatedQty(plan) - Number(plan.carriedFromCoatedQty || 0)), req.user?._id);

        await replayStockAllocations(
          plan.bottleName,
          plan.planDate,
          [plan.companyId, ...(plan.stockSources || [])],
          req.user?._id
        );
      }

      // Sync live remaining plain stock across all plans on this day
      const uniqueSyncKeys = new Map();
      for (const plan of plans) {
        const pBottle = (plan.plainBottle || plan.bottleName || '').trim();
        const pComp = plan.canonicalCompanyId || plan.companyId;
        if (pBottle && pComp && plan.planDate) {
          const k = `${pComp.toString()}::${pBottle}::${new Date(plan.planDate).toISOString().split('T')[0]}`;
          if (!uniqueSyncKeys.has(k)) {
            uniqueSyncKeys.set(k, { bottleName: pBottle, companyId: pComp, planDate: plan.planDate });
          }
        }
      }

      for (const { bottleName, companyId, planDate } of uniqueSyncKeys.values()) {
        await syncSameDayPlansPlainStock(bottleName, companyId, planDate, req.user?._id);
      }

      const responsePlans = await attachLacquerBottleBreakdowns(plans);
      return res.status(201).json({
        success: true,
        data: responsePlans,
        printingSync: printingSyncResults
          .filter(Boolean)
          .filter(result => result.leftUnlinkedCandidateCount > 0)
          .map(result => ({
            adoptedPrintingPlanId: result.plan._id,
            leftUnlinkedCandidateCount: result.leftUnlinkedCandidateCount
          }))
      });
    } else {
      await validatePlanCompanyBottleVariant(req.body, false);

      // Stock warning validation for single item
      if (req.body.orderQty && req.body.bottleName && req.body.companyId) {
        const warning = await validateRowStockWarning(
          req.body.bottleName,
          req.body.companyId,
          req.body.orderQty,
          null
        );

        // If warning is triggered, record details but never block saving
        if (warning.hasWarning) {
          req.body.stockWarningAcknowledged = true;
          req.body.acknowledgedAt = new Date();
          req.body.stockWarningDetails = warning;
        }
      }

      if (req.body.planDate && req.body.companyId && req.body.bottleName) {
        const startOfDay = new Date(req.body.planDate);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(req.body.planDate);
        endOfDay.setUTCHours(23, 59, 59, 999);

        const dupQuery = {
          planDate: { $gte: startOfDay, $lte: endOfDay },
          companyId: req.body.companyId,
          bottleName: { $regex: new RegExp("^" + req.body.bottleName.trim() + "$", "i") },
          isDeleted: false
        };
        if (req.body.brandId) dupQuery.brandId = req.body.brandId;
        if (req.body.variantId) {
          dupQuery.variantId = req.body.variantId;
        } else {
          dupQuery.variantId = { $in: [null, undefined] };
          const shade = req.body.colour || req.body.coatingShade;
          if (shade) {
            dupQuery.$or = [{ colour: shade }, { coatingShade: shade }];
          }
        }

        const existing = await LacquerPlan.findOne(dupQuery).populate('variantId', 'variantName');
        if (existing) {
          const vName = existing.variantId?.variantName || (existing.variantId ? (await Variant.findById(existing.variantId))?.variantName : '') || req.body.variantName;
          const shade = req.body.colour || req.body.coatingShade || existing.colour || existing.coatingShade;
          const detail = vName ? `with variant "${vName}"` : (shade ? `with shade "${shade}"` : 'with this variant');
          throw new Error(`A plan for Bottle "${req.body.bottleName}" ${detail} already exists for this date, company and brand.`);
        }
      }

      const c = getCoatedQty(req.body);
      req.body.stockCoatedQty = c;
      const o = Number(req.body.orderQty) || 0;
      req.body.balanceToMake = calculateBalanceToMake(o, c);
      req.body.status = (Number(o) > 0 && Number(c) >= Number(o));

      const plan = new LacquerPlan(req.body);
      const printingSyncResult = await savePlanWithPrintingSync(
        plan,
        req.user?._id,
        { addOrderQtyOnAdoption: true }
      );
      await syncLacquerPlanStockDeduction(plan, Math.max(0, getCoatedQty(plan) - Number(plan.carriedFromCoatedQty || 0)), req.user?._id);

      await replayStockAllocations(
        plan.bottleName,
        plan.planDate,
        [plan.companyId, ...(plan.stockSources || [])],
        req.user?._id
      );

      const pBottle = (plan.plainBottle || plan.bottleName || '').trim();
      const pComp = plan.canonicalCompanyId || plan.companyId;
      if (pBottle && pComp && plan.planDate) {
        await syncSameDayPlansPlainStock(pBottle, pComp, plan.planDate, req.user?._id);
      }

      const freshPlan = await LacquerPlan.findById(plan._id);
      return res.status(201).json({
        success: true,
        data: (await attachLacquerBottleBreakdowns([freshPlan]))[0],
        printingSync: printingSyncResult?.leftUnlinkedCandidateCount > 0
          ? {
            adoptedPrintingPlanId: printingSyncResult.plan._id,
            leftUnlinkedCandidateCount: printingSyncResult.leftUnlinkedCandidateCount
          }
          : undefined
      });
    }
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};


function extractBottleSizeForGrouping(bottleName) {
  if (!bottleName) return Infinity;
  const match = String(bottleName).match(/(\d+(?:\.\d+)?)/);
  return match ? parseFloat(match[1]) : Infinity;
}

function compareBottleNamesForGrouping(aName, bName) {
  const sizeA = extractBottleSizeForGrouping(aName);
  const sizeB = extractBottleSizeForGrouping(bName);
  if (sizeA !== sizeB) return sizeA - sizeB;
  return String(aName || '').localeCompare(String(bName || ''));
}

function compareBrandsForGrouping(aBrand, bBrand) {
  if (!aBrand && !bBrand) return 0;
  if (!aBrand) return 1;
  if (!bBrand) return -1;
  return String(aBrand).localeCompare(String(bBrand), undefined, { numeric: true, sensitivity: 'base' });
}

function compareVariantsForGrouping(aVariant, bVariant) {
  if (!aVariant && !bVariant) return 0;
  if (!aVariant) return 1;
  if (!bVariant) return -1;
  return String(aVariant).localeCompare(String(bVariant));
}


/**
 * Computes readyActions for Process C rows.
 * Frontend only renders what the server returns; no eligibility logic in frontend.
 */
function computeReadyActions(plan) {
  const isProcessC = String(plan.process || '').trim().toUpperCase() === 'C';
  if (!isProcessC || plan.isSoftRemoved || plan.isArchived || plan.isSibling) {
    return {
      visible: false,
      enabled: false,
      isProcessC: false,
      coatedQty: 0,
      sentQty: 0,
      sendableQty: 0,
      orderQty: 0,
      remainingQty: 0
    };
  }

  const coated = getCoatedQty(plan);
  const sentQty = Number(plan.sentToReadyQty || 0);
  const sendable = Math.max(0, coated - sentQty);
  const order = Number(plan.orderQty || 0);
  const remaining = Math.max(0, order - coated);
  const isClosed = Boolean(plan.isClosed || plan.productionStatus === 'CLOSED' || plan.isSoftRemoved);

  if (isClosed) {
    return {
      visible: false,
      enabled: false,
      isProcessC: true,
      isClosed: true,
      coatedQty: coated,
      sentQty,
      sendableQty: 0,
      orderQty: order,
      remainingQty: 0
    };
  }

  return {
    visible: true,
    enabled: true,
    isProcessC: true,
    isClosed: false,
    coatedQty: coated,
    sentQty,
    sendableQty: sendable,
    isFullySent: coated > 0 && sentQty >= coated,
    orderQty: order,
    remainingQty: remaining
  };
}
exports.computeReadyActions = computeReadyActions;

exports.previewPlanLayout = async (req, res) => {
  try {
    const { planDate, rows, excludePlanIds = [] } = req.body || {};
    if (!planDate || !Array.isArray(rows) || rows.length === 0) {
      return res.status(200).json({ success: true, data: { rows: Array.isArray(rows) ? rows : [], readyBoxesTotals: {} } });
    }

    const draftRows = rows.map((row, index) => ({
      ...row,
      planDate: row.planDate || planDate,
      draftKey: row.draftKey !== undefined ? row.draftKey : String(index)
    }));
    const warnedRows = await calculatePoolStockWarnings(draftRows, {
      planDate,
      draftRows,
      excludePlanIds
    });
    const readyBoxesTotals = {};
    const incompleteTotals = new Set();
    for (const row of warnedRows) {
      const groupKey = String(row.footerGroupKey || "default");
      if (row.readyBoxes === null || row.readyBoxes === undefined || !Number.isFinite(Number(row.readyBoxes))) {
        incompleteTotals.add(groupKey);
        continue;
      }
      readyBoxesTotals[groupKey] = (readyBoxesTotals[groupKey] || 0) + Number(row.readyBoxes);
    }
    for (const groupKey of incompleteTotals) readyBoxesTotals[groupKey] = null;

    const poolStocks = {};
    for (const row of warnedRows) {
      const keysToRegister = [row.poolKey, row.key].filter(Boolean);
      for (const k of keysToRegister) {
        if (!poolStocks[k]) {
          poolStocks[k] = {
            plainStock: row.plainStock,
            openingStock: row.poolOpeningStock,
            lines: row.lines || []
          };
        }
      }
    }

    return res.status(200).json({ success: true, data: { rows: warnedRows, readyBoxesTotals, poolStocks } });
  } catch (error) {
    const statusCode = Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (statusCode >= 500) {
      console.error("Failed to preview Lacquer Plan layout:", error);
    }
    return res.status(statusCode).json({ success: false, message: error.message });
  }
};

// Get Plans
exports.getPlans = async (req, res) => {
  try {
    const { date, month, fromDate, toDate, search, companyId, brandId, page, limit, pagination = "false", bottleName, bottleId } = req.query;
    let query = { isDeleted: false, isArchived: { $ne: true }, isSoftRemoved: { $ne: true }, isSibling: { $ne: true } };

    if (brandId) {
      query.brandId = new mongoose.Types.ObjectId(brandId);
    }

    if (bottleId) {
      if (!mongoose.Types.ObjectId.isValid(bottleId)) {
        return res.status(400).json({ success: false, message: "bottleId must be a valid bottle master id." });
      }
      const bottleMaster = await BottlePerBox.findOne({
        _id: bottleId,
        isDeleted: { $ne: true }
      }).select("_id bottleName plainBottleName bottleNames").lean();
      if (!bottleMaster) {
        return res.status(404).json({ success: false, message: "Bottle not found." });
      }
      const bottleAliases = [...new Set([
        bottleMaster.bottleName,
        bottleMaster.plainBottleName,
        ...(bottleMaster.bottleNames || [])
      ].filter(Boolean))];
      const bottleRegexes = bottleAliases.map(name =>
        new RegExp(`^\\s*${escapeRegex(String(name).trim())}\\s*$`, "i")
      );
      query.$and = [
        ...(query.$and || []),
        {
          $or: [
            { plainBottleId: bottleMaster._id },
            { bottleName: { $in: bottleRegexes } },
            { plainBottle: { $in: bottleRegexes } },
            { plainBottleName: { $in: bottleRegexes } }
          ]
        }
      ];
    }

    // Add bottleName filter to initial query
    if (bottleName && !bottleId) {
      query.bottleName = bottleName;
    }

    if (date) {
      const startOfDay = new Date(date);
      startOfDay.setUTCHours(0, 0, 0, 0);
      const endOfDay = new Date(date);
      endOfDay.setUTCHours(23, 59, 59, 999);
      query.planDate = { $gte: startOfDay, $lte: endOfDay };
    } else if (fromDate || toDate) {
      query.planDate = {};
      if (fromDate) {
        const start = new Date(fromDate);
        start.setUTCHours(0, 0, 0, 0);
        query.planDate.$gte = start;
      }
      if (toDate) {
        const end = new Date(toDate);
        end.setUTCHours(23, 59, 59, 999);
        query.planDate.$lte = end;
      }
    } else if (month) {
      const [year, m] = month.split('-');
      const startOfMonth = new Date(Date.UTC(year, m - 1, 1));
      const endOfMonth = new Date(Date.UTC(year, m, 0, 23, 59, 59, 999));
      query.planDate = { $gte: startOfMonth, $lte: endOfMonth };
    }

    if (search) {
      // We handle search after lookups below, so don't add to initial query
    }

    const pipeline = [
      { $match: query },
      {
        $lookup: {
          from: 'variants',
          localField: 'variantId',
          foreignField: '_id',
          as: 'variantId'
        }
      },
      { $unwind: { path: '$variantId', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'brands',
          localField: 'brandId',
          foreignField: '_id',
          as: 'brandId'
        }
      },
      { $unwind: { path: '$brandId', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          localField: 'companyId',
          foreignField: '_id',
          as: 'directCompany'
        }
      },
      { $unwind: { path: '$directCompany', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          localField: 'brandId.companyId',
          foreignField: '_id',
          as: 'brandCompany'
        }
      },
      { $unwind: { path: '$brandCompany', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          let: { cName: '$companyName' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $ne: ["$isDeleted", true] },
                    { $ne: [{ $type: "$$cName" }, "missing"] },
                    { $ne: ["$$cName", null] },
                    { $eq: [{ $toLower: { $trim: { input: "$name" } } }, { $toLower: { $trim: { input: "$$cName" } } }] }
                  ]
                }
              }
            }
          ],
          as: 'nameCompany'
        }
      },
      { $unwind: { path: '$nameCompany', preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          company: { $ifNull: ['$directCompany', { $ifNull: ['$nameCompany', '$brandCompany'] }] },
        }
      },
      {
        $addFields: {
          companyId: '$company._id',
          companyName: { $ifNull: ['$company.name', { $ifNull: ['$companyName', 'Unassigned'] }] },
          canonicalCompanyId: '$company._id'
        }
      },
      {
        $sort: {
          'company.name': 1,
          'bottleName': 1,
          'brandId.name': 1
        }
      }
    ];

    if (search || companyId) {
      const matchStage = {};

      if (search) {
        matchStage.$or = [
          { bottleName: { $regex: search, $options: 'i' } },
          { brandName: { $regex: search, $options: 'i' } },
          { 'brandId.name': { $regex: search, $options: 'i' } }
        ];
      }

      if (companyId) {
        if (companyId === 'UNASSIGNED') {
          matchStage['company._id'] = { $exists: false }; // Match where company lookup failed
        } else {
          matchStage['company._id'] = new mongoose.Types.ObjectId(companyId);
        }
      }

      pipeline.push({ $match: matchStage });
    }

    const plans = await LacquerPlan.aggregate(pipeline).collation({ locale: 'en', strength: 2 });

    const allCompaniesList = await Company.find({ isDeleted: { $ne: true } }).select('_id name').lean();
    const companyNameMap = new Map(allCompaniesList.map(c => [c._id.toString(), c.name]));

    const bottlePerBoxMasters = await BottlePerBox.find({ isDeleted: { $ne: true } })
      .select("_id plainBottleName bottleName bottleNames bottlePerBox")
      .lean();
    const boxQtyByAlias = new Map();
    for (const master of bottlePerBoxMasters) {
      const bpb = Number(master.bottlePerBox) || 0;
      for (const alias of [master.plainBottleName, master.bottleName, ...(master.bottleNames || [])]) {
        if (alias && bpb > 0) boxQtyByAlias.set(alias.trim().toUpperCase(), bpb);
      }
    }

    // Augment plans with computed fields using live day-based stock (Rule L3)
    const stockCache = new Map();
    const BottleSpec = require("../models/Bottlespecs");
    const { getOrLoadMaster } = require("../utils/erpCache");
    const allBottleSpecs = await getOrLoadMaster("bottleSpecs:names", () =>
      BottleSpec.find({ isDeleted: false }).select("bottleName").lean()
    );
    const bottleSpecNameMap = new Map();
    for (const bs of allBottleSpecs) {
      if (bs?.bottleName) {
        const key = bs.bottleName.trim().toLowerCase();
        if (!bottleSpecNameMap.has(key)) bottleSpecNameMap.set(key, bs.bottleName);
      }
    }

    const augmentedPlans = await Promise.all(plans.map(async (plan) => {
      let plainStock = 0;
      let stockResolutionWarning = null;
      const coatedQty = getCoatedQty(plan);

      let openingStock = 0;

      // 1. Fetch live day-based plain stock (Rule L3)
      if (plan.bottleName) {
        const rawCompId = plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId);
        const compId = (rawCompId && rawCompId.toString) ? rawCompId.toString() : (rawCompId || '');
        const dayStr = plan.planDate ? new Date(plan.planDate).toISOString().split('T')[0] : '';
        const canonicalBottle = await resolveCanonicalPlainBottle(plan.plainBottle || plan.bottleName, compId);
        const stockSources = Array.isArray(plan.stockSources) && plan.stockSources.length > 0
          ? plan.stockSources.map(source => (source?._id || source).toString())
          : [compId];
        const cacheKey = `${compId}::${canonicalBottle}::${dayStr}::${stockSources.slice().sort().join(',')}`;
        if (stockCache.has(cacheKey)) {
          const cached = stockCache.get(cacheKey);
          plainStock = cached.plainStock;
          openingStock = cached.openingStock;
          stockResolutionWarning = cached.stockResolutionWarning || null;
        } else {
          const bottleMaster = await resolveBottlePerBoxDoc(canonicalBottle);
          if (!bottleMaster) {
            stockResolutionWarning = `Live plain stock is unavailable because "${canonicalBottle}" is not in the Bottle Per Box master.`;
            console.warn(`[Lacquer Plan stock unavailable] ${stockResolutionWarning}`);
            plainStock = null;
            openingStock = null;
            stockCache.set(cacheKey, { plainStock, openingStock, stockResolutionWarning });
          } else {
            const stock = await computeLivePlainStock(bottleMaster._id, stockSources, plan.planDate);
            const rawPlain = stock && stock.plainStock !== undefined ? stock.plainStock : stock;
            const rawOpening = stock && stock.openingStock !== undefined ? stock.openingStock : rawPlain;
            plainStock = Number.isFinite(Number(rawPlain)) ? Number(rawPlain) : 0;
            openingStock = Number.isFinite(Number(rawOpening)) ? Number(rawOpening) : 0;
            stockCache.set(cacheKey, { plainStock, openingStock });
          }
        }
      }

      const calculatedBalanceToMake = calculateBalanceToMake(plan.orderQty, coatedQty);
      const balanceToMake = calculatedBalanceToMake;
      const bottleNameKey = String(plan.bottleName || '').trim().toUpperCase();
      const plainBottleNameKey = String(plan.plainBottle || plan.plainBottleName || '').trim().toUpperCase();
      const effectiveBoxQty = Number(plan.boxQty) > 0
        ? Number(plan.boxQty)
        : (boxQtyByAlias.get(bottleNameKey) || boxQtyByAlias.get(plainBottleNameKey) || 0);
      const readyBoxFields = getReadyBoxFields({
        ...plan,
        boxQty: effectiveBoxQty,
        coatingCompletedQty: coatedQty
      });

      // Extract plain bottle name from BottleSpec if not already set
      let plainBottleName = plan.plainBottle || plan.bottleName || '';
      if (plan.bottleName && !plan.plainBottle) {
        const bspecName = bottleSpecNameMap.get(plan.bottleName.trim().toLowerCase());
        if (bspecName) {
          plainBottleName = bspecName;
        }
      }

      await resolveEffectivePlanSplits(plan);

      return {
        ...plan,
        groupKey: plan.groupKey,
        rowSeq: plan.rowSeq || 1,
        plainBottleName,
        stockResolutionWarning,
        availableStock: plainStock,
        livePlainStock: plainStock,
        liveCoatedQty: coatedQty,
        liveBalanceToMake: balanceToMake,
        plainStock,
        openingStock,
        coatingCompletedQty: coatedQty,
        coatedQty,
        coatingRejectedQty: getCoatingRejectedQty(plan.qtyEntries, plan.boxQty),
        balanceToMake: balanceToMake,
        readyBoxes: readyBoxFields.readyBoxes ?? plan.readyBoxes,
        looseQty: readyBoxFields.looseQty ?? plan.looseQty,
        showLooseQty: readyBoxFields.showLooseQty,
        status: (plan.orderQty || 0) > 0 && coatedQty >= (plan.orderQty || 0),
        usedFrom: (() => {
          if (!Array.isArray(plan.stockAllocation) || plan.stockAllocation.length === 0) return [];
          const planCompanyId = (plan.companyId?._id || plan.companyId)?.toString();
          const hasExternalSource = plan.stockAllocation.some(a =>
            (a.companyId?._id || a.companyId)?.toString() !== planCompanyId && Number(a.qty) > 0
          );
          if (!hasExternalSource) return [];
          return plan.stockAllocation
            .filter(a => Number(a.qty) > 0)
            .map(a => {
              const cIdStr = (a.companyId?._id || a.companyId)?.toString();
              return {
                companyId: cIdStr,
                companyName: companyNameMap.get(cIdStr) || 'Company',
                qty: Number(a.qty)
              };
            });
        })(),
        usedFromTooltip: (() => {
          if (!Array.isArray(plan.stockAllocation) || plan.stockAllocation.length === 0) return '';
          const planCompanyId = (plan.companyId?._id || plan.companyId)?.toString();
          const hasExternalSource = plan.stockAllocation.some(a =>
            (a.companyId?._id || a.companyId)?.toString() !== planCompanyId && Number(a.qty) > 0
          );
          if (!hasExternalSource) return '';
          return plan.stockAllocation
            .filter(a => Number(a.qty) > 0)
            .map(a => `${companyNameMap.get((a.companyId?._id || a.companyId)?.toString()) || 'Company'}: ${a.qty}`)
            .join(', ');
        })()
      };
    }));

    // Sort augmented plans with canonical plain bottle resolution
    for (const plan of augmentedPlans) {
      const rawCompId = plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId);
      const compIdStr = (rawCompId && rawCompId.toString) ? rawCompId.toString() : (rawCompId || '');
      const canonicalBottle = await resolveCanonicalPlainBottle(plan.plainBottle || plan.plainBottleName || plan.bottleName, compIdStr);
      plan.canonicalBottle = canonicalBottle;
      plan.canonicalBottleNormalized = normalizeBottleCanonical(canonicalBottle);
      plan.plainBottle = canonicalBottle;
      plan.plainBottleName = canonicalBottle;
    }

    const plansWithWarnings = await calculatePoolStockWarnings(augmentedPlans);

    // Apply search filter on augmented plans AFTER aggregation
    let filteredPlans = plansWithWarnings;
    if (search) {
      filteredPlans = plansWithWarnings.filter(plan => {
        const searchLower = search.toLowerCase();
        return (
          (plan.bottleName && plan.bottleName.toLowerCase().includes(searchLower)) ||
          (plan.brandName && plan.brandName.toLowerCase().includes(searchLower)) ||
          (plan.companyName && plan.companyName.toLowerCase().includes(searchLower)) ||
          (plan.variantName && plan.variantName.toLowerCase().includes(searchLower)) ||
          (plan.colour && plan.colour.toLowerCase().includes(searchLower))
        );
      });
    }

    // Sort augmented plans strictly according to:
    // company, canonical plain bottle (normalized), brand, process, import group and index, rowOrder, then variant.
    // NOTE: NEVER sort by orderQty!
    filteredPlans.sort((a, b) => {
      // 1. Company
      const compA = String(a.company?.name || a.companyName || '').trim();
      const compB = String(b.company?.name || b.companyName || '').trim();
      const compCmp = compA.localeCompare(compB, undefined, { numeric: true, sensitivity: 'base' });
      if (compCmp !== 0) return compCmp;

      // 2. Canonical Plain Bottle (normalized, natural numeric size then alpha)
      const bottleA = a.canonicalBottleNormalized || '';
      const bottleB = b.canonicalBottleNormalized || '';
      const bottleCmp = compareBottleNamesForGrouping(bottleA, bottleB);
      if (bottleCmp !== 0) return bottleCmp;

      // 3. Brand
      const brandA = a.brandId?.name || a.brandName || '';
      const brandB = b.brandId?.name || b.brandName || '';
      const brandCmp = compareBrandsForGrouping(brandA, brandB);
      if (brandCmp !== 0) return brandCmp;

      const procA = String(a.process || '').trim().toUpperCase();
      const procB = String(b.process || '').trim().toUpperCase();
      if (procA !== procB) return procA.localeCompare(procB);

      // 5. Import Group and Index
      const grpA = String(a.importGroupId || a.groupId || '');
      const grpB = String(b.importGroupId || b.groupId || '');
      if (grpA && grpB) {
        if (grpA === grpB) {
          const idxA = a.importGroupIndex !== null && a.importGroupIndex !== undefined ? Number(a.importGroupIndex) : null;
          const idxB = b.importGroupIndex !== null && b.importGroupIndex !== undefined ? Number(b.importGroupIndex) : null;
          if (idxA !== null && idxB !== null && idxA !== idxB) {
            return idxA - idxB;
          }
        } else {
          const gCmp = grpA.localeCompare(grpB);
          if (gCmp !== 0) return gCmp;
        }
      } else if (grpA !== grpB) {
        return grpA ? -1 : 1;
      }

      // 6. Row Order (saved row sequence)
      const ordA = a.rowOrder !== undefined && a.rowOrder !== null ? Number(a.rowOrder) : (a.rowSeq !== undefined && a.rowSeq !== null ? Number(a.rowSeq) : 0);
      const ordB = b.rowOrder !== undefined && b.rowOrder !== null ? Number(b.rowOrder) : (b.rowSeq !== undefined && b.rowSeq !== null ? Number(b.rowSeq) : 0);
      if (ordA !== ordB) return ordA - ordB;

      // 7. Variant
      const varA = a.variantId?.variantName || a.variantName || '';
      const varB = b.variantId?.variantName || b.variantName || '';
      const varCmp = compareVariantsForGrouping(varA, varB);
      if (varCmp !== 0) return varCmp;

      // 8. Deterministic tiebreak
      return String(a._id || '').localeCompare(String(b._id || ''));
    });

    // Partition sorted rows into contiguous Pool Blocks sharing (company, canonical bottle, planDate)
    const poolBlocks = [];
    let currentBlock = [];
    let currentBlockKey = null;

    for (const plan of filteredPlans) {
      const dateStr = plan.planDate ? new Date(plan.planDate).toISOString().split('T')[0] : '';
      const rawCompId = plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId) || plan.companyName || 'UNASSIGNED';
      const compIdStr = String(rawCompId).trim();
      const bKey = `${dateStr}__${compIdStr}__${plan.canonicalBottleNormalized}`;

      if (bKey !== currentBlockKey) {
        if (currentBlock.length > 0) {
          poolBlocks.push(currentBlock);
        }
        currentBlock = [plan];
        currentBlockKey = bKey;
      } else {
        currentBlock.push(plan);
      }
    }
    if (currentBlock.length > 0) {
      poolBlocks.push(currentBlock);
    }

    // Compute pool block fields and sub-block spans
    for (const block of poolBlocks) {
      const blockSize = block.length;
      const blockKey = `${block[0].planDate ? new Date(block[0].planDate).toISOString().split('T')[0] : ''}__${String(block[0].canonicalCompanyId || (block[0].companyId?._id || block[0].companyId) || block[0].companyName || 'UNASSIGNED').trim()}__${block[0].canonicalBottleNormalized}`;

      // Process spans: merge across all consecutive rows with same process (across brands)
      let procRunStart = 0;
      while (procRunStart < blockSize) {
        const proc = String(block[procRunStart].process || '').trim().toUpperCase();
        let procRunEnd = procRunStart + 1;
        while (procRunEnd < blockSize) {
          const nextProc = String(block[procRunEnd].process || '').trim().toUpperCase();
          if (nextProc === proc) {
            procRunEnd++;
          } else {
            break;
          }
        }
        const procSpan = procRunEnd - procRunStart;

        // Brand per row (not grouped): each row shows its brand individually
        for (let bIdx = procRunStart; bIdx < procRunEnd; bIdx++) {
          block[bIdx].brandSpan = 1;
          block[bIdx].isFirstInBrand = true;
        }

        for (let pIdx = procRunStart; pIdx < procRunEnd; pIdx++) {
          block[pIdx].processSpan = (pIdx === procRunStart) ? procSpan : 0;
          block[pIdx].isFirstInProcess = (pIdx === procRunStart);
        }

        procRunStart = procRunEnd;
      }

      // Assign block metadata; warning values come from the complete database pool.
      for (let i = 0; i < blockSize; i++) {
        const row = block[i];
        row.blockKey = blockKey;
        row.blockSize = blockSize;
        row.blockIndex = i;
        row.isFirstInBlock = (i === 0);
        row.bottleSpan = (i === 0) ? blockSize : 0;
        row.stockSpan = (i === 0) ? blockSize : 0;
        row.boxSpan = (i === 0) ? blockSize : 0;
        row.groupId = row.groupId || null;
        row.rowOrder = row.rowOrder !== undefined ? row.rowOrder : (row.rowSeq || 1);

      }
    }

    // Handle pagination (never split a block across page boundaries!)
    const total = filteredPlans.length;
    const enablePagination = pagination === "true";

    await adoptStoredSoldPendingPlans(filteredPlans, "LacquerPlan");
    await attachChallanSoldAndPending(filteredPlans, "LacquerPlan");

    if (!enablePagination) {
      if (req.query.export === "true") {
        const exportData = filteredPlans.map(p => {
          const {
            directCompany, brandCompany, nameCompany, company,
            orderHistory, qtyEntries, bottleSplits,
            carriedStockAllocation, stockAllocationInitial, stockAllocation,
            productionAudit, sourceStockBreakdown, paginationMeta,
            originalImportedValues, stockWarningDetails,
            ...rest
          } = p;
          return rest;
        });
        return res.status(200).json({
          success: true,
          data: exportData,
          total
        });
      }
      return res.status(200).json({
        success: true,
        data: filteredPlans.map(p => ({
          ...p,
          readyActions: computeReadyActions(p)
        })),
        total
      });
    }

    const parsedPage = parseInt(page) || 1;
    const parsedLimit = parseInt(limit) || 10;

    // Pack full blocks into pages so that no block is ever split across page boundaries
    const pages = [];
    let currentPage = [];
    let currentPageRowCount = 0;

    for (const block of poolBlocks) {
      if (currentPageRowCount > 0 && (currentPageRowCount + block.length > parsedLimit)) {
        pages.push(currentPage);
        currentPage = [];
        currentPageRowCount = 0;
      }
      currentPage.push(...block);
      currentPageRowCount += block.length;
    }
    if (currentPage.length > 0) {
      pages.push(currentPage);
    }

    const totalPages = Math.max(1, pages.length);
    const paginatedPlans = pages[parsedPage - 1] || [];
    await attachChallanSoldAndPending(paginatedPlans, "LacquerPlan");

    res.status(200).json({
      success: true,
      data: paginatedPlans.map(p => ({
        ...p,
        readyActions: computeReadyActions(p)
      })),
      total,
      page: parsedPage,
      totalPages,
      limit: parsedLimit
    });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};


/**
 * GET /api/lacquer-plan/totals
 * Aggregate totals and counts for all records matching current filters
 * Query params: date, fromDate, toDate, companyId, brandId, search
 * Returns: { totalCount, totalOrderQty, totalCoatingCompletedQty, totalBalanceToMake, totalSoldQty, totalDispatchPendingQty }
 * Cached for 30 seconds per filter combination.
 */
exports.getPlansTotals = async (req, res) => {
  try {
    const { date, fromDate, toDate, companyId, brandId, search, plainBottle } = req.query;

    let query = { isDeleted: false, isArchived: { $ne: true }, isSoftRemoved: { $ne: true }, isSibling: { $ne: true } };

    if (brandId && mongoose.Types.ObjectId.isValid(brandId)) {
      query.brandId = new mongoose.Types.ObjectId(brandId);
    }
    if (plainBottle && String(plainBottle).trim()) {
      const escapedPb = String(plainBottle).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pbRegex = new RegExp(`^${escapedPb}$`, 'i');
      query.$and = query.$and || [];
      query.$and.push({ $or: [{ plainBottle: pbRegex }, { bottleName: pbRegex }] });
    }

    if (date) {
      const startOfDay = new Date(date);
      startOfDay.setUTCHours(0, 0, 0, 0);
      const endOfDay = new Date(date);
      endOfDay.setUTCHours(23, 59, 59, 999);
      query.planDate = { $gte: startOfDay, $lte: endOfDay };
    } else if (fromDate || toDate) {
      query.planDate = {};
      if (fromDate) {
        const start = new Date(fromDate);
        start.setUTCHours(0, 0, 0, 0);
        query.planDate.$gte = start;
      }
      if (toDate) {
        const end = new Date(toDate);
        end.setUTCHours(23, 59, 59, 999);
        query.planDate.$lte = end;
      }
    }

    if (companyId) {
      if (companyId === 'UNASSIGNED') {
        query.companyId = { $in: [null, undefined] };
      } else if (mongoose.Types.ObjectId.isValid(companyId)) {
        const cOid = new mongoose.Types.ObjectId(companyId);
        const companyBrands = await Brand.find({ companyId: cOid, isDeleted: false }).select('_id').lean();
        const brandIds = companyBrands.map(b => b._id);
        query.$or = [
          { companyId: cOid },
          { brandId: { $in: brandIds } }
        ];
      }
    }

    if (search) {
      const sRegex = { $regex: search, $options: 'i' };
      query.$or = query.$or || [];
      query.$or.push(
        { bottleName: sRegex },
        { plainBottle: sRegex },
        { colour: sRegex },
        { coatingShade: sRegex },
        { brandName: sRegex }
      );
    }

    const pipeline = [
      { $match: query },
      {
        $group: {
          _id: null,
          totalCount: { $sum: 1 },
          totalOrderQty: { $sum: { $ifNull: [{ $toInt: "$orderQty" }, 0] } },
          totalCoatingCompletedQty: {
            $sum: {
              $cond: [
                { $gt: [{ $ifNull: [{ $toInt: "$coatingCompletedQty" }, 0] }, { $ifNull: [{ $toInt: "$coatedQty" }, 0] }] },
                { $ifNull: [{ $toInt: "$coatingCompletedQty" }, 0] },
                { $ifNull: [{ $toInt: "$coatedQty" }, 0] }
              ]
            }
          },
          totalSoldQty: { $sum: { $ifNull: [{ $toInt: "$soldQty" }, 0] } },
          totalDispatchPendingQty: { $sum: { $ifNull: [{ $toInt: "$dispatchPendingQty" }, 0] } }
        }
      }
    ];

    const results = await LacquerPlan.aggregate(pipeline).option({ maxTimeMS: 15000 });
    const agg = results.length > 0 ? results[0] : {
      totalCount: 0,
      totalOrderQty: 0,
      totalCoatingCompletedQty: 0,
      totalSoldQty: 0,
      totalDispatchPendingQty: 0
    };

    // Real delivery challan sold and pending totals for process C plans
    const processCPlans = await LacquerPlan.find({ ...query, process: "C" }).select("_id process bottleName orderQty coatedQty coatingCompletedQty bottleSplits").lean();
    let computedSoldQty = 0;
    let computedPendingQty = 0;
    if (processCPlans.length > 0) {
      await attachChallanSoldAndPending(processCPlans, "LacquerPlan");
      for (const p of processCPlans) {
        if (p.soldQty !== null && p.soldQty !== undefined && Number(p.soldQty) > 0) {
          computedSoldQty += Number(p.soldQty) || 0;
          computedPendingQty += Number(p.dispatchPendingQty) || 0;
        }
      }
    }

    const totalsData = {
      totalCount: agg.totalCount,
      totalOrderQty: agg.totalOrderQty,
      totalCoatingCompletedQty: agg.totalCoatingCompletedQty,
      totalBalanceToMake: calculateBalanceToMake(agg.totalOrderQty, agg.totalCoatingCompletedQty),
      totalSoldQty: computedSoldQty,
      totalDispatchPendingQty: computedPendingQty
    };

    res.status(200).json({ success: true, data: totalsData });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};

/**
 * GET /api/lacquer-plan/paginated
 * Keyset cursor pagination with strict whole-block preservation.
 * Returns: { items: [], nextCursor: string|null, hasMore: boolean }
 */
exports.getPlansPaginated = async (req, res) => {
  const tStart = Date.now();
  if (typeof res.on === 'function') {
    res.on('finish', () => {
      console.log(`[LacquerPlan Paginated HTTP] status=${res.statusCode} endToEnd=${Date.now() - tStart}ms`);
    });
  }
  try {
    const tFilterStart = Date.now();
    const { limit: limitParam, cursor, date, fromDate, toDate, companyId, brandId, plainBottle, search } = req.query;
    const limit = parseLimit(limitParam, 10, 500);

    let query = { isDeleted: false, isArchived: { $ne: true }, isSoftRemoved: { $ne: true }, isSibling: { $ne: true } };
    if (brandId && mongoose.Types.ObjectId.isValid(brandId)) {
      query.brandId = new mongoose.Types.ObjectId(brandId);
    }
    if (plainBottle && String(plainBottle).trim()) {
      const escapedPb = String(plainBottle).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pbRegex = new RegExp(`^${escapedPb}$`, 'i');
      query.$and = query.$and || [];
      query.$and.push({ $or: [{ plainBottle: pbRegex }, { bottleName: pbRegex }] });
    }
    if (date) {
      const startOfDay = new Date(date);
      startOfDay.setUTCHours(0, 0, 0, 0);
      const endOfDay = new Date(date);
      endOfDay.setUTCHours(23, 59, 59, 999);
      query.planDate = { $gte: startOfDay, $lte: endOfDay };
    } else if (fromDate || toDate) {
      query.planDate = {};
      if (fromDate) {
        const start = new Date(fromDate);
        start.setUTCHours(0, 0, 0, 0);
        query.planDate.$gte = start;
      }
      if (toDate) {
        const end = new Date(toDate);
        end.setUTCHours(23, 59, 59, 999);
        query.planDate.$lte = end;
      }
    }

    if (companyId) {
      if (companyId === 'UNASSIGNED') {
        // Will be filtered after lookup
      } else if (mongoose.Types.ObjectId.isValid(companyId)) {
        const cOid = new mongoose.Types.ObjectId(companyId);
        const companyBrands = await Brand.find({ companyId: cOid, isDeleted: false }).select('_id').lean();
        const brandIds = companyBrands.map(b => b._id);
        query.$or = [
          { companyId: cOid },
          { brandId: { $in: brandIds } }
        ];
      }
    }

    const tFilterMs = Date.now() - tFilterStart;

    const earlySelectionProject = {
      $project: {
        _id: 1,
        planDate: 1,
        companyId: 1,
        companyName: 1,
        brandId: 1,
        brandName: 1,
        variantId: 1,
        variantName: 1,
        bottleName: 1,
        plainBottle: 1,
        plainBottleName: 1,
        process: 1,
        groupId: 1,
        importGroupId: 1,
        importGroupIndex: 1,
        rowOrder: 1,
        rowSeq: 1,
        colour: 1,
        coatingShade: 1
      }
    };

    const lookupAndCompanyStages = [
      {
        $lookup: {
          from: 'variants',
          localField: 'variantId',
          foreignField: '_id',
          as: 'variantId'
        }
      },
      { $unwind: { path: '$variantId', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'brands',
          localField: 'brandId',
          foreignField: '_id',
          as: 'brandId'
        }
      },
      { $unwind: { path: '$brandId', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          localField: 'companyId',
          foreignField: '_id',
          as: 'directCompany'
        }
      },
      { $unwind: { path: '$directCompany', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          localField: 'brandId.companyId',
          foreignField: '_id',
          as: 'brandCompany'
        }
      },
      { $unwind: { path: '$brandCompany', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          let: { cName: '$companyName' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $ne: ["$isDeleted", true] },
                    { $ne: [{ $type: "$$cName" }, "missing"] },
                    { $ne: ["$$cName", null] },
                    { $eq: [{ $toLower: { $trim: { input: "$name" } } }, { $toLower: { $trim: { input: "$$cName" } } }] }
                  ]
                }
              }
            }
          ],
          as: 'nameCompany'
        }
      },
      { $unwind: { path: '$nameCompany', preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          company: { $ifNull: ['$directCompany', { $ifNull: ['$nameCompany', '$brandCompany'] }] }
        }
      },
      {
        $addFields: {
          companyId: '$company._id',
          companyName: { $ifNull: ['$company.name', { $ifNull: ['$companyName', 'Unassigned'] }] },
          canonicalCompanyId: '$company._id'
        }
      }
    ];

    let postLookupMatch = null;
    if (search || companyId) {
      const matchStage = {};
      if (search) {
        matchStage.$or = [
          { bottleName: { $regex: search, $options: 'i' } },
          { plainBottle: { $regex: search, $options: 'i' } },
          { brandName: { $regex: search, $options: 'i' } },
          { 'brandId.name': { $regex: search, $options: 'i' } },
          { 'company.name': { $regex: search, $options: 'i' } },
          { colour: { $regex: search, $options: 'i' } },
          { coatingShade: { $regex: search, $options: 'i' } }
        ];
      }
      if (companyId) {
        if (companyId === 'UNASSIGNED') {
          matchStage['company._id'] = { $exists: false };
        } else {
          matchStage['company._id'] = new mongoose.Types.ObjectId(companyId);
        }
      }
      postLookupMatch = { $match: matchStage };
    }

    const selectionPipeline = [
      { $match: query },
      earlySelectionProject,
      ...lookupAndCompanyStages,
      ...(postLookupMatch ? [postLookupMatch] : [])
    ];

    const tSelectStart = Date.now();
    const { PAGINATION_META_VERSION, regenerateStalePaginationMeta } = require('../utils/paginationMeta');
    const useIndexedPagination = process.env.ENABLE_INDEXED_PAGINATION === 'true' && !search && companyId !== 'UNASSIGNED';
    let rawPlans = null;
    let usedIndexedSelection = false;

    if (useIndexedPagination) {
      const staleCount = await LacquerPlan.countDocuments({
        ...query,
        'paginationMeta.version': { $ne: PAGINATION_META_VERSION }
      });
      if (staleCount > 0) {
        regenerateStalePaginationMeta().catch(() => {});
      } else {
        const indexedDocs = await LacquerPlan.find({
          ...query,
          'paginationMeta.version': PAGINATION_META_VERSION
        })
          .select('_id planDate companyId companyName brandId brandName variantId variantName bottleName plainBottle plainBottleName process groupId importGroupId importGroupIndex rowOrder rowSeq paginationMeta')
          .populate('brandId', 'name')
          .populate('variantId', 'variantName')
          .lean();
        rawPlans = indexedDocs.map(d => ({
          ...d,
          canonicalCompanyId: d.paginationMeta?.canonicalCompanyId || d.companyId,
          canonicalBottleNormalized: d.paginationMeta?.canonicalBottleNormalized || '',
          canonicalBottle: d.paginationMeta?.canonicalBottleNormalized || d.plainBottle || d.bottleName || '',
          company: d.paginationMeta?.companySortName ? { _id: d.paginationMeta.canonicalCompanyId, name: d.paginationMeta.companySortName } : undefined
        }));
        usedIndexedSelection = true;
      }
    }

    if (!rawPlans) {
      rawPlans = await LacquerPlan.aggregate(selectionPipeline)
        .option({ maxTimeMS: 15000 })
        .collation({ locale: 'en', strength: 2 });
    }
    const tSelectAggMs = Date.now() - tSelectStart;

    if (!rawPlans || rawPlans.length === 0) {
      console.log(`[LacquerPlan Paginated] count=0 filter=${tFilterMs}ms selectAgg=${tSelectAggMs}ms total=${Date.now() - tStart}ms`);
      return res.status(200).json({
        success: true,
        data: { items: [], nextCursor: null, hasMore: false }
      });
    }

    // Canonical bottle resolution (deduplicated by bottle+company)
    const tCanonStart = Date.now();
    if (!usedIndexedSelection) {
      const canonCache = new Map();
      await Promise.all(rawPlans.map(async (plan) => {
        const rawCompId = plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId);
        const compIdStr = (rawCompId && rawCompId.toString) ? rawCompId.toString() : (rawCompId || '');
        const rawBottle = plan.plainBottle || plan.plainBottleName || plan.bottleName;
        const cacheKey = `${compIdStr}::${rawBottle || ''}`;
        if (!canonCache.has(cacheKey)) {
          canonCache.set(cacheKey, resolveCanonicalPlainBottle(rawBottle, compIdStr));
        }
        const canonicalBottle = await canonCache.get(cacheKey);
        plan.canonicalBottle = canonicalBottle;
        plan.canonicalBottleNormalized = normalizeBottleCanonical(canonicalBottle);
        plan.plainBottle = canonicalBottle;
        plan.plainBottleName = canonicalBottle;
      }));
    }
    const tCanonMs = Date.now() - tCanonStart;

    const tSortStart = Date.now();

    // Sort strictly according to Prompt O
    rawPlans.sort((a, b) => {
      const compA = String(a.company?.name || a.companyName || '').trim();
      const compB = String(b.company?.name || b.companyName || '').trim();
      const compCmp = compA.localeCompare(compB, undefined, { numeric: true, sensitivity: 'base' });
      if (compCmp !== 0) return compCmp;

      const bottleA = a.canonicalBottleNormalized || '';
      const bottleB = b.canonicalBottleNormalized || '';
      const bottleCmp = compareBottleNamesForGrouping(bottleA, bottleB);
      if (bottleCmp !== 0) return bottleCmp;

      const brandA = a.brandId?.name || a.brandName || '';
      const brandB = b.brandId?.name || b.brandName || '';
      const brandCmp = compareBrandsForGrouping(brandA, brandB);
      if (brandCmp !== 0) return brandCmp;

      const procA = String(a.process || '').trim().toUpperCase();
      const procB = String(b.process || '').trim().toUpperCase();
      if (procA !== procB) return procA.localeCompare(procB);

      const grpA = String(a.importGroupId || a.groupId || '');
      const grpB = String(b.importGroupId || b.groupId || '');
      if (grpA && grpB) {
        if (grpA === grpB) {
          const idxA = a.importGroupIndex !== null && a.importGroupIndex !== undefined ? Number(a.importGroupIndex) : null;
          const idxB = b.importGroupIndex !== null && b.importGroupIndex !== undefined ? Number(b.importGroupIndex) : null;
          if (idxA !== null && idxB !== null && idxA !== idxB) {
            return idxA - idxB;
          }
        } else {
          const gCmp = grpA.localeCompare(grpB);
          if (gCmp !== 0) return gCmp;
        }
      } else if (grpA !== grpB) {
        return grpA ? -1 : 1;
      }

      const ordA = a.rowOrder !== undefined && a.rowOrder !== null ? Number(a.rowOrder) : (a.rowSeq !== undefined && a.rowSeq !== null ? Number(a.rowSeq) : 0);
      const ordB = b.rowOrder !== undefined && b.rowOrder !== null ? Number(b.rowOrder) : (b.rowSeq !== undefined && b.rowSeq !== null ? Number(b.rowSeq) : 0);
      if (ordA !== ordB) return ordA - ordB;

      const varA = a.variantId?.variantName || a.variantName || '';
      const varB = b.variantId?.variantName || b.variantName || '';
      const varCmp = compareVariantsForGrouping(varA, varB);
      if (varCmp !== 0) return varCmp;

      return String(a._id || '').localeCompare(String(b._id || ''));
    });

    // Partition into pool blocks
    const poolBlocks = [];
    let currentBlock = [];
    let currentBlockKey = null;

    for (const plan of rawPlans) {
      const dateStr = plan.planDate ? new Date(plan.planDate).toISOString().split('T')[0] : '';
      const rawCompId = plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId) || plan.companyName || 'UNASSIGNED';
      const compIdStr = String(rawCompId).trim();
      const bKey = `${dateStr}__${compIdStr}__${plan.canonicalBottleNormalized}`;

      if (bKey !== currentBlockKey) {
        if (currentBlock.length > 0) {
          poolBlocks.push(currentBlock);
        }
        currentBlock = [plan];
        currentBlockKey = bKey;
      } else {
        currentBlock.push(plan);
      }
    }
    if (currentBlock.length > 0) {
      poolBlocks.push(currentBlock);
    }

    // Keyset cursor resolution
    let startBlockIdx = 0;
    if (cursor) {
      const decoded = decodeCursor(cursor);
      if (decoded && decoded._id) {
        let foundBlockIdx = poolBlocks.findIndex(block =>
          block.some(row => String(row._id) === String(decoded._id))
        );
        if (foundBlockIdx === -1 && decoded.sortValue) {
          const sortValStr = String(decoded.sortValue);
          foundBlockIdx = poolBlocks.findIndex(block => {
            const first = block[0];
            const bKey = `${first.planDate ? new Date(first.planDate).toISOString().split('T')[0] : ''}__${String(first.canonicalCompanyId || first.companyId?._id || first.companyId || first.companyName || 'UNASSIGNED').trim()}__${first.canonicalBottleNormalized}`;
            return bKey === sortValStr;
          });
        }
        if (foundBlockIdx !== -1) {
          startBlockIdx = foundBlockIdx + 1;
        }
      }
    }

    const selectedBlocks = [];
    let selectedRowCount = 0;
    let nextBlockIdx = startBlockIdx;

    while (nextBlockIdx < poolBlocks.length) {
      const blk = poolBlocks[nextBlockIdx];
      selectedBlocks.push(blk);
      selectedRowCount += blk.length;
      nextBlockIdx++;
      if (selectedRowCount >= limit) {
        break;
      }
    }

    const hasMore = nextBlockIdx < poolBlocks.length;
    const tSortPoolMs = Date.now() - tSortStart;

    if (selectedBlocks.length === 0) {
      return res.status(200).json({
        success: true,
        data: { items: [], nextCursor: null, hasMore: false }
      });
    }

    // Stage 2: Hydrate full documents only for selected complete pools
    const selectedIds = selectedBlocks.flat().map(r => r._id);
    const tHydrateStart = Date.now();
    const hydratedPlans = await LacquerPlan.aggregate([
      {
        $match: {
          $and: [
            query,
            { _id: { $in: selectedIds } }
          ]
        }
      },
      ...lookupAndCompanyStages
    ]).collation({ locale: 'en', strength: 2 });
    const tHydrateAggMs = Date.now() - tHydrateStart;

    const hydratedById = new Map();
    for (const doc of hydratedPlans) {
      const idStr = String(doc._id);
      if (!hydratedById.has(idStr)) hydratedById.set(idStr, []);
      hydratedById.get(idStr).push(doc);
    }

    for (const blk of selectedBlocks) {
      const hydratedBlk = [];
      for (const row of blk) {
        const matched = hydratedById.get(String(row._id));
        if (matched && matched.length > 0) {
          for (const h of matched) {
            hydratedBlk.push({
              ...h,
              canonicalBottle: row.canonicalBottle,
              canonicalBottleNormalized: row.canonicalBottleNormalized,
              plainBottle: row.plainBottle,
              plainBottleName: row.plainBottleName
            });
          }
        }
      }
      blk.length = 0;
      blk.push(...hydratedBlk);
    }

    const tWarnStart = Date.now();
    const selectedFlat = selectedBlocks.flat();
    const requestStockContext = new Map();
    const warnedFlat = await calculatePoolStockWarnings(selectedFlat, { stockContext: requestStockContext });
    const warnedById = new Map(warnedFlat.map(r => [String(r._id), r]));
    for (const blk of selectedBlocks) {
      for (let i = 0; i < blk.length; i++) {
        const w = warnedById.get(String(blk[i]._id));
        if (w) blk[i] = w;
      }
    }
    const tWarnMs = Date.now() - tWarnStart;
    console.log(`[LacquerPlan Paginated] totalPlans=${rawPlans.length} selected=${selectedFlat.length} filter=${tFilterMs}ms selectAgg=${tSelectAggMs}ms canon=${tCanonMs}ms sortPool=${tSortPoolMs}ms hydrateAgg=${tHydrateAggMs}ms(${hydratedPlans.length}) warn=${tWarnMs}ms handlerTotal=${Date.now() - tStart}ms`);

    // Batch augmentations for selected items only
    const items = selectedBlocks.flat();

    // 1. Stock pools
    const poolStockMap = new Map();
    const uniquePools = new Map();
    for (const plan of items) {
      const rawCompId = plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId);
      const compId = (rawCompId && rawCompId.toString) ? rawCompId.toString() : (rawCompId || '');
      const dayStr = plan.planDate ? new Date(plan.planDate).toISOString().split('T')[0] : '';
      const poolKey = `${compId}::${plan.canonicalBottle}::${dayStr}`;
      if (!uniquePools.has(poolKey)) {
        uniquePools.set(poolKey, {
          compId,
          canonicalBottle: plan.canonicalBottle,
          planDate: plan.planDate,
          sourceIds: new Set()
        });
      }
      const pool = uniquePools.get(poolKey);
      const sourceIds = Array.isArray(plan.stockSources) && plan.stockSources.length > 0
        ? plan.stockSources.map(source => (source?._id || source).toString())
        : [compId];
      sourceIds.filter(Boolean).forEach(sourceId => pool.sourceIds.add(sourceId));
    }

    await Promise.all(Array.from(uniquePools.entries()).map(async ([poolKey, pInfo]) => {
      const bottleMaster = await resolveBottlePerBoxDoc(pInfo.canonicalBottle);
      if (!bottleMaster) {
        const stockResolutionWarning = `Live plain stock is unavailable because "${pInfo.canonicalBottle}" is not in the Bottle Per Box master.`;
        console.warn(`[Lacquer Plan stock unavailable] ${stockResolutionWarning}`);
        poolStockMap.set(poolKey, {
          plainStock: null,
          openingStock: null,
          connectedBottles: [],
          hasConnections: false,
          sources: [],
          stockResolutionWarning
        });
        return;
      }

      const stock = await computeLivePlainStock(bottleMaster._id, Array.from(pInfo.sourceIds), pInfo.planDate, null, null, { stockContext: requestStockContext });
      const rawPlain = stock && stock.plainStock !== undefined ? stock.plainStock : stock;
      const rawOpening = stock && stock.openingStock !== undefined ? stock.openingStock : rawPlain;
      const plainStock = Number.isFinite(Number(rawPlain)) ? Number(rawPlain) : 0;
      const openingStock = Number.isFinite(Number(rawOpening)) ? Number(rawOpening) : 0;
      poolStockMap.set(poolKey, {
        plainStock,
        openingStock,
        connectedBottles: stock.connectedBottles || [],
        hasConnections: Boolean(stock.hasConnections),
        sources: stock.sources || []
      });
    }));

    const allCompaniesList = await Company.find({ isDeleted: { $ne: true } }).select('_id name').lean();
    const companyNameMap = new Map(allCompaniesList.map(c => [c._id.toString(), c.name]));

    const bottlePerBoxMasters = await BottlePerBox.find({ isDeleted: { $ne: true } })
      .select("_id plainBottleName bottleName bottleNames bottlePerBox")
      .lean();
    const boxQtyByAlias = new Map();
    for (const master of bottlePerBoxMasters) {
      const bpb = Number(master.bottlePerBox) || 0;
      for (const alias of [master.plainBottleName, master.bottleName, ...(master.bottleNames || [])]) {
        if (alias && bpb > 0) boxQtyByAlias.set(alias.trim().toUpperCase(), bpb);
      }
    }

    // 3. Spans & Block calculations
    const augmentedItems = [];
    for (const block of selectedBlocks) {
      const blockSize = block.length;
      const firstRow = block[0];
      const dateStr = firstRow.planDate ? new Date(firstRow.planDate).toISOString().split('T')[0] : '';
      const rawCompId = firstRow.canonicalCompanyId || (firstRow.companyId?._id || firstRow.companyId) || firstRow.companyName || 'UNASSIGNED';
      const compIdStr = String(rawCompId).trim();
      const blockKey = `${dateStr}__${compIdStr}__${firstRow.canonicalBottleNormalized}`;

      const poolKey = `${compIdStr}::${firstRow.canonicalBottle}::${dateStr}`;
      const poolStock = poolStockMap.get(poolKey) || { plainStock: 0, openingStock: 0 };

      // Process runs: merge across all consecutive rows with same process (across brands)
      let procRunStart = 0;
      while (procRunStart < blockSize) {
        const proc = String(block[procRunStart].process || '').trim().toUpperCase();
        let procRunEnd = procRunStart + 1;
        while (procRunEnd < blockSize) {
          const nextProc = String(block[procRunEnd].process || '').trim().toUpperCase();
          if (nextProc === proc) {
            procRunEnd++;
          } else {
            break;
          }
        }
        const procSpan = procRunEnd - procRunStart;

        // Brand per row (not grouped): each row shows its brand individually
        for (let bIdx = procRunStart; bIdx < procRunEnd; bIdx++) {
          block[bIdx].brandSpan = 1;
          block[bIdx].isFirstInBrand = true;
        }

        for (let pIdx = procRunStart; pIdx < procRunEnd; pIdx++) {
          block[pIdx].processSpan = (pIdx === procRunStart) ? procSpan : 0;
          block[pIdx].isFirstInProcess = (pIdx === procRunStart);
        }

        procRunStart = procRunEnd;
      }

      // Assign block fields & Yellow Warning flags
      for (let i = 0; i < blockSize; i++) {
        const row = block[i];
        const coatedQty = getCoatedQty(row);
        const calculatedBalanceToMake = calculateBalanceToMake(row.orderQty, coatedQty);
        const balanceToMake = calculatedBalanceToMake;
        const isCompleted = (row.orderQty || 0) > 0 && coatedQty >= (row.orderQty || 0);

        await resolveEffectivePlanSplits(row);

        let rowUsedFrom = [];
        let rowUsedFromTooltip = '';
        if (Array.isArray(row.stockAllocation) && row.stockAllocation.length > 0) {
          const planCompanyId = (row.companyId?._id || row.companyId)?.toString();
          const hasExternalSource = row.stockAllocation.some(a =>
            (a.companyId?._id || a.companyId)?.toString() !== planCompanyId && Number(a.qty) > 0
          );
          if (hasExternalSource) {
            rowUsedFrom = row.stockAllocation
              .filter(a => Number(a.qty) > 0)
              .map(a => {
                const cIdStr = (a.companyId?._id || a.companyId)?.toString();
                const cName = companyNameMap.get(cIdStr) || 'Company';
                return {
                  companyId: cIdStr,
                  companyName: cName,
                  qty: Number(a.qty)
                };
              });
            rowUsedFromTooltip = rowUsedFrom.map(u => `${u.companyName}: ${u.qty}`).join(', ');
          }
        }

        const isPlainShade = (row.coatingShade || row.colour || "").trim().toUpperCase() === "PLAIN";
        const livePlainStock = poolStock.stockResolutionWarning
          ? null
          : (Number.isFinite(Number(poolStock.plainStock)) ? Number(poolStock.plainStock) : null);
        const displayedPlainStock = isPlainShade
          ? livePlainStock
          : (row.plainStock !== null && row.plainStock !== undefined
            ? Number(row.plainStock)
            : (row.poolPlainStock !== null && row.poolPlainStock !== undefined
              ? Number(row.poolPlainStock)
              : poolStock.plainStock));

        const bNameKey = String(row.bottleName || "").trim().toUpperCase();
        const pNameKey = String(row.plainBottle || row.plainBottleName || row.canonicalBottle || "").trim().toUpperCase();
        const masterBoxQty = boxQtyByAlias.get(bNameKey) || boxQtyByAlias.get(pNameKey) || 0;
        const planBoxQty = Number(row.boxQty) || 0;
        const effectiveBoxQty = planBoxQty > 0 ? planBoxQty : (masterBoxQty > 0 ? masterBoxQty : 0);
        const effectiveOrderQty = Number(row.orderQty) || 0;
        const effectiveNoOfBoxes = effectiveBoxQty > 0 && effectiveOrderQty > 0
          ? Math.ceil(effectiveOrderQty / effectiveBoxQty)
          : (Number(row.noOfBoxes) || 0);
        const readyBoxFields = getReadyBoxFields({ ...row, boxQty: effectiveBoxQty, coatingCompletedQty: coatedQty });

        const augmentedRow = {
          ...row,
          blockKey,
          blockSize,
          blockIndex: i,
          isFirstInBlock: (i === 0),
          bottleSpan: (i === 0) ? blockSize : 0,
          stockSpan: (i === 0) ? blockSize : 0,
          boxSpan: (i === 0) ? blockSize : 0,
          plainStock: displayedPlainStock,
          stockResolutionWarning: row.stockResolutionWarning || poolStock.stockResolutionWarning || null,
          openingStock: row.openingStock ?? poolStock.openingStock,
          availableStock: displayedPlainStock,
          livePlainStock: displayedPlainStock,
          boxQty: effectiveBoxQty || row.boxQty || null,
          noOfBoxes: effectiveNoOfBoxes,
          readyBoxes: readyBoxFields.readyBoxes !== null ? readyBoxFields.readyBoxes : (row.readyBoxes || 0),
          looseQty: readyBoxFields.looseQty !== null ? readyBoxFields.looseQty : (row.looseQty || 0),
          showLooseQty: readyBoxFields.showLooseQty,
          coatingCompletedQty: coatedQty,
          coatedQty,
          coatingRejectedQty: getCoatingRejectedQty(row.qtyEntries, effectiveBoxQty || row.boxQty),
          balanceToMake,
          status: isCompleted,
          sentToReadyQty: row.sentToReadyQty || 0,
          usedFrom: rowUsedFrom,
          usedFromTooltip: rowUsedFromTooltip,
          readyActions: computeReadyActions(row),
          stockWarning: Boolean(row.stockWarning),
          isYellow: Boolean(row.stockWarning),
          stockWarningTooltip: row.warningMessage || "",
          groupStockWarning: Boolean(row.stockWarning),
          groupStockWarningTooltip: row.warningMessage || "",
          bottleSplits: (row.bottleSplits && row.bottleSplits.length > 0)
            ? row.bottleSplits.map(b => {
              const bpb = Number(b.bottlePerBox) || effectiveBoxQty || null;
              return {
                ...b,
                bottlePerBox: bpb,
                readyBoxes: bpb > 0 ? Math.floor((Number(b.qty) || coatedQty) / bpb) : 0,
                looseQty: bpb > 0 ? ((Number(b.qty) || coatedQty) % bpb) : 0
              };
            })
            : [{
              bottleId: row.bottleId || null,
              bottleName: row.bottleName,
              qty: coatedQty,
              bottlePerBox: effectiveBoxQty || null,
              readyBoxes: effectiveBoxQty > 0 ? Math.floor(coatedQty / effectiveBoxQty) : 0,
              looseQty: effectiveBoxQty > 0 ? (coatedQty % effectiveBoxQty) : 0
            }],
          bottlePerBoxLines: (row.bottleSplits || []).filter(b => (Number(b.qty) || 0) > 0).length > 1
            ? (row.bottleSplits || []).filter(b => (Number(b.qty) || 0) > 0).map(b => `${b.bottleName} – ${b.bottlePerBox || effectiveBoxQty || ''}`)
            : [effectiveBoxQty ? String(effectiveBoxQty) : (row.boxQty ? String(row.boxQty) : '')],
          readyBoxesLines: (row.bottleSplits || []).filter(b => (Number(b.qty) || 0) > 0).length > 1
            ? (row.bottleSplits || []).filter(b => (Number(b.qty) || 0) > 0).map(b => `${b.bottleName}: ${b.readyBoxes} box${b.looseQty ? ' (' + b.looseQty + ' loose)' : ''}`)
            : [],
          connectedBottles: poolStock.connectedBottles || [],
          hasConnections: Boolean(poolStock.hasConnections)
        };
        augmentedItems.push(augmentedRow);
      }
    }

    const breakdowns = await computePlanBottleBreakdowns(augmentedItems, {
      quantitySelector: getCoatedQty,
      bottlePerBoxMasters
    });
    const augmentedItemsWithBreakdowns = augmentedItems.map((item, index) => ({
      ...item,
      ...(breakdowns[index] || {})
    }));
    await adoptStoredSoldPendingPlans(augmentedItemsWithBreakdowns, "LacquerPlan");
    await attachChallanSoldAndPending(augmentedItemsWithBreakdowns, "LacquerPlan");
    const pageRowsWithMasterDisplay = await addPlanMasterDisplay(augmentedItemsWithBreakdowns);
    const lastRow = augmentedItemsWithBreakdowns[augmentedItemsWithBreakdowns.length - 1];
    const nextCursor = hasMore && lastRow ? `${lastRow.blockKey || lastRow.planDate || 'c'}|${lastRow._id}` : null;

    res.status(200).json({
      success: true,
      data: {
        items: pageRowsWithMasterDisplay,
        nextCursor,
        hasMore
      }
    });
  } catch (error) {
    console.error("Error in lacquerPlan getPlansPaginated:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};

// Get Month Status
exports.getMonthStatus = async (req, res) => {
  try {
    const { month } = req.query; // YYYY-MM
    if (!month) return res.status(400).json({ success: false, message: "Month is required" });

    const [year, m] = month.split('-');
    const startOfMonth = new Date(Date.UTC(year, m - 1, 1));
    const endOfMonth = new Date(Date.UTC(year, m, 0, 23, 59, 59, 999));

    const plans = await LacquerPlan.find({
      isDeleted: false,
      planDate: { $gte: startOfMonth, $lte: endOfMonth }
    }).select('planDate').lean();

    const activeDates = new Set();
    plans.forEach(p => {
      if (p.planDate) {
        const d = new Date(p.planDate).toISOString().split('T')[0];
        activeDates.add(d);
      }
    });

    res.status(200).json({ success: true, activeDates: Array.from(activeDates) });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};

// Validate Stock Warning for a row
exports.validateStockWarning = async (req, res) => {
  try {
    const { bottleName, companyId, orderQty, excludeRowId, excludePlanIds, planDate, date } = req.query;

    if (!bottleName || !companyId || !orderQty) {
      return res.status(400).json({
        success: false,
        message: "bottleName, companyId, and orderQty are required"
      });
    }

    const warning = await validateRowStockWarning(
      bottleName,
      companyId,
      parseInt(orderQty, 10),
      excludeRowId || null,
      planDate || date || null,
      excludePlanIds || null
    );

    res.status(200).json({ success: true, data: warning });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};

// Dedicated completion checker for Previous-Day Import
// Rule: balanceToMake = orderQty - coatingCompletedQty
// - Positive balance: production is pending.
// - Zero balance: production is completed.
// - Negative balance: production is completed, including overproduction.
// Valid completed row requires orderQty > 0 and coatingCompletedQty > 0.
const isPreviousDaySourcePlanCompleted = (p) => {
  if (!p) return false;
  if (p.isClosed || p.productionStatus === 'CLOSED') return true;
  const order = Number(p.orderQty) || 0;
  const coated = getCoatedQty(p);
  if (order <= 0 || coated <= 0) return false;
  return calculateBalanceToMake(order, coated) <= 0;
};

// Import Previous Day
const buildImportCompanyFilter = async companyId => {
  if (!companyId) return null;
  if (companyId === "UNASSIGNED") {
    const assignedBrands = await Brand.find({
      companyId: { $ne: null },
      isDeleted: { $ne: true }
    }).select("_id").lean();
    return {
      $and: [
        { $or: [{ companyId: null }, { companyId: { $exists: false } }] },
        { brandId: { $nin: assignedBrands.map(brand => brand._id) } }
      ]
    };
  }
  if (!mongoose.Types.ObjectId.isValid(companyId)) {
    throw new Error("A valid companyId is required to filter previous plans.");
  }
  const companyObjectId = new mongoose.Types.ObjectId(companyId);
  const companyBrands = await Brand.find({
    companyId: companyObjectId,
    isDeleted: { $ne: true }
  }).select("_id").lean();
  return {
    $or: [
      { companyId: companyObjectId },
      { brandId: { $in: companyBrands.map(brand => brand._id) } }
    ]
  };
};

exports.importPreviousDay = async (req, res) => {
  try {
    const { targetDate, sourceDate, importMode, companyId } = req.body;
    if (!targetDate) return res.status(400).json({ success: false, message: 'Target date is required' });

    const target = new Date(targetDate);
    if (Number.isNaN(target.getTime())) {
      return res.status(400).json({ success: false, message: "A valid target date is required." });
    }

    const previousCalendarDay = new Date(target);
    previousCalendarDay.setUTCHours(0, 0, 0, 0);
    previousCalendarDay.setUTCDate(previousCalendarDay.getUTCDate() - 1);

    let prev = new Date(sourceDate || previousCalendarDay);
    if (Number.isNaN(prev.getTime())) {
      return res.status(400).json({ success: false, message: "A valid source date is required." });
    }
    prev.setUTCHours(0, 0, 0, 0);
    const isDefaultPreviousDay = prev.getTime() === previousCalendarDay.getTime();

    const getDayRange = date => {
      const start = new Date(date);
      start.setUTCHours(0, 0, 0, 0);
      const end = new Date(start);
      end.setUTCHours(23, 59, 59, 999);
      return { start, end };
    };
    let { start: startOfPrevDay, end: endOfPrevDay } = getDayRange(prev);
    const companyFilter = await buildImportCompanyFilter(companyId);
    const sourceFilter = {
      isDeleted: false,
      isArchived: { $ne: true },
      isSoftRemoved: { $ne: true },
      isSibling: { $ne: true }
    };
    const loadSourcePlans = dateRange => LacquerPlan.find({
      ...sourceFilter,
      ...(companyFilter || {}),
      planDate: { $gte: dateRange.start, $lte: dateRange.end }
    }).populate('brandId', 'name').populate('variantId', 'variantName').lean();

    let oldPlans = await loadSourcePlans({ start: startOfPrevDay, end: endOfPrevDay });
    let usedNearestEarlierDate = false;

    if (!oldPlans || oldPlans.length === 0) {
      if (isDefaultPreviousDay) {
        const fyRange = getFinancialYearRange(getFinancialYear(target));
        const nearestPlan = fyRange
          ? await LacquerPlan.findOne({
            ...sourceFilter,
            ...(companyFilter || {}),
            planDate: { $gte: fyRange.startDate, $lt: startOfPrevDay }
          }).sort({ planDate: -1, _id: -1 }).select("planDate").lean()
          : null;

        if (!nearestPlan) {
          return res.status(404).json({ success: false, message: "No earlier plans found" });
        }

        prev = new Date(nearestPlan.planDate);
        prev.setUTCHours(0, 0, 0, 0);
        ({ start: startOfPrevDay, end: endOfPrevDay } = getDayRange(prev));
        oldPlans = await loadSourcePlans({ start: startOfPrevDay, end: endOfPrevDay });
        usedNearestEarlierDate = true;
      } else {
        return res.status(404).json({ success: false, message: "No plans found for selected source date" });
      }
    }

    const sourceDateKey = prev.toISOString().slice(0, 10);
    const sourceDateLabel = `${String(prev.getUTCDate()).padStart(2, '0')}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}-${prev.getUTCFullYear()}`;
    if (usedNearestEarlierDate) {
      return res.status(200).json({
        success: true,
        requiresSourceDateConfirmation: true,
        sourceDate: sourceDateKey,
        sourceDateLabel,
        message: `Plans from ${sourceDateLabel} will be imported.`
      });
    }

    const startOfTargetDay = new Date(targetDate);
    startOfTargetDay.setUTCHours(0, 0, 0, 0);
    const endOfTargetDay = new Date(targetDate);
    endOfTargetDay.setUTCHours(23, 59, 59, 999);

    const existingTargetPlans = await LacquerPlan.find({
      ...(companyFilter || {}),
      isDeleted: false,
      isArchived: { $ne: true },
      isSoftRemoved: { $ne: true },
      isSibling: { $ne: true },
      planDate: { $gte: startOfTargetDay, $lte: endOfTargetDay }
    }).populate('brandId', 'name').populate('variantId', 'variantName').lean();

    // Check if target date already has rows imported from source date
    const hasExistingImport = existingTargetPlans.some(p =>
      (p.importedFromId && oldPlans.some(op => op._id.toString() === p.importedFromId.toString())) ||
      (p.importedFromDate && (new Date(p.importedFromDate).toISOString().split('T')[0] === new Date(sourceDate || prev).toISOString().split('T')[0]))
    );

    // If target date already contains an import from source date and user hasn't chosen mode, prompt
    if (hasExistingImport && !importMode) {
      return res.status(200).json({
        success: true,
        requiresConfirmation: true,
        hasExistingImport: true,
        sourceDate: sourceDateKey,
        sourceDateLabel,
        message: 'This date already has imports from that source date. Choose how to proceed.'
      });
    }

    // Format source date string for history
    const srcDateObj = new Date(sourceDate || prev);
    const day = String(srcDateObj.getUTCDate()).padStart(2, '0');
    const month = String(srcDateObj.getUTCMonth() + 1).padStart(2, '0');
    const year = srcDateObj.getUTCFullYear();
    const sourceDateFormatted = `${day}-${month}-${year}`;

    // Enrich old plans and linked Printing plans using the same Sold calculation.
    // Sold dispatch entries are counted only when their own dispatch/challan date
    // is on or before the target date being imported into.
    await attachChallanSoldAndPending(oldPlans, "LacquerPlan", null, new Date(targetDate));

    const sourcePrintingPlans = await PrintingPlan.find({
      isDeleted: false,
      planDate: { $gte: startOfPrevDay, $lte: endOfPrevDay }
    }).lean();
    await attachChallanSoldAndPending(sourcePrintingPlans, "PrintingPlan", null, new Date(targetDate));

    const normalizeIdentityValue = (value) => String(value?._id || value || "")
      .trim()
      .toUpperCase();
    const normalizeBottleIdentity = (value) => String(value || "")
      .trim()
      .toUpperCase()
      .replace(/[\s\-]+/g, "");

    const linkedPrintingPlansByLacquer = new Map();
    for (const lacquer of oldPlans) {
      const lacquerId = lacquer._id?.toString();
      const linked = sourcePrintingPlans.filter(printing => {
        if (printing.lacquerPlanId && lacquerId &&
            printing.lacquerPlanId.toString() === lacquerId) {
          return true;
        }

        const sameCompany = !lacquer.companyId || !printing.companyId ||
          normalizeIdentityValue(lacquer.companyId) === normalizeIdentityValue(printing.companyId);
        const sameShade = normalizeIdentityValue(lacquer.coatingShade) ===
          normalizeIdentityValue(printing.coatingShade);
        const sameBrand = !lacquer.brandId || !printing.brandId ||
          normalizeIdentityValue(lacquer.brandId) === normalizeIdentityValue(printing.brandId);
        const lacquerVariant = lacquer.variantId || lacquer.variantName;
        const printingVariant = printing.variantId || printing.printingVariant;
        const sameVariant = !lacquerVariant || !printingVariant ||
          normalizeIdentityValue(lacquerVariant) === normalizeIdentityValue(printingVariant);
        const sameBottle = normalizeBottleIdentity(lacquer.plainBottleName || lacquer.bottleName) ===
          normalizeBottleIdentity(printing.plainBottleName || printing.bottleName);

        return sameCompany && sameShade && sameBrand && sameVariant && sameBottle;
      });
      linkedPrintingPlansByLacquer.set(lacquerId, linked);
    }

    // Import the new pair-aware function
    const { 
      evaluateCarryDecision, 
      isPreviousImportLacquerCarryableWithPair 
    } = require("../utils/planChallanSync");

    const openCandidates = oldPlans.filter(p => {
      const linkedPrinting = linkedPrintingPlansByLacquer.get(p._id?.toString()) || [];
      // Use the first linked Printing if exists, otherwise null
      const linkedPrintingRow = linkedPrinting.length > 0 ? linkedPrinting[0] : null;
      return isPreviousImportLacquerCarryableWithPair(p, linkedPrintingRow);
    });
    
    const completedCandidates = oldPlans.filter(p => {
      const linkedPrinting = linkedPrintingPlansByLacquer.get(p._id?.toString()) || [];
      const linkedPrintingRow = linkedPrinting.length > 0 ? linkedPrinting[0] : null;
      return !isPreviousImportLacquerCarryableWithPair(p, linkedPrintingRow);
    });

    // Log carry decisions with new business rule
    console.log(`[Import Lacquer] Carry decisions for ${oldPlans.length} source rows from ${prev.toISOString().split('T')[0]}:`);
    for (const p of oldPlans) {
      const linkedPrinting = linkedPrintingPlansByLacquer.get(p._id?.toString()) || [];
      const linkedPrintingRow = linkedPrinting.length > 0 ? linkedPrinting[0] : null;
      
      const lacquerDecision = evaluateCarryDecision(p, 'LacquerPlan');
      let decisionText = lacquerDecision.reason;
      
      if (linkedPrintingRow) {
        const printingDecision = evaluateCarryDecision(linkedPrintingRow, 'PrintingPlan');
        decisionText += ` | Linked Printing: ${printingDecision.reason}`;
      }
      
      const shouldCarry = isPreviousImportLacquerCarryableWithPair(p, linkedPrintingRow);
      console.log(`  ${p.variantId?.variantName || p.bottleName}: ${shouldCarry ? 'CARRY' : 'DROP'} - ${decisionText}`);
    }

    let completedSentCount = 0;
    let notCarriedCount = 0;

    for (const p of oldPlans) {
      const originalOrder = Number(p.orderQty) || 0;
      const soldFromChallans = Number(p.soldQty || 0);
      const linkedPrintingPlans = linkedPrintingPlansByLacquer.get(p._id?.toString()) || [];
      const linkedPrintingRow = linkedPrintingPlans.length > 0 ? linkedPrintingPlans[0] : null;
      const shouldCarry = isPreviousImportLacquerCarryableWithPair(p, linkedPrintingRow);
      const carryForwardOrder = shouldCarry ? originalOrder : 0;

      if (carryForwardOrder <= 0) {
        if (soldFromChallans > 0 || p.readyToDispatch) {
          completedSentCount++;
        } else {
          notCarriedCount++;
        }
      }
    }

    // Carry-forward formula:
    // carryForwardOrder = Math.max(0, originalOrder - soldFromChallans)
    // carryForwardCoated = Math.max(0, originalCoated - soldFromChallans)
    // Completed rows are skipped completely
    const newPlansData = (await Promise.all(openCandidates.map(async p => {
      await resolveEffectivePlanSplits(p);
      const { _id, createdAt, updatedAt, __v, ...rest } = p;
      let values = { ...rest };

      // If user selected without_changes, revert to original as-imported values if present
      if (importMode === 'without_changes' && p.originalImportedValues) {
        const orig = p.originalImportedValues;
        if (orig.orderQty !== undefined) values.orderQty = orig.orderQty;
        if (orig.boxQty !== undefined) values.boxQty = orig.boxQty;
        if (orig.noOfBoxes !== undefined) values.noOfBoxes = orig.noOfBoxes;
        if (orig.remarks !== undefined) values.remarks = orig.remarks;
        if (orig.process !== undefined) values.process = orig.process;
      }

      const originalOrder = Number(values.orderQty) || 0;
      const sourceCoated = getCoatedQty(p);
      const sourceRejected = getCoatingRejectedQty(p.qtyEntries, p.boxQty);

      // Exact copy of the source row: nothing is recalculated into different numbers
      const carryForwardOrder = originalOrder;
      const carryForwardCoated = sourceCoated;
      const recalculatedBalanceToMake = calculateBalanceToMake(carryForwardOrder, carryForwardCoated);

      // Derive source row lines with single model (carriedQty + newQty)
      const { lines: srcLines } = await deriveRowLines(p);
      const srcTotalQty = srcLines.reduce((sum, l) => sum + (Number(l.totalQty) || 0), 0);

      let carriedSplit = [];
      let carriedBottleSplits = [];
      if (carryForwardCoated > 0 && srcLines.length > 0) {
        let allocatedSoFar = 0;
        carriedSplit = srcLines.map((l, idx) => {
          let q = 0;
          if (idx === srcLines.length - 1) {
            q = Math.max(0, carryForwardCoated - allocatedSoFar);
          } else {
            q = srcTotalQty > 0 ? Math.round((Number(l.totalQty || 0) / srcTotalQty) * carryForwardCoated) : 0;
            allocatedSoFar += q;
          }
          return {
            companyId: l.companyId,
            bottleId: l.bottleId,
            bottleName: l.bottleName,
            bottlePerBox: l.bottlePerBox,
            qty: q
          };
        });

        // Group by bottle for bottleSplits
        const bottleMap = new Map();
        for (const cs of carriedSplit) {
          const bKey = cs.bottleId ? cs.bottleId.toString() : (cs.bottleName || 'default').trim().toLowerCase();
          if (!bottleMap.has(bKey)) {
            bottleMap.set(bKey, {
              bottleId: cs.bottleId,
              bottleName: cs.bottleName,
              bottlePerBox: cs.bottlePerBox,
              qty: 0
            });
          }
          bottleMap.get(bKey).qty += cs.qty;
        }

        const { resolveBottlePerBoxDoc } = require("../utils/stockRecompute");
        carriedBottleSplits = await Promise.all(Array.from(bottleMap.values()).map(async (b) => {
          const doc = await resolveBottlePerBoxDoc(b.bottleId || b.bottleName);
          const bpb = Number(doc?.bottlePerBox) > 0 ? Number(doc.bottlePerBox) : (Number(b.bottlePerBox) || 0);
          const rBoxes = bpb > 0 ? Math.floor(b.qty / bpb) : 0;
          const lQty = bpb > 0 ? (b.qty % bpb) : b.qty;
          return {
            bottleId: b.bottleId,
            bottleName: b.bottleName,
            bottlePerBox: bpb || null,
            qty: b.qty,
            readyBoxes: rBoxes,
            looseQty: lQty
          };
        }));
      }

      const boxQty = Number(values.boxQty) || 0;
      const recalculatedNoOfBoxes = (values.noOfBoxes !== undefined && values.noOfBoxes !== null)
        ? values.noOfBoxes
        : ((boxQty > 0 && carryForwardOrder > 0) ? Math.ceil(carryForwardOrder / boxQty) : 0);

      const totalReadyBoxes = carriedBottleSplits.length > 0
        ? carriedBottleSplits.reduce((sum, b) => sum + (Number(b.readyBoxes) || 0), 0)
        : (Number(p.readyBoxes) || 0);
      const totalLooseQty = carriedBottleSplits.length > 0
        ? carriedBottleSplits.reduce((sum, b) => sum + (Number(b.looseQty) || 0), 0)
        : (Number(p.looseQty) || 0);
      const bottlePerBoxLines = carriedBottleSplits.length > 1
        ? carriedBottleSplits.map(b => b.bottlePerBox ? `${b.bottlePerBox} (${b.bottleName})` : `Missing Bottle Per Box master (${b.bottleName})`)
        : carriedBottleSplits.map(b => b.bottlePerBox ? String(b.bottlePerBox) : `Missing Bottle Per Box master (${b.bottleName})`);
      const readyBoxesLines = carriedBottleSplits.length > 1
        ? carriedBottleSplits.map(b => b.readyBoxes === null ? `Missing Bottle Per Box master (${b.bottleName})` : `${b.readyBoxes} (${b.bottleName}) · Loose: ${b.looseQty}`)
        : [];

      const historyNote = `Carried from ${sourceDateFormatted}: order ${carryForwardOrder}, coated ${carryForwardCoated}`;

      const snapshot = {
        orderQty: carryForwardOrder,
        coatingCompletedQty: carryForwardCoated,
        coatedQty: carryForwardCoated,
        balanceToMake: recalculatedBalanceToMake,
        boxQty: values.boxQty,
        noOfBoxes: recalculatedNoOfBoxes,
        dispatchPendingQty: values.dispatchPendingQty ?? null,
        dispatchBalance: values.dispatchBalance ?? null,
        soldQty: values.soldQty ?? null,
        plainStock: values.plainStock,
        readyBoxes: totalReadyBoxes,
        looseQty: totalLooseQty,
        bottleSplits: carriedBottleSplits,
        remarks: values.remarks,
        process: values.process
      };

      return {
        ...values,
        orderQty: carryForwardOrder,
        orderQtyInitial: carryForwardOrder,
        noOfBoxes: recalculatedNoOfBoxes,
        coatingCompletedQty: carryForwardCoated,
        coatedQty: carryForwardCoated,
        stockCoatedQty: carryForwardCoated,
        balanceToMake: recalculatedBalanceToMake,
        appliedStockDeduction: 0,
        stockAllocation: carriedSplit,
        stockAllocationInitial: carriedSplit,
        carriedStockAllocation: carriedSplit,
        bottleSplits: carriedBottleSplits,
        readyBoxes: totalReadyBoxes,
        looseQty: totalLooseQty,
        showLooseQty: carryForwardCoated > 0 || totalLooseQty > 0,
        bottlePerBoxLines,
        readyBoxesLines,
        coatedQtyInitial: carryForwardCoated,
        carriedFromCoatedQty: carryForwardCoated,
        qtyEntries: [
          ...((carryForwardCoated > 0 || sourceRejected > 0) ? [{
            type: 'coatingCompletedQty',
            subType: 'carried',
            qty: carryForwardCoated,
            rejectionQty: sourceRejected,
            rejectionBoxes: 0,
            rejectionLooseQty: sourceRejected,
            runningTotal: carryForwardCoated,
            stockAllocation: carriedSplit,
            note: `Carried from ${sourceDateFormatted}`,
            at: new Date(),
            by: req.user?.username || req.user?.name || req.user?.email || 'System'
          }] : []),
          {
            type: 'orderQty',
            subType: 'order',
            qty: carryForwardOrder,
            runningTotal: carryForwardOrder,
            note: historyNote,
            at: new Date(),
            by: req.user?.username || req.user?.name || req.user?.email || 'System'
          }
        ],
        orderHistory: [{
          date: new Date(),
          originalOrder: carryForwardOrder,
          updatedOrder: carryForwardOrder,
          totalOrder: carryForwardOrder,
          notes: historyNote
        }],
        stockSources: (p.stockSources && p.stockSources.length > 0)
          ? p.stockSources
          : (p.companyId ? [p.companyId] : []),
        planDate: new Date(targetDate),
        isEditedAfterImport: false,
        lastEditedAt: null,
        originalImportedValues: snapshot,
        importedFromId: p._id,
        importedFromDate: prev,
        productionStatus: 'ACTIVE',
        isClosed: false,
        isSoftRemoved: false,
        isArchived: false,
        isSibling: false,
        cancelledQty: 0,
        sentToReadyQty: 0,
        readyToDispatch: null
      };
    }))).filter(c => c.orderQty > 0);

    let newPlans = [];
    const alreadyImportedSourceIds = new Set(
      existingTargetPlans
        .filter(p => p.importedFromId)
        .map(p => p.importedFromId.toString())
    );

    if (importMode === 'with_changes' && hasExistingImport) {
      for (const candidate of newPlansData) {
        const existingImport = existingTargetPlans.find(p =>
          p.importedFromId?.toString() === candidate.importedFromId.toString()
        );

        if (existingImport) {
          // STRICT RULE: PRESERVE target day's latest production data (orderQty, coatingCompletedQty, coatedQty, balanceToMake, stockAllocation, qtyEntries).
          // Only update non-destructive descriptive fields if modified in source.
          const metaUpdates = {
            importedFromDate: candidate.importedFromDate
          };
          if (candidate.remarks && candidate.remarks !== existingImport.remarks) {
            metaUpdates.remarks = candidate.remarks;
          }
          if (candidate.boxQty && candidate.boxQty !== existingImport.boxQty) {
            metaUpdates.boxQty = candidate.boxQty;
          }
          await LacquerPlan.updateOne(
            { _id: existingImport._id },
            { $set: metaUpdates }
          );
          alreadyImportedSourceIds.add(candidate.importedFromId.toString());
        }
      }

      // Add only new rows (not already imported)
      const plansToInsert = newPlansData.filter(newP =>
        !alreadyImportedSourceIds.has(newP.importedFromId.toString())
      );

      if (plansToInsert.length > 0) {
        await assignGroupsAndSequences(plansToInsert);
        newPlans = await LacquerPlan.insertMany(plansToInsert);
      }
    } else if (importMode === 'without_changes' && hasExistingImport) {
      // Keep existing target records untouched; only add rows that haven't been imported yet
      const plansToInsert = newPlansData.filter(newP =>
        !alreadyImportedSourceIds.has(newP.importedFromId.toString())
      );

      if (plansToInsert.length > 0) {
        await assignGroupsAndSequences(plansToInsert);
        newPlans = await LacquerPlan.insertMany(plansToInsert);
      }
    } else {
      // First import: insert rows that are not already imported by source plan ID
      const plansToInsert = newPlansData.filter(newP =>
        !existingTargetPlans.some(existP =>
          existP.importedFromId && existP.importedFromId.toString() === newP.importedFromId.toString()
        )
      );

      if (plansToInsert.length > 0) {
        await assignGroupsAndSequences(plansToInsert);
        newPlans = await LacquerPlan.insertMany(plansToInsert);
      }
    }

    // Calculate stock warnings for candidate plans (for preview response)
    const warningCandidates = newPlansData.filter(candidate =>
      candidate.bottleName && candidate.companyId && candidate.orderQty
    );
    const warningResults = await Promise.all(warningCandidates.map(async candidate => {
      try {
        const warning = await validateRowStockWarning(
          candidate.bottleName,
          candidate.companyId,
          candidate.orderQty,
          null,
          candidate.planDate || targetDate
        );
        return warning?.hasWarning ? {
          sourcePlanId: candidate.importedFromId,
          bottleName: candidate.bottleName,
          orderQty: warning.orderQty,
          availableStock: warning.availableStock,
          overBy: warning.overBy,
          details: warning.details
        } : null;
      } catch (err) {
        console.error('Stock warning calculation error for import:', err);
        return null;
      }
    }));
    const stockWarnings = warningResults.filter(Boolean);

    const carriedCount = newPlans.length;
    const summaryMsg = `${carriedCount} rows carried, ${completedSentCount} completed rows sent to Ready To Dispatch, ${notCarriedCount} not carried`;

    res.status(200).json({
      success: true,
      data: newPlans,
      carriedCount,
      completedSentCount,
      notCarriedCount,
      skippedCount: alreadyImportedSourceIds ? alreadyImportedSourceIds.size : 0,
      skippedCompletedCount: oldPlans.length - openCandidates.length,
      importMode: importMode || 'normal',
      message: summaryMsg,
      stockWarnings,
      sourceDate: sourceDateKey,
      sourceDateLabel,
      hasStockWarnings: stockWarnings.length > 0
    });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};


/**
 * Computes full chronological history for a Lacquer Plan row.
 * Handles Order Qty and Coating Completed Qty entries, initial opening balance,
 * edit adjustments, soft-deleted entries, running totals, and balance after each entry.
 */
function formatUsedFrom(allocation, fallbackCompanyId, fallbackCompanyName, fallbackQty, companyNameMap) {
  let list = [];
  if (Array.isArray(allocation) && allocation.length > 0) {
    list = allocation
      .filter(a => Number(a.qty) !== 0)
      .map(a => {
        const cid = (a.companyId?._id || a.companyId)?.toString();
        const cName = (companyNameMap && companyNameMap.get(cid)) || a.companyName || a.companyId?.name || 'Company';
        const bName = a.bottleName || a.bottleId?.plainBottleName || a.bottleId?.bottleName || '';
        const lineLabel = bName ? `${cName} · ${bName}` : cName;
        return {
          companyId: cid,
          companyName: cName,
          bottleName: bName,
          lineLabel,
          qty: Number(a.qty)
        };
      });
  }

  if (list.length === 0 && Number(fallbackQty) !== 0) {
    const cid = (fallbackCompanyId?._id || fallbackCompanyId)?.toString();
    const cName = fallbackCompanyName || (companyNameMap && companyNameMap.get(cid)) || 'Own Company';
    list = [{
      companyId: cid,
      companyName: cName,
      bottleName: '',
      lineLabel: cName,
      qty: Number(fallbackQty) || 0
    }];
  }

  let text = '-';
  if (list.length === 1) {
    const item = list[0];
    const prefix = item.qty > 0 ? `+${item.qty}` : `${item.qty}`;
    text = `${item.lineLabel || item.companyName} ${prefix}`;
  } else if (list.length > 1) {
    text = list.map(s => {
      const prefix = s.qty > 0 ? `+${s.qty}` : `${s.qty}`;
      return `${s.lineLabel || s.companyName} ${prefix}`;
    }).join(', ');
  }

  return {
    usedFrom: list,
    usedFromText: text
  };
}

function computePlanRowHistory(plan, plainStock, companyNameMap = new Map()) {
  const entries = Array.isArray(plan.qtyEntries) ? [...plan.qtyEntries] : [];
  entries.sort((a, b) => new Date(a.at || a.createdAt || 0) - new Date(b.at || b.createdAt || 0));

  // 1. Order initial & active additions
  let orderEntries = entries.filter(e =>
    (e.subType === 'order' || e.type === 'orderQty' || (e.type === 'added' && !e.subType) || (e.type === 'edit-adjustment' && e.subType === 'order')) &&
    e.type !== 'opening' &&
    e.type !== 'carried' &&
    !e.opening
  );
  let activeOrderEntriesSum = orderEntries.filter(e => !e.isDeleted).reduce((sum, e) => sum + Number(e.qty || 0), 0);

  let initialOrder = (typeof plan.orderQtyInitial === 'number' && plan.orderQtyInitial >= 0)
    ? plan.orderQtyInitial
    : (Number(plan.orderQty || 0) - activeOrderEntriesSum);
  if (initialOrder < 0) initialOrder = 0;

  // If the opening balance was also duplicated as the first order entry in qtyEntries, skip it
  if (
    initialOrder > 0 &&
    orderEntries.length > 0 &&
    !orderEntries[0].isDeleted &&
    Number(orderEntries[0].qty || 0) === initialOrder &&
    initialOrder + activeOrderEntriesSum > Number(plan.orderQty || 0)
  ) {
    orderEntries = orderEntries.slice(1);
    activeOrderEntriesSum = orderEntries.filter(e => !e.isDeleted).reduce((sum, e) => sum + Number(e.qty || 0), 0);
  }

  // 2. Coated initial & active additions
  const coatingEntries = entries.filter(isCoatingHistoryEntry);
  const activeCoatedEntriesSum = coatingEntries.filter(e => !e.isDeleted).reduce((sum, e) => sum + Number(e.qty || 0), 0);
  const coatingRejectionQty = getCoatingRejectedQty(entries, plan.boxQty);
  const carriedRejectionQty = entries
    .filter(entry => !entry.isDeleted && entry.type === 'coatingCompletedQty' && entry.subType === 'carried')
    .reduce((sum, entry) => sum + (Number(entry.rejectionQty) || 0), 0);

  const currentCoated = getCoatedQty(plan);
  let initialCoated = (typeof plan.coatedQtyInitial === 'number' && plan.coatedQtyInitial >= 0)
    ? plan.coatedQtyInitial
    : (currentCoated - activeCoatedEntriesSum);
  if (initialCoated < 0) initialCoated = 0;

  const finalOrder = (plan.orderQty !== undefined && plan.orderQty !== null) ? Number(plan.orderQty) : (initialOrder + activeOrderEntriesSum);
  const finalCoated = currentCoated;

  // Build Order History Rows
  let runningOrder = initialOrder;
  const orderRows = [];
  orderRows.push({
    sr: 1,
    at: plan.createdAt || plan.planDate || new Date(),
    type: 'Opening balance',
    rawType: 'opening',
    qtyChange: `${initialOrder}`,
    displayQty: `${initialOrder}`,
    runningTotal: initialOrder,
    balance: calculateBalanceToMake(initialOrder, initialCoated),
    by: plan.createdBy?.name || plan.createdBy || 'System',
    note: 'Opening balance',
    isDeleted: false
  });

  orderEntries.forEach((entry, idx) => {
    const isDel = !!entry.isDeleted;
    const qtyVal = Number(entry.qty || 0);
    if (!isDel) {
      runningOrder += qtyVal;
    }
    const typeLabel = isDel ? 'Removed' : (entry.type === 'edit-adjustment' ? 'Edit adjustment' : 'Added');
    const signPrefix = qtyVal > 0 ? `+${qtyVal}` : `${qtyVal}`;
    orderRows.push({
      sr: idx + 2,
      at: entry.at || new Date(),
      type: typeLabel,
      rawType: isDel ? 'removed' : (entry.type === 'edit-adjustment' ? 'edit-adjustment' : 'added'),
      qtyChange: signPrefix,
      displayQty: signPrefix,
      runningTotal: runningOrder,
      balance: calculateBalanceToMake(runningOrder, finalCoated),
      by: isDel ? (entry.deletedBy || entry.by || 'unknown') : (entry.by || 'unknown'),
      deletedAt: entry.deletedAt,
      note: entry.note || (isDel ? `Removed by ${entry.deletedBy || 'unknown'}` : ''),
      isDeleted: isDel,
      _id: entry._id
    });
  });

  // Build Coating History Rows
  const ownCompId = (plan.companyId?._id || plan.companyId)?.toString();
  const ownCompName = (companyNameMap && companyNameMap.get(ownCompId)) || plan.companyName || plan.companyId?.name || 'Own Company';
  const openingAlloc = (Array.isArray(plan.stockAllocationInitial) && plan.stockAllocationInitial.length > 0)
    ? plan.stockAllocationInitial
    : ((Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0 && coatingEntries.length === 0)
      ? plan.stockAllocation
      : []);
  const openingUsedFrom = formatUsedFrom(openingAlloc, ownCompId, ownCompName, initialCoated, companyNameMap);

  const carriedCoated = Number(plan.carriedFromCoatedQty || 0);
  const isCarried = carriedCoated > 0 && !!plan.importedFromDate;
  let carriedDateStr = '';
  if (isCarried) {
    const dObj = new Date(plan.importedFromDate);
    const dd = String(dObj.getUTCDate()).padStart(2, '0');
    const mm = String(dObj.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = dObj.getUTCFullYear();
    carriedDateStr = `${dd}-${mm}-${yyyy}`;
  }

  let runningCoated = initialCoated;
  const coatingRows = [];
  coatingRows.push({
    sr: 1,
    at: plan.createdAt || plan.planDate || new Date(),
    type: isCarried ? `Carried from ${carriedDateStr}` : 'Opening balance',
    rawType: 'opening',
    qtyChange: `${initialCoated}`,
    displayQty: `${initialCoated}`,
    runningTotal: initialCoated,
    stockRemaining: plainStock !== undefined ? plainStock : (plan.plainStock ?? 0),
    balance: calculateBalanceToMake(finalOrder, initialCoated),
    by: plan.createdBy?.name || plan.createdBy || 'System',
    note: isCarried ? `Carried from ${carriedDateStr}: coated ${carriedCoated}` : 'Opening balance',
    rejectionQty: carriedRejectionQty,
    rejectionBoxes: 0,
    rejectionLooseQty: carriedRejectionQty,
    isDeleted: false,
    usedFrom: openingUsedFrom.usedFrom,
    usedFromText: openingUsedFrom.usedFromText
  });

  coatingEntries.forEach((entry, idx) => {
    const isDel = !!entry.isDeleted;
    const qtyVal = Number(entry.qty || 0);
    if (!isDel) {
      runningCoated += qtyVal;
    }
    const typeLabel = isDel ? 'Removed' : (entry.type === 'edit-adjustment' ? 'Edit adjustment' : 'Added');
    const signPrefix = qtyVal > 0 ? `+${qtyVal}` : `${qtyVal}`;
    const entryUsedFrom = formatUsedFrom(entry.stockAllocation, ownCompId, ownCompName, qtyVal, companyNameMap);

    coatingRows.push({
      sr: idx + 2,
      at: entry.at || new Date(),
      type: typeLabel,
      rawType: isDel ? 'removed' : (entry.type === 'edit-adjustment' ? 'edit-adjustment' : 'added'),
      qtyChange: signPrefix,
      displayQty: signPrefix,
      runningTotal: runningCoated,
      stockRemaining: plainStock !== undefined ? plainStock : (plan.plainStock ?? 0),
      balance: calculateBalanceToMake(finalOrder, runningCoated),
      by: isDel ? (entry.deletedBy || entry.by || 'unknown') : (entry.by || 'unknown'),
      deletedAt: entry.deletedAt,
      note: entry.note || (isDel ? `Removed by ${entry.deletedBy || 'unknown'}` : ''),
      isDeleted: isDel,
      stockAllocation: entry.stockAllocation || [],
      usedFrom: entryUsedFrom.usedFrom,
      usedFromText: entryUsedFrom.usedFromText,
      rejectionQty: Number(entry.rejectionQty) || 0,
      rejectionBoxes: Number(entry.rejectionBoxes) || 0,
      rejectionLooseQty: Number(entry.rejectionLooseQty ?? entry.rejectionQty) || 0,
      _id: entry._id
    });
  });

  // Calculate current total used from
  const totalAllocMap = new Map();
  for (const a of (openingUsedFrom.usedFrom || [])) {
    if (a.companyId) {
      const key = a.bottleName ? `${a.companyId}_${a.bottleName}` : (a.companyId || 'default');
      totalAllocMap.set(key, {
        label: a.lineLabel || a.companyName,
        qty: (totalAllocMap.get(key)?.qty || 0) + a.qty
      });
    }
  }
  for (const row of coatingRows) {
    if (row.isDeleted || row.rawType === 'opening') continue;
    for (const a of (row.usedFrom || [])) {
      if (a.companyId) {
        const key = a.bottleName ? `${a.companyId}_${a.bottleName}` : (a.companyId || 'default');
        totalAllocMap.set(key, {
          label: a.lineLabel || a.companyName,
          qty: (totalAllocMap.get(key)?.qty || 0) + a.qty
        });
      }
    }
  }
  const currentTotalList = Array.from(totalAllocMap.values()).filter(info => info.qty > 0);

  let totalUsedFromText = '-';
  if (currentTotalList.length === 1) {
    totalUsedFromText = `${currentTotalList[0].label} ${currentTotalList[0].qty}`;
  } else if (currentTotalList.length > 1) {
    totalUsedFromText = currentTotalList.map(s => `${s.label} ${s.qty}`).join(', ');
  } else if (ownCompName) {
    totalUsedFromText = ownCompName;
  }

  return {
    orderHistory: orderRows,
    coatingHistory: coatingRows,
    orderSummary: {
      opening: initialOrder,
      totalAdded: activeOrderEntriesSum,
      current: finalOrder
    },
    coatingSummary: {
      opening: initialCoated,
      totalAdded: activeCoatedEntriesSum,
      rejectionQty: coatingRejectionQty,
      current: finalCoated,
      totalUsedFromText,
      usedFrom: currentTotalList
    },
    currentTotalOrder: finalOrder,
    currentTotalCoated: finalCoated,
    totalOrderEntries: orderRows.length,
    totalCoatingEntries: coatingRows.length
  };
}
exports.computePlanRowHistory = computePlanRowHistory;

exports.resolvePlanVariants = async (req, res) => {
  try {
    if (!Array.isArray(req.body?.rows)) {
      return res.status(400).json({ success: false, message: "Rows must be an array" });
    }
    const data = await resolvePlanVariants(req.body.rows);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("Error resolving lacquer plan variants:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getPlanById = async (req, res) => {
  try {
    const plan = await LacquerPlan.findById(req.params.id)
      .populate("companyId", "name")
      .populate("brandId", "name")
      .populate("variantId", "variantName")
      .populate("stockSources", "name")
      .populate("stockAllocation.companyId", "name")
      .populate("stockAllocation.bottleId", "plainBottleName bottleName bottlePerBox");
    if (!plan || plan.isDeleted) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }

    let groupPlans = [];
    let groupPlanIds = [];
    if (plan.groupKey) {
      groupPlans = await LacquerPlan.find({
        groupKey: plan.groupKey,
        isDeleted: false
      })
        .sort({ rowSeq: 1, createdAt: 1 })
        .populate("companyId", "name")
        .populate("brandId", "name")
        .populate("variantId", "variantName")
        .populate("stockSources", "name")
        .populate("stockAllocation.companyId", "name")
        .lean();
      groupPlanIds = groupPlans.map(p => p._id.toString());
    } else {
      groupPlans = [plan.toObject()];
      groupPlanIds = [plan._id.toString()];
    }

    const planObj = withStoredStockAllocation(plan.toObject());
    groupPlans = groupPlans.map(withStoredStockAllocation);

    const compId = plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId);
    const compSources = (planObj.stockSources && planObj.stockSources.length > 0)
      ? planObj.stockSources.map(s => (s._id || s).toString())
      : [compId ? compId.toString() : ''];

    const [, canonicalBottle, allCompanies] = await Promise.all([
      Promise.all([resolveEffectivePlanSplits(planObj), ...groupPlans.map(p => resolveEffectivePlanSplits(p))]),
      resolveCanonicalPlainBottle(plan.plainBottle || plan.bottleName, compId),
      Company.find({ isDeleted: { $ne: true } }).select('_id name').lean()
    ]);

    // Compute live stock for the whole same-day pool so View matches List.
    const stockRes = await computeLivePlainStock(canonicalBottle, compSources, plan.planDate);
    const plainStock = stockRes.plainStock !== undefined ? stockRes.plainStock : Number(stockRes);
    const openingStock = stockRes.openingStock !== undefined ? stockRes.openingStock : plainStock;

    const companyNameMap = new Map(allCompanies.map(c => [c._id.toString(), c.name]));

    planObj.coatingCompletedQty = getCoatedQty(planObj);
    planObj.coatedQty = planObj.coatingCompletedQty;
    planObj.balanceToMake = calculateBalanceToMake(planObj.orderQty, planObj.coatingCompletedQty);
    planObj.status = Number(planObj.orderQty) > 0 && planObj.coatingCompletedQty >= Number(planObj.orderQty);
    planObj.coatingRejectedQty = getCoatingRejectedQty(planObj.qtyEntries, planObj.boxQty);
    const pending = Math.max(0, Number(planObj.coatingCompletedQty || 0) - Number(planObj.soldQty || 0));
    planObj.dispatchPendingQty = pending;
    planObj.dispatchBalance = pending;
    planObj.livePlainStock = plainStock;
    planObj.remainingPlainStock = plainStock;
    planObj.plainStock = plainStock;
    planObj.openingStock = openingStock;

    groupPlans = groupPlans.map(p => {
      const cQty = getCoatedQty(p);
      const pending = Math.max(0, Number(cQty || 0) - Number(p.soldQty || 0));
      return {
        ...p,
        coatingCompletedQty: cQty,
        coatedQty: cQty,
        balanceToMake: calculateBalanceToMake(p.orderQty, cQty),
        status: Number(p.orderQty) > 0 && cQty >= Number(p.orderQty),
        coatingRejectedQty: getCoatingRejectedQty(p.qtyEntries, p.boxQty),
        dispatchPendingQty: pending,
        dispatchBalance: pending,
        livePlainStock: plainStock,
        remainingPlainStock: plainStock,
        plainStock: plainStock,
        openingStock: openingStock
      };
    });

    planObj.history = computePlanRowHistory(planObj, plainStock, companyNameMap);

    groupPlans = groupPlans.map(p => {
      const pObj = {
        ...p,
        livePlainStock: plainStock,
        remainingPlainStock: plainStock,
        plainStock: plainStock,
        openingStock: openingStock
      };
      pObj.history = computePlanRowHistory(pObj, plainStock, companyNameMap);
      return pObj;
    });

    planObj.groupPlans = groupPlans;

    const [warnedViewRows, breakdowns] = await Promise.all([
      calculatePoolStockWarnings([planObj, ...groupPlans]),
      attachLacquerBottleBreakdowns([planObj, ...groupPlans])
    ]);
    Object.assign(planObj, warnedViewRows[0], breakdowns[0]);
    groupPlans = warnedViewRows.slice(1).map((w, idx) => ({ ...w, ...breakdowns[idx + 1] }));
    const rowsWithMasterDisplay = await addPlanMasterDisplay([planObj, ...groupPlans]);
    Object.assign(planObj, rowsWithMasterDisplay[0]);
    groupPlans = rowsWithMasterDisplay.slice(1);
    planObj.groupPlans = groupPlans;
    const selectedPlainStock = Number(planObj.plainStock ?? planObj.poolPlainStock ?? plainStock);
    const selectedOpeningStock = Number(planObj.poolOpeningStock ?? planObj.openingStock ?? openingStock);

    res.status(200).json({
      success: true,
      data: planObj,
      groupPlans,
      groupPlanIds,
      plainStock: selectedPlainStock,
      openingStock: selectedOpeningStock,
      sources: stockRes.sources || [],
      lines: stockRes.lines || [],
      hasConnections: stockRes.hasConnections || false,
      connectedBottles: stockRes.connectedBottles || [],
      hasSuppliers: stockRes.hasSuppliers || false,
      eligibleSuppliers: stockRes.eligibleSuppliers || []
    });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};

// Update Plan
exports.updatePlan = async (req, res) => {
  try {
    const existingPlan = await LacquerPlan.findById(req.params.id);
    if (!existingPlan || existingPlan.isDeleted) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }
    // Condition j: Deleting a plan row that has linked active challans must be prevented
    const soldMaps = await getActiveChallanItemsForPlans([existingPlan._id]);
    const planStats = soldMaps.byPlan.get(existingPlan._id.toString()) || { pieces: 0, boxes: 0, loose: 0 };
    if (planStats.pieces > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete plan row: Delivery Challan(s) are linked to this row (${planStats.pieces} pcs already sold).`,
      });
    }

    if (req.body.coatingCompletedQty !== undefined || req.body.coatedQty !== undefined || req.body.orderQty !== undefined) {
      const newCoated = req.body.coatingCompletedQty !== undefined ? req.body.coatingCompletedQty : (req.body.coatedQty !== undefined ? req.body.coatedQty : getCoatedQty(existingPlan));
      const alreadySent = Number(existingPlan.sentToReadyQty || 0);
      if (Number(newCoated) < alreadySent) {
        return res.status(400).json({
          success: false,
          message: `${alreadySent} already sent to Ready To Dispatch`
        });
      }
      const soldCheckErr = await checkPlanQuantityNotBelowSold(existingPlan._id, "LacquerPlan", Number(newCoated));
      if (soldCheckErr) {
        return res.status(400).json({ success: false, message: soldCheckErr });
      }
    }

    const excludeIds = req.body.excludePlanIds ? req.body.excludePlanIds : [req.params.id];
    const itemsToCheck = req.body.allFormRows && Array.isArray(req.body.allFormRows)
      ? req.body.allFormRows
      : [{ ...existingPlan.toObject(), ...req.body }];
    const coatedLimitError = await validateCoatedQtyLimit(itemsToCheck, excludeIds);
    if (coatedLimitError) {
      return res.status(400).json({
        success: false,
        message: coatedLimitError.message,
        available: coatedLimitError.available,
        totalCoated: coatedLimitError.totalCoated
      });
    }

    const oldBottleName = existingPlan.bottleName;
    const oldCompanyId = existingPlan.canonicalCompanyId || existingPlan.companyId;
    const oldPlanDate = existingPlan.planDate;
    const oldStockSources = (existingPlan.stockSources || []).map(source => (source?._id || source).toString());
    const oldPlainBottle = existingPlan.plainBottle || existingPlan.bottleName;

    await validatePlanCompanyBottleVariant(req.body, true, existingPlan);

    // Stock warning validation: only warn on qty increase
    if (req.body.orderQty && req.body.orderQty > (existingPlan.orderQty || 0)) {
      const newQty = req.body.orderQty;
      const companyId = req.body.companyId || existingPlan.companyId;
      const bottleName = req.body.bottleName || existingPlan.bottleName;

      const warning = await validateRowStockWarning(
        bottleName,
        companyId,
        newQty,
        req.params.id
      );

      // If warning is triggered, record details but never block saving
      if (warning.hasWarning) {
        req.body.stockWarningAcknowledged = true;
        req.body.acknowledgedAt = new Date();
        req.body.stockWarningDetails = warning;
      }
    }

    // Check DB for duplicates excluding the current record
    const planDate = req.body.planDate || existingPlan.planDate;
    const companyId = req.body.companyId || existingPlan.companyId;
    const bottleName = req.body.bottleName || existingPlan.bottleName;
    const variantId = req.body.variantId !== undefined ? req.body.variantId : existingPlan.variantId;
    const brandId = req.body.brandId || existingPlan.brandId;

    if (planDate && companyId && bottleName && brandId) {
      const startOfDay = new Date(planDate);
      startOfDay.setUTCHours(0, 0, 0, 0);
      const endOfDay = new Date(planDate);
      endOfDay.setUTCHours(23, 59, 59, 999);

      const dupQuery = {
        _id: { $ne: req.params.id },
        planDate: { $gte: startOfDay, $lte: endOfDay },
        companyId: companyId,
        brandId: brandId,
        bottleName: { $regex: new RegExp("^" + bottleName.trim() + "$", "i") },
        isDeleted: false
      };

      if (variantId) {
        dupQuery.variantId = variantId;
      } else {
        dupQuery.variantId = { $in: [null, undefined] };
        const shade = req.body.colour || req.body.coatingShade || existingPlan.colour || existingPlan.coatingShade;
        if (shade) {
          dupQuery.$or = [{ colour: shade }, { coatingShade: shade }];
        }
      }

      const duplicate = await LacquerPlan.findOne(dupQuery).populate('variantId', 'variantName');
      if (duplicate) {
        const vName = duplicate.variantId?.variantName || (duplicate.variantId ? (await Variant.findById(duplicate.variantId))?.variantName : '') || req.body.variantName;
        const shade = req.body.colour || req.body.coatingShade || duplicate.colour || duplicate.coatingShade;
        const detail = vName ? `with variant "${vName}"` : (shade ? `with shade "${shade}"` : 'with this variant');
        throw new Error(`A plan for Bottle "${bottleName}" ${detail} already exists for this date, company and brand.`);
      }
    }

    // Compute target groupKey
    const targetGroupKey = await computePlanGroupKey({
      ...existingPlan.toObject(),
      ...req.body
    });

    const updateData = { ...req.body };
    const loadedOrderQty = req.body.orderQtyAtLoad !== undefined
      ? Number(req.body.orderQtyAtLoad)
      : Number(existingPlan.orderQty) || 0;
    const orderQtyChanged = updateData.orderQty !== undefined
      && Number(updateData.orderQty) !== loadedOrderQty;
    delete updateData.orderQtyAtLoad;
    delete updateData.sentToReadyQty;
    delete updateData.readyToDispatch;
    delete updateData.stockCoatedQty;
    delete updateData.manualSoldQty;
    delete updateData.manualPendingQty;
    delete updateData.manualBaseReadyQty;
    delete updateData.manualBaseReadyBreakdown;
    
    // ENSURE VARIANT NAME IS SET for coloured stock matching
    // This is critical: without variantName/printingToBeDone set on Lacquer Plans,
    // stock calculation cannot differentiate between variants of the same bottle+shade combination
    if (!updateData.variantName) {
      if (updateData.printingToBeDone) {
        updateData.variantName = updateData.printingToBeDone;
      } else if (updateData.printingVariant) {
        updateData.variantName = updateData.printingVariant;
      } else if (updateData.variantId) {
        // Load variant name from ID
        const variant = await Variant.findById(updateData.variantId).select("variantName").lean();
        if (variant) {
          updateData.variantName = variant.variantName;
        }
      } else if (!updateData.variantName && existingPlan.variantName) {
        // Keep existing if not provided
        updateData.variantName = existingPlan.variantName;
      }
    }
    
    const hasCoatingQtyInput = req.body.coatingCompletedQty !== undefined || req.body.coatedQty !== undefined;
    let coatingStockChange = null;

    if (req.body.coatingCompletedQty !== undefined || req.body.coatedQty !== undefined || req.body.orderQty !== undefined || updateData.balanceToMake !== undefined) {
      const newCoated = updateData.coatingCompletedQty !== undefined ? updateData.coatingCompletedQty : (updateData.coatedQty !== undefined ? updateData.coatedQty : getCoatedQty(existingPlan));
      const alreadySent = Number(existingPlan.sentToReadyQty || 0);
      if (Number(newCoated) < alreadySent) {
        return res.status(400).json({
          success: false,
          message: `${alreadySent} already sent to Ready To Dispatch`
        });
      }
      const newOrder = updateData.orderQty !== undefined ? updateData.orderQty : (existingPlan.orderQty ?? 0);
      updateData.coatingCompletedQty = Number(newCoated);
      updateData.coatedQty = Number(newCoated);
      if (hasCoatingQtyInput) {
        coatingStockChange = computeDeltaStockCoatedQty(existingPlan, newCoated);
        updateData.stockCoatedQty = coatingStockChange.newStockCoatedQty;
      }
      updateData.balanceToMake = calculateBalanceToMake(newOrder, newCoated);
      if (updateData.status === undefined || req.body.status === undefined) {
        updateData.status = (Number(newOrder) > 0 && Number(newCoated) >= Number(newOrder));
      }
    }

    let newHistory = null;
    if (updateData.newOrderHistoryEntry) {
      newHistory = updateData.newOrderHistoryEntry;
      delete updateData.newOrderHistoryEntry;
    }

    // Handle groupKey and rowSeq
    const oldGroupKey = existingPlan.groupKey;
    let renumberOldGroup = false;
    if (oldGroupKey && targetGroupKey && targetGroupKey !== oldGroupKey) {
      // Row moved to a new group: assign next rowSeq in new group
      const newGroupExisting = await LacquerPlan.find({ groupKey: targetGroupKey, isDeleted: false, _id: { $ne: existingPlan._id } }).sort({ rowSeq: 1 });
      const nextSeq = newGroupExisting.length > 0 ? Math.max(...newGroupExisting.map(p => p.rowSeq || 0)) + 1 : 1;
      updateData.groupKey = targetGroupKey;
      updateData.rowSeq = nextSeq;
      renumberOldGroup = true;
    } else {
      updateData.groupKey = targetGroupKey || existingPlan.groupKey;
      if (req.body.rowSeq !== undefined) {
        updateData.rowSeq = req.body.rowSeq;
      }
      if (existingPlan.groupId && !updateData.groupId) {
        updateData.groupId = existingPlan.groupId;
      }
      if (req.body.rowOrder !== undefined) {
        updateData.rowOrder = req.body.rowOrder;
      } else if (existingPlan.rowOrder !== undefined) {
        updateData.rowOrder = existingPlan.rowOrder;
      }
    }

    // Mark as edited post-import and capture original imported snapshot if not yet set
    updateData.isEditedAfterImport = true;
    updateData.lastEditedAt = new Date();
    if (!existingPlan.originalImportedValues) {
      updateData.originalImportedValues = {
        orderQty: existingPlan.orderQty,
        coatingCompletedQty: existingPlan.coatingCompletedQty,
        coatedQty: existingPlan.coatedQty,
        balanceToMake: existingPlan.balanceToMake,
        boxQty: existingPlan.boxQty,
        noOfBoxes: existingPlan.noOfBoxes,
        dispatchPendingQty: existingPlan.dispatchPendingQty,
        dispatchBalance: existingPlan.dispatchBalance,
        soldQty: existingPlan.soldQty,
        plainStock: existingPlan.plainStock,
        remarks: existingPlan.remarks,
        process: existingPlan.process
      };
    }

    if (req.body.brandId && (!updateData.brandName || req.body.brandId !== existingPlan.brandId?.toString())) {
      const Brand = require('../models/Brand');
      const bDoc = await Brand.findById(req.body.brandId);
      if (bDoc) {
        updateData.brandName = bDoc.name;
      }
    }

    // Validate stock allocation for updated plan
    const newCoatedVal = updateData.coatingCompletedQty !== undefined
      ? Number(updateData.coatingCompletedQty)
      : (updateData.coatedQty !== undefined ? Number(updateData.coatedQty) : getCoatedQty(existingPlan));
    const previousCoatedVal = getStockCoatedQty(existingPlan);
    const previousRawCoatedVal = getCoatingCompletedQty(existingPlan);
    const newStockCoatedVal = coatingStockChange?.newStockCoatedQty ?? previousCoatedVal;
    if (hasCoatingQtyInput) {
      updateData.coatedQtyInitial = previousRawCoatedVal - getActiveCoatingEntryQty(existingPlan.qtyEntries);
    }
    const recoveredAllocation = getStoredStockAllocation(existingPlan, previousCoatedVal);
    const allocationSignature = allocation => JSON.stringify((allocation || [])
      .map(a => ({
        companyId: (a.companyId?._id || a.companyId)?.toString() || '',
        bottleId: (a.bottleId?._id || a.bottleId)?.toString() || '',
        qty: Number(a.qty) || 0
      }))
      .sort((a, b) => a.companyId.localeCompare(b.companyId) || a.bottleId.localeCompare(b.bottleId) || a.qty - b.qty));
    const allocDate = updateData.planDate || existingPlan.planDate;
    const allocBottle = updateData.bottleName || existingPlan.bottleName;
    const allocComp = updateData.companyId || existingPlan.companyId;
    const allocSources = updateData.stockSources !== undefined
      ? updateData.stockSources
      : [
        ...(existingPlan.stockSources || []),
        ...recoveredAllocation.map(allocation => allocation.companyId?._id || allocation.companyId)
      ];
    let allocSplit = updateData.stockAllocation !== undefined ? updateData.stockAllocation : null;
    if (
      hasCoatingQtyInput &&
      newStockCoatedVal !== previousCoatedVal &&
      Array.isArray(allocSplit) &&
      allocSplit.length > 0 &&
      allocationSignature(allocSplit) === allocationSignature(existingPlan.stockAllocation)
    ) {
      const submittedAllocationQty = allocSplit.reduce((sum, allocation) => sum + (Number(allocation.qty) || 0), 0);
      if (submittedAllocationQty === previousCoatedVal) {
        allocSplit = null;
      }
    }
    if (newStockCoatedVal === previousCoatedVal && (!Array.isArray(allocSplit) || allocSplit.length === 0)) {
      allocSplit = recoveredAllocation;
    }
    if (hasCoatingQtyInput || Array.isArray(allocSplit)) {
      allocSplit = applyDeltaToStockAllocation(
        allocSplit,
        existingPlan,
        coatingStockChange?.delta || 0,
        previousRawCoatedVal,
        previousCoatedVal
      );
    }

    await resolveEffectivePlanSplits(existingPlan);
    // Validate carried amounts: totalQty >= carriedQty per line
    const { lines: existingDerivedLines } = await deriveRowLines(existingPlan);
    if (Array.isArray(allocSplit) && allocSplit.length > 0) {
      for (const line of existingDerivedLines) {
        if (line.carriedQty > 0) {
          const matchingAlloc = allocSplit.find(a =>
            (a.companyId?._id || a.companyId)?.toString() === line.companyId &&
            (!line.bottleId || (a.bottleId?._id || a.bottleId)?.toString() === line.bottleId || (a.bottleName && line.bottleName && a.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase()))
          );
          const submittedQty = matchingAlloc ? Number(matchingAlloc.qty) || 0 : 0;
          if (submittedQty < line.carriedQty) {
            return res.status(400).json({
              success: false,
              message: `Cannot reduce ${line.bottleName || 'line'} below carried quantity of ${line.carriedQty}`
            });
          }
        }
      }
    }


    const allocRes = await validateStockAllocation(
      allocDate,
      allocBottle,
      allocComp,
      allocSources,
      newStockCoatedVal,
      allocSplit,
      existingPlan._id,
      null,
      existingPlan.carriedStockAllocation,
      {
        includeNonSupplierSources: true,
        isUneditedImport: Boolean(existingPlan.importedFromId && !existingPlan.isEditedAfterImport && (updateData.isEditedAfterImport === undefined || !updateData.isEditedAfterImport))
      }
    );
    updateData.stockSources = allocRes.stockSources;
    const existingSplitMatchesRecovered = allocationSignature(existingPlan.stockAllocation) === allocationSignature(recoveredAllocation);
    const preserveStoredAllocation = newStockCoatedVal === previousCoatedVal
      && ((!Array.isArray(existingPlan.stockAllocation) || existingPlan.stockAllocation.length === 0) || existingSplitMatchesRecovered)
      && allocationSignature(recoveredAllocation) === allocationSignature(allocRes.stockAllocation);
    if (preserveStoredAllocation) {
      delete updateData.stockAllocation;
    } else {
      updateData.stockAllocation = allocRes.stockAllocation;
      updateData.bottleSplits = allocRes.bottleSplits;
      updateData.readyBoxes = allocRes.readyBoxes;
      updateData.looseQty = allocRes.looseQty;
      updateData.bottlePerBoxLines = allocRes.bottlePerBoxLines;
      updateData.readyBoxesLines = allocRes.readyBoxesLines;
    }

    // History edit adjustments
    const oldOrder = Number(existingPlan.orderQty || 0);
    const newOrder = updateData.orderQty !== undefined ? Number(updateData.orderQty) : oldOrder;
    const diffOrder = newOrder - oldOrder;

    const oldCoated = getCoatedQty(existingPlan);
    const newCoated = newCoatedVal;
    const diffCoated = newCoated - oldCoated;

    if (diffOrder !== 0 || diffCoated !== 0) {
      if (existingPlan.orderQtyInitial === null || existingPlan.orderQtyInitial === undefined) {
        const activeOrderQty = (existingPlan.qtyEntries || [])
          .filter(entry => !entry.isDeleted && (entry.subType === 'order' || entry.type === 'orderQty' || (entry.type === 'edit-adjustment' && entry.subType === 'order')))
          .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
        updateData.orderQtyInitial = oldOrder - activeOrderQty;
      }
      if (existingPlan.stockAllocationInitial === null || existingPlan.stockAllocationInitial === undefined || existingPlan.stockAllocationInitial.length === 0) {
        updateData.stockAllocationInitial = getInitialStockAllocation(existingPlan, previousCoatedVal);
      }

      const editUser = req.user?.email || req.user?.name || 'unknown';
      const newEntries = Array.isArray(existingPlan.qtyEntries) ? [...existingPlan.qtyEntries] : [];
      if (diffOrder !== 0) {
        newEntries.push({
          type: 'edit-adjustment',
          subType: 'order',
          qty: diffOrder,
          at: new Date(),
          by: editUser,
          note: req.body.editNote || 'Edit adjustment',
          runningTotal: newOrder,
          isDeleted: false
        });
      }
      if (diffCoated !== 0) {
        newEntries.push({
          type: 'edit-adjustment',
          subType: 'coated',
          qty: diffCoated,
          at: new Date(),
          by: editUser,
          note: req.body.editNote || 'Edit adjustment',
          runningTotal: newCoated,
          stockAllocation: buildStockAllocationDelta(recoveredAllocation, allocRes.stockAllocation),
          isDeleted: false
        });
      }
      updateData.qtyEntries = newEntries;
    }

    const updatedPlanData = { ...existingPlan.toObject(), ...updateData };
    const transactionResult = await needsPrintingSyncTransaction(updatedPlanData)
      ? await withLacquerPrintingCompensation([updatedPlanData], async session => {
        let updatedPlan = await LacquerPlan.findByIdAndUpdate(
          req.params.id,
          updateData,
          {
            new: true,
            runValidators: true,
            ...(session ? { session } : {})
          }
        );
        if (updatedPlan && preserveStoredAllocation) {
          updatedPlan.stockAllocation = allocRes.stockAllocation;
        }
        if (updatedPlan && newHistory) {
          updatedPlan.orderHistory.push(newHistory);
          await updatedPlan.save(session ? { session } : undefined);
        }
        if (!updatedPlan || updatedPlan.isDeleted) {
          throw new Error("Plan not found");
        }
        const printingSyncResult = await syncPrintingPlanForLacquerPlan(
          updatedPlan,
          req.user?._id,
          { session, syncOrderQty: orderQtyChanged }
        );
        return { plan: updatedPlan, printingSyncResult };
      })
      : {
        plan: await LacquerPlan.findByIdAndUpdate(
          req.params.id,
          updateData,
          { new: true, runValidators: true }
        ),
        printingSyncResult: null
      };
    const plan = transactionResult.plan;
    if (plan && preserveStoredAllocation) {
      plan.stockAllocation = allocRes.stockAllocation;
    }

    if (!plan || plan.isDeleted) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }
    await propagateLacquerChainUpdates(plan);

    if (renumberOldGroup) {
      const oldGroupRemaining = await LacquerPlan.find({
        groupKey: oldGroupKey,
        isDeleted: false,
        _id: { $ne: existingPlan._id }
      }).sort({ rowSeq: 1 });
      for (let i = 0; i < oldGroupRemaining.length; i++) {
        await LacquerPlan.findByIdAndUpdate(oldGroupRemaining[i]._id, { rowSeq: i + 1 });
      }
    }

    // Sync live PlainBottleStock deduction if coatingCompletedQty or coatedQty is updated
    if (
      (req.body.coatingCompletedQty !== undefined || req.body.coatedQty !== undefined) &&
      coatingStockChange?.delta !== 0
    ) {
      await syncLacquerPlanStockDeduction(plan, newStockCoatedVal, req.user?._id);
    }


    await replayStockAllocations(
      plan.bottleName,
      plan.planDate,
      [plan.companyId, ...(plan.stockSources || [])],
      req.user?._id
    );

    // Sync live remaining plain stock across all same-day plans of this bottle
    const pBottle = (plan.plainBottle || plan.bottleName || '').trim();
    const pComp = plan.canonicalCompanyId || plan.companyId;
    if (pBottle && pComp && plan.planDate) {
      await syncSameDayPlansPlainStock(pBottle, pComp, plan.planDate, req.user?._id);
    }

    const oldPoolBottle = (oldPlainBottle || oldBottleName || '').trim();
    const oldPoolCompany = (oldCompanyId?._id || oldCompanyId)?.toString() || '';
    const newPoolCompany = (pComp?._id || pComp)?.toString() || '';
    const oldDateKey = oldPlanDate ? new Date(oldPlanDate).toISOString().slice(0, 10) : '';
    const newDateKey = plan.planDate ? new Date(plan.planDate).toISOString().slice(0, 10) : '';
    const newStockSources = (plan.stockSources || []).map(source => (source?._id || source).toString());
    const oldPoolChanged = oldPoolBottle.toUpperCase() !== pBottle.toUpperCase() ||
      oldPoolCompany !== newPoolCompany ||
      oldDateKey !== newDateKey ||
      oldStockSources.slice().sort().join(',') !== newStockSources.slice().sort().join(',');
    if (oldPoolChanged && oldPoolBottle && oldPlanDate) {
      await replayStockAllocations(
        oldPoolBottle,
        oldPlanDate,
        [oldCompanyId, ...oldStockSources],
        req.user?._id
      );
      await syncSameDayPlansPlainStock(oldPoolBottle, oldCompanyId, oldPlanDate, req.user?._id);
    }

    res.status(200).json({
      success: true,
      data: (await attachLacquerBottleBreakdowns([plan]))[0],
      printingSync: transactionResult.printingSyncResult?.leftUnlinkedCandidateCount > 0
        ? {
          adoptedPrintingPlanId: transactionResult.printingSyncResult.plan._id,
          leftUnlinkedCandidateCount: transactionResult.printingSyncResult.leftUnlinkedCandidateCount
        }
        : undefined
    });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(error.statusCode || 500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};

// Delete Plan
exports.deletePlan = async (req, res) => {
  try {
    const existingPlan = await LacquerPlan.findById(req.params.id);
    if (!existingPlan || existingPlan.isDeleted) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }

    // Condition j: Deleting a plan row that has linked active challans must be prevented
    const soldMaps = await getActiveChallanItemsForPlans([existingPlan._id]);
    const planStats = soldMaps.byPlan.get(existingPlan._id.toString()) || { pieces: 0, boxes: 0, loose: 0 };
    if (planStats.pieces > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete plan row: Delivery Challan(s) are linked to this row (${planStats.pieces} pcs already sold).`,
      });
    }

    const plan = await LacquerPlan.findByIdAndUpdate(req.params.id, { isDeleted: true }, { new: true });

    if (!plan) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }

    // Keep the Printing row and detach it from the deleted Lacquer row.
    await PrintingPlan.updateMany(
      { lacquerPlanId: plan._id, isDeleted: { $ne: true } },
      { $set: { lacquerPlanId: null } }
    );

    // Renumber remaining rows in the group
    if (plan.groupKey) {
      const remaining = await LacquerPlan.find({ groupKey: plan.groupKey, isDeleted: false }).sort({ rowSeq: 1 });
      for (let i = 0; i < remaining.length; i++) {
        await LacquerPlan.findByIdAndUpdate(remaining[i]._id, { rowSeq: i + 1 });
      }
    }

    // Recompute and sync live remaining plain stock for remaining same-day plans
    const pBottle = (plan.plainBottle || plan.bottleName || '').trim();
    const pComp = plan.canonicalCompanyId || plan.companyId;
    if (pBottle && pComp && plan.planDate) {
      await syncSameDayPlansPlainStock(pBottle, pComp, plan.planDate, req.user?._id);
    } else {
      await recomputePlainStock(plan.bottleName, plan.canonicalCompanyId || plan.companyId, req.user?._id);
    }

    await replayStockAllocations(
      plan.bottleName,
      plan.planDate,
      [plan.companyId, ...(plan.stockSources || [])],
      req.user?._id
    );

    res.status(200).json({ success: true, message: "Plan deleted successfully" });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};

// Get computed stats for frontend form
exports.getComputedStats = async (req, res) => {
  try {
    const { bottleName, brandId, colour, companyId, planDate, excludePlanIds } = req.query;
    let plainStock = 0;
    let openingStock = 0;
    let totalCoatedToday = 0;
    let coatedQty = 0;

    let effectiveCompanyId = companyId;
    if (!effectiveCompanyId && brandId) {
      const Brand = require("../models/Brand");
      const bDoc = await Brand.findById(brandId);
      if (bDoc && bDoc.companyId) {
        effectiveCompanyId = bDoc.companyId;
      }
    }

    let sourcesToQuery = [];
    if (req.query.stockSources) {
      sourcesToQuery = (Array.isArray(req.query.stockSources) ? req.query.stockSources : String(req.query.stockSources).split(',')).map(s => s.trim()).filter(Boolean);
    } else if (effectiveCompanyId) {
      sourcesToQuery = [effectiveCompanyId];
    }

    let sources = [];
    // 1. Fetch live day-based plain stock (Rule L3)
    let stockRes = null;
    if (bottleName) {
      const canonicalBottle = await resolveCanonicalPlainBottle(bottleName, effectiveCompanyId);
      stockRes = await computeLivePlainStock(canonicalBottle, sourcesToQuery, planDate, excludePlanIds, null, {
        includeNonSupplierSources: true
      });
      const selectedStock = req.query.includeSelectedStock === "true"
        ? await computeSelectedPlainStock(
          canonicalBottle,
          [{
            companyId: effectiveCompanyId,
            stockSources: sourcesToQuery,
            stockLineKeys: req.query.stockLineKeys
          }],
          planDate,
          excludePlanIds,
          null,
          { includeNonSupplierSources: true },
          stockRes
        )
        : stockRes;
      plainStock = selectedStock.plainStock !== undefined ? selectedStock.plainStock : Number(selectedStock);
      openingStock = selectedStock.openingStock !== undefined ? selectedStock.openingStock : plainStock;
      totalCoatedToday = selectedStock.sameDayCoated || 0;
      const allSourcesMap = new Map();
      (stockRes.sources || []).forEach(s => allSourcesMap.set((s.companyId?._id || s.companyId)?.toString(), s));
      (stockRes.eligibleSuppliers || []).forEach(s => {
        const id = (s.companyId?._id || s.companyId)?.toString();
        if (id && !allSourcesMap.has(id)) allSourcesMap.set(id, s);
      });
      (stockRes.eligibleIncomingCompanies || []).forEach(s => {
        const id = (s.companyId?._id || s.companyId)?.toString();
        if (id && !allSourcesMap.has(id)) allSourcesMap.set(id, s);
      });
      sources = Array.from(allSourcesMap.values());
    }

    // 2. Fetch cumulative coatedQty
    if (bottleName && brandId && colour) {
      const BottleSpec = require("../models/Bottlespecs");
      let bSpecs = await BottleSpec.find({ bottleName: bottleName.trim(), isDeleted: false });

      if (!bSpecs || bSpecs.length === 0) {
        const BottlePerBox = require("../models/BottlePerBox");
        const bpb = await BottlePerBox.findOne({
          $or: [
            { plainBottleName: bottleName.trim() },
            { bottleName: bottleName.trim() },
            { bottleNames: bottleName.trim() }
          ],
          isDeleted: false
        });
        if (bpb && Array.isArray(bpb.bottleNames) && bpb.bottleNames.length > 0) {
          bSpecs = await BottleSpec.find({
            bottleName: { $in: bpb.bottleNames },
            isDeleted: false
          });
        }
      }

      if (bSpecs && bSpecs.length > 0) {
        const specIds = bSpecs.map(s => s._id);
        const coatingRecords = await CoatingProduction.find({
          coatingSpecId: { $in: specIds },
          brandId,
          coatingShade: colour,
          isDeleted: false
        });

        coatedQty = coatingRecords.reduce((sum, rec) => sum + (rec.actualQuantity || 0), 0);
      }
    }

    res.status(200).json({
      success: true,
      data: {
        plainStock: Number(plainStock),
        available: Number((req.query.includeSelectedStock === "true" ? plainStock : stockRes?.available) ?? plainStock),
        remaining: Number((req.query.includeSelectedStock === "true" ? plainStock : stockRes?.remaining) ?? plainStock),
        openingStock: Number(openingStock),
        totalCoatedToday: Number(totalCoatedToday),
        coatedQty: Number(coatedQty),
        sources: sources || [],
        lines: stockRes?.lines || [],
        selectedPlainStock: Number(plainStock),
        hasConnections: stockRes?.hasConnections || false,
        connectedBottles: stockRes?.connectedBottles || [],
        hasSuppliers: stockRes ? (stockRes.hasSuppliers || false) : false,
        eligibleSuppliers: stockRes ? (stockRes.eligibleSuppliers || []) : [],
        eligibleIncomingCompanies: stockRes ? (stockRes.eligibleIncomingCompanies || []) : []
      }
    });
  } catch (error) {
    console.error("Error in lacquerPlan getComputedStats:", error);
    res.status(500).json({ success: false, message: error.message || "Stock calculation failed" });
  }
};

const xlsx = require('xlsx');

// ============= ROW CLASSIFICATION SYSTEM =============
const ROW_CLASSIFICATION = {
  PLAN_ENTRY: 'PLAN_ENTRY',           // Genuine bottle plan row
  COMPANY_HEADER: 'COMPANY_HEADER',   // Company or section heading
  COLUMN_HEADER: 'COLUMN_HEADER',     // Table header
  TOTAL_ROW: 'TOTAL_ROW',             // Total or summary row
  SEPARATOR: 'SEPARATOR',              // Blank or formatting row
  OTHER: 'OTHER'                       // Unrelated worksheet content
};

// ============= IMPROVED HEADER DETECTION UTILITY =============
/**
 * Detects header row and builds column mapping for all 9 optional fields
 * Handles:
 * - English headers (Plain Stock, Bottle per box, Order Qty, etc.)
 * - Gujarati garbled headers (P[\IDKT, KLR, BNIVVINI[, etc.)
 * - Case-insensitive and encoding-resilient matching
 * - Fuzzy character matching for corrupted text
 */
function detectHeaderAndMapColumns(row) {
  if (!row || !Array.isArray(row)) return null;

  // ==================== PHASE 1: TRY GUJARATI DETECTION ====================
  const gujaratiHeaders = detectGujaratiHeaders(row);
  let colMap = {};
  let detectionMethod = 'fuzzy_fallback';
  let _gujaratiHeaders = {};

  if (Object.keys(gujaratiHeaders).length > 0) {
    const gujaratiColMap = buildColumnMapFromGujarati(gujaratiHeaders);
    colMap = { ...gujaratiColMap };
    _gujaratiHeaders = gujaratiHeaders;
    if (colMap.bottleName !== undefined) {
      detectionMethod = 'gujarati';
    }
  }

  // ==================== PHASE 2: FALLBACK TO FUZZY MATCHING ====================
  // Normalize header text for matching
  const normalize = (text) => {
    if (!text) return '';
    return String(text).trim().toUpperCase().replace(/\s+/g, ' ');
  };

  // Pattern definitions for each field
  // Support English, Unicode Gujarati, and Gujarati ASCII font representations
  const headerPatterns = {
    bottleName: [
      /p[\[\\]+idkt\s*nim/i,
      /p[\[\\]+idk?t/i,
      /પ્રોડક્ટ\s*નામ|પ્રોડક્ટ/i,
      /BOTTLE\s*NAME|PRODUCT\s*NAME|PRODUCT|BOTTLE/i
    ],
    variant: [
      /VARIANT|VARIENT|VAR/i
    ],
    coatingShade: [
      /^klr$/i,
      /^kvr$/i,
      /કવર|કલર|શેડ/i,
      /COATING\s*(DESCRIPTION|SHADE)?|SHADE|DESCRIPTION|COLOUR|COLOR/i
    ],
    brand: [
      /^BRAND$/i,
      /બ્રાન્ડ/i,
      /^COMPANY$/i
    ],
    process: [
      /p[\\(]+kyi/i,
      /P[\(\[]?KYI/i,
      /પ્રક્રિયા/i,
      /^PROCESS$/i
    ],
    plainStock: [
      /[¼l]\[?en\s*ATi\[?k/i,
      /[¼l]\[?en/i,
      /પ્લેઈન\s*સ્ટોક|પ્લેઈન/i,
      /PLAIN\s*STOCK|PLAIN\s*BOTTLE|^STOCK$/i
    ],
    orderQty: [
      /bnivvini\[\s*ai\[?D[<]?r/i,
      /bnivvini\[/i,
      /બનાવવાનો\s*ઓર્ડર/i,
      /ORDER\s*QTY|ORDER\s*QUANTITY|^ORDER$/i
    ],
    coatingCompletedQty: [
      /ki\[?T[)>]+g\s*Yy\[?l\s*mil/i,
      /ki\[?T[)>]+g/i,
      /કોટીંગ\s*થયેલ\s*માલ|કોટીંગ\s*થયેલ/i,
      /COATING\s*COMPLETED\s*QTY|COATING\s*COMPLETED|COATED\s*QTY|COATED|COMPLETED|DONE.?QTY/i
    ],
    stockUsedFrom: [
      /STOCK\s*USED\s*FROM|USED\s*FROM|STOCK\s*FROM/i
    ],
    balanceToMake: [
      /bnivvin\[?ibik\)\s*mil/i,
      /bnivvin\[?ibik\)/i,
      /બનાવવાનો\s*બાકી\s*માલ|બનાવવાનો\s*બાકી/i,
      /BALANCE\s*(STILL\s*TO\s*BE\s*)?MADE|BALANCE\s*TO\s*MAKE|STILL.*MAKE|^BALANCE$/i
    ],
    dispatchPendingQty: [
      /m\[?iklvin[&]?\s*bik\)\s*mil/i,
      /m\[?iklvin[&]?/i,
      /મોકલવાનું\s*બાકી\s*માલ|મોકલવાનું\s*બાકી/i,
      /\bDISPATCH\s*PENDING\s*QTY\b|\bDISPATCH\s*PENDING\b|\bDISPATCH\s*QTY\b|\bDISPATCH\s*BALANCE\b|^DISPATCH/i
    ],
    soldQty: [
      /v\[?c\[?l\s*mil/i,
      /v\[?c\[?l/i,
      /વેચેલ\s*માલ|વેચેલ/i,
      /\bSOLD\s*QTY\b|\bSOLD\s*QUANTITY\b|^SOLD\b/i
    ],
    boxQty: [
      /bi\[?ks\s*ni\s*p\)s/i,
      /બોક્સ\s*ના\s*પીસ|બોક્સ\s*દીઠ\s*બોટલ|બોક્સ\s*પીસ/i,
      /\bBOTTLE\s*PER\s*BOX\b|\bBOX\s*CONTENT\b|\bPER\s*BOX\b(?!\s*BOTTLE)/i
    ],
    noOfBoxes: [
      /ai\[?D[<]?r\s*bi\[?x/i,
      /ઓર્ડર\s*બોક્સ/i,
      /\bNO\.\s*OF\s*.*BOX|\bNUMBER\s*OF\s*.*BOX|\bORDER\s*BOX(ES)?\b/i
    ],
    remarks: [
      /r\)mi[<]?k/i,
      /રીમાર્ક|નોંધ/i,
      /^REMARK|^NOTE|^COMMENTS?|^COMMENT$/i
    ]
  };

  // First pass: look for bottle name column (must find this)
  let bottleColIdx = colMap.bottleName;
  if (bottleColIdx === undefined) {
    for (let colIdx = 0; colIdx < Math.min(row.length, 20); colIdx++) {
      const cell = row[colIdx];
      if (!cell) continue;
      const headerText = normalize(cell);
      if (!headerText) continue;

      for (const pattern of headerPatterns.bottleName) {
        if (pattern.test(cell) || pattern.test(headerText)) {
          bottleColIdx = colIdx;
          break;
        }
      }
      if (bottleColIdx !== undefined) break;
    }
  }

  if (bottleColIdx === undefined) {
    return null; // Not a valid header row - no bottle column
  }

  colMap.bottleName = bottleColIdx;

  // Prioritized field matching with conflict resolution
  const fieldPriority = [
    'coatingShade',
    'brand',
    'process',
    'plainStock',
    'orderQty',
    'coatingCompletedQty',
    'balanceToMake',
    'dispatchPendingQty',
    'soldQty',
    'boxQty',
    'noOfBoxes',
    'variant',
    'remarks',
    'stockUsedFrom'
  ];

  // Second pass: map all other fields using priority order
  for (const fieldName of fieldPriority) {
    if (colMap[fieldName] !== undefined) continue; // Already mapped

    const patterns = headerPatterns[fieldName];
    if (!patterns) continue;

    for (let colIdx = 0; colIdx < row.length; colIdx++) {
      if (colIdx === bottleColIdx) continue; // Skip bottle column
      if (colMap[fieldName] !== undefined) continue; // Already mapped this field

      const cell = row[colIdx];
      if (!cell) continue;

      const headerText = normalize(cell);
      if (!headerText) continue;

      // Check if already mapped to another field
      if (Object.values(colMap).includes(colIdx)) continue;

      for (const pattern of patterns) {
        if (pattern.test(cell) || pattern.test(headerText)) {
          // Specific exclusion rules to prevent false positives
          if (fieldName === 'orderQty' && (headerText.includes('BOX') || headerText.includes('BI[X'))) continue;
          if (fieldName === 'boxQty' && (headerText.includes('ORDER') || headerText.includes('NO.') || headerText.includes('AI[D'))) continue;
          if (fieldName === 'noOfBoxes' && !headerText.includes('BOX') && !headerText.includes('BI[X') && !headerText.includes('બોક્સ')) continue;

          colMap[fieldName] = colIdx;
          break;
        }
      }
    }
  }

  return {
    ...colMap,
    _detectionMethod: detectionMethod,
    _gujaratiHeaders: _gujaratiHeaders,
    _timestamp: new Date().toISOString()
  };
}

/**
 * Enhanced total-row detection with multiple signals
 * Checks: text keywords, structure, quantity patterns, position
 */
function isTotalRow(row) {
  if (!row || !Array.isArray(row)) return false;

  const normalize = (text) => {
    if (!text) return '';
    return String(text).trim().toUpperCase();
  };

  const rowText = row.map(c => normalize(c)).join(' ');

  // Signal 1: Exact total keywords including Gujarati
  const totalKeywords = [
    'TOTAL', 'GRAND TOTAL', 'SUB TOTAL', 'SUBTOTAL',
    'TOTAL FOR', 'SUMMARY', 'GRAND SUM', 'SECTION TOTAL',
    'RUNNING TOTAL', 'FINAL TOTAL', 'CUMULATIVE TOTAL',
    'કુલ', 'સરવાળો'
  ];
  if (totalKeywords.some(kw => rowText.includes(kw))) {
    return true;
  }

  // Signal 2: Row contains mostly numbers in quantity columns (likely a total)
  // Count cells that look like quantities (numbers, possibly negative, possibly formulas)
  const numericCells = row.filter(c => {
    if (!c) return false;
    const str = String(c).trim();
    // Check if it looks like a formula or numeric value
    if (str.startsWith('=')) return true; // Formula
    const num = parseFloat(str);
    return !isNaN(num) && (num > 0 || num < 0);
  });

  // If we have 5+ numeric cells and very few text cells, likely a total
  const textCells = row.filter(c => {
    if (!c) return false;
    const str = normalize(c);
    // Real product names are usually longer words, not single numbers
    return str.length > 3 && !/^\d+$/.test(str) && !/^=.*/.test(str);
  });

  if (numericCells.length >= 2 && textCells.length === 0) {
    return true;
  }

  // Signal 3: First cell is empty but has many large numbers (total row pattern)
  const firstCell = String(row[0] || '').trim();
  if (!firstCell) {
    const largeNumbers = row.filter(c => {
      if (!c) return false;
      const num = parseFloat(c);
      return !isNaN(num) && num > 50000;
    });
    // If first cell is empty and we have 2+ large numbers, likely a total
    if (largeNumbers.length >= 2) {
      return true;
    }
  }

  // Signal 4: Detect merged header rows (all cells identical, like row ID repeated)
  // But be conservative - only if cells are very short and numeric
  const nonEmptyCells = row.filter(c => c);
  if (nonEmptyCells.length >= 3) {
    const firstNonEmpty = String(nonEmptyCells[0]).trim();
    const allIdentical = nonEmptyCells.every(c => String(c).trim() === firstNonEmpty);
    if (allIdentical) {
      // All cells are the same - check if it's a code/ID or actual content
      const firstNum = parseFloat(firstNonEmpty);
      const isNumericCode = !isNaN(firstNum) && firstNonEmpty.length <= 10 && /^\d+$/.test(firstNonEmpty);
      if (isNumericCode) {
        // Looks like a repeated ID code (like 46271, 46271, 46271...)
        return true;
      }
    }
  }

  return false;
}

/**
 * Classify a row into one of the defined row types
 * Returns { classification, companyName }
 */
function classifyRow(row, foundHeader) {
  if (!row || !Array.isArray(row) || row.every(c => !c)) {
    return { classification: ROW_CLASSIFICATION.SEPARATOR, companyName: null };
  }

  const normalize = (text) => {
    if (!text) return '';
    return String(text).trim().toUpperCase();
  };

  const firstCell = normalize(row[0]);

  // Check if it's a total/summary row FIRST (before other checks)
  if (isTotalRow(row)) {
    return { classification: ROW_CLASSIFICATION.TOTAL_ROW, companyName: null };
  }

  // Check for column header indicators
  const headerKeywords = ['NO.', 'PRODUCT', 'BOTTLE', 'COATING', 'BRAND', 'PROCESS', 'QTY', 'BOX', 'REMARK', 'IDKT', 'KLR', 'BNIVVINI', 'પ્લેઈન', 'બનાવવાનો', 'કોટીંગ', 'બોક્સ', 'પ્રક્રિયા', 'P\\(KYI', 'BI[KS'];
  const headerCount = headerKeywords.filter(kw => row.some(c => c && normalize(c).includes(kw))).length;
  if (headerCount >= 3) {
    return { classification: ROW_CLASSIFICATION.COLUMN_HEADER, companyName: null };
  }

  // Check if it's a company/section heading (merged cells - all non-empty are identical)
  const nonEmptyCells = row.filter(c => c);
  const uniqueValues = new Set(nonEmptyCells.map(c => normalize(c)));
  if (nonEmptyCells.length >= 3 && uniqueValues.size === 1) {
    const firstCell = String(nonEmptyCells[0]).trim();
    const upperFirstCell = firstCell.toUpperCase();

    // Check for generic titles that are NOT company names
    const genericTitles = [
      'LACQUER PLANT PLAN SHEET', 'PLAN SHEET', 'PRODUCTION PLAN', 'LACQUER PLAN',
      'DAILY PLAN', 'REPORT', 'DOCUMENT'
    ];

    if (genericTitles.includes(upperFirstCell) || upperFirstCell.startsWith('DATE:') || upperFirstCell.startsWith('MONTH:')) {
      return { classification: ROW_CLASSIFICATION.OTHER, companyName: null };
    }

    // Ignore numeric codes/IDs
    if (!isNaN(parseFloat(upperFirstCell)) && /^\d+$/.test(upperFirstCell)) {
      return { classification: ROW_CLASSIFICATION.OTHER, companyName: null };
    }

    let extractedName = firstCell;
    const match = firstCell.match(/\((.*?)\)/);
    if (match) {
      extractedName = match[1].trim();
    } else {
      // If it's a single keyword that we know is not a company, skip it
      const ignoreKeywords = ['PLAN', 'SHEET', 'LACQUER', 'PLANT', 'DATE', 'MONTH', 'TOTAL', 'SUMMARY'];
      if (ignoreKeywords.includes(upperFirstCell)) {
        return { classification: ROW_CLASSIFICATION.OTHER, companyName: null };
      }
    }

    return { classification: ROW_CLASSIFICATION.COMPANY_HEADER, companyName: extractedName };
  }

  // Check if it's a single-cell heading (worksheet title, date, etc.)
  if (nonEmptyCells.length === 1) {
    const firstCell = String(nonEmptyCells[0]).trim();
    const upperFirstCell = firstCell.toUpperCase();
    const match = firstCell.match(/\((.*?)\)/);
    if (match) {
      return { classification: ROW_CLASSIFICATION.COMPANY_HEADER, companyName: match[1].trim() };
    }
    const headingKeywords = ['PLAN SHEET', 'LACQUER PLANT', 'PLAN', 'SHEET', 'DATE', 'MONTH', 'YEAR', 'TOTAL', 'SUMMARY', 'NOTE', 'REMARK', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
    if (!isNaN(Date.parse(firstCell))) {
      return { classification: ROW_CLASSIFICATION.OTHER, companyName: null };
    }
    if (headingKeywords.some(kw => upperFirstCell.includes(kw))) {
      return { classification: ROW_CLASSIFICATION.OTHER, companyName: null };
    }
    // If it doesn't match heading keywords, it might be a standalone unmerged company name like "MCNROE"
    if (upperFirstCell.length > 2 && isNaN(parseFloat(upperFirstCell))) {
      // Safe to assume it's a section header if it's a standalone text string
      return { classification: ROW_CLASSIFICATION.COMPANY_HEADER, companyName: firstCell };
    }
  }

  // Otherwise, classify as plan entry if we've found a header
  if (foundHeader) {
    return { classification: ROW_CLASSIFICATION.PLAN_ENTRY, companyName: null };
  }

  return { classification: ROW_CLASSIFICATION.OTHER, companyName: null };
}

/**
 * Helper: Parse numeric value from Excel cell
 * Handles numbers, strings that look like numbers, and null/undefined
 * Preserves negative values and decimals
 * 
 * @param {*} value - Value from Excel cell
 * @returns {number|null} - Parsed number or null
 */
function parseNumericValue(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  // If it's already a number, return it
  if (typeof value === 'number') {
    return value;
  }

  // Try to parse as number
  const num = Number(value);
  if (!isNaN(num)) {
    return num;
  }

  return null;
}

exports.previewImportExcel = async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file uploaded' });

    const Brand = require('../models/Brand');
    const BottleSpec = require('../models/Bottlespecs');
    require('../models/Variant');

    const xlsx = require('xlsx');
    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const dateRegex = /^(\d{2})\.(\d{2})\.(\d{2})$/;

    const Variant = require('../models/Variant');
    const allVariants = await Variant.find({ isDeleted: { $ne: true } })
      .select('variantName coatingShade bottleSpecId')
      .populate('bottleSpecId', 'bottleName')
      .lean();
    const allBrands = await Brand.find({ isDeleted: { $ne: true } });
    const allBottles = await BottleSpec.find({ isDeleted: { $ne: true } }).populate('variantId').populate('brandId');
    const BottlePerBoxModel = require('../models/BottlePerBox');
    const allBottlePerBox = await BottlePerBoxModel.find({ isDeleted: { $ne: true } });

    const Company = require('../models/Company');
    const allCompanies = await Company.find({ isDeleted: { $ne: true } });

    const normalize = (text) => text ? String(text).trim().toUpperCase().replace(/\s+/g, '') : '';
    const normalizeBottle = (text) => {
      if (!text) return '';
      return String(text).toUpperCase().replace(/[\s\-+]+/g, '');
    };
    const normalizeBottleExact = (text) => String(text || '').trim().toUpperCase().replace(/\s+/g, '');
    const bottleSizeAndName = (text) => {
      const match = String(text || '').trim().match(/^(\d+(?:\.\d+)?)\s*(ML|GM|L|KG)\s*(.*)$/i);
      if (!match) return null;
      return {
        size: `${Number(match[1])}${match[2].toUpperCase()}`,
        name: normalizeBottle(match[3])
      };
    };
    const editDistanceWithAdjacentTransposition = (left, right) => {
      const matrix = Array.from({ length: left.length + 1 }, () => Array(right.length + 1).fill(0));
      for (let i = 0; i <= left.length; i++) matrix[i][0] = i;
      for (let j = 0; j <= right.length; j++) matrix[0][j] = j;

      for (let i = 1; i <= left.length; i++) {
        for (let j = 1; j <= right.length; j++) {
          const substitutionCost = left[i - 1] === right[j - 1] ? 0 : 1;
          matrix[i][j] = Math.min(
            matrix[i - 1][j] + 1,
            matrix[i][j - 1] + 1,
            matrix[i - 1][j - 1] + substitutionCost
          );
          if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
            matrix[i][j] = Math.min(matrix[i][j], matrix[i - 2][j - 2] + 1);
          }
        }
      }

      return matrix[left.length][right.length];
    };

    const brandMap = new Map();
    allBrands.forEach(b => brandMap.set(normalize(b.name), b));

    const companyAliasMap = {
      'PGP': 'PGPGLASS',
      'SFP2': 'SFP',
      'MCNROE': 'MCNORE' // common typo in master
    };

    const companyMap = new Map();
    allCompanies.forEach(c => companyMap.set(normalize(c.name), c));

    // ============ BOTTLEPERBOX MASTER MAPS ============
    // Map 1: Normalized -> Original (for matching)
    const masterBottlePerBoxNameMap = new Map();
    // Map 2: Normalized -> Quantity (for getting bottlePerBox quantity)
    const masterBottlePerBoxMap = new Map();
    const masterBottlePerBoxIdMap = new Map();
    const masterBottleExactNameMap = new Map();
    const sortedMasterNames = [];

    allBottlePerBox.forEach(bp => {
      if (bp.bottleName) {
        const normalized = normalizeBottle(bp.bottleName);
        if (!masterBottlePerBoxNameMap.has(normalized)) {
          masterBottlePerBoxNameMap.set(normalized, bp.bottleName); // Original name
          sortedMasterNames.push(normalized);
        }
        masterBottlePerBoxMap.set(normalized, bp.bottlePerBox); // Quantity
        if (!masterBottlePerBoxIdMap.has(normalized)) {
          masterBottlePerBoxIdMap.set(normalized, bp._id);
        }
        const exactNormalized = normalizeBottleExact(bp.bottleName);
        if (!masterBottleExactNameMap.has(exactNormalized)) {
          masterBottleExactNameMap.set(exactNormalized, bp.bottleName);
        }
      }
    });

    // Keep master names in a stable order for matching and diagnostics.
    sortedMasterNames.sort((a, b) => b.length - a.length);

    // Match exact normalized names first, then a unique same-size near match.
    const matchBottleNameFromMaster = (excelText) => {
      if (!excelText) return { bottleName: null, plainBottleId: null, matchType: 'unmatched' };
      const originalText = String(excelText).trim();
      const normalized = normalizeBottle(originalText);
      if (masterBottlePerBoxNameMap.has(normalized)) {
        return {
          bottleName: masterBottlePerBoxNameMap.get(normalized),
          plainBottleId: masterBottlePerBoxIdMap.get(normalized) || null,
          matchType: 'exact'
        };
      }

      const inputParts = bottleSizeAndName(originalText);
      if (!inputParts || !inputParts.name) {
        return { bottleName: null, plainBottleId: null, matchType: 'unmatched' };
      }

      const candidates = new Map();
      for (const masterNorm of sortedMasterNames) {
        const masterName = masterBottlePerBoxNameMap.get(masterNorm);
        const masterParts = bottleSizeAndName(masterName);
        if (!masterParts || masterParts.size !== inputParts.size || !masterParts.name) continue;
        if (editDistanceWithAdjacentTransposition(inputParts.name, masterParts.name) <= 1) {
          candidates.set(masterNorm, masterName);
        }
      }

      if (candidates.size === 1) {
        const [masterNorm, bottleName] = candidates.entries().next().value;
        return {
          bottleName,
          plainBottleId: masterBottlePerBoxIdMap.get(masterNorm) || null,
          matchType: 'fuzzy'
        };
      }

      if (candidates.size > 1) {
        return {
          bottleName: null,
          plainBottleId: null,
          matchType: 'ambiguous',
          candidates: Array.from(candidates.values())
        };
      }

      return { bottleName: null, plainBottleId: null, matchType: 'unmatched' };
    };

    const parseBottleProductText = (productText) => {
      const text = String(productText || '').trim();
      const exactBottleName = masterBottleExactNameMap.get(normalizeBottleExact(text));
      if (exactBottleName) {
        const normalized = normalizeBottle(exactBottleName);
        return {
          bottleName: exactBottleName,
          plainBottleId: masterBottlePerBoxIdMap.get(normalized) || null,
          matched: true,
          matchType: 'whole',
          bottleText: text,
          variantText: ''
        };
      }

      const separatorIndex = text.indexOf('-');
      const bottleText = (separatorIndex === -1 ? text : text.slice(0, separatorIndex)).trim();
      const variantText = separatorIndex === -1 ? '' : text.slice(separatorIndex + 1).trim();
      const match = matchBottleNameFromMaster(bottleText);
      return {
        bottleName: match.bottleName || bottleText,
        plainBottleId: match.plainBottleId || null,
        matched: match.matchType === 'exact' || match.matchType === 'fuzzy',
        matchType: match.matchType,
        candidates: match.candidates || [],
        bottleText,
        variantText
      };
    };

    const bottleExactMap = new Map();
    const variantMasterMap = new Map();
    const variantBottleLinksMap = new Map();

    allBottles.forEach(b => {
      const bName = normalizeBottle(b.bottleName);
      if (!bottleExactMap.has(bName)) bottleExactMap.set(bName, []);
      bottleExactMap.get(bName).push(b);

      if (b.variantId && b.variantId.variantName) {
        const vName = normalizeBottle(b.variantId.variantName);
        if (!variantBottleLinksMap.has(vName)) variantBottleLinksMap.set(vName, new Set());
        variantBottleLinksMap.get(vName).add(b.bottleName);
      }
    });

    allVariants.forEach(variant => {
      const normalized = normalizeBottle(variant.variantName);
      if (normalized && !variantMasterMap.has(normalized)) variantMasterMap.set(normalized, variant);
      if (normalized && variant.bottleSpecId && variant.bottleSpecId.bottleName) {
        if (!variantBottleLinksMap.has(normalized)) variantBottleLinksMap.set(normalized, new Set());
        variantBottleLinksMap.get(normalized).add(variant.bottleSpecId.bottleName);
      }
    });

    const hyphenatedMasterBottleNames = Array.from(new Set(
      allBottlePerBox.map(bottle => String(bottle.bottleName || '').trim()).filter(name => name.includes('-'))
    )).sort();
    const result = {
      detectedSheets: 0,
      totalRows: 0,
      validRows: 0,
      messages: [],
      hyphenatedMasterBottleNames,
      dates: []
    };
    if (hyphenatedMasterBottleNames.length > 0) {
      result.messages.push({
        type: 'hyphenated-master-bottles',
        message: `Whole-name matching protects these hyphenated Bottle Per Box names: ${hyphenatedMasterBottleNames.join(', ')}`
      });
    }

    const resolveBrandKey = buildBrandResolver(allBrands);
    const resolveVariantKey = buildVariantResolver(allVariants);
    const completedInBatch = new Set();
    const stockCellGroupsByDate = new Map();

    const validDateSheets = workbook.SheetNames
      .map(sheetName => {
        const match = sheetName.match(dateRegex);
        if (!match) return null;
        const [_, dd, mm, yy] = match;
        const planDateStr = `20${yy}-${mm}-${dd}`;
        return { sheetName, planDateStr, dateObj: new Date(planDateStr) };
      })
      .filter(Boolean)
      .sort((a, b) => a.dateObj - b.dateObj);

    for (const sheetInfo of validDateSheets) {
      const { sheetName, planDateStr } = sheetInfo;
      result.detectedSheets++;

      const completedSetForDate = await getCompletedCombinationsSet(planDateStr, resolveBrandKey, resolveVariantKey, false);
      const sentSetForDate = await getSentToDispatchCombinationsSet(planDateStr, resolveBrandKey, resolveVariantKey, false);
      for (const k of completedInBatch) {
        completedSetForDate.add(k);
      }
      const dateSkippedCompletedRows = [];
      const dateSkippedSentRows = [];

      const sheet = workbook.Sheets[sheetName];

      // 1. Parse sheet to array of arrays
      const data = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: null, blankrows: true });

      // 2. Direct robust fill of merged cells from top-left cell across full merge range
      if (sheet['!merges']) {
        sheet['!merges'].forEach(merge => {
          const startRow = merge.s.r;
          const endRow = merge.e.r;
          const startCol = merge.s.c;
          const endCol = merge.e.c;
          const topVal = (data[startRow] && data[startRow][startCol] !== undefined) ? data[startRow][startCol] : null;
          if (topVal !== null && topVal !== undefined && topVal !== '') {
            for (let r = startRow; r <= endRow; r++) {
              if (!data[r]) data[r] = [];
              for (let c = startCol; c <= endCol; c++) {
                if ((r !== startRow || c !== startCol) && (data[r][c] === null || data[r][c] === undefined || data[r][c] === '')) {
                  data[r][c] = topVal;
                }
              }
            }
          }
        });
      }

      let foundHeader = false;
      let colMap = {};

      let dateTotalRows = 0;
      let dateValidRows = 0;
      let dateInvalidRows = 0;
      let invalidReasons = {};
      let dateRows = [];  // Initialize array for storing parsed rows
      const stockCellGroups = new Map();
      const dateMessages = [];
      const addDateMessage = (type, excelRowNumber, message) => {
        const entry = { type, date: planDateStr, excelRowNumber, message };
        dateMessages.push(entry);
        result.messages.push(entry);
      };

      let currentGroupEndRow = -1;
      let currentActiveBottle = "";
      let currentActivePlainBottleId = null;
      let currentActiveBottleFromMaster = false;
      let currentActiveBottlePerBox = null;
      let currentActiveProcess = "";
      let currentActivePlainStock = null;
      let currentCompanyName = null;  // MAIN STATE: Track active company

      for (let i = 0; i < data.length; i++) {
        const row = data[i];
        const excelRowNumber = i + 1;

        // Classify the row
        const { classification, companyName: headingCompanyName } = classifyRow(row, foundHeader);

        // Handle company headers - update active company state
        if (classification === ROW_CLASSIFICATION.COMPANY_HEADER) {
          currentCompanyName = headingCompanyName;
          // Reset group state on new company
          currentGroupEndRow = -1;
          currentActiveBottle = "";
          currentActivePlainBottleId = null;
          currentActiveBottleFromMaster = false;
          currentActiveBottlePerBox = null;
          currentActiveProcess = "";
          currentActivePlainStock = null;
          continue; // Skip the heading row itself
        }

        // Skip non-plan rows
        if (classification === ROW_CLASSIFICATION.SEPARATOR ||
          classification === ROW_CLASSIFICATION.OTHER) {
          continue;
        }

        // Handle column headers
        if (classification === ROW_CLASSIFICATION.COLUMN_HEADER) {
          const newColMap = detectHeaderAndMapColumns(row);
          if (newColMap !== null) {
            foundHeader = true;
            colMap = newColMap;
            // Reset state when header repeats (often means new section)
            currentGroupEndRow = -1;
            currentActiveBottle = "";
            currentActivePlainBottleId = null;
            currentActiveBottleFromMaster = false;
            currentActiveBottlePerBox = null;
            currentActiveProcess = "";
            currentActivePlainStock = null;
          }
          continue;
        }

        // Skip total rows completely - don't count them
        if (classification === ROW_CLASSIFICATION.TOTAL_ROW) {
          continue;
        }

        if (!foundHeader) {
          continue; // Skip until we find the first header
        }

        // At this point, we have a PLAN_ENTRY row
        // Extract data directly from the array (already properly formatted)
        // Helper to resolve merged cells dynamically
        const getMergedValue = (propKey) => {
          const colIndex = colMap[propKey];
          if (colIndex === undefined || colIndex === null) return null;

          if (row[colIndex] !== undefined && row[colIndex] !== null && String(row[colIndex]).trim() !== '') {
            return row[colIndex];
          }

          if (sheet['!merges']) {
            for (let merge of sheet['!merges']) {
              if (colIndex >= merge.s.c && colIndex <= merge.e.c) {
                if (i >= merge.s.r && i <= merge.e.r) {
                  if (data[merge.s.r] && data[merge.s.r][merge.s.c] !== undefined && data[merge.s.r][merge.s.c] !== null) {
                    const val = String(data[merge.s.r][merge.s.c]).trim();
                    return val !== '' ? val : null;
                  }
                }
              }
            }
          }
          return null;
        };

        // Normalize text fields
        const rawBottle = getMergedValue('bottleName') ? String(getMergedValue('bottleName')).trim() : "";
        const rawVariant = getMergedValue('variant') ? String(getMergedValue('variant')).trim() : "";
        const rawCoating = getMergedValue('coatingShade') ? String(getMergedValue('coatingShade')).trim() : "";
        const rawProcess = getMergedValue('process') ? String(getMergedValue('process')).trim() : "";
        const rawBrand = getMergedValue('brand') ? String(getMergedValue('brand')).trim() : "";
        const rawRemarks = getMergedValue('remarks') ? String(getMergedValue('remarks')).trim() : "";

        // Get numeric values - parse them from the array values
        const rawOrderQty = parseNumericValue(getMergedValue('orderQty'));
        const rawBottlePerBox = parseNumericValue(getMergedValue('boxQty'));
        const rawOrderBoxes = parseNumericValue(getMergedValue('noOfBoxes'));
        const rawBalanceToMake = parseNumericValue(getMergedValue('balanceToMake'));
        const rawDispatchPending = parseNumericValue(getMergedValue('dispatchPendingQty'));
        const rawSoldQty = parseNumericValue(getMergedValue('soldQty'));
        const rawPlainStock = parseNumericValue(getMergedValue('plainStock'));

        // Coating Completed Qty validation: blank means 0, non-numeric is invalid
        const rawCoatingVal = getMergedValue('coatingCompletedQty');
        let rawCoatingCompleted = 0;
        let coatingInvalidError = null;
        if (rawCoatingVal !== null && rawCoatingVal !== undefined && String(rawCoatingVal).trim() !== '') {
          const num = Number(rawCoatingVal);
          if (isNaN(num) || !Number.isFinite(num)) {
            coatingInvalidError = `Row ${excelRowNumber}: Invalid non-numeric Coating Completed Qty value "${rawCoatingVal}"`;
          } else if (num < 0) {
            coatingInvalidError = `Row ${excelRowNumber}: Coating Completed Qty cannot be negative (${num})`;
          } else {
            rawCoatingCompleted = num;
          }
        }

        // Skip rows with no meaningful data - must have either bottle name or multiple quantities
        const hasBottle = !!rawBottle;
        const quantityCount = [rawOrderQty, rawBottlePerBox, rawOrderBoxes, rawCoatingCompleted, rawBalanceToMake, rawDispatchPending, rawSoldQty, rawPlainStock]
          .filter(v => v !== null && v !== undefined && v !== '').length;

        if (!hasBottle && quantityCount === 0) {
          continue; // Completely empty row
        }

        // Validate Bottle per Box: must never be negative or 0
        if (typeof rawBottlePerBox === 'number' && rawBottlePerBox <= 0) {
          rawBottlePerBox = null;
        }

        let isNewGroup = false;
        if (i <= currentGroupEndRow) {
          isNewGroup = false;
        } else {
          if (rawBottle || rawProcess || rawPlainStock !== null || rawBottlePerBox !== null) {
            isNewGroup = true;
          } else {
            isNewGroup = false;
          }
        }

        if (isNewGroup) {
          let maxEndRow = i;
          if (sheet['!merges']) {
            sheet['!merges'].forEach(merge => {
              if (merge.s.r === i) {
                if (merge.e.r > maxEndRow) maxEndRow = merge.e.r;
              }
            });
          }
          currentGroupEndRow = maxEndRow;
        }

        // Apply fallback to group-level values if this row is part of a group but missing values
        let finalPlainStock = rawPlainStock;
        let finalBoxQty = rawBottlePerBox;
        let effectiveProcess = rawProcess;

        if (!isNewGroup) {
          if (finalPlainStock === null || finalPlainStock === undefined || finalPlainStock === '') {
            finalPlainStock = currentActivePlainStock;
          }
          if (finalBoxQty === null || finalBoxQty === undefined || finalBoxQty === '') {
            finalBoxQty = currentActiveBottlePerBox;
          }
          if (!effectiveProcess) {
            effectiveProcess = currentActiveProcess;
          }
        }

        let finalOrderQty = rawOrderQty;
        let finalOrderBoxes = rawOrderBoxes;
        let finalCoatingCompleted = rawCoatingCompleted;
        let finalDispatchPending = rawDispatchPending;
        let finalSoldQty = rawSoldQty;

        const finalBalanceToMake = rawBalanceToMake !== null && rawBalanceToMake !== undefined
          ? rawBalanceToMake
          : (finalOrderQty !== null && finalOrderQty !== undefined
            ? calculateBalanceToMake(finalOrderQty, finalCoatingCompleted)
            : null);

        // Validate Bottle per Box: must never be negative or 0
        if (typeof finalBoxQty === 'number' && finalBoxQty <= 0) {
          finalBoxQty = null;
        }

        let parsedBottleName = currentActiveBottle;
        let parsedVariantName = rawVariant || "";
        let parsedPlainBottleId = currentActivePlainBottleId;
        let parsedBottleFromMaster = currentActiveBottleFromMaster;
        let ambiguousBottleError = null;

        if (isNewGroup) {
          // First row of a new bottle group: establish the group state
          currentActiveBottlePerBox = (typeof finalBoxQty === 'number' && finalBoxQty > 0) ? finalBoxQty : null;
          currentActiveProcess = effectiveProcess || "";
          currentActivePlainStock = finalPlainStock;

          const bottleProduct = parseBottleProductText(rawBottle);
          parsedBottleName = bottleProduct.bottleName;
          parsedPlainBottleId = bottleProduct.plainBottleId;
          parsedBottleFromMaster = bottleProduct.matched;
          parsedVariantName = bottleProduct.variantText || rawVariant || "";

          if (bottleProduct.matchType === 'fuzzy') {
            addDateMessage(
              'fuzzy-bottle-match',
              excelRowNumber,
              `Bottle text "${bottleProduct.bottleText}" matched to Bottle Per Box master "${bottleProduct.bottleName}".`
            );
          } else if (bottleProduct.matchType === 'ambiguous') {
            ambiguousBottleError = `Row ${excelRowNumber}: Ambiguous bottle name "${bottleProduct.bottleText}" matches multiple Bottle Per Box masters: ${bottleProduct.candidates.join(', ')}`;
          } else if (rawBottle && !bottleProduct.matched) {
            addDateMessage(
              'missing-bottle-master',
              excelRowNumber,
              `Bottle "${bottleProduct.bottleText}" is not in Bottle Per Box master; importing with the Excel bottle name.`
            );
          }

          currentActiveBottle = parsedBottleName;
          currentActivePlainBottleId = parsedPlainBottleId;
          currentActiveBottleFromMaster = parsedBottleFromMaster;
        } else {
          // Continuation row under same bottle: use context bottle name
          parsedBottleName = currentActiveBottle;
          parsedPlainBottleId = currentActivePlainBottleId;
          parsedBottleFromMaster = currentActiveBottleFromMaster;

          // If no explicit variant column but this row has a value in bottle column, treat it as variant
          // This handles rows like "REVOLVER", "OUD", "SNAKE" that should be variants of the active bottle
          if (!rawVariant && rawBottle && rawBottle !== currentActiveBottle) {
            parsedVariantName = rawBottle;
          } else if (rawVariant) {
            parsedVariantName = rawVariant;
          }
        }

        // Master data fallback for Bottle per Box - only if absent and strictly positive
        if (finalBoxQty === null && parsedBottleName) {
          const bNorm = normalizeBottle(parsedBottleName);
          if (masterBottlePerBoxMap.has(bNorm)) {
            const mQty = masterBottlePerBoxMap.get(bNorm);
            if (typeof mQty === 'number' && mQty > 0) {
              finalBoxQty = mQty;
            }
          }
        }

        // Parse Order Qty
        const orderQtyVal = finalOrderQty;

        // Bottle identity comes from the Bottle Per Box match; variant identity is independent.
        let foundMatch = null;
        const variantMaster = parsedVariantName
          ? variantMasterMap.get(normalizeBottle(parsedVariantName))
          : null;
        const variantId = variantMaster ? variantMaster._id : null;
        if (parsedBottleName) {
          const bNorm = normalizeBottle(parsedBottleName);
          const possibleBottles = bottleExactMap.get(bNorm) || [];
          foundMatch = possibleBottles[0] || null;
        }

        let brandId = null;
        if (rawBrand) {
          const normBrand = normalize(rawBrand);
          if (brandMap.has(normBrand)) {
            brandId = brandMap.get(normBrand)._id;
          } else if (foundMatch && foundMatch.brandId && normalize(foundMatch.brandId.name) === normBrand) {
            brandId = foundMatch.brandId._id;
          }
        }

        const stockColIndex = colMap.plainStock;
        const stockCellMerge = (sheet['!merges'] || []).find(merge =>
          stockColIndex !== undefined &&
          stockColIndex >= merge.s.c &&
          stockColIndex <= merge.e.c &&
          i >= merge.s.r &&
          i <= merge.e.r
        );
        const plainStockGroupKey = stockCellMerge
          ? `${sheetName}:${stockCellMerge.s.r}:${stockCellMerge.s.c}`
          : `${sheetName}:${i}:${stockColIndex === undefined ? 'plainStock' : stockColIndex}`;

        const parsedRow = {
          excelRowNumber,
          planDate: planDateStr,
          bottleNameRaw: rawBottle,
          bottleName: parsedBottleName,
          plainBottleId: parsedPlainBottleId,
          bottleFromMaster: parsedBottleFromMaster,
          variantId: variantId,
          variantName: parsedVariantName,
          ...(() => {
            let cId = null;
            let cName = currentCompanyName || null;
            if (currentCompanyName) {
              let norm = normalize(currentCompanyName);
              if (companyAliasMap[norm]) norm = companyAliasMap[norm];
              if (companyMap.has(norm)) {
                const comp = companyMap.get(norm);
                cId = comp._id;
                cName = comp.name; // Canonical name
              }
            }
            return { companyId: cId, companyName: cName };
          })(),
          coatingShade: rawCoating,
          brandName: rawBrand,
          brandId: brandId,
          process: effectiveProcess,
          orderQty: finalOrderQty,
          boxQty: finalBoxQty,
          noOfBoxes: finalOrderBoxes,
          coatingCompletedQty: finalCoatingCompleted,
          balanceToMake: finalBalanceToMake,
          dispatchPendingQty: finalDispatchPending,
          soldQty: finalSoldQty,
          plainStock: finalPlainStock,
          remarks: rawRemarks,

          // Source tracking for imported values
          _importSource: {
            detectionMethod: colMap._detectionMethod || 'unknown',
            gujaratiHeaders: colMap._gujaratiHeaders || null,
            timestamp: colMap._timestamp || null,
            valueFromMerge: {}  // Merge metadata not available with direct array extraction
          },

          isValid: true,
          errors: [],

          // Group metadata
          isGroupStart: isNewGroup,
          _plainStockGroupKey: plainStockGroupKey
        };

        if (!stockCellGroups.has(plainStockGroupKey)) {
          const parsedStock = Number(parsedRow.plainStock);
          stockCellGroups.set(plainStockGroupKey, {
            stock: Number.isFinite(parsedStock) ? parsedStock : 0,
            coatingCompleted: 0,
            rows: []
          });
        }
        stockCellGroups.get(plainStockGroupKey).coatingCompleted += Number(parsedRow.coatingCompletedQty) || 0;

        if (coatingInvalidError) {
          parsedRow.errors.push(coatingInvalidError);
          parsedRow.isValid = false;
        }
        if (ambiguousBottleError) {
          parsedRow.errors.push(ambiguousBottleError);
          parsedRow.isValid = false;
        }

        if (parsedVariantName) {
          const variantKey = normalizeBottle(parsedVariantName);
          const variantLinks = Array.from(variantBottleLinksMap.get(variantKey) || []);
          const otherBottleLinks = variantLinks.filter(
            bottleName => normalizeBottle(bottleName) !== normalizeBottle(parsedBottleName)
          );
          if (!variantMaster) {
            addDateMessage(
              'variant-not-in-master',
              excelRowNumber,
              `Variant "${parsedVariantName}" is not in the Variant master; the Excel text is retained for bottle "${parsedBottleName}".`
            );
          } else if (variantLinks.length === 0) {
            addDateMessage(
              'variant-without-bottle-spec',
              excelRowNumber,
              `Variant "${parsedVariantName}" has no BottleSpec link; the Excel bottle "${parsedBottleName}" is retained.`
            );
          } else if (otherBottleLinks.length > 0) {
            addDateMessage(
              'variant-linked-to-other-bottle',
              excelRowNumber,
              `Variant "${parsedVariantName}" is also linked in BottleSpec to ${otherBottleLinks.join(', ')}; the Excel bottle "${parsedBottleName}" is retained.`
            );
          }
        }

        // Parse Stock Used From column
        const rawStockUsedFrom = getMergedValue('stockUsedFrom');
        let parsedSplit = [];
        let stockFromError = null;

        if (rawStockUsedFrom && String(rawStockUsedFrom).trim() !== '') {
          const splitParts = String(rawStockUsedFrom).split(';').map(p => p.trim()).filter(Boolean);
          let splitSum = 0;
          for (const part of splitParts) {
            const m = part.match(/^(.*?)\s*[:=-]?\s*(\d+)$/);
            if (!m) {
              stockFromError = `Row ${excelRowNumber}: Invalid Stock Used From entry "${part}". Expected format: CompanyName Qty (e.g. TPP 500; Shayona 500)`;
              break;
            }
            const compPartName = m[1].trim();
            const compPartQty = parseInt(m[2], 10);
            if (isNaN(compPartQty) || compPartQty <= 0) {
              stockFromError = `Row ${excelRowNumber}: Stock Used From quantity must be a positive integer (${part})`;
              break;
            }

            let normPartComp = normalize(compPartName);
            if (companyAliasMap[normPartComp]) normPartComp = companyAliasMap[normPartComp];
            const foundComp = companyMap.get(normPartComp);
            if (!foundComp) {
              stockFromError = `Row ${excelRowNumber}: Company "${compPartName}" in Stock Used From not found in company master`;
              break;
            }

            const ownCompIdStr = parsedRow.companyId ? parsedRow.companyId.toString() : '';
            const partCompIdStr = foundComp._id.toString();
            const isOwn = partCompIdStr === ownCompIdStr;
            const isStockSupplier = foundComp.isStockSupplier === true;

            if (!isOwn && !isStockSupplier) {
              stockFromError = `Row ${excelRowNumber}: Company "${foundComp.name}" is not a stock supplier and not the plan's company`;
              break;
            }

            parsedSplit.push({
              companyId: foundComp._id,
              companyName: foundComp.name,
              qty: compPartQty
            });
            splitSum += compPartQty;
          }

          if (!stockFromError) {
            if (splitSum !== finalCoatingCompleted) {
              stockFromError = `Row ${excelRowNumber}: Stock Used From split sum (${splitSum}) must equal Coating Completed Qty (${finalCoatingCompleted})`;
            }
          }
        }

        if (stockFromError) {
          parsedRow.errors.push(stockFromError);
          parsedRow.isValid = false;
          parsedRow.stockAllocation = [];
          parsedRow.stockSources = parsedRow.companyId ? [parsedRow.companyId] : [];
        } else if (parsedSplit.length > 0) {
          parsedRow.stockAllocation = parsedSplit.map(a => ({ companyId: a.companyId, qty: a.qty }));
          parsedRow.stockSources = Array.from(new Set(parsedSplit.map(a => a.companyId.toString()))).map(id => new mongoose.Types.ObjectId(id));
        } else {
          // Without column (old sheets) or empty: own company is used
          if (finalCoatingCompleted > 0 && parsedRow.companyId) {
            parsedRow.stockAllocation = [{ companyId: parsedRow.companyId, qty: finalCoatingCompleted }];
            parsedRow.stockSources = [parsedRow.companyId];
          } else {
            parsedRow.stockAllocation = [];
            parsedRow.stockSources = parsedRow.companyId ? [parsedRow.companyId] : [];
          }
        }

        // Column shift sanity checks
        if (typeof rawBottlePerBox === 'number' && rawBottlePerBox < 0) {
          parsedRow.errors.push(`COLUMN SHIFT DETECTED: Bottle Per Box cannot be negative (${rawBottlePerBox})`);
          parsedRow.isValid = false;
        }

        // Validation: Bottle Name is required
        if (!parsedRow.bottleName) {
          parsedRow.errors.push("MISSING BOTTLE NAME");
          parsedRow.isValid = false;
        } else if (!parsedRow.bottleFromMaster) {
          // Bottle name provided but not found in master - warn but don't mark invalid
          parsedRow.errors.push(`UNMATCHED BOTTLE NAME: "${parsedBottleName}" not found in Bottle Per Box Master`);
        }

        // Company Status
        if (!parsedRow.companyId) {
          parsedRow.companyStatus = 'UNASSIGNED';
          parsedRow.originalCompanyName = currentCompanyName;
          parsedRow.companyName = currentCompanyName;
        } else {
          parsedRow.companyStatus = 'RESOLVED';
          parsedRow.originalCompanyName = currentCompanyName;
        }

        // Skip rows that are already completed (Balance to Make <= 0 / Coating Completed >= Order Qty)
        const rowKeys = getPlanCombinationKeys(parsedRow, resolveBrandKey, resolveVariantKey);
        const isSelfCompleted = isPlanRowCompleted(parsedRow);
        const isAlreadyCompleted = (rowKeys.length > 0 && rowKeys.some(k => completedSetForDate.has(k))) || isSelfCompleted;

        if (isAlreadyCompleted) {
          rowKeys.forEach(k => {
            completedSetForDate.add(k);
            completedInBatch.add(k);
          });
          dateSkippedCompletedRows.push({
            excelRowNumber,
            bottleName: parsedRow.bottleName,
            brandName: parsedRow.brandName,
            coatingShade: parsedRow.coatingShade,
            variantName: parsedRow.variantName,
            process: parsedRow.process,
            orderQty: parsedRow.orderQty,
            coatingCompletedQty: parsedRow.coatingCompletedQty,
            balanceToMake: parsedRow.balanceToMake,
            reason: isSelfCompleted
              ? 'Row completed in sheet (Balance to Make <= 0 / Coating Completed >= Order Qty)'
              : 'Previously completed in prior plan (Balance to Make <= 0). Skipped.'
          });
          continue; // Skip already completed combination entirely
        }

        // Skip rows that have been sent to Ready To Dispatch (regardless of quantity or completion status)
        const isAlreadySent = rowKeys.length > 0 && rowKeys.some(k => sentSetForDate.has(k));

        if (isAlreadySent) {
          dateSkippedSentRows.push({
            excelRowNumber,
            bottleName: parsedRow.bottleName,
            brandName: parsedRow.brandName,
            coatingShade: parsedRow.coatingShade,
            variantName: parsedRow.variantName,
            process: parsedRow.process,
            orderQty: parsedRow.orderQty,
            coatingCompletedQty: parsedRow.coatingCompletedQty,
            balanceToMake: parsedRow.balanceToMake,
            reason: 'Sent to Ready To Dispatch. Skipped.'
          });
          continue; // Skip sent rows entirely
        }

        dateTotalRows++;
        result.totalRows++;
        if (parsedRow.isValid) {
          dateValidRows++;
          result.validRows++;
        } else {
          dateInvalidRows++;
          parsedRow.errors.forEach(err => {
            invalidReasons[err] = (invalidReasons[err] || 0) + 1;
          });
        }

        // Preserve Coating Completed Qty & Balance to Make
        parsedRow.coatingCompletedQty = finalCoatingCompleted;
        parsedRow.coatedQty = finalCoatingCompleted;
        parsedRow.balanceToMake = finalBalanceToMake;

        dateRows.push(parsedRow);
        stockCellGroups.get(plainStockGroupKey).rows.push(parsedRow);
      }

      // Calculate grouping metadata for UI rendering on remaining non-skipped rows
      let currentGroupKey = null;
      let currentGroupId = null;
      let currentGroupStartIndex = -1;

      for (let i = 0; i < dateRows.length; i++) {
        const row = dateRows[i];
        const groupKey = `${row.companyName || 'unknown'}|${row.bottleName || ''}`;
        if (groupKey !== currentGroupKey) {
          // Finish previous group
          if (currentGroupStartIndex !== -1) {
            const size = i - currentGroupStartIndex;
            for (let j = currentGroupStartIndex; j < i; j++) {
              dateRows[j].groupSize = size;
            }
          }
          row.isGroupStart = true;
          currentGroupKey = groupKey;
          currentGroupId = `group-${row.companyName || 'unknown'}-${row.bottleName}-${i}`;
          currentGroupStartIndex = i;
        } else {
          row.isGroupStart = false;
        }

        row.groupId = currentGroupId;
        row.groupIndex = i - currentGroupStartIndex;
      }
      // Finish last group
      if (currentGroupStartIndex !== -1) {
        const size = dateRows.length - currentGroupStartIndex;
        for (let j = currentGroupStartIndex; j < dateRows.length; j++) {
          dateRows[j].groupSize = size;
        }
      }

      const variantResolutions = await resolvePlanVariants(dateRows.map(row => ({
        ...row,
        variantId: null
      })));
      dateRows.forEach((row, index) => {
        const resolvedVariantId = variantResolutions[index]?.resolvedVariantId;
        if (resolvedVariantId) {
          row.variantId = new mongoose.Types.ObjectId(resolvedVariantId);
        } else {
          delete row.variantId;
        }
      });

      stockCellGroupsByDate.set(planDateStr, stockCellGroups);
      result.dates.push({
        date: planDateStr,
        totalRows: dateTotalRows,
        validRows: dateValidRows,
        invalidRows: dateInvalidRows,
        invalidReasons,
        skippedCompletedCount: dateSkippedCompletedRows.length,
        skippedCompletedRows: dateSkippedCompletedRows,
        skippedSentCount: dateSkippedSentRows.length,
        skippedSentRows: dateSkippedSentRows,
        messages: dateMessages,
        rows: dateRows
      });
    }

    result.dates.sort((a, b) => new Date(a.date) - new Date(b.date));

    for (const d of result.dates) {
      const start = new Date(d.date); start.setUTCHours(0, 0, 0, 0);
      const end = new Date(d.date); end.setUTCHours(23, 59, 59, 999);
      const existingCount = await require('../models/LacquerPlan').countDocuments({ planDate: { $gte: start, $lte: end }, isDeleted: false });
      d.existingCount = existingCount;

      // Excel stock is the remaining quantity after the coating recorded in its merged cell group.
      const stockCellGroups = stockCellGroupsByDate.get(d.date) || new Map();
      for (const group of stockCellGroups.values()) {
        const availableBeforeCoating = group.stock + group.coatingCompleted;
        if (availableBeforeCoating >= 0) continue;

        for (const row of group.rows) {
          if (!row.isValid || Number(row.coatingCompletedQty) <= 0) continue;
          row.isValid = false;
          const errMsg = `Row ${row.excelRowNumber}: Excel stock after coating is negative (stock ${group.stock}, coating completed ${group.coatingCompleted})`;
          row.errors.push(errMsg);
          d.invalidReasons[errMsg] = (d.invalidReasons[errMsg] || 0) + 1;
          d.validRows--;
          d.invalidRows++;
          result.validRows--;
          result.invalidRows = (result.invalidRows || 0) + 1;
        }
      }

      // Calculate stock warnings for each row
      d.okStockRows = [];
      d.warningStockRows = [];
      d.stockWarnings = [];

      for (const row of d.rows) {
        if (!row.isValid || !row.bottleName || !row.companyId || !row.orderQty) {
          continue; // Skip invalid rows
        }

        try {
          const warning = await validateRowStockWarning(
            row.bottleName,
            row.companyId,
            row.orderQty,
            null,
            d.date
          );

          if (warning.hasWarning) {
            d.warningStockRows.push(row);
            d.stockWarnings.push({
              excelRowNumber: row.excelRowNumber,
              bottleName: row.bottleName,
              orderQty: warning.orderQty,
              availableStock: warning.availableStock,
              overBy: warning.overBy,
              details: warning.details
            });
          } else {
            d.okStockRows.push(row);
          }
        } catch (err) {
          console.error(`Stock warning calculation error for row ${row.excelRowNumber}:`, err);
          // If error, treat as OK to allow import to proceed
          d.okStockRows.push(row);
        }
      }
    }

    // Add display column names and verification metadata
    result.displayColumns = DISPLAY_COLUMN_NAMES;
    result.verificationReport = generatePreviewValidationReport(result);

    res.status(200).json({ success: true, data: result });
  } catch (error) {
    require('fs').writeFileSync('import_error.log', error.stack || error.message);
    res.status(400).json({ success: false, message: error.message });
  }
};

exports.commitImportExcel = async (req, res) => {
  try {
    const { datesToImport } = req.body;

    if (!datesToImport || !Array.isArray(datesToImport)) {
      return res.status(400).json({ success: false, message: "Invalid payload" });
    }

    const importedResults = [];
    const unresolvedVariants = [];
    let totalImported = 0;
    const importBatchId = `batch-${Date.now()}`;
    const allBrands = await Brand.find({ isDeleted: { $ne: true } }).lean();
    const allVariants = await Variant.find({ isDeleted: { $ne: true } }).lean();
    const resolveBrandKey = buildBrandResolver(allBrands);
    const resolveVariantKey = buildVariantResolver(allVariants);
    const completedInCommitBatch = new Set();

    for (const item of datesToImport) {
      const { date, rows, replaceExisting, stockWarningOverrides } = item;

      const startOfDay = new Date(date); startOfDay.setUTCHours(0, 0, 0, 0);
      const endOfDay = new Date(date); endOfDay.setUTCHours(23, 59, 59, 999);
      const stockToRecompute = new Map();
      const rememberStockToRecompute = plan => {
        const bottleName = String(plan?.plainBottle || plan?.bottleName || "").trim();
        if (!bottleName) return;
        const sources = [
          plan.companyId,
          ...(Array.isArray(plan.stockSources) ? plan.stockSources : []),
          ...(Array.isArray(plan.stockAllocation) ? plan.stockAllocation.map(allocation => allocation.companyId) : [])
        ];
        for (const source of sources) {
          const companyId = (source?._id || source)?.toString();
          if (companyId) stockToRecompute.set(`${bottleName}::${companyId}`, { bottleName, companyId });
        }
      };

      if (replaceExisting) {
        const existingPlansToReplace = await LacquerPlan.find({
          planDate: { $gte: startOfDay, $lte: endOfDay },
          isDeleted: false,
          originalImportedValues: { $exists: true, $ne: null }
        });
        const oldIds = existingPlansToReplace.map(p => p._id);
        if (oldIds.length > 0) {
          existingPlansToReplace.forEach(rememberStockToRecompute);
          await PrintingPlan.updateMany(
            { lacquerPlanId: { $in: oldIds }, isDeleted: { $ne: true } },
            { $set: { lacquerPlanId: null } }
          );
          await LacquerPlan.updateMany(
            { _id: { $in: oldIds } },
            { $set: { isDeleted: true, appliedStockDeduction: 0 } }
          );
        }
      }

      const completedSetForDate = await getCompletedCombinationsSet(date, resolveBrandKey, resolveVariantKey, false);
      const sentSetForDate = await getSentToDispatchCombinationsSet(date, resolveBrandKey, resolveVariantKey, false);
      for (const k of completedInCommitBatch) {
        completedSetForDate.add(k);
      }

      const validRows = rows.filter(r => r.isValid);
      const importVariantResolutions = await resolvePlanVariants(validRows.map(row => ({
        ...row,
        variantId: null
      })));
      validRows.forEach((row, index) => {
        const resolvedVariantId = importVariantResolutions[index]?.resolvedVariantId;
        if (resolvedVariantId) {
          row.variantId = new mongoose.Types.ObjectId(resolvedVariantId);
        } else {
          delete row.variantId;
          unresolvedVariants.push({
            date,
            rowNumber: row.excelRowNumber,
            companyName: row.companyName || '',
            brandName: row.brandName || '',
            bottleName: row.bottleName || '',
            typedVariantName: row.variantName || '',
            coatingShade: row.coatingShade || row.colour || '',
            reason: importVariantResolutions[index]?.variantResolutionReason || 'not_in_master'
          });
        }
      });
      const toInsertRows = validRows.filter(r => {
        const rowKeys = getPlanCombinationKeys(r, resolveBrandKey, resolveVariantKey);
        const isSelfCompleted = isPlanRowCompleted(r);
        const isAlreadyCompleted = (rowKeys.length > 0 && rowKeys.some(k => completedSetForDate.has(k))) || isSelfCompleted;
        if (isAlreadyCompleted) {
          rowKeys.forEach(k => {
            completedSetForDate.add(k);
            completedInCommitBatch.add(k);
          });
          return false; // Skip already completed combination
        }

        // Skip rows that have been sent to Ready To Dispatch (regardless of quantity or completion status)
        const isAlreadySent = rowKeys.length > 0 && rowKeys.some(k => sentSetForDate.has(k));
        if (isAlreadySent) {
          return false; // Skip sent rows
        }

        // Check if row has stock warning and no override
        if (stockWarningOverrides && !stockWarningOverrides[r.excelRowNumber]) {
          // If stockWarningOverrides is provided and this row is NOT in it, skip this row (it was not overridden)
          // But only if the row is marked with a warning
          // Since we don't have warning info here, we need to check in previewImportExcel output
          // For now, we assume if it's in the request, we check it
          return true; // Include for now, will be checked below
        }

        return true;
      });

      // Fetch existing plans on this date to match rows by (company, brand, plain bottle, variant, shade, process)
      const existingPlansOnDate = !replaceExisting ? await LacquerPlan.find({
        planDate: { $gte: startOfDay, $lte: endOfDay },
        isDeleted: false
      }) : [];

      const normText = (s) => (s ? String(s).trim().toUpperCase() : '');
      const buildMatchKey = (item) => {
        const cId = (item.canonicalCompanyId || item.companyId?._id || item.companyId || '').toString();
        const b = normText(item.bottleName);
        const v = normText(item.variantName || item.variant);
        const s = normText(item.coatingShade || item.colour);
        const br = normText(item.brandName);
        const pr = normText(item.process);
        return `${cId}|${br}|${b}|${v}|${s}|${pr}`;
      };

      const existingPlanMap = new Map();
      existingPlansOnDate.forEach(p => existingPlanMap.set(buildMatchKey(p), p));

      const affectedPlans = [];
      const plansToInsert = [];

      for (const r of toInsertRows) {
        const rowMatchKey = buildMatchKey(r);
        const existingPlan = !replaceExisting ? existingPlanMap.get(rowMatchKey) : null;

        const orderQty = Number(r.orderQty) || 0;
        const coatedQty = Number(r.coatingCompletedQty ?? r.coatedQty ?? 0);
        const balanceToMake = r.balanceToMake;
        const stockAllocation = coatedQty > 0
          ? (Array.isArray(r.stockAllocation) && r.stockAllocation.length > 0 ? r.stockAllocation : [{ companyId: r.companyId, qty: coatedQty }])
          : [];
        const stockSources = (r.stockSources && r.stockSources.length > 0)
          ? r.stockSources
          : (r.companyId ? [r.companyId] : []);

        if (existingPlan) {
          rememberStockToRecompute(existingPlan);
          // Re-importing a sheet for a date matches rows: update order & coated quantities with Edit adjustment
          const oldOrder = Number(existingPlan.orderQty) || 0;
          const oldCoated = getCoatingCompletedQty(existingPlan);
          const oldStockCoated = getStockCoatedQty(existingPlan);
          const stockChange = computeDeltaStockCoatedQty(existingPlan, coatedQty);
          const oldAllocation = getStoredStockAllocation(existingPlan, oldStockCoated);
          const nextAllocation = applyDeltaToStockAllocation(
            stockAllocation,
            existingPlan,
            stockChange.delta,
            oldCoated,
            oldStockCoated
          );
          const diffOrder = orderQty - oldOrder;
          const diffCoated = coatedQty - oldCoated;

          if (existingPlan.orderQtyInitial === null || existingPlan.orderQtyInitial === undefined) {
            const activeOrderQty = (existingPlan.qtyEntries || [])
              .filter(entry => !entry.isDeleted && (entry.subType === 'order' || entry.type === 'orderQty' || (entry.type === 'edit-adjustment' && entry.subType === 'order')))
              .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
            existingPlan.orderQtyInitial = oldOrder - activeOrderQty;
          }
          existingPlan.coatedQtyInitial = oldCoated - getActiveCoatingEntryQty(existingPlan.qtyEntries);
          if (!Array.isArray(existingPlan.stockAllocationInitial) || existingPlan.stockAllocationInitial.length === 0) {
            existingPlan.stockAllocationInitial = getInitialStockAllocation(existingPlan, oldStockCoated);
          }

          if (diffOrder !== 0 || diffCoated !== 0) {
            existingPlan.qtyEntries = Array.isArray(existingPlan.qtyEntries) ? [...existingPlan.qtyEntries] : [];
            const editUser = req.user?.email || req.user?.name || 'Excel Import';

            if (diffOrder !== 0) {
              existingPlan.qtyEntries.push({
                type: 'edit-adjustment',
                subType: 'order',
                qty: diffOrder,
                at: new Date(),
                by: editUser,
                note: 'Edit adjustment',
                runningTotal: orderQty,
                isDeleted: false
              });
            }

            if (diffCoated !== 0) {
              existingPlan.qtyEntries.push({
                type: 'edit-adjustment',
                subType: 'coated',
                qty: diffCoated,
                at: new Date(),
                by: editUser,
                note: 'Edit adjustment',
                runningTotal: coatedQty,
                stockAllocation: buildStockAllocationDelta(oldAllocation, nextAllocation),
                isDeleted: false
              });
            }
          }

          existingPlan.orderQty = orderQty;
          existingPlan.bottleName = r.bottleName;
          existingPlan.plainBottleId = r.plainBottleId || null;
          existingPlan.variantId = r.variantId || undefined;
          existingPlan.variantName = r.variantName;
          existingPlan.coatedQty = coatedQty;
          existingPlan.coatingCompletedQty = coatedQty;
          existingPlan.stockCoatedQty = stockChange.newStockCoatedQty;
          existingPlan.balanceToMake = balanceToMake;
          existingPlan.plainStock = r.plainStock;
          existingPlan.dispatchPendingQty = r.dispatchPendingQty;
          existingPlan.dispatchBalance = r.dispatchPendingQty;
          existingPlan.soldQty = r.soldQty;
          existingPlan.stockAllocation = nextAllocation;
          existingPlan.stockSources = stockSources;
          existingPlan.status = (orderQty > 0 && coatedQty >= orderQty);
          existingPlan.boxQty = r.boxQty;
          existingPlan.noOfBoxes = r.noOfBoxes;
          existingPlan.remarks = r.remarks;
          existingPlan.process = r.process;
          existingPlan.appliedStockDeduction = 0;
          existingPlan.originalImportedValues = {
            orderQty,
            coatingCompletedQty: coatedQty,
            coatedQty,
            balanceToMake,
            boxQty: r.boxQty,
            noOfBoxes: r.noOfBoxes,
            dispatchPendingQty: r.dispatchPendingQty,
            dispatchBalance: r.dispatchPendingQty,
            soldQty: r.soldQty,
            plainStock: r.plainStock,
            remarks: r.remarks,
            process: r.process
          };

          await existingPlan.save();
          affectedPlans.push(existingPlan);
        } else {
          // New row to insert
          const planData = {
            planDate: new Date(r.planDate),
            bottleName: r.bottleName,
            plainBottleId: r.plainBottleId || undefined,
            variantId: r.variantId || undefined,
            variantName: r.variantName,
            coatingShade: r.coatingShade,
            colour: r.coatingShade,
            brandId: r.brandId || undefined,
            brandName: r.brandName,
            companyId: r.companyId || undefined,
            companyName: r.companyName,
            process: r.process,
            orderQty: orderQty,
            boxQty: r.boxQty,
            noOfBoxes: r.noOfBoxes,
            coatingCompletedQty: coatedQty,
            coatedQty: coatedQty,
            stockCoatedQty: coatedQty,
            balanceToMake: balanceToMake,
            dispatchPendingQty: r.dispatchPendingQty,
            dispatchBalance: r.dispatchPendingQty,
            soldQty: r.soldQty,
            plainStock: r.plainStock,
            remarks: r.remarks,
            status: (orderQty > 0 && coatedQty >= orderQty),
            appliedStockDeduction: 0,
            stockAllocation: stockAllocation,
            stockSources: stockSources,
            orderQtyInitial: orderQty,
            coatedQtyInitial: coatedQty,
            stockAllocationInitial: stockAllocation,
            qtyEntries: [],
            importGroupId: r.groupId ? `${importBatchId}-${r.groupId}` : null,
            importGroupIndex: r.groupIndex !== undefined ? r.groupIndex : null,
            importGroupSize: r.groupSize !== undefined ? r.groupSize : null,
            originalImportedValues: {
              orderQty: orderQty,
              coatingCompletedQty: coatedQty,
              coatedQty: coatedQty,
              balanceToMake: balanceToMake,
              boxQty: r.boxQty,
              noOfBoxes: r.noOfBoxes,
              dispatchPendingQty: r.dispatchPendingQty,
              dispatchBalance: r.dispatchPendingQty,
              soldQty: r.soldQty,
              plainStock: r.plainStock,
              remarks: r.remarks,
              process: r.process
            },
            isEditedAfterImport: false
          };

          if (stockWarningOverrides && stockWarningOverrides[r.excelRowNumber]) {
            planData.stockWarningAcknowledged = true;
            planData.acknowledgedAt = new Date();
            planData.stockWarningDetails = {
              orderQty: r.orderQty,
              availableStock: 0,
              overBy: 0
            };
          }

          plansToInsert.push(planData);
        }
      }

      if (plansToInsert.length > 0) {
        await assignGroupsAndSequences(plansToInsert);
        const createdPlans = await LacquerPlan.insertMany(plansToInsert);
        affectedPlans.push(...createdPlans);
      }

      // Imported Excel rows participate in live stock and Printing just like manual rows.
      for (const plan of affectedPlans) {
        await syncLacquerPlanStockDeduction(plan, getStockCoatedQty(plan), req.user?._id);
        await replayStockAllocations(
          plan.bottleName,
          plan.planDate,
          [plan.companyId, ...(plan.stockSources || [])],
          req.user?._id
        );
        await syncPrintingPlanForLacquerPlan(plan, req.user?._id, {
          skipPrintingCreation: true,
          addOrderQtyOnAdoption: true
        });
      }
      for (const stock of stockToRecompute.values()) {
        await recomputePlainStock(stock.bottleName, stock.companyId, req.user?._id);
      }

      totalImported += affectedPlans.length;
      importedResults.push({ date, imported: affectedPlans.length, skippedCompleted: validRows.length - toInsertRows.length });
    }

    res.status(200).json({
      success: true,
      data: { importedResults, totalImported, unresolvedVariants }
    });
  } catch (error) {
    console.error("COMMIT IMPORT ERROR:", error);
    require('fs').writeFileSync('commit_import_error.log', String(error.stack || error.message));
    res.status(400).json({ success: false, message: error.message });
  }
};

/**
 * Verify imported data against database
 * Compares preview values with actual database records
 */
exports.verifyImportedData = async (req, res) => {
  try {
    const { date, previewRows } = req.body;

    if (!date) {
      return res.status(400).json({
        success: false,
        message: "Date parameter required"
      });
    }

    const databaseVerification = require('../utils/databaseVerification');

    // Run verification for the specified date
    const verification = await databaseVerification.verifyImportedRecordsForDate(date, previewRows || []);

    res.status(200).json({
      success: true,
      data: verification
    });
  } catch (error) {
    console.error("VERIFICATION ERROR:", error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};


// Per-pool locks to serialize quantity updates (keyed by "companyId|plainBottleName")
// Per-pool locks to serialize quantity updates (keyed by "companyId|plainBottleName")
const poolLocks = new Map();

async function acquirePoolLock(companyId, plainBottleName) {
  const lockKey = `${companyId}|${plainBottleName}`;
  while (poolLocks.has(lockKey)) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  poolLocks.set(lockKey, true);
  return lockKey;
}

function releasePoolLock(lockKey) {
  poolLocks.delete(lockKey);
}

/**
 * POST /lacquer-plan/:id/add-order-qty
 * Add to order quantity. Increases orderQty by the added amount.
 * Stores a qtyEntries history entry.
 */
exports.addOrderQty = async (req, res) => {
  try {
    const { id } = req.params;
    const { qty, note, date } = req.body;
    const userId = req.user?.email || req.user?.name || 'unknown';

    // Validation - supports add (+) or subtract (-)
    const quantity = Number(qty);
    if (!qty || !Number.isInteger(quantity) || quantity === 0) {
      return res.status(400).json({ success: false, message: 'Qty must be a non-zero integer' });
    }

    const plan = await LacquerPlan.findById(id);
    if (!plan) {
      return res.status(404).json({ success: false, message: 'Plan not found' });
    }

    if (plan.isDeleted) {
      return res.status(400).json({ success: false, message: 'Cannot modify deleted plan' });
    }

    reconcileOrderQtyHistory(plan, { by: userId });
    if (plan.coatedQtyInitial === null || plan.coatedQtyInitial === undefined) {
      plan.coatedQtyInitial = getCoatedQty(plan) - getActiveCoatingEntryQty(plan.qtyEntries);
    }

    // Create entry
    const newOrderQty = (plan.orderQty || 0) + Number(qty);
    if (newOrderQty < 0) {
      return res.status(400).json({ success: false, message: 'Order quantity cannot reduce the total below zero' });
    }
    const entry = {
      _id: new mongoose.Types.ObjectId(),
      type: 'added',
      subType: 'order',
      qty: Number(qty),
      at: date ? new Date(date) : new Date(),
      by: userId,
      note: note || '',
      runningTotal: newOrderQty
    };

    // Update plan
    plan.orderQty = newOrderQty;
    const coatedQty = getCoatedQty(plan);
    plan.balanceToMake = calculateBalanceToMake(newOrderQty, coatedQty);

    // Update status based on completion
    const isCompleted = newOrderQty > 0 && coatedQty >= newOrderQty;
    plan.status = isCompleted;

    // Recompute boxes if applicable
    if (plan.boxQty && plan.boxQty > 0) {
      plan.noOfBoxes = Math.ceil(newOrderQty / plan.boxQty);
    }

    plan.qtyEntries = plan.qtyEntries || [];
    plan.qtyEntries.push(entry);

    plan.isEditedAfterImport = true;
    plan.lastEditedAt = new Date();

    const printingSyncResult = await savePlanWithPrintingSync(
      plan,
      req.user?._id,
      {
        syncOrderQty: false,
        skipPrintingCreation: true,
        orderQtyDeltaEntry: entry
      }
    );

    // Refresh and return
    const updated = await LacquerPlan.findById(id);
    res.status(200).json({
      success: true,
      data: (await attachLacquerBottleBreakdowns([updated]))[0],
      message: `Order quantity increased to ${newOrderQty}`,
      printingSync: printingSyncResult?.leftUnlinkedCandidateCount > 0
        ? {
          adoptedPrintingPlanId: printingSyncResult.plan._id,
          leftUnlinkedCandidateCount: printingSyncResult.leftUnlinkedCandidateCount
        }
        : undefined
    });
  } catch (error) {
    console.error('Error in addOrderQty:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /lacquer-plan/:id/preview-coated-qty
 * Compute server-side live preview for coating completed qty popup (Prompt BT)
 * Supports multi-line (per-source and per-bottle lines) and single-line mode.
 */
exports.previewCoatedQty = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      entryDate,
      lines: clientLines = [],
      singleCoatQty = '',
      singleRejectionBoxes = '',
      singleRejectionQty = '',
      requestId
    } = req.body;

    const plan = await LacquerPlan.findById(id).populate('companyId', 'name').lean();
    if (!plan || plan.isDeleted) {
      return res.status(404).json({ success: false, message: 'Plan not found' });
    }
    await resolveEffectivePlanSplits(plan);

    const companyId = (plan.companyId?._id || plan.companyId)?.toString();
    const plainBottleName = plan.plainBottle || plan.bottleName;
    const { resolveCanonicalPlainBottle } = require('../utils/lacquerGroupKey');
    const canonicalBottle = await resolveCanonicalPlainBottle(plainBottleName, companyId);

    const planSources = Array.from(new Set([
      companyId,
      ...(plan.stockSources || []).map(s => (s._id || s).toString())
    ])).filter(Boolean);

    const targetDate = entryDate ? new Date(entryDate) : (plan.planDate ? new Date(plan.planDate) : new Date());

    // Compute live remaining stock as of targetDate (including this plan's already-saved deductions)
    const { computeLivePlainStock } = require('../utils/stockRecompute');
    const stockRes = await computeLivePlainStock(
      canonicalBottle,
      planSources,
      targetDate,
      null,
      null,
      { includeNonSupplierSources: true }
    );

    const rawLines = stockRes.lines || [];
    const hasConnections = Boolean(stockRes.hasConnections);
    const isMultiLine = rawLines.length > 1;

    // Track how much has been coated per line so far
    const activeCoatedEntries = (plan.qtyEntries || []).filter(e => !e.isDeleted && e.subType === 'coated');
    const currentCoated = getCoatedQty(plan);
    const currentRejectedStockQty = getStockDeductibleRejectedQty(plan.qtyEntries, plan.boxQty);
    const orderQty = Number(plan.orderQty) || 0;

    const lineCoatedMap = new Map();
    if (Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0) {
      plan.stockAllocation.forEach(sa => {
        const sCid = (sa.companyId?._id || sa.companyId)?.toString();
        const sBid = (sa.bottleId?._id || sa.bottleId)?.toString();
        const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
        lineCoatedMap.set(key, (lineCoatedMap.get(key) || 0) + (Number(sa.qty) || 0));
        lineCoatedMap.set(sCid, (lineCoatedMap.get(sCid) || 0) + (Number(sa.qty) || 0));
      });
    } else {
      activeCoatedEntries.forEach(entry => {
        if (entry.stockAllocation && Array.isArray(entry.stockAllocation) && entry.stockAllocation.length > 0) {
          entry.stockAllocation.forEach(sa => {
            const sCid = (sa.companyId?._id || sa.companyId)?.toString();
            const sBid = (sa.bottleId?._id || sa.bottleId)?.toString();
            const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
            lineCoatedMap.set(key, (lineCoatedMap.get(key) || 0) + (Number(sa.qty) || 0));
            lineCoatedMap.set(sCid, (lineCoatedMap.get(sCid) || 0) + (Number(sa.qty) || 0));
          });
        } else {
          const sCid = (entry.companyId?._id || entry.companyId || companyId)?.toString();
          const sBid = (entry.bottleId?._id || entry.bottleId)?.toString();
          const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
          lineCoatedMap.set(key, (lineCoatedMap.get(key) || 0) + (Number(entry.qty) || 0));
          lineCoatedMap.set(sCid, (lineCoatedMap.get(sCid) || 0) + (Number(entry.qty) || 0));
        }
      });
    }

    let linesData = [];
    let generalError = '';

    if (isMultiLine) {
      for (const line of rawLines) {
        const cLine = (clientLines || []).find(cl => cl.key === line.key) || {};
        const coatedSoFar = lineCoatedMap.get(line.key) ?? (lineCoatedMap.size === 0 && line.isDefault ? currentCoated : 0);
        const defaultChecked = coatedSoFar > 0 ||
          Boolean(line.isDefault) ||
          planSources.includes(String(line.companyId)) ||
          (line.companyId === companyId && Number(line.available) > 0);
        const checked = cLine.checked !== undefined ? Boolean(cLine.checked) : defaultChecked;
        const coatQty = cLine.coatQty !== undefined && cLine.coatQty !== '' ? Number(cLine.coatQty) : 0;
        const coatQtyRaw = cLine.coatQty !== undefined ? String(cLine.coatQty) : '';
        const rejectionBoxes = cLine.rejectionBoxes !== undefined && cLine.rejectionBoxes !== '' ? Number(cLine.rejectionBoxes) : 0;
        const rejectionBoxesRaw = cLine.rejectionBoxes !== undefined ? String(cLine.rejectionBoxes) : '';
        const rejectionLooseQty = cLine.rejectionLooseQty !== undefined && cLine.rejectionLooseQty !== '' ? Number(cLine.rejectionLooseQty) : 0;
        const rejectionLooseQtyRaw = cLine.rejectionLooseQty !== undefined ? String(cLine.rejectionLooseQty) : '';

        let bpb = Number(line.bottlePerBox) || 0;
        let hasMaster = Boolean(bpb > 0);
        let masterMessage = '';
        if (!hasMaster) {
          masterMessage = `Missing Bottle Per Box master for ${line.bottleName || line.label}`;
        }

        const rejectionTotal = (hasMaster && rejectionBoxes > 0 ? rejectionBoxes * bpb : 0) + rejectionLooseQty;
        const lineAvailable = Number(line.available) || 0;

        let lineError = '';
        if (checked) {
          if (!hasMaster && (coatQty !== 0 || rejectionTotal > 0)) {
            lineError = masterMessage;
          } else if (coatQty < 0) {
            if (rejectionTotal > 0 || rejectionBoxes > 0 || rejectionLooseQty > 0) {
              lineError = 'Rejection Qty cannot be added when subtracting quantity.';
            } else if (Math.abs(coatQty) > coatedSoFar) {
              lineError = `Cannot subtract ${Math.abs(coatQty)} from ${line.label}. Only ${coatedSoFar} previously coated on this line.`;
            }
          } else if (!stockRes?.isPriorToOpening && (coatQty > 0 || rejectionTotal > 0)) {
            if (coatQty + rejectionTotal > lineAvailable) {
              lineError = `Quantity (${coatQty + rejectionTotal}) exceeds available stock for ${line.label} (${Math.max(0, lineAvailable)}).`;
            }
          }
        }

        const afterStock = checked
          ? (lineAvailable - coatQty - rejectionTotal)
          : lineAvailable;

        let afterStockFormula = '';
        if (checked) {
          afterStockFormula = `${line.label}: ${lineAvailable} − ${coatQty} − ${rejectionTotal} rejected = ${afterStock}`;
        } else {
          afterStockFormula = `${line.label}: ${lineAvailable} − 0 − 0 rejected = ${lineAvailable}`;
        }

        linesData.push({
          key: line.key,
          companyId: line.companyId,
          companyName: line.companyName,
          bottleId: line.bottleId,
          bottleName: line.bottleName,
          label: line.label,
          available: lineAvailable,
          bottlePerBox: bpb || null,
          hasMaster,
          masterMessage,
          isDefault: Boolean(line.isDefault),
          checked,
          coatQty: coatQtyRaw,
          rejectionBoxes: rejectionBoxesRaw,
          rejectionLooseQty: rejectionLooseQtyRaw,
          rejectionTotal,
          coatedSoFar,
          lineError,
          afterStock,
          afterStockFormula
        });
      }
    } else {
      const line0 = rawLines[0] || {};
      const boxSize = Number(plan.boxQty) || Number(line0.bottlePerBox) || 0;
      const bpb = boxSize;
      const hasMaster = bpb > 0;
      const lineAvailable = Number(stockRes.available ?? plan.plainStock ?? 0);

      const coatQty = singleCoatQty !== '' ? Number(singleCoatQty) : 0;
      const rejectionBoxes = singleRejectionBoxes !== '' ? Number(singleRejectionBoxes) : 0;
      const rejectionLooseQty = singleRejectionQty !== '' ? Number(singleRejectionQty) : 0;
      const rejectionTotal = (boxSize > 0 ? rejectionBoxes * boxSize : 0) + rejectionLooseQty;

      let lineError = '';
      if (coatQty < 0 && rejectionTotal > 0) {
        lineError = 'Rejection Qty cannot be added when subtracting quantity.';
      } else if (coatQty < 0 && Math.abs(coatQty) > currentCoated) {
        lineError = 'Coating quantity cannot reduce the total below zero.';
      } else if (!stockRes?.isPriorToOpening && (coatQty > 0 || rejectionTotal > 0) && coatQty + rejectionTotal > lineAvailable) {
        lineError = `Cannot exceed available plain stock. Maximum additional quantity: ${Math.max(0, lineAvailable)}.`;
      }

      const afterStock = coatQty < 0 ? lineAvailable + Math.abs(coatQty) : lineAvailable - coatQty - rejectionTotal;
      const afterStockFormula = coatQty < 0
        ? `${plan.bottleName}: ${lineAvailable} + ${Math.abs(coatQty)} − 0 rejected = ${afterStock}`
        : `${plan.bottleName}: ${lineAvailable} − ${coatQty} − ${rejectionTotal} rejected = ${afterStock}`;

      linesData.push({
        key: 'single',
        companyId,
        companyName: plan.companyId?.name || 'Company',
        bottleId: plan.bottleId || null,
        bottleName: plan.bottleName,
        label: plan.bottleName,
        available: lineAvailable,
        bottlePerBox: bpb || null,
        hasMaster,
        masterMessage: hasMaster ? '' : 'Missing Bottle Per Box master',
        isDefault: true,
        checked: true,
        coatQty: singleCoatQty,
        rejectionBoxes: singleRejectionBoxes,
        rejectionLooseQty: singleRejectionQty,
        rejectionTotal,
        coatedSoFar: currentCoated,
        lineError,
        afterStock,
        afterStockFormula
      });
    }

    const activeLines = linesData.filter(l => l.checked);
    const availablePlainStock = isMultiLine
      ? activeLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0)
      : (linesData[0]?.available ?? 0);
    const totalCoatedNow = activeLines.reduce((sum, l) => sum + (Number(l.coatQty) || 0), 0);
    const totalRejected = activeLines.reduce((sum, l) => sum + (Number(l.rejectionTotal) || 0), 0);
    const newTotalCoated = currentCoated + totalCoatedNow;
    const balanceToMake = calculateBalanceToMake(orderQty, newTotalCoated);

    if (newTotalCoated < 0) {
      generalError = 'Coating quantity cannot reduce the total below zero.';
    }

    const firstLineError = activeLines.find(l => l.lineError)?.lineError;
    if (firstLineError && !generalError) {
      generalError = firstLineError;
    }

    const openingPoolStock = availablePlainStock + currentCoated + currentRejectedStockQty;
    const totalRejectedAll = currentRejectedStockQty + totalRejected;
    const newPoolStock = isMultiLine
      ? linesData.reduce((sum, l) => sum + (Number(l.afterStock) || 0), 0)
      : (linesData[0]?.afterStock ?? 0);

    let rejectedSummaryText = '';
    if (isMultiLine) {
      rejectedSummaryText = `Rejected total = ${totalRejected}`;
    } else {
      const bpb = linesData[0]?.bottlePerBox || Number(plan.boxQty) || 0;
      const rBoxes = linesData[0]?.rejectionBoxes || 0;
      const rLoose = linesData[0]?.rejectionLooseQty || 0;
      rejectedSummaryText = `Rejected total = ${rBoxes} × ${bpb} + ${rLoose} = ${totalRejected}`;
    }

    const newTotalText = totalCoatedNow < 0
      ? `New total = ${currentCoated} − ${Math.abs(totalCoatedNow)} = ${newTotalCoated}`
      : `New total = ${currentCoated} + ${totalCoatedNow} = ${newTotalCoated}`;
    const balanceText = `Balance to make = ${orderQty} − ${newTotalCoated} = ${balanceToMake}`;
    const plainStockSummaryText = isMultiLine
      ? `Plain Stock = ${newPoolStock}`
      : (totalCoatedNow < 0
        ? `Plain Stock = ${availablePlainStock} + ${Math.abs(totalCoatedNow)} = ${newPoolStock}`
        : `Plain Stock = ${availablePlainStock} − ${totalCoatedNow} − ${totalRejected} rejected = ${newPoolStock}`);
    const lineStockLines = activeLines.map(l => l.afterStockFormula);

    const hasInput = isMultiLine
      ? activeLines.some(l => (Number(l.coatQty) !== 0 || Number(l.rejectionTotal) > 0))
      : (Number(singleCoatQty) !== 0 || Number(singleRejectionBoxes) > 0 || Number(singleRejectionQty) > 0);

    const canSave = !generalError && hasInput;

    res.status(200).json({
      success: true,
      requestId,
      data: {
        isMultiLine,
        lines: linesData,
        availablePlainStock,
        totalCoatedNow,
        totalRejected,
        currentCoated,
        newTotalCoated,
        orderQty,
        balanceToMake,
        openingPoolStock,
        newPoolStock,
        rejectedSummaryText,
        newTotalText,
        balanceText,
        plainStockSummaryText,
        lineStockLines,
        error: generalError,
        canSave
      }
    });
  } catch (error) {
    console.error('Error in previewCoatedQty:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /lacquer-plan/:id/add-coated-qty
 * Add to coating completed quantity.
 * Supports multi-line (lines array) and single-line payload.
 */
exports.addCoatedQty = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      lines: clientLines,
      qty,
      rejectionQty = 0,
      rejectionBoxes = 0,
      rejectionLooseQty,
      note,
      date,
      bottleId,
      bottleName
    } = req.body;
    const userId = req.user?.email || req.user?.name || 'unknown';

    const plan = await LacquerPlan.findById(id);
    if (!plan) {
      return res.status(404).json({ success: false, message: 'Plan not found' });
    }
    if (plan.isDeleted) {
      return res.status(400).json({ success: false, message: 'Cannot modify deleted plan' });
    }

    const isMultiLineRequest = Array.isArray(clientLines) && clientLines.length > 0;

    let quantity = 0;
    let rejectedQuantity = 0;
    let rejectedBoxCount = 0;
    let rawRejectedLooseBottleCount = null;
    let boxSize = Number(plan.boxQty) || 0;
    let rejectedLooseBottleCount = 0;

    if (!isMultiLineRequest) {
      quantity = Number(qty);
      rejectedQuantity = Number(rejectionQty);
      rejectedBoxCount = Number(rejectionBoxes);
      rawRejectedLooseBottleCount = rejectionLooseQty === undefined ? null : Number(rejectionLooseQty);
      if (qty === undefined || qty === null || !Number.isInteger(quantity) || (quantity === 0 && rejectedQuantity <= 0)) {
        return res.status(400).json({ success: false, message: 'Enter a non-zero coating quantity or rejection quantity' });
      }
      if (!Number.isInteger(rejectedQuantity) || rejectedQuantity < 0 ||
        !Number.isInteger(rejectedBoxCount) || rejectedBoxCount < 0 ||
        (rawRejectedLooseBottleCount !== null && (!Number.isInteger(rawRejectedLooseBottleCount) || rawRejectedLooseBottleCount < 0))) {
        return res.status(400).json({ success: false, message: 'Rejection Qty must be a non-negative whole quantity and cannot be added when subtracting.' });
      }
      if (quantity < 0 && (rejectedQuantity > 0 || rejectedBoxCount > 0 || (rawRejectedLooseBottleCount || 0) > 0)) {
        return res.status(400).json({ success: false, message: 'Rejection Qty cannot be added when subtracting quantity.' });
      }
      rejectedLooseBottleCount = rawRejectedLooseBottleCount === null
        ? rejectedQuantity - rejectedBoxCount * boxSize
        : rawRejectedLooseBottleCount;
      if (rejectedLooseBottleCount < 0 || !Number.isInteger(rejectedLooseBottleCount) ||
        (rejectedBoxCount > 0 && boxSize <= 0) ||
        rejectedBoxCount * boxSize + rejectedLooseBottleCount !== rejectedQuantity) {
        return res.status(400).json({ success: false, message: 'Rejection boxes and loose bottles do not match the rejection quantity.' });
      }
    } else {
      const usedLines = clientLines.filter(l => Number(l.qty) !== 0 || Number(l.rejectionBoxes) > 0 || Number(l.rejectionLooseQty) > 0);
      if (usedLines.length === 0) {
        return res.status(400).json({ success: false, message: 'Enter a non-zero whole coating quantity or valid rejection quantity for at least one line.' });
      }
      for (const l of usedLines) {
        const lQty = Number(l.qty) || 0;
        const lBoxes = Number(l.rejectionBoxes) || 0;
        const lLoose = Number(l.rejectionLooseQty) || 0;
        if (!Number.isInteger(lQty) || !Number.isInteger(lBoxes) || lBoxes < 0 || !Number.isInteger(lLoose) || lLoose < 0) {
          return res.status(400).json({ success: false, message: `Invalid quantities entered for line ${l.label || l.bottleName || ''}.` });
        }
        if (lQty < 0 && (lBoxes > 0 || lLoose > 0)) {
          return res.status(400).json({ success: false, message: 'Rejection Qty cannot be added when subtracting quantity.' });
        }
      }
    }

    // Acquire pool lock
    const plainBottleName = plan.bottleName;
    const companyId = plan.companyId?.toString();
    const lockKey = await acquirePoolLock(companyId, plainBottleName);

    try {
      // Re-fetch after lock to get latest state
      const freshPlan = await LacquerPlan.findById(id);
      const { resolveBottlePerBoxDoc, getPoolBottles, computeLivePlainStock } = require('../utils/stockRecompute');

      if (isMultiLineRequest) {
        const { resolveCanonicalPlainBottle } = require('../utils/lacquerGroupKey');
        const canonicalBottle = await resolveCanonicalPlainBottle(plainBottleName, companyId);
        const planSources = Array.from(new Set([
          companyId,
          ...(freshPlan.stockSources || []).map(s => (s._id || s).toString())
        ])).filter(Boolean);

        const entryDateObj = date ? new Date(date) : (freshPlan.planDate ? new Date(freshPlan.planDate) : new Date());

        const stockRes = await computeLivePlainStock(
          canonicalBottle,
          planSources,
          entryDateObj,
          null,
          null,
          { includeNonSupplierSources: true }
        );

        const linesMap = new Map((stockRes.lines || []).map(l => [l.key, l]));
        const currentCoatedQty = getCoatedQty(freshPlan);
        const previousRawCoatedQty = getCoatingCompletedQty(freshPlan);
        const previousStockCoatedQty = getStockCoatedQty(freshPlan);

        // Calculate lineCoatedMap for subtraction limit check
        const activeCoatedEntries = (freshPlan.qtyEntries || []).filter(e => !e.isDeleted && e.subType === 'coated');
        const lineCoatedMap = new Map();
        const currentStockAllocation = getStoredStockAllocation(freshPlan, previousStockCoatedQty);
        if (currentStockAllocation.length > 0) {
          currentStockAllocation.forEach(sa => {
            const sCid = (sa.companyId?._id || sa.companyId)?.toString();
            const sBid = (sa.bottleId?._id || sa.bottleId)?.toString();
            const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
            lineCoatedMap.set(key, (lineCoatedMap.get(key) || 0) + (Number(sa.qty) || 0));
            lineCoatedMap.set(sCid, (lineCoatedMap.get(sCid) || 0) + (Number(sa.qty) || 0));
          });
        } else {
          activeCoatedEntries.forEach(entry => {
            if (entry.stockAllocation && Array.isArray(entry.stockAllocation) && entry.stockAllocation.length > 0) {
              entry.stockAllocation.forEach(sa => {
                const sCid = (sa.companyId?._id || sa.companyId)?.toString();
                const sBid = (sa.bottleId?._id || sa.bottleId)?.toString();
                const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
                lineCoatedMap.set(key, (lineCoatedMap.get(key) || 0) + (Number(sa.qty) || 0));
                lineCoatedMap.set(sCid, (lineCoatedMap.get(sCid) || 0) + (Number(sa.qty) || 0));
              });
            } else {
              const sCid = (entry.companyId?._id || entry.companyId || companyId)?.toString();
              const sBid = (entry.bottleId?._id || entry.bottleId)?.toString();
              const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
              lineCoatedMap.set(key, (lineCoatedMap.get(key) || 0) + (Number(entry.qty) || 0));
              lineCoatedMap.set(sCid, (lineCoatedMap.get(sCid) || 0) + (Number(entry.qty) || 0));
            }
          });
        }

        const usedLines = clientLines.filter(l => Number(l.qty) !== 0 || Number(l.rejectionBoxes) > 0 || Number(l.rejectionLooseQty) > 0);
        const preparedLines = [];

        for (const l of usedLines) {
          const lQty = Number(l.qty) || 0;
          const lBoxes = Number(l.rejectionBoxes) || 0;
          const lLoose = Number(l.rejectionLooseQty) || 0;

          let targetDoc = null;
          if (l.bottleId) {
            targetDoc = await resolveBottlePerBoxDoc(l.bottleId);
          } else if (l.bottleName) {
            targetDoc = await resolveBottlePerBoxDoc(l.bottleName);
          } else {
            targetDoc = await resolveBottlePerBoxDoc(plainBottleName);
          }
          if (!targetDoc) {
            releasePoolLock(lockKey);
            return res.status(400).json({ success: false, message: `Bottle could not be resolved for line ${l.label || l.bottleName}.` });
          }
          const bpb = Number(targetDoc.bottlePerBox) || Number(l.bottlePerBox) || 0;
          if (!bpb || bpb <= 0) {
            releasePoolLock(lockKey);
            return res.status(400).json({
              success: false,
              message: `Bottle Per Box is missing for "${targetDoc.plainBottleName || targetDoc.bottleName}". Please set Bottle Per Box in master before adding entries.`
            });
          }

          const lRejectionQty = lBoxes * bpb + lLoose;
          const lineKey = l.key || (l.bottleId ? `${l.companyId}_${l.bottleId}` : `${l.companyId}_single`);
          const liveLine = linesMap.get(lineKey) || (stockRes.lines || []).find(x => x.companyId === l.companyId && (!l.bottleId || x.bottleId === l.bottleId));
          const lineAvailable = liveLine ? Number(liveLine.available) || 0 : (Number(stockRes.available) || 0);

          if (lQty < 0) {
            const coatedSoFar = lineCoatedMap.get(lineKey) ?? (lineCoatedMap.get(l.companyId) ?? (liveLine?.isDefault ? currentCoatedQty : 0));
            if (Math.abs(lQty) > coatedSoFar) {
              releasePoolLock(lockKey);
              return res.status(400).json({
                success: false,
                message: `Cannot subtract ${Math.abs(lQty)} from ${l.label || l.bottleName}. Only ${coatedSoFar} previously coated on this line.`
              });
            }
          } else if (!stockRes?.isPriorToOpening && (lQty > 0 || lRejectionQty > 0)) {
            if (lQty + lRejectionQty > lineAvailable) {
              releasePoolLock(lockKey);
              return res.status(400).json({
                success: false,
                message: `Cannot exceed available stock for ${l.label || l.bottleName}. Available: ${Math.max(0, lineAvailable)}, requested: ${lQty + lRejectionQty}.`
              });
            }
          }

          preparedLines.push({
            ...l,
            qty: lQty,
            rejectionBoxes: lBoxes,
            rejectionLooseQty: lLoose,
            rejectionQty: lRejectionQty,
            targetBottleDoc: targetDoc,
            bpb
          });
        }

        const totalAddedCoated = preparedLines.reduce((sum, l) => sum + l.qty, 0);
        const newCoatedQty = currentCoatedQty + totalAddedCoated;
        if (newCoatedQty < 0) {
          releasePoolLock(lockKey);
          return res.status(400).json({ success: false, message: 'Coating quantity cannot reduce the total below zero.' });
        }
        const stockChange = computeDeltaStockCoatedQty(freshPlan, newCoatedQty);
        const manualStockSnapshots = await require("./printingPlan.controller")
          .captureManualCoatedStockBeforeLacquerChange(freshPlan);

        if (freshPlan.orderQtyInitial === null || freshPlan.orderQtyInitial === undefined) {
          const activeOrderQty = (freshPlan.qtyEntries || [])
            .filter(entry => !entry.isDeleted && (entry.subType === 'order' || entry.type === 'orderQty' || (entry.type === 'edit-adjustment' && entry.subType === 'order')))
            .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
          freshPlan.orderQtyInitial = (Number(freshPlan.orderQty) || 0) - activeOrderQty;
        }
        freshPlan.coatedQtyInitial = currentCoatedQty - getActiveCoatingEntryQty(freshPlan.qtyEntries);
        if (freshPlan.stockAllocationInitial === null || freshPlan.stockAllocationInitial === undefined || freshPlan.stockAllocationInitial.length === 0) {
          freshPlan.stockAllocationInitial = getInitialStockAllocation(freshPlan, previousStockCoatedQty);
        }

        let runningCoatedAcc = currentCoatedQty;
        for (const l of preparedLines) {
          runningCoatedAcc += l.qty;
          const entry = {
            type: 'added',
            subType: 'coated',
            qty: l.qty,
            rejectionQty: l.rejectionQty,
            rejectionBoxes: l.rejectionBoxes,
            rejectionLooseQty: l.rejectionLooseQty,
            at: entryDateObj,
            by: userId,
            note: note || '',
            runningTotal: runningCoatedAcc,
            stockAllocation: [{
              companyId: new mongoose.Types.ObjectId(l.companyId),
              bottleId: l.targetBottleDoc._id,
              bottleName: l.targetBottleDoc.plainBottleName || l.targetBottleDoc.bottleName,
              qty: l.qty
            }],
            companyId: new mongoose.Types.ObjectId(l.companyId),
            bottleId: l.targetBottleDoc._id,
            bottleName: l.targetBottleDoc.plainBottleName || l.targetBottleDoc.bottleName,
            bottlePerBox: l.bpb,
            isDeleted: false
          };
          freshPlan.qtyEntries = freshPlan.qtyEntries || [];
          freshPlan.qtyEntries.push(entry);
        }

        freshPlan.coatingCompletedQty = newCoatedQty;
        freshPlan.coatedQty = newCoatedQty;
        freshPlan.stockCoatedQty = stockChange.newStockCoatedQty;
        freshPlan.balanceToMake = calculateBalanceToMake(freshPlan.orderQty, newCoatedQty);
        const isCompleted = (freshPlan.orderQty || 0) > 0 && newCoatedQty >= (freshPlan.orderQty || 0);
        freshPlan.status = isCompleted;

        // Ensure stockSources contains all companyIds
        const existingSources = new Set((freshPlan.stockSources || []).map(s => (s._id || s).toString()));
        preparedLines.forEach(l => {
          if (l.companyId && !existingSources.has(l.companyId.toString())) {
            freshPlan.stockSources.push(new mongoose.Types.ObjectId(l.companyId));
            existingSources.add(l.companyId.toString());
          }
        });

        // Derive splits, bottlePerBoxLines, and readyBoxesLines using the single model
        await resolveEffectivePlanSplits(freshPlan);
        freshPlan.stockAllocation = applyDeltaToStockAllocation(
          freshPlan.stockAllocation,
          freshPlan,
          stockChange.delta,
          previousRawCoatedQty,
          previousStockCoatedQty
        );
        await resolveEffectivePlanSplits(freshPlan);

        freshPlan.isEditedAfterImport = true;
        freshPlan.lastEditedAt = new Date();

        const printingSyncResult = await savePlanWithPrintingSync(
          freshPlan,
          req.user?._id,
          { syncOrderQty: false }
        );
        await propagateLacquerChainUpdates(freshPlan);
        await require("./printingPlan.controller").reconcileManualCoatedStockAfterLacquerChange(
          manualStockSnapshots,
          stockChange.delta
        );

        await replayStockAllocations(
          plainBottleName,
          freshPlan.planDate,
          [freshPlan.companyId, ...(freshPlan.stockSources || [])],
          req.user?._id
        );
        await recomputePlainStock(plainBottleName, companyId, req.user?._id);
        await syncSameDayPlansPlainStock(plainBottleName, companyId, freshPlan.planDate, req.user?._id);

        releasePoolLock(lockKey);

        const updated = await LacquerPlan.findById(id);
        return res.status(200).json({
          success: true,
          data: (await attachLacquerBottleBreakdowns([updated]))[0],
          message: `Coating quantity updated to ${newCoatedQty}`,
          printingSync: printingSyncResult?.leftUnlinkedCandidateCount > 0
            ? {
              adoptedPrintingPlanId: printingSyncResult.plan._id,
              leftUnlinkedCandidateCount: printingSyncResult.leftUnlinkedCandidateCount
            }
            : undefined
        });
      }
      let targetBottleDoc = null;
      if (bottleId) {
        targetBottleDoc = await resolveBottlePerBoxDoc(bottleId);
      } else if (bottleName) {
        targetBottleDoc = await resolveBottlePerBoxDoc(bottleName);
      } else {
        targetBottleDoc = await resolveBottlePerBoxDoc(plainBottleName);
      }

      if (!targetBottleDoc) {
        releasePoolLock(lockKey);
        return res.status(400).json({ success: false, message: 'Target bottle could not be resolved in master.' });
      }

      const targetBottlePerBox = Number(targetBottleDoc.bottlePerBox) || 0;
      if (!targetBottlePerBox || targetBottlePerBox <= 0) {
        releasePoolLock(lockKey);
        return res.status(400).json({
          success: false,
          message: `Bottle Per Box is missing for "${targetBottleDoc.plainBottleName || targetBottleDoc.bottleName}". Please set Bottle Per Box in master before adding entries.`
        });
      }

      const currentCoatedQty = getCoatedQty(freshPlan);
      const previousRawCoatedQty = getCoatingCompletedQty(freshPlan);
      const previousStockCoatedQty = getStockCoatedQty(freshPlan);
      const newCoatedQty = currentCoatedQty + quantity;
      if (newCoatedQty < 0) {
        releasePoolLock(lockKey);
        return res.status(400).json({
          success: false,
          message: 'Coating quantity cannot reduce the total below zero.'
        });
      }
      const stockChange = computeDeltaStockCoatedQty(freshPlan, newCoatedQty);
      const manualStockSnapshots = await require("./printingPlan.controller")
        .captureManualCoatedStockBeforeLacquerChange(freshPlan);

      const alreadySent = Number(freshPlan.sentToReadyQty || 0);
      if (newCoatedQty < alreadySent) {
        releasePoolLock(lockKey);
        return res.status(400).json({
          success: false,
          message: `${alreadySent} already sent to Ready To Dispatch`
        });
      }

      const planSources = (freshPlan.stockSources && freshPlan.stockSources.length > 0)
        ? freshPlan.stockSources.map(s => (s._id || s).toString())
        : [companyId];
      const canonicalBottle = await resolveCanonicalPlainBottle(plainBottleName, companyId);
      const stockRes = await computeLivePlainStock(
        canonicalBottle,
        planSources,
        freshPlan.planDate,
        id
      );
      const availableForThisPlan = Number(stockRes.available) || 0;

      const newRejectedStockQty = getStockDeductibleRejectedQty(freshPlan.qtyEntries, freshPlan.boxQty) + rejectedQuantity;
      if (!stockRes?.isPriorToOpening && (quantity > 0 || rejectedQuantity > 0) && stockChange.newStockCoatedQty + newRejectedStockQty > availableForThisPlan) {
        releasePoolLock(lockKey);
        const displayAvail = Math.max(0, availableForThisPlan);
        return res.status(400).json({
          success: false,
          message: `Cannot exceed available stock. Available for this pool: ${displayAvail}`,
          availableQuantity: displayAvail
        });
      }

      if (freshPlan.orderQtyInitial === null || freshPlan.orderQtyInitial === undefined) {
        const activeOrderQty = (freshPlan.qtyEntries || [])
          .filter(entry => !entry.isDeleted && (entry.subType === 'order' || entry.type === 'orderQty' || (entry.type === 'edit-adjustment' && entry.subType === 'order')))
          .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
        freshPlan.orderQtyInitial = (Number(freshPlan.orderQty) || 0) - activeOrderQty;
      }
      freshPlan.coatedQtyInitial = currentCoatedQty - getActiveCoatingEntryQty(freshPlan.qtyEntries);

      // Determine entry stockAllocation
      let entryAllocation = [];
      const userSplit = req.body.stockAllocation;

      if (quantity > 0 && planSources.length > 1) {
        if (!userSplit || !Array.isArray(userSplit) || userSplit.length === 0) {
          releasePoolLock(lockKey);
          return res.status(400).json({
            success: false,
            message: 'A stock split is required when multiple stock sources are selected.'
          });
        }

        const canonicalBottle = await resolveCanonicalPlainBottle(plainBottleName, companyId);
        const stockRes = await computeLivePlainStock(canonicalBottle, planSources, freshPlan.planDate, id);
        const availMap = new Map();
        (stockRes.sources || []).forEach(s => {
          availMap.set(s.companyId?.toString(), Number(s.available) || 0);
        });

        let splitSum = 0;
        for (const a of userSplit) {
          const aCid = (a.companyId?._id || a.companyId)?.toString();
          const aQty = Number(a.qty);
          if (isNaN(aQty) || !Number.isInteger(aQty) || aQty < 0) {
            releasePoolLock(lockKey);
            return res.status(400).json({ success: false, message: 'Split quantities must be non-negative integers.' });
          }
          if (!planSources.includes(aCid)) {
            releasePoolLock(lockKey);
            return res.status(400).json({ success: false, message: 'Company in split is not one of the plan sources.' });
          }
          const maxAvail = availMap.get(aCid) || 0;
          if (!stockRes?.isPriorToOpening && quantity > 0 && aQty > maxAvail) {
            releasePoolLock(lockKey);
            return res.status(400).json({
              success: false,
              message: `Only ${Math.max(0, maxAvail)} bottles available from this source (requested ${aQty})`
            });
          }
          splitSum += aQty;
          entryAllocation.push({ companyId: new mongoose.Types.ObjectId(aCid), qty: aQty });
        }

        if (splitSum !== quantity) {
          releasePoolLock(lockKey);
          return res.status(400).json({
            success: false,
            message: `Split must add up to ${quantity} (now ${splitSum})`
          });
        }

        if (rejectedQuantity > 0) {
          let rejectionRemaining = rejectedQuantity;
          const positiveAllocations = entryAllocation.filter(allocation => allocation.qty > 0);
          for (let index = 0; index < positiveAllocations.length; index += 1) {
            const allocation = positiveAllocations[index];
            const sourceId = allocation.companyId.toString();
            const rejectionPart = index === positiveAllocations.length - 1
              ? rejectionRemaining
              : Math.floor(rejectedQuantity * allocation.qty / splitSum);
            rejectionRemaining -= rejectionPart;
            const sourceAvailable = availMap.get(sourceId) || 0;
            if (!stockRes?.isPriorToOpening && allocation.qty + rejectionPart > sourceAvailable) {
              releasePoolLock(lockKey);
              return res.status(400).json({
                success: false,
                message: `Only ${Math.max(0, sourceAvailable)} bottles available from this source, including rejected quantity.`
              });
            }
          }
        }
      } else if (quantity > 0) {
        const soleSource = planSources[0] || companyId;
        entryAllocation = [{ companyId: new mongoose.Types.ObjectId(soleSource), qty: quantity }];
      } else {
        const currentAllocationMap = new Map();
        getStoredStockAllocation(freshPlan, previousStockCoatedQty).forEach(allocation => {
          const sourceId = (allocation.companyId?._id || allocation.companyId)?.toString();
          if (sourceId) currentAllocationMap.set(sourceId, (currentAllocationMap.get(sourceId) || 0) + (Number(allocation.qty) || 0));
        });
        if (currentAllocationMap.size === 0 && currentCoatedQty > 0) {
          currentAllocationMap.set(planSources[0] || companyId, currentCoatedQty);
        }
        const totalAllocated = Array.from(currentAllocationMap.values()).reduce((sum, allocated) => sum + allocated, 0);
        if (totalAllocated < currentCoatedQty) {
          const fallbackSource = planSources[0] || companyId;
          currentAllocationMap.set(fallbackSource, (currentAllocationMap.get(fallbackSource) || 0) + currentCoatedQty - totalAllocated);
        }
        let remainingToRemove = Math.abs(quantity);
        const reverseSourceIds = [...planSources].reverse();
        for (const sourceId of currentAllocationMap.keys()) {
          if (!reverseSourceIds.includes(sourceId)) reverseSourceIds.push(sourceId);
        }
        for (const sourceId of reverseSourceIds) {
          const allocated = Math.max(0, currentAllocationMap.get(sourceId) || 0);
          const removal = Math.min(remainingToRemove, allocated);
          if (removal > 0) {
            entryAllocation.push({ companyId: new mongoose.Types.ObjectId(sourceId), qty: -removal });
            remainingToRemove -= removal;
          }
          if (remainingToRemove === 0) break;
        }
        if (remainingToRemove > 0) {
          releasePoolLock(lockKey);
          return res.status(400).json({
            success: false,
            message: 'Unable to subtract coating quantity because the current stock allocation history is inconsistent.'
          });
        }
      }

      if (freshPlan.stockAllocationInitial === null || freshPlan.stockAllocationInitial === undefined || freshPlan.stockAllocationInitial.length === 0) {
        freshPlan.stockAllocationInitial = getInitialStockAllocation(freshPlan, previousStockCoatedQty);
      }

      // Create entry with optional date
      const entry = {
        type: 'added',
        subType: 'coated',
        qty: quantity,
        rejectionQty: rejectedQuantity,
        rejectionBoxes: rejectedBoxCount,
        rejectionLooseQty: rejectedLooseBottleCount,
        at: date ? new Date(date) : new Date(),
        by: userId,
        note: note || '',
        runningTotal: newCoatedQty,
        stockAllocation: entryAllocation.map(a => ({
          companyId: a.companyId,
          bottleId: targetBottleDoc._id,
          qty: a.qty
        })),
        bottleId: targetBottleDoc._id,
        bottleName: targetBottleDoc.plainBottleName || targetBottleDoc.bottleName,
        bottlePerBox: targetBottlePerBox,
        isDeleted: false
      };

      // Update plan
      freshPlan.coatingCompletedQty = newCoatedQty;
      freshPlan.coatedQty = newCoatedQty; // Keep both in sync
      freshPlan.stockCoatedQty = stockChange.newStockCoatedQty;
      freshPlan.balanceToMake = calculateBalanceToMake(freshPlan.orderQty, newCoatedQty);

      // Update status based on completion
      const isCompleted = (freshPlan.orderQty || 0) > 0 && newCoatedQty >= (freshPlan.orderQty || 0);
      freshPlan.status = isCompleted;

      freshPlan.qtyEntries = freshPlan.qtyEntries || [];
      freshPlan.qtyEntries.push(entry);
      // Derive splits, bottlePerBoxLines, and readyBoxesLines using the single model
      await resolveEffectivePlanSplits(freshPlan);
      freshPlan.stockAllocation = applyDeltaToStockAllocation(
        freshPlan.stockAllocation,
        freshPlan,
        stockChange.delta,
        previousRawCoatedQty,
        previousStockCoatedQty
      );
      await resolveEffectivePlanSplits(freshPlan);

      freshPlan.isEditedAfterImport = true;
      freshPlan.lastEditedAt = new Date();

      const printingSyncResult = await savePlanWithPrintingSync(
        freshPlan,
        req.user?._id,
        { syncOrderQty: false }
      );
      await propagateLacquerChainUpdates(freshPlan);
      await require("./printingPlan.controller").reconcileManualCoatedStockAfterLacquerChange(
        manualStockSnapshots,
        stockChange.delta
      );

      // Replay allocations and stock deduction
      await replayStockAllocations(
        plainBottleName,
        freshPlan.planDate,
        [freshPlan.companyId, ...(freshPlan.stockSources || [])],
        req.user?._id
      );
      await recomputePlainStock(plainBottleName, companyId, req.user?._id);
      await syncSameDayPlansPlainStock(plainBottleName, companyId, freshPlan.planDate, req.user?._id);

      releasePoolLock(lockKey);

      // Refresh and return
      const updated = await LacquerPlan.findById(id);
      res.status(200).json({
        success: true,
        data: (await attachLacquerBottleBreakdowns([updated]))[0],
        message: `Coating quantity updated to ${newCoatedQty}`,
        printingSync: printingSyncResult?.leftUnlinkedCandidateCount > 0
          ? {
            adoptedPrintingPlanId: printingSyncResult.plan._id,
            leftUnlinkedCandidateCount: printingSyncResult.leftUnlinkedCandidateCount
          }
          : undefined
      });
    } catch (error) {
      releasePoolLock(lockKey);
      throw error;
    }
  } catch (error) {
    console.error('Error in addCoatedQty:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /lacquer-plan/:id/entries/:entryId
 * Delete a history entry by ID. Recomputes totals.
 */
exports.deleteQtyEntry = async (req, res) => {
  try {
    const { id, entryId } = req.params;

    const plan = await LacquerPlan.findById(id);
    if (!plan) {
      return res.status(404).json({ success: false, message: 'Plan not found' });
    }

    // Find entry to soft-delete
    const entry = (plan.qtyEntries || []).find(e => e._id?.toString() === entryId);
    if (!entry) {
      return res.status(404).json({ success: false, message: 'Entry not found' });
    }

    const currentCoatedQty = getCoatedQty(plan);
    const previousRawCoatedQty = getCoatingCompletedQty(plan);
    const previousStockCoatedQty = getStockCoatedQty(plan);
    const entryQty = Number(entry.qty) || 0;
    const prospectiveCoated = Math.max(0, currentCoatedQty - entryQty);
    const delSoldCheckErr = await checkPlanQuantityNotBelowSold(plan._id, "LacquerPlan", prospectiveCoated);
    if (delSoldCheckErr) {
      return res.status(400).json({ success: false, message: delSoldCheckErr });
    }
    const activeOrderEntries = (plan.qtyEntries || [])
      .filter(item => !item.isDeleted && (item.subType === 'order' || item.type === 'orderQty' || (item.type === 'edit-adjustment' && item.subType === 'order')));
    const initialOrderQty = plan.orderQtyInitial !== null && plan.orderQtyInitial !== undefined
      ? Number(plan.orderQtyInitial)
      : (Number(plan.orderQty) || 0) - activeOrderEntries.reduce((sum, item) => sum + (Number(item.qty) || 0), 0);
    const initialCoatedQty = currentCoatedQty - getActiveCoatingEntryQty(plan.qtyEntries);
    if (plan.orderQtyInitial === null || plan.orderQtyInitial === undefined) plan.orderQtyInitial = initialOrderQty;
    plan.coatedQtyInitial = initialCoatedQty;
    if (!Array.isArray(plan.stockAllocationInitial) || plan.stockAllocationInitial.length === 0) {
      plan.stockAllocationInitial = getInitialStockAllocation(plan, previousStockCoatedQty);
    }

    // Mark as soft-deleted
    entry.isDeleted = true;
    entry.deletedAt = new Date();
    entry.deletedBy = req.user?.email || req.user?.name || 'unknown';

    // Recompute totals from initial + active entries
    let newOrderQty = Number(plan.orderQtyInitial) || 0;
    let newCoatedQty = Number(plan.coatedQtyInitial) || 0;

    for (const e of plan.qtyEntries) {
      if (e.isDeleted) continue;
      const q = Number(e.qty || 0);
      if (e.subType === 'order' || e.type === 'orderQty') {
        newOrderQty += q;
      } else if (e.subType === 'coated' || e.type === 'coatedQty') {
        newCoatedQty += q;
      } else if (e.type === 'edit-adjustment') {
        if (e.subType === 'order') newOrderQty += q;
        else if (e.subType === 'coated') newCoatedQty += q;
      } else if (e.type === 'added') {
        if (e.subType === 'coated') newCoatedQty += q;
        else newOrderQty += q;
      }
    }

    if (newOrderQty < 0 || newCoatedQty < 0) {
      entry.isDeleted = false;
      return res.status(400).json({
        success: false,
        message: 'Deletion would result in invalid totals (negative quantities)'
      });
    }

    const alreadySent = Number(plan.sentToReadyQty || 0);
    if (newCoatedQty < alreadySent) {
      entry.isDeleted = false;
      return res.status(400).json({
        success: false,
        message: `${alreadySent} already sent to Ready To Dispatch`
      });
    }

    const orderQtyChanged = newOrderQty !== (Number(plan.orderQty) || 0);
    const stockChange = computeDeltaStockCoatedQty(plan, newCoatedQty);
    const manualStockSnapshots = entry.subType === 'coated'
      ? await require("./printingPlan.controller").captureManualCoatedStockBeforeLacquerChange(plan)
      : [];

    // Update plan
    plan.orderQty = newOrderQty;
    plan.coatingCompletedQty = newCoatedQty;
    plan.coatedQty = newCoatedQty;
    plan.stockCoatedQty = stockChange.newStockCoatedQty;
    plan.balanceToMake = calculateBalanceToMake(newOrderQty, newCoatedQty);
    plan.status = newOrderQty > 0 && newCoatedQty >= newOrderQty;

    // Recompute plan total stockAllocation from initial + active entries (preserving bottleId & bottleName)
    const totalsMap = new Map();
    const addSa = (a) => {
      const cid = (a.companyId?._id || a.companyId)?.toString();
      if (!cid) return;
      const bid = (a.bottleId?._id || a.bottleId)?.toString() || '';
      const key = `${cid}__${bid}`;
      if (!totalsMap.has(key)) {
        totalsMap.set(key, {
          companyId: new mongoose.Types.ObjectId(cid),
          ...(bid && mongoose.Types.ObjectId.isValid(bid) ? { bottleId: new mongoose.Types.ObjectId(bid) } : {}),
          ...(a.bottleName ? { bottleName: a.bottleName } : {}),
          ...(a.bottlePerBox ? { bottlePerBox: a.bottlePerBox } : {}),
          qty: 0
        });
      }
      totalsMap.get(key).qty += (Number(a.qty) || 0);
    };
    (plan.stockAllocationInitial || []).forEach(addSa);
    for (const e of plan.qtyEntries) {
      if (e.isDeleted) continue;
      if (e.stockAllocation && Array.isArray(e.stockAllocation) && e.stockAllocation.length > 0) {
        e.stockAllocation.forEach(addSa);
      } else if (Number(e.qty) > 0) {
        addSa({ companyId: e.companyId || plan.companyId, bottleId: e.bottleId || plan.bottleId, bottleName: e.bottleName || plan.bottleName, bottlePerBox: e.bottlePerBox || plan.boxQty, qty: e.qty });
      }
    }
    plan.stockAllocation = Array.from(totalsMap.values()).filter(item => item.qty > 0);
    await resolveEffectivePlanSplits(plan);
    plan.stockAllocation = applyDeltaToStockAllocation(
      plan.stockAllocation,
      plan,
      stockChange.delta,
      previousRawCoatedQty,
      previousStockCoatedQty
    );
    await resolveEffectivePlanSplits(plan);

    await savePlanWithPrintingSync(plan, req.user?._id, {
      syncOrderQty: orderQtyChanged,
      ...(entry.subType === "order" ? { removeOrderQtyEntry: entry } : {})
    });
    await propagateLacquerChainUpdates(plan, entry._id);
    await require("./printingPlan.controller").reconcileManualCoatedStockAfterLacquerChange(
      manualStockSnapshots,
      stockChange.delta
    );

    await replayStockAllocations(
      plan.bottleName,
      plan.planDate,
      [plan.companyId, ...(plan.stockSources || [])],
      req.user?._id
    );

    // Recompute pool stock on this and later dates
    await recomputePlainStock(plan.bottleName, plan.companyId, req.user?._id);
    await syncSameDayPlansPlainStock(plan.bottleName, plan.companyId, plan.planDate, req.user?._id);

    // Refresh and return
    const updated = await LacquerPlan.findById(id);
    res.status(200).json({
      success: true,
      data: (await attachLacquerBottleBreakdowns([updated]))[0],
      message: 'Entry deleted and totals recomputed'
    });
  } catch (error) {
    console.error('Error in deleteQtyEntry:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};


// GET opening-stock
exports.getOpeningStock = async (req, res) => {
  try {
    const { bottleName, companyId, planDate, stockSources, excludePlanIds } = req.query;
    let sources = [];
    if (stockSources) {
      sources = (Array.isArray(stockSources) ? stockSources : String(stockSources).split(',')).map(s => s.trim()).filter(Boolean);
    } else if (companyId) {
      sources = [companyId];
    }
    const canonicalBottle = await resolveCanonicalPlainBottle(bottleName, companyId);
    const stockRes = await computeLivePlainStock(canonicalBottle, sources, planDate, excludePlanIds, null, {
      includeNonSupplierSources: true
    });
    const allSourcesMap = new Map();
    (stockRes.sources || []).forEach(s => allSourcesMap.set((s.companyId?._id || s.companyId)?.toString(), s));
    (stockRes.eligibleSuppliers || []).forEach(s => {
      const id = (s.companyId?._id || s.companyId)?.toString();
      if (id && !allSourcesMap.has(id)) allSourcesMap.set(id, s);
    });
    (stockRes.eligibleIncomingCompanies || []).forEach(s => {
      const id = (s.companyId?._id || s.companyId)?.toString();
      if (id && !allSourcesMap.has(id)) allSourcesMap.set(id, s);
    });
    const mergedSources = Array.from(allSourcesMap.values());

    return res.json({
      success: true,
      plainStock: stockRes.plainStock,
      openingStock: stockRes.openingStock,
      available: stockRes.available,
      totalStock: stockRes.totalStock,
      sameDayCoated: stockRes.sameDayCoated,
      sources: mergedSources,
      lines: stockRes.lines || [],
      selectedPlainStock: Number(stockRes.plainStock),
      hasConnections: stockRes.hasConnections || false,
      connectedBottles: stockRes.connectedBottles || [],
      hasSuppliers: stockRes.hasSuppliers || false,
      eligibleSuppliers: stockRes.eligibleSuppliers || [],
      eligibleIncomingCompanies: stockRes.eligibleIncomingCompanies || []
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Propagate edits/deletes on an original or parent LacquerPlan to all downstream carried copies
// (both importedFromId chains and legacy copies sharing qtyEntries._id)
async function propagateLacquerChainUpdates(sourcePlan, deletedEntryId = null) {
  if (!sourcePlan?._id) return;
  const queue = [sourcePlan];
  const visited = new Set([sourcePlan._id.toString()]);

  const recomputeLacquerRowTotals = async (lp) => {
    const previousRawCoatedQty = getCoatingCompletedQty(lp);
    const previousStockCoatedQty = getStockCoatedQty(lp);
    let newOrderQty = Number(lp.orderQtyInitial) || 0;
    let newCoatedQty = Number(lp.coatedQtyInitial) || 0;
    for (const e of (lp.qtyEntries || [])) {
      if (e.isDeleted) continue;
      if (e.type === 'coatingCompletedQty' && e.subType === 'carried') continue;
      if (e.type === 'orderQty' && e.subType === 'order' && String(e.note || '').startsWith('Carried from ')) continue;
      const q = Number(e.qty || 0);
      if (e.subType === 'order' || e.type === 'orderQty') newOrderQty += q;
      else if (e.subType === 'coated' || e.type === 'coatedQty') newCoatedQty += q;
      else if (e.type === 'edit-adjustment') {
        if (e.subType === 'order') newOrderQty += q;
        else if (e.subType === 'coated') newCoatedQty += q;
      } else if (e.type === 'added') {
        if (e.subType === 'coated') newCoatedQty += q;
        else newOrderQty += q;
      }
    }
    const stockChange = computeDeltaStockCoatedQty(lp, Math.max(0, newCoatedQty));
    lp.orderQty = Math.max(0, newOrderQty);
    lp.coatingCompletedQty = Math.max(0, newCoatedQty);
    lp.coatedQty = Math.max(0, newCoatedQty);
    lp.stockCoatedQty = stockChange.newStockCoatedQty;
    lp.balanceToMake = calculateBalanceToMake(lp.orderQty, lp.coatingCompletedQty);
    lp.status = lp.orderQty > 0 && lp.coatingCompletedQty >= lp.orderQty;
    await resolveEffectivePlanSplits(lp);
    lp.stockAllocation = applyDeltaToStockAllocation(
      lp.stockAllocation,
      lp,
      stockChange.delta,
      previousRawCoatedQty,
      previousStockCoatedQty
    );
    await resolveEffectivePlanSplits(lp);
  };

  if (deletedEntryId && mongoose.Types.ObjectId.isValid(deletedEntryId)) {
    const legacyCopies = await LacquerPlan.find({
      _id: { $ne: sourcePlan._id },
      isDeleted: { $ne: true },
      'qtyEntries._id': new mongoose.Types.ObjectId(deletedEntryId)
    });
    for (const lp of legacyCopies) {
      let modified = false;
      for (const e of (lp.qtyEntries || [])) {
        if (e._id?.toString() === deletedEntryId.toString() && !e.isDeleted) {
          e.isDeleted = true;
          e.deletedAt = new Date();
          e.deletedBy = 'cascade-delete';
          modified = true;
        }
      }
      if (modified) {
        await recomputeLacquerRowTotals(lp);
        await lp.save();
        if (!visited.has(lp._id.toString())) {
          visited.add(lp._id.toString());
          queue.push(lp);
        }
      }
    }
  }

  while (queue.length > 0) {
    const parent = queue.shift();
    const children = await LacquerPlan.find({
      importedFromId: parent._id,
      isDeleted: { $ne: true }
    });
    if (!children.length) continue;

    const parentCoated = getStockCoatedQty(parent);
    const parentOrder = Number(parent.orderQty) || 0;
    const parentRej = getCoatingRejectedQty(parent.qtyEntries, parent.boxQty);
    const parentSplit = Array.isArray(parent.stockAllocation)
      ? parent.stockAllocation.map(a => ({
        companyId: a.companyId?._id || a.companyId,
        bottleId: a.bottleId?._id || a.bottleId,
        bottleName: a.bottleName,
        bottlePerBox: a.bottlePerBox,
        qty: Number(a.qty) || 0
      })).filter(a => a.qty > 0)
      : [];

    for (const child of children) {
      const cId = child._id.toString();
      if (visited.has(cId)) continue;
      visited.add(cId);

      child.carriedFromCoatedQty = parentCoated;
      child.coatedQtyInitial = parentCoated;
      child.carriedStockAllocation = parentSplit;
      child.stockAllocationInitial = parentSplit;

      const ownOrderEntries = (child.qtyEntries || []).filter(
        e => !e.isDeleted && (e.subType === 'order' || e.type === 'orderQty') && !String(e.note || '').startsWith('Carried from ')
      );
      if (ownOrderEntries.length === 0) {
        child.orderQtyInitial = parentOrder;
      }

      child.qtyEntries = Array.isArray(child.qtyEntries) ? child.qtyEntries : [];
      const carriedCoatedIdx = child.qtyEntries.findIndex(e => !e.isDeleted && e.type === 'coatingCompletedQty' && e.subType === 'carried');
      if (parentCoated > 0 || parentRej > 0) {
        if (carriedCoatedIdx >= 0) {
          child.qtyEntries[carriedCoatedIdx].qty = parentCoated;
          child.qtyEntries[carriedCoatedIdx].rejectionQty = parentRej;
          child.qtyEntries[carriedCoatedIdx].rejectionLooseQty = parentRej;
          child.qtyEntries[carriedCoatedIdx].runningTotal = parentCoated;
          child.qtyEntries[carriedCoatedIdx].stockAllocation = parentSplit;
        } else {
          child.qtyEntries.unshift({
            type: 'coatingCompletedQty',
            subType: 'carried',
            qty: parentCoated,
            rejectionQty: parentRej,
            rejectionBoxes: 0,
            rejectionLooseQty: parentRej,
            runningTotal: parentCoated,
            stockAllocation: parentSplit,
            note: 'Carried from source',
            at: new Date(),
            by: 'System'
          });
        }
      } else if (carriedCoatedIdx >= 0) {
        child.qtyEntries[carriedCoatedIdx].isDeleted = true;
        child.qtyEntries[carriedCoatedIdx].deletedAt = new Date();
        child.qtyEntries[carriedCoatedIdx].deletedBy = 'cascade-delete';
      }

      const carriedOrderIdx = child.qtyEntries.findIndex(e => !e.isDeleted && e.type === 'orderQty' && e.subType === 'order' && String(e.note || '').startsWith('Carried from '));
      if (carriedOrderIdx >= 0) {
        child.qtyEntries[carriedOrderIdx].qty = parentOrder;
        child.qtyEntries[carriedOrderIdx].runningTotal = parentOrder;
      }

      await recomputeLacquerRowTotals(child);
      await child.save();
      queue.push(child);
    }
  }
}

exports.syncPrintingPlanForLacquerPlan = syncPrintingPlanForLacquerPlan;
exports.createPrintingPlanIfApplicable = syncPrintingPlanForLacquerPlan;

exports.calculatePoolStockWarnings = calculatePoolStockWarnings;

exports.getPlanChanges = async (req, res) => {
  try {
    const rawSince = req.query.since;
    const sinceMs = Number(rawSince);
    const sinceDate = rawSince ? new Date(!isNaN(sinceMs) && sinceMs > 0 ? sinceMs : rawSince) : null;
    if (!sinceDate || isNaN(sinceDate.getTime())) {
      return res.json({ success: true, changed: true, serverTime: Date.now() });
    }
    const [lac, prt, inc, disp] = await Promise.all([
      LacquerPlan.findOne({ updatedAt: { $gt: sinceDate } }, { _id: 1 }).lean(),
      PrintingPlan.findOne({ updatedAt: { $gt: sinceDate } }, { _id: 1 }).lean(),
      Incoming.findOne({ updatedAt: { $gt: sinceDate } }, { _id: 1 }).lean(),
      Dispatch.findOne({ updatedAt: { $gt: sinceDate } }, { _id: 1 }).lean()
    ]);
    return res.json({
      success: true,
      changed: Boolean(lac || prt || inc || disp),
      serverTime: Date.now()
    });
  } catch (err) {
    return res.status(500).json({ success: false, changed: true, message: err.message });
  }
};

exports.getPlanCompanies = async (req, res) => {
  try {
    const { date, fromDate, toDate } = req.query;
    const { getOrLoadStock, getOrLoadMaster } = require("../utils/erpCache");
    const cacheKey = `lacquer:companies:${date || ""}:${fromDate || ""}:${toDate || ""}`;

    const { value: data } = await getOrLoadStock(cacheKey, async () => {
      const match = { isDeleted: false, isArchived: { $ne: true }, isSoftRemoved: { $ne: true }, isSibling: { $ne: true } };
      if (date) {
        const startOfDay = new Date(date);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(date);
        endOfDay.setUTCHours(23, 59, 59, 999);
        match.planDate = { $gte: startOfDay, $lte: endOfDay };
      } else if (fromDate || toDate) {
        match.planDate = {};
        if (fromDate) {
          const start = new Date(fromDate);
          start.setUTCHours(0, 0, 0, 0);
          match.planDate.$gte = start;
        }
        if (toDate) {
          const end = new Date(toDate);
          end.setUTCHours(23, 59, 59, 999);
          match.planDate.$lte = end;
        }
      }

      const [pairs, brands, companies] = await Promise.all([
        LacquerPlan.aggregate([
          { $match: match },
          { $group: { _id: { companyId: "$companyId", brandId: "$brandId" } } }
        ]),
        getOrLoadMaster("brands:all", () => Brand.find({ isDeleted: { $ne: true } }).select("_id companyId company").lean()),
        getOrLoadMaster("companies:all", () => Company.find({ isDeleted: { $ne: true } }).select("_id name").lean())
      ]);

      const brandMap = new Map(brands.map(b => [String(b._id), b]));
      const companyMap = new Map(companies.map(c => [String(c._id), c]));
      const resultMap = new Map();
      let hasUnassigned = false;

      for (const p of pairs) {
        let cid = p._id?.companyId ? String(p._id.companyId) : "";
        if (!cid && p._id?.brandId) {
          const b = brandMap.get(String(p._id.brandId));
          cid = b ? String(b.companyId || b.company || "") : "";
        }
        if (!cid || !companyMap.has(cid)) {
          hasUnassigned = true;
          continue;
        }
        if (!resultMap.has(cid)) {
          resultMap.set(cid, { _id: cid, name: companyMap.get(cid).name });
        }
      }

      const list = Array.from(resultMap.values()).sort((a, b) =>
        String(a.name || "").localeCompare(String(b.name || ""), undefined, { numeric: true, sensitivity: "base" })
      );
      if (hasUnassigned) {
        list.push({ _id: "UNASSIGNED", name: "UNASSIGNED" });
      }
      return list;
    }, 15000);

    return res.json({ success: true, data });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
