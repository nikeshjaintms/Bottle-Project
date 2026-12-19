const mongoose = require("mongoose");
const PrintingPlan = require("../models/PrintingPlan");
const Incoming = require("../models/Incoming");
const Dispatch = require("../models/Dispatch");
const Company = require("../models/Company");
const LacquerPlan = require("../models/LacquerPlan");
const CoatingProduction = require("../models/CoatingProduction");
const Production = require("../models/Production");
const BottleSpec = require("../models/Bottlespecs");
const Brand = require("../models/Brand");
const BottlePerBox = require("../models/BottlePerBox");
const DeliveryChallan = require("../models/DeliveryChallan");
const ReadyToDispatch = require("../models/ReadyToDispatch");
const {
  attachChallanSoldAndPending,
  checkPlanQuantityNotBelowSold,
  isPlanRowFullySold,
  isPreviousImportPrintingCarryable,
  getSoldPieces,
  getActiveChallanItemsForPlans,
  adoptStoredSoldPendingPlans,
} = require("../utils/planChallanSync");
const Variant = require("../models/Variant");
const PlainBottleStock = require("../models/PlainBottleStock");
const { deriveRowLines, resolveEffectivePlanSplits, recomputePlainStock, computeLivePlainStock, computeSelectedPlainStock, deductDraftQuantitiesFromLines, getPoolBottles, replayStockAllocations, validateStockBeforeSave, validateStockAllocation, getBottleSourcesInfo, getPrintingReadyRejectionAllocations, computePlanBottleBreakdowns, resolveBottlePerBoxDoc, getEffectivePrintingBpb, evaluateStockWarning } = require("../utils/stockRecompute");
const { normalizeBottleName, resolveCanonicalPlainBottle } = require("../utils/lacquerGroupKey");
const { isPrintingProcess } = require("../utils/processRouting");
const { parseLimit } = require("../utils/keyset-pagination");
const { buildLacquerPrintingIdentity, getLacquerPrintingDayRange } = require("../utils/lacquerPrintingIdentity");
const {
  calculateBalanceToMake,
  getCoatingCompletedQty,
  getStockCoatedQty,
  getReadyEntryQty,
  getQtyEntryTotal,
  getPrintingReadyQty
} = require("../utils/lacquerPlanCalculations");
const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
const { getOrLoadMaster, getOrLoadStock } = require("../utils/erpCache");
const { getVariantsForPlainBottle, isVariantLinkedToPlainBottle, resolvePlanVariants } = require("../utils/variantLinkingHelper");
const { addPlanMasterDisplay } = require("../utils/planMasterDisplay");
const {
  getImportedStockBalance,
  hasImportedStock
} = require("../utils/printingPlanStockDisplay");
const { getFinancialYear, getFinancialYearRange } = require("../utils/financialYear");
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

const normalizeVariantName = value => String(value || "").trim().toUpperCase();

const validatePrintingPlanVariant = async planData => {
  const requestedNames = [...new Set([
    ...(Array.isArray(planData.printingToBeDone) ? planData.printingToBeDone : [planData.printingToBeDone]),
    ...(Array.isArray(planData.printingVariant) ? planData.printingVariant : [planData.printingVariant])
  ].map(normalizeVariantName).filter(Boolean))];
  
  // NEW: Validate that coloured (non-PLAIN) stock requires a variant
  const coatingShade = (planData.coatingShade || "").trim().toUpperCase();
  if (coatingShade && coatingShade !== "PLAIN") {
    if (requestedNames.length === 0) {
      throw new Error("Coloured stock (non-PLAIN coating shade) requires a variant to be specified. Empty variant is only allowed for PLAIN coating shade.");
    }
  }
  
  if (requestedNames.length === 0 || !planData.bottleName) return;

  let companyId = planData.companyId?._id || planData.companyId;
  const brandId = planData.brandId?._id || planData.brandId;
  if (!companyId && brandId) {
    const brand = await Brand.findById(brandId).select("companyId").lean();
    companyId = brand?.companyId;
  }
  if (!companyId) return;

  const company = await Company.findById(companyId).select("_id").lean();
  if (!company) throw new Error("A valid company is required to validate the selected variant.");

  let companyBrands = await Brand.find({ companyId: company._id, isDeleted: { $ne: true } }).select("_id").lean();
  if (brandId) {
    const selectedBrand = companyBrands.find(brand => brand._id.toString() === brandId.toString());
    if (!selectedBrand) throw new Error("The selected brand does not belong to the selected company.");
    companyBrands = [selectedBrand];
  }

  const connectedInfo = await getConnectedBottleInfo(company._id, planData.bottleName);
  const connectedBottleNames = new Set([
    planData.bottleName,
    ...(connectedInfo.bottleNames || [])
  ].filter(Boolean).map(name => String(name).trim().toUpperCase()));
  const specs = await BottleSpec.find({
    brandId: { $in: companyBrands.map(brand => brand._id) },
    isDeleted: { $ne: true }
  }).select("_id bottleName").lean();
  const allowedSpecIds = new Set(specs
    .filter(spec => connectedBottleNames.has(String(spec.bottleName || "").trim().toUpperCase()))
    .map(spec => spec._id.toString()));

  const allVariants = await getOrLoadMaster("variants:all", () =>
    Variant.find({ isDeleted: { $ne: true } }).select("variantName bottleSpecId").lean()
  );
  const specIdSet = new Set(specs.map(spec => String(spec._id)));
  const requestedNameSet = new Set(requestedNames);
  const variants = allVariants.filter(v =>
    v.bottleSpecId &&
    specIdSet.has(String(v.bottleSpecId)) &&
    requestedNameSet.has(normalizeVariantName(v.variantName))
  );
  for (const name of requestedNames) {
    const matchingVariants = variants.filter(variant => normalizeVariantName(variant.variantName) === name);
    if (matchingVariants.length > 0 && !matchingVariants.some(variant =>
      allowedSpecIds.has((variant.bottleSpecId?._id || variant.bottleSpecId)?.toString())
    )) {
      throw new Error(`Variant "${name}" does not belong to the selected bottle or a connected bottle for this company.`);
    }
  }
};

const PRINTING_PLAN_PAGE_SORT = [
  ["companySortName", 1],
  ["bottleSortSize", 1],
  ["bottleSortName", 1],
  ["sourceGroupPresence", 1],
  ["sourceGroupSortName", 1],
  ["brandPresence", 1],
  ["brandSortKey", 1],
  ["rowOrderSort", 1],
  ["printingSortName", 1],
  ["shadeSortName", 1],
  ["textSortName", 1],
  ["planDate", -1],
  ["_id", -1]
];

const encodePrintingPlanCursor = plan => {
  const plainBottleName = plan.plainBottleName || plan.plainBottle || plan.bottleName || "";
  const bottleSize = plainBottleName.match(/(\d+(?:\.\d+)?)/)?.[0];
  const sourceGroupId = String(plan.sourceGroupId || "");
  const isShreno = String(plan.companyName || "").toUpperCase().includes("SHRENO");
  const brandName = String(plan.brandSortName || plan.brandId?.name || plan.brandName || "");
  const rawRowOrder = Number(plan.rowOrderSort ?? plan.rowOrder ?? plan.lacquerPlanId?.rowOrder);
  const values = {
    rowOrderSort: plan.rowOrderSort !== undefined ? plan.rowOrderSort : (Number.isFinite(rawRowOrder) && rawRowOrder > 0 ? rawRowOrder : 999999),
    companySortName: plan.companySortName !== undefined ? plan.companySortName : String(plan.companyName || "").toLowerCase(),
    bottleSortSize: plan.bottleSortSize !== undefined ? plan.bottleSortSize : (bottleSize ? Number(bottleSize) : 1e100),
    bottleSortName: plan.bottleSortName !== undefined ? plan.bottleSortName : String(plainBottleName).trim().toLowerCase(),
    sourceGroupPresence: plan.sourceGroupPresence !== undefined ? plan.sourceGroupPresence : (!isShreno && sourceGroupId ? 0 : 1),
    sourceGroupSortName: plan.sourceGroupSortName !== undefined ? plan.sourceGroupSortName : (isShreno ? "" : sourceGroupId.toLowerCase()),
    brandPresence: plan.brandPresence !== undefined ? plan.brandPresence : (brandName ? 0 : 1),
    brandSortKey: plan.brandSortKey !== undefined ? plan.brandSortKey : brandName.toLowerCase(),
    shadeSortName: plan.shadeSortName !== undefined ? plan.shadeSortName : String(plan.coatingShade || "").toLowerCase(),
    printingSortName: plan.printingSortName !== undefined ? plan.printingSortName : String(plan.printingToBeDone || "").toLowerCase(),
    textSortName: plan.textSortName !== undefined ? plan.textSortName : String(plan.textColor || "").toLowerCase(),
    planDate: plan.planDate,
    _id: plan._id
  };
  return Buffer.from(JSON.stringify(values)).toString("base64url");
};

const decodePrintingPlanCursor = cursor => {
  if (!cursor) return null;
  try {
    const values = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (!values || !values._id || !values.planDate || !Number.isFinite(Number(values.bottleSortSize))) return null;
    if (PRINTING_PLAN_PAGE_SORT.some(([field]) => !Object.prototype.hasOwnProperty.call(values, field))) return null;
    values.planDate = new Date(values.planDate);
    if (Number.isNaN(values.planDate.getTime()) || !mongoose.Types.ObjectId.isValid(values._id)) return null;
    values._id = new mongoose.Types.ObjectId(values._id);
    return values;
  } catch {
    return null;
  }
};

exports.getStockPoolTotal = async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (rows.length > 500) {
      return res.status(400).json({ success: false, message: "Too many rows to calculate stock total." });
    }

    const stockCache = new Map();
    const seenPools = new Set();
    const normalizedPlans = [];
    let totalStock = 0;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index] || {};
      const plan = {
        ...row,
        draftKey: row.draftKey ?? String(index),
        planDate: row.planDate || req.body.planDate,
        companyId: row.companyId || req.body.companyId,
        brandId: row.brandId || req.body.brandId,
        bottleName: row.plainBottle || row.plainBottleName || row.bottleName,
        plainBottle: row.plainBottle || row.plainBottleName || row.bottleName
      };
      normalizedPlans.push(plan);
      const isPlain = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
      const isShreno = !isPlain && await isShrenoPrintingPlan(plan, null, stockCache);
      const canonicalPlainBottle = isPlain
        ? await resolveCanonicalPlainBottle(plan.plainBottle || plan.bottleName, plan.companyId)
        : null;
      const poolKey = isPlain
        ? `plain|${String(plan.companyId?._id || plan.companyId || "").trim()}|${String(canonicalPlainBottle?.plainBottleName || canonicalPlainBottle?.bottleName || plan.plainBottle || plan.bottleName || "").trim().toUpperCase()}`
        : isShreno
          ? `shreno|${row.sharedGroupId || row._id || index}|${String(plan.coatingShade || "").trim().toUpperCase()}`
          : await buildLacquerPrintingIdentity(plan) || `row|${row._id || index}`;
      if (seenPools.has(poolKey)) continue;
      seenPools.add(poolKey);
      totalStock += Number(await getLivePrintingStock(plan, stockCache, false)) || 0;
    }

    const stockWarnings = await getPlainStockWarnings(normalizedPlans, stockCache, {
      excludePlanIds: req.body.excludePlanIds || []
    });
    const warnings = normalizedPlans
      .filter(plan => (plan.coatingShade || "").trim().toUpperCase() === "PLAIN")
      .map((plan, index) => {
        const key = plan._id ? plan._id.toString() : String(plan.draftKey ?? index);
        return { draftKey: plan.draftKey, ...(stockWarnings.get(key) || {}) };
      });
    res.status(200).json({ success: true, data: { totalStock, warnings } });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

const buildPrintingPlanCursorQuery = values => {
  if (!values) return null;
  const clauses = [];
  const equalPrefix = {};
  for (const [field, direction] of PRINTING_PLAN_PAGE_SORT) {
    const value = values[field];
    clauses.push({ ...equalPrefix, [field]: { [direction === 1 ? "$gt" : "$lt"]: value } });
    equalPrefix[field] = value;
  }
  return { $or: clauses };
};

const getDisplayedImportedBalanceToMake = plan => {
  const calculatedBalance = calculateBalanceToMake(plan?.orderQty, plan?.producedQty);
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

const normalizeStockDisplayText = value => String(value || "").replace(/\s+/g, " ").trim().toUpperCase();

const escapeRegex = value => String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildNormalizedFieldRegex = value => {
  const pattern = String(value || "").trim().split(/\s+/).map(escapeRegex).join("\\s+");
  return new RegExp(`^\\s*${pattern}\\s*$`, "i");
};

const getStockDisplayGroupKey = (plan, companyNameMap) => {
  const companyRef = plan.companyId?._id || plan.companyId;
  const companyId = companyRef?.toString();
  const companyName = plan.companyId?.name || plan.companyName || plan.company?.name || companyNameMap.get(companyId) || "";
  const shade = normalizeStockDisplayText(plan.coatingShade);
  if (String(companyName).toUpperCase().includes("SHRENO") && !shade) {
    return `row_${plan._id?.toString()}`;
  }
  const boundary = `${companyRef || plan.companyName || plan.company}_${plan.planDate ? new Date(plan.planDate).toISOString() : ""}`;
  return normalizeStockDisplayText(`${boundary}_${plan.bottleName || ""}_${plan.coatingShade || ""}`);
};

const buildStockDisplayGroupFilter = plan => {
  const conditions = [
    { planDate: new Date(plan.planDate) },
    plan.bottleName
      ? { bottleName: buildNormalizedFieldRegex(plan.bottleName) }
      : { $or: [{ bottleName: null }, { bottleName: { $exists: false } }, { bottleName: /^\s*$/ }] }
  ];
  const companyId = (plan.companyId?._id || plan.companyId)?.toString();
  if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
    conditions.push({ companyId: new mongoose.Types.ObjectId(companyId) });
  } else {
    conditions.push({ $or: [{ companyId: null }, { companyId: { $exists: false } }] });
  }
  conditions.push(
    plan.coatingShade
      ? { coatingShade: buildNormalizedFieldRegex(plan.coatingShade) }
      : { $or: [{ coatingShade: null }, { coatingShade: { $exists: false } }, { coatingShade: /^\s*$/ }] }
  );
  return { $and: conditions };
};

const compareStockDisplayRows = (left, right) => {
  const compareText = (a, b) => {
    const textA = String(a || "").toLowerCase();
    const textB = String(b || "").toLowerCase();
    return textA < textB ? -1 : textA > textB ? 1 : 0;
  };
  const compareBrands = (a, b) => {
    if (!a && !b) return 0;
    if (!a) return 1;
    if (!b) return -1;
    return compareText(a, b);
  };
  const bottleA = String(left.bottleName || "").toLowerCase();
  const bottleB = String(right.bottleName || "").toLowerCase();
  const sizeA = Number.parseFloat(bottleA.match(/(\d+(?:\.\d+)?)/)?.[0] || "Infinity");
  const sizeB = Number.parseFloat(bottleB.match(/(\d+(?:\.\d+)?)/)?.[0] || "Infinity");
  if (sizeA !== sizeB) return sizeA - sizeB;
  return compareText(bottleA, bottleB)
    || compareBrands(left.brandId?.name || left.brandName, right.brandId?.name || right.brandName)
    || compareText(left.coatingShade, right.coatingShade)
    || compareText(left.printingToBeDone, right.printingToBeDone)
    || compareText(left.textColor, right.textColor);
};

const initializeProducedQtyInitial = (plan, currentProducedQty = Number(plan.producedQty) || 0) => {
  if (plan.producedQtyInitial === null || plan.producedQtyInitial === undefined) {
    plan.producedQtyInitial = currentProducedQty - getQtyEntryTotal(plan, "ready");
  }
};

const getPrintingQuantityState = (plan) => {
  const orderEntriesTotal = getQtyEntryTotal(plan, "order");
  const rawReadyEntriesTotal = (plan.qtyEntries || [])
    .filter(entry => !entry.isDeleted && entry.subType === "ready")
    .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
  const storedOrderQty = Number(plan.orderQty) || 0;
  const orderQtyInitial = Math.max(0, storedOrderQty - orderEntriesTotal);
  const producedQtyInitial = plan.producedQtyInitial !== null && plan.producedQtyInitial !== undefined
    ? Number(plan.producedQtyInitial)
    : Math.max(0, (Number(plan.producedQty) || 0) - rawReadyEntriesTotal);
  const producedQty = getPrintingReadyQty(plan);
  const initialAllocations = Array.isArray(plan.stockAllocationInitial) ? [...plan.stockAllocationInitial] : [];
  const allocations = new Map();
  for (const allocation of initialAllocations) {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    if (companyId) allocations.set(companyId, (allocations.get(companyId) || 0) + (Number(allocation.qty) || 0));
  }
  for (const entry of (plan.qtyEntries || [])) {
    if (entry.isDeleted || entry.subType !== "ready") continue;
    for (const allocation of (entry.stockAllocation || [])) {
      const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
      if (companyId) allocations.set(companyId, (allocations.get(companyId) || 0) + (Number(allocation.qty) || 0));
    }
  }
  return {
    orderQtyInitial,
    producedQtyInitial,
    orderQty: orderQtyInitial + orderEntriesTotal,
    producedQty,
    stockAllocation: Array.from(allocations, ([companyId, qty]) => ({ companyId, qty }))
      .filter(allocation => allocation.qty !== 0)
  };
};

const getReadyBoxFields = (row) => {
  const bottlePerBox = Number(row.boxQty);
  if (!Number.isFinite(bottlePerBox) || bottlePerBox <= 0) {
    return { readyBoxes: null, looseQty: null, showLooseQty: false };
  }

  const printedQty = Number(row.producedQty ?? row.coatingCompletedQty ?? row.readyQty ?? 0);
  const readyBoxes = Math.floor(printedQty / bottlePerBox);
  const looseQty = printedQty - (readyBoxes * bottlePerBox);

  return {
    readyBoxes,
    looseQty,
    showLooseQty: printedQty !== 0
  };
};

const getPrintingPlanCalculations = (plan) => {
  const quantityState = getPrintingQuantityState(plan);
  const orderQty = quantityState.orderQty;
  const producedQty = quantityState.producedQty;
  const boxQty = Number(plan.boxQty) || 0;
  return {
    ...quantityState,
    orderQty,
    producedQty,
    readyRejectionQty: (plan.qtyEntries || [])
      .filter(entry => !entry.isDeleted && (entry.subType === "ready" || entry.subType === "carried"))
      .reduce((sum, entry) => sum + (Number(entry.rejectionQty) || 0), 0),
    balanceToMake: calculateBalanceToMake(orderQty, producedQty),
    completed: orderQty > 0 && producedQty >= orderQty,
    noOfBoxes: boxQty > 0 ? Math.ceil(orderQty / boxQty) : (Number(plan.noOfBoxes) || 0)
  };
};

const refreshSingleBottlePrintingBoxSnapshots = async plan => {
  if (!plan) return;
  const bottleName = plan.plainBottleName || plan.plainBottle || plan.bottleName;
  const companyId = plan.canonicalCompanyId || plan.companyId?._id || plan.companyId;
  const connection = await getConnectedBottleInfo(companyId, bottleName);
  if (connection?.isConnected) return;

  const master = await resolveBottlePerBoxDoc(plan.plainBottleId || plan.bottleId || bottleName);
  const boxQty = getEffectivePrintingBpb(plan, master?.bottlePerBox);
  const row = typeof plan.toObject === "function" ? plan.toObject() : plan;
  const calculations = getPrintingPlanCalculations({ ...row, boxQty });
  const readyFields = getReadyBoxFields({ ...row, boxQty, producedQty: calculations.producedQty });
  plan.noOfBoxes = calculations.noOfBoxes;
  plan.readyBoxes = readyFields.readyBoxes;
  plan.looseQty = readyFields.looseQty;
  plan.showLooseQty = readyFields.showLooseQty;

  for (const entry of plan.qtyEntries || []) {
    if (entry.isDeleted || (entry.subType !== "ready" && entry.subType !== "carried")) continue;
    const previousBpb = Number(entry.bottlePerBox) || boxQty;
    const previousBoxes = Number(entry.rejectionBoxes) || 0;
    const previousLoose = Number(entry.rejectionLooseQty) || 0;
    const storedRejectionQty = Number(entry.rejectionQty);
    const rejectionQty = Number.isFinite(storedRejectionQty) && (storedRejectionQty > 0 || (previousBoxes === 0 && previousLoose === 0))
      ? storedRejectionQty
      : previousBoxes * previousBpb + previousLoose;
    entry.rejectionQty = rejectionQty;
    entry.bottlePerBox = boxQty || null;
    entry.rejectionBoxes = boxQty > 0 ? Math.floor(rejectionQty / boxQty) : 0;
    entry.rejectionLooseQty = boxQty > 0 ? rejectionQty % boxQty : rejectionQty;
  }

  const splits = Array.isArray(plan.bottleSplits) ? plan.bottleSplits : [];
  const splitBottleKeys = new Set(splits.map(split =>
    (split.bottleId?._id || split.bottleId)?.toString() || String(split.bottleName || "").trim().toUpperCase()
  ));
  if (splits.length > 0 && splitBottleKeys.size === 1) {
    plan.bottleSplits = splits.map(split => {
      const qty = Number(split.qty) || 0;
      return {
        ...split.toObject?.() || split,
        bottlePerBox: boxQty || null,
        readyBoxes: boxQty > 0 ? Math.floor(qty / boxQty) : 0,
        looseQty: boxQty > 0 ? qty % boxQty : qty
      };
    });
  }

  if (plan._id) {
    const sheets = await ReadyToDispatch.find({
      isDeleted: { $ne: true },
      "groups.variantLines.sourcePlanType": "printing",
      "groups.variantLines.sourcePlanId": plan._id
    });
    for (const sheet of sheets) {
      let changed = false;
      for (const group of sheet.groups || []) {
        for (const line of group.variantLines || []) {
          if (line.sourcePlanType !== "printing" || line.sourcePlanId?.toString() !== plan._id.toString()) continue;
          line.bottlePerBox = boxQty || null;
          if (boxQty > 0) {
            line.noOfBoxes = Math.ceil((Number(line.producedQty) || 0) / boxQty);
            line.readyBoxes = line.noOfBoxes;
          } else {
            line.noOfBoxes = 0;
            line.readyBoxes = 0;
          }
          changed = true;
        }
      }
      if (changed) await sheet.save();
    }
  }
};

const getPrintingRowBpbContext = async plan => {
  const bottleName = plan.plainBottleName || plan.plainBottle || plan.bottleName;
  const companyId = plan.canonicalCompanyId || plan.companyId?._id || plan.companyId;
  const [bottle, connection] = await Promise.all([
    resolveBottlePerBoxDoc(plan.plainBottleId || plan.bottleId || bottleName),
    getConnectedBottleInfo(companyId, bottleName)
  ]);
  const useRowBpb = !connection?.isConnected;
  return {
    bottle,
    useRowBpb,
    bottlePerBox: useRowBpb
      ? getEffectivePrintingBpb(plan, bottle?.bottlePerBox)
      : Number(bottle?.bottlePerBox) || 0
  };
};

const getPrintingBottleBpb = (plan, bottle, useRowBpb, fallbackBpb = 0) => {
  const rowBottleId = (plan.plainBottleId?._id || plan.plainBottleId || plan.bottleId?._id || plan.bottleId)?.toString();
  const targetBottleId = (bottle?._id || bottle)?.toString();
  const rowBottleName = String(plan.plainBottleName || plan.plainBottle || plan.bottleName || "").trim().toUpperCase();
  const targetBottleName = String(bottle?.plainBottleName || bottle?.bottleName || "").trim().toUpperCase();
  const isRowBottle = (rowBottleId && targetBottleId && rowBottleId === targetBottleId) ||
    (rowBottleName && targetBottleName && rowBottleName === targetBottleName);
  const masterBpb = Number(bottle?.bottlePerBox) || Number(fallbackBpb) || 0;
  return useRowBpb && isRowBottle
    ? getEffectivePrintingBpb(plan, masterBpb)
    : masterBpb;
};

const getEntryAllocationTotals = (plan, initialAllocations = []) => {
  const totals = new Map();
  for (const allocation of initialAllocations) {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    if (companyId) totals.set(companyId, (totals.get(companyId) || 0) + (Number(allocation.qty) || 0));
  }
  for (const entry of (plan.qtyEntries || [])) {
    if (entry.isDeleted || entry.subType !== "ready") continue;
    for (const allocation of (entry.stockAllocation || [])) {
      const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
      if (companyId) totals.set(companyId, (totals.get(companyId) || 0) + (Number(allocation.qty) || 0));
    }
  }
  return Array.from(totals, ([companyId, qty]) => ({ companyId, qty })).filter(item => item.qty !== 0);
};

const initializePrintingQtyHistory = (plan) => {
  if (plan.orderQtyInitial === null || plan.orderQtyInitial === undefined) {
    plan.orderQtyInitial = Math.max(0, (Number(plan.orderQty) || 0) - getQtyEntryTotal(plan, "order"));
  }
  if (plan.producedQtyInitial === null || plan.producedQtyInitial === undefined) {
    const rawReadyEntriesTotal = (plan.qtyEntries || [])
      .filter(entry => !entry.isDeleted && entry.subType === "ready")
      .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
    plan.producedQtyInitial = Math.max(0, (Number(plan.producedQty) || 0) - rawReadyEntriesTotal);
  }
  if (!Array.isArray(plan.stockAllocationInitial) || plan.stockAllocationInitial.length === 0) {
    const currentAllocation = Array.isArray(plan.stockAllocation) ? plan.stockAllocation : [];
    if (currentAllocation.length > 0 && getQtyEntryTotal(plan, "ready") === 0) {
      plan.stockAllocationInitial = currentAllocation.map(allocation => ({
        companyId: allocation.companyId?._id || allocation.companyId,
        ...(allocation.bottleId ? { bottleId: allocation.bottleId?._id || allocation.bottleId } : {}),
        ...(allocation.bottleName ? { bottleName: allocation.bottleName } : {}),
        ...(allocation.bottlePerBox ? { bottlePerBox: allocation.bottlePerBox } : {}),
        qty: Number(allocation.qty) || 0
      }));
    } else if (plan.producedQtyInitial > 0 && plan.companyId) {
      plan.stockAllocationInitial = [{ companyId: plan.companyId._id || plan.companyId, qty: plan.producedQtyInitial }];
    } else {
      plan.stockAllocationInitial = [];
    }
  }
  plan.qtyEntries = Array.isArray(plan.qtyEntries) ? plan.qtyEntries : [];
  const totals = getPrintingPlanCalculations(plan);
  plan.orderQty = totals.orderQty;
  plan.producedQty = totals.producedQty;
  plan.balanceToMake = totals.balanceToMake;
  plan.noOfBoxes = totals.noOfBoxes;
  plan.stockAllocation = getEntryAllocationTotals(plan, plan.stockAllocationInitial);
};

const reconcileOrderQtyHistory = (plan, referenceEntry = {}) => {
  plan.qtyEntries = Array.isArray(plan.qtyEntries) ? plan.qtyEntries : [];
  const activeOrderEntries = plan.qtyEntries
    .filter(entry => !entry.isDeleted && (
      entry.subType === "order" ||
      entry.type === "orderQty" ||
      (entry.type === "edit-adjustment" && entry.subType === "order")
    ));
  const activeOrderQty = activeOrderEntries.reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
  const currentOrderQty = Number(plan.orderQty) || 0;
  plan.orderQtyInitial = Math.max(0, currentOrderQty - activeOrderQty);
  return currentOrderQty;
};

const buildPrintingQtyHistory = (plan, companyNameMap = new Map()) => {
  const calculations = getPrintingPlanCalculations(plan);
  const sourceText = allocations => (allocations || [])
    .filter(allocation => Number(allocation.qty) !== 0)
    .map(allocation => {
      const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
      const name = companyNameMap.get(companyId) || allocation.companyId?.name || "Company";
      return `${name} ${Number(allocation.qty)}`;
    }).join(" · ");
  const rows = [
    {
      type: "opening-order",
      subType: "order",
      qty: calculations.orderQtyInitial,
      runningTotal: calculations.orderQtyInitial,
      at: plan.createdAt || plan.planDate,
      by: plan.createdBy?.name || plan.createdBy || "System",
      note: "Opening balance",
      opening: true
    },
    {
      type: "opening-ready",
      subType: "ready",
      qty: calculations.producedQtyInitial,
      runningTotal: calculations.producedQtyInitial,
      at: plan.createdAt || plan.planDate,
      by: plan.createdBy?.name || plan.createdBy || "System",
      note: "Opening balance",
      stockAllocation: plan.stockAllocationInitial || [],
      sourceText: sourceText(plan.stockAllocationInitial),
      opening: true
    }
  ];
  const entries = [...(plan.qtyEntries || [])]
    .filter(entry => entry.subType === "order" || entry.subType === "ready")
    .sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
  let runningOrder = calculations.orderQtyInitial;
  let runningReady = calculations.producedQtyInitial;
  for (const entry of entries) {
    const qty = entry.subType === "ready" ? getReadyEntryQty(plan, entry) : (Number(entry.qty) || 0);
    if (entry.subType === "order" && !entry.isDeleted) runningOrder += qty;
    if (entry.subType === "ready" && !entry.isDeleted) runningReady += qty;
    rows.push({
      _id: entry._id,
      type: entry.type === "edit-adjustment" ? "Correction" : (entry.subType === "order" ? "Order Qty" : "Ready (Printed) Qty"),
      subType: entry.subType,
      qty,
      runningTotal: entry.subType === "order" ? runningOrder : runningReady,
      at: entry.at,
      by: entry.isDeleted ? (entry.deletedBy || entry.by || "unknown") : (entry.by || "unknown"),
      note: entry.note || "",
      stockAllocation: entry.stockAllocation || [],
      sourceText: sourceText(entry.stockAllocation),
      rejectionQty: Number(entry.rejectionQty) || 0,
      rejectionBoxes: Number(entry.rejectionBoxes) || 0,
      rejectionLooseQty: Number(entry.rejectionLooseQty ?? entry.rejectionQty) || 0,
      isDeleted: !!entry.isDeleted
    });
  }
  const openingRows = rows.filter(row => row.opening);
  const entryRows = rows.filter(row => !row.opening)
    .sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
  return [...openingRows, ...entryRows];
};

const buildPrintingPlanHistory = (plan, companyNameMap = new Map()) => {
  const calculations = getPrintingPlanCalculations(plan);
  const initialOrder = Number(calculations.orderQtyInitial || 0);
  const initialReady = Number(calculations.producedQtyInitial || 0);
  const currentOrder = Number(calculations.orderQty || 0);
  const currentReady = Number(calculations.producedQty || 0);

  const formatSourceText = (allocations) => {
    const text = (allocations || [])
      .filter(a => Number(a.qty) !== 0)
      .map(a => {
        const companyId = (a.companyId?._id || a.companyId)?.toString();
        const name = companyNameMap.get(companyId) || a.companyId?.name || "Company";
        const q = Number(a.qty) || 0;
        return `${name} ${q >= 0 ? `+${q}` : q}`;
      })
      .join(", ");
    return text || "-";
  };

  const allEntries = [...(plan.qtyEntries || [])]
    .sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));

  let orderEntries = allEntries.filter(e =>
    e.subType === "order" &&
    e.type !== "opening" &&
    e.type !== "carried" &&
    !e.opening
  );
  const rawOrderSum = orderEntries.filter(e => !e.isDeleted).reduce((sum, e) => sum + Number(e.qty || 0), 0);
  if (
    initialOrder > 0 &&
    orderEntries.length > 0 &&
    !orderEntries[0].isDeleted &&
    Number(orderEntries[0].qty || 0) === initialOrder &&
    initialOrder + rawOrderSum > currentOrder
  ) {
    orderEntries = orderEntries.slice(1);
  }
  const readyEntries = allEntries.filter(e => e.subType === "ready" || e.subType === "carried");

  let runningOrder = initialOrder;
  let activeOrderSum = 0;
  const orderHistory = [
    {
      sr: 1,
      at: plan.createdAt || plan.planDate,
      type: "Opening balance",
      rawType: "opening",
      displayQty: String(initialOrder),
      balance: initialOrder - initialReady,
      isDeleted: false
    }
  ];

  orderEntries.forEach((entry) => {
    const qty = Number(entry.qty) || 0;
    const isDeleted = !!entry.isDeleted;
    if (!isDeleted) {
      runningOrder += qty;
      activeOrderSum += qty;
    }
    orderHistory.push({
      _id: entry._id,
      sr: orderHistory.length + 1,
      at: entry.at,
      type: entry.type === "edit-adjustment" ? "Correction" : "Added",
      rawType: entry.type || "add",
      displayQty: qty >= 0 ? `+${qty}` : String(qty),
      balance: runningOrder - initialReady,
      isDeleted
    });
  });

  let runningReady = initialReady;
  let activeReadySum = 0;
  let totalRejectionQty = 0;
  const totalAllocMap = new Map();

  const addAllocations = (allocations) => {
    for (const a of (allocations || [])) {
      const q = Number(a.qty) || 0;
      if (q === 0) continue;
      const companyId = (a.companyId?._id || a.companyId)?.toString() || "default";
      const name = companyNameMap.get(companyId) || a.companyId?.name || "Company";
      totalAllocMap.set(companyId, {
        label: name,
        qty: (totalAllocMap.get(companyId)?.qty || 0) + q
      });
    }
  };

  addAllocations(plan.stockAllocationInitial);

  const readyHistory = [
    {
      sr: 1,
      at: plan.createdAt || plan.planDate,
      type: "Opening balance",
      rawType: "opening",
      displayQty: String(initialReady),
      rejectionBoxes: 0,
      rejectionLooseQty: 0,
      rejectionQty: 0,
      usedFromText: formatSourceText(plan.stockAllocationInitial),
      balance: currentOrder - initialReady,
      isDeleted: false
    }
  ];

  readyEntries.forEach((entry) => {
    const qty = getReadyEntryQty(plan, entry);
    const isDeleted = !!entry.isDeleted;
    const rejQty = Number(entry.rejectionQty) || 0;
    if (!isDeleted) {
      runningReady += qty;
      activeReadySum += qty;
      totalRejectionQty += rejQty;
      addAllocations(entry.stockAllocation);
    }
    readyHistory.push({
      _id: entry._id,
      sr: readyHistory.length + 1,
      at: entry.at,
      type: entry.type === "edit-adjustment" ? "Correction" : (entry.subType === "carried" ? "Carried" : "Added"),
      rawType: entry.type || "add",
      displayQty: qty >= 0 ? `+${qty}` : String(qty),
      rejectionBoxes: Number(entry.rejectionBoxes) || 0,
      rejectionLooseQty: Number(entry.rejectionLooseQty ?? entry.rejectionQty) || 0,
      rejectionQty: rejQty,
      usedFromText: formatSourceText(entry.stockAllocation),
      balance: currentOrder - runningReady,
      isDeleted
    });
  });

  const totalUsedFromList = Array.from(totalAllocMap.values()).filter(item => item.qty !== 0);
  const totalUsedFromText = totalUsedFromList.length > 0
    ? totalUsedFromList.map(item => `${item.label} ${item.qty}`).join(", ")
    : "-";

  return {
    orderHistory,
    readyHistory,
    orderSummary: {
      opening: initialOrder,
      totalAdded: activeOrderSum,
      current: currentOrder
    },
    readySummary: {
      opening: initialReady,
      totalAdded: activeReadySum,
      rejectionQty: totalRejectionQty,
      current: currentReady,
      totalUsedFromText
    }
  };
};

const serializePrintingPlan = async (plan, context = {}) => {
  const rawPlan = typeof plan.toObject === "function" ? plan.toObject() : plan;
  const bottlePerBoxMasters = context.bottlePerBoxMasters || await BottlePerBox.find({ isDeleted: { $ne: true } })
    .select("_id plainBottleName bottleName bottleNames bottlePerBox")
    .lean();
  const boxQtyByAlias = context.boxQtyByAlias || await getBottlePerBoxByAlias([rawPlan], bottlePerBoxMasters);
  const boxQty = getEffectivePrintingBpb(rawPlan, boxQtyByAlias.get(String(rawPlan.bottleName || "").trim().toUpperCase()));
  const calculations = getPrintingPlanCalculations({ ...rawPlan, boxQty });
  const allocationIds = [
    ...(rawPlan.stockAllocation || []).map(allocation => allocation.companyId?._id || allocation.companyId),
    ...(rawPlan.stockAllocationInitial || []).map(allocation => allocation.companyId?._id || allocation.companyId),
    ...(rawPlan.qtyEntries || []).flatMap(entry => (entry.stockAllocation || []).map(allocation => allocation.companyId?._id || allocation.companyId))
  ].filter(Boolean);
  const companies = allocationIds.length > 0
    ? await Company.find({ _id: { $in: allocationIds } }).select("_id name").lean()
    : [];
  const companyNameMap = new Map(companies.map(company => [company._id.toString(), company.name]));
  const isPlain = (rawPlan.coatingShade || "").trim().toUpperCase() === "PLAIN";
  const hasStockAdjustment = !isPlain && getPrintingStockAdjustmentQty(rawPlan) !== null;
  if (isPlain) {
    await resolveEffectivePlanSplits(rawPlan, null, true);
  }
  const stockContext = isPlain
    ? await getBottleSourcesInfo(rawPlan.bottleName, rawPlan.companyId, rawPlan.planDate, rawPlan._id, {
      useResolvedBottleDoc: true,
      includeNonSupplierSources: true
    })
    : null;
  const stockCache = new Map();
  const hasImpStock = !isPlain && !hasStockAdjustment && hasImportedStock(rawPlan.importedStock);
  // Imported stock represents the starting amount; ready and rejected quantities consume it.
  const effectiveImpStock = getImportedStockBalance(
    rawPlan.importedStock,
    calculations.producedQty,
    calculations.readyRejectionQty
  );
  
  // For non-PLAIN (lacquer) shades, use the same authoritative variant-specific stock calculation
  // This ensures variant-wise stock is correctly matched
  let coatedStockAvailable;
  if (isPlain) {
    coatedStockAvailable = await getLivePrintingStock(rawPlan, stockCache, false);
  } else if (hasImpStock) {
    coatedStockAvailable = effectiveImpStock;
  } else {
    const reqMemo = {
      lacquerRecords: new Map(),
      printingRecords: new Map(),
      identities: new Map(),
      canonicalBottles: new Map(),
      companies: new Map(),
      poolBottles: new Map(),
      shrenoStatus: new Map()
    };
    const coatedRes = await calculateCoatedStockLines(rawPlan, null, null, reqMemo);
    const adjustedCoatedRes = getPrintingStockWithAdjustment(rawPlan, coatedRes);
    coatedStockAvailable = adjustedCoatedRes.selectedAvailable;
  }
  const plainStockWarnings = (!hasImpStock && isPlain) ? await getPlainStockWarnings([rawPlan], stockCache) : new Map();
  const plainStockWarning = hasImpStock
    ? (Number(calculations.orderQty || 0) > effectiveImpStock
      ? { hasWarning: true, plainStock: effectiveImpStock, tooltip: `Order (${calculations.orderQty}) exceeds imported stock (${effectiveImpStock})` }
      : null)
    : (plainStockWarnings.get(rawPlan._id.toString()) || null);
  const displayedPlainBottleStock = Number(coatedStockAvailable) || 0;
  const stockAllocation = !isPlain &&
    Array.isArray(rawPlan.stockAllocation) &&
    rawPlan.stockAllocation.some(allocation => allocation.bottleId || allocation.bottleName)
    ? rawPlan.stockAllocation
    : calculations.stockAllocation;
  let bottleBreakdownData = context.bottleBreakdown;
  if (!bottleBreakdownData) {
    [bottleBreakdownData] = await computePlanBottleBreakdowns([{
      ...rawPlan,
      boxQty,
      producedQty: calculations.producedQty
    }], {
      quantitySelector: row => row.producedQty,
      bottlePerBoxMasters
    });
  }
  const readyBoxFields = bottleBreakdownData || getReadyBoxFields({ ...rawPlan, boxQty, producedQty: calculations.producedQty });
  return {
    ...rawPlan,
    ...calculations,
    stockAllocation,
    ...readyBoxFields,
    ...(bottleBreakdownData || {}),
    readyRejectionQty: (rawPlan.qtyEntries || [])
      .filter(entry => !entry.isDeleted && (entry.subType === "ready" || entry.subType === "carried"))
      .reduce((sum, entry) => sum + (Number(entry.rejectionQty) || 0), 0),
    boxQty,
    readyQty: calculations.producedQty,
    sentToReadyQty: Number(rawPlan.sentToReadyQty || 0),
    dispatchPendingQty: Math.max(0, Number(calculations.producedQty || 0) - Number(rawPlan.soldQty || 0)),
    dispatchBalance: Math.max(0, Number(calculations.producedQty || 0) - Number(rawPlan.soldQty || 0)),
    plainBottleStock: displayedPlainBottleStock,
    plainBottleStockDisplay: displayedPlainBottleStock,
    coatedStockAvailable: displayedPlainBottleStock,
    plainStock: displayedPlainBottleStock,
    livePlainStock: displayedPlainBottleStock,
    availableStock: displayedPlainBottleStock,
    plainStockWarning,
    badgeText: plainStockWarning?.badgeText || '',
    badgeCompanies: plainStockWarning?.badgeCompanies || [],
    quantityHistory: buildPrintingQtyHistory(rawPlan, companyNameMap),
    history: buildPrintingPlanHistory(rawPlan, companyNameMap),
    stockContext,
    bottleSplits: (bottleBreakdownData?.bottleBreakdown?.length > 0)
      ? bottleBreakdownData.bottleBreakdown
      : (rawPlan.bottleSplits && rawPlan.bottleSplits.length > 0)
        ? rawPlan.bottleSplits
        : [{
          bottleId: rawPlan.bottleId || null,
          bottleName: rawPlan.bottleName,
          qty: calculations.producedQty || 0,
          bottlePerBox: boxQty || null,
          readyBoxes: readyBoxFields.readyBoxes || 0,
          looseQty: readyBoxFields.looseQty || 0
        }],
    bottlePerBoxLines: bottleBreakdownData?.bottlePerBoxLines || (
      (rawPlan.bottleSplits || []).filter(b => (Number(b.qty) || 0) > 0).length > 1
        ? (rawPlan.bottleSplits || []).filter(b => (Number(b.qty) || 0) > 0).map(b => `${b.bottleName} – ${b.bottlePerBox}`)
        : [boxQty ? String(boxQty) : '']
    ),
    readyBoxesLines: bottleBreakdownData?.readyBoxesLines || (
      (rawPlan.bottleSplits || []).filter(b => (Number(b.qty) || 0) > 0).length > 1
        ? (rawPlan.bottleSplits || []).filter(b => (Number(b.qty) || 0) > 0).map(b => `${b.bottleName}: ${b.readyBoxes} box${b.looseQty ? ' (' + b.looseQty + ' loose)' : ''}`)
        : []
    )
  };
};

const serializePrintingPlans = async plans => {
  const rawPlans = plans.map(plan => typeof plan.toObject === "function" ? plan.toObject() : plan);
  const bottlePerBoxMasters = await getOrLoadMaster("bottlePerBox:all", () =>
    BottlePerBox.find({ isDeleted: { $ne: true } }).lean()
  );
  const boxQtyByAlias = await getBottlePerBoxByAlias(rawPlans, bottlePerBoxMasters);
  const rowsForBreakdown = rawPlans.map(plan => {
    const boxQty = getEffectivePrintingBpb(plan, boxQtyByAlias.get(String(plan.bottleName || "").trim().toUpperCase()));
    const calculations = getPrintingPlanCalculations({ ...plan, boxQty });
    return { ...plan, boxQty, producedQty: calculations.producedQty };
  });
  const breakdowns = await computePlanBottleBreakdowns(rowsForBreakdown, {
    quantitySelector: row => row.producedQty,
    bottlePerBoxMasters
  });
  return Promise.all(rawPlans.map((plan, index) => serializePrintingPlan(plan, {
    boxQtyByAlias,
    bottlePerBoxMasters,
    bottleBreakdown: breakdowns[index]
  })));
};

const normalizeSourceIds = (sources, fallbackCompanyId) => {
  const values = Array.isArray(sources)
    ? sources
    : (typeof sources === "string" ? sources.split(",") : []);
  const ids = values.map(source => (source?._id || source)?.toString()).filter(Boolean);
  if (ids.length === 0 && fallbackCompanyId) ids.push((fallbackCompanyId._id || fallbackCompanyId).toString());
  return Array.from(new Set(ids));
};

const allocateReturnedPrintingQty = (quantity, allocations) => {
  let remaining = Math.abs(quantity);
  const returned = [];
  for (const allocation of allocations.filter(item => Number(item.qty) > 0)) {
    if (remaining === 0) break;
    const qty = Math.min(remaining, Number(allocation.qty) || 0);
    if (qty > 0) {
      returned.push({ companyId: allocation.companyId, qty: -qty });
      remaining -= qty;
    }
  }
  if (remaining > 0) {
    const error = new Error("Ready Qty correction exceeds the allocated ready quantity.");
    error.statusCode = 400;
    throw error;
  }
  return returned;
};

const updateLinkedLacquerOrder = async (
  plan,
  orderQty,
  session,
  { orderQtyDeltaEntry = null, removeOrderQtyEntry = null, linkOnly = false } = {}
) => {
  let lacquerPlan = null;
  let lacquerPlanNeedsRelink = false;
  const isPlainShade = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
  if (plan.lacquerPlanId) {
    let lacquerFind = LacquerPlan.findById(plan.lacquerPlanId);
    if (session) lacquerFind = lacquerFind.session(session);
    lacquerPlan = await lacquerFind;
    if (isPlainShade && (!lacquerPlan || lacquerPlan.isDeleted || lacquerPlan.isArchived || lacquerPlan.isSoftRemoved || lacquerPlan.isSibling)) {
      return;
    }
    if (!lacquerPlan || lacquerPlan.isDeleted || lacquerPlan.isArchived || lacquerPlan.isSoftRemoved || lacquerPlan.isSibling) {
      lacquerPlanNeedsRelink = true;
    } else if (isPlainShade && plan.planDate) {
      const { start, end } = getLacquerPrintingDayRange(plan.planDate);
      const lacquerDate = new Date(lacquerPlan.planDate);
      lacquerPlanNeedsRelink = lacquerDate < start || lacquerDate > end;
    } else {
      const printingIdentity = await buildLacquerPrintingIdentity(plan, session, { includeDate: isPlainShade });
      const lacquerIdentity = await buildLacquerPrintingIdentity(lacquerPlan, session, { includeDate: isPlainShade });
      lacquerPlanNeedsRelink = !printingIdentity || printingIdentity !== lacquerIdentity;
    }
  }
  if (lacquerPlanNeedsRelink) lacquerPlan = null;
  if (!lacquerPlan || lacquerPlanNeedsRelink) {
    if (plan.planDate && plan.companyId && plan.brandId) {
      const identity = await buildLacquerPrintingIdentity(plan, session, { includeDate: isPlainShade });
      if (identity) {
        const dateFilter = isPlainShade
          ? (() => {
            const { start, end } = getLacquerPrintingDayRange(plan.planDate);
            return { $gte: start, $lte: end };
          })()
          : undefined;
        let candidatesQuery = LacquerPlan.find({
          ...(dateFilter ? { planDate: dateFilter } : {}),
          companyId: plan.companyId,
          brandId: plan.brandId,
          isDeleted: { $ne: true },
          isArchived: { $ne: true },
          isSoftRemoved: { $ne: true },
          isSibling: { $ne: true }
        });
        if (session) candidatesQuery = candidatesQuery.session(session);
        const candidates = await candidatesQuery;
        const matches = [];
        for (const candidate of candidates) {
          if (isPrintingProcess(candidate.process) &&
            await buildLacquerPrintingIdentity(candidate, session, { includeDate: isPlainShade }) === identity) {
            matches.push(candidate);
          }
        }

        if (matches.length > 0) {
          let linkedPlansQuery = PrintingPlan.find({
            lacquerPlanId: { $in: matches.map(candidate => candidate._id) },
            _id: { $ne: plan._id },
            isDeleted: { $ne: true },
          }).select("lacquerPlanId");
          if (session) linkedPlansQuery = linkedPlansQuery.session(session);
          const alreadyLinkedIds = new Set(
            (await linkedPlansQuery.lean()).map(linkedPlan => linkedPlan.lacquerPlanId.toString())
          );
          for (let index = matches.length - 1; index >= 0; index -= 1) {
            if (alreadyLinkedIds.has(matches[index]._id.toString())) matches.splice(index, 1);
          }
        }

        matches.sort((left, right) =>
          new Date(left.planDate || left.createdAt || 0) - new Date(right.planDate || right.createdAt || 0) ||
          new Date(left.createdAt || 0) - new Date(right.createdAt || 0) ||
          String(left._id).localeCompare(String(right._id))
        );
        if (isPlainShade && matches.length > 1) {
          const error = new Error("Cannot sync Printing Order Qty because multiple matching Lacquer Plans were found.");
          error.statusCode = 409;
          throw error;
        }
        if (matches.length > 0) {
          lacquerPlan = matches[0];
          plan.lacquerPlanId = lacquerPlan._id;
          plan.lacquerCoatingCompletedQty = getStockCoatedQty(lacquerPlan);
          await plan.save(session ? { session } : undefined);
        }
      }
    }
  }
  if (!lacquerPlan || lacquerPlan.isDeleted) return;
  if (linkOnly) return;
  if (
    !orderQtyDeltaEntry &&
    !removeOrderQtyEntry &&
    await isShrenoPrintingPlan(plan, session)
  ) return;

  reconcileOrderQtyHistory(lacquerPlan, orderQtyDeltaEntry || removeOrderQtyEntry || {});
  const coatedQty = getCoatingCompletedQty(lacquerPlan);
  const activeOrderEntries = (lacquerPlan.qtyEntries || [])
    .filter(entry => !entry.isDeleted && (entry.subType === "order" || entry.type === "orderQty" || (entry.type === "edit-adjustment" && entry.subType === "order")))
    .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);

  const initializeLacquerOrderInitial = () => {
    if (lacquerPlan.orderQtyInitial === null || lacquerPlan.orderQtyInitial === undefined) {
      lacquerPlan.orderQtyInitial = (Number(lacquerPlan.orderQty) || 0) - activeOrderEntries;
    }
  };

  let mirroredEntryHandled = false;
  if (orderQtyDeltaEntry) {
    initializeLacquerOrderInitial();
    const delta = Number(orderQtyDeltaEntry.qty);
    const nextOrderQty = (Number(lacquerPlan.orderQty) || 0) + delta;
    if (!Number.isInteger(delta) || delta === 0 || nextOrderQty < 0) {
      const error = new Error("Order quantity cannot reduce the linked Lacquer total below zero.");
      error.statusCode = 400;
      throw error;
    }
    lacquerPlan.qtyEntries = Array.isArray(lacquerPlan.qtyEntries) ? lacquerPlan.qtyEntries : [];
    lacquerPlan.qtyEntries.push({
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
    lacquerPlan.orderQty = nextOrderQty;
    lacquerPlan.balanceToMake = calculateBalanceToMake(nextOrderQty, coatedQty);
    lacquerPlan.status = nextOrderQty > 0 && coatedQty >= nextOrderQty;
    if (Number(lacquerPlan.boxQty) > 0) {
      lacquerPlan.noOfBoxes = Math.ceil(nextOrderQty / Number(lacquerPlan.boxQty));
    }
    await lacquerPlan.save(session ? { session } : undefined);
    return;
  }

  if (removeOrderQtyEntry) {
    const mirroredEntry = (lacquerPlan.qtyEntries || []).find(entry =>
      entry._id?.toString() === removeOrderQtyEntry._id?.toString() &&
      entry.subType === "order" &&
      !entry.isDeleted
    );
    if (mirroredEntry) {
      initializeLacquerOrderInitial();
      const delta = Number(removeOrderQtyEntry.qty) || 0;
      const nextOrderQty = (Number(lacquerPlan.orderQty) || 0) - delta;
      if (nextOrderQty < 0) {
        const error = new Error("Removing this entry would reduce the linked Lacquer total below zero.");
        error.statusCode = 400;
        throw error;
      }
      mirroredEntry.isDeleted = true;
      mirroredEntry.deletedAt = removeOrderQtyEntry.deletedAt || new Date();
      mirroredEntry.deletedBy = removeOrderQtyEntry.deletedBy || removeOrderQtyEntry.by || "unknown";
      lacquerPlan.orderQty = nextOrderQty;
      lacquerPlan.balanceToMake = calculateBalanceToMake(nextOrderQty, coatedQty);
      lacquerPlan.status = nextOrderQty > 0 && coatedQty >= nextOrderQty;
      if (Number(lacquerPlan.boxQty) > 0) {
        lacquerPlan.noOfBoxes = Math.ceil(nextOrderQty / Number(lacquerPlan.boxQty));
      }
      await lacquerPlan.save(session ? { session } : undefined);
      mirroredEntryHandled = true;
    }
  }

  if (mirroredEntryHandled) return;

  const orderQtyInitial = orderQty - activeOrderEntries;
  if (orderQtyInitial < 0) {
    const error = new Error("Printing Order Qty cannot be lower than the linked Lacquer Order Qty history.");
    error.statusCode = 400;
    throw error;
  }
  lacquerPlan.orderQty = orderQty;
  lacquerPlan.orderQtyInitial = orderQtyInitial;
  lacquerPlan.balanceToMake = calculateBalanceToMake(orderQty, coatedQty);
  lacquerPlan.status = orderQty > 0 && coatedQty >= orderQty;
  if (Number(lacquerPlan.boxQty) > 0) {
    lacquerPlan.noOfBoxes = Math.ceil(orderQty / Number(lacquerPlan.boxQty));
  }
  await lacquerPlan.save({ session });
};

const relinkNewPrintingPlan = async (plan, userId = null) => {
  if (plan.lacquerPlanId || (plan.coatingShade || "").trim().toUpperCase() === "PLAIN") return;
  const orderQty = Number(plan.orderQty) || 0;
  const orderQtyDeltaEntry = orderQty > 0
    ? {
      _id: new mongoose.Types.ObjectId(),
      qty: orderQty,
      at: plan.createdAt || new Date(),
      by: userId?.toString(),
      note: "Re-added from Printing Plan"
    }
    : null;
  await updateLinkedLacquerOrder(plan, orderQty, null, {
    orderQtyDeltaEntry,
    linkOnly: !orderQtyDeltaEntry
  });
};

const addPrintingQtyEntry = async (req, res, subType) => {
  try {
    const plan = await PrintingPlan.findById(req.params.id);
    if (!plan || plan.isDeleted) {
      return res.status(404).json({ success: false, message: "Printing Plan not found." });
    }

    const isPlain = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
    const isMultiLineRequest = Array.isArray(req.body.lines) && req.body.lines.length > 0;

    if (subType === "ready" && isMultiLineRequest) {
      const clientLines = req.body.lines;
      const usedLines = clientLines.filter(l => Number(l.qty) !== 0 || Number(l.rejectionBoxes) > 0 || Number(l.rejectionLooseQty) > 0);
      if (usedLines.length === 0) {
        return res.status(400).json({ success: false, message: "Enter a non-zero whole quantity or valid rejection quantity for at least one line." });
      }
      for (const l of usedLines) {
        const lQty = Number(l.qty) || 0;
        const lBoxes = Number(l.rejectionBoxes) || 0;
        const lLoose = Number(l.rejectionLooseQty) || 0;
        if (!Number.isInteger(lQty) || !Number.isInteger(lBoxes) || lBoxes < 0 || !Number.isInteger(lLoose) || lLoose < 0) {
          return res.status(400).json({ success: false, message: `Invalid quantities entered for line ${l.label || l.bottleName || ''}.` });
        }
        if (lQty < 0 && (lBoxes > 0 || lLoose > 0)) {
          return res.status(400).json({ success: false, message: "Rejection Qty cannot be added when subtracting quantity." });
        }
      }

      const plainBottleName = plan.plainBottle || plan.bottleName;
      const companyId = plan.companyId?.toString();
      const lockKey = isPlain ? await acquirePoolLock(companyId, plainBottleName) : null;

      try {
        const freshPlan = await PrintingPlan.findById(req.params.id);
        const entryDateObj = req.body.date ? new Date(req.body.date) : (freshPlan.planDate ? new Date(freshPlan.planDate) : new Date());

        let stockRes;
        let coatedStockBefore = null;
        if (isPlain) {
          const canonicalBottle = await resolveCanonicalPlainBottle(plainBottleName, companyId);
          const planSources = Array.from(new Set([
            companyId,
            ...(freshPlan.stockSources || []).map(s => (s._id || s).toString())
          ])).filter(Boolean);

          stockRes = await computeLivePlainStock(
            canonicalBottle,
            planSources,
            entryDateObj,
            freshPlan._id,
            null,
            { includeNonSupplierSources: true }
          );
        } else {
          const coatedRes = getPrintingStockWithAdjustment(
            freshPlan,
            await calculateCoatedStockLines(freshPlan, null)
          );
          if (getPrintingStockAdjustmentQty(freshPlan) !== null) {
            coatedStockBefore = Number(coatedRes.selectedAvailable);
          }
          stockRes = {
            lines: coatedRes.lines,
            available: coatedRes.available,
            hasConnections: coatedRes.hasConnections
          };
        }

        const linesMap = new Map((stockRes.lines || []).map(l => [l.key, l]));
        const currentProducedQty = Number(freshPlan.producedQty) || 0;

        const activeReadyEntries = (freshPlan.qtyEntries || []).filter(e => !e.isDeleted && e.subType === 'ready');
        const lineProducedMap = new Map();
        if (Array.isArray(freshPlan.stockAllocation) && freshPlan.stockAllocation.length > 0) {
          freshPlan.stockAllocation.forEach(sa => {
            const sCid = (sa.companyId?._id || sa.companyId)?.toString();
            const sBid = (sa.bottleId?._id || sa.bottleId)?.toString();
            const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
            lineProducedMap.set(key, (lineProducedMap.get(key) || 0) + (Number(sa.qty) || 0));
            lineProducedMap.set(sCid, (lineProducedMap.get(sCid) || 0) + (Number(sa.qty) || 0));
          });
        } else {
          activeReadyEntries.forEach(entry => {
            if (entry.stockAllocation && Array.isArray(entry.stockAllocation) && entry.stockAllocation.length > 0) {
              entry.stockAllocation.forEach(sa => {
                const sCid = (sa.companyId?._id || sa.companyId)?.toString();
                const sBid = (sa.bottleId?._id || sa.bottleId)?.toString();
                const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
                lineProducedMap.set(key, (lineProducedMap.get(key) || 0) + (Number(sa.qty) || 0));
                lineProducedMap.set(sCid, (lineProducedMap.get(sCid) || 0) + (Number(sa.qty) || 0));
              });
            } else {
              const sCid = (entry.companyId?._id || entry.companyId || companyId)?.toString();
              const sBid = (entry.bottleId?._id || entry.bottleId)?.toString();
              const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
              lineProducedMap.set(key, (lineProducedMap.get(key) || 0) + (Number(entry.qty) || 0));
              lineProducedMap.set(sCid, (lineProducedMap.get(sCid) || 0) + (Number(entry.qty) || 0));
            }
          });
        }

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
            if (lockKey) releasePoolLock(lockKey);
            return res.status(400).json({ success: false, message: `Bottle could not be resolved for line ${l.label || l.bottleName}.` });
          }
          const bpb = getPrintingBottleBpb(
            freshPlan,
            targetDoc,
            !stockRes.hasConnections,
            Number(l.bottlePerBox) || 0
          );
          if (!bpb || bpb <= 0) {
            if (lockKey) releasePoolLock(lockKey);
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
            const producedSoFar = lineProducedMap.get(lineKey) ?? (lineProducedMap.get(l.companyId) ?? (liveLine?.isDefault ? currentProducedQty : 0));
            if (Math.abs(lQty) > producedSoFar) {
              if (lockKey) releasePoolLock(lockKey);
              return res.status(400).json({
                success: false,
                message: `Cannot subtract ${Math.abs(lQty)} from ${l.label || l.bottleName}. Only ${producedSoFar} previously printed on this line.`
              });
            }
          } else if (!stockRes?.isPriorToOpening && (lQty > 0 || lRejectionQty > 0)) {
            if (lQty + lRejectionQty > lineAvailable) {
              if (lockKey) releasePoolLock(lockKey);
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

        const totalAddedReady = preparedLines.reduce((sum, l) => sum + l.qty, 0);
        const newProducedQty = currentProducedQty + totalAddedReady;
        if (newProducedQty < 0) {
          if (lockKey) releasePoolLock(lockKey);
          return res.status(400).json({ success: false, message: "Ready (Printed) quantity cannot reduce the total below zero." });
        }

        const alreadySent = Number(freshPlan.sentToReadyQty || 0);
        if (newProducedQty < alreadySent) {
          if (lockKey) releasePoolLock(lockKey);
          return res.status(400).json({ success: false, message: `${alreadySent} already sent to Ready To Dispatch` });
        }

        if (freshPlan.orderQtyInitial === null || freshPlan.orderQtyInitial === undefined) {
          const activeOrderQty = (freshPlan.qtyEntries || [])
            .filter(entry => !entry.isDeleted && entry.subType === 'order')
            .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
          freshPlan.orderQtyInitial = (Number(freshPlan.orderQty) || 0) - activeOrderQty;
        }
        if (freshPlan.producedQtyInitial === null || freshPlan.producedQtyInitial === undefined) {
          const activeReadyQty = (freshPlan.qtyEntries || [])
            .filter(entry => !entry.isDeleted && entry.subType === 'ready')
            .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
          freshPlan.producedQtyInitial = currentProducedQty - activeReadyQty;
        }

        // Track deduction delta for PLAIN shade: only deduct the net change, not the total
        let stockDeductionDelta = 0;
        if (isPlain) {
          const previousProducedQty = Number(freshPlan.producedQty) || 0;
          stockDeductionDelta = newProducedQty - previousProducedQty;
        }

        let runningReadyAcc = currentProducedQty;
        for (const l of preparedLines) {
          runningReadyAcc += l.qty;
          const entry = {
            type: 'added',
            subType: 'ready',
            qty: l.qty,
            rejectionQty: l.rejectionQty,
            rejectionSeparate: true,
            rejectionBoxes: l.rejectionBoxes,
            rejectionLooseQty: l.rejectionLooseQty,
            at: entryDateObj,
            by: req.user?.email || req.user?.name || 'unknown',
            note: req.body.note || '',
            runningTotal: runningReadyAcc,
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

        freshPlan.producedQty = newProducedQty;
        freshPlan.balanceToMake = calculateBalanceToMake(freshPlan.orderQty, newProducedQty);
        const isCompleted = (freshPlan.orderQty || 0) > 0 && newProducedQty >= (freshPlan.orderQty || 0);
        freshPlan.status = isCompleted;

        // Recompute bottleSplits from all active ready entries
        const allActiveReady = (freshPlan.qtyEntries || []).filter(e => !e.isDeleted && e.subType === 'ready');
        const bottleGroupMap = new Map();
        for (const e of allActiveReady) {
          const bId = (e.bottleId?._id || e.bottleId)?.toString() || null;
          const bName = e.bottleName || freshPlan.bottleName;
          const k = bId || bName;
          if (!bottleGroupMap.has(k)) {
            bottleGroupMap.set(k, {
              bottleId: bId,
              bottleName: bName,
              bottlePerBox: Number(e.bottlePerBox) || null,
              qty: 0
            });
          }
          bottleGroupMap.get(k).qty += Number(e.qty) || 0;
        }

        if (bottleGroupMap.size > 0) {
          const splits = [];
          for (const bg of bottleGroupMap.values()) {
            const doc = await resolveBottlePerBoxDoc(bg.bottleId || bg.bottleName);
            const bpb = Number(doc?.bottlePerBox) > 0 ? Number(doc.bottlePerBox) : (Number(bg.bottlePerBox) > 0 ? Number(bg.bottlePerBox) : Number(freshPlan.boxQty) || 0);
            const rBoxes = bpb > 0 ? Math.floor(bg.qty / bpb) : 0;
            const lQty = bpb > 0 ? (bg.qty % bpb) : bg.qty;
            splits.push({
              bottleId: bg.bottleId,
              bottleName: bg.bottleName,
              bottlePerBox: bpb || null,
              qty: bg.qty,
              readyBoxes: rBoxes,
              looseQty: lQty
            });
          }
          freshPlan.bottleSplits = splits;
          freshPlan.readyBoxes = splits.reduce((sum, b) => sum + (b.readyBoxes || 0), 0);
          freshPlan.looseQty = splits.reduce((sum, b) => sum + (b.looseQty || 0), 0);
          freshPlan.readyBoxesLines = splits.length > 1
            ? splits.map(b => `${b.readyBoxes} (${b.bottleName}) · Loose: ${b.looseQty}`)
            : [];
          freshPlan.bottlePerBoxLines = splits.length > 1
            ? splits.map(b => b.bottlePerBox ? `${b.bottlePerBox} (${b.bottleName})` : `Missing Bottle Per Box master (${b.bottleName})`)
            : splits.map(b => b.bottlePerBox ? String(b.bottlePerBox) : `Missing Bottle Per Box master (${b.bottleName})`);
          freshPlan.stockAllocation = splits.map(b => ({
            companyId: new mongoose.Types.ObjectId(companyId),
            bottleId: b.bottleId,
            bottleName: b.bottleName,
            qty: b.qty,
            bottlePerBox: b.bottlePerBox
          }));
        } else {
          const readyBoxFields = getReadyBoxFields({ ...freshPlan.toObject(), boxQty: Number(freshPlan.boxQty) || preparedLines[0]?.bpb || 0, producedQty: newProducedQty });
          freshPlan.readyBoxes = readyBoxFields.readyBoxes;
        }

        freshPlan.isEditedAfterImport = true;
        freshPlan.lastEditedAt = new Date();

        await refreshSingleBottlePrintingBoxSnapshots(freshPlan);
        if (isPlain) {
          const existingSources = new Set((freshPlan.stockSources || []).map(s => (s._id || s).toString()));
          preparedLines.forEach(l => {
            if (l.companyId && !existingSources.has(l.companyId.toString())) {
              freshPlan.stockSources.push(new mongoose.Types.ObjectId(l.companyId));
              existingSources.add(l.companyId.toString());
            }
          });

          await resolveEffectivePlanSplits(freshPlan, null, true);

          // Store delta for stock deduction tracking: accumulate previous delta to track total deduction
          if (!freshPlan.deductionDeltaHistory) {
            freshPlan.deductionDeltaHistory = [];
          }
          if (stockDeductionDelta !== 0) {
            freshPlan.deductionDeltaHistory.push({
              at: new Date(),
              delta: stockDeductionDelta,
              fromQty: currentProducedQty,
              toQty: newProducedQty
            });
          }
          // appliedStockDeduction now tracks TOTAL cumulative deduction (sum of all deltas)
          const totalCumulativeDeduction = (freshPlan.deductionDeltaHistory || []).reduce((sum, d) => sum + d.delta, 0);
          freshPlan.appliedStockDeduction = totalCumulativeDeduction;

          await freshPlan.save();
          await propagatePrintingChainUpdates(freshPlan);

          await syncPrintingPlanStockDeduction(freshPlan, newProducedQty, req.user?._id);

          const extraCompanyIds = [freshPlan.companyId, ...(freshPlan.stockSources || [])];
          await replayStockAllocations(
            plainBottleName,
            freshPlan.planDate,
            extraCompanyIds,
            req.user?._id,
            null,
            { useResolvedBottleDoc: true }
          );
          await recomputePlainStock(plainBottleName, companyId, req.user?._id);

          // Invalidate stock cache so the updated live stock is reflected immediately
          const { invalidateStockCache } = require("../utils/erpCache");
          invalidateStockCache();

          if (lockKey) releasePoolLock(lockKey);
        } else {
          await freshPlan.save();
        }
        await propagatePrintingChainUpdates(freshPlan);
        if (!isPlain && coatedStockBefore !== null) {
          const totalRejected = preparedLines.reduce((sum, line) => sum + line.rejectionQty, 0);
          await reconcileManualCoatedStockAfterReadyChange(
            freshPlan,
            coatedStockBefore,
            totalAddedReady + totalRejected
          );
        }

        const updated = await PrintingPlan.findById(req.params.id)
          .populate('companyId', 'name')
          .populate('brandId', 'name')
          .lean();
        return res.status(200).json({
          success: true,
          data: await serializePrintingPlan(updated),
          message: `Ready quantity updated to ${newProducedQty}`
        });
      } catch (err) {
        if (lockKey) releasePoolLock(lockKey);
        throw err;
      }
    }

    const quantity = Number(req.body.qty);
    const rejectionQty = Number(req.body.rejectionQty || 0);
    const rejectionBoxes = Number(req.body.rejectionBoxes || 0);
    const rejectionLooseQty = req.body.rejectionLooseQty === undefined ? rejectionQty : Number(req.body.rejectionLooseQty);
    const bottleId = req.body.bottleId;
    const bottleName = req.body.bottleName;
    if (!Number.isInteger(quantity)) {
      return res.status(400).json({ success: false, message: "Qty must be a whole number." });
    }
    if (!Number.isInteger(rejectionQty) || rejectionQty < 0 ||
      !Number.isInteger(rejectionBoxes) || rejectionBoxes < 0 ||
      !Number.isInteger(rejectionLooseQty) || rejectionLooseQty < 0 ||
      (subType !== "ready" && rejectionQty > 0) || (quantity < 0 && rejectionQty > 0)) {
      return res.status(400).json({ success: false, message: "Rejection Qty must be a non-negative whole quantity and is only allowed for positive Ready Qty." });
    }
    const entryDate = req.body.date ? new Date(req.body.date) : new Date();
    if (Number.isNaN(entryDate.getTime())) {
      return res.status(400).json({ success: false, message: "Entry date is invalid." });
    }
    const orderEntryId = subType === "order" ? new mongoose.Types.ObjectId() : null;
    reconcileOrderQtyHistory(plan, { at: entryDate, by: req.user?.email || req.user?.name || "unknown" });
    const rowBpbContext = await getPrintingRowBpbContext(plan);
    const rejectionBpb = rowBpbContext.useRowBpb
      ? rowBpbContext.bottlePerBox
      : Number(plan.boxQty) || 0;
    if (rejectionBoxes * rejectionBpb + rejectionLooseQty !== rejectionQty) {
      return res.status(400).json({ success: false, message: "Rejection boxes and loose bottles do not match the rejection quantity." });
    }
    const currentTotal = subType === "order" ? Number(plan.orderQty) || 0 : Number(plan.producedQty) || 0;
    if (subType === "ready") {
      initializeProducedQtyInitial(plan, currentTotal);
    }
    const nextTotal = currentTotal + quantity;
    if (nextTotal < 0) {
      return res.status(400).json({ success: false, message: `${subType === "order" ? "Order" : "Ready"} Qty cannot reduce the total below zero.` });
    }
    const alreadySent = Number(plan.sentToReadyQty || 0);
    if (subType === "ready" && nextTotal < alreadySent) {
      return res.status(400).json({ success: false, message: `${alreadySent} already sent to Ready To Dispatch` });
    }

    if (quantity === 0 && (subType !== "ready" || rejectionQty <= 0)) {
      return res.status(400).json({ success: false, message: "Enter a non-zero Ready Qty or rejection quantity." });
    }
    const carriedQtyForStock = (Boolean(plan.importedFromId) || Number(plan.carriedProducedQty || plan.carriedFromProducedQty || 0) > 0)
      ? (Number(plan.carriedProducedQty || plan.carriedFromProducedQty || plan.producedQtyInitial) || 0)
      : 0;
    const ownReadyNextTotal = Math.max(0, nextTotal - carriedQtyForStock);
    const currentCalculations = getPrintingPlanCalculations(plan);
    const hasStockAdjustment = !isPlain && getPrintingStockAdjustmentQty(plan) !== null;
    const manualCoatedStockBefore = subType === "ready" && hasStockAdjustment
      ? await calculateCoatedStock(plan, null)
      : null;
    const hasImpStock = !isPlain && !hasStockAdjustment && hasImportedStock(plan.importedStock);
    const effectiveImpStock = getImportedStockBalance(
      plan.importedStock,
      currentCalculations.producedQty,
      currentCalculations.readyRejectionQty
    );

    if (subType === "ready" && hasImpStock && (quantity > 0 || rejectionQty > 0)) {
      if (quantity + rejectionQty > effectiveImpStock) {
        return res.status(400).json({
          success: false,
          message: `Ready and rejected quantities exceed available imported stock. Available for this plan: ${effectiveImpStock}.`
        });
      }
    } else if (subType === "ready" && isPlain && (quantity > 0 || rejectionQty > 0)) {
      const requestSources = normalizeSourceIds(req.body.stockSources, plan.companyId);
      const availableStock = await computeLivePlainStock(
        plan.bottleName,
        requestSources,
        plan.planDate,
        plan._id
      );
      const priorRejectedQty = getPrintingReadyRejectionAllocations(plan)
        .reduce((sum, allocation) => sum + allocation.qty, 0);
      const stockUse = ownReadyNextTotal + priorRejectedQty + rejectionQty;
      if (!availableStock?.isPriorToOpening && stockUse > (Number(availableStock.available) || 0)) {
        return res.status(400).json({
          success: false,
          message: `Ready and rejected quantities exceed available plain stock. Available for this plan: ${Math.max(0, Number(availableStock.available) || 0)}.`
        });
      }
    }
    if (subType === "ready" && !hasImpStock && !isPlain && (quantity > 0 || rejectionQty > 0)) {
      const availableForEntry = await calculateCoatedStock(plan, null);
      if (quantity + rejectionQty > availableForEntry) {
        return res.status(400).json({ success: false, message: `Ready and rejected quantities exceed available coated stock. Available for this plan: ${availableForEntry}.` });
      }
    }

    let entryAllocation = [];
    if (subType === "ready" && !hasImpStock && isPlain) {
      const currentAllocation = getEntryAllocationTotals(plan, plan.stockAllocationInitial);
      const requestSources = normalizeSourceIds(req.body.stockSources, plan.companyId);
      const currentSources = normalizeSourceIds([
        ...(plan.stockSources || []),
        ...currentAllocation.map(allocation => allocation.companyId)
      ], plan.companyId);
      const stockSources = Array.from(new Set([...currentSources, ...requestSources]));

      if (quantity < 0) {
        entryAllocation = allocateReturnedPrintingQty(quantity, currentAllocation);
      } else {
        const submittedAllocation = Array.isArray(req.body.stockAllocation) ? req.body.stockAllocation : [];
        if (submittedAllocation.length > 0) {
          entryAllocation = submittedAllocation.map(allocation => ({
            companyId: allocation.companyId?._id || allocation.companyId,
            qty: Number(allocation.qty)
          }));
        } else if (quantity === 0) {
          entryAllocation = [];
        } else if (stockSources.length === 1) {
          entryAllocation = [{ companyId: stockSources[0], qty: quantity }];
        } else if (stockSources.length > 1) {
          const soleSource = (plan.companyId?._id || plan.companyId || stockSources[0])?.toString();
          entryAllocation = [{ companyId: soleSource, qty: quantity }];
        } else {
          return res.status(400).json({ success: false, message: "A stock split is required when multiple stock sources are selected." });
        }
        const splitTotal = entryAllocation.reduce((sum, allocation) => sum + allocation.qty, 0);
        if (entryAllocation.some(allocation => !Number.isInteger(allocation.qty) || allocation.qty < 0) || splitTotal !== quantity) {
          return res.status(400).json({ success: false, message: `Split must add up to ${quantity} (now ${splitTotal}).` });
        }
      }

      const { resolveBottlePerBoxDoc } = require('../utils/stockRecompute');
      let targetBottleDoc = null;
      if (bottleId) {
        targetBottleDoc = await resolveBottlePerBoxDoc(bottleId);
      } else if (bottleName) {
        targetBottleDoc = await resolveBottlePerBoxDoc(bottleName);
      } else {
        targetBottleDoc = await resolveBottlePerBoxDoc(plan.bottleName);
      }

      const targetBottlePerBox = getPrintingBottleBpb(
        plan,
        targetBottleDoc,
        rowBpbContext.useRowBpb,
        Number(plan.boxQty) || 0
      );
      if (isPlain && subType === "ready" && (!targetBottlePerBox || targetBottlePerBox <= 0)) {
        return res.status(400).json({
          success: false,
          message: `Bottle Per Box is missing for "${targetBottleDoc?.plainBottleName || targetBottleDoc?.bottleName || plan.bottleName}". Please set Bottle Per Box in master before adding entries.`
        });
      }

      plan.qtyEntries.push({
        type: "added",
        subType,
        qty: quantity,
        rejectionQty,
        rejectionSeparate: subType === "ready",
        rejectionBoxes,
        rejectionLooseQty,
        at: entryDate,
        by: req.user?.email || req.user?.name || "unknown",
        note: String(req.body.note || "").trim(),
        runningTotal: nextTotal,
        stockAllocation: entryAllocation.map(a => ({
          companyId: a.companyId,
          bottleId: targetBottleDoc?._id || null,
          qty: a.qty
        })),
        bottleId: targetBottleDoc?._id || null,
        bottleName: targetBottleDoc?.plainBottleName || targetBottleDoc?.bottleName || plan.bottleName,
        bottlePerBox: targetBottlePerBox,
        isDeleted: false
      });

      if (isPlain && subType === "ready") {
        await resolveEffectivePlanSplits(plan, null, true);
      }

      const finalAllocation = getEntryAllocationTotals(plan, plan.stockAllocationInitial);
      const validationSources = Array.from(new Set([
        ...stockSources,
        ...finalAllocation.map(allocation => allocation.companyId.toString())
      ]));
      const allocationForValidation = finalAllocation.length > 0
        ? finalAllocation
        : validationSources.map(companyId => ({ companyId, qty: 0 }));
      const allocationResult = await validateStockAllocation(
        plan.planDate,
        plan.bottleName,
        plan.companyId,
        validationSources,
        nextTotal,
        allocationForValidation,
        plan._id,
        null,
        plan.carriedStockAllocation,
        { useResolvedBottleDoc: true, includeNonSupplierSources: isPlain }
      );
      if (isPlain && rejectionQty > 0) {
        const sourceStock = await computeLivePlainStock(
          plan.bottleName,
          validationSources,
          plan.planDate,
          plan._id
        );
        const sourceAvailability = new Map(
          (sourceStock.sources || []).map(source => [
            source.companyId?.toString(),
            {
              available: Number(source.available) || 0,
              name: source.companyName || "Company"
            }
          ])
        );
        const sourceUsage = new Map();
        for (const allocation of allocationResult.stockAllocation) {
          const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
          if (companyId) {
            sourceUsage.set(companyId, (sourceUsage.get(companyId) || 0) + (Number(allocation.qty) || 0));
          }
        }
        for (const allocation of getPrintingReadyRejectionAllocations(plan)) {
          sourceUsage.set(
            allocation.companyId,
            (sourceUsage.get(allocation.companyId) || 0) + allocation.qty
          );
        }
        for (const [companyId, used] of sourceUsage) {
          if (sourceStock?.isPriorToOpening) continue;
          const source = sourceAvailability.get(companyId);
          if (!source || used > source.available) {
            const available = Math.max(0, source?.available || 0);
            const name = source?.name || "Selected stock source";
            return res.status(400).json({
              success: false,
              message: `Ready and rejected quantities exceed available plain stock from ${name}. Available for this plan: ${available}.`
            });
          }
        }
      }
      plan.stockSources = allocationResult.stockSources;
      plan.stockAllocation = allocationResult.stockAllocation;
    } else {
      let targetBottleDoc = null;
      if (bottleId) {
        targetBottleDoc = await resolveBottlePerBoxDoc(bottleId);
      } else if (bottleName) {
        targetBottleDoc = await resolveBottlePerBoxDoc(bottleName);
      } else {
        targetBottleDoc = await resolveBottlePerBoxDoc(plan.plainBottle || plan.bottleName);
      }
      const targetBpb = getPrintingBottleBpb(
        plan,
        targetBottleDoc,
        rowBpbContext.useRowBpb,
        Number(plan.boxQty) || 0
      );
      plan.qtyEntries.push({
        ...(orderEntryId ? { _id: orderEntryId } : {}),
        type: "added",
        subType,
        qty: quantity,
        rejectionQty,
        rejectionSeparate: subType === "ready",
        rejectionBoxes,
        rejectionLooseQty,
        at: entryDate,
        by: req.user?.email || req.user?.name || "unknown",
        note: String(req.body.note || "").trim(),
        runningTotal: nextTotal,
        bottleId: targetBottleDoc?._id || null,
        bottleName: targetBottleDoc?.plainBottleName || targetBottleDoc?.bottleName || plan.bottleName,
        bottlePerBox: targetBpb,
        stockAllocation: [{
          companyId: plan.companyId,
          bottleId: targetBottleDoc?._id || null,
          bottleName: targetBottleDoc?.plainBottleName || targetBottleDoc?.bottleName || plan.bottleName,
          qty: quantity
        }],
        isDeleted: false
      });
    }

    const calculations = getPrintingPlanCalculations(plan);
    plan.orderQty = calculations.orderQty;
    plan.producedQty = calculations.producedQty;
    plan.balanceToMake = calculations.balanceToMake;
    plan.noOfBoxes = calculations.noOfBoxes;
    plan.completed = calculations.completed;
    const readyBoxFields = getReadyBoxFields({ ...plan.toObject(), boxQty: Number(plan.boxQty) || 0, producedQty: calculations.producedQty });
    plan.readyBoxes = readyBoxFields.readyBoxes;
    plan.looseQty = readyBoxFields.looseQty;
    plan.showLooseQty = readyBoxFields.showLooseQty;

    if (subType === "ready") {
      await resolveEffectivePlanSplits(plan, null, true);
    }

    // Track deduction delta for PLAIN shade: only deduct the net change, not the total
    if (isPlain && subType === "ready") {
      const previousProducedQty = currentTotal;
      const stockDeductionDelta = calculations.producedQty - previousProducedQty;

      if (!plan.deductionDeltaHistory) {
        plan.deductionDeltaHistory = [];
      }
      if (stockDeductionDelta !== 0) {
        plan.deductionDeltaHistory.push({
          at: new Date(),
          delta: stockDeductionDelta,
          fromQty: previousProducedQty,
          toQty: calculations.producedQty
        });
      }
      // appliedStockDeduction now tracks TOTAL cumulative deduction (sum of all deltas)
      const totalCumulativeDeduction = (plan.deductionDeltaHistory || []).reduce((sum, d) => sum + d.delta, 0);
      plan.appliedStockDeduction = totalCumulativeDeduction;
    } else if (!isPlain) {
      plan.appliedStockDeduction = 0;
    }

    plan.isEditedAfterImport = true;
    plan.lastEditedAt = new Date();
    await refreshSingleBottlePrintingBoxSnapshots(plan);
    await plan.save();
    if (subType === "ready" && hasStockAdjustment) {
      await reconcileManualCoatedStockAfterReadyChange(
        plan,
        manualCoatedStockBefore,
        quantity + rejectionQty
      );
    }
    if (subType === "order") {
      const orderEntry = plan.qtyEntries.find(entry => entry._id?.toString() === orderEntryId.toString());
      await updateLinkedLacquerOrder(
        plan,
        calculations.orderQty,
        null,
        { orderQtyDeltaEntry: orderEntry }
      );
    }
    if (subType === "ready") {
      await propagatePrintingChainUpdates(plan);
    }
    if (subType === "ready" && isPlain) {
      await syncPrintingPlanStockDeduction(plan, calculations.producedQty, req.user?._id);
      const extraCompanyIds = [plan.companyId, ...(plan.stockSources || [])];
      const replay = await replayStockAllocations(plan.bottleName, plan.planDate, extraCompanyIds, req.user?._id, null, { useResolvedBottleDoc: true });
      if (!replay?.success) {
        return res.status(400).json({ success: false, message: replay?.message || "Plain stock replay failed." });
      }
      await recomputePlainStock(plan.bottleName, plan.companyId, req.user?._id);
    }

    const updated = await PrintingPlan.findById(req.params.id)
      .populate("companyId", "name")
      .populate("brandId", "name")
      .lean();
    res.status(200).json({
      success: true,
      data: await serializePrintingPlan(updated),
      message: `${subType === "order" ? "Order" : "Ready"} Qty updated.`
    });
  } catch (error) {
    console.error(`Error adding Printing ${subType} Qty:`, error);
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// Helper to find PlainBottleStock for a bottle, optionally scoped to a company
const findPlainBottleStockDoc = async (bottleName, companyId = null) => {
  if (!bottleName) return null;
  const result = await recomputePlainStock(bottleName, companyId);
  return result?.stockDoc || null;
};

const getPrintingCompanyName = async (plan, session = null, cache = null) => {
  const populatedName = plan.companyId?.name || plan.companyName || plan.company?.name;
  if (populatedName) return populatedName;
  const companyId = (plan.companyId?._id || plan.companyId)?.toString();
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) return "";
  const cacheKey = `company-name|${companyId}`;
  if (cache?.has(cacheKey)) return cache.get(cacheKey);
  if (!session) {
    const companies = await getOrLoadMaster("companies:all", () =>
      Company.find({ isDeleted: { $ne: true } }).select("_id name").lean()
    );
    const found = companies.find(c => String(c._id) === companyId);
    const name = found?.name || "";
    if (cache) cache.set(cacheKey, name);
    return name;
  }
  let companyQuery = Company.findById(companyId).select("name");
  if (session) companyQuery = companyQuery.session(session);
  const companyNamePromise = companyQuery.lean().then(company => company?.name || "");
  if (cache) cache.set(cacheKey, companyNamePromise);
  return companyNamePromise;
};

const isShrenoPrintingPlan = async (plan, session = null, cache = null) =>
  String(await getPrintingCompanyName(plan, session, cache)).toUpperCase().includes("SHRENO");

const getStoredLacquerCoatingQty = async (lacquerPlan, printingPlans, identityCache, session = null) => {
  if (!lacquerPlan) return 0;
  
  // FIRST: Try to get the coating quantity directly from the Lacquer Plan itself
  // This is the most reliable source of truth for Lacquer Plan coating completed quantity
  const hasStockCoatedQtySnapshot =
    lacquerPlan.stockCoatedQty !== undefined &&
    lacquerPlan.stockCoatedQty !== null &&
    lacquerPlan.stockCoatedQty !== "";
  const directLacquerQty = getStockCoatedQty(lacquerPlan);
  if (hasStockCoatedQtySnapshot) {
    return Math.max(0, directLacquerQty);
  }
  if (directLacquerQty > 0) {
    return directLacquerQty;
  }

  // FALLBACK: Look in linked Printing Plan if direct lookup didn't work
  const lacquerPlanId = (lacquerPlan?._id || lacquerPlan?.id)?.toString();
  const linkedPrintingPlan = lacquerPlanId
    ? printingPlans.find(printingPlan => String(printingPlan.lacquerPlanId?._id || printingPlan.lacquerPlanId || "") === lacquerPlanId)
    : null;
  if (linkedPrintingPlan && Number(linkedPrintingPlan.lacquerCoatingCompletedQty) > 0) {
    return Math.max(0, Number(linkedPrintingPlan.lacquerCoatingCompletedQty) || 0);
  }

  // FALLBACK: Try identity-based matching
  const lacquerIdentity = await buildLacquerPrintingIdentity(lacquerPlan, session);
  if (!lacquerIdentity) return 0;
  for (const printingPlan of printingPlans) {
    const printingPlanId = (printingPlan._id || printingPlan.id)?.toString();
    let printingIdentity = printingPlanId ? identityCache.get(printingPlanId) : undefined;
    if (printingIdentity === undefined) {
      printingIdentity = await buildLacquerPrintingIdentity(printingPlan, session);
      if (printingPlanId) identityCache.set(printingPlanId, printingIdentity || null);
    }
    if (printingIdentity === lacquerIdentity && Number(printingPlan.lacquerCoatingCompletedQty) > 0) {
      return Math.max(0, Number(printingPlan.lacquerCoatingCompletedQty) || 0);
    }
  }
  return 0;
};

const calculateLegacyCoatedStock = async (coatingShade, companyId, planDate = null, excludePrintingPlanId = null, session = null) => {
  if (!coatingShade || coatingShade.trim().toUpperCase() === 'PLAIN') return 0;
  const cidStr = (companyId?._id || companyId)?.toString().trim();
  if (!cidStr || !mongoose.Types.ObjectId.isValid(cidStr)) return 0;
  const shadePattern = String(coatingShade)
    .trim()
    .split(/\s+/)
    .map(escapeRegex)
    .join("\\s+");
  const shadeRegex = new RegExp(`^\\s*${shadePattern}\\s*$`, "i");
  const excludedPlanId = (excludePrintingPlanId?._id || excludePrintingPlanId)?.toString().trim();
  let linkedLacquerPlanId = null;
  if (excludedPlanId && mongoose.Types.ObjectId.isValid(excludedPlanId)) {
    let linkedPlanQuery = PrintingPlan.findById(excludedPlanId).select("lacquerPlanId");
    if (session) linkedPlanQuery = linkedPlanQuery.session(session);
    const linkedPlan = await linkedPlanQuery.lean();
    linkedLacquerPlanId = linkedPlan?.lacquerPlanId || null;
  }

  // 1. Sum Lacquer Coating Completed for this shade
  const lacquerQuery = {
    isDeleted: { $ne: true },
    $or: [
      {
        companyId: cidStr,
        $or: [
          { coatingShade: { $regex: shadeRegex } },
          { colour: { $regex: shadeRegex } }
        ]
      },
      ...(linkedLacquerPlanId ? [{ _id: linkedLacquerPlanId, isDeleted: { $ne: true } }] : [])
    ]
  };
  if (planDate && !isNaN(new Date(planDate).getTime())) {
    const endOfDay = new Date(planDate);
    endOfDay.setUTCHours(23, 59, 59, 999);
    lacquerQuery.planDate = { $lte: endOfDay };
  }

  const printingQuery = {
    companyId: cidStr,
    isDeleted: { $ne: true },
    coatingShade: { $regex: shadeRegex }
  };
  if (planDate && !isNaN(new Date(planDate).getTime())) {
    const endOfDay = new Date(planDate);
    endOfDay.setUTCHours(23, 59, 59, 999);
    printingQuery.planDate = { $lte: endOfDay };
  }

  const sortBySourceOrder = (a, b) => {
    const da = a.planDate ? new Date(a.planDate).getTime() : 0;
    const db = b.planDate ? new Date(b.planDate).getTime() : 0;
    if (da !== db) return da - db;
    const ca = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const cb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (ca !== cb) return ca - cb;
    return String(a._id || "").localeCompare(String(b._id || ""));
  };

  let lacquerFind = LacquerPlan.find(lacquerQuery);
  if (session) lacquerFind = lacquerFind.session(session);
  let printingFind = PrintingPlan.find(printingQuery);
  if (session) printingFind = printingFind.session(session);
  const [lacquerRecords, printingRecords] = await Promise.all([
    lacquerFind.lean(),
    printingFind.lean()
  ]);
  lacquerRecords.sort(sortBySourceOrder);
  printingRecords.sort(sortBySourceOrder);

  let totalLacquerCoated = 0;
  const identityCache = new Map();
  for (const lp of lacquerRecords) {
    const isImportedLp = Boolean(lp.importedFromId) || Number(lp.carriedFromCoatedQty || 0) > 0;
    const storedCoatedQty = await getStoredLacquerCoatingQty(lp, printingRecords, identityCache);
    const carriedQty = isImportedLp ? (Number(lp.carriedFromCoatedQty) || 0) : 0;
    totalLacquerCoated += Math.max(0, storedCoatedQty - carriedQty);
  }

  // 2. Sum Printing Ready for this shade (non-deleted)
  let totalPrintingReady = 0;
  let totalPrintingRejected = 0;
  const seenPrintingEntryIds = new Set();

  for (const pp of printingRecords) {
    if (excludedPlanId && String(pp._id) === excludedPlanId) continue;
    const isImportedPp = Boolean(pp.importedFromId) || Number(pp.carriedProducedQty || pp.carriedFromProducedQty || 0) > 0;
    const readyEntries = (pp.qtyEntries || []).filter(entry => !entry.isDeleted && entry.subType === "ready");
    if (readyEntries.length > 0) {
      for (const entry of readyEntries) {
        const eid = entry._id ? String(entry._id) : null;
        if (eid && seenPrintingEntryIds.has(eid)) continue;
        if (eid) seenPrintingEntryIds.add(eid);
        totalPrintingReady += Number(entry.qty) || 0;
        totalPrintingRejected += Number(entry.rejectionQty) || 0;
      }
      if (!isImportedPp && Number(pp.producedQtyInitial) > 0) {
        totalPrintingReady += Number(pp.producedQtyInitial);
      }
    } else if (!isImportedPp) {
      totalPrintingReady += getPrintingPlanCalculations(pp).producedQty;
    }
  }

  return Math.max(0, totalLacquerCoated - totalPrintingReady - totalPrintingRejected);
};

const calculateCoatedStockLines = async (
  plan,
  excludePrintingPlanId = null,
  session = null,
  reqMemo = null,
  { excludeLacquerPlanId = null } = {}
) => {
  const rawPlan = typeof plan?.toObject === "function" ? plan.toObject() : plan;
  const coatingShade = rawPlan?.coatingShade || "";
  if (!coatingShade || coatingShade.trim().toUpperCase() === "PLAIN") {
    return { available: 0, lines: [], hasConnections: false, connectedBottles: [] };
  }
  const companyId = (rawPlan.companyId?._id || rawPlan.companyId)?.toString();
  if (!companyId || !mongoose.Types.ObjectId.isValid(companyId)) {
    return { available: 0, lines: [], hasConnections: false, connectedBottles: [] };
  }

  const plainBottleName = rawPlan.plainBottle || rawPlan.plainBottleName || rawPlan.bottleName;
  let canonicalBottle;
  const canonKey = `${plainBottleName}__${companyId}`;
  if (reqMemo?.canonicalBottles?.has(canonKey)) {
    canonicalBottle = reqMemo.canonicalBottles.get(canonKey);
  } else {
    canonicalBottle = await resolveCanonicalPlainBottle(plainBottleName, companyId);
    if (reqMemo) {
      if (!reqMemo.canonicalBottles) reqMemo.canonicalBottles = new Map();
      reqMemo.canonicalBottles.set(canonKey, canonicalBottle);
    }
  }

  let poolBottles;
  const poolKey = `${companyId}__${String(canonicalBottle || plainBottleName).trim().toUpperCase()}`;
  if (reqMemo?.poolBottles?.has(poolKey)) {
    poolBottles = reqMemo.poolBottles.get(poolKey);
  } else {
    poolBottles = await getPoolBottles(companyId, canonicalBottle || plainBottleName, session);
    if (reqMemo) {
      if (!reqMemo.poolBottles) reqMemo.poolBottles = new Map();
      reqMemo.poolBottles.set(poolKey, poolBottles);
    }
  }

  let companyName = "";
  if (companyId) {
    if (reqMemo?.companies?.has(companyId)) {
      companyName = reqMemo.companies.get(companyId);
    } else {
      const allComps = await getOrLoadMaster("companies:all", () =>
        Company.find({ isDeleted: { $ne: true } }).select("_id name").lean()
      );
      const company = allComps.find(c => String(c._id) === String(companyId));
      companyName = company?.name || "Company";
      if (reqMemo) {
        if (!reqMemo.companies) reqMemo.companies = new Map();
        reqMemo.companies.set(companyId, companyName);
      }
    }
  }

  let isShreno = false;
  const shrenoKey = (rawPlan._id || rawPlan.id || `${companyId}_${rawPlan.bottleName}`).toString();
  if (reqMemo?.shrenoStatus?.has(shrenoKey)) {
    isShreno = reqMemo.shrenoStatus.get(shrenoKey);
  } else {
    isShreno = await isShrenoPrintingPlan(rawPlan, session);
    if (reqMemo) {
      if (!reqMemo.shrenoStatus) reqMemo.shrenoStatus = new Map();
      reqMemo.shrenoStatus.set(shrenoKey, isShreno);
    }
  }

  if (isShreno) {
    const legacyAvail = await calculateLegacyCoatedStock(
      coatingShade,
      rawPlan.companyId,
      rawPlan.planDate,
      excludePrintingPlanId,
      session
    );
    const lines = (poolBottles && poolBottles.length > 0 ? poolBottles : [{ _id: rawPlan.itemId, plainBottleName: rawPlan.bottleName, bottleName: rawPlan.bottleName, bottlePerBox: rawPlan.boxQty }]).map(b => ({
      key: `${companyId}_${(b._id?._id || b._id || 'single').toString()}`,
      companyId,
      companyName,
      bottleId: (b._id?._id || b._id)?.toString() || null,
      bottleName: b.plainBottleName || b.bottleName || rawPlan.bottleName,
      label: b.plainBottleName || b.bottleName || rawPlan.bottleName,
      available: legacyAvail,
      bottlePerBox: Number(b.bottlePerBox) || Number(rawPlan.boxQty) || null,
      hasMaster: Boolean(Number(b.bottlePerBox) || Number(rawPlan.boxQty)),
      isDefault: true,
      isConnected: poolBottles.length > 1
    }));
    return {
      available: legacyAvail,
      lines,
      hasConnections: poolBottles.length > 1,
      connectedBottles: poolBottles
    };
  }

  const identity = await buildLacquerPrintingIdentity(rawPlan, session);
  const stripDateFromIdentity = (id) => (id ? String(id).split("|").slice(1).join("|") : null);
  const baseIdentity = stripDateFromIdentity(identity);
  if (!baseIdentity && !rawPlan.lacquerPlanId) {
    return { available: 0, lines: [], hasConnections: false, connectedBottles: [] };
  }

  const { start, end } = getLacquerPrintingDayRange(rawPlan.planDate);
  const excludedLacquerId = (excludeLacquerPlanId?._id || excludeLacquerPlanId)?.toString();
  const lacquerQuery = LacquerPlan.find({
    ...(excludedLacquerId && mongoose.Types.ObjectId.isValid(excludedLacquerId)
      ? { _id: { $ne: new mongoose.Types.ObjectId(excludedLacquerId) } }
      : {}),
    $or: [
      { companyId, isDeleted: { $ne: true }, planDate: { $lte: end } },
      ...(rawPlan.lacquerPlanId ? [{ _id: rawPlan.lacquerPlanId, isDeleted: { $ne: true }, planDate: { $lte: end } }] : [])
    ]
  });
  const printingQuery = PrintingPlan.find({
    companyId,
    isDeleted: { $ne: true },
    planDate: { $lte: end }
  });
  const excludedPlanId = (excludePrintingPlanId?._id || excludePrintingPlanId)?.toString();
  let lacquerRecords, printingRecords;
  if (reqMemo && !session && !excludedLacquerId) {
    if (!reqMemo.poolRecords) reqMemo.poolRecords = new Map();
    const recKey = `${poolKey}__${rawPlan.planDate ? new Date(rawPlan.planDate).toISOString().slice(0, 10) : ""}`;
    const sortBySourceOrder = (a, b) => {
      const da = a.planDate ? new Date(a.planDate).getTime() : 0;
      const db = b.planDate ? new Date(b.planDate).getTime() : 0;
      if (da !== db) return da - db;
      const ca = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const cb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (ca !== cb) return ca - cb;
      return String(a._id || "").localeCompare(String(b._id || ""));
    };
    if (!reqMemo.poolRecords.has(recKey)) {
      reqMemo.poolRecords.set(recKey, Promise.all([
        lacquerQuery.lean(),
        printingQuery.lean()
      ]).then(async ([lacs, prns]) => {
        lacs.sort(sortBySourceOrder);
        prns.sort(sortBySourceOrder);
        const { normalizeVariantName: normVar } = require("../utils/lacquerGroupKey");
        const normShadeFn = (s) => String(s || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
        const lacquerByShade = new Map();
        const lacquerById = new Map();
        const lacquerByIdentity = new Map();
        if (!reqMemo.identities) reqMemo.identities = new Map();
        const identities = await Promise.all(lacs.map(lp => {
          const idKey = lp?._id ? String(lp._id) : null;
          if (idKey && reqMemo.identities.has(idKey)) {
            return reqMemo.identities.get(idKey);
          }
          const p = buildLacquerPrintingIdentity(lp, null).then(val => {
            if (idKey) reqMemo.identities.set(idKey, val);
            return val;
          });
          if (idKey) reqMemo.identities.set(idKey, p);
          return p;
        }));
        for (let i = 0; i < lacs.length; i++) {
          const lp = lacs[i];
          lp._sourceIdx = i;
          lp._normShade = normShadeFn(lp.coatingShade);
          lp._compIdStr = (lp.companyId?._id || lp.companyId)?.toString() || "";
          lp._normVariant = normVar(lp.printingToBeDone || lp.variantName || lp.printingVariant || "");
          const idStr = String(lp._id);
          lacquerById.set(idStr, lp);
          let shadeBucket = lacquerByShade.get(lp._normShade);
          if (!shadeBucket) {
            shadeBucket = [];
            lacquerByShade.set(lp._normShade, shadeBucket);
          }
          shadeBucket.push(lp);
          const lpId = identities[i];
          if (lpId) {
            let idBucket = lacquerByIdentity.get(lpId);
            if (!idBucket) {
              idBucket = [];
              lacquerByIdentity.set(lpId, idBucket);
            }
            idBucket.push(lp);
          }
        }
        return { lacs, prns, lacquerByShade, lacquerById, lacquerByIdentity };
      }));
    }
    const cachedPool = await reqMemo.poolRecords.get(recKey);
    lacquerRecords = cachedPool.lacs;
    var cachedLacquerByShade = cachedPool.lacquerByShade;
    var cachedLacquerById = cachedPool.lacquerById;
    var cachedLacquerByIdentity = cachedPool.lacquerByIdentity;
    const cachedPrinting = cachedPool.prns;
    printingRecords = (excludedPlanId && mongoose.Types.ObjectId.isValid(excludedPlanId))
      ? cachedPrinting.filter(r => String(r._id) !== String(excludedPlanId))
      : cachedPrinting;
  } else {
    if (excludedPlanId && mongoose.Types.ObjectId.isValid(excludedPlanId)) {
      printingQuery.where("_id").ne(new mongoose.Types.ObjectId(excludedPlanId));
    }
    const lacquerFind = session ? lacquerQuery.session(session) : lacquerQuery;
    const printingFind = session ? printingQuery.session(session) : printingQuery;
    const [rawLacquerRecords, rawPrintingRecords] = await Promise.all([
      lacquerFind.lean(),
      printingFind.lean()
    ]);
    const sortBySourceOrder = (a, b) => {
      const da = a.planDate ? new Date(a.planDate).getTime() : 0;
      const db = b.planDate ? new Date(b.planDate).getTime() : 0;
      if (da !== db) return da - db;
      const ca = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const cb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (ca !== cb) return ca - cb;
      return String(a._id || "").localeCompare(String(b._id || ""));
    };
    lacquerRecords = rawLacquerRecords.sort(sortBySourceOrder);
    printingRecords = rawPrintingRecords.sort(sortBySourceOrder);
  }
  const coatingSourceRecords = [
    ...printingRecords,
    ...(rawPlan._id && printingRecords.some(record => String(record._id) === String(rawPlan._id)) ? [] : [rawPlan])
  ];
  const coatingIdentityCache = new Map();

  const targetBottles = poolBottles && poolBottles.length > 0
    ? poolBottles
    : [{ _id: rawPlan.itemId, plainBottleName: rawPlan.bottleName, bottleName: rawPlan.bottleName, bottlePerBox: rawPlan.boxQty }];

  const targetBottleMap = new Map();
  for (const tb of targetBottles) {
    const tbId = (tb._id?._id || tb._id)?.toString().toLowerCase();
    const tbName = (tb.plainBottleName || tb.bottleName || "").trim().toLowerCase();
    if (tbId && !targetBottleMap.has(tbId)) targetBottleMap.set(tbId, tb);
    if (tbName && !targetBottleMap.has(tbName)) targetBottleMap.set(tbName, tb);
  }
  const bottleMatchMap = (bIdOrName) => {
    if (!bIdOrName) return null;
    const str = bIdOrName.toString().trim().toLowerCase();
    return targetBottleMap.get(str) || null;
  };

  // Match all Lacquer records dated <= D for this company, bottle/pool, shade, AND VARIANT (coloured stock is per-variant)
  // Normalize shade by removing non-alphanumeric characters for consistent comparison
  const normalizeShadeForComparison = (shade) => {
    return String(shade || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  };
  
  const targetShade = String(rawPlan.coatingShade || "").trim().toUpperCase();
  const targetShadeNormalized = normalizeShadeForComparison(targetShade);
  const targetCompanyIdStr = companyId ? String(companyId) : null;
  const targetVariant = normalizeVariantName(rawPlan.printingToBeDone || rawPlan.printingVariant || "");

  // Build key generator: for coloured shades, include variant to maintain independence
  const buildCoatedKey = (bottle) => {
    const bottleKey = (bottle._id?._id || bottle._id)?.toString() || (bottle.plainBottleName || bottle.bottleName);
    if (targetShade !== "PLAIN" && targetVariant) {
      return `${bottleKey}__${targetShade}__${targetVariant}`;
    }
    return bottleKey;
  };

  const coatedByBottle = new Map();
  targetBottles.forEach(tb => {
    const k = buildCoatedKey(tb);
    coatedByBottle.set(k, 0);
  });

  const docMatchesPoolAndShade = (doc) => {
    const docShadeNormalized = doc._normShade !== undefined
      ? doc._normShade
      : normalizeShadeForComparison(String(doc.coatingShade || "").trim().toUpperCase());
    if (!targetShadeNormalized || docShadeNormalized !== targetShadeNormalized) return false;
    const docCompId = doc._compIdStr !== undefined
      ? (doc._compIdStr || null)
      : ((doc.companyId?._id || doc.companyId)?.toString() || null);
    if (targetCompanyIdStr && docCompId && docCompId !== targetCompanyIdStr) return false;

    // COLOURED STOCK: Match by exact variant for non-PLAIN shades
    // Different variants with same bottle and shade must be treated as INDEPENDENT pools
    // PLAIN stock is shared across all variants, so variant should not differentiate
    if (targetShade !== "PLAIN" && targetVariant) {
      const docVariant = doc._normVariant !== undefined
        ? doc._normVariant
        : normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "");
      // For coloured stock: require EXACT variant match (or both empty)
      // A Lacquer with a variant MUST match a Printing Plan with the same variant
      // A Lacquer with NO variant matches a Printing Plan with NO variant
      // This keeps independent variants separate
      if (docVariant !== targetVariant) return false;
    }

    if (bottleMatchMap(doc.bottleName) || bottleMatchMap(doc.plainBottle) || bottleMatchMap(doc.plainBottleName)) {
      return true;
    }
    if (Array.isArray(doc.bottleSplits) && doc.bottleSplits.some(s => bottleMatchMap(s.bottleId) || bottleMatchMap(s.bottleName))) {
      return true;
    }
    if (Array.isArray(doc.stockAllocation) && doc.stockAllocation.some(a => bottleMatchMap(a.bottleId) || bottleMatchMap(a.bottleName))) {
      return true;
    }
    return false;
  };

  let uniqueApplicableRecords;
  if (reqMemo && !session && cachedLacquerByShade) {
    const seenLpIds = new Set();
    uniqueApplicableRecords = [];
    if (rawPlan.lacquerPlanId) {
      const linked = cachedLacquerById.get(String(rawPlan.lacquerPlanId));
      if (linked) {
        seenLpIds.add(String(linked._id));
        uniqueApplicableRecords.push(linked);
      }
    }
    if (identity) {
      const idMatches = cachedLacquerByIdentity.get(identity);
      if (idMatches) {
        for (const lp of idMatches) {
          const idStr = String(lp._id);
          if (!seenLpIds.has(idStr)) {
            seenLpIds.add(idStr);
            uniqueApplicableRecords.push(lp);
          }
        }
      }
    }
    const shadeMatches = cachedLacquerByShade.get(targetShadeNormalized);
    if (shadeMatches) {
      for (const lp of shadeMatches) {
        const idStr = String(lp._id);
        if (!seenLpIds.has(idStr) && docMatchesPoolAndShade(lp)) {
          seenLpIds.add(idStr);
          uniqueApplicableRecords.push(lp);
        }
      }
    }
    if (uniqueApplicableRecords.length > 1) {
      uniqueApplicableRecords.sort((a, b) => a._sourceIdx - b._sourceIdx);
    }
  } else {
    const applicableLacquerRecords = [];
    for (const lp of lacquerRecords) {
      const isLinkedPlan = rawPlan.lacquerPlanId && String(lp._id) === String(rawPlan.lacquerPlanId);
      let lpIdentity;
      if (reqMemo && !session && lp?._id) {
        if (!reqMemo.identities) reqMemo.identities = new Map();
        const idKey = String(lp._id);
        if (!reqMemo.identities.has(idKey)) {
          reqMemo.identities.set(idKey, buildLacquerPrintingIdentity(lp, session));
        }
        lpIdentity = await reqMemo.identities.get(idKey);
      } else {
        lpIdentity = await buildLacquerPrintingIdentity(lp, session);
      }
      const matchesIdentity = identity && lpIdentity === identity;
      if (isLinkedPlan || matchesIdentity || docMatchesPoolAndShade(lp)) {
        applicableLacquerRecords.push(lp);
      }
    }

    const seenLpIds = new Set();
    uniqueApplicableRecords = applicableLacquerRecords.filter(lp => {
      const idStr = String(lp._id);
      if (seenLpIds.has(idStr)) return false;
      seenLpIds.add(idStr);
      return true;
    });
  }

  const seenLacquerEntryIds = new Set();
  for (const lacquerPlan of uniqueApplicableRecords) {
    const isImportedLp = Boolean(lacquerPlan.importedFromId) || Number(lacquerPlan.carriedFromCoatedQty || 0) > 0;
    const storedCoatedQty = await getStoredLacquerCoatingQty(
      lacquerPlan,
      coatingSourceRecords,
      coatingIdentityCache,
      session
    );
    const activeCoatedEntries = (lacquerPlan.qtyEntries || []).filter(
      e => !e.isDeleted && (e.subType === "coated" || e.type === "coatedQty" || (e.type === "edit-adjustment" && e.subType === "coated"))
    );
    if (isImportedLp) {
      // Only the good coated quantity entered on this row's own date counts (carried never counts again)
      const { lines: lpLines, totalCarried } = await deriveRowLines({
        ...lacquerPlan,
        coatingCompletedQty: storedCoatedQty,
        coatedQty: storedCoatedQty
      }, session, false);
      for (const e of activeCoatedEntries) {
        if (e.subType !== "carried" && e._id) seenLacquerEntryIds.add(String(e._id));
      }
      const storedNewQty = Math.max(0, storedCoatedQty - (Number(totalCarried) || 0));
      const weightedLines = lpLines
        .map(line => ({
          line,
          qty: Number(line.newQty) || 0,
          bottle: bottleMatchMap(line.bottleId) || bottleMatchMap(line.bottleName)
        }))
        .filter(item => item.qty > 0 && item.bottle);
      const derivedNewQty = weightedLines.reduce((sum, item) => sum + item.qty, 0);
      if (storedNewQty > 0 && derivedNewQty > 0) {
        let allocatedQty = 0;
        weightedLines.forEach((item, index) => {
          const qty = index === weightedLines.length - 1
            ? storedNewQty - allocatedQty
            : storedNewQty * item.qty / derivedNewQty;
          const key = buildCoatedKey(item.bottle);
          coatedByBottle.set(key, (coatedByBottle.get(key) || 0) + qty);
          allocatedQty += qty;
        });
      } else if (storedNewQty > 0) {
        const matched = bottleMatchMap(lacquerPlan.plainBottle || lacquerPlan.plainBottleName) ||
          bottleMatchMap(lacquerPlan.bottleName) ||
          targetBottles[0];
        const key = buildCoatedKey(matched);
        coatedByBottle.set(key, (coatedByBottle.get(key) || 0) + storedNewQty);
      }
      continue;
    }

    if (activeCoatedEntries.length > 0) {
      let hasNewEntry = false;
      for (const e of activeCoatedEntries) {
        const eid = e._id ? String(e._id) : null;
        if (eid && seenLacquerEntryIds.has(eid)) continue;
        if (eid) seenLacquerEntryIds.add(eid);
        hasNewEntry = true;
      }
      if (!hasNewEntry && Number(lacquerPlan.coatedQtyInitial || 0) === 0 && storedCoatedQty === 0) {
        continue;
      }
    }

    if (reqMemo && !session && lacquerPlan && typeof lacquerPlan === "object") {
      if (!reqMemo.resolvedSplits) reqMemo.resolvedSplits = new WeakSet();
      if (!reqMemo.resolvedSplits.has(lacquerPlan)) {
        await resolveEffectivePlanSplits(lacquerPlan, session);
        reqMemo.resolvedSplits.add(lacquerPlan);
      }
    } else {
      await resolveEffectivePlanSplits(lacquerPlan, session);
    }
    const planCoatedQty = storedCoatedQty;
    const splits = Array.isArray(lacquerPlan.bottleSplits) && lacquerPlan.bottleSplits.length > 0
      ? lacquerPlan.bottleSplits
      : (Array.isArray(lacquerPlan.stockAllocation) && lacquerPlan.stockAllocation.length > 0 ? lacquerPlan.stockAllocation : null);

    const splitsTotal = splits ? splits.reduce((sum, s) => sum + (Number(s.qty) || 0), 0) : 0;

    if (splits && splits.length > 0 && splitsTotal > 0) {
      let allocatedFromSplits = 0;
      const splitScale = planCoatedQty < splitsTotal ? planCoatedQty / splitsTotal : 1;
      for (const s of splits) {
        const sQty = (Number(s.qty) || 0) * splitScale;
        if (sQty <= 0) continue;
        const matched = bottleMatchMap(s.bottleId) || bottleMatchMap(s.bottleName);
        if (matched) {
          const k = buildCoatedKey(matched);
          coatedByBottle.set(k, (coatedByBottle.get(k) || 0) + sQty);
          allocatedFromSplits += sQty;
        }
      }
      if (planCoatedQty > allocatedFromSplits) {
        const remainder = planCoatedQty - allocatedFromSplits;
        const matched = bottleMatchMap(lacquerPlan.plainBottle || lacquerPlan.plainBottleName) || bottleMatchMap(lacquerPlan.bottleName) || targetBottles[0];
        const k = buildCoatedKey(matched);
        coatedByBottle.set(k, (coatedByBottle.get(k) || 0) + remainder);
      }
    } else if (planCoatedQty > 0) {
      const matched = bottleMatchMap(lacquerPlan.plainBottle || lacquerPlan.plainBottleName) || bottleMatchMap(lacquerPlan.bottleName) || targetBottles[0];
      const k = buildCoatedKey(matched);
      coatedByBottle.set(k, (coatedByBottle.get(k) || 0) + planCoatedQty);
    }
  }

  const printedByBottle = new Map();
  targetBottles.forEach(tb => {
    const k = buildCoatedKey(tb);
    printedByBottle.set(k, 0);
  });

  const addEntryToPrinted = (entry, fallbackDoc) => {
    const qty = Number(entry.qty) || 0;
    const rej = Number(entry.rejectionQty) || 0;
    if (qty !== 0) {
      const allocs = Array.isArray(entry.stockAllocation) && entry.stockAllocation.length > 0 ? entry.stockAllocation : null;
      if (allocs) {
        let allocSum = 0;
        for (const a of allocs) {
          const aq = Number(a.qty) || 0;
          if (aq === 0) continue;
          const matched = bottleMatchMap(a.bottleId) || bottleMatchMap(a.bottleName);
          if (matched) {
            const k = buildCoatedKey(matched);
            printedByBottle.set(k, (printedByBottle.get(k) || 0) + aq);
            allocSum += aq;
          }
        }
        if (qty !== allocSum) {
          const matched = bottleMatchMap(entry.bottleId) || bottleMatchMap(entry.bottleName) || bottleMatchMap(fallbackDoc.bottleName) || targetBottles[0];
          const k = buildCoatedKey(matched);
          printedByBottle.set(k, (printedByBottle.get(k) || 0) + (qty - allocSum));
        }
      } else {
        const matched = bottleMatchMap(entry.bottleId) || bottleMatchMap(entry.bottleName) || bottleMatchMap(fallbackDoc.bottleName) || targetBottles[0];
        const k = buildCoatedKey(matched);
        printedByBottle.set(k, (printedByBottle.get(k) || 0) + qty);
      }
    }
    if (rej > 0) {
      const matched = bottleMatchMap(entry.bottleId) || bottleMatchMap(entry.bottleName) || bottleMatchMap(fallbackDoc.bottleName) || targetBottles[0];
      const k = buildCoatedKey(matched);
      printedByBottle.set(k, (printedByBottle.get(k) || 0) + rej);
    }
  };

  const seenPrintingEntryIds = new Set();
  for (const pp of printingRecords) {
    const isSamePlan = rawPlan._id && String(pp._id) === String(rawPlan._id);
    if (!isSamePlan && !docMatchesPoolAndShade(pp)) continue;

    const isImportedPp = Boolean(pp.importedFromId) || Number(pp.carriedProducedQty || pp.carriedFromProducedQty || 0) > 0;

    // Only ready entries entered on this row's own date count (carried or copied ready entries never count again)
    const readyEntries = (pp.qtyEntries || []).filter(e => !e.isDeleted && e.subType === "ready");
    if (readyEntries.length > 0) {
      for (const e of readyEntries) {
        const eid = e._id ? String(e._id) : null;
        if (eid && seenPrintingEntryIds.has(eid)) continue;
        if (eid) seenPrintingEntryIds.add(eid);
        addEntryToPrinted(e, pp);
      }
      if (!isImportedPp && Number(pp.producedQtyInitial) > 0) {
        addEntryToPrinted({ qty: Number(pp.producedQtyInitial), stockAllocation: pp.stockAllocationInitial }, pp);
      }
      continue;
    }

    if (isImportedPp) {
      continue;
    }

    const splits = Array.isArray(pp.bottleSplits) && pp.bottleSplits.length > 0
      ? pp.bottleSplits
      : (Array.isArray(pp.stockAllocation) && pp.stockAllocation.length > 0 ? pp.stockAllocation : null);

    const splitsTotal = splits ? splits.reduce((sum, s) => sum + (Number(s.qty) || 0), 0) : 0;
    const ppProducedQty = getPrintingPlanCalculations(pp).producedQty;

    if (ppProducedQty > 0 && splits && splits.length > 0 && splitsTotal > 0) {
      let allocatedFromSplits = 0;
      for (const s of splits) {
        const sQty = Number(s.qty) || 0;
        if (sQty <= 0) continue;
        const matched = bottleMatchMap(s.bottleId) || bottleMatchMap(s.bottleName);
        if (matched) {
          const k = buildCoatedKey(matched);
          printedByBottle.set(k, (printedByBottle.get(k) || 0) + sQty);
          allocatedFromSplits += sQty;
        }
      }
      if (ppProducedQty > allocatedFromSplits) {
        const remainder = ppProducedQty - allocatedFromSplits;
        const matched = bottleMatchMap(pp.bottleName) || targetBottles[0];
        const k = buildCoatedKey(matched);
        printedByBottle.set(k, (printedByBottle.get(k) || 0) + remainder);
      }
    } else if (ppProducedQty > 0) {
      const matched = bottleMatchMap(pp.bottleName) || targetBottles[0];
      const k = buildCoatedKey(matched);
      printedByBottle.set(k, (printedByBottle.get(k) || 0) + ppProducedQty);
    }
  }

  const totalCoatedSoFar = Array.from(coatedByBottle.values()).reduce((sum, v) => sum + v, 0);
  if (totalCoatedSoFar === 0 && Number(rawPlan.lacquerCoatingCompletedQty) > 0) {
    const fallbackTotal = Number(rawPlan.lacquerCoatingCompletedQty);
    let fallbackLp = uniqueApplicableRecords.find(lp =>
      (Array.isArray(lp.bottleSplits) && lp.bottleSplits.length > 0) ||
      (Array.isArray(lp.stockAllocation) && lp.stockAllocation.length > 0)
    );
    if (!fallbackLp && rawPlan.lacquerPlanId) {
      fallbackLp = await LacquerPlan.findById(rawPlan.lacquerPlanId).select('bottleSplits stockAllocation').session(session).lean();
    }
    const fallbackSplits = fallbackLp
      ? (Array.isArray(fallbackLp.bottleSplits) && fallbackLp.bottleSplits.length > 0 ? fallbackLp.bottleSplits : fallbackLp.stockAllocation)
      : null;
    const fallbackSplitsTotal = fallbackSplits ? fallbackSplits.reduce((sum, s) => sum + (Number(s.qty) || 0), 0) : 0;
    if (fallbackSplits && fallbackSplitsTotal > 0) {
      let allocated = 0;
      const splitScale = fallbackTotal < fallbackSplitsTotal ? fallbackTotal / fallbackSplitsTotal : 1;
      for (const s of fallbackSplits) {
        const sQty = (Number(s.qty) || 0) * splitScale;
        if (sQty <= 0) continue;
        const matched = bottleMatchMap(s.bottleId) || bottleMatchMap(s.bottleName);
        if (matched) {
          const k = buildCoatedKey(matched);
          coatedByBottle.set(k, (coatedByBottle.get(k) || 0) + sQty);
          allocated += sQty;
        }
      }
      if (fallbackTotal > allocated) {
        const matched = bottleMatchMap(plainBottleName) || bottleMatchMap(rawPlan.bottleName) || targetBottles[0];
        const defaultK = buildCoatedKey(matched);
        coatedByBottle.set(defaultK, (coatedByBottle.get(defaultK) || 0) + (fallbackTotal - allocated));
      }
    } else {
      const matched = bottleMatchMap(plainBottleName) || bottleMatchMap(rawPlan.bottleName) || targetBottles[0];
      const defaultK = buildCoatedKey(matched);
      coatedByBottle.set(defaultK, fallbackTotal);
    }
  }

  const defaultBottleName = String(plainBottleName || "").trim().toLowerCase();
  const lines = targetBottles.map(tb => {
    const tbId = (tb._id?._id || tb._id)?.toString();
    const tbName = tb.plainBottleName || tb.bottleName;
    const k = buildCoatedKey(tb);
    const coated = coatedByBottle.get(k) || 0;
    const printed = printedByBottle.get(k) || 0;
    const available = Math.max(0, coated - printed);
    const bpb = Number(tb.bottlePerBox) || Number(rawPlan.boxQty) || null;
    const isDefault = tbName.trim().toLowerCase() === defaultBottleName;
    return {
      key: `${companyId}_${tbId || tbName}${targetShade !== "PLAIN" && targetVariant ? `_${targetShade}_${targetVariant}` : ""}`,
      companyId,
      companyName,
      bottleId: tbId || null,
      bottleName: tbName,
      label: tbName,
      available,
      coatedQty: coated,
      bottlePerBox: bpb,
      hasMaster: Boolean(bpb > 0),
      isDefault,
      isConnected: targetBottles.length > 1
    };
  });

  const totalAvailable = lines.reduce((sum, l) => sum + l.available, 0);

  return {
    available: totalAvailable,
    lines,
    hasConnections: targetBottles.length > 1,
    connectedBottles: targetBottles
  };
};

const calculateCoatedStock = async (plan, excludePrintingPlanId = null, session = null) => {
  const res = await calculateCoatedStockLines(plan, excludePrintingPlanId, session);
  const adjusted = getPrintingStockWithAdjustment(plan, res);
  return getPrintingStockAdjustmentQty(plan) === null
    ? adjusted.available
    : adjusted.selectedAvailable;
};

const getSelectedCoatedLines = (plan, lines, requestedLineKeys = null) => {
  const stockLines = Array.isArray(lines) ? lines : [];
  const requestedKeys = new Set(
    (Array.isArray(requestedLineKeys) ? requestedLineKeys : String(requestedLineKeys || "").split(","))
      .map(key => String(key || "").trim())
      .filter(Boolean)
  );
  const requestedLines = stockLines.filter(line => requestedKeys.has(line.key));
  if (requestedLines.length > 0) {
    return requestedLines;
  }

  const activeAllocations = Array.isArray(plan?.stockAllocation) && plan.stockAllocation.length > 0
    ? plan.stockAllocation
    : (Array.isArray(plan?.stockAllocationInitial) ? plan.stockAllocationInitial : []);
  const allocations = [
    ...activeAllocations,
    ...(Array.isArray(plan?.carriedStockAllocation) ? plan.carriedStockAllocation : [])
  ];
  const bottleAllocations = allocations.filter(allocation => allocation.bottleId || allocation.bottleName);
  const matchesAllocation = (allocation, line) => {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString();
    const bottleName = String(allocation.bottleName || "").trim().toLowerCase();
    if (companyId && line.companyId && companyId !== line.companyId) return false;
    if (bottleId) return bottleId === line.bottleId;
    if (bottleName) return bottleName === String(line.bottleName || "").trim().toLowerCase();
    return true;
  };
  if (bottleAllocations.length > 0) {
    const selectedLines = stockLines.filter(line =>
      bottleAllocations.some(allocation => matchesAllocation(allocation, line))
    );
    if (selectedLines.length > 0) {
      return selectedLines;
    }
  }

  const bottleSplits = (Array.isArray(plan?.bottleSplits) ? plan.bottleSplits : [])
    .filter(split => Number(split.qty) > 0 && (split.bottleId || split.bottleName));
  if (bottleSplits.length > 0) {
    const selectedLines = stockLines.filter(line =>
      bottleSplits.some(split => matchesAllocation(split, line))
    );
    if (selectedLines.length > 0) {
      return selectedLines;
    }
  }

  const hasCoatedQuantities = stockLines.some(line => Object.prototype.hasOwnProperty.call(line, "coatedQty"));
  if (!hasCoatedQuantities) {
    return stockLines;
  }

  const coatedLines = stockLines.filter(line => Number(line.coatedQty) > 0);
  const defaultLines = coatedLines.length > 0
    ? coatedLines
    : stockLines.filter(line => line.isDefault);
  return defaultLines;
};

const getSelectedCoatedStock = (plan, lines, requestedLineKeys = null) => {
  return getSelectedCoatedLines(plan, lines, requestedLineKeys)
    .reduce((sum, line) => sum + (Number(line.available) || 0), 0);
};

const getPrintingStockAdjustmentQty = plan => {
  if (plan?.stockAdjustmentQty === null || plan?.stockAdjustmentQty === undefined) return null;
  const adjustmentQty = Number(plan.stockAdjustmentQty);
  return Number.isFinite(adjustmentQty) ? adjustmentQty : null;
};

const getPrintingStockWithAdjustment = (plan, stockResult, requestedLineKeys = null) => {
  const result = stockResult || { available: 0, lines: [] };
  const baseSelectedStock = getSelectedCoatedStock(plan, result.lines, requestedLineKeys);
  const adjustmentQty = getPrintingStockAdjustmentQty(plan);
  if (adjustmentQty === null) {
    return { ...result, selectedAvailable: baseSelectedStock };
  }

  const lines = (Array.isArray(result.lines) ? result.lines : []).map(line => ({ ...line }));
  const selectedLines = getSelectedCoatedLines(plan, lines, requestedLineKeys);
  const adjustmentLines = selectedLines.length > 0
    ? selectedLines
    : (lines.length > 0 ? [lines.find(line => line.isDefault) || lines[0]] : []);
  if (adjustmentQty > 0 && adjustmentLines.length > 0) {
    adjustmentLines[0].available = Math.max(0, Number(adjustmentLines[0].available) || 0) + adjustmentQty;
  } else if (adjustmentQty < 0) {
    let remainingReduction = Math.abs(adjustmentQty);
    for (const line of adjustmentLines) {
      if (remainingReduction <= 0) break;
      const currentAvailable = Math.max(0, Number(line.available) || 0);
      const reduction = Math.min(currentAvailable, remainingReduction);
      line.available = currentAvailable - reduction;
      remainingReduction -= reduction;
    }
  }

  const selectedAvailable = Math.max(0, baseSelectedStock + adjustmentQty);
  const available = lines.length > 0
    ? lines.reduce((sum, line) => sum + (Number(line.available) || 0), 0)
    : Math.max(0, (Number(result.available) || 0) + adjustmentQty);
  return { ...result, available, lines, selectedAvailable };
};

const getManualCoatedStockAdjustmentCorrection = (displayBefore, displayAfter, expectedDelta) => {
  const expectedAfter = Math.max(0, Number(displayBefore) + Number(expectedDelta));
  return expectedAfter - Number(displayAfter);
};

const reconcileManualCoatedStockAfterReadyChange = async (plan, displayBefore, stockDelta) => {
  const adjustmentQty = getPrintingStockAdjustmentQty(plan);
  if (adjustmentQty === null || displayBefore === null || displayBefore === undefined) return;

  const stockResult = await calculateCoatedStockLines(plan);
  const displayAfter = Number(
    getPrintingStockWithAdjustment(plan, stockResult).selectedAvailable
  );
  if (!Number.isFinite(displayAfter)) {
    throw new Error("Could not calculate coated stock after the Ready quantity change.");
  }

  const correction = getManualCoatedStockAdjustmentCorrection(
    displayBefore,
    displayAfter,
    -Number(stockDelta)
  );
  if (!Number.isFinite(correction)) {
    throw new Error("Could not reconcile the manual coated stock adjustment.");
  }
  if (correction === 0) return;

  plan.stockAdjustmentQty = adjustmentQty + correction;
  await plan.save();
  require("../utils/erpCache").invalidateStockCache();
};

const captureManualCoatedStockBeforeLacquerChange = async lacquerPlan => {
  const shade = String(lacquerPlan?.coatingShade || "").trim().toUpperCase();
  const lacquerPlanId = (lacquerPlan?._id || lacquerPlan?.id)?.toString();
  if (!lacquerPlanId || !shade || shade === "PLAIN" || !lacquerPlan?.planDate) return [];
  const { start: lacquerDateStart } = getLacquerPrintingDayRange(lacquerPlan.planDate);

  const candidates = await PrintingPlan.find({
    isDeleted: { $ne: true },
    stockAdjustmentQty: { $exists: true, $ne: null },
    $or: [
      { lacquerPlanId: new mongoose.Types.ObjectId(lacquerPlanId) },
      {
        companyId: lacquerPlan.companyId,
        ...(lacquerPlan.brandId ? { brandId: lacquerPlan.brandId } : {})
      }
    ]
  }).lean();
  const lacquerIdentity = await buildLacquerPrintingIdentity(lacquerPlan, null, { includeDate: false });
  const snapshots = [];

  for (const candidate of candidates) {
    if (!candidate.planDate) continue;
    const { end: printingDateEnd } = getLacquerPrintingDayRange(candidate.planDate);
    if (lacquerDateStart > printingDateEnd) continue;

    const linked = String(candidate.lacquerPlanId?._id || candidate.lacquerPlanId || "") === lacquerPlanId;
    if (!linked) {
      if (!lacquerIdentity) continue;
      const printingIdentity = await buildLacquerPrintingIdentity(candidate, null, { includeDate: false });
      if (printingIdentity !== lacquerIdentity) continue;
    }

    const stockResult = await calculateCoatedStockLines(candidate);
    const displayBefore = Number(
      getPrintingStockWithAdjustment(candidate, stockResult).selectedAvailable
    );
    if (!Number.isFinite(displayBefore)) {
      throw new Error(`Could not calculate coated stock before Lacquer plan ${lacquerPlanId} changed.`);
    }
    snapshots.push({ planId: candidate._id, displayBefore });
  }

  return snapshots;
};

const reconcileManualCoatedStockAfterLacquerChange = async (snapshots, stockDelta) => {
  let changed = false;
  for (const snapshot of snapshots || []) {
    const plan = await PrintingPlan.findById(snapshot.planId);
    if (!plan || plan.isDeleted || getPrintingStockAdjustmentQty(plan) === null) continue;

    const stockResult = await calculateCoatedStockLines(plan);
    const displayAfter = Number(
      getPrintingStockWithAdjustment(plan, stockResult).selectedAvailable
    );
    if (!Number.isFinite(displayAfter)) {
      throw new Error(`Could not calculate coated stock after Lacquer plan changed for Printing plan ${plan._id}.`);
    }

    const correction = getManualCoatedStockAdjustmentCorrection(
      snapshot.displayBefore,
      displayAfter,
      stockDelta
    );
    if (!Number.isFinite(correction)) {
      throw new Error(`Could not reconcile coated stock after Lacquer plan changed for Printing plan ${plan._id}.`);
    }
    if (correction === 0) continue;

    plan.stockAdjustmentQty = Number(plan.stockAdjustmentQty) + correction;
    await plan.save();
    changed = true;
  }

  if (changed) require("../utils/erpCache").invalidateStockCache();
};

exports.getManualCoatedStockAdjustmentCorrection = getManualCoatedStockAdjustmentCorrection;
exports.captureManualCoatedStockBeforeLacquerChange = captureManualCoatedStockBeforeLacquerChange;
exports.reconcileManualCoatedStockAfterLacquerChange = reconcileManualCoatedStockAfterLacquerChange;

const getColoredStockAdjustmentQty = ({
  grossStock,
  liveStock,
  oldProducedQty,
  oldReadyRejectionQty,
  submittedProducedQty,
  submittedReadyRejectionQty
}) => {
  const gross = Number(grossStock) || 0;
  const live = Math.max(0, Number(liveStock) || 0);
  const oldProduced = Number(oldProducedQty) || 0;
  const oldRejected = Number(oldReadyRejectionQty) || 0;
  const submittedProduced = Number(submittedProducedQty) || 0;
  const submittedRejected = Number(submittedReadyRejectionQty) || 0;
  const requestedAvailable = Math.max(0, gross - submittedProduced - submittedRejected);
  const liveAtSubmittedReady = Math.max(
    0,
    live - (submittedProduced - oldProduced) - (submittedRejected - oldRejected)
  );
  return requestedAvailable - liveAtSubmittedReady;
};

exports.getColoredStockAdjustmentQty = getColoredStockAdjustmentQty;

const getManualColoredStock = async (plan, reqMemo = null) => {
  const companyId = plan.companyId?._id || plan.companyId;
  const shade = String(plan.coatingShade || "").trim().toUpperCase();
  if (!companyId || !shade) return null;

  const bottleId = plan.plainBottleId?._id || plan.plainBottleId || plan.bottleId?._id || plan.bottleId;
  const variantId = plan.variantId?._id || plan.variantId || "";
  if (reqMemo) {
    if (!reqMemo.manualColoredStock) reqMemo.manualColoredStock = new Map();
    const key = `${companyId}__${shade}__${bottleId || ""}__${variantId}`;
    if (!reqMemo.manualColoredStock.has(key)) {
      const SummaryStockEntry = require("../models/SummaryStockEntry");
      const manualFilter = {
        type: "colored_stock",
        companyId,
        coatingShade: shade,
        isDeleted: { $ne: true },
      };
      if (bottleId) manualFilter.bottleId = bottleId;
      if (plan.variantId) manualFilter.variantId = plan.variantId;
      reqMemo.manualColoredStock.set(
        key,
        SummaryStockEntry.findOne(manualFilter).sort({ date: -1, createdAt: -1 }).lean()
          .then(manual => (manual ? (Number(manual.qty) || 0) : null))
      );
    }
    return reqMemo.manualColoredStock.get(key);
  }

  const SummaryStockEntry = require("../models/SummaryStockEntry");
  const manualFilter = {
    type: "colored_stock",
    companyId,
    coatingShade: shade,
    isDeleted: { $ne: true },
  };
  if (bottleId) manualFilter.bottleId = bottleId;
  if (plan.variantId) manualFilter.variantId = plan.variantId;
  const manual = await SummaryStockEntry.findOne(manualFilter).sort({ date: -1, createdAt: -1 }).lean();
  return manual ? (Number(manual.qty) || 0) : null;
};

const getDisplayedNonPlainStock = async (plan, calculations) => {
  const manualStock = await getManualColoredStock(plan);
  if (manualStock !== null) return manualStock;

  const coatingQty = Math.max(0, Number(plan.lacquerCoatingCompletedQty) || 0);
  const printedQty = Math.max(0, Number(calculations.producedQty) || 0) +
    Math.max(0, Number(calculations.readyRejectionQty) || 0);
  return Math.max(0, coatingQty - printedQty);
};

const getLivePrintingStock = async (plan, stockCache, includeCurrentPlanRejections = false, reqMemo = null) => {
  const isPlain = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
  const rawCid = plan.companyId?._id || plan.companyId;
  const companyId = rawCid && mongoose.Types.ObjectId.isValid(rawCid) ? rawCid.toString() : "";
  const planDateObj = plan.planDate ? new Date(plan.planDate) : null;
  const planDate = planDateObj && !isNaN(planDateObj.getTime()) ? planDateObj.toISOString().slice(0, 10) : "";
  const sources = [...new Set([
    companyId,
    ...(plan.stockSources || []).map(source => (source?._id || source)?.toString())
  ].filter(id => id && mongoose.Types.ObjectId.isValid(id)))];
  const isShreno = !isPlain && await isShrenoPrintingPlan(plan, null, stockCache);
  const identity = !isPlain && !isShreno ? await buildLacquerPrintingIdentity(plan) : null;
  
  // For non-PLAIN Shreno (direct coloured import), include variant in cache key to isolate stock
  let key;
  if (isPlain) {
    key = `plain|${companyId}|${String(plan.bottleName || "").trim().toUpperCase()}|${sources.join(",")}|${planDate}`;
  } else if (isShreno) {
    // Include normalized variant name to prevent variant-identical rows from sharing stock
    const normalizedVariant = normalizeVariantName(plan.printingToBeDone || plan.variantName || plan.printingVariant || "");
    const variantMarker = normalizedVariant ? `|${normalizedVariant}` : (plan._id ? `|_NO_VARIANT|${plan._id}` : "");
    key = `coated-shreno|${companyId}|${String(plan.coatingShade || "").trim().toUpperCase()}${variantMarker}|${planDate}|${includeCurrentPlanRejections ? "all" : "exclude-current"}`;
  } else {
    key = `coated|${String(plan._id || identity || "")}|${planDate}|${includeCurrentPlanRejections ? "all" : "exclude-current"}`;
  }
  if (!stockCache.has(key)) {
    const stockPromise = isPlain
      ? (async () => {
        const { resolveCanonicalPlainBottle } = require("../utils/lacquerGroupKey");
        const canonicalBottle = await resolveCanonicalPlainBottle(plan.plainBottle || plan.bottleName, companyId);
        const result = await computeLivePlainStock(
          canonicalBottle || plan.bottleName,
          sources,
          plan.planDate,
          null,
          null,
          { includeNonSupplierSources: true, useResolvedBottleDoc: true, allowMissingBottle: true }
        );
        const available = Number(result?.available);
        if (!Number.isFinite(available)) {
          throw new Error(`Unable to resolve live plain stock for "${plan.bottleName || plan.plainBottle || ""}".`);
        }
        return available;
      })()
      : getPrintingStockAdjustmentQty(plan) !== null
        ? calculateCoatedStock(plan, includeCurrentPlanRejections ? null : plan._id)
        : isShreno
        ? (async () => {
          const manualStock = await getManualColoredStock(plan, reqMemo);
          if (manualStock !== null) return manualStock;
          return calculateCoatedStock(plan, includeCurrentPlanRejections ? null : plan._id);
        })()
        : (async () => {
          const manualStock = await getManualColoredStock(plan, reqMemo);
          if (manualStock !== null) return manualStock;
          const result = await calculateCoatedStockLines(plan, includeCurrentPlanRejections ? null : plan._id, null, reqMemo);
          return getSelectedCoatedStock(plan, result.lines);
        })();
    stockCache.set(key, stockPromise);
  }
  return stockCache.get(key);
};

const getPrintingPlanStockLineKeys = plan => {
  const currentAllocations = Array.isArray(plan?.stockAllocation) ? plan.stockAllocation : [];
  const initialAllocations = Array.isArray(plan?.stockAllocationInitial) ? plan.stockAllocationInitial : [];
  const allocations = [
    ...(currentAllocations.length > 0 ? currentAllocations : initialAllocations),
    ...(Array.isArray(plan?.carriedStockAllocation) ? plan.carriedStockAllocation : [])
  ];
  return Array.from(new Set(allocations.map(allocation => {
    const companyId = (allocation?.companyId?._id || allocation?.companyId)?.toString();
    const bottleId = (allocation?.bottleId?._id || allocation?.bottleId)?.toString();
    return companyId && bottleId ? `${companyId}_${bottleId}` : "";
  }).filter(Boolean))).join(",");
};

const getSelectedPlainStockForList = async plan => {
  const companyId = (plan.companyId?._id || plan.companyId)?.toString();
  const bottleName = plan.plainBottle || plan.bottleName;
  if (!companyId || !bottleName) return null;

  const canonicalBottle = await resolveCanonicalPlainBottle(bottleName, companyId);
  if (!canonicalBottle) return null;

  const selectedStock = await computeSelectedPlainStock(
    canonicalBottle,
    [{ ...plan, stockLineKeys: getPrintingPlanStockLineKeys(plan) }],
    plan.planDate,
    plan._id,
    null,
    { includeNonSupplierSources: true, useResolvedBottleDoc: true, allowMissingBottle: true }
  );
  return Number.isFinite(Number(selectedStock?.plainStock))
    ? Number(selectedStock.plainStock)
    : null;
};

const getPlainStockWarnings = async (plans, stockCache, { excludePlanIds = [] } = {}) => {
  const plainPlans = plans.filter(plan => (plan.coatingShade || "").trim().toUpperCase() === "PLAIN");
  const groups = new Map();
  for (let index = 0; index < plainPlans.length; index += 1) {
    const plan = plainPlans[index];
    const rawCid = plan.companyId?._id || plan.companyId;
    const companyId = rawCid && mongoose.Types.ObjectId.isValid(rawCid) ? rawCid.toString() : "";
    if (!companyId) continue;
    const planDateObj = plan.planDate ? new Date(plan.planDate) : null;
    if (!planDateObj || Number.isNaN(planDateObj.getTime())) continue;
    planDateObj.setUTCHours(0, 0, 0, 0);
    const day = planDateObj.toISOString().slice(0, 10);
    const bottleName = String(plan.plainBottle || plan.bottleName || "").trim();
    if (!bottleName) continue;
    const { resolveCanonicalPlainBottle } = require("../utils/lacquerGroupKey");
    const canonicalBottle = await resolveCanonicalPlainBottle(bottleName, companyId);
    if (!canonicalBottle) continue;
    const poolBottles = await getPoolBottles(companyId, canonicalBottle);
    const bottleIds = poolBottles.map(bottle => (bottle._id?._id || bottle._id)?.toString()).filter(Boolean).sort();
    const poolKey = bottleIds.length > 1
      ? `connected:${bottleIds.join(",")}`
      : normalizeStockDisplayText(canonicalBottle.plainBottleName || canonicalBottle.bottleName || bottleName);
    const key = `${companyId}|${poolKey}|${day}`;
    if (!groups.has(key)) {
      const aliases = Array.from(new Set(poolBottles.flatMap(bottle => [
        bottle.plainBottleName,
        bottle.bottleName,
        ...(Array.isArray(bottle.bottleNames) ? bottle.bottleNames : [])
      ]).filter(Boolean).map(name => String(name).trim())));
      if (!aliases.some(alias => normalizeStockDisplayText(alias) === normalizeStockDisplayText(bottleName))) {
        aliases.push(bottleName);
      }
      groups.set(key, {
        companyId,
        day,
        canonicalBottle,
        aliases,
        targets: []
      });
    }
    groups.get(key).targets.push({ plan, index });
  }

  const excludedIds = new Set((Array.isArray(excludePlanIds) ? excludePlanIds : String(excludePlanIds || "").split(","))
    .map(value => String(value?._id || value || "").trim())
    .filter(Boolean));
  const warnings = new Map();
  for (const [poolKey, group] of groups) {
    const start = new Date(`${group.day}T00:00:00.000Z`);
    const end = new Date(`${group.day}T23:59:59.999Z`);
    const aliases = group.aliases.map(alias => new RegExp(`^${escapeRegex(alias)}$`, "i"));
    const poolRows = await PrintingPlan.find({
      companyId: new mongoose.Types.ObjectId(group.companyId),
      isDeleted: false,
      coatingShade: { $regex: /^PLAIN$/i },
      planDate: { $gte: start, $lte: end },
      ...(excludedIds.size > 0 ? { _id: { $nin: Array.from(excludedIds).filter(mongoose.Types.ObjectId.isValid) } } : {}),
      $or: [
        { bottleName: { $in: aliases } },
        { plainBottle: { $in: aliases } }
      ]
    }).lean();
    const rowsById = new Map(poolRows.map(row => [row._id.toString(), row]));
    const draftRows = [];
    for (const { plan, index } of group.targets) {
      if (plan._id) rowsById.set(plan._id.toString(), plan);
      else draftRows.push({ ...plan, draftKey: plan.draftKey ?? String(index) });
    }
    const warningRows = [...rowsById.values(), ...draftRows];
    const selectedStock = await computeSelectedPlainStock(
      group.canonicalBottle,
      warningRows,
      start,
      null,
      null,
      { includeNonSupplierSources: true, useResolvedBottleDoc: true }
    );
    const openingStock = Number(selectedStock.openingStock) || 0;
    if (selectedStock?.isPriorToOpening || selectedStock?.stock?.isPriorToOpening || selectedStock?.noTrackingStart || selectedStock?.stock?.noTrackingStart) {
      for (const { plan, index } of group.targets) {
        const rowId = plan._id ? plan._id.toString() : (plan.draftKey ?? String(index));
        warnings.set(rowId, {
          hasWarning: false,
          overBy: 0,
          openingStock,
          plainStock: openingStock,
          details: null
        });
      }
      continue;
    }
    const rawLines = selectedStock?.stock?.lines || selectedStock?.lines || [];

    const openingImportTime = selectedStock?.openingImportTime ||
      (selectedStock?.stock?.sources || selectedStock?.sources || [])
        .map(source => source.openingImportTime)
        .find(Boolean) || null;
    const { lines: updatedLines } = await deductDraftQuantitiesFromLines(rawLines, warningRows, {
      quantitySelector: row => Number(row.producedQty !== undefined && row.producedQty !== '' ? row.producedQty : row.printedQty) || 0,
      rejectionSelector: row => {
        if (row.readyRejectionQty !== undefined && row.readyRejectionQty !== null && row.readyRejectionQty !== '') return Number(row.readyRejectionQty) || 0;
        if (row.rejectionQty !== undefined && row.rejectionQty !== null && row.rejectionQty !== '') return Number(row.rejectionQty) || 0;
        if (Array.isArray(row.qtyEntries) && row.qtyEntries.length > 0) {
          return row.qtyEntries.filter(e => !e.isDeleted).reduce((sum, e) => sum + (Number(e.rejectionQty) || 0), 0);
        }
        return 0;
      },
      isPrinting: true,
      openingTime: openingImportTime
    });

    const poolLineKeys = new Set(
      warningRows.flatMap(r => (r.stockLineKeys ? String(r.stockLineKeys).split(',') : []).map(s => s.trim()).filter(Boolean))
    );
    let linesInUse = [];
    if (updatedLines.length > 0) {
      if (poolLineKeys.size > 0) {
        linesInUse = updatedLines.filter(l => poolLineKeys.has(l.key));
      }
      if (linesInUse.length === 0) {
        const sourceIdSet = new Set(
          warningRows.flatMap(r => Array.isArray(r.stockSources) ? r.stockSources.map(s => (s?._id || s)?.toString()).filter(Boolean) : [])
        );
        if (sourceIdSet.size > 0) {
          linesInUse = updatedLines.filter(l => sourceIdSet.has(l.companyId));
        }
      }
      if (linesInUse.length === 0) {
        linesInUse = updatedLines.filter(l => warningRows.some(r => {
          if (Array.isArray(r.lines) && r.lines.some(rl => (rl.totalQty > 0 || rl.carriedQty > 0 || rl.newQty > 0) && (rl.key === l.key || (rl.companyId === l.companyId && rl.bottleName === l.bottleName)))) return true;
          if (Array.isArray(r.stockAllocation) && r.stockAllocation.some((a, aIdx) => {
            const aCid = (a.companyId?._id || a.companyId)?.toString();
            const aBid = (a.bottleId?._id || a.bottleId)?.toString() ||
              (r.bottleSplits && r.bottleSplits[aIdx]?.bottleId ? (r.bottleSplits[aIdx].bottleId._id || r.bottleSplits[aIdx].bottleId).toString() : null);
            const aBname = a.bottleName || (r.bottleSplits && r.bottleSplits[aIdx]?.bottleName);
            return aCid === l.companyId && ((aBid && l.bottleId === aBid) || (aBname && (l.bottleName === aBname || l.label?.includes(aBname)))) && (Number(a.qty) > 0);
          })) return true;
          if (Array.isArray(r.bottleSplits) && r.bottleSplits.some(bs => {
            const bsBid = (bs.bottleId?._id || bs.bottleId)?.toString();
            return ((bsBid && l.bottleId === bsBid) || (bs.bottleName && (l.bottleName === bs.bottleName || l.label?.includes(bs.bottleName)))) && (Number(bs.qty) > 0);
          })) return true;
          if (Array.isArray(r.carriedStockAllocation) && r.carriedStockAllocation.some(ca => {
            const caCid = (ca.companyId?._id || ca.companyId)?.toString();
            const caBid = (ca.bottleId?._id || ca.bottleId)?.toString();
            return caCid === l.companyId && ((caBid && l.bottleId === caBid) || (ca.bottleName && (l.bottleName === ca.bottleName || l.label?.includes(ca.bottleName)))) && (Number(ca.qty) > 0);
          })) return true;
          return false;
        }));
      }
      if (linesInUse.length === 0) {
        linesInUse = updatedLines.filter(l => l.companyId === group.companyId);
      }
      if (linesInUse.length === 0) {
        linesInUse = updatedLines.filter(l => l.isDefault);
      }
      if (linesInUse.length === 0) {
        linesInUse = [updatedLines[0]];
      }
    }

    const poolPlainStock = linesInUse.length > 0
      ? linesInUse.reduce((sum, l) => sum + (Number(l.available) || 0), 0)
      : (Number.isFinite(Number(selectedStock.plainStock)) ? Number(selectedStock.plainStock) : 0);

    const poolOpeningStock = linesInUse.length > 0
      ? linesInUse.reduce((sum, l) => sum + (Number(l.openingStock) || 0), 0)
      : (openingStock !== null ? openingStock : null);

    const isPriorToOpening = Boolean(selectedStock?.isPriorToOpening || selectedStock?.stock?.isPriorToOpening || (linesInUse.length > 0 && linesInUse.some(l => l.isPriorToOpening)));
    const noTrackingStart = Boolean(selectedStock?.noTrackingStart || selectedStock?.stock?.noTrackingStart || (linesInUse.length > 0 && linesInUse.every(l => l.noTrackingStart)));
    const skipWarning = isPriorToOpening || noTrackingStart;

    const distinctCompaniesInUse = Array.from(new Set(linesInUse.map(l => l.companyName).filter(Boolean)));
    const badgeText = updatedLines.length >= 2
      ? (distinctCompaniesInUse.length > 1 ? distinctCompaniesInUse.join(' + ') : (distinctCompaniesInUse[0] || ''))
      : '';

    const totalReadyQty = warningRows.reduce((total, row) => total + (Number(row.producedQty !== undefined && row.producedQty !== '' ? row.producedQty : row.readyQty) || 0), 0);
    const evalResult = evaluateStockWarning({
      orderTotal: totalReadyQty,
      completedTotal: 0,
      availableStock: poolPlainStock,
      skipWarning,
      completedLabel: null,
      requirementLabel: "Ready qty",
      stockLabel: "Plain stock"
    });
    const warning = {
      hasWarning: evalResult.hasWarning,
      stockWarning: evalResult.stockWarning,
      runningOrderQty: totalReadyQty,
      readyTotal: totalReadyQty,
      need: evalResult.need,
      openingStock: poolOpeningStock,
      plainStock: poolPlainStock,
      lines: updatedLines,
      badgeText,
      badgeCompanies: distinctCompaniesInUse,
      overBy: evalResult.shortBy,
      shortBy: evalResult.shortBy,
      tooltip: evalResult.warningMessage,
      warningMessage: evalResult.warningMessage
    };

    for (const { plan, index } of group.targets) {
      const rowLineKeys = (plan.stockLineKeys ? String(plan.stockLineKeys).split(',') : []).map(s => s.trim()).filter(Boolean);
      let checkedLines = [];
      if (updatedLines.length > 0) {
        if (rowLineKeys.length > 0) {
          checkedLines = updatedLines.filter(l => rowLineKeys.includes(l.key));
        }
        if (checkedLines.length === 0 && Array.isArray(plan.stockSources) && plan.stockSources.length > 0) {
          const rowSourceSet = new Set(plan.stockSources.map(s => (s?._id || s)?.toString()).filter(Boolean));
          if (rowSourceSet.size > 0) {
            checkedLines = updatedLines.filter(l => rowSourceSet.has(l.companyId));
          }
        }
        if (checkedLines.length === 0 && Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0) {
          checkedLines = updatedLines.filter(l => plan.stockAllocation.some(a => {
            const aCid = (a.companyId?._id || a.companyId)?.toString();
            const aBid = (a.bottleId?._id || a.bottleId)?.toString();
            return aCid === l.companyId && (!l.bottleId || !aBid || aBid === l.bottleId || a.bottleName === l.bottleName) && (Number(a.qty) > 0);
          }));
        }
        if (checkedLines.length === 0) {
          checkedLines = linesInUse;
        }
      }
      const rowPlainStock = checkedLines.length > 0
        ? checkedLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0)
        : poolPlainStock;

      const warningKey = plan._id ? plan._id.toString() : String(plan.draftKey ?? index);
      warnings.set(warningKey, {
        ...warning,
        plainStock: rowPlainStock,
        lines: updatedLines,
        checkedLines,
        badgeText,
        badgeCompanies: distinctCompaniesInUse
      });
    }
  }
  return warnings;
};

const getBottlePerBoxByAlias = async (plans, bottlePerBoxMasters = null) => {
  const bottleNames = [...new Set(plans.flatMap(plan => [
    plan.bottleName,
    plan.plainBottle,
    plan.plainBottleName
  ]).filter(Boolean).map(name => String(name).trim()))];
  if (bottleNames.length === 0) return new Map();
  const regexes = bottleNames.map(name => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, "i"));
  const masters = bottlePerBoxMasters || await BottlePerBox.find({
    $or: [
      { plainBottleName: { $in: regexes } },
      { bottleName: { $in: regexes } },
      { bottleNames: { $in: regexes } }
    ],
    isDeleted: false
  }).select('plainBottleName bottleName bottleNames bottlePerBox').lean();
  const boxQtyByAlias = new Map();
  for (const master of masters) {
    const boxQty = Number(master.bottlePerBox) || 0;
    for (const alias of [master.plainBottleName, master.bottleName, ...(master.bottleNames || [])]) {
      if (alias && boxQty > 0) boxQtyByAlias.set(alias.trim().toUpperCase(), boxQty);
    }
  }
  return boxQtyByAlias;
};

const normalizePrintingComponents = (payload) => {
  const componentNames = [];
  const seenNames = new Set();
  const addComponentName = (name) => {
    const cleanName = String(name || "").trim();
    if (cleanName && !seenNames.has(cleanName)) {
      seenNames.add(cleanName);
      componentNames.push(cleanName);
    }
  };

  for (const header of (Array.isArray(payload.componentHeadersList) ? payload.componentHeadersList : [])) {
    addComponentName(header);
  }
  for (const component of (Array.isArray(payload.components) ? payload.components : [])) {
    addComponentName(component.itemType || component.componentType);
  }

  const quantityByName = new Map();
  for (const component of (Array.isArray(payload.components) ? payload.components : [])) {
    const name = String(component.itemType || component.componentType || "").trim();
    if (name) quantityByName.set(name, Number(component.quantity) || 0);
  }
  for (const name of componentNames) {
    if (!quantityByName.has(name)) quantityByName.set(name, 0);
  }

  payload.componentHeadersList = componentNames;
  payload.components = componentNames.map(name => ({
    itemType: name,
    componentType: name,
    quantity: quantityByName.get(name) || 0
  }));
};

// Stock sync helper for PLAIN shade Printing Plans
const syncPrintingPlanStockDeduction = async (planDocOrId, newProducedQty, userId = null) => {
  let plan = typeof planDocOrId === 'object' && planDocOrId._id ? planDocOrId : await PrintingPlan.findById(planDocOrId);
  if (!plan) return;

  const isPlainShade = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
  if (!isPlainShade) return;

  // Use the cumulative deduction from delta history if available
  const targetDeduction = (plan.deductionDeltaHistory || []).reduce((sum, d) => sum + d.delta, 0);

  plan.appliedStockDeduction = targetDeduction;
  await PrintingPlan.findByIdAndUpdate(plan._id, { $set: { appliedStockDeduction: targetDeduction } });

  await recomputePlainStock(plan.bottleName, plan.companyId, userId);
};

// Revert applied stock deduction completely (e.g. on soft delete)
const revertPrintingPlanStockDeduction = async (planDocOrId, userId = null) => {
  let plan = typeof planDocOrId === 'object' && planDocOrId._id ? planDocOrId : await PrintingPlan.findById(planDocOrId);
  if (!plan) return;

  plan.appliedStockDeduction = 0;
  await PrintingPlan.findByIdAndUpdate(plan._id, { $set: { appliedStockDeduction: 0 } });

  const isPlainShade = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
  if (isPlainShade && plan.bottleName) {
    await recomputePlainStock(plan.bottleName, plan.companyId, userId);
  }
};

// Helper to get all rows marked as sent to Ready To Dispatch before target date
// Returns a Set of Printing Plan IDs that have been sent
// This is used to skip sent rows during import (similar to completed rows)
const getSentToDispatchPrintingRows = async (targetDate = null, includeTargetDate = false) => {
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

  const sentPlans = await PrintingPlan.find(query).select('_id bottleName brandId printingToBeDone coatingShade').lean();

  // Build a set of identifiers (using bottle + brand + shade combo for matching)
  const sentSet = new Set();
  sentPlans.forEach(p => {
    const key = `${String(p.bottleName || '').trim().toUpperCase()}|${String(p.brandId || '')}|${String(p.printingToBeDone || '').trim().toUpperCase()}|${String(p.coatingShade || '').trim().toUpperCase()}`;
    sentSet.add(key);
  });

  return sentSet;
};

// Create Printing Plan Manually
exports.createPlan = async (req, res) => {
  try {
    const plansToInsert = Array.isArray(req.body) ? req.body : [req.body];

    for (const item of plansToInsert) {
      delete item.manualSoldQty;
      delete item.manualPendingQty;
      delete item.manualBaseReadyQty;
      delete item.manualBaseReadyBreakdown;
      await validatePrintingPlanVariant(item);
      if (item.lacquerPlanId) {
        const lacquerPlan = await LacquerPlan.findById(item.lacquerPlanId)
          .select("coatingCompletedQty coatedQty stockCoatedQty")
          .lean();
        if (!lacquerPlan) {
          throw new Error(`Linked Lacquer Plan "${item.lacquerPlanId}" was not found.`);
        }
        item.lacquerCoatingCompletedQty = getStockCoatedQty(lacquerPlan);
      }
    }

    // Duplicate check
    for (const item of plansToInsert) {
      if (item.planDate && item.brandId && item.bottleName) {
        const startOfDay = new Date(item.planDate);
        startOfDay.setUTCHours(0, 0, 0, 0);
        const endOfDay = new Date(item.planDate);
        endOfDay.setUTCHours(23, 59, 59, 999);

        const duplicateQuery = {
          planDate: { $gte: startOfDay, $lte: endOfDay },
          brandId: item.brandId,
          bottleName: { $regex: new RegExp("^" + item.bottleName.trim() + "$", "i") },
          printingToBeDone: item.printingToBeDone || "",
          isDeleted: false,
        };
        if (item.coatingShade) {
          duplicateQuery.coatingShade = { $regex: new RegExp("^" + item.coatingShade.trim() + "$", "i") };
        }
        const duplicate = await PrintingPlan.findOne(duplicateQuery);

        if (duplicate) {
          throw new Error(`A Printing Plan for Bottle "${item.bottleName}" with variant "${item.printingToBeDone}" and shade "${item.coatingShade || 'PLAIN'}" already exists for this date. Auto-generated entries from Lacquer Plan cannot be added manually again.`);
        }
      }
    }

    for (const item of plansToInsert) {
      normalizePrintingComponents(item);
      let effectiveCompanyId = item.companyId;
      if (!effectiveCompanyId && item.brandId) {
        const bDoc = await Brand.findById(item.brandId);
        if (bDoc && bDoc.companyId) {
          effectiveCompanyId = bDoc.companyId;
          item.companyId = effectiveCompanyId;
        }
      }
      let companyDoc = null;
      if (effectiveCompanyId) {
        companyDoc = await Company.findById(effectiveCompanyId).lean();
        if (companyDoc && companyDoc.isStockSupplier) {
          throw new Error("Stock supplier companies cannot be used for Printing Plan.");
        }
      }
      const isPlainShade = (item.coatingShade || "").trim().toUpperCase() === "PLAIN";
      const isShreno = String(companyDoc?.name || item.companyName || "").toUpperCase().includes("SHRENO");
      const orderQty = Number(item.orderQty) || 0;
      const producedQty = Number(item.producedQty) || 0;
      if (!Number.isFinite(producedQty) || producedQty < 0) {
        throw new Error("Ready Qty must be a non-negative number.");
      }
      item.producedQty = producedQty;
      item.orderQtyInitial = orderQty;
      item.producedQtyInitial = producedQty;
      item.qtyEntries = [];
      if (isPlainShade) {
        if (item.stockSources) {
          let sources = Array.isArray(item.stockSources) ? item.stockSources : [item.stockSources];
          sources = sources.map(s => s ? (s._id || s).toString() : null).filter(Boolean);
          item.stockSources = sources.map(s => new mongoose.Types.ObjectId(s));
        } else {
          item.stockSources = effectiveCompanyId ? [effectiveCompanyId] : [];
        }

        const prod = Number(item.producedQty) || 0;
        const allocRes = await validateStockAllocation(
          item.planDate,
          item.bottleName,
          effectiveCompanyId,
          item.stockSources,
          prod,
          item.stockAllocation,
          null,
          null,
          item.carriedStockAllocation,
          { useResolvedBottleDoc: true, includeNonSupplierSources: true }
        );
        item.stockSources = allocRes.stockSources;
        item.stockAllocation = allocRes.stockAllocation;
        item.stockAllocationInitial = allocRes.stockAllocation;
        item.plainBottleStock = allocRes.combinedAvailable;
        item.balanceToMake = calculateBalanceToMake(orderQty, producedQty);

        // Initialize deduction history for initial producedQty on PLAIN shade
        if (prod > 0) {
          item.deductionDeltaHistory = [{
            at: new Date(),
            delta: prod,
            fromQty: 0,
            toQty: prod,
            reason: 'initial-creation'
          }];
          item.appliedStockDeduction = prod;
        } else {
          item.deductionDeltaHistory = [];
          item.appliedStockDeduction = 0;
        }
      } else {
        const rawSplits = Array.isArray(item.bottleSplits) && item.bottleSplits.length > 0
          ? item.bottleSplits
          : (Array.isArray(item.stockAllocation) && item.stockAllocation.length > 0 ? item.stockAllocation : []);

        if (rawSplits.length > 0) {
          const splits = [];
          for (const s of rawSplits) {
            const targetDoc = await resolveBottlePerBoxDoc(s.bottleId || s.bottleName);
            const bpb = Number(targetDoc?.bottlePerBox) || Number(s.bottlePerBox) || Number(item.boxQty) || 0;
            const sQty = Number(s.qty) || 0;
            const rBoxes = bpb > 0 ? Math.floor(sQty / bpb) : 0;
            const lQty = bpb > 0 ? (sQty % bpb) : sQty;
            splits.push({
              bottleId: targetDoc?._id || s.bottleId,
              bottleName: targetDoc?.plainBottleName || targetDoc?.bottleName || s.bottleName,
              bottlePerBox: bpb || null,
              qty: sQty,
              readyBoxes: rBoxes,
              looseQty: lQty
            });
          }
          item.bottleSplits = splits;
          item.stockAllocation = splits.map(s => ({
            companyId: effectiveCompanyId,
            bottleId: s.bottleId,
            bottleName: s.bottleName,
            qty: s.qty,
            bottlePerBox: s.bottlePerBox
          }));
          item.readyBoxes = splits.reduce((sum, s) => sum + (s.readyBoxes || 0), 0);
          item.looseQty = splits.reduce((sum, s) => sum + (s.looseQty || 0), 0);
          item.bottlePerBoxLines = splits.length > 1
            ? splits.map(s => s.bottlePerBox ? `${s.bottlePerBox} (${s.bottleName})` : `Missing Bottle Per Box master (${s.bottleName})`)
            : splits.map(s => s.bottlePerBox ? String(s.bottlePerBox) : `Missing Bottle Per Box master (${s.bottleName})`);
          item.readyBoxesLines = splits.length > 1
            ? splits.map(s => `${s.readyBoxes} (${s.bottleName}) · Loose: ${s.looseQty}`)
            : [];
        } else {
          item.stockAllocation = [];
          item.stockAllocationInitial = [];
          item.stockSources = [];
        }
        if (!isShreno) item.plainBottleStock = undefined;
        item.balanceToMake = calculateBalanceToMake(orderQty, producedQty);
        // Initialize deduction tracking for colored shades (not used but for consistency)
        item.appliedStockDeduction = 0;
        item.deductionDeltaHistory = [];
      }
      if (Number(item.boxQty) > 0) {
        item.noOfBoxes = Math.ceil(orderQty / Number(item.boxQty));
      }
    }

    if (Array.isArray(req.body)) {
      const plans = await PrintingPlan.insertMany(plansToInsert);
      for (const p of plans) {
        await refreshSingleBottlePrintingBoxSnapshots(p);
        await p.save();
        await syncPrintingPlanStockDeduction(p, p.producedQty, req.user?._id);
        const isPlain = (p.coatingShade || "").trim().toUpperCase() === "PLAIN";
        if (isPlain) {
          await replayStockAllocations(p.bottleName, p.planDate, [p.companyId, ...(p.stockSources || [])], req.user?._id, null, { useResolvedBottleDoc: true });
        }
        await relinkNewPrintingPlan(p, req.user?._id);
      }
      return res.status(201).json({ success: true, data: await serializePrintingPlans(plans) });
    } else {
      // Single item: compute balanceToMake before saving
      const isPlainShade = (req.body.coatingShade || "").trim().toUpperCase() === "PLAIN";
      const orderQty = Number(req.body.orderQty) || 0;
      const producedQty = Number(req.body.producedQty) || 0;
      req.body.balanceToMake = calculateBalanceToMake(orderQty, producedQty);

      const plan = new PrintingPlan(req.body);
      
      await refreshSingleBottlePrintingBoxSnapshots(plan);
      await plan.save();
      await syncPrintingPlanStockDeduction(plan, plan.producedQty, req.user?._id);
      if (isPlainShade) {
        await replayStockAllocations(plan.bottleName, plan.planDate, [plan.companyId, ...(plan.stockSources || [])], req.user?._id, null, { useResolvedBottleDoc: true });
      }
      await relinkNewPrintingPlan(plan, req.user?._id);
      return res.status(201).json({ success: true, data: await serializePrintingPlan(plan) });
    }
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// Per-process FIFO concurrency limiter for heavy Printing Plan Excel Exports (max 1 active)
let _printingExportActive = false;
const _printingExportQueue = [];

function releasePrintingExportSlot() {
  _printingExportActive = false;
  while (_printingExportQueue.length > 0) {
    const next = _printingExportQueue.shift();
    if (next.cancelled) continue;
    if (typeof next.cleanup === "function") next.cleanup();
    _printingExportActive = true;
    next.resolve(releasePrintingExportSlot);
    return;
  }
}

function acquirePrintingExportSlot(req) {
  if (!_printingExportActive) {
    _printingExportActive = true;
    return Promise.resolve(releasePrintingExportSlot);
  }
  return new Promise((resolve, reject) => {
    const entry = { resolve, reject, cancelled: false, cleanup: null };
    if (typeof req?.on === "function") {
      const onClose = () => {
        if (entry.cancelled) return;
        entry.cancelled = true;
        const idx = _printingExportQueue.indexOf(entry);
        if (idx !== -1) _printingExportQueue.splice(idx, 1);
        const err = new Error("Client disconnected while waiting for export slot");
        err.name = "AbortError";
        err.statusCode = 499;
        reject(err);
      };
      req.on("close", onClose);
      entry.cleanup = () => {
        if (typeof req.off === "function") req.off("close", onClose);
        else if (typeof req.removeListener === "function") req.removeListener("close", onClose);
      };
    }
    _printingExportQueue.push(entry);
  });
}

// Get Plans
exports.getPlans = async (req, res) => {
  const isHeavyExport = String(req.query?.export || "").toLowerCase() === "true" ||
    String(req.query?.exportMode || "").toLowerCase() === "true";
  let releaseExportSlot = null;
  if (isHeavyExport) {
    try {
      releaseExportSlot = await acquirePrintingExportSlot(req);
    } catch (err) {
      if (err?.name === "AbortError") {
        if (!res.headersSent) return res.status(499).end();
        return;
      }
      throw err;
    }
  }
  try {
    const { date, month, fromDate, toDate, search, companyId } = req.query;
    let query = { isDeleted: false };

    if (companyId) {
      const companyBrands = await Brand.find({ companyId }).select('_id');
      query.$or = [
        { companyId: companyId },
        { brandId: { $in: companyBrands.map(b => b._id) } }
      ];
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
      query.bottleName = { $regex: search, $options: 'i' };
    }

    const plans = await PrintingPlan.find(query)
      .populate({
        path: 'brandId',
        select: 'name companyId',
        populate: {
          path: 'companyId',
          select: 'name'
        }
      })
      .populate("itemId")
      .populate("companyId", "name")
      .sort({ planDate: 1 })
      .lean();

    // Resolve parent LacquerPlan status for non-manual rows
    const lacquerPlanIds = plans
      .map(p => p.lacquerPlanId)
      .filter(id => id != null);

    const activeLacquerPlans = lacquerPlanIds.length > 0
      ? await LacquerPlan.find({ _id: { $in: lacquerPlanIds }, isDeleted: false })
        .select('_id process isDeleted rowOrder rowSeq groupId importGroupId importGroupIndex createdAt')
        .lean()
      : [];

    const activeLpMap = new Map(
      activeLacquerPlans.map(lp => [lp._id.toString(), lp])
    );

    const invalidProcessIdsToClean = [];

    // A missing/deleted parent detaches the row; it does not delete the Printing plan.
    const validPlans = plans.filter(plan => {
      if (plan.lacquerPlanId != null) {
        const parentLp = activeLpMap.get(plan.lacquerPlanId.toString());
        if (!parentLp || parentLp.isDeleted) {
          plan.lacquerPlanId = null;
          return true;
        }
        if (!isPrintingProcess(parentLp.process)) {
          invalidProcessIdsToClean.push(plan._id);
          return false;
        }
        plan.lacquerPlanId = parentLp;
        if (plan.rowOrder === undefined || plan.rowOrder === null || plan.rowOrder === 1) {
          plan.rowOrder = parentLp.rowOrder ?? plan.rowOrder;
        }
        if (plan.rowSeq === undefined || plan.rowSeq === null) {
          plan.rowSeq = parentLp.rowSeq ?? plan.rowSeq;
        }
        // Only copy grouping from parent LacquerPlan for PLAIN shades
        // Non-PLAIN shades (TR.RED, etc.) should remain independent with no groupId
        const isPlainCoating = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";

        if (isPlainCoating) {
          if (!plan.importGroupId) {
            plan.importGroupId = parentLp.importGroupId;
          }
          if (plan.importGroupIndex === undefined || plan.importGroupIndex === null) {
            plan.importGroupIndex = parentLp.importGroupIndex;
          }
          if (!plan.groupId) {
            plan.groupId = parentLp.groupId;
          }
        }
      }
      return true;
    });

    if (invalidProcessIdsToClean.length > 0) {
      PrintingPlan.updateMany(
        { _id: { $in: invalidProcessIdsToClean } },
        { $set: { isDeleted: true } }
      ).exec().catch(err => console.error("Error auto-cleaning orphan printing plans:", err));
    }

    // Augment plans with computed fields
    const allCompaniesList = await getOrLoadMaster("companies:all", () =>
      Company.find({ isDeleted: { $ne: true } }).select('_id name').lean()
    );
    const companyNameMap = new Map(allCompaniesList.map(c => [c._id.toString(), c.name]));
    const stockCache = new Map();
    const bottleMasters = await BottlePerBox.find({ isDeleted: { $ne: true } })
      .select('_id plainBottleName bottleName bottleNames bottlePerBox')
      .lean();
    const plainNameByAlias = new Map();
    const boxQtyByAlias = new Map();
    for (const bottle of bottleMasters) {
      for (const alias of [bottle.plainBottleName, bottle.bottleName, ...(bottle.bottleNames || [])]) {
        if (alias) {
          plainNameByAlias.set(alias.trim().toUpperCase(), bottle.plainBottleName);
          if (Number(bottle.bottlePerBox) > 0) boxQtyByAlias.set(alias.trim().toUpperCase(), Number(bottle.bottlePerBox));
        }
      }
    }
    const stockWarnings = await getPlainStockWarnings(validPlans, stockCache);
    const reqMemo = {
      lacquerRecords: new Map(),
      printingRecords: new Map(),
      identities: new Map(),
      canonicalBottles: new Map(),
      companies: new Map(),
      poolBottles: new Map(),
      shrenoStatus: new Map()
    };

    const augmentedPlans = [];
    const AUGMENT_CHUNK_SIZE = 20;
    for (let i = 0; i < validPlans.length; i += AUGMENT_CHUNK_SIZE) {
      if (i > 0) {
        await new Promise(resolve => setImmediate(resolve));
      }
      const chunk = validPlans.slice(i, i + AUGMENT_CHUNK_SIZE);
      const chunkResults = await Promise.all(chunk.map(async (plan) => {
      const isPlainShade = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
      const coatedStockAvailable = await getLivePrintingStock(plan, stockCache, false, reqMemo);
      const bNameKey = String(plan.bottleName || "").trim().toUpperCase();
      const pNameKey = String(plan.plainBottle || plan.plainBottleName || "").trim().toUpperCase();
      const boxQty = getEffectivePrintingBpb(plan, boxQtyByAlias.get(bNameKey) || boxQtyByAlias.get(pNameKey));
      const calculations = getPrintingPlanCalculations({ ...plan, boxQty });
      const { orderQty, producedQty, balanceToMake, completed, noOfBoxes } = calculations;

      let companyName = null;
      if (plan.brandId && plan.brandId.companyId) {
        companyName = plan.brandId.companyId.name;
      } else if (plan.companyId) {
        companyName = plan.companyId.name;
      }

      // Extract plain bottle name (without text-color suffix) from BottlePerBox master
      let plainBottleName = plan.plainBottle || plan.bottleName || '';
      if (plan.bottleName && !plan.plainBottle) {
        plainBottleName = plainNameByAlias.get(plan.bottleName.trim().toUpperCase()) || plainBottleName;
      }

      let rowUsedFrom = [];
      let rowUsedFromTooltip = '';
      if (isPlainShade && Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0) {
        const planCompanyId = (plan.companyId?._id || plan.companyId)?.toString();
        const hasExternalSource = plan.stockAllocation.some(a =>
          (a.companyId?._id || a.companyId)?.toString() !== planCompanyId && Number(a.qty) > 0
        );
        if (hasExternalSource) {
          rowUsedFrom = plan.stockAllocation
            .filter(a => Number(a.qty) > 0)
            .map(a => {
              const cIdStr = (a.companyId?._id || a.companyId)?.toString();
              return {
                companyId: cIdStr,
                companyName: companyNameMap.get(cIdStr) || 'Company',
                qty: Number(a.qty)
              };
            });
          rowUsedFromTooltip = rowUsedFrom.map(u => `${u.companyName}: ${u.qty}`).join(', ');
        }
      }

      const currentCalculations = getPrintingPlanCalculations(plan);
      const hasStockAdjustment = !isPlainShade && getPrintingStockAdjustmentQty(plan) !== null;
      const hasImpStock = !isPlainShade && !hasStockAdjustment && hasImportedStock(plan.importedStock);
      const effectiveImpStock = getImportedStockBalance(
        plan.importedStock,
        producedQty,
        currentCalculations.readyRejectionQty
      );
      const plainStockWarning = hasImpStock
        ? (Number(orderQty || 0) > effectiveImpStock
          ? { hasWarning: true, plainStock: effectiveImpStock, tooltip: `Order (${orderQty}) exceeds imported stock (${effectiveImpStock})` }
          : null)
        : (stockWarnings.get(plan._id.toString()) || null);
      
      // For non-PLAIN (lacquer) plans, use the same authoritative variant-specific stock calculation as the popup
      // This ensures variant-wise stock is correctly matched
      let displayedPlainStock;
      if (isPlainShade) {
        displayedPlainStock = Number(coatedStockAvailable);
      } else if (hasImpStock) {
        displayedPlainStock = effectiveImpStock;
      } else {
        const coatedRes = await calculateCoatedStockLines(plan, null, null, reqMemo);
        const adjustedCoatedRes = getPrintingStockWithAdjustment(plan, coatedRes);
        displayedPlainStock = Number(adjustedCoatedRes.selectedAvailable) || 0;
      }
      return {
        ...plan,
        ...getReadyBoxFields({ ...plan, boxQty, producedQty }),
        plainBottleStock: displayedPlainStock,
        plainBottleStockDisplay: displayedPlainStock,
        plainBottleName,
        coatedStockAvailable: displayedPlainStock,
        producedQty,
        readyRejectionQty: (plan.qtyEntries || [])
          .filter(entry => !entry.isDeleted && (entry.subType === "ready" || entry.subType === "carried"))
          .reduce((sum, entry) => sum + (Number(entry.rejectionQty) || 0), 0),
        balanceToMake,
        readyQty: producedQty,
        completed,
        noOfBoxes,
        plainStockWarning,
        companyName,
        stockSources: plan.stockSources || [],
        stockAllocation: plan.stockAllocation || [],
        carriedStockAllocation: plan.carriedStockAllocation || [],
        boxQty,
        usedFrom: rowUsedFrom,
        usedFromTooltip: rowUsedFromTooltip,
        badgeText: plainStockWarning?.badgeText || '',
        badgeCompanies: plainStockWarning?.badgeCompanies || []
      };
      }));
      augmentedPlans.push(...chunkResults);
    }

    const bottleBreakdowns = await computePlanBottleBreakdowns(augmentedPlans, {
      quantitySelector: row => row.producedQty,
      bottlePerBoxMasters: bottleMasters
    });
    const plansWithBottleBreakdowns = augmentedPlans.map((plan, index) => ({
      ...plan,
      ...(bottleBreakdowns[index] || {})
    }));
    await adoptStoredSoldPendingPlans(plansWithBottleBreakdowns, "PrintingPlan");
    await attachChallanSoldAndPending(plansWithBottleBreakdowns, "PrintingPlan");

    if (req.query.export === "true") {
      const exportData = plansWithBottleBreakdowns.map(p => {
        const {
          stockSources, stockAllocation, carriedStockAllocation, stockAllocationInitial,
          qtyEntries, bottleSplits, components, originalImportedValues, paginationMeta,
          usedFromTooltip, badgeCompanies, bottleBreakdown,
          availableBreakdown, soldBreakdown, pendingBreakdown,
          ...rest
        } = p;
        return rest;
      });
      return res.status(200).json({ success: true, data: exportData });
    }

    res.status(200).json({ success: true, data: plansWithBottleBreakdowns });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  } finally {
    if (releaseExportSlot) releaseExportSlot();
  }
};

// Get Plan by ID
exports.resolvePlanVariants = async (req, res) => {
  try {
    if (!Array.isArray(req.body?.rows)) {
      return res.status(400).json({ success: false, message: "Rows must be an array" });
    }
    const data = await resolvePlanVariants(req.body.rows);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("Error resolving printing plan variants:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

exports.getPlanById = async (req, res) => {
  try {
    const rawId = req.params.id ? req.params.id.split(',')[0].trim() : '';
    if (!rawId || !mongoose.Types.ObjectId.isValid(rawId)) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }
    const plan = await PrintingPlan.findById(rawId)
      .populate("brandId", "name")
      .populate("companyId", "name")
      .populate({
        path: "itemId",
        populate: {
          path: "variantId",
          select: "variantName"
        }
      })
      .lean();
    if (!plan || plan.isDeleted) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }

    const serialized = await serializePrintingPlan({
      ...plan,
      companyName: plan.companyId?.name || null
    });
    await attachChallanSoldAndPending([serialized], "PrintingPlan");
    const [planWithMasterDisplay] = await addPlanMasterDisplay([serialized]);
    // Return groupPlans for consistency so EditPrintingPlan can load data via direct URL
    res.status(200).json({
      success: true,
      data: planWithMasterDisplay,
      groupPlans: [planWithMasterDisplay],
      groupPlanIds: [planWithMasterDisplay._id.toString()]
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

exports.addOrderQty = async (req, res) => addPrintingQtyEntry(req, res, "order");

exports.addReadyQty = async (req, res) => addPrintingQtyEntry(req, res, "ready");

/**
 * POST /printing-plan/:id/preview-ready-qty
 * Compute server-side live preview for ready (printed) qty popup
 * Supports multi-line (per-source and per-bottle lines) and single-line mode for plain coating shade.
 */
exports.previewReadyQty = async (req, res) => {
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

    const plan = await PrintingPlan.findById(id).populate('companyId', 'name').lean();
    if (!plan || plan.isDeleted) {
      return res.status(404).json({ success: false, message: 'Plan not found' });
    }

    const isPlain = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
    const companyId = (plan.companyId?._id || plan.companyId)?.toString();
    const plainBottleName = plan.plainBottle || plan.bottleName;
    const targetDate = entryDate ? new Date(entryDate) : (plan.planDate ? new Date(plan.planDate) : new Date());

    let stockRes;
    let rawLines = [];
    let hasConnections = false;
    let isMultiLine = false;

    if (isPlain) {
      const canonicalBottle = await resolveCanonicalPlainBottle(plainBottleName, companyId);
      const planSources = Array.from(new Set([
        companyId,
        ...(plan.stockSources || []).map(s => (s._id || s).toString())
      ])).filter(Boolean);

      stockRes = await computeLivePlainStock(
        canonicalBottle,
        planSources,
        targetDate,
        null,
        null,
        { includeNonSupplierSources: true }
      );
      rawLines = stockRes.lines || [];
      hasConnections = Boolean(stockRes.hasConnections);
      isMultiLine = rawLines.length > 1;
    } else {
      const coatedPlan = {
        ...plan,
        planDate: targetDate
      };
      const coatedRes = getPrintingStockWithAdjustment(
        coatedPlan,
        await calculateCoatedStockLines(coatedPlan, null)
      );
      rawLines = coatedRes.lines || [];
      hasConnections = Boolean(coatedRes.hasConnections);
      isMultiLine = rawLines.length > 1 || hasConnections;
      stockRes = {
        lines: rawLines,
        available: coatedRes.available,
        hasConnections
      };
    }

    // Track how much has been produced/printed per line so far
    const activeReadyEntries = (plan.qtyEntries || []).filter(e => !e.isDeleted && e.subType === 'ready');
    const currentProduced = Number(plan.producedQty) || 0;
    const currentRejectedStockQty = activeReadyEntries.reduce((sum, entry) => sum + (Number(entry.rejectionQty) || 0), 0);
    const orderQty = Number(plan.orderQty) || 0;

    const lineProducedMap = new Map();
    if (Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0) {
      plan.stockAllocation.forEach(sa => {
        const sCid = (sa.companyId?._id || sa.companyId)?.toString();
        const sBid = (sa.bottleId?._id || sa.bottleId)?.toString();
        const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
        lineProducedMap.set(key, (lineProducedMap.get(key) || 0) + (Number(sa.qty) || 0));
        lineProducedMap.set(sCid, (lineProducedMap.get(sCid) || 0) + (Number(sa.qty) || 0));
      });
    } else {
      activeReadyEntries.forEach(entry => {
        if (entry.stockAllocation && Array.isArray(entry.stockAllocation) && entry.stockAllocation.length > 0) {
          entry.stockAllocation.forEach(sa => {
            const sCid = (sa.companyId?._id || sa.companyId)?.toString();
            const sBid = (sa.bottleId?._id || sa.bottleId)?.toString();
            const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
            lineProducedMap.set(key, (lineProducedMap.get(key) || 0) + (Number(sa.qty) || 0));
            lineProducedMap.set(sCid, (lineProducedMap.get(sCid) || 0) + (Number(sa.qty) || 0));
          });
        } else {
          const sCid = (entry.companyId?._id || entry.companyId || companyId)?.toString();
          const sBid = (entry.bottleId?._id || entry.bottleId)?.toString();
          const key = sBid ? `${sCid}_${sBid}` : `${sCid}_single`;
          lineProducedMap.set(key, (lineProducedMap.get(key) || 0) + (Number(entry.qty) || 0));
          lineProducedMap.set(sCid, (lineProducedMap.get(sCid) || 0) + (Number(entry.qty) || 0));
        }
      });
    }

    let linesData = [];
    let generalError = '';

    if (isMultiLine) {
      for (const line of rawLines) {
        const cLine = (clientLines || []).find(cl => cl.key === line.key) || {};
        const producedSoFar = lineProducedMap.get(line.key) ?? (lineProducedMap.size === 0 && line.isDefault ? currentProduced : 0);
        const defaultChecked = producedSoFar > 0 || Boolean(line.isDefault) || (line.companyId === companyId && Number(line.available) > 0);
        const checked = cLine.checked !== undefined ? Boolean(cLine.checked) : defaultChecked;
        const coatQty = cLine.coatQty !== undefined && cLine.coatQty !== '' ? Number(cLine.coatQty) : 0;
        const coatQtyRaw = cLine.coatQty !== undefined ? String(cLine.coatQty) : '';
        const rejectionBoxes = cLine.rejectionBoxes !== undefined && cLine.rejectionBoxes !== '' ? Number(cLine.rejectionBoxes) : 0;
        const rejectionBoxesRaw = cLine.rejectionBoxes !== undefined ? String(cLine.rejectionBoxes) : '';
        const rejectionLooseQty = cLine.rejectionLooseQty !== undefined && cLine.rejectionLooseQty !== '' ? Number(cLine.rejectionLooseQty) : 0;
        const rejectionLooseQtyRaw = cLine.rejectionLooseQty !== undefined ? String(cLine.rejectionLooseQty) : '';

        const bpb = hasConnections
          ? Number(line.bottlePerBox) || 0
          : getEffectivePrintingBpb(plan, line.bottlePerBox);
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
            } else if (Math.abs(coatQty) > producedSoFar) {
              lineError = `Cannot subtract ${Math.abs(coatQty)} from ${line.label}. Only ${producedSoFar} previously printed on this line.`;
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
          coatedSoFar: producedSoFar,
          lineError,
          afterStock,
          afterStockFormula
        });
      }
    } else {
      const line0 = rawLines[0] || {};
      const boxSize = getEffectivePrintingBpb(plan, line0.bottlePerBox);
      const bpb = boxSize;
      const hasMaster = bpb > 0;
      const currentCalculations = getPrintingPlanCalculations(plan);
      const hasStockAdjustment = !isPlain && getPrintingStockAdjustmentQty(plan) !== null;
      const hasImpStock = !isPlain && !hasStockAdjustment && hasImportedStock(plan.importedStock);
      const lineAvailable = hasImpStock
        ? getImportedStockBalance(
          plan.importedStock,
          currentCalculations.producedQty,
          currentCalculations.readyRejectionQty
        )
        : Number(stockRes.available ?? plan.plainBottleStock ?? 0);

      const coatQty = singleCoatQty !== '' ? Number(singleCoatQty) : 0;
      const rejectionBoxes = singleRejectionBoxes !== '' ? Number(singleRejectionBoxes) : 0;
      const rejectionLooseQty = singleRejectionQty !== '' ? Number(singleRejectionQty) : 0;
      const rejectionTotal = (boxSize > 0 ? rejectionBoxes * boxSize : 0) + rejectionLooseQty;

      let lineError = '';
      if (coatQty < 0 && rejectionTotal > 0) {
        lineError = 'Rejection Qty cannot be added when subtracting quantity.';
      } else if (coatQty < 0 && Math.abs(coatQty) > currentProduced) {
        lineError = 'Printed quantity cannot reduce the total below zero.';
      } else if (hasImpStock && (coatQty > 0 || rejectionTotal > 0) && coatQty + rejectionTotal > lineAvailable) {
        lineError = `Ready and rejected quantities exceed available imported stock. Available for this plan: ${Math.max(0, lineAvailable)}.`;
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
        bottleId: plan.itemId || null,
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
        coatedSoFar: currentProduced,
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
    const newTotalCoated = currentProduced + totalCoatedNow;
    const balanceToMake = calculateBalanceToMake(orderQty, newTotalCoated);

    if (newTotalCoated < 0) {
      generalError = 'Printed quantity cannot reduce the total below zero.';
    }

    const alreadySent = Number(plan.sentToReadyQty || 0);
    if (newTotalCoated < alreadySent) {
      generalError = `${alreadySent} already sent to Ready To Dispatch`;
    }

    const firstLineError = activeLines.find(l => l.lineError)?.lineError;
    if (firstLineError && !generalError) {
      generalError = firstLineError;
    }

    const openingPoolStock = availablePlainStock + currentProduced + currentRejectedStockQty;
    const newPoolStock = isMultiLine
      ? activeLines.reduce((sum, l) => sum + (Number(l.afterStock) || 0), 0)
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
      ? `New total = ${currentProduced} − ${Math.abs(totalCoatedNow)} = ${newTotalCoated}`
      : `New total = ${currentProduced} + ${totalCoatedNow} = ${newTotalCoated}`;
    const balanceText = `Balance to make = ${orderQty} − ${newTotalCoated} = ${balanceToMake}`;
    const stockLabel = isPlain ? 'Plain Stock' : 'Coated Stock';
    const plainStockSummaryText = isMultiLine
      ? `${stockLabel} = ${newPoolStock}`
      : (totalCoatedNow < 0
        ? `${stockLabel} = ${availablePlainStock} + ${Math.abs(totalCoatedNow)} = ${newPoolStock}`
        : `${stockLabel} = ${availablePlainStock} − ${totalCoatedNow} − ${totalRejected} rejected = ${newPoolStock}`);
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
        currentCoated: currentProduced,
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
    console.error('Error in previewReadyQty:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteQtyEntry = async (req, res) => {
  try {
    const plan = await PrintingPlan.findById(req.params.id);
    if (!plan || plan.isDeleted) {
      return res.status(404).json({ success: false, message: "Printing Plan not found." });
    }
    initializePrintingQtyHistory(plan);
    const entry = plan.qtyEntries.find(item => item._id?.toString() === req.params.entryId);
    if (!entry || entry.isDeleted) {
      return res.status(404).json({ success: false, message: "Quantity entry not found." });
    }
    const isPlain = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
    const manualCoatedStockBefore = entry.subType === "ready" && !isPlain &&
      getPrintingStockAdjustmentQty(plan) !== null
      ? await calculateCoatedStock(plan, null)
      : null;
    entry.isDeleted = true;
    entry.deletedAt = new Date();
    entry.deletedBy = req.user?.email || req.user?.name || "unknown";

    const calculations = getPrintingPlanCalculations(plan);
    const alreadySent = Number(plan.sentToReadyQty || 0);
    if (calculations.producedQty < alreadySent) {
      entry.isDeleted = false;
      return res.status(400).json({ success: false, message: `${alreadySent} already sent to Ready To Dispatch` });
    }
    const soldCheckErr = await checkPlanQuantityNotBelowSold(plan._id, "PrintingPlan", calculations.producedQty);
    if (soldCheckErr) {
      entry.isDeleted = false;
      return res.status(400).json({ success: false, message: soldCheckErr });
    }
    plan.orderQty = calculations.orderQty;
    plan.producedQty = calculations.producedQty;
    plan.balanceToMake = calculations.balanceToMake;
    plan.noOfBoxes = calculations.noOfBoxes;
    plan.completed = calculations.completed;
    const readyBoxFields = getReadyBoxFields({ ...plan.toObject(), boxQty: Number(plan.boxQty) || 0, producedQty: calculations.producedQty });
    plan.readyBoxes = readyBoxFields.readyBoxes;
    plan.looseQty = readyBoxFields.looseQty;
    plan.showLooseQty = readyBoxFields.showLooseQty;
    if (entry.subType === "ready") {
      await resolveEffectivePlanSplits(plan, null, true);
    }

    // Track deduction delta when deleting an entry on PLAIN shade
    if (isPlain && entry.subType === "ready") {
      const previousProducedQty = Number(plan.producedQty) || 0;
      const stockDeductionDeltaOnDelete = calculations.producedQty - previousProducedQty;

      if (!plan.deductionDeltaHistory) {
        plan.deductionDeltaHistory = [];
      }
      if (stockDeductionDeltaOnDelete !== 0) {
        plan.deductionDeltaHistory.push({
          at: new Date(),
          delta: stockDeductionDeltaOnDelete,
          fromQty: previousProducedQty,
          toQty: calculations.producedQty,
          reason: 'entry-delete'
        });
      }
      // appliedStockDeduction now tracks TOTAL cumulative deduction (sum of all deltas)
      const totalCumulativeDeduction = (plan.deductionDeltaHistory || []).reduce((sum, d) => sum + d.delta, 0);
      plan.appliedStockDeduction = totalCumulativeDeduction;
    }

    await refreshSingleBottlePrintingBoxSnapshots(plan);
    await plan.save();
    await propagatePrintingChainUpdates(plan, entry._id);
    if (manualCoatedStockBefore !== null) {
      await reconcileManualCoatedStockAfterReadyChange(
        plan,
        manualCoatedStockBefore,
        -(Number(entry.qty) || 0) - (Number(entry.rejectionQty) || 0)
      );
    }

    if (entry.subType === "order") {
      await updateLinkedLacquerOrder(plan, calculations.orderQty, null, { removeOrderQtyEntry: entry });
    }
    if (entry.subType === "ready" && isPlain) {
      const replay = await replayStockAllocations(
        plan.bottleName,
        plan.planDate,
        [plan.companyId, ...(plan.stockSources || [])],
        req.user?._id,
        null,
        { useResolvedBottleDoc: true, includeNonSupplierSources: true }
      );
      if (!replay?.success) {
        return res.status(400).json({ success: false, message: replay?.message || "Plain stock replay failed." });
      }
    }

    const { invalidateStockCache } = require("../utils/erpCache");
    invalidateStockCache();

    const updated = await PrintingPlan.findById(req.params.id)
      .populate("companyId", "name")
      .populate("brandId", "name")
      .lean();
    res.status(200).json({
      success: true,
      data: await serializePrintingPlan(updated),
      message: "Quantity entry deleted and totals recomputed."
    });
  } catch (error) {
    console.error("Error deleting Printing quantity entry:", error);
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// Update Plan
exports.updatePlan = async (req, res) => {
  try {
    const plan = await PrintingPlan.findById(req.params.id);
    if (!plan || plan.isDeleted) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }
    // Check permission for editing colored stock (importedStock)
    if (req.body.importedStock !== undefined && (req.body.importedStock !== null || req.body.importedStock === null)) {
      const shade = (plan.coatingShade || "").trim().toUpperCase();
      // Refuse to edit importedStock on plain-shade rows
      if (!shade || shade === "PLAIN") {
        return res.status(400).json({ success: false, message: "Plain-shade rows cannot have their stock edited." });
      }
      // This is a colored bottle stock edit - check permission
      if (!req.user || !req.ability) {
        return res.status(403).json({ success: false, message: "Permission denied" });
      }
      const canEditColoredStock = req.ability.can('edit', 'printingplan-colored-stock');
      if (!canEditColoredStock) {
        return res.status(403).json({ success: false, message: "You do not have permission to edit colored bottle stock." });
      }
    }
    initializePrintingQtyHistory(plan);
    const previous = {
      isPlain: (plan.coatingShade || "").trim().toUpperCase() === "PLAIN",
      bottleName: plan.bottleName,
      companyId: plan.companyId,
      planDate: plan.planDate,
      stockSources: [...(plan.stockSources || [])]
    };
    const updateData = { ...req.body };
    const orderQtyAtLoad = req.body.orderQtyAtLoad !== undefined
      ? Number(req.body.orderQtyAtLoad)
      : null;
    delete updateData.orderQtyAtLoad;
    normalizePrintingComponents(updateData);
    for (const field of ["balanceToMake", "noOfBoxes", "completed", "plainBottleStock", "lacquerCoatingCompletedQty", "qtyEntries", "orderQtyInitial", "producedQtyInitial", "stockAllocationInitial", "appliedStockDeduction", "allocationShortfall", "shortfallQty", "quantityHistory", "stockContext", "carriedProducedQty", "manualSoldQty", "manualPendingQty", "manualBaseReadyQty", "manualBaseReadyBreakdown"]) {
      delete updateData[field];
    }
    if (updateData.importedStock !== undefined) {
      const isExcelImportedRow = Boolean(plan.originalImportedValues);
      if (!isExcelImportedRow) {
        return res.status(400).json({
          success: false,
          message: "importedStock can only be edited on Excel-imported rows."
        });
      }
      const rawImp = updateData.importedStock;
      updateData.importedStock = (rawImp === null || rawImp === "" || Number(rawImp) <= 0 || !Number.isFinite(Number(rawImp)))
        ? null
        : Number(rawImp);
    }
    const contentChanged =
      (updateData.orderQty !== undefined && Number(updateData.orderQty) !== Number(plan.orderQty)) ||
      (updateData.producedQty !== undefined && Number(updateData.producedQty) !== Number(plan.producedQty)) ||
      (updateData.boxQty !== undefined && Number(updateData.boxQty || 0) !== Number(plan.boxQty || 0)) ||
      (updateData.coatingShade !== undefined && String(updateData.coatingShade || "") !== String(plan.coatingShade || "")) ||
      (updateData.printingToBeDone !== undefined && String(updateData.printingToBeDone || "") !== String(plan.printingToBeDone || "")) ||
      (updateData.textColor !== undefined && String(updateData.textColor || "") !== String(plan.textColor || "")) ||
      (updateData.remarks !== undefined && String(updateData.remarks || "") !== String(plan.remarks || ""));
    if (contentChanged || req.body.isEditedAfterImport === true) {
      updateData.isEditedAfterImport = true;
      updateData.lastEditedAt = new Date();
    } else {
      delete updateData.isEditedAfterImport;
    }
    const nextCompanyId = updateData.companyId || plan.companyId;
    let nextCompany = null;
    if (nextCompanyId) {
      nextCompany = await Company.findById(nextCompanyId).lean();
      if (nextCompany?.isStockSupplier) {
        return res.status(400).json({ success: false, message: "Stock supplier companies cannot be used for Printing Plan." });
      }
    }
    const hasQuantityHistory = (plan.qtyEntries || []).some(entry => !entry.isDeleted);
    const nextBottleName = updateData.bottleName || plan.bottleName;
    const nextBrandId = updateData.brandId || plan.brandId;
    const nextShade = updateData.coatingShade ?? plan.coatingShade;
    const nextDate = updateData.planDate || plan.planDate;
    const nextIsPlain = (nextShade || "").trim().toUpperCase() === "PLAIN";
    const nextPrintingToBeDone = updateData.printingToBeDone !== undefined
      ? updateData.printingToBeDone
      : plan.printingToBeDone;
    const nextPrintingVariant = updateData.printingVariant !== undefined
      ? updateData.printingVariant
      : plan.printingVariant;
    
    // NEW: Validate coloured stock requires variant
    const nextNormalizedVariant = normalizeVariantName(nextPrintingToBeDone || nextPrintingVariant || "");
    if (!nextIsPlain && !nextNormalizedVariant) {
      throw new Error("Coloured stock (non-PLAIN coating shade) requires a variant to be specified. Empty variant is only allowed for PLAIN coating shade.");
    }
    
    const variantIdentityChanged =
      String(nextCompanyId?._id || nextCompanyId || "") !== String(plan.companyId?._id || plan.companyId || "") ||
      String(nextBrandId?._id || nextBrandId || "") !== String(plan.brandId?._id || plan.brandId || "") ||
      normalizeBottleName(nextBottleName) !== normalizeBottleName(plan.bottleName) ||
      normalizeVariantName(nextPrintingToBeDone) !== normalizeVariantName(plan.printingToBeDone) ||
      normalizeVariantName(nextPrintingVariant) !== normalizeVariantName(plan.printingVariant);
    if (variantIdentityChanged) {
      await validatePrintingPlanVariant({
        companyId: nextCompanyId,
        brandId: nextBrandId,
        bottleName: nextBottleName,
        printingToBeDone: nextPrintingToBeDone,
        printingVariant: nextPrintingVariant
      });
    }
    const identityChanged = String(nextBottleName || "") !== String(plan.bottleName || "") ||
      String(nextCompanyId || "") !== String(plan.companyId || "") ||
      (nextShade || "").trim().toUpperCase() !== (plan.coatingShade || "").trim().toUpperCase();
    if (hasQuantityHistory && identityChanged) {
      return res.status(400).json({ success: false, message: "Bottle, company, and coating shade cannot change after quantity history has been recorded." });
    }

    const currentCalculations = getPrintingPlanCalculations(plan);
    const orderQty = updateData.orderQty !== undefined ? Number(updateData.orderQty) : currentCalculations.orderQty;
    const producedQty = updateData.producedQty !== undefined ? Number(updateData.producedQty) : currentCalculations.producedQty;
    const loadedOrderQty = Number.isFinite(orderQtyAtLoad) ? orderQtyAtLoad : currentCalculations.orderQty;
    const orderQtyChanged = updateData.orderQty !== undefined && orderQty !== loadedOrderQty;
    if (!Number.isFinite(orderQty) || orderQty < 0 || !Number.isFinite(producedQty) || producedQty < 0) {
      return res.status(400).json({ success: false, message: "Order Qty and Ready Qty must be non-negative numbers." });
    }
    const alreadySent = Number(plan.sentToReadyQty || 0);
    if (producedQty < alreadySent) {
      return res.status(400).json({ success: false, message: `${alreadySent} already sent to Ready To Dispatch` });
    }
    const soldCheckErr = await checkPlanQuantityNotBelowSold(plan._id, "PrintingPlan", producedQty);
    if (soldCheckErr) {
      return res.status(400).json({ success: false, message: soldCheckErr });
    }

    const activeOrderEntries = getQtyEntryTotal(plan, "order");
    let activeReadyEntries = getQtyEntryTotal(plan, "ready");
    const hasCarriedProduction = Boolean(
      plan.importedFromId ||
      Number(plan.carriedProducedQty || plan.carriedFromProducedQty || 0) > 0
    );
    const orderQtyUnchanged = orderQty === currentCalculations.orderQty;
    const producedQtyUnchanged = producedQty === currentCalculations.producedQty;
    const orderQtyInitial = orderQtyUnchanged && Number.isFinite(Number(plan.orderQtyInitial))
      ? Number(plan.orderQtyInitial)
      : orderQty - activeOrderEntries;
    const carriedOpeningQty = hasCarriedProduction
      ? Math.max(
        Number(plan.carriedProducedQty || plan.carriedFromProducedQty || 0) || 0,
        plan.producedQtyInitial !== null && plan.producedQtyInitial !== undefined
          ? Number(plan.producedQtyInitial) || 0
          : 0,
        Math.max(0, currentCalculations.producedQty - activeReadyEntries)
      )
      : 0;
    let producedQtyInitial = producedQtyUnchanged && Number.isFinite(Number(plan.producedQtyInitial))
      ? Number(plan.producedQtyInitial)
      : producedQty - activeReadyEntries;
    if (hasCarriedProduction && !producedQtyUnchanged) {
      if (producedQty < carriedOpeningQty) {
        return res.status(400).json({
          success: false,
          message: `Ready Qty cannot be reduced below the carried quantity of ${carriedOpeningQty}.`
        });
      }
      producedQtyInitial = carriedOpeningQty;
    }

    const storedStockAllocation = (plan.stockAllocation || []).map(allocation =>
      allocation.toObject ? allocation.toObject() : { ...allocation }
    );
    const storedBottleSplits = (plan.bottleSplits || []).map(split =>
      split.toObject ? split.toObject() : { ...split }
    );
    const allocationKey = allocation => {
      const companyId = (allocation.companyId?._id || allocation.companyId)?.toString() || "";
      const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString() || "";
      const bottleName = String(allocation.bottleName || "").trim().toUpperCase();
      return `${companyId}|${bottleId || bottleName}`;
    };
    const buildAllocationDelta = (before, after, delta) => {
      const totals = new Map();
      const addTotals = (allocations, sign) => {
        for (const allocation of allocations || []) {
          const key = allocationKey(allocation);
          const current = totals.get(key) || {
            companyId: allocation.companyId || nextCompanyId,
            bottleId: allocation.bottleId || null,
            bottleName: allocation.bottleName || nextBottleName,
            bottlePerBox: Number(allocation.bottlePerBox) || Number(plan.boxQty) || null,
            qty: 0
          };
          current.qty += sign * (Number(allocation.qty) || 0);
          totals.set(key, current);
        }
      };
      addTotals(before, -1);
      addTotals(after, 1);
      const adjustments = Array.from(totals.values()).filter(allocation => allocation.qty !== 0);
      const allocatedDelta = adjustments.reduce((sum, allocation) => sum + allocation.qty, 0);
      const remainder = delta - allocatedDelta;
      if (adjustments.length > 0) {
        adjustments[adjustments.length - 1].qty += remainder;
      } else if (delta !== 0) {
        const weightedAllocations = (after?.length ? after : before || [])
          .filter(allocation => allocation.bottleId || allocation.bottleName);
        const totalWeight = weightedAllocations.reduce(
          (sum, allocation) => sum + Math.abs(Number(allocation.qty) || 0),
          0
        );
        if (totalWeight > 0) {
          let remaining = delta;
          weightedAllocations.forEach((allocation, index) => {
            const qty = index === weightedAllocations.length - 1
              ? remaining
              : delta * Math.abs(Number(allocation.qty) || 0) / totalWeight;
            remaining -= qty;
            adjustments.push({
              companyId: allocation.companyId || nextCompanyId,
              bottleId: allocation.bottleId || null,
              bottleName: allocation.bottleName || nextBottleName,
              bottlePerBox: Number(allocation.bottlePerBox) || Number(plan.boxQty) || null,
              qty
            });
          });
        } else {
          adjustments.push({
            companyId: nextCompanyId,
            bottleId: plan.bottleId || plan.plainBottleId || null,
            bottleName: nextBottleName,
            bottlePerBox: Number(plan.boxQty) || null,
            qty: delta
          });
        }
      }
      return adjustments;
    };
    const mergeAllocationRows = (base, additions) => {
      const merged = new Map();
      for (const allocation of [...(base || []), ...(additions || [])]) {
        const key = allocationKey(allocation);
        const current = merged.get(key) || {
          companyId: allocation.companyId || nextCompanyId,
          bottleId: allocation.bottleId || null,
          bottleName: allocation.bottleName || nextBottleName,
          bottlePerBox: Number(allocation.bottlePerBox) || Number(plan.boxQty) || null,
          qty: 0
        };
        current.qty += Number(allocation.qty) || 0;
        merged.set(key, current);
      }
      return Array.from(merged.values()).filter(allocation => allocation.qty !== 0);
    };
    const appendImportedReadyAdjustment = (adjustments, runningTotal) => {
      const delta = producedQty - currentCalculations.producedQty;
      if (!hasCarriedProduction || producedQtyUnchanged || delta === 0) return;
      const firstAllocation = adjustments[0] || {};
      plan.qtyEntries.push({
        type: "edit-adjustment",
        subType: "ready",
        qty: delta,
        rejectionQty: 0,
        rejectionSeparate: true,
        rejectionBoxes: 0,
        rejectionLooseQty: 0,
        runningTotal,
        stockAllocation: adjustments.map(({ companyId, bottleId, qty }) => ({
          companyId,
          bottleId,
          qty
        })),
        companyId: firstAllocation.companyId || nextCompanyId,
        bottleId: firstAllocation.bottleId || plan.bottleId || plan.plainBottleId || null,
        bottleName: firstAllocation.bottleName || nextBottleName,
        bottlePerBox: Number(firstAllocation.bottlePerBox) || Number(plan.boxQty) || null,
        at: new Date(),
        by: req.user?.email || req.user?.name || "unknown",
        note: "Edited Ready Qty",
        isDeleted: false
      });
      activeReadyEntries = getQtyEntryTotal(plan, "ready");
    };

    if (nextIsPlain && !hasCarriedProduction && !producedQtyUnchanged && producedQty < activeReadyEntries) {
      const adjustmentQty = producedQty - activeReadyEntries;
      const currentAllocation = Array.isArray(plan.stockAllocation) ? plan.stockAllocation : [];
      let allocatedAdjustment = 0;
      const adjustmentAllocations = currentAllocation.map((allocation, index) => {
        const allocationQty = Number(allocation.qty) || 0;
        const qty = index === currentAllocation.length - 1
          ? adjustmentQty - allocatedAdjustment
          : Math.round(adjustmentQty * (allocationQty / Math.max(1, currentCalculations.producedQty)));
        allocatedAdjustment += qty;
        return {
          companyId: allocation.companyId,
          bottleId: allocation.bottleId,
          bottleName: allocation.bottleName,
          qty
        };
      });
      plan.qtyEntries.push({
        type: "edit-adjustment",
        subType: "ready",
        qty: adjustmentQty,
        rejectionQty: 0,
        rejectionBoxes: 0,
        rejectionLooseQty: 0,
        runningTotal: producedQty,
        stockAllocation: adjustmentAllocations,
        at: new Date(),
        by: req.user?.email || req.user?.name || "unknown",
        note: "Edited Ready Qty",
        isDeleted: false
      });
      activeReadyEntries = producedQty;
      producedQtyInitial = 0;
    }
    if (orderQtyInitial < 0 || producedQtyInitial < 0) {
      return res.status(400).json({
        success: false,
        message: `Totals cannot be lower than the active quantity history. order=${orderQtyInitial}, ready=${producedQtyInitial}`
      });
    }

    plan.set(updateData);
    plan.orderQtyInitial = orderQtyInitial;
    plan.producedQtyInitial = producedQtyInitial;
    plan.orderQty = orderQty;
    plan.producedQty = producedQty;
    const finalBoxQty = Number(updateData.boxQty !== undefined ? updateData.boxQty : plan.boxQty) || 0;
    plan.balanceToMake = calculateBalanceToMake(orderQty, producedQty);
    plan.noOfBoxes = finalBoxQty > 0 ? Math.ceil(orderQty / finalBoxQty) : 0;

    // Track deduction delta when editing producedQty on PLAIN shade
    let stockDeductionDeltaOnEdit = 0;
    if (nextIsPlain && updateData.producedQty !== undefined) {
      const previousProducedQty = currentCalculations.producedQty;
      stockDeductionDeltaOnEdit = producedQty - previousProducedQty;

      if (!plan.deductionDeltaHistory) {
        plan.deductionDeltaHistory = [];
      }
      if (stockDeductionDeltaOnEdit !== 0) {
        plan.deductionDeltaHistory.push({
          at: new Date(),
          delta: stockDeductionDeltaOnEdit,
          fromQty: previousProducedQty,
          toQty: producedQty,
          reason: 'manual-edit'
        });
      }
    }

    if (nextIsPlain) {
      const stockSources = normalizeSourceIds(updateData.stockSources !== undefined ? updateData.stockSources : plan.stockSources, nextCompanyId);
      const allocationKey = allocation => {
        const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
        const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString();
        const bottleName = String(allocation.bottleName || "").trim().toUpperCase();
        return `${companyId}|${bottleId || bottleName}`;
      };
      const submittedAllocations = Array.isArray(updateData.stockAllocation) ? updateData.stockAllocation : null;
      const currentAllocationMap = new Map(storedStockAllocation.map(allocation => [allocationKey(allocation), Number(allocation.qty) || 0]));
      const currentCompanyTotals = new Map();
      const submittedCompanyTotals = new Map();
      for (const allocation of storedStockAllocation) {
        const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
        currentCompanyTotals.set(companyId, (currentCompanyTotals.get(companyId) || 0) + (Number(allocation.qty) || 0));
      }
      for (const allocation of submittedAllocations || []) {
        const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
        submittedCompanyTotals.set(companyId, (submittedCompanyTotals.get(companyId) || 0) + (Number(allocation.qty) || 0));
      }
      const submittedAllocationMatches = submittedAllocations
        ? submittedAllocations.every(allocation =>
          allocation.bottleId || allocation.bottleName
            ? currentAllocationMap.has(allocationKey(allocation)) &&
              (Number(allocation.qty) || 0) === currentAllocationMap.get(allocationKey(allocation))
            : (submittedCompanyTotals.get((allocation.companyId?._id || allocation.companyId)?.toString()) ||
              0) === (currentCompanyTotals.get((allocation.companyId?._id || allocation.companyId)?.toString()) || 0)
        )
        : true;
      const currentSourceIds = normalizeSourceIds(plan.stockSources, plan.companyId).sort();
      const stockSourcesUnchanged = stockSources.slice().sort().every((sourceId, index) => sourceId === currentSourceIds[index]) &&
        stockSources.length === currentSourceIds.length;
      const preserveExistingAllocation = producedQty === currentCalculations.producedQty &&
        stockSourcesUnchanged &&
        submittedAllocationMatches;

      let allocationResult;
      if (preserveExistingAllocation) {
        allocationResult = {
          stockSources: plan.stockSources,
          stockAllocation: storedStockAllocation,
          bottleSplits: storedBottleSplits,
          readyBoxes: plan.readyBoxes,
          looseQty: plan.looseQty,
          bottlePerBoxLines: plan.bottlePerBoxLines,
          readyBoxesLines: plan.readyBoxesLines
        };
      } else {
        let proposedAllocation = updateData.stockAllocation;
        if (!Array.isArray(proposedAllocation)) {
          if (stockSources.length === 1) {
            proposedAllocation = [{ companyId: stockSources[0], qty: producedQty }];
          } else {
            return res.status(400).json({ success: false, message: "A stock split is required when Ready Qty changes with multiple stock sources selected." });
          }
        }
        await resolveEffectivePlanSplits(plan, null, true);
        allocationResult = await validateStockAllocation(
          nextDate,
          nextBottleName,
          nextCompanyId,
          stockSources,
          producedQty,
          proposedAllocation,
          plan._id,
          null,
          plan.carriedStockAllocation,
          {
            useResolvedBottleDoc: true,
            includeNonSupplierSources: true,
            isUneditedImport: Boolean(plan.importedFromId && !plan.isEditedAfterImport && (updateData.isEditedAfterImport === undefined || !updateData.isEditedAfterImport))
          }
        );
      }
      const importedReadyDelta = producedQty - currentCalculations.producedQty;
      if (hasCarriedProduction && !producedQtyUnchanged && importedReadyDelta !== 0) {
        const adjustmentAllocations = buildAllocationDelta(
          storedStockAllocation,
          allocationResult.stockAllocation,
          importedReadyDelta
        );
        appendImportedReadyAdjustment(adjustmentAllocations, producedQty);
      }
      const entryAllocations = getEntryAllocationTotals(plan, []);
      const entryAllocationBySource = new Map(entryAllocations.map(allocation => [allocation.companyId.toString(), Number(allocation.qty) || 0]));
      const initialAllocations = allocationResult.stockAllocation.map(allocation => ({
        companyId: allocation.companyId,
        bottleId: allocation.bottleId,
        qty: Number(allocation.qty) - (entryAllocationBySource.get(allocation.companyId.toString()) || 0)
      }));
      if (initialAllocations.some(allocation => !Number.isInteger(allocation.qty) || allocation.qty < 0) ||
        initialAllocations.reduce((sum, allocation) => sum + allocation.qty, 0) !== producedQtyInitial) {
        return res.status(400).json({ success: false, message: "The stock allocation must cover the opening Ready Qty and all active history entries." });
      }
      plan.stockSources = allocationResult.stockSources;
      plan.stockAllocation = allocationResult.stockAllocation;
      plan.stockAllocationInitial = initialAllocations.filter(allocation => allocation.qty > 0 || allocation.bottleId);
      plan.bottleSplits = allocationResult.bottleSplits;
      plan.readyBoxes = allocationResult.readyBoxes;
      plan.looseQty = allocationResult.looseQty;
      plan.bottlePerBoxLines = allocationResult.bottlePerBoxLines;
      plan.readyBoxesLines = allocationResult.readyBoxesLines;
      const selectedPlainStock = await computeSelectedPlainStock(
        nextBottleName,
        [{
          companyId: nextCompanyId,
          stockSources: allocationResult.stockSources,
          stockAllocation: allocationResult.stockAllocation
        }],
        nextDate,
        plan._id,
        null,
        { useResolvedBottleDoc: true, includeNonSupplierSources: true }
      );
      plan.plainBottleStock = selectedPlainStock.plainStock;

      // appliedStockDeduction now tracks TOTAL cumulative deduction (sum of all deltas)
      const totalCumulativeDeduction = (plan.deductionDeltaHistory || []).reduce((sum, d) => sum + d.delta, 0);
      plan.appliedStockDeduction = totalCumulativeDeduction;
    } else {
      const submittedAllocation = Array.isArray(updateData.stockAllocation) ? updateData.stockAllocation : [];
      const rawSplits = submittedAllocation.some(split => split.bottleId || split.bottleName)
        ? submittedAllocation
        : (Array.isArray(updateData.bottleSplits) && updateData.bottleSplits.length > 0
          ? updateData.bottleSplits
          : submittedAllocation);

      if (rawSplits.length > 0) {
        const getBottleKey = split => {
          const bottleId = (split.bottleId?._id || split.bottleId)?.toString();
          return bottleId
            ? `id:${bottleId}`
            : `name:${String(split.bottleName || "").trim().toUpperCase()}`;
        };
        const existingBottleSplits = new Map(storedBottleSplits.map(split => [getBottleKey(split), split]));
        const existingStockAllocations = new Map(storedStockAllocation.map(allocation => [getBottleKey(allocation), allocation]));
        const submittedStockAllocations = new Map(submittedAllocation.map(allocation => [getBottleKey(allocation), allocation]));
        const splits = [];
        for (const s of rawSplits) {
          const targetDoc = await resolveBottlePerBoxDoc(s.bottleId || s.bottleName);
          const bpb = Number(targetDoc?.bottlePerBox) || Number(s.bottlePerBox) || Number(plan.boxQty) || 0;
          const sQty = Number(s.qty) || 0;
          const rBoxes = bpb > 0 ? Math.floor(sQty / bpb) : 0;
          const lQty = bpb > 0 ? (sQty % bpb) : sQty;
          const bottleId = targetDoc?._id || s.bottleId;
          const bottleName = targetDoc?.plainBottleName || targetDoc?.bottleName || s.bottleName;
          const existingSplit = existingBottleSplits.get(getBottleKey({ bottleId, bottleName }));
          splits.push({
            ...(existingSplit?._id ? { _id: existingSplit._id } : {}),
            bottleId,
            bottleName,
            bottlePerBox: bpb || null,
            qty: sQty,
            readyBoxes: rBoxes,
            looseQty: lQty
          });
        }
        plan.bottleSplits = splits;
        plan.stockAllocation = splits.map(s => {
          const key = getBottleKey(s);
          const allocation = submittedStockAllocations.get(key) || existingStockAllocations.get(key);
          return {
            ...(allocation?._id ? { _id: allocation._id } : {}),
            companyId: nextCompanyId,
            bottleId: s.bottleId,
            bottleName: s.bottleName,
            qty: s.qty,
            bottlePerBox: s.bottlePerBox
          };
        });
        if (Number(plan.producedQtyInitial) === 0 &&
          getQtyEntryTotal(plan, "ready") === 0 &&
          splits.every(split => Number(split.qty) === 0)) {
          const currentInitialAllocations = Array.isArray(plan.stockAllocationInitial) ? plan.stockAllocationInitial : [];
          const currentInitialByBottle = new Map(currentInitialAllocations.map(allocation => [getBottleKey(allocation), allocation]));
          const initialAllocations = splits.map(split => {
            const existing = currentInitialByBottle.get(getBottleKey(split));
            return {
              ...(existing?._id ? { _id: existing._id } : {}),
              companyId: nextCompanyId,
              bottleId: split.bottleId,
              qty: Number(split.qty) || 0
            };
          });
          const sameInitialAllocations = currentInitialAllocations.length === initialAllocations.length &&
            initialAllocations.every((allocation, index) => {
              const current = currentInitialAllocations[index];
              return getBottleKey(current) === getBottleKey(allocation) &&
                ((current.companyId?._id || current.companyId)?.toString() === (nextCompanyId?._id || nextCompanyId)?.toString()) &&
                Number(current.qty) === Number(allocation.qty);
            });
          if (!sameInitialAllocations) plan.stockAllocationInitial = initialAllocations;
        }
        plan.readyBoxes = splits.reduce((sum, s) => sum + (s.readyBoxes || 0), 0);
        plan.looseQty = splits.reduce((sum, s) => sum + (s.looseQty || 0), 0);
        plan.bottlePerBoxLines = splits.length > 1
          ? splits.map(s => s.bottlePerBox ? `${s.bottlePerBox} (${s.bottleName})` : `Missing Bottle Per Box master (${s.bottleName})`)
          : splits.map(s => s.bottlePerBox ? String(s.bottlePerBox) : `Missing Bottle Per Box master (${s.bottleName})`);
        plan.readyBoxesLines = splits.length > 1
          ? splits.map(s => `${s.readyBoxes} (${s.bottleName}) · Loose: ${s.looseQty}`)
          : [];
      } else {
        await resolveEffectivePlanSplits(plan, null, true);
      }
      const importedReadyDelta = producedQty - currentCalculations.producedQty;
      if (hasCarriedProduction && !producedQtyUnchanged && importedReadyDelta !== 0) {
        const adjustmentAllocations = buildAllocationDelta(
          storedStockAllocation,
          plan.stockAllocation,
          importedReadyDelta
        );
        appendImportedReadyAdjustment(adjustmentAllocations, producedQty);
        plan.stockAllocation = mergeAllocationRows(plan.stockAllocation, adjustmentAllocations);
        plan.bottleSplits = plan.stockAllocation.map(allocation => {
          const bottlePerBox = Number(allocation.bottlePerBox) || Number(plan.boxQty) || 0;
          const qty = Number(allocation.qty) || 0;
          return {
            bottleId: allocation.bottleId || null,
            bottleName: allocation.bottleName || nextBottleName,
            bottlePerBox: bottlePerBox || null,
            qty,
            readyBoxes: bottlePerBox > 0 ? Math.floor(qty / bottlePerBox) : 0,
            looseQty: bottlePerBox > 0 ? qty % bottlePerBox : qty
          };
        });
      }
      plan.appliedStockDeduction = 0;
      if (!String(nextCompany?.name || plan.companyName || plan.companyId?.name || "").toUpperCase().includes("SHRENO")) {
        plan.plainBottleStock = undefined;
      }
    }

    await refreshSingleBottlePrintingBoxSnapshots(plan);
    await plan.save();
    await propagatePrintingChainUpdates(plan);
    if (orderQtyChanged) {
      await updateLinkedLacquerOrder(plan, orderQty, null);
    }

    const replayPools = new Map();
    if (previous.isPlain) {
      const previousSources = normalizeSourceIds(previous.stockSources, previous.companyId);
      replayPools.set(`${String(previous.bottleName).toUpperCase()}|${String(previous.companyId)}|${new Date(previous.planDate).toISOString().slice(0, 10)}`, {
        bottleName: previous.bottleName,
        planDate: previous.planDate,
        sources: [previous.companyId, ...previousSources]
      });
    }
    if (nextIsPlain) {
      const nextSources = normalizeSourceIds(plan.stockSources, plan.companyId);
      replayPools.set(`${String(plan.bottleName).toUpperCase()}|${String(plan.companyId)}|${new Date(plan.planDate).toISOString().slice(0, 10)}`, {
        bottleName: plan.bottleName,
        planDate: plan.planDate,
        sources: [plan.companyId, ...nextSources]
      });
    }
    for (const pool of replayPools.values()) {
      const replay = await replayStockAllocations(pool.bottleName, pool.planDate, pool.sources, req.user?._id, null, { useResolvedBottleDoc: true });
      if (!replay?.success) {
        return res.status(400).json({ success: false, message: replay?.message || "Plain stock replay failed." });
      }
    }

    // Invalidate stock cache so the updated live stock is reflected immediately
    const { invalidateStockCache } = require("../utils/erpCache");
    invalidateStockCache();

    const updated = await PrintingPlan.findById(req.params.id)
      .populate("companyId", "name")
      .populate("brandId", "name")
      .lean();
    res.status(200).json({ success: true, data: await serializePrintingPlan(updated) });
  } catch (error) {
    console.error("Error updating Printing Plan:", error);
    res.status(error.statusCode || 400).json({ success: false, message: error.message });
  }
};

// Delete Plan
exports.deletePlan = async (req, res) => {
  try {
    const existingPlan = await PrintingPlan.findById(req.params.id);
    if (!existingPlan || existingPlan.isDeleted) {
      return res.status(404).json({ success: false, message: "Plan not found" });
    }

    const isPlainShade = (existingPlan.coatingShade || "").trim().toUpperCase() === "PLAIN";
    if (isPlainShade) {
      const { lines: existingDerivedLines } = await deriveRowLines(existingPlan, null, true);
      const reqAlloc = Array.isArray(req.body?.stockAllocation) ? req.body.stockAllocation : [];
      if (reqAlloc.length > 0) {
        for (const line of existingDerivedLines) {
          if (line.carriedQty > 0) {
            const matchingAlloc = reqAlloc.find(a =>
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
    const plan = await PrintingPlan.findByIdAndUpdate(req.params.id, { isDeleted: true }, { returnDocument: 'after' });
    await revertPrintingPlanStockDeduction(plan, req.user?._id);
    const isPlain = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
    if (isPlain) {
      await replayStockAllocations(plan.bottleName, plan.planDate, [plan.companyId, ...(plan.stockSources || [])], req.user?._id, null, { useResolvedBottleDoc: true });
    }
    res.status(200).json({ success: true, message: "Plan deleted successfully" });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

// Get computed stats for frontend form
exports.previewBottleBreakdowns = async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (rows.length === 0) {
      return res.status(200).json({ success: true, data: { rows: [] } });
    }
    const breakdowns = await computePlanBottleBreakdowns(rows, {
      quantitySelector: row => row.producedQty
    });
    const footerTotals = {};
    const incompleteFooterTotals = new Set();
    rows.forEach((row, index) => {
      const key = String(row.footerGroupKey || "default");
      const readyBoxes = breakdowns[index]?.readyBoxes !== undefined ? breakdowns[index]?.readyBoxes : row.readyBoxes;
      if (readyBoxes === null || readyBoxes === undefined || !Number.isFinite(Number(readyBoxes))) {
        incompleteFooterTotals.add(key);
        return;
      }
      footerTotals[key] = (footerTotals[key] || 0) + Number(readyBoxes);
    });
    for (const key of incompleteFooterTotals) footerTotals[key] = null;
    res.status(200).json({
      success: true,
      data: {
        footerTotals,
        rows: rows.map((row, index) => ({
          draftKey: row.draftKey,
          ...(breakdowns[index] || {})
        }))
      }
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

exports.getComputedStats = async (req, res) => {
  try {
    const {
      bottleName,
      brandId,
      coatingShade,
      companyId,
      planDate,
      stockSources,
      stockLineKeys,
      includeSelectedStock,
      excludePlanIds,
      orderQty: orderQtyParam,
      readyQty: readyQtyParam,
      boxQty: boxQtyParam,
      planId
    } = req.query;
    let coatedStockAvailable = 0;
    let allocationAvailable = 0;
    let producedQty = 0;

    let effectiveCompanyId = (companyId?._id || companyId)?.toString().trim() || null;
    if (effectiveCompanyId && !mongoose.Types.ObjectId.isValid(effectiveCompanyId)) {
      effectiveCompanyId = null;
    }
    if (!effectiveCompanyId && brandId && mongoose.Types.ObjectId.isValid(brandId)) {
      const bDoc = await Brand.findById(brandId);
      if (bDoc && bDoc.companyId) {
        effectiveCompanyId = (bDoc.companyId?._id || bDoc.companyId)?.toString();
      }
    }

    const isPlainShade = (coatingShade || "").trim().toUpperCase() === "PLAIN";
    let stockContext = null;
    let warningSources = [];

    let stock = null;
    let selectedPlainStock = null;
    const stockCache = new Map();
    if (isPlainShade) {
      if (bottleName) {
        const { resolveCanonicalPlainBottle } = require("../utils/lacquerGroupKey");
        const canonicalBottle = await resolveCanonicalPlainBottle(bottleName, effectiveCompanyId);
        const bottleRef = canonicalBottle || bottleName;

        stockContext = await getBottleSourcesInfo(bottleRef, effectiveCompanyId, planDate, excludePlanIds, {
          useResolvedBottleDoc: true,
          includeNonSupplierSources: true
        });
        const selectedSources = normalizeSourceIds(stockSources, effectiveCompanyId);
        warningSources = selectedSources.length > 0
          ? selectedSources
          : stockContext.sources.map(source => source.companyId.toString());
        stock = await computeLivePlainStock(
          bottleRef,
          warningSources,
          planDate,
          null,
          null,
          { includeNonSupplierSources: true, useResolvedBottleDoc: true, allowMissingBottle: true }
        );
        if (includeSelectedStock === "true") {
          selectedPlainStock = await computeSelectedPlainStock(
            bottleRef,
            [{
              companyId: effectiveCompanyId,
              stockSources: warningSources,
              stockLineKeys
            }],
            planDate,
            excludePlanIds,
            null,
            { includeNonSupplierSources: true, useResolvedBottleDoc: true, allowMissingBottle: true },
            stock
          );
        }
        allocationAvailable = Number(stock?.available) || 0;
        coatedStockAvailable = allocationAvailable;
      }

      // Also fetch printed qty if bottle and brand exist
      if (bottleName && brandId) {
        let spec = await BottleSpec.findOne({ bottleName, isDeleted: false });
        if (!spec) {
          const selectedPlainBottle = await BottlePerBox.findOne({
            $or: [
              { plainBottleName: bottleName.trim() },
              { bottleName: bottleName.trim() },
              { bottleNames: bottleName.trim() }
            ],
            isDeleted: false
          });
          if (selectedPlainBottle && Array.isArray(selectedPlainBottle.bottleNames) && selectedPlainBottle.bottleNames.length > 0) {
            spec = await BottleSpec.findOne({
              bottleName: { $in: selectedPlainBottle.bottleNames },
              brandId: brandId,
              isDeleted: false
            });
          }
        }
        if (spec) {
          const printRecords = await Production.find({
            bottleSpecId: spec._id,
            brandId,
            isDeleted: false
          });
          producedQty = printRecords.reduce((sum, rec) => sum + (rec.totalPrinted || 0), 0);
        }
      }
    } else {
      const existingPlan = (planId && mongoose.Types.ObjectId.isValid(planId))
        ? await PrintingPlan.findOne({ _id: planId, isDeleted: { $ne: true } }).lean()
        : null;
      const norm = v => String(v || "").trim().toUpperCase();
      const matchesExistingPlan = Boolean(
        existingPlan &&
        (!bottleName || norm(bottleName) === norm(existingPlan.plainBottle || existingPlan.bottleName) || norm(bottleName) === norm(existingPlan.bottleName)) &&
        (!coatingShade || norm(coatingShade) === norm(existingPlan.coatingShade)) &&
        (!effectiveCompanyId || String(effectiveCompanyId) === String(existingPlan.companyId?._id || existingPlan.companyId || "")) &&
        (!req.query.printingToBeDone || norm(req.query.printingToBeDone) === norm(existingPlan.printingToBeDone))
      );
      const matchedPlan = matchesExistingPlan ? existingPlan : null;
      const coatedPlan = {
        ...(matchedPlan || {}),
        planDate: planDate || matchedPlan?.planDate,
        companyId: effectiveCompanyId || matchedPlan?.companyId,
        brandId: brandId || matchedPlan?.brandId,
        bottleName: bottleName || matchedPlan?.bottleName,
        plainBottle: bottleName || matchedPlan?.plainBottle || matchedPlan?.bottleName,
        coatingShade: coatingShade || matchedPlan?.coatingShade,
        printingToBeDone: req.query.printingToBeDone || req.query.printingVariant || matchedPlan?.printingToBeDone
      };
      const hasMatchedStockAdjustment = Boolean(
        matchedPlan && getPrintingStockAdjustmentQty(matchedPlan) !== null
      );
      const coatedResult = getPrintingStockWithAdjustment(
        coatedPlan,
        await calculateCoatedStockLines(coatedPlan, hasMatchedStockAdjustment ? null : excludePlanIds),
        stockLineKeys
      );
      const hasCoatedQuantities = coatedResult.lines.some(line =>
        Object.prototype.hasOwnProperty.call(line, "coatedQty")
      );
      if (hasMatchedStockAdjustment) {
        coatedStockAvailable = coatedResult.selectedAvailable;
      } else if (matchedPlan && hasImportedStock(matchedPlan.importedStock)) {
        const existingCalcs = getPrintingPlanCalculations(matchedPlan);
        coatedStockAvailable = getImportedStockBalance(
          matchedPlan.importedStock,
          existingCalcs.producedQty,
          existingCalcs.readyRejectionQty
        );
      } else {
        let manualMatched = false;
        const shade = String(coatedPlan.coatingShade || "").trim().toUpperCase();
        if (effectiveCompanyId && shade) {
          let resolvedBottleId = matchedPlan?.plainBottleId?._id || matchedPlan?.plainBottleId || matchedPlan?.bottleId?._id || matchedPlan?.bottleId || null;
          if (!resolvedBottleId && coatedPlan.bottleName) {
            const resolvedBottle = await resolveBottlePerBoxDoc(coatedPlan.bottleName);
            resolvedBottleId = resolvedBottle?._id || null;
          }
          const SummaryStockEntry = require("../models/SummaryStockEntry");
          const manualFilter = {
            type: "colored_stock",
            companyId: effectiveCompanyId,
            coatingShade: shade,
            isDeleted: { $ne: true },
          };
          if (resolvedBottleId) manualFilter.bottleId = resolvedBottleId;
          const manual = await SummaryStockEntry.findOne(manualFilter).sort({ date: -1, createdAt: -1 }).lean();
          if (manual) {
            coatedStockAvailable = Number(manual.qty) || 0;
            manualMatched = true;
          }
        }
        if (!manualMatched) {
          coatedStockAvailable = hasCoatedQuantities
            ? getSelectedCoatedStock(coatedPlan, coatedResult.lines, stockLineKeys)
            : coatedResult.available;
        }
      }
      allocationAvailable = coatedStockAvailable;
      stock = {
        lines: coatedResult.lines,
        hasConnections: coatedResult.hasConnections,
        connectedBottles: coatedResult.connectedBottles
      };
      stockContext = {
        lines: coatedResult.lines,
        sources: [],
        hasConnections: coatedResult.hasConnections,
        connectedBottles: coatedResult.connectedBottles
      };
    }

    const orderQty = Number(orderQtyParam) || 0;
    const readyQty = Number(readyQtyParam) || 0;
    const bottleRegex = bottleName
      ? new RegExp(`^${String(bottleName).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, "i")
      : null;
    const bottlePerBox = bottleRegex
      ? await BottlePerBox.findOne({
        $or: [
          { plainBottleName: bottleRegex },
          { bottleName: bottleRegex },
          { bottleNames: bottleRegex }
        ],
        isDeleted: false
      }).select('bottlePerBox').lean()
      : null;
    const boxQty = getEffectivePrintingBpb({ boxQty: boxQtyParam }, bottlePerBox?.bottlePerBox);
    let plainStockWarning = null;
    if (isPlainShade && bottleName && effectiveCompanyId && mongoose.Types.ObjectId.isValid(effectiveCompanyId)) {
      const warningRows = await getPlainStockWarnings([{
        companyId: effectiveCompanyId,
        brandId,
        bottleName,
        plainBottle: bottleName,
        planDate: planDate ? new Date(planDate) : new Date(),
        coatingShade,
        orderQty,
        producedQty: readyQty,
        printedQty: readyQty,
        stockSources: warningSources,
        stockLineKeys
      }], stockCache, { excludePlanIds });
      plainStockWarning = warningRows.get("0") || null;
    }

    const effectivePlainStock = isPlainShade
      ? (Number.isFinite(Number(allocationAvailable)) ? Number(allocationAvailable) : null)
      : undefined;

    res.status(200).json({
      success: true,
      data: {
        coatedStockAvailable: isPlainShade ? effectivePlainStock : coatedStockAvailable,
        allocationAvailable: isPlainShade ? effectivePlainStock : coatedStockAvailable,
        plainStock: effectivePlainStock,
        selectedPlainStock: isPlainShade
          ? (Number.isFinite(Number(selectedPlainStock?.plainStock)) ? Number(selectedPlainStock.plainStock) : effectivePlainStock)
          : undefined,
        editablePlainStock: isPlainShade
          ? (Number.isFinite(Number(selectedPlainStock?.plainStock)) ? Number(selectedPlainStock.plainStock) : effectivePlainStock)
          : undefined,
        available: isPlainShade ? (Number(selectedPlainStock?.available ?? stock?.available ?? allocationAvailable)) : undefined,
        remaining: isPlainShade ? (Number(selectedPlainStock?.remaining ?? stock?.remaining ?? allocationAvailable)) : undefined,
        openingStock: isPlainShade ? (Number(selectedPlainStock?.openingStock ?? stock?.openingStock) || 0) : undefined,
        producedQty,
        readyQty,
        boxQty,
        balanceToMake: calculateBalanceToMake(orderQty, readyQty),
        completed: orderQty > 0 && readyQty >= orderQty,
        noOfBoxes: boxQty > 0 ? Math.ceil(orderQty / boxQty) : 0,
        stockContext,
        sources: stockContext?.sources || [],
        lines: stock?.lines || stockContext?.lines || [],
        hasConnections: stock?.hasConnections || stockContext?.hasConnections || false,
        connectedBottles: stock?.connectedBottles || stockContext?.connectedBottles || [],
        hasSuppliers: stockContext?.hasSuppliers || false,
        eligibleSuppliers: stockContext?.eligibleSuppliers || [],
        eligibleIncomingCompanies: stockContext?.eligibleIncomingCompanies || [],
        plainStockWarning
      }
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};
// Import Previous Day
exports.importPreviousDay = async (req, res) => {
  try {
    const { targetDate, sourceDate, importMode, companyId } = req.body;
    if (!targetDate) return res.status(400).json({ success: false, message: "Target date is required" });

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
    const companyFilter = await buildCompanyFilterCondition(companyId);
    const sourceFilter = {
      isDeleted: false
    };
    const loadSourcePlans = dateRange => PrintingPlan.find({
      ...sourceFilter,
      ...(companyFilter || {}),
      planDate: { $gte: dateRange.start, $lte: dateRange.end }
    }).lean();

    let oldPlans = await loadSourcePlans({ start: startOfPrevDay, end: endOfPrevDay });
    let usedNearestEarlierDate = false;

    if (!oldPlans || oldPlans.length === 0) {
      if (isDefaultPreviousDay) {
        const fyRange = getFinancialYearRange(getFinancialYear(target));
        const nearestPlan = fyRange
          ? await PrintingPlan.findOne({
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
    const sourceDateLabel = `${String(prev.getUTCDate()).padStart(2, "0")}-${String(prev.getUTCMonth() + 1).padStart(2, "0")}-${prev.getUTCFullYear()}`;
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

    const existingTargetPlans = await PrintingPlan.find({
      ...(companyFilter || {}),
      isDeleted: false,
      planDate: { $gte: startOfTargetDay, $lte: endOfTargetDay }
    }).lean();

    const targetLacquerPlans = await LacquerPlan.find({
      isDeleted: false,
      planDate: { $gte: startOfTargetDay, $lte: endOfTargetDay }
    }).lean();

    // Helper to detect if a plan row was edited after its initial import
    const isPlanEdited = (p) => {
      if (!p) return false;
      if (p.isEditedAfterImport) return true;
      if (p.originalImportedValues) {
        const orig = p.originalImportedValues;
        for (const k of Object.keys(orig)) {
          if (orig[k] !== undefined && p[k] !== undefined && String(orig[k]) !== String(p[k])) {
            return true;
          }
        }
      }
      if (p.updatedAt && p.createdAt) {
        const diffMs = new Date(p.updatedAt).getTime() - new Date(p.createdAt).getTime();
        if (diffMs > 5000) return true;
      }
      return false;
    };

    const editedCount = oldPlans.filter(p => isPlanEdited(p)).length;
    const hasEditedPlans = editedCount > 0;

    // If source day's plans were edited and user hasn't explicitly chosen importMode yet, prompt for confirmation
    if (hasEditedPlans && !importMode) {
      return res.status(200).json({
        success: true,
        requiresConfirmation: true,
        hasEditedPlans: true,
        editedCount,
        totalPlans: oldPlans.length,
        sourceDate: sourceDateKey,
        sourceDateLabel,
        message: `The source plan has ${editedCount} manually edited entry(s). Please choose whether to import with changes or without changes.`
      });
    }

    for (const oldPlan of oldPlans) {
      await refreshSingleBottlePrintingBoxSnapshots(oldPlan);
    }

    // Helper to check if a Printing Plan row is completed
    const isPrintingPlanRowCompleted = (item) => {
      if (!item) return false;
      const order = Number(item.orderQty) || 0;
      const produced = Number(item.producedQty) || 0;
      if (order <= 0 || produced <= 0) return false;
      return produced >= order;
    };

    // Determine candidate values for each source plan based on importMode
    const candidatePlans = oldPlans.map(p => {
      const { _id, createdAt, updatedAt, __v, ...rest } = p;
      let values = { ...rest };

      // If user selected 'without_changes', revert to original as-imported values
      if (importMode === 'without_changes' && p.originalImportedValues) {
        const orig = p.originalImportedValues;
        if (orig.orderQty !== undefined) values.orderQty = orig.orderQty;
        if (orig.producedQty !== undefined) values.producedQty = orig.producedQty;
        if (orig.balanceToMake !== undefined) values.balanceToMake = orig.balanceToMake;
        if (orig.boxQty !== undefined) values.boxQty = orig.boxQty;
        if (orig.noOfBoxes !== undefined) values.noOfBoxes = orig.noOfBoxes;
        if (orig.dispatchBalance !== undefined) values.dispatchBalance = orig.dispatchBalance;
        if (orig.soldQty !== undefined) values.soldQty = orig.soldQty;
        if (orig.readyBoxes !== undefined) values.readyBoxes = orig.readyBoxes;
        if (orig.plainBottleStock !== undefined) values.plainBottleStock = orig.plainBottleStock;
        if (orig.remarks !== undefined) values.remarks = orig.remarks;
        if (orig.printingToBeDone !== undefined) values.printingToBeDone = orig.printingToBeDone;
        if (orig.printingVariant !== undefined) values.printingVariant = orig.printingVariant;
        if (orig.textColor !== undefined) values.textColor = orig.textColor;
        if (orig.coatingShade !== undefined) values.coatingShade = orig.coatingShade;
      }

      return {
        sourcePlan: p,
        values
      };
    });

    // Enrich source plans with Delivery Challan sold and pending numbers
    await attachChallanSoldAndPending(oldPlans, "PrintingPlan", null, new Date(targetDate));

    // Build Lacquer-Printing pairs from source date
    const sourceLacquerPlans = await LacquerPlan.find({
      isDeleted: false,
      planDate: { $gte: startOfPrevDay, $lte: endOfPrevDay }
    }).lean();
    await attachChallanSoldAndPending(sourceLacquerPlans, "LacquerPlan", null, new Date(targetDate));

    // Map source Printing to source Lacquer
    const printingToLacquerMap = new Map();
    for (const printing of oldPlans) {
      let linkedLacquer = null;

      // Check if explicitly linked by ID
      if (printing.lacquerPlanId) {
        linkedLacquer = sourceLacquerPlans.find(l => l._id.toString() === printing.lacquerPlanId.toString());
      }

      // Check if implicitly linked by identity (same company, shade, variant, bottle)
      if (!linkedLacquer) {
        const printingIdentity = await buildLacquerPrintingIdentity(printing);
        if (printingIdentity) {
          for (const lacquerPlan of sourceLacquerPlans) {
            const lacquerIdentity = await buildLacquerPrintingIdentity(lacquerPlan);
            if (lacquerIdentity === printingIdentity) {
              linkedLacquer = lacquerPlan;
              break;
            }
          }
        }
      }

      printingToLacquerMap.set(printing._id.toString(), linkedLacquer);
    }

    // Evaluate carry decision for each row using the new business rule, respecting C+P pairs
    const { evaluateCarryDecision, isPreviousImportPrintingCarryableWithPair } = require("../utils/planChallanSync");
    const carryDecisions = oldPlans.map(plan => ({
      plan,
      linkedLacquer: printingToLacquerMap.get(plan._id.toString()),
      decision: isPreviousImportPrintingCarryableWithPair(plan, printingToLacquerMap.get(plan._id.toString()))
    }));

    // Log carry decisions
    console.log(`[Import Printing] Carry decisions for ${oldPlans.length} source rows from ${prev.toISOString().split('T')[0]}:`);
    carryDecisions.forEach(({ plan, linkedLacquer, decision }) => {
      const printDecision = evaluateCarryDecision(plan, 'PrintingPlan');
      const lacDecision = linkedLacquer ? evaluateCarryDecision(linkedLacquer, 'LacquerPlan') : null;
      let status = decision ? 'CARRY' : 'DROP';
      let reasoning = printDecision.reason;
      if (linkedLacquer) {
        reasoning += ` | Lacquer: ${lacDecision.reason}`;
      }
      console.log(`  ${plan.printingToBeDone || plan.bottleName}: ${status} - ${reasoning}`);
    });

    // Filter to carryable rows using the new rule with pair awareness
    const openCandidates = candidatePlans.filter(c => {
      const linkedLacquer = printingToLacquerMap.get(c.sourcePlan._id.toString());
      return isPreviousImportPrintingCarryableWithPair(c.sourcePlan, linkedLacquer);
    });

    const newPlansData = await Promise.all(openCandidates.map(async (c) => {
      const finalValues = { ...c.values };
      const isPlain = (finalValues.coatingShade || "").trim().toUpperCase() === "PLAIN";
      const isShreno = !isPlain && await isShrenoPrintingPlan(finalValues);
      const sourceProd = Number(finalValues.producedQty) || 0;
      const originalOrd = Number(finalValues.orderQty) || 0;
      const sourceRejected = (c.sourcePlan.qtyEntries || [])
        .filter(e => !e.isDeleted && (e.subType === "ready" || e.subType === "carried"))
        .reduce((sum, e) => sum + (Number(e.rejectionQty) || 0), 0);

      // Exact copy of the source row: nothing is recalculated into different numbers
      const carryForwardOrder = originalOrd;
      const carryForwardProduced = sourceProd;
      const prod = carryForwardProduced;
      finalValues.orderQty = carryForwardOrder;
      finalValues.orderQtyInitial = carryForwardOrder;
      finalValues.producedQty = carryForwardProduced;
      finalValues.producedQtyInitial = carryForwardProduced;
      finalValues.balanceToMake = calculateBalanceToMake(carryForwardOrder, prod);
      const rowBpbContext = await getPrintingRowBpbContext(finalValues);
      if (rowBpbContext.useRowBpb) {
        finalValues.noOfBoxes = rowBpbContext.bottlePerBox > 0
          ? Math.ceil(carryForwardOrder / rowBpbContext.bottlePerBox)
          : 0;
      } else if ((finalValues.noOfBoxes === undefined || finalValues.noOfBoxes === null) && Number(finalValues.boxQty) > 0) {
        finalValues.noOfBoxes = carryForwardOrder > 0 ? Math.ceil(carryForwardOrder / Number(finalValues.boxQty)) : 0;
      }
      if (isPlain && (!finalValues.plainBottleStock || finalValues.plainBottleStock === 0)) {
        const stockDoc = await findPlainBottleStockDoc(finalValues.bottleName, finalValues.companyId);
        finalValues.plainBottleStock = stockDoc?.availableQuantity || 0;
        finalValues.balanceToMake = calculateBalanceToMake(finalValues.orderQty, prod);
      } else if (!isPlain && !isShreno) {
        finalValues.plainBottleStock = undefined;
        // Relink to matching same-day lacquer plan if available on target date
        const targetIdentity = await buildLacquerPrintingIdentity({
          ...finalValues,
          planDate: new Date(targetDate)
        });
        if (targetIdentity) {
          for (const tlp of targetLacquerPlans) {
            const tlpIdentity = await buildLacquerPrintingIdentity(tlp);
            if (tlpIdentity === targetIdentity) {
              finalValues.lacquerPlanId = tlp._id;
              finalValues.lacquerCoatingCompletedQty = getStockCoatedQty(tlp);
              break;
            }
          }
        }
      }

      if (isPlain) {
        await resolveEffectivePlanSplits(c.sourcePlan, null, true);
      }

      let carriedSplit = [];
      let carriedBottleSplits = [];
      if (prod > 0) {
        if (isPlain) {
          const { lines: srcLines } = await deriveRowLines(c.sourcePlan, null, true);
          const srcTotalQty = srcLines.reduce((sum, l) => sum + (Number(l.totalQty) || 0), 0);

          if (srcLines.length > 0) {
            let allocatedSoFar = 0;
            carriedSplit = srcLines.map((l, idx) => {
              let q = 0;
              if (idx === srcLines.length - 1) {
                q = Math.max(0, prod - allocatedSoFar);
              } else {
                q = srcTotalQty > 0 ? Math.round((Number(l.totalQty || 0) / srcTotalQty) * prod) : 0;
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

            carriedBottleSplits = Array.from(bottleMap.values()).map(b => {
              const bpb = Number(b.bottlePerBox) || 0;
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
            });
          }
        } else if (Array.isArray(c.sourcePlan.bottleSplits) && c.sourcePlan.bottleSplits.length > 0) {
          carriedBottleSplits = c.sourcePlan.bottleSplits.map(b => {
            const bpb = Number(b.bottlePerBox) || 0;
            const q = Number(b.qty) || 0;
            const rBoxes = bpb > 0 ? Math.floor(q / bpb) : 0;
            const lQty = bpb > 0 ? (q % bpb) : q;
            return {
              bottleId: b.bottleId?._id || b.bottleId,
              bottleName: b.bottleName,
              bottlePerBox: bpb || null,
              qty: q,
              readyBoxes: rBoxes,
              looseQty: lQty
            };
          });
        }
      }

      const totalReadyBoxes = carriedBottleSplits.length > 0
        ? carriedBottleSplits.reduce((sum, b) => sum + (Number(b.readyBoxes) || 0), 0)
        : (finalValues.readyBoxes || c.sourcePlan.readyBoxes || 0);
      const totalLooseQty = carriedBottleSplits.length > 0
        ? carriedBottleSplits.reduce((sum, b) => sum + (Number(b.looseQty) || 0), 0)
        : (finalValues.looseQty || c.sourcePlan.looseQty || 0);
      const bottlePerBoxLines = carriedBottleSplits.length > 1
        ? carriedBottleSplits.map(b => b.bottlePerBox ? `${b.bottlePerBox} (${b.bottleName})` : `Missing Bottle Per Box master (${b.bottleName})`)
        : (carriedBottleSplits.map(b => b.bottlePerBox ? String(b.bottlePerBox) : `Missing Bottle Per Box master (${b.bottleName})`));
      const readyBoxesLines = carriedBottleSplits.length > 1
        ? carriedBottleSplits.map(b => b.readyBoxes === null ? `Missing Bottle Per Box master (${b.bottleName})` : `${b.readyBoxes} (${b.bottleName}) · Loose: ${b.looseQty}`)
        : [];

      const bottleSplits = prod > 0
        ? (carriedBottleSplits.length > 0
          ? carriedBottleSplits
          : ((Array.isArray(c.sourcePlan.bottleSplits) && c.sourcePlan.bottleSplits.length > 0)
            ? c.sourcePlan.bottleSplits.map(b => ({
              bottleId: b.bottleId?._id || b.bottleId,
              bottleName: b.bottleName,
              bottlePerBox: b.bottlePerBox,
              qty: b.qty,
              readyBoxes: b.readyBoxes,
              looseQty: b.looseQty
            }))
            : (finalValues.bottleSplits || [])))
        : [];

      const snapshot = {
        orderQty: finalValues.orderQty,
        producedQty: finalValues.producedQty,
        balanceToMake: finalValues.balanceToMake,
        boxQty: finalValues.boxQty,
        noOfBoxes: finalValues.noOfBoxes,
        dispatchBalance: finalValues.dispatchBalance ?? null,
        dispatchPendingQty: finalValues.dispatchPendingQty ?? null,
        soldQty: finalValues.soldQty ?? null,
        readyBoxes: totalReadyBoxes,
        looseQty: totalLooseQty,
        bottleSplits,
        plainBottleStock: finalValues.plainBottleStock,
        remarks: finalValues.remarks,
        printingToBeDone: finalValues.printingToBeDone,
        printingVariant: finalValues.printingVariant,
        textColor: finalValues.textColor,
        coatingShade: finalValues.coatingShade
      };

      return {
        ...finalValues,
        appliedStockDeduction: 0,
        deductionDeltaHistory: [],
        planDate: new Date(targetDate),
        isEditedAfterImport: false,
        lastEditedAt: null,
        originalImportedValues: snapshot,
        importedStock: isPlain ? null : (hasImportedStock(c.sourcePlan.importedStock)
          ? Number(c.sourcePlan.importedStock)
          : (Number(c.sourcePlan.plainBottleStock) || 0)),
        importedFromId: c.sourcePlan._id,
        importedFromDate: c.sourcePlan.planDate || prev,
        carriedProducedQty: prod,
        carriedFromProducedQty: prod,
        carriedStockAllocation: carriedSplit,
        stockAllocation: carriedSplit.length > 0 ? carriedSplit : (finalValues.stockAllocation || []),
        stockAllocationInitial: carriedSplit.length > 0 ? carriedSplit : (finalValues.stockAllocationInitial || []),
        bottleSplits,
        readyBoxes: totalReadyBoxes,
        looseQty: totalLooseQty,
        showLooseQty: isPlain ? (prod > 0) : (prod > 0 || totalLooseQty > 0),
        bottlePerBoxLines: isPlain ? bottlePerBoxLines : finalValues.bottlePerBoxLines,
        readyBoxesLines: isPlain ? readyBoxesLines : finalValues.readyBoxesLines,
        stockSources: (c.sourcePlan.stockSources && c.sourcePlan.stockSources.length > 0)
          ? c.sourcePlan.stockSources
          : (c.sourcePlan.companyId ? [c.sourcePlan.companyId] : []),
        qtyEntries: [
          ...((prod > 0 || sourceRejected > 0) ? [{
            type: 'producedQty',
            subType: 'carried',
            qty: prod,
            rejectionQty: sourceRejected,
            rejectionBoxes: 0,
            rejectionLooseQty: sourceRejected,
            runningTotal: prod,
            stockAllocation: carriedSplit,
            note: `Carried from ${sourceDate || prev}`,
            at: new Date(),
            by: req.user?.username || req.user?.name || req.user?.email || 'System'
          }] : [])
        ]
      };
    }));

    const plansToInsert = newPlansData.filter(newP => {
      return !existingTargetPlans.some(existP =>
        String(existP.bottleName || '').trim().toUpperCase() === String(newP.bottleName || '').trim().toUpperCase() &&
        String(existP.brandId || '') === String(newP.brandId || '') &&
        String(existP.printingToBeDone || '').trim().toUpperCase() === String(newP.printingToBeDone || '').trim().toUpperCase() &&
        String(existP.coatingShade || '').trim().toUpperCase() === String(newP.coatingShade || '').trim().toUpperCase()
      );
    });

    for (const newPlan of plansToInsert) {
      await refreshSingleBottlePrintingBoxSnapshots(newPlan);
    }

    let newPlans = [];
    if (plansToInsert.length > 0) {
      newPlans = await PrintingPlan.insertMany(plansToInsert);
      for (const plan of newPlans) {
        const isPlain = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
        if (isPlain) {
          await syncPrintingPlanStockDeduction(plan, plan.producedQty, req.user?._id);
        }
      }
    }

    res.status(200).json({
      success: true,
      data: newPlans,
      carriedCount: newPlans.length,
      skippedCompletedCount: oldPlans.length - openCandidates.length,
      importMode: importMode || 'normal',
      sourceDate: sourceDateKey,
      sourceDateLabel,
      message: `${newPlans.length} rows carried, ${oldPlans.length - openCandidates.length} completed rows not carried`
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/printing-plan-paginated
 * Keyset pagination with group boundary logic
 * Query params: limit, cursor, date, fromDate, toDate, companyId, search
 * Returns: { items[], nextCursor, hasMore }
 */
async function buildCompanyFilterCondition(companyId) {
  if (!companyId) return null;
  if (companyId === 'UNASSIGNED') {
    const assignedBrands = await Brand.find({ companyId: { $ne: null } }).select('_id').lean();
    return {
      $and: [
        { $or: [{ companyId: null }, { companyId: { $exists: false } }] },
        { brandId: { $nin: assignedBrands.map(b => b._id) } }
      ]
    };
  }
  if (!mongoose.Types.ObjectId.isValid(companyId)) {
    return null;
  }
  const companyBrands = await Brand.find({ companyId }).select('_id').lean();
  return {
    $or: [
      { companyId: new mongoose.Types.ObjectId(companyId) },
      { brandId: { $in: companyBrands.map(b => b._id) } }
    ]
  };
}

exports.getPlansPaginated = async (req, res) => {
  const tStart = Date.now();
  if (typeof res.on === 'function') {
    res.on('finish', () => {
      console.log(`[PrintingPlan Paginated HTTP] status=${res.statusCode} endToEnd=${Date.now() - tStart}ms`);
    });
  }
  try {
    const tFilterStart = Date.now();
    const { limit: limitParam, cursor, date, fromDate, toDate, companyId, brandId, plainBottle, search } = req.query;
    const limit = parseLimit(limitParam, 10, 500);

    // Build base query
    let query = { isDeleted: false };

    // Date filters (applied before pagination)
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

    const andConditions = [];
    // Company filter
    const companyCondition = await buildCompanyFilterCondition(companyId);
    if (companyCondition) {
      andConditions.push(companyCondition);
    }

    if (brandId && mongoose.Types.ObjectId.isValid(brandId)) {
      andConditions.push({ brandId: new mongoose.Types.ObjectId(brandId) });
    }

    if (plainBottle && String(plainBottle).trim()) {
      const escapedPb = String(plainBottle).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pbRegex = new RegExp(`^${escapedPb}$`, 'i');
      andConditions.push({ $or: [{ bottleName: pbRegex }, { plainBottle: pbRegex }] });
    }

    // Search filter (bottle name or printing to be done)
    if (search) {
      andConditions.push({
        $or: [
          { bottleName: { $regex: search, $options: 'i' } },
          { printingToBeDone: { $regex: search, $options: 'i' } }
        ]
      });
    }
    if (andConditions.length > 0) {
      query.$and = andConditions;
    }

    const baseQuery = { ...query };
    const decodedCursor = decodePrintingPlanCursor(cursor);
    const cursorQuery = buildPrintingPlanCursorQuery(decodedCursor);
    const tFilterMs = Date.now() - tFilterStart;

    // Shared sorting-related lookups and computed sort fields
    const sortingStages = [
      {
        $lookup: {
          from: 'brands',
          localField: 'brandId',
          foreignField: '_id',
          as: 'brandDoc'
        }
      },
      { $unwind: { path: '$brandDoc', preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          brandSortName: {
            $ifNull: ['$brandDoc.name', '$brandName']
          }
        }
      },
      {
        $lookup: {
          from: 'companies',
          localField: 'brandDoc.companyId',
          foreignField: '_id',
          as: 'brandCompanyDoc'
        }
      },
      { $unwind: { path: '$brandCompanyDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          localField: 'companyId',
          foreignField: '_id',
          as: 'companyDoc'
        }
      },
      { $unwind: { path: '$companyDoc', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'companies',
          let: { cName: '$companyName' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $ne: ['$isDeleted', true] },
                    { $ne: [{ $type: '$$cName' }, 'missing'] },
                    { $ne: ['$$cName', null] },
                    { $eq: [{ $toLower: { $trim: { input: '$name' } } }, { $toLower: { $trim: { input: '$$cName' } } }] }
                  ]
                }
              }
            }
          ],
          as: 'nameCompanyDoc'
        }
      },
      { $unwind: { path: '$nameCompanyDoc', preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          company: { $ifNull: ['$companyDoc', { $ifNull: ['$nameCompanyDoc', '$brandCompanyDoc'] }] },
          companyName: { $ifNull: ['$companyDoc.name', { $ifNull: ['$nameCompanyDoc.name', { $ifNull: ['$brandCompanyDoc.name', { $ifNull: ['$companyName', 'Unassigned'] }] }] }] },
          canonicalCompanyId: { $ifNull: ['$companyDoc._id', { $ifNull: ['$nameCompanyDoc._id', '$brandCompanyDoc._id'] }] }
        }
      },
      {
        $lookup: {
          from: 'bottleperboxes',
          let: { planBottleName: '$bottleName' },
          pipeline: [
            {
              $match: {
                isDeleted: { $ne: true },
                $expr: {
                  $or: [
                    {
                      $eq: [
                        { $toLower: { $trim: { input: { $ifNull: ['$plainBottleName', ''] } } } },
                        { $toLower: { $trim: { input: { $ifNull: ['$$planBottleName', ''] } } } }
                      ]
                    },
                    {
                      $eq: [
                        { $toLower: { $trim: { input: { $ifNull: ['$bottleName', ''] } } } },
                        { $toLower: { $trim: { input: { $ifNull: ['$$planBottleName', ''] } } } }
                      ]
                    },
                    {
                      $in: [
                        { $toLower: { $trim: { input: { $ifNull: ['$$planBottleName', ''] } } } },
                        {
                          $map: {
                            input: { $ifNull: ['$bottleNames', []] },
                            as: 'alias',
                            in: { $toLower: { $trim: { input: '$$alias' } } }
                          }
                        }
                      ]
                    }
                  ]
                }
              }
            },
            { $project: { plainBottleName: 1 } },
            { $limit: 1 }
          ],
          as: 'plainBottleMaster'
        }
      },
      { $unwind: { path: '$plainBottleMaster', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'lacquerplans',
          localField: 'lacquerPlanId',
          foreignField: '_id',
          as: 'lacquerDoc'
        }
      },
      { $unwind: { path: '$lacquerDoc', preserveNullAndEmptyArrays: true } },
      {
        $addFields: {
          plainBottleName: {
            $ifNull: ['$plainBottle', {
              $ifNull: ['$plainBottleName', {
                $ifNull: ['$plainBottleMaster.plainBottleName', { $ifNull: ['$bottleName', ''] }]
              }]
            }]
          },
          companySortName: { $toLower: { $ifNull: ['$companyName', ''] } },
          bottleSortName: {
            $toLower: {
              $trim: {
                input: {
                  $ifNull: ['$plainBottle', {
                    $ifNull: ['$plainBottleName', {
                      $ifNull: ['$plainBottleMaster.plainBottleName', { $ifNull: ['$bottleName', ''] }]
                    }]
                  }]
                }
              }
            }
          },
          sourceGroupPresence: {
            $cond: [
              { $regexMatch: { input: { $ifNull: ['$companyName', ''] }, regex: 'SHRENO', options: 'i' } },
              1,
              { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$sourceGroupId', ''] } }, 0] }, 0, 1] }
            ]
          },
          sourceGroupSortName: {
            $cond: [
              { $regexMatch: { input: { $ifNull: ['$companyName', ''] }, regex: 'SHRENO', options: 'i' } },
              '',
              { $toLower: { $ifNull: ['$sourceGroupId', ''] } }
            ]
          },
          brandPresence: {
            $cond: [{ $gt: [{ $strLenCP: { $ifNull: ['$brandSortName', ''] } }, 0] }, 0, 1]
          },
          brandSortKey: { $toLower: { $ifNull: ['$brandSortName', ''] } },
          rowOrderSort: {
            $ifNull: [
              '$lacquerDoc.rowOrder',
              {
                $cond: [
                  { $and: [{ $ne: ['$rowOrder', null] }, { $ne: ['$rowOrder', 1] }] },
                  '$rowOrder',
                  {
                    $ifNull: [
                      '$lacquerDoc.rowSeq',
                      {
                        $ifNull: ['$rowSeq', 999999]
                      }
                    ]
                  }
                ]
              }
            ]
          },
          shadeSortName: { $toLower: { $ifNull: ['$coatingShade', ''] } },
          printingSortName: { $toLower: { $ifNull: ['$printingToBeDone', ''] } },
          textSortName: { $toLower: { $ifNull: ['$textColor', ''] } },
          bottleSizeMatch: {
            $regexFind: {
              input: {
                $ifNull: ['$plainBottle', {
                  $ifNull: ['$plainBottleName', {
                    $ifNull: ['$plainBottleMaster.plainBottleName', { $ifNull: ['$bottleName', ''] }]
                  }]
                }]
              },
              regex: /(\d+(?:\.\d+)?)/
            }
          }
        }
      },
      {
        $addFields: {
          bottleSortSize: {
            $convert: { input: '$bottleSizeMatch.match', to: 'double', onError: 1e100, onNull: 1e100 }
          }
        }
      }
    ];

    const earlySelectionProject = {
      $project: {
        _id: 1,
        planDate: 1,
        brandId: 1,
        brandName: 1,
        companyId: 1,
        companyName: 1,
        bottleName: 1,
        plainBottle: 1,
        plainBottleName: 1,
        lacquerPlanId: 1,
        sourceGroupId: 1,
        rowOrder: 1,
        rowSeq: 1,
        coatingShade: 1,
        printingToBeDone: 1,
        variantId: 1,
        textColor: 1
      }
    };

    const selectionPipeline = [
      { $match: query },
      earlySelectionProject,
      ...sortingStages,
      ...(cursorQuery ? [{ $match: cursorQuery }] : []),
      { $sort: Object.fromEntries(PRINTING_PLAN_PAGE_SORT) },
      { $limit: limit + 1 },
      {
        $project: {
          _id: 1,
          planDate: 1,
          companySortName: 1,
          bottleSortSize: 1,
          bottleSortName: 1,
          sourceGroupPresence: 1,
          sourceGroupSortName: 1,
          brandPresence: 1,
          brandSortKey: 1,
          rowOrderSort: 1,
          shadeSortName: 1,
          printingSortName: 1,
          textSortName: 1
        }
      }
    ];

    const hydrationStages = [
      {
        $lookup: {
          from: 'bottlespecs',
          localField: 'itemId',
          foreignField: '_id',
          as: 'itemDoc'
        }
      },
      { $unwind: { path: '$itemDoc', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 1,
          planDate: 1,
          companySortName: 1,
          bottleSortSize: 1,
          bottleSortName: 1,
          sourceGroupPresence: 1,
          sourceGroupSortName: 1,
          brandPresence: 1,
          brandSortKey: 1,
          rowOrderSort: 1,
          shadeSortName: 1,
          printingSortName: 1,
          textSortName: 1,
          bottleName: 1,
          brandName: 1,
          brandSortName: 1,
          sourceGroupId: 1,
          coatingShade: 1,
          printingToBeDone: 1,
          printingVariant: 1,
          variantId: 1,
          textColor: 1,
          orderQty: 1,
          producedQty: 1,
          balanceToMake: 1,
          sentToReadyQty: 1,
          qtyEntries: 1,
          orderQtyInitial: 1,
          producedQtyInitial: 1,
          stockAllocationInitial: 1,
          stockSources: 1,
          stockAllocation: 1,
          carriedStockAllocation: 1,
          createdAt: 1,
          boxQty: 1,
          noOfBoxes: 1,
          plainBottleStock: 1,
          coatedStockAvailable: 1,
          lacquerCoatingCompletedQty: 1,
          process: 1,
          dispatchBalance: 1,
          readyBoxes: 1,
          remarks: 1,
          soldQty: 1,
          manualSoldQty: 1,
          manualPendingQty: 1,
          manualBaseReadyQty: 1,
          manualBaseReadyBreakdown: 1,
          importedStock: 1,
          stockAdjustmentQty: 1,
          importedFromId: 1,
          importedFromDate: 1,
          originalImportedValues: 1,
          companyId: {
            _id: '$company._id',
            name: '$company.name'
          },
          companyName: 1,
          canonicalCompanyId: 1,
          rowOrder: { $ifNull: ['$lacquerDoc.rowOrder', '$rowOrder'] },
          rowSeq: { $ifNull: ['$lacquerDoc.rowSeq', '$rowSeq'] },
          groupId: { $ifNull: ['$lacquerDoc.groupId', '$groupId'] },
          importGroupId: { $ifNull: ['$lacquerDoc.importGroupId', '$importGroupId'] },
          importGroupIndex: { $ifNull: ['$lacquerDoc.importGroupIndex', '$importGroupIndex'] },
          rowOrderSort: 1,
          lacquerPlanId: {
            $cond: [
              { $and: [{ $ne: ['$lacquerDoc', null] }, { $ne: [{ $type: '$lacquerDoc' }, 'missing'] }] },
              {
                _id: '$lacquerDoc._id',
                rowOrder: '$lacquerDoc.rowOrder',
                rowSeq: '$lacquerDoc.rowSeq',
                process: '$lacquerDoc.process',
                groupId: '$lacquerDoc.groupId',
                importGroupId: '$lacquerDoc.importGroupId',
                importGroupIndex: '$lacquerDoc.importGroupIndex',
                createdAt: '$lacquerDoc.createdAt'
              },
              '$lacquerPlanId'
            ]
          },
          itemId: 1,
          plainBottle: 1,
          plainBottleName: 1,
          bottleSplits: 1,
          components: 1,
          componentHeadersList: 1,
          brandId: {
            _id: '$brandDoc._id',
            name: '$brandDoc.name',
            companyId: {
              _id: '$brandCompanyDoc._id',
              name: '$brandCompanyDoc.name'
            },
            company: {
              _id: '$brandCompanyDoc._id',
              name: '$brandCompanyDoc.name'
            }
          },
          itemDoc: 1
        }
      }
    ];

    // Stage 1: Select page IDs + cursor fields only
    const tSelectStart = Date.now();
    const { PAGINATION_META_VERSION, regenerateStalePaginationMeta } = require('../utils/paginationMeta');
    const useIndexedPagination = process.env.ENABLE_INDEXED_PAGINATION === 'true' && !search;
    let selectedRows = null;
    let usedIndexedSelection = false;

    if (useIndexedPagination) {
      const staleCount = await PrintingPlan.countDocuments({
        ...query,
        'paginationMeta.version': { $ne: PAGINATION_META_VERSION }
      });
      if (staleCount > 0) {
        regenerateStalePaginationMeta().catch(() => { });
      } else {
        const metaSort = {};
        for (const [k, dir] of PRINTING_PLAN_PAGE_SORT) {
          metaSort[(k === 'planDate' || k === '_id') ? k : `paginationMeta.${k}`] = dir;
        }
        const mapCursorExpr = (obj) => {
          if (Array.isArray(obj)) return obj.map(mapCursorExpr);
          if (obj && typeof obj === 'object' && !(obj instanceof Date) && !(obj instanceof mongoose.Types.ObjectId)) {
            const out = {};
            for (const [k, v] of Object.entries(obj)) {
              if (k.startsWith('$') || k === 'planDate' || k === '_id') {
                out[k] = mapCursorExpr(v);
              } else {
                out[`paginationMeta.${k}`] = mapCursorExpr(v);
              }
            }
            return out;
          }
          return obj;
        };
        const indexedQuery = {
          ...query,
          'paginationMeta.version': PAGINATION_META_VERSION
        };
        const finalIndexedQuery = cursorQuery
          ? { $and: [indexedQuery, mapCursorExpr(cursorQuery)] }
          : indexedQuery;
        const indexedDocs = await PrintingPlan.find(finalIndexedQuery)
          .sort(metaSort)
          .limit(limit + 1)
          .select('_id planDate paginationMeta')
          .lean();
        selectedRows = indexedDocs.map(d => ({
          _id: d._id,
          planDate: d.planDate,
          ...(d.paginationMeta || {})
        }));
        usedIndexedSelection = true;
      }
    }

    if (!selectedRows) {
      selectedRows = await PrintingPlan.aggregate(selectionPipeline);
    }
    const tSelectAggMs = Date.now() - tSelectStart;

    const hasMore = selectedRows.length > limit;
    const selectedPage = selectedRows.slice(0, limit);
    const selectedIds = selectedPage.map(row => row._id);

    if (selectedIds.length === 0) {
      console.log(`[PrintingPlan Paginated] filter=${tFilterMs}ms selectAgg=${tSelectAggMs}ms(0) hydrateAgg=0ms(0) total=${Date.now() - tStart}ms`);
      return res.status(200).json({
        success: true,
        data: {
          items: [],
          nextCursor: null,
          hasMore: false
        }
      });
    }

    // Stage 2: Hydrate only selected IDs
    const tHydrateStart = Date.now();
    const hydratedRows = await PrintingPlan.aggregate([
      {
        $match: {
          $and: [
            query,
            { _id: { $in: selectedIds } }
          ]
        }
      },
      ...sortingStages,
      ...hydrationStages
    ]);
    const tHydrateAggMs = Date.now() - tHydrateStart;

    const hydratedById = new Map();
    for (const doc of hydratedRows) {
      const idStr = doc._id.toString();
      if (!hydratedById.has(idStr)) hydratedById.set(idStr, []);
      hydratedById.get(idStr).push(doc);
    }
    const items = [];
    for (const row of selectedPage) {
      const matched = hydratedById.get(row._id.toString());
      if (matched && matched.length > 0) {
        items.push(...matched);
      }
    }

    const allCompaniesList = await getOrLoadMaster("companies:all", () =>
      Company.find({ isDeleted: { $ne: true } }).select('_id name').lean()
    );
    const companyNameMap = new Map(allCompaniesList.map(c => [c._id.toString(), c.name]));
    const stockCache = new Map();
    const reqMemo = {
      lacquerRecords: new Map(),
      printingRecords: new Map(),
      identities: new Map(),
      canonicalBottles: new Map(),
      companies: new Map(),
      poolBottles: new Map(),
      shrenoStatus: new Map()
    };
    const tWarnStart = Date.now();
    const stockWarnings = await getPlainStockWarnings(items, stockCache);
    const tWarnMs = Date.now() - tWarnStart;
    const tBpbStart = Date.now();
    const bottlePerBoxMasters = await getOrLoadMaster("bottlePerBox:all", () =>
      BottlePerBox.find({ isDeleted: { $ne: true } }).lean()
    );
    const boxQtyByAlias = await getBottlePerBoxByAlias(items, bottlePerBoxMasters);
    const tBpbMs = Date.now() - tBpbStart;
    // Resolve each group's displayed value without the cursor so split groups stay consistent.
    const stockDisplayRowsByKey = new Map();
    const stockDisplayGroupFilters = new Map();

    for (const plan of items) {
      if ((plan.coatingShade || "").trim().toUpperCase() !== "PLAIN") continue;
      const key = getStockDisplayGroupKey(plan, companyNameMap);
      if (!stockDisplayRowsByKey.has(key)) stockDisplayRowsByKey.set(key, []);
      if (!stockDisplayGroupFilters.has(key)) {
        stockDisplayGroupFilters.set(key, buildStockDisplayGroupFilter(plan));
      }
    }

    const tDisplayGroupStart = Date.now();
    let displayGroupPlansCount = 0;
    if (stockDisplayGroupFilters.size > 0) {
      const displayGroupPlans = await PrintingPlan.find({
        $and: [
          baseQuery,
          { $or: Array.from(stockDisplayGroupFilters.values()) }
        ]
      })
        .select('_id planDate bottleName brandName brandId companyId companyName coatingShade printingToBeDone textColor plainBottleStock stockSources')
        .populate('brandId', 'name')
        .sort({ planDate: -1, _id: -1 })
        .lean();
      displayGroupPlansCount = displayGroupPlans.length;

      for (const plan of displayGroupPlans) {
        const key = getStockDisplayGroupKey(plan, companyNameMap);
        if (stockDisplayGroupFilters.has(key)) stockDisplayRowsByKey.get(key).push(plan);
      }
    }
    const tDisplayGroupQueryMs = Date.now() - tDisplayGroupStart;

    const tDisplayValueStart = Date.now();
    const stockDisplayValues = new Map();
    for (const [key, groupRows] of stockDisplayRowsByKey) {
      if (groupRows.length === 0) {
        const fallback = items.find(plan => getStockDisplayGroupKey(plan, companyNameMap) === key);
        if (fallback) {
          groupRows.push(fallback);
        }
      }
      if (groupRows.length === 0) {
        continue;
      }
      groupRows.sort(compareStockDisplayRows);
      const firstRow = groupRows[0];
      const isPlainShade = (firstRow.coatingShade || "").trim().toUpperCase() === "PLAIN";
      if (!isPlainShade) continue;
      const displayValue = await getLivePrintingStock(firstRow, stockCache, false);
      stockDisplayValues.set(key, displayValue);
    }
    const tDisplayValueMs = Date.now() - tDisplayValueStart;

    // Augment items with group-identifying fields and computed values
    const tAugmentStart = Date.now();
    let liveStockMs = 0;
    const augmentedItems = await Promise.all(items.map(async (plan) => {
      const isPlainShade = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
      const stockDisplayGroupKey = getStockDisplayGroupKey(plan, companyNameMap);
      const tLiveStart = Date.now();
      const coatedStockAvailable = await getLivePrintingStock(plan, stockCache, false, reqMemo);
      liveStockMs += Date.now() - tLiveStart;
      const bNameKey = String(plan.bottleName || "").trim().toUpperCase();
      const pNameKey = String(plan.plainBottle || plan.plainBottleName || "").trim().toUpperCase();
      const boxQty = getEffectivePrintingBpb(plan, boxQtyByAlias.get(bNameKey) || boxQtyByAlias.get(pNameKey));
      const calculations = getPrintingPlanCalculations({ ...plan, boxQty });
      const { orderQty, producedQty, balanceToMake, completed, noOfBoxes } = calculations;
      const hasStockAdjustment = !isPlainShade && getPrintingStockAdjustmentQty(plan) !== null;
      const hasImpStock = !isPlainShade && !hasStockAdjustment && hasImportedStock(plan.importedStock);
      const effectiveImpStock = getImportedStockBalance(
        plan.importedStock,
        producedQty,
        calculations.readyRejectionQty
      );
      const plainStockWarning = hasImpStock
        ? (Number(orderQty || 0) > effectiveImpStock
          ? { hasWarning: true, plainStock: effectiveImpStock, tooltip: `Order (${orderQty}) exceeds imported stock (${effectiveImpStock})` }
          : null)
        : (stockWarnings.get(plan._id.toString()) || null);
      let displayedPlainStock;
      if (isPlainShade) {
        displayedPlainStock = Number(stockDisplayValues.get(stockDisplayGroupKey) ?? coatedStockAvailable);
      } else if (hasImpStock) {
        displayedPlainStock = effectiveImpStock;
      } else {
        // For non-PLAIN (lacquer) plans, use the same authoritative calculation as the popup
        // This ensures variant-specific stock is correctly matched
        const coatedRes = await calculateCoatedStockLines(plan, null, null, reqMemo);
        const adjustedCoatedRes = getPrintingStockWithAdjustment(plan, coatedRes);
        displayedPlainStock = Number(adjustedCoatedRes.selectedAvailable) || 0;
      }

      let rowUsedFrom = [];
      let rowUsedFromTooltip = '';
      if (isPlainShade && Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0) {
        const planCompanyId = (plan.companyId?._id || plan.companyId)?.toString();
        const hasExternalSource = plan.stockAllocation.some(a =>
          (a.companyId?._id || a.companyId)?.toString() !== planCompanyId && Number(a.qty) > 0
        );
        if (hasExternalSource) {
          rowUsedFrom = plan.stockAllocation
            .filter(a => Number(a.qty) > 0)
            .map(a => {
              const cIdStr = (a.companyId?._id || a.companyId)?.toString();
              return {
                companyId: cIdStr,
                companyName: companyNameMap.get(cIdStr) || 'Company',
                qty: Number(a.qty)
              };
            });
          rowUsedFromTooltip = rowUsedFrom.map(u => `${u.companyName}: ${u.qty}`).join(', ');
        }
      }

      const companyIdValue = (plan.companyId?._id || plan.companyId || plan.companyId || plan.brandId?.companyId?._id || plan.brandId?.company?._id || 'UNASSIGNED').toString();
      const resolvedCompanyName = plan.companyName || plan.companyId?.name || plan.company?.name || plan.brandId?.companyId?.name || plan.brandId?.company?.name || companyNameMap.get(companyIdValue) || 'Unassigned';
      const readyBoxFields = getReadyBoxFields({ ...plan, boxQty, producedQty });

      return {
        _id: plan._id,
        planDate: plan.planDate,
        bottleName: plan.bottleName,
        itemId: plan.itemId?._id || plan.itemId || null,
        plainBottleName: plan.plainBottleName || plan.plainBottle || plan.bottleName || "",
        plainBottle: plan.plainBottle || plan.plainBottleName || plan.bottleName || "",
        brandId: plan.brandId,
        brandName: plan.brandName,
        coatingShade: plan.coatingShade,
        printingToBeDone: plan.printingToBeDone,
        printingVariant: plan.printingVariant,
        textColor: plan.textColor,
        orderQty: orderQty,
        producedQty: producedQty,
        readyQty: producedQty,
        readyRejectionQty: (plan.qtyEntries || [])
          .filter(entry => !entry.isDeleted && (entry.subType === "ready" || entry.subType === "carried"))
          .reduce((sum, entry) => sum + (Number(entry.rejectionQty) || 0), 0),
        balanceToMake: balanceToMake,
        completed,
        plainStockWarning,
        boxQty,
        noOfBoxes,
        plainBottleStock: displayedPlainStock,
        plainBottleStockDisplay: displayedPlainStock,
        coatedStockAvailable: displayedPlainStock,
        plainStock: displayedPlainStock,
        livePlainStock: displayedPlainStock,
        availableStock: displayedPlainStock,
        manualSoldQty: plan.manualSoldQty,
        manualPendingQty: plan.manualPendingQty,
        manualBaseReadyQty: plan.manualBaseReadyQty,
        manualBaseReadyBreakdown: plan.manualBaseReadyBreakdown,
        dispatchBalance: plan.dispatchBalance,
        readyBoxes: readyBoxFields.readyBoxes,
        looseQty: readyBoxFields.looseQty,
        showLooseQty: readyBoxFields.showLooseQty,
        remarks: plan.remarks,
        components: Array.isArray(plan.components) ? plan.components : [],
        componentHeadersList: Array.isArray(plan.componentHeadersList) ? plan.componentHeadersList : [],
        sentToReadyQty: Number(plan.sentToReadyQty || 0),
        lacquerCoatingCompletedQty: plan.lacquerCoatingCompletedQty,
        process: plan.process,
        companyId: plan.companyId,
        companyName: resolvedCompanyName,
        canonicalCompanyId: companyIdValue,
        lacquerPlanId: plan.lacquerPlanId,
        rowOrder: plan.rowOrder ?? plan.lacquerPlanId?.rowOrder ?? null,
        rowSeq: plan.rowSeq ?? plan.lacquerPlanId?.rowSeq ?? null,
        groupId: plan.groupId ?? plan.lacquerPlanId?.groupId ?? null,
        importGroupId: plan.importGroupId ?? plan.lacquerPlanId?.importGroupId ?? null,
        importGroupIndex: plan.importGroupIndex ?? plan.lacquerPlanId?.importGroupIndex ?? null,
        createdAt: plan.createdAt,
        stockSources: plan.stockSources || [],
        stockAllocation: plan.stockAllocation || [],
        usedFrom: rowUsedFrom,
        usedFromTooltip: rowUsedFromTooltip,
        // Group-identifying fields (REQUIRED for group boundary logic)
        _cBottle: plan.bottleName,
        _cShade: plan.coatingShade,
        _cPrinting: plan.printingToBeDone,
        _cTextColor: plan.textColor,
        _cStock: isPlainShade ? displayedPlainStock : (plan.coatingShade || "").trim()
      };
    }));
    const tAugmentMs = Date.now() - tAugmentStart;

    const tBreakdownStart = Date.now();
    const bottleBreakdowns = await computePlanBottleBreakdowns(augmentedItems, {
      quantitySelector: row => row.producedQty,
      bottlePerBoxMasters
    });
    const augmentedItemsWithBreakdowns = augmentedItems.map((item, index) => ({
      ...item,
      ...(bottleBreakdowns[index] || {})
    }));
    const tBreakdownMs = Date.now() - tBreakdownStart;

    await adoptStoredSoldPendingPlans(augmentedItemsWithBreakdowns, "PrintingPlan");
    const tChallanStart = Date.now();
    await attachChallanSoldAndPending(augmentedItemsWithBreakdowns, "PrintingPlan");
    const tChallanMs = Date.now() - tChallanStart;

    const pageRowsWithMasterDisplay = await addPlanMasterDisplay(augmentedItemsWithBreakdowns);

    const tCursorStart = Date.now();
    const lastSelected = selectedPage[selectedPage.length - 1];
    const nextCursor = hasMore && lastSelected
      ? encodePrintingPlanCursor(lastSelected)
      : null;
    const tCursorMs = Date.now() - tCursorStart;
    const tHandlerMs = Date.now() - tStart;

    console.log(
      `[PrintingPlan Paginated] filter=${tFilterMs}ms selectAgg=${tSelectAggMs}ms(${selectedRows.length}) hydrateAgg=${tHydrateAggMs}ms(${hydratedRows.length}->${items.length}) warn=${tWarnMs}ms bpb=${tBpbMs}ms displayGroup=${tDisplayGroupQueryMs}ms(${displayGroupPlansCount}) displayVal=${tDisplayValueMs}ms augment=${tAugmentMs}ms(liveStock=${liveStockMs}ms) breakdown=${tBreakdownMs}ms challan=${tChallanMs}ms cursor=${tCursorMs}ms handlerTotal=${tHandlerMs}ms`
    );

    res.status(200).json({
      success: true,
      data: {
        items: pageRowsWithMasterDisplay,
        nextCursor: hasMore ? nextCursor : null,
        hasMore: hasMore
      }
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/printing-plan-totals
 * Aggregate totals and counts for all records matching filters
 * Query params: date, fromDate, toDate, companyId, search
 * Returns: { totalCount, totalOrderQty, totalProducedQty, totalBalanceToMake, totalBoxQty, totalNoOfBoxes, etc. }
 */
exports.getPlansTotals = async (req, res) => {
  try {
    const { date, fromDate, toDate, companyId, search } = req.query;

    // Build base query
    let query = { isDeleted: false };

    // Date filters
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

    const totalsAndConditions = [];
    // Company filter
    const companyCondition = await buildCompanyFilterCondition(companyId);
    if (companyCondition) {
      totalsAndConditions.push(companyCondition);
    }

    // Search filter
    if (search) {
      totalsAndConditions.push({
        $or: [
          { bottleName: { $regex: search, $options: 'i' } },
          { printingToBeDone: { $regex: search, $options: 'i' } }
        ]
      });
    }
    if (totalsAndConditions.length > 0) {
      query.$and = totalsAndConditions;
    }


    // Use aggregate pipeline for efficiency
    const pipeline = [
      { $match: query },
      {
        $group: {
          _id: null,
          totalCount: { $sum: 1 },
          totalOrderQty: { $sum: { $toInt: '$orderQty' } },
          totalProducedQty: { $sum: { $toInt: '$producedQty' } },
          totalBalanceToMake: {
            $sum: {
              $subtract: [
                { $ifNull: ['$orderQty', 0] },
                { $ifNull: ['$producedQty', 0] }
              ]
            }
          },
          totalBoxQty: { $sum: { $toInt: '$boxQty' } },
          totalNoOfBoxes: { $sum: { $toInt: '$noOfBoxes' } },
          totalDispatchBalance: { $sum: { $toInt: '$dispatchBalance' } },
          totalReadyBoxes: { $sum: { $toInt: '$readyBoxes' } },
          totalSoldQty: { $sum: { $toInt: '$soldQty' } }
        }
      }
    ];

    const tAggStart = Date.now();
    const [results, allPlans] = await Promise.all([
      PrintingPlan.aggregate(pipeline),
      PrintingPlan.find(query)
        .select('_id bottleName plainBottle plainBottleName boxQty orderQty producedQty coatingShade companyId brandId plainBottleId bottleId')
        .lean()
    ]);
    const tAggMs = Date.now() - tAggStart;
    const computedPldSoldQty = results.length > 0 ? (Number(results[0].totalSoldQty) || 0) : 0;
    const computedPldPendingQty = results.length > 0 ? (Number(results[0].totalDispatchBalance) || 0) : 0;
    console.log(`[PrintingPlan Totals] agg=${tAggMs}ms`);
    const totals = results.length > 0 ? results[0] : {
      totalCount: 0,
      totalOrderQty: 0,
      totalProducedQty: 0,
      totalBalanceToMake: 0,
      totalBoxQty: 0,
      totalNoOfBoxes: 0,
      totalDispatchBalance: 0,
      totalReadyBoxes: 0,
      totalSoldQty: 0
    };

    const boxQtyByAlias = await getBottlePerBoxByAlias(allPlans);
    totals.totalBoxQty = 0;
    totals.totalNoOfBoxes = 0;
    for (const plan of allPlans) {
      const bNameKey = String(plan.bottleName || "").trim().toUpperCase();
      const pNameKey = String(plan.plainBottle || plan.plainBottleName || "").trim().toUpperCase();
      const boxQty = getEffectivePrintingBpb(plan, boxQtyByAlias.get(bNameKey) || boxQtyByAlias.get(pNameKey));
      const calculations = getPrintingPlanCalculations({ ...plan, boxQty });
      totals.totalBoxQty += boxQty;
      totals.totalNoOfBoxes += calculations.noOfBoxes;
    }

    let totalCoatingStockBalance = 0;
    let totalPlainStockBalance = 0;
    const stockCache = new Map();
    const countedCoatedPools = new Set();
    const countedPlainPools = new Set();
    for (const plan of allPlans) {
      const isPlainShade = (plan.coatingShade || "").trim().toUpperCase() === "PLAIN";
      if (isPlainShade) {
        const companyId = (plan.companyId?._id || plan.companyId)?.toString();
        const canonicalBottle = await resolveCanonicalPlainBottle(plan.plainBottle || plan.bottleName, companyId);
        const poolKey = `plain|${companyId}|${String(canonicalBottle?.plainBottleName || canonicalBottle?.bottleName || plan.plainBottle || plan.bottleName || "").trim().toUpperCase()}`;
        if (countedPlainPools.has(poolKey)) continue;
        countedPlainPools.add(poolKey);
        const availableStock = await getLivePrintingStock(plan, stockCache, false);
        totalPlainStockBalance += availableStock;
      } else {
        if (await isShrenoPrintingPlan(plan, null, stockCache)) {
          const availableStock = await getLivePrintingStock(plan, stockCache, false);
          totalCoatingStockBalance += availableStock;
          continue;
        }
        const identity = await buildLacquerPrintingIdentity(plan);
        const poolKey = identity || `row|${plan._id}`;
        if (!countedCoatedPools.has(poolKey)) {
          countedCoatedPools.add(poolKey);
          const availableStock = await getLivePrintingStock(plan, stockCache, false);
          totalCoatingStockBalance += availableStock;
        }
      }
    }

    const totalsData = {
      totalCount: totals.totalCount,
      totalOrderQty: totals.totalOrderQty,
      totalProducedQty: totals.totalProducedQty,
      totalBalanceToMake: totals.totalBalanceToMake,
      totalBoxQty: totals.totalBoxQty,
      totalNoOfBoxes: totals.totalNoOfBoxes,
      totalCoatingStockBalance: totalCoatingStockBalance,
      totalPlainStockBalance: totalPlainStockBalance,
      totalDispatchBalance: totals.totalDispatchBalance,
      totalReadyBoxes: totals.totalReadyBoxes,
      totalSoldQty: computedPldSoldQty,
      totalDispatchPendingQty: computedPldPendingQty
    };

    res.status(200).json({
      success: true,
      data: totalsData
    });
  } catch (error) {
    res.status(400).json({ success: false, message: error.message });
  }
};


// Propagate edits/deletes on an original or parent PrintingPlan to all downstream carried copies
// (both importedFromId chains and legacy copies sharing qtyEntries._id)
const propagatePrintingChainUpdates = async (sourcePlan, deletedEntryId = null) => {
  if (!sourcePlan?._id) return;
  const queue = [sourcePlan];
  const visited = new Set([sourcePlan._id.toString()]);

  if (deletedEntryId && mongoose.Types.ObjectId.isValid(deletedEntryId)) {
    const legacyCopies = await PrintingPlan.find({
      _id: { $ne: sourcePlan._id },
      isDeleted: { $ne: true },
      "qtyEntries._id": new mongoose.Types.ObjectId(deletedEntryId)
    });
    for (const lp of legacyCopies) {
      let modified = false;
      for (const e of (lp.qtyEntries || [])) {
        if (e._id?.toString() === deletedEntryId.toString() && !e.isDeleted) {
          e.isDeleted = true;
          e.deletedAt = new Date();
          e.deletedBy = "cascade-delete";
          modified = true;
        }
      }
      if (modified) {
        const calcs = getPrintingPlanCalculations(lp);
        lp.orderQty = calcs.orderQty;
        lp.producedQty = calcs.producedQty;
        lp.balanceToMake = calcs.balanceToMake;
        lp.noOfBoxes = calcs.noOfBoxes;
        lp.completed = calcs.completed;
        const rb = getReadyBoxFields({ ...lp.toObject(), boxQty: Number(lp.boxQty) || 0, producedQty: calcs.producedQty });
        lp.readyBoxes = rb.readyBoxes;
        lp.looseQty = rb.looseQty;
        lp.showLooseQty = rb.showLooseQty;
        await resolveEffectivePlanSplits(lp, null, true);
        await refreshSingleBottlePrintingBoxSnapshots(lp);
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
    const children = await PrintingPlan.find({
      importedFromId: parent._id,
      isDeleted: { $ne: true }
    });
    if (!children.length) continue;

    const parentProd = Number(parent.producedQty) || 0;
    const parentOrder = Number(parent.orderQty) || 0;
    const parentRej = (parent.qtyEntries || [])
      .filter(e => !e.isDeleted && (e.subType === "ready" || e.subType === "carried"))
      .reduce((sum, e) => sum + (Number(e.rejectionQty) || 0), 0);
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

      child.carriedProducedQty = parentProd;
      child.carriedFromProducedQty = parentProd;
      child.producedQtyInitial = parentProd;
      child.boxQty = parent.boxQty;
      child.carriedStockAllocation = parentSplit;
      child.stockAllocationInitial = parentSplit;

      const hasOwnOrderEntries = (child.qtyEntries || []).some(e => !e.isDeleted && e.subType === "order");
      if (!hasOwnOrderEntries) {
        child.orderQtyInitial = parentOrder;
      }

      child.qtyEntries = Array.isArray(child.qtyEntries) ? child.qtyEntries : [];
      const carriedIdx = child.qtyEntries.findIndex(e => !e.isDeleted && e.subType === "carried");
      if (parentProd > 0 || parentRej > 0) {
        if (carriedIdx >= 0) {
          child.qtyEntries[carriedIdx].qty = parentProd;
          child.qtyEntries[carriedIdx].rejectionQty = parentRej;
          child.qtyEntries[carriedIdx].rejectionLooseQty = parentRej;
          child.qtyEntries[carriedIdx].runningTotal = parentProd;
          child.qtyEntries[carriedIdx].stockAllocation = parentSplit;
        } else {
          child.qtyEntries.unshift({
            type: "producedQty",
            subType: "carried",
            qty: parentProd,
            rejectionQty: parentRej,
            rejectionBoxes: 0,
            rejectionLooseQty: parentRej,
            runningTotal: parentProd,
            stockAllocation: parentSplit,
            note: "Carried from source",
            at: new Date(),
            by: "System"
          });
        }
      } else if (carriedIdx >= 0) {
        child.qtyEntries[carriedIdx].isDeleted = true;
        child.qtyEntries[carriedIdx].deletedAt = new Date();
        child.qtyEntries[carriedIdx].deletedBy = "cascade-delete";
      }

      const calcs = getPrintingPlanCalculations(child);
      child.orderQty = calcs.orderQty;
      child.producedQty = calcs.producedQty;
      child.balanceToMake = calcs.balanceToMake;
      child.noOfBoxes = calcs.noOfBoxes;
      child.completed = calcs.completed;
      child.stockAllocation = calcs.stockAllocation;
      const rb = getReadyBoxFields({ ...child.toObject(), boxQty: Number(child.boxQty) || 0, producedQty: calcs.producedQty });
      child.readyBoxes = rb.readyBoxes;
      child.looseQty = rb.looseQty;
      child.showLooseQty = rb.showLooseQty;
      await resolveEffectivePlanSplits(child, null, true);
      await refreshSingleBottlePrintingBoxSnapshots(child);
      await child.save();
      queue.push(child);
    }
  }
};

exports.calculateCoatedStockLines = calculateCoatedStockLines;
exports.calculateCoatedStock = calculateCoatedStock;
exports.getPrintingStockWithAdjustment = getPrintingStockWithAdjustment;
exports.initializeProducedQtyInitial = initializeProducedQtyInitial;
exports.getPrintingPlanCalculations = getPrintingPlanCalculations;
exports.getManualStockAdjustmentConversionValues = async plan => {
  const calculations = getPrintingPlanCalculations(plan);
  const legacyDisplay = getImportedStockBalance(
    plan.importedStock,
    calculations.producedQty,
    calculations.readyRejectionQty
  );
  const liveStockResult = await calculateCoatedStockLines(plan);
  const liveCalculation = getSelectedCoatedStock(plan, liveStockResult.lines);
  const stockAdjustmentQty = legacyDisplay - liveCalculation;
  const displayedAfterConversion = getPrintingStockWithAdjustment(
    { ...plan, stockAdjustmentQty },
    liveStockResult
  ).selectedAvailable;

  return {
    legacyDisplay,
    liveCalculation,
    stockAdjustmentQty,
    displayedAfterConversion
  };
};

exports.getPlanChanges = async (req, res) => {
  try {
    const rawSince = req.query.since;
    const sinceMs = Number(rawSince);
    const sinceDate = rawSince ? new Date(!isNaN(sinceMs) && sinceMs > 0 ? sinceMs : rawSince) : null;
    if (!sinceDate || isNaN(sinceDate.getTime())) {
      return res.json({ success: true, changed: true, serverTime: Date.now() });
    }
    const [prt, lac, inc, disp] = await Promise.all([
      PrintingPlan.findOne({ updatedAt: { $gt: sinceDate } }, { _id: 1 }).lean(),
      LacquerPlan.findOne({ updatedAt: { $gt: sinceDate } }, { _id: 1 }).lean(),
      Incoming.findOne({ updatedAt: { $gt: sinceDate } }, { _id: 1 }).lean(),
      Dispatch.findOne({ updatedAt: { $gt: sinceDate } }, { _id: 1 }).lean()
    ]);
    return res.json({
      success: true,
      changed: Boolean(prt || lac || inc || disp),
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
    const cacheKey = `printing:companies:${date || ""}:${fromDate || ""}:${toDate || ""}`;

    const { value: data } = await getOrLoadStock(cacheKey, async () => {
      const match = { isDeleted: false };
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
        PrintingPlan.aggregate([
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

exports.updateColoredStock = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid plan ID" });
    }
    const plan = await PrintingPlan.findOne({ _id: id, isDeleted: { $ne: true } }).lean();
    if (!plan) {
      return res.status(404).json({ success: false, message: "Printing plan not found" });
    }
    const shade = (plan.coatingShade || "").trim();
    if (!shade || shade.toUpperCase() === "PLAIN") {
      return res.status(400).json({ success: false, message: "Plain-shade rows cannot be edited here." });
    }
    const numQty = Number(req.body.qty);
    if (req.body.qty === "" || req.body.qty === null || req.body.qty === undefined || !Number.isFinite(numQty) || numQty < 0 || !Number.isInteger(numQty)) {
      return res.status(400).json({ success: false, message: "Quantity must be a non-negative whole number." });
    }

    // Resolve bottle ID if not set (for Excel-imported rows with bottleName but no bottleId)
    let bottleId = plan.plainBottleId || plan.bottleId;
    if (!bottleId && plan.bottleName) {
      const resolvedBottle = await resolveBottlePerBoxDoc(plan.bottleName);
      if (!resolvedBottle) {
        return res.status(400).json({
          success: false,
          message: `Could not resolve bottle "${plan.bottleName}". The bottle does not exist in the database.`
        });
      }
      bottleId = resolvedBottle._id;
    }

    let companyId = plan.canonicalCompanyId || plan.companyId;
    if (!companyId && plan.brandId) {
      const brand = await Brand.findById(plan.brandId).select("companyId").lean();
      companyId = brand?.companyId || null;
    }
    if (!companyId) {
      return res.status(400).json({ success: false, message: "A company is required to save colored stock." });
    }
    const calculations = getPrintingPlanCalculations(plan);
    const hasSubmittedProducedQty = req.body.producedQty !== undefined &&
      req.body.producedQty !== null &&
      req.body.producedQty !== "";
    const submittedProducedQty = hasSubmittedProducedQty
      ? Number(req.body.producedQty)
      : calculations.producedQty;
    const hasSubmittedRejectedQty = req.body.readyRejectionQty !== undefined &&
      req.body.readyRejectionQty !== null &&
      req.body.readyRejectionQty !== "";
    const submittedRejectedQty = hasSubmittedRejectedQty
      ? Number(req.body.readyRejectionQty)
      : calculations.readyRejectionQty;
    if (
      !Number.isFinite(submittedProducedQty) ||
      !Number.isInteger(submittedProducedQty) ||
      submittedProducedQty < 0 ||
      !Number.isFinite(submittedRejectedQty) ||
      !Number.isInteger(submittedRejectedQty) ||
      submittedRejectedQty < 0
    ) {
      return res.status(400).json({ success: false, message: "Ready and rejected quantities must be non-negative whole numbers." });
    }
    const liveStockResult = await calculateCoatedStockLines(plan);
    const liveStock = getSelectedCoatedStock(plan, liveStockResult.lines);
    const stockAdjustmentQty = getColoredStockAdjustmentQty({
      grossStock: numQty,
      liveStock,
      oldProducedQty: calculations.producedQty,
      oldReadyRejectionQty: calculations.readyRejectionQty,
      submittedProducedQty,
      submittedReadyRejectionQty: submittedRejectedQty
    });
    const SummaryStockEntry = require("../models/SummaryStockEntry");
    const entry = await SummaryStockEntry.create({
      type: "colored_stock",
      companyId,
      bottleId,
      variantId: plan.variantId || null,
      coatingShade: shade,
      qty: numQty,
      date: new Date(),
      remark: (req.body.remark || "").trim(),
      createdBy: req.user._id,
    });

    // Update the PrintingPlan document to persist the colored stock quantity
    await PrintingPlan.findByIdAndUpdate(
      id,
      {
        importedStock: numQty,
        stockAdjustmentQty,
        lastEditedAt: new Date(),
      },
      { new: true }
    );

    const { invalidateStockCache } = require("../utils/erpCache");
    invalidateStockCache();

    return res.status(200).json({
      success: true,
      data: {
        _id: entry._id,
        qty: entry.qty,
        stockAdjustmentQty,
        updatedAt: entry.createdAt,
        updatedBy: req.user.name || req.user.email || "User",
      },
    });
  } catch (error) {
    console.error("Error updating colored stock:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
