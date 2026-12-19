const mongoose = require("mongoose");
const BottlePerBox = require("../models/BottlePerBox");
const DeliveryChallan = require("../models/DeliveryChallan");
const { getEffectivePrintingBpb } = require("./stockRecompute");
const { splitManualQtyAcrossBottleLines, getPlanReadyQty } = require("./lacquerPlanCalculations");
require("../models/Dispatch");

const normalizeName = (val) => String(val || "").trim().toUpperCase().replace(/\s+/g, "").replace(/\s*\.\s*/g, "");

/**
 * Normalize shade/text color: trim, uppercase, collapse all spaces, ignore space around dot
 */
const normalizeNameForMatching = (val) => {
  return String(val || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, " ")  // First collapse multiple spaces to single space
    .replace(/\s*\.\s*/g, ".") // Normalize space around dots
    .replace(/\s+/g, "");  // Then collapse all spaces including around dots
};

const toDateMidnight = (d) => {
  if (!d) return 0;
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return 0;
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
};

const toDateEndOfDay = (d) => {
  if (!d) return Infinity;
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return Infinity;
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate(), 23, 59, 59, 999).getTime();
};

/**
 * Helper to extract boxes, loose, and total pieces from a DeliveryChallanItem
 */
function getItemBoxesAndLoose(item, bpb = 1) {
  let boxes = Number(item.boxes !== undefined && item.boxes !== null ? item.boxes : item.boxCount) || 0;
  let loose = Number(item.loose !== undefined && item.loose !== null ? item.loose : 0);
  const unit = Number(item.unit) > 0 ? Number(item.unit) : (bpb > 0 ? bpb : 1);

  if (!boxes && !loose && item.box) {
    const boxStr = String(item.box).trim();
    const plusMatch = boxStr.match(/^(\d+)\s*\+\s*\(?\s*1\s*\*\s*(\d+)\s*\)?$/) || boxStr.match(/^(\d+)\s*\+\s*(\d+)$/);
    if (plusMatch) {
      boxes = parseInt(plusMatch[1], 10) || 0;
      loose = parseInt(plusMatch[2], 10) || 0;
    } else {
      const num = parseInt(boxStr, 10);
      if (!isNaN(num)) boxes = num;
    }
  }

  const total = Number(item.total) > 0 ? Number(item.total) : (boxes * unit + loose);
  return { boxes, loose, total, unit };
}

/**
 * Get active Delivery Challans linking to a set of plan IDs.
 * Deleted challans (isDeleted: true) are excluded.
 */
async function getActiveChallanItemsForPlans(planIds, excludeChallanId = null, asOfDate = null) {
  if (!planIds || !planIds.length) return { byPlanAndBottle: new Map(), byPlan: new Map() };

  const validIds = planIds
    .map((id) => (id?._id || id)?.toString())
    .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  if (!validIds.length) return { byPlanAndBottle: new Map(), byPlan: new Map() };

  const filter = {
    isDeleted: { $ne: true },
    "items.planId": { $in: validIds },
  };

  if (asOfDate) {
    const dateLimit = toDateEndOfDay(asOfDate);
    if (Number.isFinite(dateLimit)) {
      filter.challanDate = { $lte: new Date(dateLimit) };
    }
  }

  if (excludeChallanId) {
    const exId = (excludeChallanId?._id || excludeChallanId)?.toString();
    if (exId && mongoose.Types.ObjectId.isValid(exId)) {
      filter._id = { $ne: new mongoose.Types.ObjectId(exId) };
    }
  }

  const DeliveryChallanModel = mongoose.model("DeliveryChallan");
  const challans = await DeliveryChallanModel.find(filter)
    .select("_id challanNo items")
    .lean();

  const DispatchModel = mongoose.model("Dispatch");
  const dispatchFilter = {
    isDeleted: { $ne: true },
    "items.planId": { $in: validIds }
  };
  if (asOfDate) {
    const dateLimit = toDateEndOfDay(asOfDate);
    if (Number.isFinite(dateLimit)) {
      dispatchFilter.dispatchDate = { $lte: new Date(dateLimit) };
    }
  }

  const dispatches = await DispatchModel.find(dispatchFilter)
    .select("_id gatePassNo dispatchDate items")
    .lean();

  const byPlanAndBottle = new Map();
  const byPlan = new Map();
  const byPlanUnassigned = new Map();
  const addUnassignedEntry = (planId, entry) => {
    const current = byPlanUnassigned.get(planId) || { pieces: 0, boxes: 0, loose: 0 };
    byPlanUnassigned.set(planId, {
      pieces: current.pieces + entry.total,
      boxes: current.boxes + entry.boxes,
      loose: current.loose + entry.loose,
    });
  };

  const duplicateDispatchKeys = new Set();
  for (const dc of challans) {
    if (dc.challanNo) {
      duplicateDispatchKeys.add(normalizeName(dc.challanNo));
    }
  }

  for (const dc of challans) {
    for (const item of dc.items || []) {
      if (!item.planId) continue;
      const pIdStr = item.planId.toString();

      const addEntry = (map, key, entry) => {
        const cur = map.get(key) || { pieces: 0, boxes: 0, loose: 0 };
        map.set(key, {
          pieces: cur.pieces + entry.total,
          boxes: cur.boxes + entry.boxes,
          loose: cur.loose + entry.loose,
        });
      };

      if (Array.isArray(item.bottleLines) && item.bottleLines.length > 0) {
        for (const bl of item.bottleLines) {
          const blBoxes = Number(bl.boxes) || 0;
          const blLoose = Number(bl.loose) || 0;
          const blBpb = Number(bl.bottlePerBox) > 0 ? Number(bl.bottlePerBox) : (Number(item.unit) || 1);
          const blTotal = Number(bl.qty) > 0 ? Number(bl.qty) : (blBoxes * blBpb + blLoose);
          const blParsed = { boxes: blBoxes, loose: blLoose, total: blTotal };
          const blIdStr = bl.bottleId ? bl.bottleId.toString() : "";
          const blNameStr = normalizeName(bl.bottleName);
          if (blIdStr) addEntry(byPlanAndBottle, `${pIdStr}::id::${blIdStr}`, blParsed);
          if (blNameStr) addEntry(byPlanAndBottle, `${pIdStr}::name::${blNameStr}`, blParsed);
          if (!blIdStr && !blNameStr) addUnassignedEntry(pIdStr, blParsed);
          addEntry(byPlan, pIdStr, blParsed);
        }
        continue;
      }

      const bIdStr = item.bottleId ? item.bottleId.toString() : "";
      const bNameStr = normalizeName(item.bottleName || item.title);
      const parsed = getItemBoxesAndLoose(item);

      if (bIdStr) {
        addEntry(byPlanAndBottle, `${pIdStr}::id::${bIdStr}`, parsed);
      }
      if (bNameStr) {
        addEntry(byPlanAndBottle, `${pIdStr}::name::${bNameStr}`, parsed);
      }
      if (!bIdStr && !bNameStr) addUnassignedEntry(pIdStr, parsed);

      addEntry(byPlan, pIdStr, parsed);
    }
  }

  for (const dispatch of dispatches) {
    const gatePassKey = dispatch.gatePassNo ? normalizeName(dispatch.gatePassNo) : "";
    if (gatePassKey && duplicateDispatchKeys.has(gatePassKey)) continue;

    for (const item of dispatch.items || []) {
      if (!item.planId) continue;
      const pIdStr = item.planId.toString();

      const addEntry = (map, key, entry) => {
        const cur = map.get(key) || { pieces: 0, boxes: 0, loose: 0 };
        map.set(key, {
          pieces: cur.pieces + entry.total,
          boxes: cur.boxes + entry.boxes,
          loose: cur.loose + entry.loose,
        });
      };

      const boxes = Number(item.boxes !== undefined && item.boxes !== null ? item.boxes : item.box) || 0;
      const loose = Number(item.loose) || 0;
      const unit = Number(item.unit) > 0 ? Number(item.unit) : 1;
      const total = Number(item.totalQty) > 0
        ? Number(item.totalQty)
        : (Number(item.qty) > 0 ? Number(item.qty) : (boxes * unit + loose));
      const parsed = { boxes, loose, total };

      const bIdStr = item.bottleId ? item.bottleId.toString() : "";
      const bNameStr = normalizeName(item.productName || item.bottleName);
      if (bIdStr) addEntry(byPlanAndBottle, `${pIdStr}::id::${bIdStr}`, parsed);
      if (bNameStr) addEntry(byPlanAndBottle, `${pIdStr}::name::${bNameStr}`, parsed);
      if (!bIdStr && !bNameStr) addUnassignedEntry(pIdStr, parsed);
      addEntry(byPlan, pIdStr, parsed);
    }
  }

  return { byPlanAndBottle, byPlan, byPlanUnassigned };
}

function hasManualSoldPendingFields(plan) {
  return [
    plan.manualSoldQty,
    plan.manualPendingQty,
    plan.manualBaseReadyQty,
    plan.manualSource
  ].some(value => value !== undefined && value !== null) ||
    (Array.isArray(plan.manualBaseReadyBreakdown) && plan.manualBaseReadyBreakdown.length > 0);
}

function getStoredSoldPendingValue(value) {
  if (value === undefined || value === null || value === "") return { valid: true, value: 0 };
  const quantity = Number(value);
  return {
    valid: Number.isFinite(quantity) && Number.isInteger(quantity) && quantity >= 0,
    value: quantity
  };
}

async function classifyStoredSoldPendingPlans(plans, planType) {
  const skipped = {
    hasActiveChallans: 0,
    hasManualFields: 0,
    storedEmpty: 0,
    deleted: 0,
    invalidStoredValues: 0
  };
  const eligiblePlans = [];
  const byPlanId = new Map();
  const activePlans = plans.filter(plan => !plan.isDeleted);
  const activeItems = await getActiveChallanItemsForPlans(activePlans.map(plan => plan._id));

  for (const plan of plans) {
    const id = plan._id.toString();
    let reason = "eligible";
    const storedSold = getStoredSoldPendingValue(plan.soldQty);
    const storedPending = getStoredSoldPendingValue(plan.dispatchPendingQty);

    if (plan.isDeleted) {
      reason = "deleted";
    } else if ((activeItems.byPlan.get(id)?.pieces || 0) > 0) {
      reason = "hasActiveChallans";
    } else if (hasManualSoldPendingFields(plan)) {
      reason = "hasManualFields";
    } else if (!storedSold.valid || !storedPending.valid) {
      reason = "invalidStoredValues";
    } else if (storedSold.value <= 0 && storedPending.value <= 0) {
      reason = "storedEmpty";
    }

    if (reason !== "eligible") skipped[reason] += 1;
    else eligiblePlans.push(plan);
    byPlanId.set(id, {
      reason,
      storedSold,
      storedPending,
      activePieces: activeItems.byPlan.get(id)?.pieces || 0
    });
  }

  return { eligiblePlans, skipped, byPlanId };
}

function getAutoAdoptionCandidateFilter(planIds = null) {
  return {
    ...(planIds ? { _id: { $in: planIds } } : {}),
    isDeleted: { $ne: true },
    $or: [{ soldQty: { $gt: 0 } }, { dispatchPendingQty: { $gt: 0 } }],
    manualSoldQty: { $in: [null] },
    manualPendingQty: { $in: [null] },
    manualBaseReadyQty: { $in: [null] },
    manualBaseReadyBreakdown: { $in: [null, []] },
    manualSource: { $in: [null] }
  };
}

function isStoredSoldPendingAutoAdoptionEnabled() {
  return String(process.env.AUTO_ADOPT_STORED_SOLD_PENDING || "true").trim().toLowerCase() !== "false";
}

function createAutoAdoptionReadyLines(plan, breakdown, readyQty) {
  let lines = (breakdown?.bottleBreakdown || []).map(line => ({
    bottleId: line.bottleId || null,
    bottleName: line.bottleName || plan.bottleName || "",
    readyQty: Math.max(0, Number(line.qty) || 0)
  }));
  if (!lines.length) {
    lines = [{
      bottleId: plan.plainBottleId || plan.bottleId || null,
      bottleName: plan.plainBottleName || plan.plainBottle || plan.bottleName || "",
      readyQty: Math.max(0, Number(readyQty) || 0)
    }];
  }

  const lineTotal = lines.reduce((sum, line) => sum + line.readyQty, 0);
  if (lineTotal < readyQty) {
    const shares = splitManualQtyAcrossBottleLines(readyQty - lineTotal, lines, plan);
    lines.forEach((line, index) => {
      line.readyQty += shares[index];
    });
  } else if (lineTotal > readyQty) {
    let remaining = lineTotal - readyQty;
    const removals = splitManualQtyAcrossBottleLines(remaining, lines, plan);
    for (let index = 0; index < lines.length && remaining > 0; index += 1) {
      const removed = Math.min(lines[index].readyQty, removals[index]);
      lines[index].readyQty -= removed;
      remaining -= removed;
    }
    for (let index = 0; index < lines.length && remaining > 0; index += 1) {
      const removed = Math.min(lines[index].readyQty, remaining);
      lines[index].readyQty -= removed;
      remaining -= removed;
    }
    if (remaining > 0) {
      throw new Error(`Plan ${plan._id || ""} bottle ready quantities do not reconcile.`);
    }
  }
  return lines;
}

async function buildAutoAdoptionManualValues(plan, planType, sold, pending) {
  const manualBaseReadyQty = getPlanReadyQty(plan, planType);
  if (!Number.isFinite(manualBaseReadyQty) || manualBaseReadyQty < 0) {
    throw new Error(`Plan ${plan._id || ""} has an invalid ready quantity.`);
  }

  const { computePlanBottleBreakdowns } = require("./stockRecompute");
  const [computed] = await computePlanBottleBreakdowns([plan], {
    quantitySelector: row => getPlanReadyQty(row, planType)
  });
  const readyLines = createAutoAdoptionReadyLines(plan, computed, manualBaseReadyQty);
  const normalizeBottleName = value => String(value || "").trim().toUpperCase().replace(/\s+/g, "");
  const manualBaseReadyBreakdown = readyLines.map(line => {
    const lineId = (line.bottleId?._id || line.bottleId)?.toString();
    const lineName = normalizeBottleName(line.bottleName);
    const split = (plan.bottleSplits || []).find(candidate => {
      const candidateId = (candidate.bottleId?._id || candidate.bottleId)?.toString();
      const candidateName = normalizeBottleName(candidate.bottleName);
      return (lineId && candidateId === lineId) || (lineName && candidateName === lineName);
    });
    return {
      bottleId: line.bottleId,
      bottleName: line.bottleName,
      readyQty: line.readyQty,
      splitQty: Number(split?.qty) || 0
    };
  });

  return {
    manualSoldQty: sold,
    manualPendingQty: pending > 0 ? pending : null,
    manualBaseReadyQty,
    manualBaseReadyBreakdown,
    manualSource: "auto-stored"
  };
}

async function adoptStoredSoldPendingPlans(plans, planType) {
  if (!isStoredSoldPendingAutoAdoptionEnabled()) {
    return { adoptedCount: 0, adoptedPlans: [] };
  }

  const Model = mongoose.model(planType);
  const planIds = Array.isArray(plans)
    ? [...new Set(plans
      .map(plan => (plan?._id || plan)?.toString())
      .filter(id => id && mongoose.Types.ObjectId.isValid(id)))]
      .map(id => new mongoose.Types.ObjectId(id))
    : null;
  if (Array.isArray(plans) && !planIds.length) {
    return { adoptedCount: 0, adoptedPlans: [] };
  }

  const collection = mongoose.connection.db.collection(Model.collection.name);
  const candidates = await collection
    .find(getAutoAdoptionCandidateFilter(planIds))
    .toArray();
  const { eligiblePlans } = await classifyStoredSoldPendingPlans(candidates, planType);
  const adoptedPlans = [];

  for (const plan of eligiblePlans) {
    const storedSold = getStoredSoldPendingValue(plan.soldQty);
    const storedPending = getStoredSoldPendingValue(plan.dispatchPendingQty);
    const manualValues = await buildAutoAdoptionManualValues(
      plan,
      planType,
      storedSold.value,
      storedPending.value
    );
    const result = await collection.updateOne(
      {
        _id: plan._id,
        isDeleted: { $ne: true },
        soldQty: plan.soldQty,
        dispatchPendingQty: plan.dispatchPendingQty,
        ...getAutoAdoptionCandidateFilter([plan._id])
      },
      { $set: manualValues }
    );
    const matchedCount = result.matchedCount !== undefined ? result.matchedCount : result.n;
    if (matchedCount !== 1) continue;

    adoptedPlans.push({ _id: plan._id, ...manualValues });
    const inputPlan = Array.isArray(plans)
      ? plans.find(candidate => (candidate?._id || candidate)?.toString() === plan._id.toString())
      : null;
    if (inputPlan && typeof inputPlan === "object" && inputPlan._id) {
      Object.assign(inputPlan, manualValues);
    }
  }

  return { adoptedCount: adoptedPlans.length, adoptedPlans };
}

async function adoptStoredSoldPendingForPlanItems(items) {
  const planIds = [...new Set((items || [])
    .map(item => item?.planId?._id || item?.planId)
    .filter(id => id && mongoose.Types.ObjectId.isValid(id.toString()))
    .map(id => id.toString()))]
    .map(id => new mongoose.Types.ObjectId(id));
  if (!planIds.length) return 0;

  let adoptedCount = 0;
  for (const planType of ["PrintingPlan", "LacquerPlan"]) {
    const { adoptedCount: count } = await adoptStoredSoldPendingPlans(planIds, planType);
    adoptedCount += count;
  }
  return adoptedCount;
}

async function autoAdoptStoredSoldPendingAtStartup() {
  let adoptedCount = 0;
  for (const planType of ["PrintingPlan", "LacquerPlan"]) {
    const { adoptedCount: count } = await adoptStoredSoldPendingPlans(null, planType);
    adoptedCount += count;
  }
  return adoptedCount;
}

/**
 * Get sold stats for a specific plan and bottle
 */
function getSoldStats(soldMaps, planId, bottleId, bottleName, allowUnassigned = false) {
  const pIdStr = (planId?._id || planId)?.toString();
  if (!pIdStr) return { pieces: 0, boxes: 0, loose: 0 };
  const bIdStr = (bottleId?._id || bottleId)?.toString();
  const bNameStr = normalizeName(bottleName);

  if (bIdStr) {
    const keyId = `${pIdStr}::id::${bIdStr}`;
    if (soldMaps.byPlanAndBottle.has(keyId)) {
      return soldMaps.byPlanAndBottle.get(keyId);
    }
  }
  if (bNameStr) {
    const keyName = `${pIdStr}::name::${bNameStr}`;
    if (soldMaps.byPlanAndBottle.has(keyName)) {
      return soldMaps.byPlanAndBottle.get(keyName);
    }
  }
  if (allowUnassigned && soldMaps.byPlanUnassigned?.has(pIdStr)) {
    return soldMaps.byPlanUnassigned.get(pIdStr);
  }
  return { pieces: 0, boxes: 0, loose: 0 };
}

function getSoldPieces(soldMaps, planId, bottleId, bottleName, allowUnassigned = false) {
  return getSoldStats(soldMaps, planId, bottleId, bottleName, allowUnassigned).pieces;
}

/**
 * Walk importedFromId chains backwards for a list of plans so that an imported row's
 * soldQty equals (sum of active challans on its ancestor chain) + (active challans on itself).
 */
async function buildImportedChainMap(plans, planType = "LacquerPlan") {
  const Model = mongoose.model(planType);
  const chainIdsByPlan = new Map();
  const allIdSet = new Set();

  const parentCache = new Map();
  for (const p of plans) {
    if (!p?._id) continue;
    parentCache.set(p._id.toString(), p.importedFromId ? p.importedFromId.toString() : null);
  }

  let frontier = [];
  for (const p of plans) {
    const parentId = p?.importedFromId ? p.importedFromId.toString() : null;
    if (parentId && !parentCache.has(parentId) && mongoose.Types.ObjectId.isValid(parentId)) {
      frontier.push(parentId);
    }
  }

  let depth = 0;
  while (frontier.length > 0 && depth < 50) {
    depth++;
    const uniqueFrontier = [...new Set(frontier)];
    const docs = await Model.find({ _id: { $in: uniqueFrontier } })
      .select("_id importedFromId")
      .lean();
    const nextFrontier = [];
    for (const d of docs) {
      const idStr = d._id.toString();
      const parentId = d.importedFromId ? d.importedFromId.toString() : null;
      parentCache.set(idStr, parentId);
      if (parentId && !parentCache.has(parentId) && mongoose.Types.ObjectId.isValid(parentId)) {
        nextFrontier.push(parentId);
      }
    }
    for (const idStr of uniqueFrontier) {
      if (!parentCache.has(idStr)) parentCache.set(idStr, null);
    }
    frontier = nextFrontier;
  }

  // Also walk downwards (descendants via importedFromId) so challans made on a copy show on its source too
  const childrenMap = new Map();
  let downFrontier = plans.map((p) => p?._id?.toString()).filter((id) => id && mongoose.Types.ObjectId.isValid(id));
  const seenDown = new Set(downFrontier);
  let downDepth = 0;
  while (downFrontier.length > 0 && downDepth < 50) {
    downDepth++;
    const objIds = [...new Set(downFrontier)].map((id) => new mongoose.Types.ObjectId(id));
    const childDocs = await Model.find({ importedFromId: { $in: objIds }, isDeleted: { $ne: true } })
      .select("_id importedFromId")
      .lean();
    const nextDown = [];
    for (const cd of childDocs) {
      const cId = cd._id.toString();
      const pId = cd.importedFromId?.toString();
      if (pId) {
        if (!childrenMap.has(pId)) childrenMap.set(pId, []);
        childrenMap.get(pId).push(cId);
      }
      if (!seenDown.has(cId)) {
        seenDown.add(cId);
        nextDown.push(cId);
      }
    }
    downFrontier = nextDown;
  }

  for (const p of plans) {
    if (!p?._id) continue;
    const chain = [];
    const visited = new Set();
    let cur = p._id.toString();
    while (cur && !visited.has(cur) && chain.length < 50) {
      visited.add(cur);
      chain.push(cur);
      allIdSet.add(cur);
      cur = parentCache.get(cur) || null;
    }
    // Append descendants BFS from p._id
    const queue = [...(childrenMap.get(p._id.toString()) || [])];
    while (queue.length > 0 && chain.length < 100) {
      const cid = queue.shift();
      if (!visited.has(cid)) {
        visited.add(cid);
        chain.push(cid);
        allIdSet.add(cid);
        for (const grand of childrenMap.get(cid) || []) {
          queue.push(grand);
        }
      }
    }
    chainIdsByPlan.set(p._id.toString(), chain);
  }

  return { allChainIds: Array.from(allIdSet), chainIdsByPlan };
}

async function buildPairedPlanChainMap(plans, planType, chainIdsByPlan) {
  const pairedChainIdsByPlan = new Map();
  const sourceIds = [...new Set(
    Array.from(chainIdsByPlan.values()).flat().filter((id) => mongoose.Types.ObjectId.isValid(id))
  )];
  if (!sourceIds.length) return { pairedChainIdsByPlan, allPairedChainIds: [] };

  const PrintingPlan = mongoose.model("PrintingPlan");
  const LacquerPlan = mongoose.model("LacquerPlan");
  const sourceObjectIds = sourceIds.map((id) => new mongoose.Types.ObjectId(id));

  if (planType === "LacquerPlan") {
    const pairedPlans = await PrintingPlan.find({
      lacquerPlanId: { $in: sourceObjectIds },
      isDeleted: { $ne: true },
    }).select("_id lacquerPlanId importedFromId").lean();
    if (!pairedPlans.length) return { pairedChainIdsByPlan, allPairedChainIds: [] };

    const { chainIdsByPlan: pairedChains } = await buildImportedChainMap(pairedPlans, "PrintingPlan");
    const pairsBySource = new Map();
    for (const pairedPlan of pairedPlans) {
      const sourceId = pairedPlan.lacquerPlanId?.toString();
      if (!sourceId) continue;
      const ids = pairsBySource.get(sourceId) || [];
      ids.push(...(pairedChains.get(pairedPlan._id.toString()) || [pairedPlan._id.toString()]));
      pairsBySource.set(sourceId, ids);
    }

    for (const plan of plans) {
      const ids = new Set();
      for (const sourceId of chainIdsByPlan.get(plan._id.toString()) || []) {
        for (const pairedId of pairsBySource.get(sourceId) || []) ids.add(pairedId);
      }
      pairedChainIdsByPlan.set(plan._id.toString(), [...ids]);
    }
  } else {
    const sourcePlans = await PrintingPlan.find({ _id: { $in: sourceObjectIds } })
      .select("_id lacquerPlanId")
      .lean();
    const lacquerIds = [...new Set(sourcePlans
      .map((plan) => plan.lacquerPlanId?.toString())
      .filter((id) => id && mongoose.Types.ObjectId.isValid(id)))];
    if (!lacquerIds.length) return { pairedChainIdsByPlan, allPairedChainIds: [] };

    const pairedPlans = await LacquerPlan.find({
      _id: { $in: lacquerIds.map((id) => new mongoose.Types.ObjectId(id)) },
      isDeleted: { $ne: true },
    }).select("_id importedFromId process").lean();
    const coatingPlans = pairedPlans.filter(
      (plan) => String(plan.process || "").trim().toUpperCase() === "C"
    );
    if (!coatingPlans.length) return { pairedChainIdsByPlan, allPairedChainIds: [] };

    const { chainIdsByPlan: pairedChains } = await buildImportedChainMap(coatingPlans, "LacquerPlan");
    const sourceById = new Map(sourcePlans.map((plan) => [plan._id.toString(), plan]));
    const coatingIds = new Set(coatingPlans.map((plan) => plan._id.toString()));

    for (const plan of plans) {
      const ids = new Set();
      for (const sourceId of chainIdsByPlan.get(plan._id.toString()) || []) {
        const pairedId = sourceById.get(sourceId)?.lacquerPlanId?.toString();
        if (!pairedId || !coatingIds.has(pairedId)) continue;
        for (const chainId of pairedChains.get(pairedId) || [pairedId]) ids.add(chainId);
      }
      pairedChainIdsByPlan.set(plan._id.toString(), [...ids]);
    }
  }

  const allPairedChainIds = [...new Set(
    Array.from(pairedChainIdsByPlan.values()).flat()
  )];
  return { pairedChainIdsByPlan, allPairedChainIds };
}

/**
 * Enrich plan documents with soldQty, dispatchPendingQty, soldBreakdown, pendingBreakdown.
 * - LacquerPlan: process C only (other processes get 0).
 * - PrintingPlan: all rows (plain and non-plain).
 */
async function attachChallanSoldAndPending(plans, planType = "LacquerPlan", excludeChallanId = null, asOfDate = null, options = {}) {
  if (!plans) return plans;
  const list = Array.isArray(plans) ? plans : [plans];
  if (!list.length) return plans;
  const includeManual = options.includeManual !== false;

  const { allChainIds, chainIdsByPlan } = await buildImportedChainMap(list, planType);
  const { pairedChainIdsByPlan, allPairedChainIds } = await buildPairedPlanChainMap(list, planType, chainIdsByPlan);
  const soldMaps = await getActiveChallanItemsForPlans(
    [...new Set([...allChainIds, ...allPairedChainIds])],
    excludeChallanId,
    asOfDate
  );

  // Load bottlePerBox masters
  const masters = await BottlePerBox.find({ isDeleted: { $ne: true } })
    .select("_id plainBottleName bottleName bottleNames bottlePerBox")
    .lean();
  const masterById = new Map();
  const masterByAlias = new Map();
  for (const m of masters) {
    masterById.set(m._id.toString(), m);
    for (const a of [m.plainBottleName, m.bottleName, ...(m.bottleNames || [])]) {
      const k = normalizeName(a);
      if (k && !masterByAlias.has(k)) masterByAlias.set(k, m);
    }
  }

  const getBpb = (bId, bName, fallback, plan = null, useRowBpb = false) => {
    let masterBpb = 0;
    if (bId && masterById.has(bId.toString())) {
      const m = masterById.get(bId.toString());
      if (Number(m.bottlePerBox) > 0) masterBpb = Number(m.bottlePerBox);
    }
    if (!(masterBpb > 0)) {
      const k = normalizeName(bName);
      if (k && masterByAlias.has(k)) {
        const m = masterByAlias.get(k);
        if (Number(m.bottlePerBox) > 0) masterBpb = Number(m.bottlePerBox);
      }
    }
    return useRowBpb
      ? getEffectivePrintingBpb(plan, masterBpb || fallback)
      : (masterBpb || Number(fallback) || 0);
  };

  // Rebuild Printing breakdowns from piece quantities so stored box snapshots cannot go stale.
  const eligibleNeedsBreakdown = list.filter(p => {
    const isLacq = planType === 'LacquerPlan';
    const proc = String(p.process || '').trim().toUpperCase();
    return (isLacq ? proc === 'C' : true) &&
      (planType === 'PrintingPlan' || !p.bottleBreakdown || p.bottleBreakdown.length === 0);
  });
  const singlePrintingBottlePlanIds = new Set();
  if (eligibleNeedsBreakdown.length > 0) {
    const { computePlanBottleBreakdowns } = require('./stockRecompute');
    const breakdowns = await computePlanBottleBreakdowns(eligibleNeedsBreakdown, {
      quantitySelector: (row) => {
        if (planType === 'LacquerPlan') {
          return Number(row.coatedQty !== undefined && row.coatedQty !== null ? row.coatedQty : row.coatingCompletedQty) || 0;
        }
        return Number(row.producedQty !== undefined && row.producedQty !== null ? row.producedQty : row.printedQty) || 0;
      }
    });
    eligibleNeedsBreakdown.forEach((p, idx) => {
      const isSinglePrintingBottle = planType !== "PrintingPlan" ||
        (breakdowns[idx]?.bottleBreakdown?.length === 1);
      if (isSinglePrintingBottle && breakdowns[idx]?.bottleBreakdown) {
        p.bottleBreakdown = breakdowns[idx].bottleBreakdown;
        if (planType === "PrintingPlan" && p._id) {
          singlePrintingBottlePlanIds.add(p._id.toString());
        }
      }
    });
  }

  for (const p of list) {
    const isLacquer = planType === "LacquerPlan";
    const proc = String(p.process || "").trim().toUpperCase();
    const manualFields = [p.manualSoldQty, p.manualPendingQty, p.manualBaseReadyQty];
    const hasManualFields = manualFields.some(value => value !== undefined && value !== null);
    const isEligible = isLacquer
      ? proc === "C" || (includeManual && hasManualFields)
      : true;

    if (!isEligible) {
      p.soldQty = 0;
      p.dispatchPendingQty = 0;
      p.soldBreakdown = [];
      p.pendingBreakdown = [];
      continue;
    }

    const useManualValues = includeManual && hasManualFields;

    // Determine bottles & ready pieces
    let bottles = [];
    const useRowBpb = planType === "PrintingPlan" &&
      singlePrintingBottlePlanIds.has(p._id?.toString());

    // Case 1: bottleBreakdown already attached with positive pieces
    if (Array.isArray(p.bottleBreakdown) && p.bottleBreakdown.length > 0 && p.bottleBreakdown.some((b) => (Number(b.qty) || 0) > 0)) {
      bottles = p.bottleBreakdown.map((b) => {
        const bpb = getBpb(b.bottleId, b.bottleName, b.bottlePerBox || p.boxQty, p, useRowBpb);
        const pieces = Number(b.qty) || 0;
        const bBoxes = useRowBpb || b.readyBoxes === undefined || b.readyBoxes === null
          ? (bpb > 0 ? Math.floor(pieces / bpb) : 0)
          : Number(b.readyBoxes);
        const bLoose = useRowBpb || b.looseQty === undefined || b.looseQty === null
          ? (bpb > 0 ? pieces % bpb : pieces)
          : Number(b.looseQty);
        return {
          bottleId: b.bottleId || null,
          bottleName: b.bottleName || p.bottleName || "",
          bottlePerBox: bpb,
          readyPieces: pieces,
          readyBoxes: bBoxes,
          readyLoose: bLoose,
        };
      });
    }
    // Case 2: bottleSplits on the plan row
    else if (Array.isArray(p.bottleSplits) && p.bottleSplits.length > 0 && p.bottleSplits.some((s) => Number(s.qty) > 0)) {
      bottles = p.bottleSplits
        .filter((s) => Number(s.qty) > 0)
        .map((s) => {
          const bpb = getBpb(s.bottleId, s.bottleName, s.bottlePerBox || p.boxQty, p, useRowBpb);
          const pieces = Number(s.qty) || 0;
          const bBoxes = useRowBpb || s.readyBoxes === undefined || s.readyBoxes === null
            ? (bpb > 0 ? Math.floor(pieces / bpb) : 0)
            : Number(s.readyBoxes);
          const bLoose = useRowBpb || s.looseQty === undefined || s.looseQty === null
            ? (bpb > 0 ? pieces % bpb : pieces)
            : Number(s.looseQty);
          return {
            bottleId: s.bottleId?._id || s.bottleId || null,
            bottleName: s.bottleName || p.bottleName || "",
            bottlePerBox: bpb,
            readyPieces: pieces,
            readyBoxes: bBoxes,
            readyLoose: bLoose,
          };
        });
    }
    // Case 3: single bottle
    else {
      let readyPieces = useManualValues
        ? getPlanReadyQty(p, planType)
        : isLacquer
          ? Number(p.coatedQty !== undefined && p.coatedQty !== null ? p.coatedQty : p.coatingCompletedQty) || 0
          : Number(p.producedQty !== undefined && p.producedQty !== null ? p.producedQty : p.printedQty) || 0;
      
      const bName = p.plainBottleName || p.plainBottle || p.bottleName || "";
      const bId = p.plainBottleId || p.bottleId || null;
      const bpb = getBpb(bId, bName, p.boxQty, p, useRowBpb);
      const bBoxes = useRowBpb || p.readyBoxes === undefined || p.readyBoxes === null
        ? (bpb > 0 ? Math.floor(readyPieces / bpb) : 0)
        : Number(p.readyBoxes);
      const bLoose = useRowBpb || p.looseQty === undefined || p.looseQty === null
        ? (bpb > 0 ? readyPieces % bpb : readyPieces)
        : Number(p.looseQty);
      bottles = [
        {
          bottleId: bId,
          bottleName: bName,
          bottlePerBox: bpb,
          readyPieces,
          readyBoxes: bBoxes,
          readyLoose: bLoose,
        },
      ];
    }

    if (
      useManualValues &&
      planType === "LacquerPlan" &&
      Array.isArray(p.manualBaseReadyBreakdown) &&
      p.manualBaseReadyBreakdown.length > 0 &&
      Array.isArray(p.bottleSplits) &&
      p.bottleSplits.length > 0
    ) {
      const matchesBottle = (left, right) => {
        const leftId = (left.bottleId?._id || left.bottleId)?.toString();
        const rightId = (right.bottleId?._id || right.bottleId)?.toString();
        if (leftId && rightId && leftId === rightId) return true;
        return Boolean(left.bottleName && right.bottleName &&
          normalizeName(left.bottleName) === normalizeName(right.bottleName));
      };
      const splitLines = p.bottleSplits;
      const currentReadyQty = getPlanReadyQty(p, planType);
      const currentSplitTotal = splitLines.reduce((sum, line) => sum + (Number(line.qty) || 0), 0);
      const hasSplitQtySnapshot = p.manualBaseReadyBreakdown.every(
        line => line.splitQty !== undefined && line.splitQty !== null
      );
      const legacySplitsStoreFullReadyQty = !hasSplitQtySnapshot &&
        currentSplitTotal === currentReadyQty;
      const adjustedLines = p.manualBaseReadyBreakdown.map(baseline => {
        const split = splitLines.find(line => matchesBottle(line, baseline));
        const bottleId = split?.bottleId || baseline.bottleId || null;
        const bottleName = split?.bottleName || baseline.bottleName || p.bottleName || "";
        const bottlePerBox = getBpb(bottleId, bottleName, split?.bottlePerBox || p.boxQty, p, useRowBpb);
        const baselineSplitQty = hasSplitQtySnapshot
          ? Number(baseline.splitQty) || 0
          : legacySplitsStoreFullReadyQty
            ? Number(baseline.readyQty) || 0
            : 0;
        const readyPieces = Math.max(
          0,
          (Number(baseline.readyQty) || 0) +
            (Number(split?.qty) || 0) -
            baselineSplitQty
        );
        return {
          bottleId,
          bottleName,
          bottlePerBox,
          readyPieces,
          readyBoxes: bottlePerBox > 0 ? Math.floor(readyPieces / bottlePerBox) : 0,
          readyLoose: bottlePerBox > 0 ? readyPieces % bottlePerBox : readyPieces
        };
      });
      splitLines.forEach(split => {
        if (p.manualBaseReadyBreakdown.some(baseline => matchesBottle(split, baseline))) return;
        const bottleId = split.bottleId || null;
        const bottleName = split.bottleName || p.bottleName || "";
        const bottlePerBox = getBpb(bottleId, bottleName, split.bottlePerBox || p.boxQty, p, useRowBpb);
        const readyPieces = Math.max(0, Number(split.qty) || 0);
        adjustedLines.push({
          bottleId,
          bottleName,
          bottlePerBox,
          readyPieces,
          readyBoxes: bottlePerBox > 0 ? Math.floor(readyPieces / bottlePerBox) : 0,
          readyLoose: bottlePerBox > 0 ? readyPieces % bottlePerBox : readyPieces
        });
      });

      let difference = currentReadyQty - adjustedLines.reduce((sum, line) => sum + line.readyPieces, 0);
      const primaryIndex = adjustedLines.findIndex(line =>
        matchesBottle(line, {
          bottleId: p.plainBottleId || p.bottleId,
          bottleName: p.plainBottleName || p.plainBottle || p.bottleName
        })
      );
      const adjustmentIndex = primaryIndex >= 0 ? primaryIndex : 0;
      if (difference >= 0 && adjustedLines[adjustmentIndex]) {
        adjustedLines[adjustmentIndex].readyPieces += difference;
      } else {
        for (const index of [adjustmentIndex, ...adjustedLines.map((_, i) => i).filter(i => i !== adjustmentIndex)]) {
          if (difference >= 0) break;
          const removed = Math.min(adjustedLines[index].readyPieces, -difference);
          adjustedLines[index].readyPieces -= removed;
          difference += removed;
        }
      }
      adjustedLines.forEach(line => {
        line.readyBoxes = line.bottlePerBox > 0 ? Math.floor(line.readyPieces / line.bottlePerBox) : 0;
        line.readyLoose = line.bottlePerBox > 0 ? line.readyPieces % line.bottlePerBox : line.readyPieces;
      });
      bottles = adjustedLines;
    }

    let manualSoldByBottle = bottles.map(() => 0);
    let manualPendingByBottle = bottles.map(() => 0);
    let manualBaseReadyByBottle = bottles.map(() => 0);

    if (useManualValues) {
      if (
        p.manualSoldQty === undefined ||
        p.manualSoldQty === null ||
        !Number.isFinite(Number(p.manualSoldQty)) ||
        (p.manualPendingQty !== undefined && p.manualPendingQty !== null &&
          !Number.isFinite(Number(p.manualPendingQty))) ||
        p.manualBaseReadyQty === undefined ||
        p.manualBaseReadyQty === null ||
        !Number.isFinite(Number(p.manualBaseReadyQty))
      ) {
        throw new TypeError(`Plan ${p._id || ""} has incomplete manual sold/pending values.`);
      }

      const currentLines = bottles.map(b => ({
        bottleId: b.bottleId,
        bottleName: b.bottleName,
        readyQty: Math.max(0, Number(b.readyPieces) || 0)
      }));
      const snapshot = Array.isArray(p.manualBaseReadyBreakdown)
        ? p.manualBaseReadyBreakdown
          .filter(line => Number.isFinite(Number(line.readyQty)) && Number(line.readyQty) >= 0)
          .map(line => ({
            bottleId: line.bottleId?._id || line.bottleId || null,
            bottleName: line.bottleName || "",
            readyQty: Number(line.readyQty),
            splitQty: Number(line.splitQty) || 0
          }))
        : [];
      const allocationLines = snapshot.length ? snapshot : currentLines;
      const soldShares = splitManualQtyAcrossBottleLines(Number(p.manualSoldQty), allocationLines, p);
      const pendingShares = p.manualPendingQty === undefined || p.manualPendingQty === null
        ? allocationLines.map(() => 0)
        : splitManualQtyAcrossBottleLines(Number(p.manualPendingQty), allocationLines, p);
      const baselineShares = snapshot.length
        ? snapshot.map(line => line.readyQty)
        : splitManualQtyAcrossBottleLines(Number(p.manualBaseReadyQty), currentLines, p);

      const getBottleIndex = (line, lines) => {
        const lineId = (line.bottleId?._id || line.bottleId)?.toString();
        let index = lines.findIndex(candidate => {
          const candidateId = (candidate.bottleId?._id || candidate.bottleId)?.toString();
          return lineId && candidateId === lineId;
        });
        if (index < 0 && line.bottleName) {
          index = lines.findIndex(candidate => normalizeName(candidate.bottleName) === normalizeName(line.bottleName));
        }
        return index;
      };
      const primaryBottleIndex = getBottleIndex({
        bottleId: p.plainBottleId || p.bottleId,
        bottleName: p.plainBottleName || p.plainBottle || p.bottleName
      }, currentLines);
      const fallbackBottleIndex = primaryBottleIndex >= 0 ? primaryBottleIndex : 0;

      allocationLines.forEach((line, index) => {
        const bottleIndex = getBottleIndex(line, currentLines);
        const targetIndex = bottleIndex >= 0 ? bottleIndex : fallbackBottleIndex;
        manualSoldByBottle[targetIndex] += Number(soldShares[index]) || 0;
        manualPendingByBottle[targetIndex] += Number(pendingShares[index]) || 0;
        if (snapshot.length && bottleIndex >= 0) {
          manualBaseReadyByBottle[targetIndex] += Number(baselineShares[index]) || 0;
        }
      });

      if (!snapshot.length) {
        manualBaseReadyByBottle = baselineShares;
      } else {
        const baselineTotal = manualBaseReadyByBottle.reduce((sum, qty) => sum + qty, 0);
        manualBaseReadyByBottle[fallbackBottleIndex] += Number(p.manualBaseReadyQty) - baselineTotal;
      }
    }

    const primaryBottleId = (p.plainBottleId?._id || p.plainBottleId || p.bottleId?._id || p.bottleId)?.toString();
    const primaryBottleName = p.plainBottleName || p.plainBottle || p.bottleName;
    let unassignedPrimaryBottleIndex = bottles.findIndex(b => {
      const bottleId = (b.bottleId?._id || b.bottleId)?.toString();
      return primaryBottleId && bottleId === primaryBottleId;
    });
    if (unassignedPrimaryBottleIndex < 0 && primaryBottleName) {
      unassignedPrimaryBottleIndex = bottles.findIndex(
        b => normalizeName(b.bottleName) === normalizeName(primaryBottleName)
      );
    }
    if (unassignedPrimaryBottleIndex < 0) unassignedPrimaryBottleIndex = 0;

    let totalSoldPieces = 0;
    let totalPendingPieces = 0;
    const soldBreakdown = [];
    const pendingBreakdown = [];

    for (const b of bottles) {
      const bottleIndex = bottles.indexOf(b);
      const chainIds = chainIdsByPlan.get(p._id?.toString()) || [p._id?.toString()].filter(Boolean);
      const pairedChainIds = pairedChainIdsByPlan.get(p._id?.toString()) || [];
      const bpbMaster = b.bottlePerBox > 0 ? b.bottlePerBox : 0;
      const getChainSoldPieces = (ids) => ids.reduce((total, cid) => {
        const soldData = getSoldStats(
          soldMaps,
          cid,
          b.bottleId,
          b.bottleName,
          bottleIndex === unassignedPrimaryBottleIndex
        );
        const unit = bpbMaster > 0 ? bpbMaster : 1;
        return total + (soldData.pieces > 0 ? soldData.pieces : (soldData.boxes * unit + soldData.loose));
      }, 0);
      const directSoldPieces = getChainSoldPieces(chainIds);
      const pairedSoldPieces = getChainSoldPieces(pairedChainIds);
      const challanSoldPieces = planType === "LacquerPlan"
        ? (pairedSoldPieces > 0 ? pairedSoldPieces : directSoldPieces)
        : (directSoldPieces > 0 ? directSoldPieces : pairedSoldPieces);
      const soldPieces = challanSoldPieces + (useManualValues ? manualSoldByBottle[bottles.indexOf(b)] : 0);

      const soldBoxes = bpbMaster > 0 ? Math.floor(soldPieces / bpbMaster) : 0;
      const soldLoose = bpbMaster > 0 ? (soldPieces % bpbMaster) : soldPieces;

      const pendingPieces = useManualValues
        ? p.manualPendingQty === undefined || p.manualPendingQty === null
          ? Math.max(0, b.readyPieces - (manualSoldByBottle[bottleIndex] + challanSoldPieces))
          : Math.max(0, manualPendingByBottle[bottleIndex] +
            (b.readyPieces - manualBaseReadyByBottle[bottleIndex]) - challanSoldPieces)
        : Math.max(0, b.readyPieces - challanSoldPieces);
      const pendingBoxes = bpbMaster > 0 ? Math.floor(pendingPieces / bpbMaster) : 0;
      const pendingLoose = bpbMaster > 0 ? (pendingPieces % bpbMaster) : pendingPieces;

      totalSoldPieces += soldPieces;
      totalPendingPieces += pendingPieces;

      soldBreakdown.push({
        bottleId: b.bottleId,
        bottleName: b.bottleName,
        bottlePerBox: b.bottlePerBox,
        boxes: soldBoxes,
        loose: soldLoose,
        pieces: soldPieces,
      });

      pendingBreakdown.push({
        bottleId: b.bottleId,
        bottleName: b.bottleName,
        bottlePerBox: b.bottlePerBox,
        boxes: pendingBoxes,
        loose: pendingLoose,
        pieces: pendingPieces,
      });
    }

    p.availablePieces = totalPendingPieces;
    p.availableBreakdown = pendingBreakdown;

    if (useManualValues) {
      p.soldQty = totalSoldPieces;
      p.dispatchPendingQty = totalPendingPieces;
      p.dispatchBalance = totalPendingPieces;
      p.soldBreakdown = soldBreakdown;
      p.pendingBreakdown = pendingBreakdown;
    } else if (totalSoldPieces > 0) {
      p.soldQty = totalSoldPieces;
      p.dispatchPendingQty = totalPendingPieces;
      p.dispatchBalance = totalPendingPieces;
      p.soldBreakdown = soldBreakdown;
      p.pendingBreakdown = pendingBreakdown;
    } else {
      p.soldQty = null;
      p.dispatchPendingQty = null;
      p.dispatchBalance = p.producedQty !== undefined ? Math.max(0, Number(p.producedQty) || 0) : null;
      p.soldBreakdown = null;
      p.pendingBreakdown = null;
    }
  }

  return Array.isArray(plans) ? list : list[0];
}

/**
 * Get ready plan rows for a company to populate the Delivery Challan item picker.
 * LacquerPlan: process C, plus rows with manual or stored Sold/Pending values.
 * PrintingPlan: all rows (plain and non-plain).
 */
async function getReadyPlanRowsForCompany(companyId, excludeChallanId = null) {
  if (!companyId) return [];

  const cid = new mongoose.Types.ObjectId(companyId);
  const LacquerPlan = mongoose.model("LacquerPlan");
  const PrintingPlan = mongoose.model("PrintingPlan");

  const [allLacquerRows, allPrintingRows] = await Promise.all([
    LacquerPlan.find({
      companyId: cid,
      isDeleted: { $ne: true },
      $or: [
        { process: "C" },
        { manualSoldQty: { $exists: true } },
        { manualPendingQty: { $exists: true } },
        { manualBaseReadyQty: { $exists: true } },
        { soldQty: { $gt: 0 } },
        { dispatchPendingQty: { $gt: 0 } }
      ],
    })
      .populate("brandId", "name")
      .populate("variantId", "variantName")
      .sort({ planDate: -1, createdAt: -1 })
      .lean(),
    PrintingPlan.find({
      companyId: cid,
      isDeleted: { $ne: true },
    })
      .populate("brandId", "name")
      .sort({ planDate: -1, createdAt: -1 })
      .lean(),
  ]);

  // Carry rule: exclude source rows that have an active descendant in importedFromId
  const lacquerImportedIds = new Set(allLacquerRows.map((p) => p.importedFromId?.toString()).filter(Boolean));
  const printingImportedIds = new Set(allPrintingRows.map((p) => p.importedFromId?.toString()).filter(Boolean));
  const lacquerRows = allLacquerRows.filter((p) => !lacquerImportedIds.has(p._id.toString()));
  const printingRows = allPrintingRows.filter((p) => !printingImportedIds.has(p._id.toString()));

  await adoptStoredSoldPendingPlans(lacquerRows, "LacquerPlan");
  await adoptStoredSoldPendingPlans(printingRows, "PrintingPlan");
  await attachChallanSoldAndPending(lacquerRows, "LacquerPlan", excludeChallanId);
  await attachChallanSoldAndPending(printingRows, "PrintingPlan", excludeChallanId);

  const readyOptions = [];

  for (const row of lacquerRows) {
    const pendingBottles = (row.availableBreakdown || row.pendingBreakdown || []).filter(
      (b) => b.boxes > 0 || b.loose > 0 || b.pieces > 0
    );
    if (!pendingBottles.length) continue;

    const availQty = pendingBottles.reduce((sum, b) => sum + (b.pieces || 0), 0);
    readyOptions.push({
      planId: row._id,
      planType: "LacquerPlan",
      planDate: row.planDate,
      process: row.process,
      orderQty: row.orderQty,
      brandName: row.brandId?.name || row.brandName || "",
      variantName: row.variantId?.variantName || row.variantName || "",
      coatingShade: row.coatingShade || "",
      printingToBeDone: row.printingToBeDone || "",
      productDescription: [row.bottleName, row.coatingShade].filter(Boolean).join(" - "),
      pendingQty: availQty,
      soldQty: row.soldQty || 0,
      bottles: pendingBottles.map((b) => ({
        bottleId: b.bottleId,
        bottleName: b.bottleName,
        bottlePerBox: b.bottlePerBox,
        availablePieces: b.pieces,
        availBoxes: b.boxes,
        availLoose: b.loose,
      })),
    });
  }

  for (const row of printingRows) {
    const pendingBottles = (row.availableBreakdown || row.pendingBreakdown || []).filter(
      (b) => b.boxes > 0 || b.loose > 0 || b.pieces > 0
    );
    if (!pendingBottles.length) continue;

    const availQty = pendingBottles.reduce((sum, b) => sum + (b.pieces || 0), 0);
    readyOptions.push({
      planId: row._id,
      planType: "PrintingPlan",
      planDate: row.planDate,
      process: row.process || "Printing",
      orderQty: row.orderQty,
      brandName: row.brandId?.name || row.brandName || "",
      variantName: row.variantId?.variantName || row.printingVariant || row.variantName || "",
      coatingShade: row.coatingShade || "",
      printingToBeDone: row.printingToBeDone || "",
      productDescription: [row.bottleName, row.coatingShade, row.printingToBeDone || row.printingVariant].filter(Boolean).join(" - "),
      pendingQty: availQty,
      soldQty: row.soldQty || 0,
      bottles: pendingBottles.map((b) => ({
        bottleId: b.bottleId,
        bottleName: b.bottleName,
        bottlePerBox: b.bottlePerBox,
        availablePieces: b.pieces,
        availBoxes: b.boxes,
        availLoose: b.loose,
      })),
    });
  }

  return readyOptions;
}

/**
 * Validate challan items linked to plan rows.
 * Rejects if requested boxes > available boxes OR requested loose > available loose.
 * Message format: "Only X boxes + Y available for <bottle>"
 */
async function validateChallanPlanLines(items, excludeChallanId = null) {
  if (!Array.isArray(items) || !items.length) return null;

  const planLines = items.filter((it) => it.planId);
  if (!planLines.length) return null;

  const LacquerPlan = mongoose.model("LacquerPlan");
  const PrintingPlan = mongoose.model("PrintingPlan");

  const planIds = planLines.map((it) => it.planId);
  const [lps, pps] = await Promise.all([
    LacquerPlan.find({ _id: { $in: planIds }, isDeleted: { $ne: true } }).lean(),
    PrintingPlan.find({ _id: { $in: planIds }, isDeleted: { $ne: true } }).lean(),
  ]);

  const planMap = new Map();
  lps.forEach((p) => planMap.set(p._id.toString(), { ...p, _type: "LacquerPlan" }));
  pps.forEach((p) => planMap.set(p._id.toString(), { ...p, _type: "PrintingPlan" }));

  // Track within-batch requested boxes and loose
  const batchRequested = new Map();

  for (const it of planLines) {
    const pIdStr = it.planId.toString();
    const plan = planMap.get(pIdStr);
    if (!plan) {
      return `Linked plan row ${pIdStr} was not found or is deleted.`;
    }

    if (
      plan._type === "LacquerPlan" &&
      String(plan.process || "").trim().toUpperCase() !== "C" &&
      !hasManualSoldPendingFields(plan)
    ) {
      return `Delivery Challans can only dispatch finished goods from Lacquer Plan process C rows.`;
    }

    // Determine bottle master & ready breakdown
    const [attachedPlan] = await attachChallanSoldAndPending([plan], plan._type, excludeChallanId);
    const bottles = attachedPlan.availableBreakdown || attachedPlan.pendingBreakdown || [];

    if (Array.isArray(it.bottleLines) && it.bottleLines.length > 0) {
      for (const bl of it.bottleLines) {
        const blBoxes = Number(bl.boxes) || 0;
        const blLoose = Number(bl.loose) || 0;
        if (blBoxes === 0 && blLoose === 0 && (Number(bl.qty) || 0) === 0) continue;

        const blIdStr = bl.bottleId ? bl.bottleId.toString() : "";
        const blNameStr = normalizeName(bl.bottleName);
        const matchedBottle = bottles.find(
          (b) => (blIdStr && b.bottleId && b.bottleId.toString() === blIdStr) ||
                 (blNameStr && normalizeName(b.bottleName) === blNameStr)
        ) || (bottles.length === 1 ? bottles[0] : null);

        if (!matchedBottle) {
          return `Bottle ${bl.bottleName || ""} does not belong to the selected plan row.`;
        }

        const batchKey = `${pIdStr}::${matchedBottle.bottleId || matchedBottle.bottleName}`;
        const priorBatch = batchRequested.get(batchKey) || { boxes: 0, loose: 0 };
        const availBoxes = Math.max(0, (matchedBottle.boxes || 0) - priorBatch.boxes);
        const availLoose = Math.max(0, (matchedBottle.loose || 0) - priorBatch.loose);

        if (blBoxes > availBoxes || blLoose > availLoose) {
          return `Only ${availBoxes} boxes + ${availLoose} available for ${matchedBottle.bottleName}`;
        }

        batchRequested.set(batchKey, {
          boxes: priorBatch.boxes + blBoxes,
          loose: priorBatch.loose + blLoose,
        });
      }
      continue;
    }

    const bIdStr = it.bottleId ? it.bottleId.toString() : "";
    const bNameStr = normalizeName(it.bottleName || it.title);

    let matchedBottle = bottles.find(
      (b) => (bIdStr && b.bottleId && b.bottleId.toString() === bIdStr) ||
             (bNameStr && normalizeName(b.bottleName) === bNameStr)
    );

    if (!matchedBottle && bottles.length === 1) {
      matchedBottle = bottles[0];
    }

    if (!matchedBottle) {
      return `Bottle ${it.bottleName || it.title || ""} does not belong to the selected plan row.`;
    }

    const bpb = matchedBottle.bottlePerBox > 0 ? matchedBottle.bottlePerBox : (Number(it.unit) || 1);
    const batchKey = `${pIdStr}::${matchedBottle.bottleId || matchedBottle.bottleName}`;
    const priorBatch = batchRequested.get(batchKey) || { boxes: 0, loose: 0 };

    const availBoxes = Math.max(0, (matchedBottle.boxes || 0) - priorBatch.boxes);
    const availLoose = Math.max(0, (matchedBottle.loose || 0) - priorBatch.loose);

    const parsed = getItemBoxesAndLoose(it, bpb);
    const requestedBoxes = parsed.boxes;
    const requestedLoose = parsed.loose;

    if (requestedBoxes > availBoxes || requestedLoose > availLoose) {
      return `Only ${availBoxes} boxes + ${availLoose} available for ${matchedBottle.bottleName}`;
    }

    batchRequested.set(batchKey, {
      boxes: priorBatch.boxes + requestedBoxes,
      loose: priorBatch.loose + requestedLoose,
    });
  }

  return null;
}

/**
 * Check that coating or printing quantity is not being reduced below already sold quantity.
 */
async function checkPlanQuantityNotBelowSold(planId, planType, proposedBottleQuantities) {
  if (!planId) return null;
  const soldMaps = await getActiveChallanItemsForPlans([planId]);
  const planStats = soldMaps.byPlan.get(planId.toString()) || { pieces: 0, boxes: 0, loose: 0 };
  const totalSold = planStats.pieces;
  if (totalSold <= 0) return null;

  // proposedBottleQuantities: array of { bottleId, bottleName, qty } or single total
  if (Array.isArray(proposedBottleQuantities)) {
    for (const [index, b] of proposedBottleQuantities.entries()) {
      const bSold = getSoldPieces(soldMaps, planId, b.bottleId, b.bottleName, index === 0);
      if (bSold > 0 && Number(b.qty) < bSold) {
        return `Cannot reduce ${planType === "LacquerPlan" ? "coated" : "printed"} quantity below already sold quantity (${bSold} pcs sold for ${b.bottleName})`;
      }
    }
  } else if (typeof proposedBottleQuantities === "number") {
    if (proposedBottleQuantities < totalSold) {
      return `Cannot reduce ${planType === "LacquerPlan" ? "coated" : "printed"} quantity below already sold quantity (${totalSold} pcs sold)`;
    }
  }

  return null;
}

/**
 * Check if a plan row can be safely deleted (fails if active challans are linked).
 */
async function canDeletePlanRow(planId) {
  if (!planId) return { canDelete: true };
  const soldMaps = await getActiveChallanItemsForPlans([planId]);
  const planStats = soldMaps.byPlan.get(planId.toString()) || { pieces: 0, boxes: 0, loose: 0 };
  if (planStats.pieces > 0) {
    return {
      canDelete: false,
      soldPieces: planStats.pieces,
      message: `Cannot delete plan row: Delivery Challan(s) are linked to this row (${planStats.pieces} pcs already sold).`,
    };
  }
  return { canDelete: true };
}

/**
 * Check if a plan row is fully completed (total sold >= orderQty).
 * Rejected bottles are never counted.
 */
function isPlanRowFullySold(plan) {
  if (!plan) return false;
  const order = Number(plan.orderQty) || 0;
  const sold = Number(plan.soldQty) || 0;
  return order > 0 && sold >= order;
}

/**
 * NEW BUSINESS RULE: Decide if a plan row should be carried to the next day.
 * 
 * A row is DROPPED only when both conditions are true:
 * 1. Sold = Order (exactly)
 * 2. Nothing produced is left unsold: ready - sold = 0
 * 
 * A row is CARRIED in all other cases:
 * - Sold < Order (incomplete)
 * - Sold > Order (over-satisfied)
 * - Sold = Order but ready > sold (inventory remains)
 * - Ready = Order but sold = 0 (not yet sold)
 * 
 * C+P / C+F PAIRING RULE: If Lacquer and Printing rows are linked, they travel together.
 * Both are carried if either would be carried. Both are dropped only if both are closed.
 * 
 * @param {Object} plan - Plan row with orderQty, soldQty, producedQty (or coatingCompletedQty for Lacquer)
 * @param {string} planType - 'PrintingPlan' or 'LacquerPlan'
 * @returns {Object} { carry: boolean, reason: string, orderQty, readyQty, soldQty }
 */
function evaluateCarryDecision(plan, planType = 'PrintingPlan') {
  if (!plan) return { carry: false, reason: 'No plan', orderQty: 0, readyQty: 0, soldQty: 0 };
  
  const orderQty = Number(plan.orderQty) || 0;
  const soldQty = Number(plan.soldQty) || 0;
  
  // Determine ready quantity based on plan type
  let readyQty = 0;
  if (planType === 'LacquerPlan') {
    // For Lacquer: ready = coating completed (no rejection subtraction in this rule)
    readyQty = Number(plan.coatingCompletedQty !== undefined && plan.coatingCompletedQty !== null 
      ? plan.coatingCompletedQty 
      : plan.coatedQty) || 0;
  } else {
    // For Printing: ready = printed quantity
    readyQty = Number(plan.producedQty !== undefined && plan.producedQty !== null 
      ? plan.producedQty 
      : plan.printedQty) || 0;
  }
  
  // Drop condition: sold = order AND nothing left unsold
  const isClosed = (soldQty === orderQty && (readyQty - soldQty) === 0);
  
  if (isClosed) {
    return {
      carry: false,
      reason: `Closed: sold=${soldQty} = order=${orderQty}, ready=${readyQty}`,
      orderQty,
      readyQty,
      soldQty
    };
  }
  
  // All other cases: carry
  let reason = '';
  if (soldQty < orderQty) {
    reason = `Incomplete: sold=${soldQty} < order=${orderQty}`;
  } else if (soldQty > orderQty) {
    reason = `Over-sold: sold=${soldQty} > order=${orderQty}`;
  } else if (readyQty > soldQty) {
    reason = `Inventory remains: ready=${readyQty} > sold=${soldQty} (order=${orderQty})`;
  } else if (readyQty > 0 && soldQty === 0) {
    reason = `Not yet sold: ready=${readyQty}, sold=${soldQty}`;
  } else {
    reason = `Other: ready=${readyQty}, sold=${soldQty}, order=${orderQty}`;
  }
  
  return {
    carry: true,
    reason,
    orderQty,
    readyQty,
    soldQty
  };
}

/**
 * Shared carry decision for previous-plan imports.
 * NEW RULE: A row is dropped only when both sold = order AND nothing left unsold.
 * Connected rows (C+P, C+F) travel together: if either is carried, both are carried.
 * 
 * This version respects that if Lacquer is carried, its linked Printing must also be carried.
 */
function isPreviousImportPrintingCarryable(plan) {
  if (!plan) return false;
  const decision = evaluateCarryDecision(plan, 'PrintingPlan');
  return decision.carry;
}

/**
 * Legacy wrapper - kept for backward compatibility.
 * Routes carry decision through the linked array.
 */
function isPreviousImportLacquerCarryable(lacquerPlan, linkedPrintingPlans = []) {
  if (!lacquerPlan) return false;
  // Use first linked Printing if exists
  const linkedPrinting = Array.isArray(linkedPrintingPlans) && linkedPrintingPlans.length > 0 
    ? linkedPrintingPlans[0] 
    : null;
  return isPreviousImportLacquerCarryableWithPair(lacquerPlan, linkedPrinting);
}

/**
 * Legacy wrapper - kept for backward compatibility.
 */
function isPreviousImportPrintingCarryable(plan) {
  if (!plan) return false;
  return isPreviousImportPrintingCarryableWithPair(plan, null);
}

/**
 * Decide if a Printing Plan row and its optional Lacquer pair should be carried together.
 * When paired, sold is taken from the Printing row (challans attach there).
 * Both are closed only when: Printing sold = Printing order AND printed - sold ≤ 0 AND Lacquer coated - sold ≤ 0
 * Both are dropped together only if closed. Otherwise both are carried.
 */
function isPreviousImportPrintingCarryableWithPair(printingPlan, linkedLacquerPlan = null) {
  if (!printingPlan) return false;
  
  const printingOrder = Number(printingPlan.orderQty) || 0;
  const printingSold = Number(printingPlan.soldQty) || 0;
  const printingReady = Number(printingPlan.producedQty !== undefined && printingPlan.producedQty !== null 
    ? printingPlan.producedQty 
    : printingPlan.printedQty) || 0;
  
  // If not paired, use Printing's own logic
  if (!linkedLacquerPlan) {
    const printingClosed = (printingSold === printingOrder) && ((printingReady - printingSold) <= 0);
    return !printingClosed;
  }
  
  // For a pair: both closed only when ALL are true:
  // 1. Printing sold = Printing order
  // 2. Printing printed - sold ≤ 0
  // 3. Lacquer coated - sold ≤ 0
  // (using Printing's sold for both)
  
  const lacquerReady = Number(linkedLacquerPlan.coatingCompletedQty !== undefined && linkedLacquerPlan.coatingCompletedQty !== null 
    ? linkedLacquerPlan.coatingCompletedQty 
    : linkedLacquerPlan.coatedQty) || 0;
  
  const pairClosed = (printingSold === printingOrder) && 
                     ((printingReady - printingSold) <= 0) && 
                     ((lacquerReady - printingSold) <= 0);
  
  return !pairClosed;
}

/**
 * Decide if a Lacquer Plan row and its optional Printing pair should be carried together.
 * When paired, sold is taken from the Printing row (challans attach there).
 * Both are closed only when: Printing sold = Printing order AND printed - sold ≤ 0 AND Lacquer coated - sold ≤ 0
 * Both are dropped together only if closed. Otherwise both are carried.
 * If Lacquer is C-only (no pair), dropped when: sold = order AND coated - sold ≤ 0
 */
function isPreviousImportLacquerCarryableWithPair(lacquerPlan, linkedPrintingPlan = null) {
  if (!lacquerPlan) return false;
  
  // If not paired (C-only Lacquer), use Lacquer's own logic
  if (!linkedPrintingPlan) {
    const lacquerOrder = Number(lacquerPlan.orderQty) || 0;
    const lacquerSold = Number(lacquerPlan.soldQty) || 0;
    const lacquerReady = Number(lacquerPlan.coatingCompletedQty !== undefined && lacquerPlan.coatingCompletedQty !== null 
      ? lacquerPlan.coatingCompletedQty 
      : lacquerPlan.coatedQty) || 0;
    
    const lacquerClosed = (lacquerSold === lacquerOrder) && ((lacquerReady - lacquerSold) <= 0);
    return !lacquerClosed;
  }
  
  // For a pair: both closed only when ALL are true:
  // 1. Printing sold = Printing order
  // 2. Printing printed - sold ≤ 0
  // 3. Lacquer coated - sold ≤ 0
  // (using Printing's sold for both)
  
  const printingOrder = Number(linkedPrintingPlan.orderQty) || 0;
  const printingSold = Number(linkedPrintingPlan.soldQty) || 0;
  const printingReady = Number(linkedPrintingPlan.producedQty !== undefined && linkedPrintingPlan.producedQty !== null 
    ? linkedPrintingPlan.producedQty 
    : linkedPrintingPlan.printedQty) || 0;
  
  const lacquerReady = Number(lacquerPlan.coatingCompletedQty !== undefined && lacquerPlan.coatingCompletedQty !== null 
    ? lacquerPlan.coatingCompletedQty 
    : lacquerPlan.coatedQty) || 0;
  
  const pairClosed = (printingSold === printingOrder) && 
                     ((printingReady - printingSold) <= 0) && 
                     ((lacquerReady - printingSold) <= 0);
  
  return !pairClosed;
}

/**
 * Get available quantity for a challan line with plain bottle and variant.
 * Sums ready - sold across company plan rows (Lacquer Process C, Printing Plan)
 * applying:
 * - date rule: planDate <= challanDate
 * - carry rule: excluding rows with active imported descendants
 * - exact variant matching:
 *   - Printing variant (with print / text color): matches PrintingPlan only
 *   - Plain coating variant (no print / no text color): matches LacquerPlan Process C only
 */
async function getAvailableQuantityForChallanLine({
  companyId,
  plainBottleId,
  bottleName,
  variantId,
  description,
  excludeChallanId = null,
  challanDate = null,
  planId = null,
  planType = null,
}) {
  if (!companyId) return null;

  const { resolveBottlePerBoxDoc } = require("./stockRecompute");
  const PrintingPlan = mongoose.model("PrintingPlan");
  const LacquerPlan = mongoose.model("LacquerPlan");
  const Variant = mongoose.model("Variant");

  const bottleDoc = await resolveBottlePerBoxDoc(plainBottleId || bottleName);
  const resolvedBottleName = bottleDoc?.plainBottleName || bottleDoc?.bottleName || bottleName || "";
  const resolvedBottleId = bottleDoc?._id || plainBottleId || null;
  const bpb = Number(bottleDoc?.bottlePerBox) > 0 ? Number(bottleDoc.bottlePerBox) : 1;

  let variantDoc = null;
  if (variantId && mongoose.Types.ObjectId.isValid(variantId)) {
    variantDoc = await Variant.findById(variantId).lean();
  }

  let shade = variantDoc?.coatingShade || "";
  let vName = variantDoc?.variantName || "";
  let textColor = (variantDoc?.detectedTextColor && !["Not Detected", "Analysis Failed", "Detection Failed"].includes(variantDoc.detectedTextColor))
    ? variantDoc.detectedTextColor
    : (variantDoc?.textColor || "");

  if (!shade && description) {
    const parts = String(description).split("-");
    if (parts.length >= 1) shade = parts[0].trim();
    if (parts.length >= 2) vName = parts[1].trim();
    if (parts.length >= 3) textColor = parts[2].trim();
  }

  // Check if line is completely unvarianted
  if (!variantId && (!description || !description.trim() || /^plain(\s+bottle)?$/i.test(description.trim()))) {
    return {
      availablePieces: null,
      availableBoxes: null,
      availableLoose: null,
      noVariant: true,
      bottleName: resolvedBottleName,
      bottlePerBox: bpb,
    };
  }

  const cId = new mongoose.Types.ObjectId(companyId);

  const [printingCandidates, lacquerCandidates] = await Promise.all([
    PrintingPlan.find({ companyId: cId, isDeleted: { $ne: true } }).sort({ planDate: 1, createdAt: 1 }).lean(),
    LacquerPlan.find({ companyId: cId, isDeleted: { $ne: true }, process: "C" }).sort({ planDate: 1, createdAt: 1 }).lean(),
  ]);

  // Carry rule: exclude rows that have an active descendant in importedFromId
  const printingImportedIds = new Set(printingCandidates.map((p) => p.importedFromId?.toString()).filter(Boolean));
  const lacquerImportedIds = new Set(lacquerCandidates.map((p) => p.importedFromId?.toString()).filter(Boolean));

  let activePrinting = printingCandidates.filter((p) => !printingImportedIds.has(p._id.toString()));
  let activeLacquer = lacquerCandidates.filter((p) => !lacquerImportedIds.has(p._id.toString()));

  // Challan Date Rule (Condition g): A challan dated before a plan row's date must not use that row's ready quantity
  if (challanDate) {
    const challanDateLimit = toDateEndOfDay(challanDate);
    activePrinting = activePrinting.filter((p) => toDateMidnight(p.planDate) <= challanDateLimit);
    activeLacquer = activeLacquer.filter((p) => toDateMidnight(p.planDate) <= challanDateLimit);
  }

  const normalizeShade = (s) => normalizeNameForMatching(s).replace(/^[-_]+|[-_]+$/g, "");
  const shadeNorm = normalizeShade(shade);
  const vNameNorm = normalizeNameForMatching(vName);
  const textNorm = normalizeNameForMatching(textColor);
  const bNameNorm = normalizeNameForMatching(resolvedBottleName);

  const bottleMatches = (row) => {
    if (normalizeNameForMatching(row.bottleName) === bNameNorm) return true;
    if (Array.isArray(row.bottleSplits) && row.bottleSplits.some((s) => {
      const sBid = (s.bottleId?._id || s.bottleId)?.toString();
      if (resolvedBottleId && sBid && sBid === resolvedBottleId.toString()) return true;
      return normalizeNameForMatching(s.bottleName) === bNameNorm;
    })) return true;
    return false;
  };

  // Determine whether this is a Printing or Lacquer variant by trying to match against both types
  // This handles Excel-imported Printing rows that may have no variantId

  let matchedPrinting = [];
  let matchedLacquer = [];

  // Try matching against Printing rows: bottle + shade + printing variant name + text color
  matchedPrinting = activePrinting.filter((p) => {
    if (!bottleMatches(p)) return false;
    if (shadeNorm && normalizeShade(p.coatingShade) !== shadeNorm) return false;
    // For Printing: match printingVariant or printingToBeDone (the variant name from form)
    if (vNameNorm) {
      const pVar = normalizeNameForMatching(p.printingToBeDone || p.printingVariant);
      if (pVar !== vNameNorm) return false;
    }
    // For Printing: match text color if provided
    if (textNorm) {
      const pColor = normalizeNameForMatching(p.textColor);
      if (pColor !== textNorm) return false;
    }
    return true;
  });

  // Try matching against Lacquer rows: bottle + shade + variant (by ID or name)
  matchedLacquer = activeLacquer.filter((p) => {
    if (!bottleMatches(p)) return false;
    if (shadeNorm && normalizeShade(p.coatingShade) !== shadeNorm) return false;
    // For Lacquer: match by variant ID first
    if (variantId && variantDoc) {
      const pVariantId = (p.variantId?._id || p.variantId)?.toString();
      const reqVariantId = (variantId._id || variantId)?.toString();
      if (pVariantId && reqVariantId) {
        return pVariantId === reqVariantId;
      }
    }
    // For Lacquer: also try by populated variant name if ID didn't match
    if (vNameNorm && p.variantName) {
      return normalizeNameForMatching(p.variantName) === vNameNorm;
    }
    // If no variant specified, Lacquer row still matches by bottle and shade
    if (!variantId && !vNameNorm) {
      return true;
    }
    return false;
  });

  // Determine type: explicit planType/planId takes precedence, then data-driven matching
  let isPrintingVariant = matchedPrinting.length > 0;
  
  if (planType) {
    isPrintingVariant = planType === "PrintingPlan";
    if (isPrintingVariant) {
      matchedLacquer = [];
    } else {
      matchedPrinting = [];
    }
  } else if (planId && mongoose.Types.ObjectId.isValid(planId)) {
    const pIdStr = planId.toString();
    const printingPlan = activePrinting.find((p) => p._id.toString() === pIdStr);
    const lacquerPlan = activeLacquer.find((p) => p._id.toString() === pIdStr);
    if (printingPlan) {
      isPrintingVariant = true;
      matchedLacquer = [];
    } else if (lacquerPlan) {
      isPrintingVariant = false;
      matchedPrinting = [];
    }
  } else {
    // Data-driven: if only Lacquer matched, use it; otherwise prefer Printing
    if (matchedLacquer.length > 0 && matchedPrinting.length === 0) {
      isPrintingVariant = false;
    } else if (matchedPrinting.length > 0) {
      isPrintingVariant = true;
      matchedLacquer = [];
    }
  }

  await attachChallanSoldAndPending(matchedPrinting, "PrintingPlan", excludeChallanId);
  await attachChallanSoldAndPending(matchedLacquer, "LacquerPlan", excludeChallanId);

  let totalAvailableBoxes = 0;
  let totalAvailableLoose = 0;
  let totalAvailablePieces = 0;
  const matchingPlans = [];
  const bottleLinesMap = new Map();
  let hasConnectedPrintingPlan = false;

  const combinedRows = [
    ...matchedPrinting.map((r) => ({ ...r, _type: "PrintingPlan" })),
    ...matchedLacquer.map((r) => ({ ...r, _type: "LacquerPlan" })),
  ];

  for (const row of combinedRows) {
    const bottles = row.availableBreakdown || row.pendingBreakdown || [];
    for (const b of bottles) {
      const bBoxes = Number(b?.boxes) || 0;
      const bLoose = Number(b?.loose) || 0;
      const bBpb = Number(b?.bottlePerBox) > 0 ? Number(b.bottlePerBox) : bpb;
      const bPieces = Number(b?.pieces) || (bBoxes * bBpb + bLoose);
      if (bBoxes <= 0 && bLoose <= 0 && bPieces <= 0) continue;
      if (row._type === "PrintingPlan" && Array.isArray(row.bottleSplits) && row.bottleSplits.length > 1) {
        hasConnectedPrintingPlan = true;
      }
      const bKey = b.bottleId ? `id:${b.bottleId.toString()}` : `name:${normalizeName(b.bottleName)}`;
      const existing = bottleLinesMap.get(bKey) || {
        bottleId: b.bottleId || null,
        bottleName: b.bottleName || resolvedBottleName,
        bottlePerBox: bBpb,
        availableBoxes: 0,
        availableLoose: 0,
        availablePieces: 0,
        matchingPlans: [],
      };
      existing.availableBoxes += bBoxes;
      existing.availableLoose += bLoose;
      existing.availablePieces += bPieces;
      existing.matchingPlans.push({
        planId: row._id,
        planType: row._type,
        planDate: row.planDate,
        bottleId: b.bottleId || null,
        bottleName: b.bottleName || resolvedBottleName,
        bottlePerBox: bBpb,
        availBoxes: bBoxes,
        availLoose: bLoose,
        availablePieces: bPieces,
      });
      bottleLinesMap.set(bKey, existing);
    }

    let bEntry = bottles.find((b) => {
      const bId = (b.bottleId?._id || b.bottleId)?.toString();
      if (resolvedBottleId && bId && bId === resolvedBottleId.toString()) return true;
      return normalizeName(b.bottleName) === bNameNorm;
    });
    if (!bEntry && bottles.length === 1) bEntry = bottles[0];

    const rowBoxes = Number(bEntry?.boxes) || 0;
    const rowLoose = Number(bEntry?.loose) || 0;
    const rowPieces = Number(bEntry?.pieces) || (rowBoxes * bpb + rowLoose);

    if (rowBoxes > 0 || rowLoose > 0 || rowPieces > 0) {
      totalAvailableBoxes += rowBoxes;
      totalAvailableLoose += rowLoose;
      totalAvailablePieces += rowPieces;

      matchingPlans.push({
        planId: row._id,
        planType: row._type,
        planDate: row.planDate,
        bottleId: bEntry?.bottleId || resolvedBottleId,
        bottleName: bEntry?.bottleName || resolvedBottleName,
        bottlePerBox: bEntry?.bottlePerBox || bpb,
        availBoxes: rowBoxes,
        availLoose: rowLoose,
        availablePieces: rowPieces,
      });
    }
  }

  const singleBottleLine = !hasConnectedPrintingPlan && bottleLinesMap.size === 1
    ? Array.from(bottleLinesMap.values())[0]
    : null;
  const availableBpb = Number(singleBottleLine?.bottlePerBox) > 0
    ? Number(singleBottleLine.bottlePerBox)
    : bpb;

  if (availableBpb > 0 && totalAvailableLoose >= availableBpb) {
    const extraBoxes = Math.floor(totalAvailableLoose / availableBpb);
    totalAvailableBoxes += extraBoxes;
    totalAvailableLoose = totalAvailableLoose % availableBpb;
    totalAvailablePieces = totalAvailableBoxes * availableBpb + totalAvailableLoose;
  }

  const bottleLines = Array.from(bottleLinesMap.values()).map((bl) => {
    const blBpb = Number(bl.bottlePerBox) || 1;
    let boxes = bl.availableBoxes;
    let loose = bl.availableLoose;
    let pieces = bl.availablePieces;
    if (blBpb > 0 && loose >= blBpb) {
      boxes += Math.floor(loose / blBpb);
      loose = loose % blBpb;
      pieces = boxes * blBpb + loose;
    }
    return { ...bl, availableBoxes: boxes, availableLoose: loose, availablePieces: pieces };
  });

  if (bottleLines.length > 1) {
    totalAvailableBoxes = bottleLines.reduce((s, bl) => s + (Number(bl.availableBoxes) || 0), 0);
    totalAvailableLoose = bottleLines.reduce((s, bl) => s + (Number(bl.availableLoose) || 0), 0);
    totalAvailablePieces = bottleLines.reduce((s, bl) => s + (Number(bl.availablePieces) || 0), 0);
  }

  return {
    availablePieces: totalAvailablePieces,
    availableBoxes: totalAvailableBoxes,
    availableLoose: totalAvailableLoose,
    bottlePerBox: availableBpb,
    bottleName: resolvedBottleName,
    bottleId: resolvedBottleId,
    matchingPlans,
    bottleLines,
  };
}

/**
 * For challan items that have a plain bottle and variant but no planId,
 * validate available quantity against matching plan rows and link them (oldest plan date first).
 * Rejects if requested boxes > available boxes OR requested loose > available loose.
 */
async function linkChallanItemsToPlans(items, companyId, excludeChallanId = null, challanDate = null) {
  if (!Array.isArray(items) || !items.length || !companyId) {
    return { items: items || [], linkedPlanIds: [] };
  }

  const batchRequested = new Map();
  const linkedItems = [];
  const linkedPlanIds = [];

  for (const item of items) {
    // If already linked to a plan, keep it
    if (item.planId) {
      linkedItems.push(item);
      linkedPlanIds.push(item.planId);
      continue;
    }

    const bottle = item.plainBottleId || item.bottleId || item.bottleName || item.title;
    const isUnvarianted = !item.variantId && (!item.description || !item.description.trim() || /^plain(\s+bottle)?$/i.test(item.description.trim()));

    if (!bottle || isUnvarianted) {
      // Unvarianted line: keep today's behavior
      linkedItems.push(item);
      continue;
    }

    const availInfo = await getAvailableQuantityForChallanLine({
      companyId,
      plainBottleId: item.plainBottleId || item.bottleId,
      bottleName: item.bottleName || item.title,
      variantId: item.variantId,
      description: item.description,
      excludeChallanId,
      challanDate: challanDate || item.challanDate,
      planId: item.planId,
      planType: item.planType,
    });

    if (!availInfo || availInfo.noVariant) {
      linkedItems.push(item);
      continue;
    }

    if (Array.isArray(item.bottleLines) && item.bottleLines.length > 0) {
      const availLines = Array.isArray(availInfo.bottleLines) && availInfo.bottleLines.length > 0
        ? availInfo.bottleLines
        : [{
          bottleId: availInfo.bottleId,
          bottleName: availInfo.bottleName,
          bottlePerBox: availInfo.bottlePerBox,
          availableBoxes: availInfo.availableBoxes,
          availableLoose: availInfo.availableLoose,
          availablePieces: availInfo.availablePieces,
          matchingPlans: availInfo.matchingPlans,
        }];
      let firstPlan = null;
      for (const bl of item.bottleLines) {
        const blBoxes = Number(bl.boxes) || 0;
        const blLoose = Number(bl.loose) || 0;
        const blIdStr = bl.bottleId ? bl.bottleId.toString() : "";
        const blNameStr = normalizeName(bl.bottleName);
        const matchedAvail = availLines.find(
          (al) => (blIdStr && al.bottleId && al.bottleId.toString() === blIdStr) ||
                 (blNameStr && normalizeName(al.bottleName) === blNameStr)
        );
        if (!matchedAvail) {
          if (blBoxes > 0 || blLoose > 0) {
            const err = new Error(`Bottle ${bl.bottleName || ""} has no available ready stock.`);
            err.statusCode = 400;
            throw err;
          }
          continue;
        }
        const bKey = `${companyId}::${matchedAvail.bottleId || matchedAvail.bottleName}::${item.variantId || item.description}`;
        const priorB = batchRequested.get(bKey) || { boxes: 0, loose: 0 };
        const remBoxes = Math.max(0, matchedAvail.availableBoxes - priorB.boxes);
        const remLoose = Math.max(0, matchedAvail.availableLoose - priorB.loose);
        if (blBoxes > remBoxes || blLoose > remLoose) {
          const err = new Error(`Only ${remBoxes} boxes + ${remLoose} available for ${matchedAvail.bottleName}`);
          err.statusCode = 400;
          throw err;
        }
        batchRequested.set(bKey, { boxes: priorB.boxes + blBoxes, loose: priorB.loose + blLoose });
        if (!firstPlan && matchedAvail.matchingPlans?.length > 0) {
          firstPlan = matchedAvail.matchingPlans[0];
        }
      }
      if (firstPlan) {
        item.planId = firstPlan.planId;
        item.planType = firstPlan.planType;
        linkedPlanIds.push(item.planId);
      }
      linkedItems.push(item);
      continue;
    }

    const bpb = availInfo.bottlePerBox || Number(item.unit) || 1;
    const parsed = getItemBoxesAndLoose(item, bpb);
    const requestedBoxes = parsed.boxes;
    const requestedLoose = parsed.loose;
    const requestedPieces = parsed.total;

    const batchKey = `${companyId}::${availInfo.bottleId || availInfo.bottleName}::${item.variantId || item.description}`;
    const priorBatch = batchRequested.get(batchKey) || { boxes: 0, loose: 0 };
    const remainingAvailBoxes = Math.max(0, availInfo.availableBoxes - priorBatch.boxes);
    const remainingAvailLoose = Math.max(0, availInfo.availableLoose - priorBatch.loose);

    // Limit check by boxes AND by loose (Conditions d, e, l)
    if (requestedBoxes > remainingAvailBoxes || requestedLoose > remainingAvailLoose) {
      const err = new Error(`Only ${remainingAvailBoxes} boxes + ${remainingAvailLoose} available for ${availInfo.bottleName}`);
      err.statusCode = 400;
      throw err;
    }

    batchRequested.set(batchKey, {
      boxes: priorBatch.boxes + requestedBoxes,
      loose: priorBatch.loose + requestedLoose,
    });

    // Link across matching plans (oldest first)
    let remainingBoxesToLink = requestedBoxes;
    let remainingLooseToLink = requestedLoose;
    const plansWithStock = (availInfo.matchingPlans || []).filter((p) => p.availBoxes > 0 || p.availLoose > 0);

    if (plansWithStock.length === 0 || (remainingBoxesToLink === 0 && remainingLooseToLink === 0)) {
      if (plansWithStock.length > 0) {
        item.planId = plansWithStock[0].planId;
        item.planType = plansWithStock[0].planType;
        item.bottleId = availInfo.bottleId;
        item.bottleName = availInfo.bottleName;
        linkedPlanIds.push(item.planId);
      }
      linkedItems.push(item);
      continue;
    }

    for (let pIdx = 0; pIdx < plansWithStock.length; pIdx++) {
      if (remainingBoxesToLink <= 0 && remainingLooseToLink <= 0) break;
      const plan = plansWithStock[pIdx];
      const allocBoxes = Math.min(remainingBoxesToLink, plan.availBoxes);
      const allocLoose = Math.min(remainingLooseToLink, plan.availLoose);
      const planBpb = plan.bottlePerBox || bpb;
      const allocPieces = allocBoxes * planBpb + allocLoose;

      linkedPlanIds.push(plan.planId);

      const boxFormat = allocLoose ? `${allocBoxes}+(1*${allocLoose})` : `${allocBoxes}`;
      const allocBoxCount = allocBoxes + (allocLoose > 0 ? 1 : 0);

      if (pIdx === 0 && allocBoxes === requestedBoxes && allocLoose === requestedLoose) {
        // Entire quantity fits in this single plan row
        item.planId = plan.planId;
        item.planType = plan.planType;
        item.bottleId = plan.bottleId || availInfo.bottleId;
        item.bottleName = plan.bottleName || availInfo.bottleName;
        item.boxes = allocBoxes;
        item.loose = allocLoose;
        item.boxCount = allocBoxCount;
        item.unit = planBpb;
        item.total = allocPieces;
        item.box = item.box || boxFormat;
        linkedItems.push(item);
      } else {
        // Split line across this plan row
        const splitItem = {
          ...item,
          planId: plan.planId,
          planType: plan.planType,
          bottleId: plan.bottleId || availInfo.bottleId,
          bottleName: plan.bottleName || availInfo.bottleName,
          boxes: allocBoxes,
          loose: allocLoose,
          boxCount: allocBoxCount,
          unit: planBpb,
          total: allocPieces,
          box: boxFormat,
        };
        linkedItems.push(splitItem);
      }

      plan.availBoxes -= allocBoxes;
      plan.availLoose -= allocLoose;
      remainingBoxesToLink -= allocBoxes;
      remainingLooseToLink -= allocLoose;
    }
  }

  return { items: linkedItems, linkedPlanIds };
}

/**
 * Update and persist sold/pending quantities to plan rows in the database.
 * This stores the calculated values so they are available without re-calculation.
 * Called after challan/dispatch create/edit/delete operations.
 */
async function updatePlanSoldAndPending(planIds, planType = "PrintingPlan", updatePairedPlans = true) {
  if (!planIds || !planIds.length) return;

  const validIds = planIds
    .map((id) => (id?._id || id)?.toString())
    .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));

  if (!validIds.length) return;

  const ModelName = planType === "LacquerPlan" ? "LacquerPlan" : "PrintingPlan";
  const PlanModel = mongoose.model(ModelName);

  // Fetch the plan rows
  const plans = await PlanModel.find({ _id: { $in: validIds }, isDeleted: { $ne: true } }).lean();

  // Compute sold and pending for each plan
  await attachChallanSoldAndPending(plans, planType, null, null, { includeManual: false });

  // Persist the values back to database
  for (const plan of plans) {
    const updateData = {
      soldQty: plan.soldQty || 0,
      dispatchPendingQty: plan.dispatchPendingQty !== null && plan.dispatchPendingQty !== undefined ? plan.dispatchPendingQty : 0,
      soldBreakdown: plan.soldBreakdown || [],
      pendingBreakdown: plan.pendingBreakdown || [],
      availableBreakdown: plan.availableBreakdown || plan.pendingBreakdown || [],
    };

    await PlanModel.updateOne({ _id: plan._id }, { $set: updateData });
  }

  if (!updatePairedPlans) return;

  let pairedPlanIds = [];
  let pairedPlanType;
  if (planType === "LacquerPlan") {
    const PrintingPlan = mongoose.model("PrintingPlan");
    const pairedPlans = await PrintingPlan.find({
      lacquerPlanId: { $in: validIds },
      isDeleted: { $ne: true },
    }).select("_id").lean();
    pairedPlanIds = pairedPlans.map((plan) => plan._id);
    pairedPlanType = "PrintingPlan";
  } else {
    const LacquerPlan = mongoose.model("LacquerPlan");
    const pairedIds = plans
      .map((plan) => plan.lacquerPlanId?.toString())
      .filter((id) => id && mongoose.Types.ObjectId.isValid(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    if (pairedIds.length) {
      const pairedPlans = await LacquerPlan.find({
        _id: { $in: pairedIds },
        isDeleted: { $ne: true },
      }).select("_id process").lean();
      pairedPlanIds = pairedPlans
        .filter((plan) => String(plan.process || "").trim().toUpperCase() === "C")
        .map((plan) => plan._id);
    }
    pairedPlanType = "LacquerPlan";
  }

  if (pairedPlanIds.length) {
    await updatePlanSoldAndPending(pairedPlanIds, pairedPlanType, false);
  }
}

module.exports = {
  getActiveChallanItemsForPlans,
  hasManualSoldPendingFields,
  classifyStoredSoldPendingPlans,
  adoptStoredSoldPendingPlans,
  adoptStoredSoldPendingForPlanItems,
  autoAdoptStoredSoldPendingAtStartup,
  getSoldStats,
  getSoldPieces,
  attachChallanSoldAndPending,
  getReadyPlanRowsForCompany,
  validateChallanPlanLines,
  checkPlanQuantityNotBelowSold,
  canDeletePlanRow,
  isPlanRowFullySold,
  evaluateCarryDecision,
  isPreviousImportPrintingCarryable,
  isPreviousImportLacquerCarryable,
  isPreviousImportPrintingCarryableWithPair,
  isPreviousImportLacquerCarryableWithPair,
  isPreviousImportPrintingCarryableWithPair,
  getAvailableQuantityForChallanLine,
  linkChallanItemsToPlans,
  updatePlanSoldAndPending,
};
