const mongoose = require("mongoose");
const BottlePerBox = require("../models/BottlePerBox");
const Incoming = require("../models/Incoming");
const OpeningStock = require("../models/OpeningStock");
const { NOT_IMPORTED_FILTER, getNotImportedFilter } = require("./importedFilter");
const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const PlainBottleStock = require("../models/PlainBottleStock");
const ShayonaUse = require("../models/ShayonaUse");
const SummaryStockEntry = require("../models/SummaryStockEntry");
const Company = require("../models/Company");
const { getConnectedBottleInfo, buildSourceBottleLines } = require("./connectedBottlesHelper");
const {
  getEntryRejectionQty,
  isCoatingHistoryEntry,
  getStockCoatedQty
} = require("./lacquerPlanCalculations");

function getRejectionAllocationsForEntries(plan, isApplicableEntry, allowZeroQty = false) {
  const allocations = new Map();
  for (const entry of (plan.qtyEntries || [])) {
    if (entry.isDeleted || !isApplicableEntry(entry) || (!allowZeroQty && (Number(entry.qty) || 0) <= 0)) {
      continue;
    }

    const entryBoxSize = Number(entry.bottlePerBox) || Number(plan.boxQty) || 0;
    const rejectionQty = getEntryRejectionQty(entry, entryBoxSize);
    if (rejectionQty <= 0) continue;

    const entryBottleId = (entry.bottleId?._id || entry.bottleId)?.toString() || '';
    const entryBottleName = (entry.bottleName || '').trim();
    const entryAllocations = new Map();
    const recordedAllocations = Array.isArray(entry.stockAllocation) && entry.stockAllocation.length > 0
      ? entry.stockAllocation
      : (plan.stockAllocation || []);
    for (const allocation of recordedAllocations) {
      const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
      const qty = Math.max(0, Number(allocation.qty) || 0);
      if (companyId && qty > 0) {
        const bId = (allocation.bottleId?._id || allocation.bottleId)?.toString() || entryBottleId;
        const bName = (allocation.bottleName || entryBottleName || '').trim();
        const k = `${companyId}__${bId}`;
        if (!entryAllocations.has(k)) {
          entryAllocations.set(k, { companyId, bottleId: bId, bottleName: bName, qty: 0 });
        }
        entryAllocations.get(k).qty += qty;
      }
    }
    const totalAllocated = Array.from(entryAllocations.values()).reduce((sum, item) => sum + item.qty, 0);

    if (totalAllocated === 0) {
      const fallbackCompanyId = (plan.canonicalCompanyId?._id || plan.canonicalCompanyId || plan.companyId?._id || plan.companyId)?.toString();
      if (fallbackCompanyId) {
        const fallbackBottleId = entryBottleId || (plan.plainBottleId?._id || plan.plainBottleId || plan.bottleId?._id || plan.bottleId)?.toString() || '';
        const fallbackBottleName = entryBottleName || (plan.plainBottleName || plan.plainBottle || plan.bottleName || '').trim();
        const k = `${fallbackCompanyId}__${fallbackBottleId}`;
        if (!allocations.has(k)) {
          allocations.set(k, { companyId: fallbackCompanyId, bottleId: fallbackBottleId, bottleName: fallbackBottleName, qty: 0 });
        }
        allocations.get(k).qty += rejectionQty;
      }
      continue;
    }

    let remaining = rejectionQty;
    const sources = Array.from(entryAllocations.entries());
    sources.forEach(([k, item], index) => {
      const assigned = index === sources.length - 1
        ? remaining
        : Math.floor(rejectionQty * item.qty / totalAllocated);
      remaining -= assigned;
      if (!allocations.has(k)) {
        allocations.set(k, { companyId: item.companyId, bottleId: item.bottleId, bottleName: item.bottleName, qty: 0 });
      }
      allocations.get(k).qty += assigned;
    });
  }
  return Array.from(allocations.values());
}

function getStockRejectionAllocations(plan) {
  return getRejectionAllocationsForEntries(
    plan,
    entry => entry.subType !== "carried" && isCoatingHistoryEntry(entry),
    true
  );
}

function getPrintingReadyRejectionAllocations(plan) {
  if ((plan.coatingShade || "").trim().toUpperCase() !== "PLAIN") return [];
  return getRejectionAllocationsForEntries(plan, entry => entry.subType === "ready", true);
}

function matchesRejectionBottle(allocation, plan, bottleRef) {
  if (!bottleRef) return true;
  const targetId = (typeof bottleRef === 'object' && bottleRef._id)
    ? bottleRef._id.toString()
    : (mongoose.isValidObjectId(String(bottleRef)) ? String(bottleRef) : '');
  const targetNames = new Set(
    (typeof bottleRef === 'object'
      ? [bottleRef.plainBottleName, bottleRef.bottleName, ...(bottleRef.bottleNames || [])]
      : [String(bottleRef)]
    ).map(normalizeConnBottleName).filter(Boolean)
  );

  if (allocation.bottleId) {
    if (targetId) return allocation.bottleId === targetId;
    if (allocation.bottleName) return targetNames.has(normalizeConnBottleName(allocation.bottleName));
    return false;
  }
  if (allocation.bottleName) {
    return targetNames.has(normalizeConnBottleName(allocation.bottleName));
  }
  const planBottleId = (plan?.plainBottleId?._id || plan?.plainBottleId || plan?.bottleId?._id || plan?.bottleId)?.toString() || '';
  if (planBottleId && targetId) return planBottleId === targetId;
  const planBottleName = normalizeConnBottleName(plan?.plainBottleName || plan?.plainBottle || plan?.bottleName);
  return planBottleName ? targetNames.has(planBottleName) : true;
}

function getStockRejectionQtyForCompany(plan, companyId = null, bottleRef = null) {
  const allocations = getStockRejectionAllocations(plan);
  const companyIdString = companyId ? (companyId._id || companyId).toString() : null;
  return allocations
    .filter(allocation => (!companyIdString || allocation.companyId === companyIdString) && matchesRejectionBottle(allocation, plan, bottleRef))
    .reduce((sum, allocation) => sum + allocation.qty, 0);
}

function getPrintingReadyRejectionQtyForCompany(plan, companyId = null, bottleRef = null) {
  const allocations = getPrintingReadyRejectionAllocations(plan);
  const companyIdString = companyId ? (companyId._id || companyId).toString() : null;
  return allocations
    .filter(allocation => (!companyIdString || allocation.companyId === companyIdString) && matchesRejectionBottle(allocation, plan, bottleRef))
    .reduce((sum, allocation) => sum + allocation.qty, 0);
}

function inSession(query, session) {
  return session ? query.session(session) : query;
}

function isStockMovementAfterOpening(movement, openingDate, openingTime) {
  if (!openingDate || !openingTime) return true;
  const movementDate = movement?.planDate ? new Date(movement.planDate) : null;
  if (!movementDate || Number.isNaN(movementDate.getTime())) return false;

  const openingDay = new Date(openingDate);
  openingDay.setUTCHours(0, 0, 0, 0);
  const nextDay = new Date(openingDay);
  nextDay.setUTCDate(nextDay.getUTCDate() + 1);
  if (movementDate >= nextDay) return true;
  const entryAddedAfterOpening = (movement?.qtyEntries || []).some(entry => {
    if (entry.isDeleted) return false;
    const entryChangedAt = entry.updatedAt || entry.createdAt ||
      (entry._id && mongoose.Types.ObjectId.isValid(entry._id) ? new Date(entry._id.getTimestamp()) : null) ||
      entry.at;
    return entryChangedAt && new Date(entryChangedAt) > new Date(openingTime);
  });
  if (entryAddedAfterOpening) return true;

  const createdAt = movement?.createdAt
    ? new Date(movement.createdAt)
    : (movement?._id && mongoose.Types.ObjectId.isValid(movement._id)
      ? new Date(movement._id.getTimestamp())
      : null);
  return Boolean(createdAt && !Number.isNaN(createdAt.getTime()) && createdAt > new Date(openingTime));
}

async function getShayonaUseOutTotal(companyId, bottleId, { asOfDate = null, endOfDay = null, importTime = null, session = null } = {}) {
  if (!companyId || !bottleId) return 0;
  const query = {
    sourceCompanyId: companyId,
    bottleId,
    isDeleted: { $ne: true },
    status: "active",
  };
  if (asOfDate || endOfDay) {
    query.date = {};
    if (asOfDate) query.date.$gte = asOfDate;
    if (endOfDay) query.date.$lte = endOfDay;
  }
  if (importTime && asOfDate) {
    const nextDay = new Date(asOfDate);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    query.$or = [
      { date: { $gte: nextDay } },
      { createdAt: { $gt: new Date(importTime) } },
    ];
  }
  const docs = await inSession(ShayonaUse.find(query).select("qty"), session).lean();
  let total = 0;
  for (const d of docs) {
    total += Number(d.qty) || 0;
  }
  return total;
}

const { normalizeName: normalizeConnBottleName } = require("./connectedBottlesHelper");

async function getAllowedBottleGroupSet(companyId, bottleRef, session = null) {
  const allowedIds = new Set();
  const allowedNames = new Set();
  let defaultBottle = { bottleId: null, bottleName: typeof bottleRef === 'string' ? bottleRef : '', bottlePerBox: null };

  if (!bottleRef) return { allowedIds, allowedNames, defaultBottle };

  const bp = await resolveBottlePerBoxDoc(bottleRef, session);
  if (bp) {
    defaultBottle = {
      bottleId: bp._id.toString(),
      bottleName: bp.plainBottleName || bp.bottleName || '',
      bottlePerBox: Number(bp.bottlePerBox) || null
    };
  }

  let connInfo = null;
  try {
    connInfo = await getConnectedBottleInfo(companyId, bp ? bp._id : bottleRef, session);
  } catch (e) {
    connInfo = null;
  }

  if (connInfo && connInfo.isConnected && Array.isArray(connInfo.bottles) && connInfo.bottles.length > 0) {
    for (const b of connInfo.bottles) {
      if (!b) continue;
      if (b._id) allowedIds.add(b._id.toString());
      for (const alias of [b.plainBottleName, b.bottleName, ...(b.bottleNames || [])]) {
        const norm = normalizeConnBottleName(alias);
        if (norm) allowedNames.add(norm);
      }
    }
  } else if (bp) {
    allowedIds.add(bp._id.toString());
    for (const alias of [bp.plainBottleName, bp.bottleName, ...(bp.bottleNames || [])]) {
      const norm = normalizeConnBottleName(alias);
      if (norm) allowedNames.add(norm);
    }
  } else if (typeof bottleRef === 'string') {
    const norm = normalizeConnBottleName(bottleRef);
    if (norm) allowedNames.add(norm);
  }

  return { allowedIds, allowedNames, defaultBottle };
}

function isBottleInAllowedGroup(bottleId, bottleName, allowedGroup) {
  if (!allowedGroup || (allowedGroup.allowedIds.size === 0 && allowedGroup.allowedNames.size === 0)) {
    return true;
  }
  const bIdStr = (bottleId?._id || bottleId)?.toString() || '';
  if (bIdStr) {
    return allowedGroup.allowedIds.has(bIdStr);
  }
  const norm = normalizeConnBottleName(bottleName);
  return norm ? allowedGroup.allowedNames.has(norm) : false;
}

async function getEarliestNonImportedIncomingDate(bottleId, companyId = null, session = null) {
  const query = {
    isDeleted: { $ne: true },
    isImported: { $ne: true },
    'items.bottleId': bottleId
  };
  if (companyId) query.billToId = companyId;
  const earliest = await inSession(
    Incoming.findOne(query).sort({ documentDate: 1, date: 1, createdAt: 1 }).select('documentDate date createdAt'),
    session
  ).lean();
  if (!earliest) return null;
  const raw = earliest.documentDate || earliest.date || earliest.createdAt;
  if (!raw) return null;
  const d = new Date(raw);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/**
 * Recursively resolves and enriches effective splits for imported rows (Lacquer and Printing PLAIN)
 * without rewriting documents in MongoDB.
 */
/**
 * Unified Row Line Model:
 * Every row (Lacquer, and Printing PLAIN) has lines[] = { companyId, bottleId, bottleName, bottlePerBox, carriedQty, newQty, totalQty }
 * - carriedQty: set only by import (copied from source row's line totals) and never changes by entries on row's own date. On fresh non-imported rows, carriedQty = 0.
 * - newQty: what is entered on the row's date (form, popup, Edit).
 * - totalQty = carriedQty + newQty.
 * - row coating/ready qty = sum of totalQty.
 */
async function deriveRowLines(plan, session = null, isPrinting = false, depth = 0, options = {}) {
  if (!plan) return { lines: [], totalCarried: 0, totalNew: 0, totalQty: 0 };
  const isPlainShade = isPrinting
    ? (plan.coatingShade || "").trim().toUpperCase() === "PLAIN"
    : true;
  const hasSplits = (Array.isArray(plan.bottleSplits) && plan.bottleSplits.length > 0) ||
    (Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0) ||
    (Array.isArray(plan.qtyEntries) && plan.qtyEntries.some(e => !e.isDeleted && (e.stockAllocation?.length > 0 || e.bottleId)));
  if (isPrinting && !isPlainShade && !hasSplits) {
    return { lines: [], totalCarried: 0, totalNew: 0, totalQty: 0 };
  }

  const isImported = Boolean(plan.importedFromId) || (isPrinting
    ? Number(plan.carriedProducedQty || plan.carriedFromProducedQty || 0) > 0
    : Number(plan.carriedFromCoatedQty || 0) > 0);

  const reqQty = Number(isPrinting
    ? (plan.producedQty !== undefined && plan.producedQty !== null ? plan.producedQty : (plan.readyQty ?? plan.readyProducedQty ?? plan.readyPrintedQty ?? 0))
    : getStockCoatedQty(plan, options.preferRawCoatedQty)) || 0;

  const rawCarried = isPrinting
    ? (plan.carriedProducedQty ?? plan.carriedFromProducedQty)
    : plan.carriedFromCoatedQty;
  const totalCarried = isImported
    ? (rawCarried !== undefined && rawCarried !== null ? (Number(rawCarried) || 0) : reqQty)
    : 0;

  let lines = [];
  const defaultCompId = (plan.canonicalCompanyId || plan.companyId?._id || plan.companyId)?.toString() || null;
  const defaultBottleId = (plan.plainBottleId?._id || plan.plainBottleId || plan.bottleId?._id || plan.bottleId)?.toString() || null;
  const defaultBottleName = plan.plainBottleName || plan.plainBottle || plan.bottleName || '';

  if (!isImported) {
    // Non-imported row: carriedQty is ALWAYS 0, newQty = line qty
    let allocs = Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0 ? plan.stockAllocation : [];
    const splits = Array.isArray(plan.bottleSplits) && plan.bottleSplits.length > 0 ? plan.bottleSplits : [];

    // If stockAllocation has all zeros or doesn't match reqQty, check if qtyEntries has allocations
    const allocsTotal = allocs.reduce((sum, a) => sum + (Number(a.qty !== undefined && a.qty !== '' ? a.qty : a.coatedQty) || 0), 0);
    if (allocsTotal !== reqQty && reqQty > 0) {
      const activeEntries = (plan.qtyEntries || []).filter(e =>
        !e.isDeleted && (isPrinting ? (e.subType === 'ready' || e.type === 'added') : (e.subType === 'coated' || e.type === 'added' || e.type === 'coatingCompletedQty'))
      );
      const recoveredMap = new Map();
      let recoveredTotal = 0;
      const initialAllocs = Array.isArray(plan.stockAllocationInitial) && plan.stockAllocationInitial.length > 0
        ? plan.stockAllocationInitial
        : [];
      for (const ia of initialAllocs) {
        const cId = (ia.companyId?._id || ia.companyId)?.toString() || defaultCompId;
        const bId = (ia.bottleId?._id || ia.bottleId)?.toString() || null;
        const bName = ia.bottleName || defaultBottleName;
        const key = `${cId}_${bId || bName}`;
        const q = Number(ia.qty) || 0;
        if (q <= 0) continue;
        recoveredTotal += q;
        if (!recoveredMap.has(key)) {
          recoveredMap.set(key, { companyId: cId, bottleId: bId, bottleName: bName, bottlePerBox: Number(ia.bottlePerBox) || null, qty: 0 });
        }
        recoveredMap.get(key).qty += q;
      }
      for (const e of activeEntries) {
        const eAllocs = Array.isArray(e.stockAllocation) && e.stockAllocation.length > 0
          ? e.stockAllocation
          : (Number(e.qty) > 0 ? [{ companyId: defaultCompId, bottleId: e.bottleId, bottleName: e.bottleName, qty: Number(e.qty) }] : []);
        for (const ea of eAllocs) {
          const cId = (ea.companyId?._id || ea.companyId)?.toString() || defaultCompId;
          const bId = (ea.bottleId?._id || ea.bottleId)?.toString() || null;
          const bName = ea.bottleName || defaultBottleName;
          const key = `${cId}_${bId || bName}`;
          const q = Number(ea.qty) || 0;
          recoveredTotal += q;
          if (!recoveredMap.has(key)) {
            recoveredMap.set(key, { companyId: cId, bottleId: bId, bottleName: bName, bottlePerBox: Number(ea.bottlePerBox) || null, qty: 0 });
          }
          recoveredMap.get(key).qty += q;
        }
      }
      if (recoveredTotal > 0 && recoveredMap.size > 0) {
        allocs = Array.from(recoveredMap.values());
      } else if (allocs.length > 0) {
        allocs = allocs.map((a, idx) => ({
          ...a,
          qty: idx === 0 ? reqQty : 0
        }));
      }
    }

    if (allocs.length > 0) {
      lines = allocs.map((a, idx) => {
        const matchSplit = splits[idx] || splits.find(s =>
          (s.bottleId && a.bottleId && s.bottleId.toString() === a.bottleId.toString()) ||
          (s.bottleName && a.bottleName && s.bottleName.toLowerCase() === a.bottleName.toLowerCase())
        );
        const bottleId = (a.bottleId?._id || a.bottleId || matchSplit?.bottleId?._id || matchSplit?.bottleId)?.toString() || null;
        const bottleName = a.bottleName || matchSplit?.bottleName || defaultBottleName;
        const bottlePerBox = Number(a.bottlePerBox || matchSplit?.bottlePerBox) || null;
        const qty = Number(a.qty) || 0;
        return {
          companyId: (a.companyId?._id || a.companyId)?.toString() || defaultCompId,
          bottleId,
          bottleName,
          bottlePerBox,
          carriedQty: 0,
          newQty: qty,
          totalQty: qty
        };
      });
    } else if (splits.length > 0) {
      lines = splits.map(s => {
        const bottleId = (s.bottleId?._id || s.bottleId)?.toString() || null;
        const bottleName = s.bottleName || defaultBottleName;
        const bottlePerBox = Number(s.bottlePerBox) || null;
        const qty = Number(s.qty) || 0;
        return {
          companyId: defaultCompId,
          bottleId,
          bottleName,
          bottlePerBox,
          carriedQty: 0,
          newQty: qty,
          totalQty: qty
        };
      });
    } else {
      lines = [{
        companyId: defaultCompId,
        bottleId: defaultBottleId,
        bottleName: defaultBottleName,
        bottlePerBox: Number(plan.boxQty) || null,
        carriedQty: 0,
        newQty: reqQty,
        totalQty: reqQty
      }];
    }
  } else {
    // Imported row: carriedQty + newQty
    let carriedLines = [];
    const carriedAllocs = Array.isArray(plan.carriedStockAllocation) ? plan.carriedStockAllocation : [];
    const hasCompleteIdentity = list => Array.isArray(list) && list.length > 0 && list.every(item => Boolean((item.bottleId?._id || item.bottleId) || item.bottleName));

    if (hasCompleteIdentity(carriedAllocs)) {
      carriedLines = carriedAllocs.map(ca => {
        const caBid = (ca.bottleId?._id || ca.bottleId)?.toString() || null;
        const matchSplit = (Array.isArray(plan.bottleSplits) ? plan.bottleSplits : []).find(s =>
          (caBid && (s.bottleId?._id || s.bottleId)?.toString() === caBid) ||
          (ca.bottleName && s.bottleName && s.bottleName.toLowerCase() === ca.bottleName.toLowerCase())
        );
        return {
          companyId: (ca.companyId?._id || ca.companyId)?.toString() || defaultCompId,
          bottleId: caBid,
          bottleName: ca.bottleName || matchSplit?.bottleName || defaultBottleName,
          bottlePerBox: Number(ca.bottlePerBox || matchSplit?.bottlePerBox) || null,
          carriedQty: Number(ca.qty) || 0
        };
      });
    } else if (plan.importedFromId && depth < 5) {
      try {
        const Model = isPrinting ? mongoose.model('PrintingPlan') : mongoose.model('LacquerPlan');
        const sourceDoc = await inSession(Model.findById(plan.importedFromId), session).lean();
        if (sourceDoc) {
          const sourceOptions = options.preferRawCoatedQty
            ? { ...options, preferRawCoatedQty: false }
            : options;
          const { lines: srcLines } = await deriveRowLines(sourceDoc, session, isPrinting, depth + 1, sourceOptions);
          const srcTotal = srcLines.reduce((sum, l) => sum + l.totalQty, 0);
          let allocatedCarried = 0;
          carriedLines = srcLines.map((sl, idx) => {
            let q = 0;
            if (idx === srcLines.length - 1) {
              q = Math.max(0, totalCarried - allocatedCarried);
            } else {
              q = srcTotal > 0 ? Math.round((sl.totalQty / srcTotal) * totalCarried) : 0;
              allocatedCarried += q;
            }
            return {
              companyId: sl.companyId,
              bottleId: sl.bottleId,
              bottleName: sl.bottleName,
              bottlePerBox: sl.bottlePerBox,
              carriedQty: q
            };
          });
        }
      } catch (e) { }
    }

    if (carriedLines.length === 0 && Array.isArray(plan.bottleSplits) && plan.bottleSplits.length > 0) {
      carriedLines = plan.bottleSplits.map(s => ({
        companyId: defaultCompId,
        bottleId: (s.bottleId?._id || s.bottleId)?.toString() || null,
        bottleName: s.bottleName || defaultBottleName,
        bottlePerBox: Number(s.bottlePerBox) || null,
        carriedQty: Number(s.qty) || 0
      }));
    }

    if (carriedLines.length === 0) {
      carriedLines = [{
        companyId: defaultCompId,
        bottleId: defaultBottleId,
        bottleName: defaultBottleName,
        bottlePerBox: Number(plan.boxQty) || null,
        carriedQty: totalCarried
      }];
    }

    // Determine new entries on target date from qtyEntries
    const activeNewEntries = (plan.qtyEntries || []).filter(e =>
      !e.isDeleted && e.subType !== 'carried' &&
      (isPrinting ? e.subType === 'ready' : (e.subType === 'coated' || e.type === 'added'))
    );
    const newByBottle = new Map();
    for (const e of activeNewEntries) {
      const bId = (e.bottleId?._id || e.bottleId)?.toString();
      const bName = (e.bottleName || '').trim().toLowerCase();
      const key = bId || bName;
      newByBottle.set(key, (newByBottle.get(key) || 0) + (Number(e.qty) || 0));
    }

    if (newByBottle.size === 0 && plan.isEditedAfterImport && Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0) {
      for (const cl of carriedLines) {
        const key = cl.bottleId || cl.bottleName.trim().toLowerCase();
        const alloc = plan.stockAllocation.find(a => {
          const aBid = (a.bottleId?._id || a.bottleId)?.toString();
          const aBname = (a.bottleName || '').trim().toLowerCase();
          return (cl.bottleId && aBid && aBid === cl.bottleId) || (cl.bottleName && aBname && aBname === cl.bottleName.trim().toLowerCase());
        });
        if (alloc) {
          const aQty = Number(alloc.qty !== undefined && alloc.qty !== '' ? alloc.qty : alloc.coatedQty) || 0;
          const nQty = Math.max(0, aQty - cl.carriedQty);
          if (nQty > 0) newByBottle.set(key, nQty);
        }
      }
    }

    if (newByBottle.size > 0) {
      lines = carriedLines.map(cl => {
        const key = cl.bottleId || cl.bottleName.trim().toLowerCase();
        const nQty = newByBottle.get(key) || 0;
        newByBottle.delete(key);
        return {
          companyId: cl.companyId,
          bottleId: cl.bottleId,
          bottleName: cl.bottleName,
          bottlePerBox: cl.bottlePerBox,
          carriedQty: cl.carriedQty,
          newQty: nQty,
          totalQty: cl.carriedQty + nQty
        };
      });
      for (const [key, nQty] of newByBottle.entries()) {
        lines.push({
          companyId: defaultCompId,
          bottleId: mongoose.Types.ObjectId.isValid(key) ? key : null,
          bottleName: !mongoose.Types.ObjectId.isValid(key) ? key : '',
          bottlePerBox: null,
          carriedQty: 0,
          newQty: nQty,
          totalQty: nQty
        });
      }
    } else {
      lines = carriedLines.map(cl => ({
        ...cl,
        newQty: 0,
        totalQty: cl.carriedQty
      }));
    }
  }

  // Ensure bottlePerBox and bottleId are resolved for all lines, and filter out stray bottles outside the row's own bottle/connection group
  const allowedGroup = await getAllowedBottleGroupSet(defaultCompId, defaultBottleId || defaultBottleName, session);
  const filteredLines = [];
  for (const l of lines) {
    if (!l.bottleId && l.bottleName) {
      try {
        const bp = await resolveBottlePerBoxDoc(l.bottleName, session);
        if (bp) {
          l.bottleId = bp._id.toString();
          if (!l.bottlePerBox) l.bottlePerBox = Number(bp.bottlePerBox) || null;
        }
      } catch (e) { }
    } else if (l.bottleId) {
      try {
        const bp = await resolveBottlePerBoxDoc(l.bottleId, session);
        if (bp) {
          l.bottleName = bp.plainBottleName || bp.bottleName || l.bottleName || defaultBottleName;
          if (!l.bottlePerBox) l.bottlePerBox = Number(bp.bottlePerBox) || null;
        }
      } catch (e) { }
    }
    if (!isBottleInAllowedGroup(l.bottleId, l.bottleName, allowedGroup)) {
      continue;
    }
    l.key = `${l.companyId}_${l.bottleId || l.bottleName}`;
    filteredLines.push(l);
  }

  if (filteredLines.length === 0 && (reqQty > 0 || totalCarried > 0)) {
    const db = allowedGroup.defaultBottle;
    const bId = db.bottleId || defaultBottleId;
    const bName = db.bottleName || defaultBottleName;
    const bpb = db.bottlePerBox || Number(plan.boxQty) || null;
    filteredLines.push({
      companyId: defaultCompId,
      bottleId: bId,
      bottleName: bName,
      bottlePerBox: bpb,
      carriedQty: totalCarried,
      newQty: Math.max(0, reqQty - totalCarried),
      totalQty: reqQty,
      key: `${defaultCompId}_${bId || bName}`
    });
  }

  lines = filteredLines;

  const sumCarried = lines.reduce((s, l) => s + l.carriedQty, 0);
  const sumNew = lines.reduce((s, l) => s + l.newQty, 0);
  const sumTotal = lines.reduce((s, l) => s + l.totalQty, 0);

  return { lines, totalCarried: sumCarried, totalNew: sumNew, totalQty: sumTotal };
}

/**
 * Recursively resolves and enriches effective splits for imported rows (Lacquer and Printing PLAIN)
 * without rewriting documents in MongoDB.
 */
async function resolveEffectivePlanSplits(plan, session = null, isPrinting = false, depth = 0) {
  if (!plan || depth > 5) return plan;

  const { lines, totalCarried, totalNew, totalQty } = await deriveRowLines(plan, session, isPrinting, depth);

  // 1. stockAllocation: every line with full identity
  plan.stockAllocation = lines.map(l => ({
    companyId: l.companyId ? new mongoose.Types.ObjectId(l.companyId) : (plan.canonicalCompanyId || plan.companyId),
    bottleId: l.bottleId ? new mongoose.Types.ObjectId(l.bottleId) : null,
    bottleName: l.bottleName,
    bottlePerBox: l.bottlePerBox,
    qty: l.totalQty,
    carriedQty: l.carriedQty,
    newQty: l.newQty
  }));

  // 2. carriedStockAllocation: lines with carried quantity
  plan.carriedStockAllocation = lines.map(l => ({
    companyId: l.companyId ? new mongoose.Types.ObjectId(l.companyId) : (plan.canonicalCompanyId || plan.companyId),
    bottleId: l.bottleId ? new mongoose.Types.ObjectId(l.bottleId) : null,
    bottleName: l.bottleName,
    bottlePerBox: l.bottlePerBox,
    qty: l.carriedQty
  }));

  // 3. bottleSplits: aggregated per bottle
  const bottleMap = new Map();
  for (const l of lines) {
    const bKey = l.bottleId || l.bottleName.trim().toLowerCase();
    if (!bottleMap.has(bKey)) {
      bottleMap.set(bKey, {
        bottleId: l.bottleId ? new mongoose.Types.ObjectId(l.bottleId) : null,
        bottleName: l.bottleName,
        bottlePerBox: l.bottlePerBox,
        qty: 0
      });
    }
    bottleMap.get(bKey).qty += l.totalQty;
  }

  const splits = [];
  for (const [bKey, item] of bottleMap.entries()) {
    let bpb = Number(item.bottlePerBox);
    if (!bpb || bpb <= 0) {
      const bpDoc = item.bottleId ? await resolveBottlePerBoxDoc(item.bottleId, session) : await resolveBottlePerBoxDoc(item.bottleName, session);
      bpb = Number(bpDoc?.bottlePerBox) || Number(plan.boxQty) || null;
    }
    const readyBoxes = bpb > 0 ? Math.floor(item.qty / bpb) : 0;
    const looseQty = bpb > 0 ? (item.qty % bpb) : item.qty;
    splits.push({
      bottleId: item.bottleId,
      bottleName: item.bottleName,
      qty: item.qty,
      bottlePerBox: bpb,
      readyBoxes,
      looseQty
    });
  }
  plan.bottleSplits = splits;
  plan.readyBoxes = splits.reduce((sum, s) => sum + (s.readyBoxes || 0), 0);
  plan.looseQty = splits.reduce((sum, s) => sum + (s.looseQty || 0), 0);
  plan.showLooseQty = totalQty > 0;

  plan.bottlePerBoxLines = splits.length > 1
    ? splits.map(b => b.bottlePerBox ? `${b.bottlePerBox} (${b.bottleName})` : `Missing Bottle Per Box master (${b.bottleName})`)
    : splits.map(b => b.bottlePerBox ? String(b.bottlePerBox) : `Missing Bottle Per Box master (${b.bottleName})`);
  plan.readyBoxesLines = splits.length > 1
    ? splits.map(b => b.readyBoxes === null ? `Missing Bottle Per Box master (${b.bottleName})` : `${b.readyBoxes} (${b.bottleName}) · Loose: ${b.looseQty}`)
    : [];

  // Ensure stockSources contains all companyIds in allocation
  if (lines.length > 0) {
    const srcIds = new Set((plan.stockSources || []).map(s => (s?._id || s)?.toString()).filter(Boolean));
    lines.forEach(l => {
      if (l.companyId) srcIds.add(l.companyId);
    });
    plan.stockSources = Array.from(srcIds);
  }

  return plan;
}

/**
 * Unified helper: returns net allocated plain stock for a given line (memberBottle x companyId)
 * on a single LacquerPlan or PrintingPlan row, deducting only newQty on its own date.
 */
function getPostOpeningAllocationPlan(plan, isPrinting, openingTimeValue, planDateValue = null, options = {}) {
  const openingTime = openingTimeValue ? new Date(openingTimeValue) : null;
  if (!openingTime || Number.isNaN(openingTime.getTime())) return null;
  const planDate = planDateValue ? new Date(planDateValue) : (plan.planDate ? new Date(plan.planDate) : null);
  const openingDay = new Date(openingTime);
  openingDay.setUTCHours(0, 0, 0, 0);
  if (planDate && !Number.isNaN(planDate.getTime())) {
    const planDay = new Date(planDate);
    planDay.setUTCHours(0, 0, 0, 0);
    if (planDay < openingDay) return null;
    if (planDay > openingDay) return null;
  }

  const reqQty = Number(isPrinting
    ? (plan.producedQty !== undefined && plan.producedQty !== null ? plan.producedQty : plan.readyQty)
    : getStockCoatedQty(plan, options.preferRawCoatedQty)) || 0;
  const carriedQty = Number(isPrinting
    ? (plan.carriedProducedQty || plan.carriedFromProducedQty)
    : plan.carriedFromCoatedQty) || 0;
  const isImported = Boolean(plan.importedFromId) || carriedQty > 0;
  const activeEntries = (plan.qtyEntries || []).filter(entry => {
    if (entry.isDeleted) return false;
    const entryId = entry._id && mongoose.Types.ObjectId.isValid(entry._id)
      ? new mongoose.Types.ObjectId(entry._id)
      : null;
    const entryTime = entry.updatedAt || entry.createdAt ||
      (entryId ? new Date(entryId.getTimestamp()) : null) ||
      entry.at;
    const parsedEntryTime = entryTime ? new Date(entryTime) : null;
    return parsedEntryTime && !Number.isNaN(parsedEntryTime.getTime()) && parsedEntryTime > openingTime;
  });
  const postOpeningQty = activeEntries.reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);
  const createdAt = plan.createdAt ? new Date(plan.createdAt) : null;
  const createdAfterOpening = createdAt && !Number.isNaN(createdAt.getTime()) && createdAt > openingTime;
  const existingBeforeOpening = !createdAfterOpening;
  const baselineQty = isImported
    ? carriedQty
    : (Number.isFinite(Number(plan.appliedStockDeduction)) ? Number(plan.appliedStockDeduction) : 0);
  const deductionQty = existingBeforeOpening
    ? (activeEntries.length > 0 ? postOpeningQty : Math.max(0, reqQty - baselineQty))
    : (createdAfterOpening ? reqQty : postOpeningQty);

  if (deductionQty === reqQty && activeEntries.length === 0) return null;

  let postOpeningAllocations = activeEntries.flatMap(entry =>
    Array.isArray(entry.stockAllocation) ? entry.stockAllocation : []
  );
  if (activeEntries.length === 0 && deductionQty > 0) {
    const currentAllocations = Array.isArray(plan.stockAllocation) ? plan.stockAllocation : [];
    const carriedAllocations = Array.isArray(plan.carriedStockAllocation) ? plan.carriedStockAllocation : [];
    const carriedByLine = new Map();
    carriedAllocations.forEach(allocation => {
      const lineKey = (allocation.bottleId?._id || allocation.bottleId)?.toString() ||
        String(allocation.bottleName || '').trim().toLowerCase();
      if (lineKey) carriedByLine.set(lineKey, (carriedByLine.get(lineKey) || 0) + (Number(allocation.qty) || 0));
    });
    postOpeningAllocations = currentAllocations.map(allocation => {
      const lineKey = (allocation.bottleId?._id || allocation.bottleId)?.toString() ||
        String(allocation.bottleName || '').trim().toLowerCase();
      const carriedForLine = carriedByLine.get(lineKey) || 0;
      return {
        ...allocation,
        qty: isImported
          ? Math.max(0, (Number(allocation.qty) || 0) - carriedForLine)
          : (Number(allocation.qty) || 0)
      };
    }).filter(allocation => Number(allocation.qty) > 0);

    if (!isImported && postOpeningAllocations.length > 0) {
      const allocationTotal = postOpeningAllocations.reduce((sum, allocation) => sum + (Number(allocation.qty) || 0), 0);
      let remaining = deductionQty;
      postOpeningAllocations = postOpeningAllocations.map((allocation, index) => {
        const qty = index === postOpeningAllocations.length - 1
          ? remaining
          : Math.floor(deductionQty * (Number(allocation.qty) || 0) / allocationTotal);
        remaining -= qty;
        return { ...allocation, qty };
      }).filter(allocation => allocation.qty > 0);
    }
  }
  const postOpeningSplits = postOpeningAllocations.map(allocation => ({
    bottleId: allocation.bottleId?._id || allocation.bottleId || null,
    bottleName: allocation.bottleName || '',
    bottlePerBox: Number(allocation.bottlePerBox) || null,
    qty: Number(allocation.qty) || 0
  }));

  return {
    ...plan,
    coatingCompletedQty: deductionQty,
    coatedQty: deductionQty,
    stockCoatedQty: deductionQty,
    producedQty: deductionQty,
    readyQty: deductionQty,
    stockAllocation: postOpeningAllocations,
    stockAllocationInitial: [],
    carriedStockAllocation: [],
    bottleSplits: postOpeningSplits,
    importedFromId: null,
    carriedFromCoatedQty: 0,
    carriedProducedQty: 0,
    carriedFromProducedQty: 0,
    qtyEntries: []
  };
}

async function getPlanLineAllocation(plan, memberBottle, companyId = null, isPrinting = false, session = null, options = {}) {
  if (!plan || plan.isDeleted) return 0;

  const allocationPlan = getPostOpeningAllocationPlan(plan, isPrinting, options.openingTime, options.planDate, options) || plan;

  const { lines } = await deriveRowLines(allocationPlan, session, isPrinting, 0, options);
  const mId = memberBottle?._id ? memberBottle._id.toString() : '';
  const mName = (memberBottle?.plainBottleName || memberBottle?.bottleName || '').trim().toLowerCase();
  const cIdTarget = companyId ? (companyId._id || companyId).toString() : null;

  let allocated = 0;
  for (const line of lines) {
    if (cIdTarget && line.companyId && line.companyId !== cIdTarget) continue;
    const matchesBottle = mId
      ? (line.bottleId ? line.bottleId === mId : line.bottleName.trim().toLowerCase() === mName)
      : (line.bottleName.trim().toLowerCase() === mName);
    if (matchesBottle) {
      allocated += (Number(line.newQty) || 0);
    }
  }
  return allocated;
}

async function getCompaniesWithBottleIncoming(bpOrList, endOfDay, session = null, includeNonSuppliers = false) {
  const cutoff = endOfDay || new Date();
  const bpList = Array.isArray(bpOrList) ? bpOrList : [bpOrList];
  const bottleIds = bpList.map(b => b?._id || b).filter(Boolean);
  if (!bottleIds.length) return [];

  const incomingQuery = {
    isDeleted: { $ne: true },
    isImported: { $ne: true },
    'items.bottleId': bottleIds.length === 1 ? bottleIds[0] : { $in: bottleIds },
    $or: [
      { documentDate: { $lte: cutoff } },
      { date: { $lte: cutoff } }
    ]
  };

  let incomingCompanyIds;
  if (!session) {
    const { getOrLoadStock } = require("./erpCache");
    const incKey = `incDist:${JSON.stringify(incomingQuery)}`;
    const { value } = await getOrLoadStock(incKey, () =>
      Incoming.distinct('billToId', incomingQuery)
    );
    incomingCompanyIds = value;
  } else {
    incomingCompanyIds = await inSession(Incoming.distinct('billToId', incomingQuery), session);
  }
  const openingDistinctQuery = {
    bottleId: bottleIds.length === 1 ? bottleIds[0] : { $in: bottleIds },
    isActive: true
  };
  let openingCompanyIds;
  if (!session) {
    const { getOrLoadStock } = require("./erpCache");
    const opKey = `opDist:${JSON.stringify(openingDistinctQuery)}`;
    const { value } = await getOrLoadStock(opKey, () =>
      OpeningStock.distinct('company', openingDistinctQuery)
    );
    openingCompanyIds = value;
  } else {
    openingCompanyIds = await inSession(OpeningStock.distinct('company', openingDistinctQuery), session);
  }

  const combinedCompIdStrs = Array.from(new Set([
    ...(incomingCompanyIds || []).map(id => id.toString()),
    ...(openingCompanyIds || []).map(id => id.toString())
  ]));
  if (!combinedCompIdStrs.length) return [];

  const companyQuery = {
    _id: { $in: combinedCompIdStrs.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id)) },
    isDeleted: { $ne: true },
    $or: [{ isStockSupplier: true }, { name: /^shayona$/i }]
  };

  if (!session) {
    const allComps = await getCompaniesCached();
    const idSet = new Set(combinedCompIdStrs);
    return allComps.filter(c =>
      idSet.has(String(c._id)) &&
      c.isDeleted !== true &&
      (c.isStockSupplier === true || /^shayona$/i.test(c.name || ""))
    );
  }

  return inSession(
    Company.find(companyQuery).select('_id name isStockSupplier'),
    session
  ).lean();
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const { getOrLoadMaster, invalidateStockCache, getStockVersion } = require("./erpCache");

async function getCompaniesCached() {
  return getOrLoadMaster("companies:full", () =>
    Company.find({ isDeleted: { $ne: true } }).lean()
  );
}

async function getBottleGroupsCached() {
  const BottleGroup = require("../models/BottleGroup");
  return getOrLoadMaster("bottleGroups:all", () =>
    BottleGroup.find({ isDeleted: false }).populate("bottleIds").lean()
  );
}

async function getBottlePerBoxIndex() {
  return getOrLoadMaster("bottlePerBox:index", async () => {
    const docs = await BottlePerBox.find({ isDeleted: { $ne: true } }).lean();
    const byId = new Map();
    const byExact = new Map();
    const byNorm = new Map();
    const { normalizeBottleName } = require("./lacquerGroupKey");
    for (const doc of docs) {
      byId.set(String(doc._id), doc);
      const names = [doc.bottleName, doc.plainBottleName, ...(doc.bottleNames || [])].filter(Boolean);
      for (const n of names) {
        const lower = String(n).trim().toLowerCase();
        if (lower && !byExact.has(lower)) byExact.set(lower, doc);
        const norm = normalizeBottleName(n);
        if (norm && !byNorm.has(norm)) byNorm.set(norm, doc);
      }
    }
    return { docs, byId, byExact, byNorm };
  });
}

/**
 * Resolves a BottlePerBox document from an ID, name, or object.
 */
const { getMasterVersion } = require("./erpCache");
const _bpbDocCache = new Map();
let _bpbDocCacheVersion = -1;

async function resolveBottlePerBoxDoc(bottleIdOrName, session = null) {
  if (!bottleIdOrName) return null;
  if (typeof bottleIdOrName === 'object' && bottleIdOrName._id) {
    if (bottleIdOrName.bottleName || bottleIdOrName.plainBottleName) {
      return bottleIdOrName;
    }
  }
  if (!session && (typeof bottleIdOrName === 'string' || typeof bottleIdOrName === 'number' || mongoose.isValidObjectId(bottleIdOrName))) {
    const ver = getMasterVersion();
    if (_bpbDocCacheVersion !== ver) {
      _bpbDocCache.clear();
      _bpbDocCacheVersion = ver;
    }
    const cacheKey = String(bottleIdOrName).trim().toLowerCase();
    if (_bpbDocCache.has(cacheKey)) {
      return _bpbDocCache.get(cacheKey);
    }
    const res = await _resolveBottlePerBoxDocUncached(bottleIdOrName, null);
    if (_bpbDocCache.size < 2000) {
      _bpbDocCache.set(cacheKey, res);
    }
    return res;
  }
  return _resolveBottlePerBoxDocUncached(bottleIdOrName, session);
}

async function _resolveBottlePerBoxDocUncached(bottleIdOrName, session = null) {
  if (typeof bottleIdOrName === 'string' && bottleIdOrName.startsWith('conn_')) {
    const { getConnectedBottleInfo } = require("./connectedBottlesHelper");
    const info = await getConnectedBottleInfo(null, bottleIdOrName, session);
    if (info && info.primaryBottle) return info.primaryBottle;
  }
  if (typeof bottleIdOrName === 'object' && bottleIdOrName._id) {
    if (bottleIdOrName.bottleName || bottleIdOrName.plainBottleName) {
      return bottleIdOrName;
    }
  }

  if (!session) {
    const idx = await getBottlePerBoxIndex();
    const rawId = typeof bottleIdOrName === 'object' ? (bottleIdOrName._id || bottleIdOrName.id) : bottleIdOrName;
    if (rawId && mongoose.Types.ObjectId.isValid(String(rawId))) {
      const hit = idx.byId.get(String(rawId));
      if (hit) return hit;
    }
    const lookupName = typeof bottleIdOrName === "object"
      ? (bottleIdOrName.bottleName || bottleIdOrName.plainBottleName || "")
      : String(bottleIdOrName).trim();
    if (!lookupName) return null;
    const exactHit = idx.byExact.get(lookupName.toLowerCase());
    if (exactHit) return exactHit;
    const { normalizeBottleName } = require("./lacquerGroupKey");
    const norm = normalizeBottleName(lookupName);
    return norm ? (idx.byNorm.get(norm) || null) : null;
  }
  if (typeof bottleIdOrName === 'object' && bottleIdOrName._id) {
    let bp = null;
    if (mongoose.Types.ObjectId.isValid(bottleIdOrName)) {
      bp = await inSession(BottlePerBox.findById(bottleIdOrName), session);
    }
    if (!bp) {
      const nameTrimmed = String(bottleIdOrName).trim();
      bp = await inSession(BottlePerBox.findOne({
        $or: [
          { bottleName: { $regex: new RegExp("^" + escapeRegex(nameTrimmed) + "$", "i") } },
          { plainBottleName: { $regex: new RegExp("^" + escapeRegex(nameTrimmed) + "$", "i") } },
          { bottleNames: { $regex: new RegExp("^" + escapeRegex(nameTrimmed) + "$", "i") } }
        ],
        isDeleted: false
      }), session);
    }
    return bp;
  }

  const lookupName = typeof bottleIdOrName === "object"
    ? (bottleIdOrName.bottleName || bottleIdOrName.plainBottleName || "")
    : String(bottleIdOrName).trim();
  if (!lookupName) return null;
  if (mongoose.Types.ObjectId.isValid(lookupName)) {
    const bpById = await inSession(BottlePerBox.findOne({
      _id: lookupName,
      isDeleted: { $ne: true }
    }), session);
    if (bpById) return bpById;
  }
  const exactMatch = await inSession(BottlePerBox.findOne({
    $or: [
      { bottleName: { $regex: new RegExp("^" + escapeRegex(lookupName) + "$", "i") } },
      { plainBottleName: { $regex: new RegExp("^" + escapeRegex(lookupName) + "$", "i") } },
      { bottleNames: { $regex: new RegExp("^" + escapeRegex(lookupName) + "$", "i") } }
    ],
    isDeleted: { $ne: true }
  }), session);
  if (exactMatch) return exactMatch;

  const { normalizeBottleName } = require("./lacquerGroupKey");
  const normalizedTarget = normalizeBottleName(lookupName);
  if (!normalizedTarget) return null;
  const allBottles = await inSession(BottlePerBox.find({ isDeleted: { $ne: true } }), session);
  return allBottles.find(b =>
    normalizeBottleName(b.plainBottleName) === normalizedTarget ||
    normalizeBottleName(b.bottleName) === normalizedTarget ||
    (Array.isArray(b.bottleNames) && b.bottleNames.some(n => normalizeBottleName(n) === normalizedTarget))
  ) || null;
}

function buildBottleRegexes(bp) {
  const names = Array.from(new Set([
    bp.bottleName,
    bp.plainBottleName,
    ...(bp.bottleNames || [])
  ].filter(Boolean).map(n => String(n).trim())));

  const bottleRegexes = names.map(n => new RegExp("^" + escapeRegex(n) + "$", "i"));
  return {
    bottleRegexes,
    bottleMatchCondition: {
      $or: [
        { plainBottleId: bp._id },
        { bottleId: bp._id },
        { "stockAllocation.bottleId": bp._id },
        { "stockAllocationInitial.bottleId": bp._id },
        { "qtyEntries.bottleId": bp._id },
        { "qtyEntries.stockAllocation.bottleId": bp._id },
        { bottleName: { $in: bottleRegexes } },
        { plainBottle: { $in: bottleRegexes } },
        { plainBottleName: { $in: bottleRegexes } },
        { "stockAllocation.bottleName": { $in: bottleRegexes } },
        { "stockAllocationInitial.bottleName": { $in: bottleRegexes } },
        { "qtyEntries.bottleName": { $in: bottleRegexes } },
        { "qtyEntries.stockAllocation.bottleName": { $in: bottleRegexes } },
      ]
    }
  };
}

/**
 * Recomputes plain bottle stock ledger for a specific company and bottle.
 * Pool stock = Σ Incoming − Σ allocated coating/rejections − Σ allocated Ready of PLAIN printing
 * Updates PlainBottleStock ledger in DB and returns the computed details.
 */
async function recomputePlainStock(bottleIdOrName, companyId = null, userId = null, reqCache = null, session = null) {
  if (!bottleIdOrName) return null;

  if (reqCache && reqCache.stockCache) {
    const cacheKey = `${getStockVersion()}:${companyId}:${bottleIdOrName}`;
    if (reqCache.stockCache[cacheKey]) {
      return reqCache.stockCache[cacheKey];
    }
  }

  const bp = await resolveBottlePerBoxDoc(bottleIdOrName, session);
  if (!bp) return null;

  let resolvedCompanyId = null;
  if (companyId) {
    const cidStr = (companyId._id || companyId).toString();
    if (mongoose.Types.ObjectId.isValid(cidStr)) {
      resolvedCompanyId = new mongoose.Types.ObjectId(cidStr);
    }
  }

  const { bottleMatchCondition } = buildBottleRegexes(bp);

  // Check for active OpeningStock record
  let activeOpening = null;
  if (resolvedCompanyId) {
    const canonicalName = bp.plainBottleName || bp.bottleName;
    activeOpening = await inSession(OpeningStock.findOne({
      company: resolvedCompanyId,
      $or: [
        { bottleId: bp._id },
        ...(canonicalName ? [{ canonicalPlainBottle: new RegExp(`^${escapeRegex(canonicalName)}$`, 'i') }] : [])
      ],
      isActive: true
    }), session).lean();
  }

  const asOfDate = activeOpening ? new Date(activeOpening.asOfDate) : null;
  if (asOfDate) asOfDate.setUTCHours(0, 0, 0, 0);
  const importTime = activeOpening ? (activeOpening.importedAt || activeOpening.updatedAt || activeOpening.createdAt) : null;

  let trackingStartDate = asOfDate;
  if (!activeOpening) {
    trackingStartDate = await getEarliestNonImportedIncomingDate(bp._id, resolvedCompanyId, session);
    if (!trackingStartDate) {
      const result = {
        bp,
        companyId: resolvedCompanyId,
        totalIncoming: 0,
        totalCoatingCompleted: 0,
        totalCoatingRejected: 0,
        totalPlainPrintingReady: 0,
        totalPlainPrintingRejected: 0,
        formulaValue: 0,
        availableQuantity: 0,
        stockDoc: null,
        hasTrackingStart: false,
        noTrackingStart: true
      };
      if (reqCache && reqCache.stockCache) {
        const cacheKey = `${getStockVersion()}:${resolvedCompanyId}:${bottleIdOrName}`;
        reqCache.stockCache[cacheKey] = result;
      }
      if (!session) invalidateStockCache();
      return result;
    }
  }

  // 1. Σ non-deleted, non-imported Incoming (>= asOfDate if activeOpening)
  const incomingQuery = {
    isDeleted: { $ne: true },
    isImported: { $ne: true },
    'items.bottleId': bp._id
  };
  if (resolvedCompanyId) {
    incomingQuery.billToId = resolvedCompanyId;
  }
  if (asOfDate) {
    if (importTime) {
      incomingQuery.createdAt = { $gt: new Date(importTime) };
    } else {
      incomingQuery.documentDate = { $gte: asOfDate };
    }
  }
  const incomings = await inSession(Incoming.find(incomingQuery), session).lean();
  let totalIncoming = 0;
  for (const inc of incomings) {
    for (const item of (inc.items || [])) {
      if (item.bottleId && item.bottleId.toString() === bp._id.toString()) {
        totalIncoming += Number(item.totalQty) || (Number(item.qty) * Number(item.box || 1)) || 0;
      }
    }
  }

  // 1b. Σ Plain Bottle Stock entries from SummaryStockEntry (>= asOfDate if activeOpening)
  const plainStockQuery = {
    type: "plain_stock",
    bottleId: bp._id,
    isDeleted: { $ne: true }
  };
  if (resolvedCompanyId) {
    plainStockQuery.companyId = resolvedCompanyId;
  }
  if (asOfDate) {
    if (importTime) {
      plainStockQuery.createdAt = { $gt: new Date(importTime) };
    } else {
      plainStockQuery.date = { $gte: asOfDate };
    }
  }
  const plainStockEntries = await inSession(SummaryStockEntry.find(plainStockQuery), session).lean();
  let totalPlainStockQty = 0;
  for (const entry of plainStockEntries) {
    totalPlainStockQty += Number(entry.qty) || 0;
  }
  totalIncoming += totalPlainStockQty;

  // 2. Σ coating completed (from non-deleted LacquerPlan, >= asOfDate if activeOpening)
  const andLacquer = [bottleMatchCondition];
  if (resolvedCompanyId) {
    andLacquer.push({
      $or: [
        { 'stockAllocation.companyId': resolvedCompanyId },
        {
          $and: [
            { $or: [{ canonicalCompanyId: resolvedCompanyId }, { companyId: resolvedCompanyId }] },
            { $or: [{ stockAllocation: { $exists: false } }, { stockAllocation: { $size: 0 } }] }
          ]
        }
      ]
    });
  }
  if (trackingStartDate && !activeOpening) {
    andLacquer.push({ planDate: { $gte: trackingStartDate } });
  }
  const lacquerQuery = {
    isDeleted: { $ne: true },
    $and: andLacquer
  };

  const lacquerPlans = await inSession(LacquerPlan.find(lacquerQuery), session).lean();
  let totalCoatingCompleted = 0;
  let totalCoatingRejected = 0;
  for (const lp of lacquerPlans) {
    totalCoatingRejected += getStockRejectionQtyForCompany(lp, resolvedCompanyId);
    totalCoatingCompleted += await getPlanLineAllocation(lp, bp, resolvedCompanyId, false, session, { openingTime: importTime });
  }

  // 3. Σ Ready of PLAIN printing rows (from non-deleted PrintingPlan, >= asOfDate if activeOpening)
  const andPrinting = [
    bottleMatchCondition,
    { coatingShade: { $regex: /^PLAIN$/i } }
  ];
  if (resolvedCompanyId) {
    andPrinting.push({
      $or: [
        { 'stockAllocation.companyId': resolvedCompanyId },
        {
          $and: [
            { companyId: resolvedCompanyId },
            { $or: [{ stockAllocation: { $exists: false } }, { stockAllocation: { $size: 0 } }] }
          ]
        }
      ]
    });
  }
  if (trackingStartDate && !activeOpening) {
    andPrinting.push({ planDate: { $gte: trackingStartDate } });
  }
  const printingQuery = {
    isDeleted: { $ne: true },
    $and: andPrinting
  };

  const printingPlans = await inSession(PrintingPlan.find(printingQuery), session).lean();
  let totalPlainPrintingReady = 0;
  let totalPlainPrintingRejected = 0;
  for (const pp of printingPlans) {
    totalPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, resolvedCompanyId);
    totalPlainPrintingReady += await getPlanLineAllocation(pp, bp, resolvedCompanyId, true, session, { openingTime: importTime });
  }

  // 4. Formula Value: active opening qty + non-imported incoming - plan consumption - shayonaUseOut
  const shayonaUseOut = await getShayonaUseOutTotal(resolvedCompanyId, bp._id, { asOfDate, session });
  const baseOpeningQty = activeOpening ? Number(activeOpening.qty) || 0 : 0;
  const formulaValue = baseOpeningQty + totalIncoming - shayonaUseOut - totalCoatingCompleted - totalCoatingRejected - totalPlainPrintingReady - totalPlainPrintingRejected;

  // 5. Update PlainBottleStock DB ledger
  const stockFilter = { bottleId: bp._id };
  if (resolvedCompanyId) {
    stockFilter.companyId = resolvedCompanyId;
  } else {
    stockFilter.companyId = null;
  }

  const updateFields = {
    availableQuantity: formulaValue
  };
  if (userId) {
    updateFields.lastUpdatedBy = userId;
  }

  const stockDoc = await inSession(PlainBottleStock.findOneAndUpdate(
    stockFilter,
    {
      $set: updateFields,
      $setOnInsert: { reservedQuantity: 0 }
    },
    { upsert: true, returnDocument: 'after' }
  ), session);
  if (!session) invalidateStockCache();

  const result = {
    bp,
    companyId: resolvedCompanyId,
    totalIncoming,
    totalCoatingCompleted,
    totalCoatingRejected,
    totalPlainPrintingReady,
    totalPlainPrintingRejected,
    formulaValue,
    availableQuantity: formulaValue,
    stockDoc
  };

  if (reqCache && reqCache.stockCache) {
    const cacheKey = `${getStockVersion()}:${resolvedCompanyId}:${bottleIdOrName}`;
    reqCache.stockCache[cacheKey] = result;
  }

  return result;
}

/**
 * Computes live day-based stock for one or more sources:
 * Returns combined available stock and per-source breakdown.
 */
async function computeLivePlainStock(bottleIdOrName, companyIdOrSources = null, targetDate = null, excludePlanIds = null, session = null, options = {}) {
  if (!bottleIdOrName) return 0;

  const bp = await resolveBottlePerBoxDoc(bottleIdOrName, session);
  if (!bp) {
    if (options.allowMissingBottle) return 0;
    throw new Error(`Plain bottle not found: ${typeof bottleIdOrName === "object" ? (bottleIdOrName.bottleName || bottleIdOrName.plainBottleName || bottleIdOrName._id) : bottleIdOrName}`);
  }

  // Normalize sources list
  let sourceIdStrings = [];
  if (Array.isArray(companyIdOrSources)) {
    sourceIdStrings = companyIdOrSources.map(id => id ? (id._id || id).toString() : null).filter(Boolean);
  } else if (companyIdOrSources && typeof companyIdOrSources === 'object' && Array.isArray(companyIdOrSources.stockSources)) {
    sourceIdStrings = companyIdOrSources.stockSources.map(id => id ? (id._id || id).toString() : null).filter(Boolean);
    if (companyIdOrSources.companyId) {
      const mainCid = (companyIdOrSources.companyId._id || companyIdOrSources.companyId).toString();
      if (!sourceIdStrings.includes(mainCid)) {
        sourceIdStrings.unshift(mainCid);
      }
    }
  } else if (companyIdOrSources) {
    const cidStr = (companyIdOrSources._id || companyIdOrSources).toString();
    if (mongoose.Types.ObjectId.isValid(cidStr)) {
      sourceIdStrings = [cidStr];
    }
  }

  // Deduplicate
  sourceIdStrings = Array.from(new Set(sourceIdStrings));

  const { bottleMatchCondition } = buildBottleRegexes(bp);

  let startOfDay = null;
  let endOfDay = null;
  if (targetDate) {
    startOfDay = new Date(targetDate);
    startOfDay.setUTCHours(0, 0, 0, 0);
    endOfDay = new Date(targetDate);
    endOfDay.setUTCHours(23, 59, 59, 999);
  }

  // Exclude Plan IDs normalization
  let excludeIds = [];
  if (excludePlanIds) {
    if (Array.isArray(excludePlanIds)) {
      excludeIds = excludePlanIds.flatMap(id => String(id).split(',')).map(id => id.trim()).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
    } else if (typeof excludePlanIds === 'string') {
      excludeIds = excludePlanIds.split(',').map(id => id.trim()).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
    } else if (mongoose.Types.ObjectId.isValid(String(excludePlanIds))) {
      excludeIds = [new mongoose.Types.ObjectId(String(excludePlanIds))];
    }
  }

  // If no sources specified, query all-company pool
  if (sourceIdStrings.length === 0) {
    sourceIdStrings = [null];
  }

  // Fetch company docs for names
  const validSourceObjIds = sourceIdStrings.filter(s => s && mongoose.Types.ObjectId.isValid(s)).map(s => new mongoose.Types.ObjectId(s));
  const companies = validSourceObjIds.length > 0
    ? (!session
      ? (await getCompaniesCached()).filter(c => validSourceObjIds.some(id => String(id) === String(c._id)))
      : await inSession(Company.find({ _id: { $in: validSourceObjIds } }), session).lean())
    : [];
  const companyNameMap = new Map(companies.map(c => [c._id.toString(), c.name]));

  let combinedOpening = 0;
  let combinedSameDayCoated = 0;
  let combinedAvailable = 0;
  const sourcesBreakdown = [];

  async function computeSingleSource(srcObjectId, companyName) {
    if (options.forOldStock) {
      // Preserved legacy formula for financial-year OLD STOCK row calculation
      const incomingQuery = {
        isDeleted: { $ne: true },
        'items.bottleId': bp._id
      };
      if (srcObjectId) incomingQuery.billToId = srcObjectId;
      if (endOfDay) incomingQuery.documentDate = { $lte: endOfDay };
      const incomingDocs = canUseIncomingBatch({ stockContext: options.stockContext, companyId: srcObjectId, bottleId: bp._id, session })
        ? options.stockContext.get('incomingStockDocs').filter(doc => {
          if (srcObjectId && String(doc.billToId) !== String(srcObjectId)) return false;
          if (!doc.items?.some(it => it.bottleId && String(it.bottleId) === String(bp._id))) return false;
          if (asOfDate) {
            if (importTime) {
              if (!doc.createdAt || new Date(doc.createdAt) <= new Date(importTime)) return false;
              if (endOfDay && doc.documentDate && new Date(doc.documentDate) > endOfDay) return false;
            } else {
              if (!doc.documentDate || new Date(doc.documentDate) < asOfDate) return false;
              if (endOfDay && new Date(doc.documentDate) > endOfDay) return false;
            }
          } else if (endOfDay) {
            if (doc.documentDate && new Date(doc.documentDate) > endOfDay) return false;
          }
          return true;
        })
        : await inSession(Incoming.find(incomingQuery), session).lean();
      const incomings = incomingDocs;
      let totalIncoming = 0;
      for (const inc of incomings) {
        for (const item of (inc.items || [])) {
          if (item.bottleId && item.bottleId.toString() === bp._id.toString()) {
            totalIncoming += Number(item.totalQty) || (Number(item.qty) * Number(item.box || 1)) || 0;
          }
        }
      }

      // Include Plain Bottle Stock entries from SummaryStockEntry
      const plainStockQuery = {
        type: "plain_stock",
        bottleId: bp._id,
        isDeleted: { $ne: true }
      };
      if (srcObjectId) plainStockQuery.companyId = srcObjectId;
      if (endOfDay) plainStockQuery.date = { $lte: endOfDay };
      const plainStockEntries = await inSession(SummaryStockEntry.find(plainStockQuery), session).lean();
      let totalPlainStockQty = 0;
      for (const entry of plainStockEntries) {
        totalPlainStockQty += Number(entry.qty) || 0;
      }
      totalIncoming += totalPlainStockQty;

      let priorCoatingCompleted = 0;
      let sameDayCoated = 0;
      let priorCoatingRejected = 0;
      let sameDayCoatingRejected = 0;
      let allSameDayCoated = 0;
      const andBase = [bottleMatchCondition];
      if (srcObjectId) {
        andBase.push({
          $or: [
            { 'stockAllocation.companyId': srcObjectId },
            {
              $and: [
                { $or: [{ canonicalCompanyId: srcObjectId }, { companyId: srcObjectId }, { stockSources: srcObjectId }] },
                { $or: [{ stockAllocation: { $exists: false } }, { stockAllocation: { $size: 0 } }] }
              ]
            }
          ]
        });
      }
      if (startOfDay && endOfDay) {
        const priorQuery = { isDeleted: { $ne: true }, $and: [...andBase, { planDate: { $lt: startOfDay } }] };
        if (excludeIds.length > 0) priorQuery._id = { $nin: excludeIds };
        const priorPlans = await inSession(LacquerPlan.find(priorQuery), session).lean();
        for (const lp of priorPlans) {
          priorCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bp);
          priorCoatingCompleted += await getPlanLineAllocation(lp, bp, srcObjectId, false, session, { openingTime: importTime });
        }
        const sameDayQuery = { isDeleted: { $ne: true }, $and: [...andBase, { planDate: { $gte: startOfDay, $lte: endOfDay } }] };
        if (excludeIds.length > 0) sameDayQuery._id = { $nin: excludeIds };
        const sameDayPlans = await inSession(LacquerPlan.find(sameDayQuery), session).lean();
        for (const lp of sameDayPlans) {
          sameDayCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bp);
          const coated = await getPlanLineAllocation(lp, bp, srcObjectId, false, session, { openingTime: importTime });
          allSameDayCoated += coated;
          const isExcluded = excludeIds.some(id => id.toString() === lp._id.toString());
          if (!isExcluded) sameDayCoated += coated;
        }
      } else {
        const allLacquerQuery = { isDeleted: { $ne: true }, $and: [...andBase] };
        if (endOfDay) allLacquerQuery.$and.push({ planDate: { $lte: endOfDay } });
        if (excludeIds.length > 0) allLacquerQuery._id = { $nin: excludeIds };
        const batchedLacquerDocsAll = canUsePlanBatch({ stockContext: options.stockContext, companyId: srcObjectId, key: 'lacquerPlanDocs', session })
          ? options.stockContext.get('lacquerPlanDocs')
          : null;
        const allPlans = batchedLacquerDocsAll
          ? batchedLacquerDocsAll.filter(d => matchesBatchedPlan(d, { srcObjectId, bp, minDate: effectiveLpStartDate, maxDate: endOfDay, excludeIds }))
          : await inSession(LacquerPlan.find(allLacquerQuery), session).lean();
        for (const lp of allPlans) {
          priorCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bp);
          priorCoatingCompleted += await getPlanLineAllocation(lp, bp, srcObjectId, false, session, { openingTime: importTime });
        }
      }
      let priorPlainPrintingReady = 0;
      let sameDayPlainPrintingReady = 0;
      let priorPlainPrintingRejected = 0;
      let sameDayPlainPrintingRejected = 0;
      let allSameDayPlainPrintingReady = 0;
      if (startOfDay && endOfDay) {
        const priorPrintingQuery = { isDeleted: { $ne: true }, coatingShade: { $regex: /^PLAIN$/i }, $and: [...andBase, { planDate: { $lt: startOfDay } }] };
        if (excludeIds.length > 0) priorPrintingQuery._id = { $nin: excludeIds };
        const priorPrintingPlans = await inSession(PrintingPlan.find(priorPrintingQuery), session).lean();
        for (const pp of priorPrintingPlans) {
          priorPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bp);
          priorPlainPrintingReady += await getPlanLineAllocation(pp, bp, srcObjectId, true, session, { openingTime: importTime });
        }
        const sameDayPrintingQuery = { isDeleted: { $ne: true }, coatingShade: { $regex: /^PLAIN$/i }, $and: [...andBase, { planDate: { $gte: startOfDay, $lte: endOfDay } }] };
        if (excludeIds.length > 0) sameDayPrintingQuery._id = { $nin: excludeIds };
        const sameDayPrintingPlans = await inSession(PrintingPlan.find(sameDayPrintingQuery), session).lean();
        for (const pp of sameDayPrintingPlans) {
          sameDayPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bp);
          const ready = await getPlanLineAllocation(pp, bp, srcObjectId, true, session, { openingTime: importTime });
          allSameDayPlainPrintingReady += ready;
          const isExcluded = excludeIds.some(id => id.toString() === pp._id.toString());
          if (!isExcluded) sameDayPlainPrintingReady += ready;
        }
      } else {
        const allPrintingQuery = { isDeleted: { $ne: true }, coatingShade: { $regex: /^PLAIN$/i }, $and: [...andBase] };
        if (endOfDay) allPrintingQuery.$and.push({ planDate: { $lte: endOfDay } });
        if (excludeIds.length > 0) allPrintingQuery._id = { $nin: excludeIds };
        const batchedPrintingDocsAll = canUsePlanBatch({ stockContext: options.stockContext, companyId: srcObjectId, key: 'printingPlanDocs', session })
          ? options.stockContext.get('printingPlanDocs')
          : null;
        const allPrintingPlans = batchedPrintingDocsAll
          ? batchedPrintingDocsAll.filter(d => matchesBatchedPlan(d, { srcObjectId, bp, minDate: effectivePpStartDate, maxDate: endOfDay, excludeIds, isPrinting: true }))
          : await inSession(PrintingPlan.find(allPrintingQuery), session).lean();
        for (const pp of allPrintingPlans) {
          priorPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bp);
          priorPlainPrintingReady += await getPlanLineAllocation(pp, bp, srcObjectId, true, session, { openingTime: importTime });
        }
      }
      const shayonaUseOut = await getShayonaUseOutTotal(srcObjectId, bp._id, { asOfDate: null, endOfDay, session });
      const openingStock = totalIncoming - shayonaUseOut - priorCoatingCompleted - priorCoatingRejected - priorPlainPrintingReady - priorPlainPrintingRejected;
      const available = openingStock - sameDayCoated - sameDayCoatingRejected - sameDayPlainPrintingReady - sameDayPlainPrintingRejected;
      const remaining = openingStock - allSameDayCoated - allSameDayPlainPrintingReady;
      return { companyId: srcObjectId, companyName, openingStock, available, remaining, sameDayCoated, sameDayPrinted: sameDayPlainPrintingReady };
    }

    // Check active OpeningStock for this company & bottle, then apply a newer manual baseline.
    let activeOpening = await resolveActiveOpeningStock(srcObjectId, bp, session, options);
    const manualPlainOpening = await resolveManualPlainStockOpening(srcObjectId, bp, endOfDay, session);
    if (manualPlainOpening) activeOpening = manualPlainOpening;

    const asOfDate = activeOpening ? new Date(activeOpening.asOfDate) : null;
    if (asOfDate) asOfDate.setUTCHours(0, 0, 0, 0);

    const importTime = activeOpening ? (activeOpening.importedAt || activeOpening.updatedAt || activeOpening.createdAt) : null;

    let earliestIncomingDate = null;
    if (!activeOpening) {
      earliestIncomingDate = await getEarliestNonImportedIncomingDate(bp._id, srcObjectId, session);
      if (!earliestIncomingDate) {
        return {
          companyId: srcObjectId,
          companyName,
          openingStock: 0,
          available: 0,
          remaining: 0,
          sameDayCoated: 0,
          sameDayPrinted: 0,
          activeOpeningQty: null,
          asOfDate: null,
          openingImportTime: activeOpening
            ? (activeOpening.importedAt || activeOpening.updatedAt || activeOpening.createdAt || null)
            : null,
          isPriorToOpening: false,
          hasTrackingStart: false,
          noTrackingStart: true
        };
      }
    }

    // Date before asOfDate: shows opening qty if no newer incoming was created after import
    if (activeOpening && endOfDay && endOfDay < asOfDate) {
      const hasNewerIncoming = importTime ? await inSession(Incoming.exists({
        isDeleted: { $ne: true },
        isImported: { $ne: true },
        'items.bottleId': bp._id,
        ...(srcObjectId ? { billToId: srcObjectId } : {}),
        createdAt: { $gt: importTime }
      }), session) : false;

      if (!hasNewerIncoming) {
        const opQty = Number(activeOpening.qty) || 0;
        return {
          companyId: srcObjectId,
          companyName,
          openingStock: opQty,
          available: opQty,
          remaining: opQty,
          sameDayCoated: 0,
          sameDayPrinted: 0,
          isPriorToOpening: true,
          asOfDate
        };
      }
    }

    // 1. Σ non-deleted, non-imported Incoming (≥ asOfDate if activeOpening, or created after opening import)
    const incomingQuery = {
      isDeleted: { $ne: true },
      isImported: { $ne: true },
      'items.bottleId': bp._id
    };
    if (srcObjectId) {
      incomingQuery.billToId = srcObjectId;
    }
    if (asOfDate) {
      if (importTime) {
        incomingQuery.createdAt = { $gt: new Date(importTime) };
        if (endOfDay) {
          incomingQuery.documentDate = { $lte: endOfDay };
        }
      } else {
        incomingQuery.documentDate = { $gte: asOfDate };
        if (endOfDay) incomingQuery.documentDate.$lte = endOfDay;
      }
    } else if (endOfDay) {
      incomingQuery.documentDate = { $lte: endOfDay };
    }

    const incomingDocs = canUseIncomingBatch({ stockContext: options.stockContext, companyId: srcObjectId, bottleId: bp._id, session })
      ? options.stockContext.get('incomingStockDocs').filter(doc => {
        if (srcObjectId && String(doc.billToId) !== String(srcObjectId)) return false;
        if (!doc.items?.some(it => it.bottleId && String(it.bottleId) === String(bp._id))) return false;
        if (asOfDate) {
          if (importTime) {
            if (!doc.createdAt || new Date(doc.createdAt) <= new Date(importTime)) return false;
            if (endOfDay && doc.documentDate && new Date(doc.documentDate) > endOfDay) return false;
          } else {
            if (!doc.documentDate || new Date(doc.documentDate) < asOfDate) return false;
            if (endOfDay && new Date(doc.documentDate) > endOfDay) return false;
          }
        } else if (endOfDay) {
          if (doc.documentDate && new Date(doc.documentDate) > endOfDay) return false;
        }
        return true;
      })
      : await inSession(Incoming.find(incomingQuery), session).lean();
    const incomings = incomingDocs;
    let totalIncoming = 0;
    for (const inc of incomings) {
      for (const item of (inc.items || [])) {
        if (item.bottleId && item.bottleId.toString() === bp._id.toString()) {
          totalIncoming += Number(item.totalQty) || (Number(item.qty) * Number(item.box || 1)) || 0;
        }
      }
    }

    // 1b. Σ Plain Bottle Stock entries from SummaryStockEntry (≥ asOfDate if activeOpening, or created after opening import)
    const plainStockQuery = {
      type: "plain_stock",
      bottleId: bp._id,
      isDeleted: { $ne: true }
    };
    if (srcObjectId) {
      plainStockQuery.companyId = srcObjectId;
    }
    if (asOfDate) {
      if (manualPlainOpening?.entryId) {
        const sameDayAfterEdit = { date: asOfDate };
        if (importTime) sameDayAfterEdit.createdAt = { $gt: new Date(importTime) };
        const laterDay = { date: { $gt: asOfDate } };
        if (endOfDay) laterDay.date.$lte = endOfDay;
        plainStockQuery.$and = [
          { _id: { $ne: manualPlainOpening.entryId } },
          { $or: [laterDay, sameDayAfterEdit] }
        ];
      } else if (importTime) {
        plainStockQuery.createdAt = { $gt: new Date(importTime) };
        if (endOfDay) {
          plainStockQuery.date = { $lte: endOfDay };
        }
      } else {
        plainStockQuery.date = { $gte: asOfDate };
        if (endOfDay) plainStockQuery.date.$lte = endOfDay;
      }
    } else if (endOfDay) {
      plainStockQuery.date = { $lte: endOfDay };
    }

    const plainStockEntries = await inSession(SummaryStockEntry.find(plainStockQuery), session).lean();
    let totalPlainStockQty = 0;
    for (const entry of plainStockEntries) {
      totalPlainStockQty += Number(entry.qty) || 0;
    }
    totalIncoming += totalPlainStockQty;

    // 2. Lacquer Plan coating completed:
    let priorCoatingCompleted = 0;
    let sameDayCoated = 0;
    let priorCoatingRejected = 0;
    let sameDayCoatingRejected = 0;
    let allSameDayCoated = 0;

    const andBase = [bottleMatchCondition];
    if (srcObjectId) {
      andBase.push({
        $or: [
          { 'stockAllocation.companyId': srcObjectId },
          {
            $and: [
              { $or: [{ canonicalCompanyId: srcObjectId }, { companyId: srcObjectId }, { stockSources: srcObjectId }] },
              { $or: [{ stockAllocation: { $exists: false } }, { stockAllocation: { $size: 0 } }] }
            ]
          }
        ]
      });
    }

    const effectiveLpStartDate = asOfDate || earliestIncomingDate;

    if (startOfDay && endOfDay) {
      // Prior plans: < startOfDay (and >= effectiveLpStartDate)
      const priorLpConds = [...andBase, { planDate: { $lt: startOfDay } }];
      if (effectiveLpStartDate && !activeOpening) {
        priorLpConds.push({ planDate: { $gte: effectiveLpStartDate } });
      }
      const priorQuery = {
        isDeleted: { $ne: true },
        $and: priorLpConds
      };
      if (excludeIds.length > 0) priorQuery._id = { $nin: excludeIds };

      function matchesBatchedPlan(doc, { srcObjectId, bp, minDate, maxDate, ltDate, excludeIds, isPrinting = false }) {
        if (!doc || doc.isDeleted === true) return false;
        if (isPrinting && !/^PLAIN$/i.test(String(doc.coatingShade || '').trim())) return false;
        if (excludeIds && excludeIds.length > 0 && excludeIds.some(id => String(id) === String(doc._id))) return false;
        const pDate = doc.planDate ? new Date(doc.planDate) : null;
        if (minDate && (!pDate || pDate < minDate)) return false;
        if (maxDate && (!pDate || pDate > maxDate)) return false;
        if (ltDate && (!pDate || pDate >= ltDate)) return false;
        if (srcObjectId) {
          const sid = String(srcObjectId);
          const hasAlloc = (doc.stockAllocation || []).some(a => String(a?.companyId?._id || a?.companyId || '') === sid);
          const noAlloc = !Array.isArray(doc.stockAllocation) || doc.stockAllocation.length === 0;
          const hasPrimaryOrSource = String(doc.canonicalCompanyId || '') === sid ||
            String(doc.companyId || '') === sid ||
            (doc.stockSources || []).some(s => String(s?._id || s) === sid);
          if (!hasAlloc && !(noAlloc && hasPrimaryOrSource)) return false;
        }
        const bIdStr = String(bp._id);
        const bNames = [bp.plainBottleName, bp.bottleName, ...(bp.bottleNames || [])].filter(Boolean).map(n => String(n).trim().toLowerCase());
        const matchesBottle = String(doc.plainBottleId || doc.bottleId || '') === bIdStr ||
          bNames.includes(String(doc.plainBottle || doc.plainBottleName || doc.bottleName || '').trim().toLowerCase()) ||
          (doc.stockAllocation || []).some(a => String(a?.bottleId?._id || a?.bottleId || '') === bIdStr) ||
          (doc.stockAllocationInitial || []).some(a => String(a?.bottleId?._id || a?.bottleId || '') === bIdStr);
        return matchesBottle;
      }

      const batchedLacquerDocs = canUsePlanBatch({ stockContext: options.stockContext, companyId: srcObjectId, key: 'lacquerPlanDocs', session })
        ? options.stockContext.get('lacquerPlanDocs')
        : null;
      const priorPlans = (!effectiveLpStartDate || Boolean(activeOpening) || startOfDay > effectiveLpStartDate)
        ? (batchedLacquerDocs
          ? batchedLacquerDocs.filter(d => matchesBatchedPlan(d, { srcObjectId, bp, minDate: activeOpening ? null : effectiveLpStartDate, ltDate: startOfDay, excludeIds }))
          : await inSession(LacquerPlan.find(priorQuery), session).lean())
        : [];
      for (const lp of priorPlans) {
        if (!isStockMovementAfterOpening(lp, asOfDate, importTime)) continue;
        priorCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bp);
        priorCoatingCompleted += await getPlanLineAllocation(lp, bp, srcObjectId, false, session, { openingTime: importTime });
      }

      // Same-day plans: between startOfDay and endOfDay
      const sameDayMinDate = effectiveLpStartDate && effectiveLpStartDate > startOfDay ? effectiveLpStartDate : startOfDay;
      const sameDayQuery = {
        isDeleted: { $ne: true },
        $and: [...andBase, { planDate: { $gte: sameDayMinDate, $lte: endOfDay } }]
      };
      if (excludeIds.length > 0) sameDayQuery._id = { $nin: excludeIds };

      const sameDayPlans = (sameDayMinDate <= endOfDay)
        ? (batchedLacquerDocs
          ? batchedLacquerDocs.filter(d => matchesBatchedPlan(d, { srcObjectId, bp, minDate: sameDayMinDate, maxDate: endOfDay, excludeIds }))
          : await inSession(LacquerPlan.find(sameDayQuery), session).lean())
        : [];
      for (const lp of sameDayPlans) {
        if (!isStockMovementAfterOpening(lp, asOfDate, importTime)) continue;
        const coated = await getPlanLineAllocation(lp, bp, srcObjectId, false, session, { openingTime: importTime });
        allSameDayCoated += coated;
        const isExcluded = excludeIds.some(id => id.toString() === lp._id.toString());
        if (!isExcluded) {
          sameDayCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bp);
          sameDayCoated += coated;
        }
      }
    } else {
      // All-time cumulative
      const allLpConds = [...andBase];
      if (effectiveLpStartDate && !activeOpening) allLpConds.push({ planDate: { $gte: effectiveLpStartDate } });
      if (endOfDay) allLpConds.push({ planDate: { $lte: endOfDay } });
      if (excludeIds.length > 0) allLpConds.push({ _id: { $nin: excludeIds } });

      const allLacquerQuery = {
        isDeleted: { $ne: true },
        $and: allLpConds
      };

      const batchedLacquerDocsAll = canUsePlanBatch({ stockContext: options.stockContext, companyId: srcObjectId, key: 'lacquerPlanDocs', session })
        ? options.stockContext.get('lacquerPlanDocs')
        : null;
      const allPlans = batchedLacquerDocsAll
        ? batchedLacquerDocsAll.filter(d => matchesBatchedPlan(d, { srcObjectId, bp, minDate: activeOpening ? null : effectiveLpStartDate, maxDate: endOfDay, excludeIds }))
        : await inSession(LacquerPlan.find(allLacquerQuery), session).lean();
      for (const lp of allPlans) {
        if (!isStockMovementAfterOpening(lp, asOfDate, importTime)) continue;
        priorCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bp);
        priorCoatingCompleted += await getPlanLineAllocation(lp, bp, srcObjectId, false, session, { openingTime: importTime });
      }
    }

    // 3. Σ Ready of PLAIN printing rows:
    let priorPlainPrintingReady = 0;
    let sameDayPlainPrintingReady = 0;
    let priorPlainPrintingRejected = 0;
    let sameDayPlainPrintingRejected = 0;
    let allSameDayPlainPrintingReady = 0;

    if (startOfDay && endOfDay) {
      const priorPpConds = [...andBase, { planDate: { $lt: startOfDay } }];
      if (effectiveLpStartDate && !activeOpening) {
        priorPpConds.push({ planDate: { $gte: effectiveLpStartDate } });
      }
      const priorPrintingQuery = {
        isDeleted: { $ne: true },
        coatingShade: { $regex: /^PLAIN$/i },
        $and: priorPpConds
      };
      if (excludeIds.length > 0) priorPrintingQuery._id = { $nin: excludeIds };

      const batchedPrintingDocs = canUsePlanBatch({ stockContext: options.stockContext, companyId: srcObjectId, key: 'printingPlanDocs', session })
        ? options.stockContext.get('printingPlanDocs')
        : null;
      const priorPrintingPlans = (!effectiveLpStartDate || Boolean(activeOpening) || startOfDay > effectiveLpStartDate)
        ? (batchedPrintingDocs
          ? batchedPrintingDocs.filter(d => matchesBatchedPlan(d, { srcObjectId, bp, minDate: activeOpening ? null : effectiveLpStartDate, ltDate: startOfDay, excludeIds, isPrinting: true }))
          : await inSession(PrintingPlan.find(priorPrintingQuery), session).lean())
        : [];
      for (const pp of priorPrintingPlans) {
        if (!isStockMovementAfterOpening(pp, asOfDate, importTime)) continue;
        priorPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bp);
        priorPlainPrintingReady += await getPlanLineAllocation(pp, bp, srcObjectId, true, session, { openingTime: importTime });
      }

      const sameDayMinDate = effectiveLpStartDate && effectiveLpStartDate > startOfDay ? effectiveLpStartDate : startOfDay;
      const sameDayPrintingQuery = {
        isDeleted: { $ne: true },
        coatingShade: { $regex: /^PLAIN$/i },
        $and: [...andBase, { planDate: { $gte: sameDayMinDate, $lte: endOfDay } }]
      };
      if (excludeIds.length > 0) sameDayPrintingQuery._id = { $nin: excludeIds };

      const sameDayPrintingPlans = (sameDayMinDate <= endOfDay)
        ? (batchedPrintingDocs
          ? batchedPrintingDocs.filter(d => matchesBatchedPlan(d, { srcObjectId, bp, minDate: sameDayMinDate, maxDate: endOfDay, excludeIds, isPrinting: true }))
          : await inSession(PrintingPlan.find(sameDayPrintingQuery), session).lean())
        : [];
      for (const pp of sameDayPrintingPlans) {
        if (!isStockMovementAfterOpening(pp, asOfDate, importTime)) continue;
        const ready = await getPlanLineAllocation(pp, bp, srcObjectId, true, session, { openingTime: importTime });
        allSameDayPlainPrintingReady += ready;
        const isExcluded = excludeIds.some(id => id.toString() === pp._id.toString());
        if (!isExcluded) {
          sameDayPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bp);
          sameDayPlainPrintingReady += ready;
        }
      }
    } else {
      const allPpConds = [...andBase];
      if (effectiveLpStartDate && !activeOpening) allPpConds.push({ planDate: { $gte: effectiveLpStartDate } });
      if (endOfDay) allPpConds.push({ planDate: { $lte: endOfDay } });
      if (excludeIds.length > 0) allPpConds.push({ _id: { $nin: excludeIds } });

      const allPrintingQuery = {
        isDeleted: { $ne: true },
        coatingShade: { $regex: /^PLAIN$/i },
        $and: allPpConds
      };

      const batchedPrintingDocsAll = canUsePlanBatch({ stockContext: options.stockContext, companyId: srcObjectId, key: 'printingPlanDocs', session })
        ? options.stockContext.get('printingPlanDocs')
        : null;
      const allPrintingPlans = batchedPrintingDocsAll
        ? batchedPrintingDocsAll.filter(d => matchesBatchedPlan(d, { srcObjectId, bp, minDate: activeOpening ? null : effectivePpStartDate, maxDate: endOfDay, excludeIds, isPrinting: true }))
        : await inSession(PrintingPlan.find(allPrintingQuery), session).lean();
      for (const pp of allPrintingPlans) {
        if (!isStockMovementAfterOpening(pp, asOfDate, importTime)) continue;
        priorPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bp);
        priorPlainPrintingReady += await getPlanLineAllocation(pp, bp, srcObjectId, true, session, { openingTime: importTime });
      }
    }

    const shayonaUseOut = await getShayonaUseOutTotal(srcObjectId, bp._id, { asOfDate, endOfDay, importTime, session });
    const baseOpening = activeOpening ? Number(activeOpening.qty) || 0 : 0;
    const openingStock = baseOpening + totalIncoming - shayonaUseOut - priorCoatingCompleted - priorCoatingRejected - priorPlainPrintingReady - priorPlainPrintingRejected;
    const available = openingStock - sameDayCoated - sameDayCoatingRejected - sameDayPlainPrintingReady - sameDayPlainPrintingRejected;
    const remaining = openingStock - allSameDayCoated - allSameDayPlainPrintingReady;

    return {
      companyId: srcObjectId,
      companyName,
      openingStock,
      available,
      remaining,
      sameDayCoated,
      sameDayPrinted: sameDayPlainPrintingReady,
      activeOpeningQty: activeOpening ? activeOpening.qty : null,
      asOfDate: activeOpening ? asOfDate : null,
      openingImportTime: activeOpening
        ? (activeOpening.importedAt || activeOpening.updatedAt || activeOpening.createdAt || null)
        : null,
      isPriorToOpening: Boolean(activeOpening && endOfDay && endOfDay < asOfDate),
      hasTrackingStart: true,
      noTrackingStart: false
    };
  }

  let combinedSameDayPrinted = 0;
  let combinedRemaining = 0;

  const targetCompanyId = (companyIdOrSources && typeof companyIdOrSources === 'object' && companyIdOrSources.companyId)
    ? companyIdOrSources.companyId
    : (validSourceObjIds.length > 0 ? validSourceObjIds[0] : null);

  const poolBottles = await getPoolBottles(targetCompanyId, bp, session);
  const hasConnections = Array.isArray(poolBottles) && poolBottles.length > 1;

  async function computeMemberSource(bMember, srcObjectId, companyName) {
    if (options.forOldStock) {
      // Preserved legacy formula for financial-year OLD STOCK calculation
      const { bottleMatchCondition: memberMatchCond } = buildBottleRegexes(bMember);
      const incomingQuery = {
        isDeleted: { $ne: true },
        'items.bottleId': bMember._id
      };
      if (srcObjectId) incomingQuery.billToId = srcObjectId;
      if (endOfDay) incomingQuery.documentDate = { $lte: endOfDay };
      const incomingDocs = canUseIncomingBatch({ stockContext: options.stockContext, companyId: srcObjectId, bottleId: bp._id, session })
        ? options.stockContext.get('incomingStockDocs').filter(doc => {
          if (srcObjectId && String(doc.billToId) !== String(srcObjectId)) return false;
          if (!doc.items?.some(it => it.bottleId && String(it.bottleId) === String(bMember._id))) return false;
          if (asOfDate) {
            if (importTime) {
              if (!doc.createdAt || new Date(doc.createdAt) <= new Date(importTime)) return false;
              if (endOfDay && doc.documentDate && new Date(doc.documentDate) > endOfDay) return false;
            } else {
              if (!doc.documentDate || new Date(doc.documentDate) < asOfDate) return false;
              if (endOfDay && new Date(doc.documentDate) > endOfDay) return false;
            }
          } else if (endOfDay) {
            if (doc.documentDate && new Date(doc.documentDate) > endOfDay) return false;
          }
          return true;
        })
        : await inSession(Incoming.find(incomingQuery), session).lean();
      const incomings = incomingDocs;
      let totalIncoming = 0;
      for (const inc of incomings) {
        for (const item of (inc.items || [])) {
          if (item.bottleId && item.bottleId.toString() === bMember._id.toString()) {
            totalIncoming += Number(item.totalQty) || (Number(item.qty) * Number(item.box || 1)) || 0;
          }
        }
      }
      let priorCoatingCompleted = 0;
      let sameDayCoated = 0;
      let priorCoatingRejected = 0;
      let sameDayCoatingRejected = 0;
      let allSameDayCoated = 0;
      const lpQueryOr = [
        memberMatchCond,
        { 'qtyEntries.bottleId': bMember._id },
        { 'qtyEntries.bottleName': new RegExp('^' + escapeRegex(bMember.plainBottleName || bMember.bottleName) + '$', 'i') },
        { 'stockAllocation.bottleId': bMember._id },
        { 'stockAllocation.bottleName': new RegExp('^' + escapeRegex(bMember.plainBottleName || bMember.bottleName) + '$', 'i') }
      ];
      if (startOfDay && endOfDay) {
        const priorLpQuery = { isDeleted: { $ne: true }, $or: lpQueryOr, planDate: { $lt: startOfDay } };
        if (excludeIds.length > 0) priorLpQuery._id = { $nin: excludeIds };
        const priorPlans = await inSession(LacquerPlan.find(priorLpQuery), session).lean();
        for (const lp of priorPlans) {
          priorCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bMember);
          priorCoatingCompleted += await getPlanLineAllocation(lp, bMember, srcObjectId, false, session, { openingTime: importTime });
        }
        const sameDayLpQuery = { isDeleted: { $ne: true }, $or: lpQueryOr, planDate: { $gte: startOfDay, $lte: endOfDay } };
        const sameDayPlans = await inSession(LacquerPlan.find(sameDayLpQuery), session).lean();
        for (const lp of sameDayPlans) {
          const coated = await getPlanLineAllocation(lp, bMember, srcObjectId, false, session, { openingTime: importTime });
          allSameDayCoated += coated;
          const isExcluded = excludeIds.some(id => id.toString() === lp._id.toString());
          if (!isExcluded) {
            sameDayCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bMember);
            sameDayCoated += coated;
          }
        }
      } else {
        const allLpQuery = { isDeleted: { $ne: true }, $or: lpQueryOr };
        if (endOfDay) allLpQuery.planDate = { $lte: endOfDay };
        if (excludeIds.length > 0) allLpQuery._id = { $nin: excludeIds };
        const allPlans = await inSession(LacquerPlan.find(allLpQuery), session).lean();
        for (const lp of allPlans) {
          priorCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bMember);
          priorCoatingCompleted += await getPlanLineAllocation(lp, bMember, srcObjectId, false, session, { openingTime: importTime });
        }
      }
      let priorPlainPrintingReady = 0;
      let sameDayPlainPrintingReady = 0;
      let priorPlainPrintingRejected = 0;
      let sameDayPlainPrintingRejected = 0;
      let allSameDayPlainPrintingReady = 0;
      const ppQueryOr = [
        memberMatchCond,
        { 'qtyEntries.bottleId': bMember._id },
        { 'qtyEntries.bottleName': new RegExp('^' + escapeRegex(bMember.plainBottleName || bMember.bottleName) + '$', 'i') },
        { 'stockAllocation.bottleId': bMember._id },
        { 'stockAllocation.bottleName': new RegExp('^' + escapeRegex(bMember.plainBottleName || bMember.bottleName) + '$', 'i') }
      ];
      if (startOfDay && endOfDay) {
        const priorPpQuery = { isDeleted: { $ne: true }, coatingShade: { $regex: /^PLAIN$/i }, $or: ppQueryOr, planDate: { $lt: startOfDay } };
        if (excludeIds.length > 0) priorPpQuery._id = { $nin: excludeIds };
        const priorPrintingPlans = await inSession(PrintingPlan.find(priorPpQuery), session).lean();
        for (const pp of priorPrintingPlans) {
          priorPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bMember);
          priorPlainPrintingReady += await getPlanLineAllocation(pp, bMember, srcObjectId, true, session, { openingTime: importTime });
        }
        const sameDayPpQuery = { isDeleted: { $ne: true }, coatingShade: { $regex: /^PLAIN$/i }, $or: ppQueryOr, planDate: { $gte: startOfDay, $lte: endOfDay } };
        const sameDayPrintingPlans = await inSession(PrintingPlan.find(sameDayPpQuery), session).lean();
        for (const pp of sameDayPrintingPlans) {
          sameDayPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bMember);
          const ready = await getPlanLineAllocation(pp, bMember, srcObjectId, true, session, { openingTime: importTime });
          allSameDayPlainPrintingReady += ready;
          const isExcluded = excludeIds.some(id => id.toString() === pp._id.toString());
          if (!isExcluded) sameDayPlainPrintingReady += ready;
        }
      } else {
        const allPpQuery = { isDeleted: { $ne: true }, coatingShade: { $regex: /^PLAIN$/i }, $or: ppQueryOr };
        if (endOfDay) allPpQuery.planDate = { $lte: endOfDay };
        if (excludeIds.length > 0) allPpQuery._id = { $nin: excludeIds };
        const allPrintingPlans = await inSession(PrintingPlan.find(allPpQuery), session).lean();
        for (const pp of allPrintingPlans) {
          priorPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bMember);
          priorPlainPrintingReady += await getPlanLineAllocation(pp, bMember, srcObjectId, true, session, { openingTime: importTime });
        }
      }
      const shayonaUseOut = await getShayonaUseOutTotal(srcObjectId, bp._id, { asOfDate: null, endOfDay, session });
      const openingStock = totalIncoming - shayonaUseOut - priorCoatingCompleted - priorCoatingRejected - priorPlainPrintingReady - priorPlainPrintingRejected;
      const available = openingStock - sameDayCoated - sameDayCoatingRejected - sameDayPlainPrintingReady - sameDayPlainPrintingRejected;
      const remaining = openingStock - allSameDayCoated - allSameDayPlainPrintingReady;
      return {
        bottleId: bMember._id,
        bottleName: bMember.plainBottleName || bMember.bottleName,
        bottlePerBox: bMember.bottlePerBox || null,
        boxWeight: bMember.boxWeight || null,
        openingStock,
        available,
        remaining,
        sameDayCoated,
        sameDayPrinted: sameDayPlainPrintingReady
      };
    }

    // Check active OpeningStock for this company & member, then apply a newer manual baseline.
    let activeOpening = await resolveActiveOpeningStock(srcObjectId, bMember, session, options);
    const manualPlainOpening = await resolveManualPlainStockOpening(srcObjectId, bMember, endOfDay, session);
    if (manualPlainOpening) activeOpening = manualPlainOpening;

    const asOfDate = activeOpening ? new Date(activeOpening.asOfDate) : null;
    if (asOfDate) asOfDate.setUTCHours(0, 0, 0, 0);

    // Date before asOfDate: shows opening qty, no change, history days not tracked
    const importTime = activeOpening ? (activeOpening.importedAt || activeOpening.updatedAt || activeOpening.createdAt) : null;

    let earliestIncomingDate = null;
    if (!activeOpening) {
      earliestIncomingDate = await getEarliestNonImportedIncomingDate(bMember._id, srcObjectId, session);
      if (!earliestIncomingDate) {
        return {
          bottleId: bMember._id,
          bottleName: bMember.plainBottleName || bMember.bottleName,
          bottlePerBox: bMember.bottlePerBox || null,
          boxWeight: bMember.boxWeight || null,
          openingStock: 0,
          available: 0,
          remaining: 0,
          sameDayCoated: 0,
          sameDayPrinted: 0,
          activeOpeningQty: null,
          asOfDate: null,
          openingImportTime: activeOpening
            ? (activeOpening.importedAt || activeOpening.updatedAt || activeOpening.createdAt || null)
            : null,
          isPriorToOpening: false,
          hasTrackingStart: false,
          noTrackingStart: true
        };
      }
    }

    if (activeOpening && endOfDay && endOfDay < asOfDate) {
      const hasNewerIncoming = importTime ? await inSession(Incoming.exists({
        isDeleted: { $ne: true },
        isImported: { $ne: true },
        'items.bottleId': bMember._id,
        ...(srcObjectId ? { billToId: srcObjectId } : {}),
        createdAt: { $gt: importTime }
      }), session) : false;

      if (!hasNewerIncoming) {
        const opQty = Number(activeOpening.qty) || 0;
        return {
          bottleId: bMember._id,
          bottleName: bMember.plainBottleName || bMember.bottleName,
          bottlePerBox: bMember.bottlePerBox || null,
          boxWeight: bMember.boxWeight || null,
          openingStock: opQty,
          available: opQty,
          remaining: opQty,
          sameDayCoated: 0,
          sameDayPrinted: 0,
          isPriorToOpening: true,
          asOfDate
        };
      }
    }

    const { bottleMatchCondition: memberMatchCond } = buildBottleRegexes(bMember);
    const incomingQuery = {
      isDeleted: { $ne: true },
      isImported: { $ne: true },
      'items.bottleId': bMember._id
    };
    if (srcObjectId) incomingQuery.billToId = srcObjectId;
    if (asOfDate) {
      if (importTime) {
        incomingQuery.createdAt = { $gt: new Date(importTime) };
        if (endOfDay) {
          incomingQuery.documentDate = { $lte: endOfDay };
        }
      } else {
        incomingQuery.documentDate = { $gte: asOfDate };
        if (endOfDay) incomingQuery.documentDate.$lte = endOfDay;
      }
    } else if (endOfDay) {
      incomingQuery.documentDate = { $lte: endOfDay };
    }

    const incomingDocs = canUseIncomingBatch({ stockContext: options.stockContext, companyId: srcObjectId, bottleId: bp._id, session })
      ? options.stockContext.get('incomingStockDocs').filter(doc => {
        if (srcObjectId && String(doc.billToId) !== String(srcObjectId)) return false;
        if (!doc.items?.some(it => it.bottleId && String(it.bottleId) === String(bMember._id))) return false;
        if (asOfDate) {
          if (importTime) {
            if (!doc.createdAt || new Date(doc.createdAt) <= new Date(importTime)) return false;
            if (endOfDay && doc.documentDate && new Date(doc.documentDate) > endOfDay) return false;
          } else {
            if (!doc.documentDate || new Date(doc.documentDate) < asOfDate) return false;
            if (endOfDay && new Date(doc.documentDate) > endOfDay) return false;
          }
        } else if (endOfDay) {
          if (doc.documentDate && new Date(doc.documentDate) > endOfDay) return false;
        }
        return true;
      })
      : await inSession(Incoming.find(incomingQuery), session).lean();
    const incomings = incomingDocs;
    let totalIncoming = 0;
    for (const inc of incomings) {
      for (const item of (inc.items || [])) {
        if (item.bottleId && item.bottleId.toString() === bMember._id.toString()) {
          totalIncoming += Number(item.totalQty) || (Number(item.qty) * Number(item.box || 1)) || 0;
        }
      }
    }

    const plainStockQuery = {
      type: "plain_stock",
      bottleId: bMember._id,
      isDeleted: { $ne: true }
    };
    if (srcObjectId) plainStockQuery.companyId = srcObjectId;
    if (asOfDate) {
      if (manualPlainOpening?.entryId) {
        const sameDayAfterEdit = { date: asOfDate };
        if (importTime) sameDayAfterEdit.createdAt = { $gt: new Date(importTime) };
        const laterDay = { date: { $gt: asOfDate } };
        if (endOfDay) laterDay.date.$lte = endOfDay;
        plainStockQuery.$and = [
          { _id: { $ne: manualPlainOpening.entryId } },
          { $or: [laterDay, sameDayAfterEdit] }
        ];
      } else if (importTime) {
        plainStockQuery.createdAt = { $gt: new Date(importTime) };
        if (endOfDay) plainStockQuery.date = { $lte: endOfDay };
      } else {
        plainStockQuery.date = { $gte: asOfDate };
        if (endOfDay) plainStockQuery.date.$lte = endOfDay;
      }
    } else if (endOfDay) {
      plainStockQuery.date = { $lte: endOfDay };
    }
    const plainStockEntries = await inSession(SummaryStockEntry.find(plainStockQuery), session).lean();
    for (const entry of plainStockEntries) {
      totalIncoming += Number(entry.qty) || 0;
    }

    let priorCoatingCompleted = 0;
    let sameDayCoated = 0;
    let priorCoatingRejected = 0;
    let sameDayCoatingRejected = 0;
    let allSameDayCoated = 0;

    const lpQueryOr = [
      memberMatchCond,
      { 'qtyEntries.bottleId': bMember._id },
      { 'qtyEntries.bottleName': new RegExp('^' + escapeRegex(bMember.plainBottleName || bMember.bottleName) + '$', 'i') },
      { 'stockAllocation.bottleId': bMember._id },
      { 'stockAllocation.bottleName': new RegExp('^' + escapeRegex(bMember.plainBottleName || bMember.bottleName) + '$', 'i') }
    ];

    const effectiveLpStartDate = asOfDate || earliestIncomingDate;

    if (startOfDay && endOfDay) {
      const priorLpConds = [{ $or: lpQueryOr }, { planDate: { $lt: startOfDay } }];
      if (effectiveLpStartDate) {
        priorLpConds.push({ planDate: { $gte: effectiveLpStartDate } });
      }
      const priorLpQuery = {
        isDeleted: { $ne: true },
        $and: priorLpConds
      };
      if (excludeIds.length > 0) priorLpQuery._id = { $nin: excludeIds };
      const priorPlans = (!effectiveLpStartDate || startOfDay > effectiveLpStartDate)
        ? await inSession(LacquerPlan.find(priorLpQuery), session).lean()
        : [];
      for (const lp of priorPlans) {
        if (!isStockMovementAfterOpening(lp, asOfDate, importTime)) continue;
        priorCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bMember);
        priorCoatingCompleted += await getPlanLineAllocation(lp, bMember, srcObjectId, false, session, { openingTime: importTime });
      }

      const sameDayMinDate = effectiveLpStartDate && effectiveLpStartDate > startOfDay ? effectiveLpStartDate : startOfDay;
      const sameDayLpQuery = {
        isDeleted: { $ne: true },
        $or: lpQueryOr,
        planDate: { $gte: sameDayMinDate, $lte: endOfDay }
      };
      const sameDayPlans = (sameDayMinDate <= endOfDay)
        ? await inSession(LacquerPlan.find(sameDayLpQuery), session).lean()
        : [];
      for (const lp of sameDayPlans) {
        if (!isStockMovementAfterOpening(lp, asOfDate, importTime)) continue;
        const coated = await getPlanLineAllocation(lp, bMember, srcObjectId, false, session, { openingTime: importTime });
        allSameDayCoated += coated;
        const isExcluded = excludeIds.some(id => id.toString() === lp._id.toString());
        if (!isExcluded) {
          sameDayCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bMember);
          sameDayCoated += coated;
        }
      }
    } else {
      const allLpConds = [{ $or: lpQueryOr }];
      if (effectiveLpStartDate) allLpConds.push({ planDate: { $gte: effectiveLpStartDate } });
      if (endOfDay) allLpConds.push({ planDate: { $lte: endOfDay } });
      if (excludeIds.length > 0) allLpConds.push({ _id: { $nin: excludeIds } });

      const allLpQuery = {
        isDeleted: { $ne: true },
        $and: allLpConds
      };
      const allPlans = await inSession(LacquerPlan.find(allLpQuery), session).lean();
      for (const lp of allPlans) {
        if (!isStockMovementAfterOpening(lp, asOfDate, importTime)) continue;
        priorCoatingRejected += getStockRejectionQtyForCompany(lp, srcObjectId, bMember);
        priorCoatingCompleted += await getPlanLineAllocation(lp, bMember, srcObjectId, false, session, { openingTime: importTime });
      }
    }

    let priorPlainPrintingReady = 0;
    let sameDayPlainPrintingReady = 0;
    let priorPlainPrintingRejected = 0;
    let sameDayPlainPrintingRejected = 0;
    let allSameDayPlainPrintingReady = 0;

    const ppQueryOr = [
      memberMatchCond,
      { 'qtyEntries.bottleId': bMember._id },
      { 'qtyEntries.bottleName': new RegExp('^' + escapeRegex(bMember.plainBottleName || bMember.bottleName) + '$', 'i') },
      { 'stockAllocation.bottleId': bMember._id },
      { 'stockAllocation.bottleName': new RegExp('^' + escapeRegex(bMember.plainBottleName || bMember.bottleName) + '$', 'i') }
    ];

    if (startOfDay && endOfDay) {
      const priorPpConds = [
        { coatingShade: { $regex: /^PLAIN$/i } },
        { $or: ppQueryOr },
        { planDate: { $lt: startOfDay } }
      ];
      if (effectiveLpStartDate) {
        priorPpConds.push({ planDate: { $gte: effectiveLpStartDate } });
      }
      const priorPpQuery = {
        isDeleted: { $ne: true },
        $and: priorPpConds
      };
      if (excludeIds.length > 0) priorPpQuery._id = { $nin: excludeIds };
      const priorPrintingPlans = (!effectiveLpStartDate || startOfDay > effectiveLpStartDate)
        ? await inSession(PrintingPlan.find(priorPpQuery), session).lean()
        : [];
      for (const pp of priorPrintingPlans) {
        if (!isStockMovementAfterOpening(pp, asOfDate, importTime)) continue;
        priorPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bMember);
        priorPlainPrintingReady += await getPlanLineAllocation(pp, bMember, srcObjectId, true, session, { openingTime: importTime });
      }

      const sameDayMinDate = effectiveLpStartDate && effectiveLpStartDate > startOfDay ? effectiveLpStartDate : startOfDay;
      const sameDayPpQuery = {
        isDeleted: { $ne: true },
        coatingShade: { $regex: /^PLAIN$/i },
        $or: ppQueryOr,
        planDate: { $gte: sameDayMinDate, $lte: endOfDay }
      };
      const sameDayPrintingPlans = (sameDayMinDate <= endOfDay)
        ? await inSession(PrintingPlan.find(sameDayPpQuery), session).lean()
        : [];
      for (const pp of sameDayPrintingPlans) {
        if (!isStockMovementAfterOpening(pp, asOfDate, importTime)) continue;
        sameDayPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bMember);
        const ready = await getPlanLineAllocation(pp, bMember, srcObjectId, true, session, { openingTime: importTime });
        allSameDayPlainPrintingReady += ready;
        const isExcluded = excludeIds.some(id => id.toString() === pp._id.toString());
        if (!isExcluded) {
          sameDayPlainPrintingReady += ready;
        }
      }
    } else {
      const allPpConds = [
        { coatingShade: { $regex: /^PLAIN$/i } },
        { $or: ppQueryOr }
      ];
      if (effectiveLpStartDate) allPpConds.push({ planDate: { $gte: effectiveLpStartDate } });
      if (endOfDay) allPpConds.push({ planDate: { $lte: endOfDay } });
      if (excludeIds.length > 0) allPpConds.push({ _id: { $nin: excludeIds } });

      const allPpQuery = {
        isDeleted: { $ne: true },
        $and: allPpConds
      };
      const allPrintingPlans = await inSession(PrintingPlan.find(allPpQuery), session).lean();
      for (const pp of allPrintingPlans) {
        if (!isStockMovementAfterOpening(pp, asOfDate, importTime)) continue;
        priorPlainPrintingRejected += getPrintingReadyRejectionQtyForCompany(pp, srcObjectId, bMember);
        priorPlainPrintingReady += await getPlanLineAllocation(pp, bMember, srcObjectId, true, session, { openingTime: importTime });
      }
    }

    const shayonaUseOut = await getShayonaUseOutTotal(srcObjectId, bMember._id, { asOfDate, endOfDay, importTime, session });
    const baseOpening = activeOpening ? Number(activeOpening.qty) || 0 : 0;
    const openingStock = baseOpening + totalIncoming - shayonaUseOut - priorCoatingCompleted - priorCoatingRejected - priorPlainPrintingReady - priorPlainPrintingRejected;
    const available = openingStock - sameDayCoated - sameDayCoatingRejected - sameDayPlainPrintingReady - sameDayPlainPrintingRejected;
    const remaining = openingStock - allSameDayCoated - allSameDayPlainPrintingReady;

    return {
      bottleId: bMember._id,
      bottleName: bMember.plainBottleName || bMember.bottleName,
      bottlePerBox: bMember.bottlePerBox || null,
      boxWeight: bMember.boxWeight || null,
      openingStock,
      available,
      remaining,
      sameDayCoated,
      sameDayPrinted: sameDayPlainPrintingReady,
      activeOpeningQty: activeOpening ? activeOpening.qty : null,
      asOfDate: activeOpening ? asOfDate : null,
      openingImportTime: importTime || null,
      isPriorToOpening: Boolean(activeOpening && endOfDay && endOfDay < asOfDate),
      hasTrackingStart: true,
      noTrackingStart: false
    };
  }

  async function getCompanyBottlesWithRecords(companyObjId, candidateBottles) {
    if (!companyObjId || !Array.isArray(candidateBottles) || candidateBottles.length === 0) return [];
    const candidateIds = candidateBottles.map(b => b._id).filter(Boolean);
    if (!candidateIds.length) return [];

    const incQuery = {
      isDeleted: { $ne: true },
      isImported: { $ne: true },
      billToId: companyObjId,
      'items.bottleId': candidateIds.length === 1 ? candidateIds[0] : { $in: candidateIds }
    };
    if (endOfDay) {
      incQuery.$or = [{ documentDate: { $lte: endOfDay } }, { date: { $lte: endOfDay } }];
    }
    const [incBottleIds, opBottleIds, manualBottleIds] = await Promise.all([
      inSession(Incoming.distinct('items.bottleId', incQuery), session),
      inSession(OpeningStock.distinct('bottleId', {
        company: companyObjId,
        bottleId: candidateIds.length === 1 ? candidateIds[0] : { $in: candidateIds },
        isActive: true
      }), session),
      inSession(SummaryStockEntry.distinct('bottleId', {
        type: 'plain_stock',
        companyId: companyObjId,
        bottleId: candidateIds.length === 1 ? candidateIds[0] : { $in: candidateIds },
        isDeleted: { $ne: true },
        ...(endOfDay ? { date: { $lte: endOfDay } } : {})
      }), session)
    ]);
    const matchedIdSet = new Set([
      ...(incBottleIds || []).map(id => id.toString()),
      ...(opBottleIds || []).map(id => id.toString()),
      ...(manualBottleIds || []).map(id => id.toString())
    ]);
    return candidateBottles.filter(b => matchedIdSet.has(b._id.toString()));
  }

  for (const srcStr of sourceIdStrings) {
    const srcObjectId = srcStr && mongoose.Types.ObjectId.isValid(srcStr) ? new mongoose.Types.ObjectId(srcStr) : null;
    const companyName = srcStr ? (companyNameMap.get(srcStr) || 'Unknown') : 'All Companies';

    const isOrderOwner = !targetCompanyId || (srcObjectId && srcObjectId.toString() === targetCompanyId.toString());
    let srcPoolBottles = [bp];
    if (options.singleBottleOnly) {
      srcPoolBottles = [bp];
    } else if (isOrderOwner) {
      srcPoolBottles = hasConnections ? poolBottles : [bp];
    } else if (srcObjectId) {
      const matched = await getCompanyBottlesWithRecords(srcObjectId, poolBottles);
      srcPoolBottles = matched;
    }
    const srcHasConn = !options.singleBottleOnly && (hasConnections || srcPoolBottles.length > 1);

    if (srcHasConn) {
      let srcOpening = 0;
      let srcAvailable = 0;
      let srcRemaining = 0;
      let srcSameDayCoated = 0;
      let srcSameDayPrinted = 0;
      const bottleBreakdown = [];

      for (const bMember of srcPoolBottles) {
        const mRes = await computeMemberSource(bMember, srcObjectId, companyName);
        srcOpening += mRes.openingStock;
        srcAvailable += mRes.available;
        srcRemaining += mRes.remaining;
        srcSameDayCoated += mRes.sameDayCoated;
        srcSameDayPrinted += mRes.sameDayPrinted;
        bottleBreakdown.push(mRes);
      }

      combinedOpening += srcOpening;
      combinedSameDayCoated += srcSameDayCoated;
      combinedSameDayPrinted += srcSameDayPrinted;
      combinedAvailable += srcAvailable;
      combinedRemaining += srcRemaining;

      if (srcObjectId) {
        sourcesBreakdown.push({
          companyId: srcObjectId,
          companyName,
          openingStock: srcOpening,
          available: srcAvailable,
          remaining: srcRemaining,
          sameDayCoated: srcSameDayCoated,
          sameDayPrinted: srcSameDayPrinted,
          openingImportTime: bottleBreakdown.find(item => item.openingImportTime)?.openingImportTime || null,
          bottleBreakdown
        });
      }
    } else {
      const sRes = await computeSingleSource(srcObjectId, companyName);
      combinedOpening += sRes.openingStock;
      combinedSameDayCoated += sRes.sameDayCoated;
      combinedSameDayPrinted += (sRes.sameDayPrinted || 0);
      combinedAvailable += sRes.available;
      combinedRemaining += sRes.remaining;
      if (srcObjectId) {
        sourcesBreakdown.push({
          ...sRes,
          openingImportTime: sRes.openingImportTime || sRes.asOfDate || null,
          bottleBreakdown: [{
            bottleId: bp._id,
            bottleName: bp.plainBottleName || bp.bottleName,
            bottlePerBox: bp.bottlePerBox || bp.boxQty || null,
            boxWeight: bp.boxWeight || null,
            openingStock: sRes.openingStock,
            available: sRes.available,
            remaining: sRes.remaining,
            sameDayCoated: sRes.sameDayCoated,
            sameDayPrinted: sRes.sameDayPrinted || 0
          }]
        });
      }
    }
  }

  // Stock suppliers and eligible incoming companies
  const incomingCompanies = await getCompaniesWithBottleIncoming(
    poolBottles,
    endOfDay,
    session,
    options.includeNonSupplierSources === true
  );
  const eligibleSources = [];
  for (const supplier of incomingCompanies) {
    let found = sourcesBreakdown.find(s => s.companyId && s.companyId.toString() === supplier._id.toString());
    if (!found) {
      const supPoolBottles = await getCompanyBottlesWithRecords(supplier._id, poolBottles);
      if (supPoolBottles.length === 0) continue;
      const supHasConn = hasConnections || supPoolBottles.length > 1;

      let sOp = 0, sAv = 0, sRem = 0, sCoated = 0, sPrinted = 0;
      if (supHasConn) {
        const bBreak = [];
        for (const bMember of supPoolBottles) {
          const mRes = await computeMemberSource(bMember, supplier._id, supplier.name);
          sOp += mRes.openingStock;
          sAv += mRes.available;
          sRem += mRes.remaining;
          sCoated += mRes.sameDayCoated;
          sPrinted += mRes.sameDayPrinted;
          bBreak.push(mRes);
        }
        found = {
          companyId: supplier._id,
          companyName: supplier.name,
          openingStock: sOp,
          available: sAv,
          remaining: sRem,
          sameDayCoated: sCoated,
          sameDayPrinted: sPrinted,
          bottleBreakdown: bBreak
        };
      } else {
        const sRes = await computeSingleSource(supplier._id, supplier.name);
        sOp = sRes.openingStock;
        sAv = sRes.available;
        sRem = sRes.remaining;
        sCoated = sRes.sameDayCoated;
        sPrinted = sRes.sameDayPrinted || 0;
        found = {
          companyId: supplier._id,
          companyName: supplier.name,
          openingStock: sOp,
          available: sAv,
          remaining: sRem,
          sameDayCoated: sCoated,
          sameDayPrinted: sPrinted,
          bottleBreakdown: [{
            bottleId: bp._id,
            bottleName: bp.plainBottleName || bp.bottleName,
            bottlePerBox: bp.bottlePerBox || bp.boxQty || null,
            boxWeight: bp.boxWeight || null,
            openingStock: sOp,
            available: sAv,
            remaining: sRem,
            sameDayCoated: sCoated,
            sameDayPrinted: sPrinted
          }]
        };
      }
    }
    eligibleSources.push({
      companyId: supplier._id.toString(),
      companyName: supplier.name,
      available: found ? found.available : 0,
      remaining: found ? found.remaining : 0,
      openingStock: found ? found.openingStock : 0,
      hasIncoming: true,
      isStockSupplier: supplier.isStockSupplier === true,
      bottleBreakdown: found?.bottleBreakdown || []
    });
  }
  const eligibleSuppliersList = eligibleSources.filter(source => source.isStockSupplier);
  const eligibleIncomingCompanies = options.includeNonSupplierSources === true
    ? eligibleSources.filter(source => !source.isStockSupplier)
    : [];
  const resObj = {
    openingStock: combinedOpening,
    openingImportTime: sourcesBreakdown.find(source => source.openingImportTime)?.openingImportTime || null,
    plainStock: combinedAvailable,
    available: combinedAvailable,
    remaining: combinedRemaining,
    totalStock: combinedOpening,
    sameDayCoated: combinedSameDayCoated,
    sameDayPrinted: combinedSameDayPrinted,
    sources: sourcesBreakdown,
    hasSuppliers: eligibleSuppliersList.length > 0,
    eligibleSuppliers: eligibleSuppliersList,
    eligibleIncomingCompanies,
    hasConnections,
    connectedBottles: (poolBottles || []).map(b => ({
      _id: b._id,
      plainBottleName: b.plainBottleName || b.bottleName,
      bottleName: b.bottleName || b.plainBottleName,
      bottlePerBox: b.bottlePerBox || null,
      boxWeight: b.boxWeight || null
    }))
  };
  const rowCompId = (companyIdOrSources && typeof companyIdOrSources === 'object' && companyIdOrSources.companyId)
    ? companyIdOrSources.companyId
    : (validSourceObjIds.length > 0 ? validSourceObjIds[0] : null);

  const allLinesSourcesMap = new Map();
  for (const s of (sourcesBreakdown || [])) {
    const sId = (s.companyId?._id || s.companyId)?.toString();
    if (sId) allLinesSourcesMap.set(sId, s);
  }
  for (const s of (eligibleSources || [])) {
    const sId = (s.companyId?._id || s.companyId)?.toString();
    if (sId && !allLinesSourcesMap.has(sId)) {
      allLinesSourcesMap.set(sId, s);
    }
  }
  const allLinesSources = Array.from(allLinesSourcesMap.values());

  resObj.lines = buildSourceBottleLines({
    sources: allLinesSources,
    rowCompanyId: rowCompId,
    rowBottleId: bp._id,
    connectedBottles: poolBottles
  });

  const ownLines = (resObj.lines || []).filter(l => l.companyId && rowCompId && l.companyId.toString() === rowCompId.toString());
  const poolLines = ownLines.length > 0 ? ownLines : (resObj.lines || []);
  const poolAvailable = poolLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0);
  const poolOpening = poolLines.reduce((sum, l) => sum + (Number(l.openingStock) || 0), 0);
  const poolRemaining = poolLines.reduce((sum, l) => sum + (Number(l.remaining) || 0), 0);

  const defaultLines = (resObj.lines || []).filter(l => l.isDefault);
  const defaultAvailable = defaultLines.length > 0
    ? defaultLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0)
    : poolAvailable;
  const defaultOpening = defaultLines.length > 0
    ? defaultLines.reduce((sum, l) => sum + (Number(l.openingStock) || 0), 0)
    : poolOpening;
  const defaultRemaining = defaultLines.length > 0
    ? defaultLines.reduce((sum, l) => sum + (Number(l.remaining) || 0), 0)
    : poolRemaining;

  resObj.defaultAvailable = defaultAvailable;
  resObj.defaultOpening = defaultOpening;
  resObj.defaultRemaining = defaultRemaining;
  resObj.combinedAvailable = poolAvailable;
  resObj.combinedOpening = poolOpening;
  resObj.combinedRemaining = poolRemaining;

  resObj.plainStock = poolAvailable;
  resObj.available = poolAvailable;
  resObj.openingStock = poolOpening;
  resObj.remaining = poolRemaining;

  const isPriorToOpening = (sourcesBreakdown || []).some(s => s.isPriorToOpening);
  resObj.isPriorToOpening = isPriorToOpening;
  const noTrackingStart = (resObj.lines && resObj.lines.length > 0)
    ? resObj.lines.every(l => l.noTrackingStart)
    : (sourcesBreakdown.length > 0 ? sourcesBreakdown.every(s => s.noTrackingStart) : false);
  resObj.noTrackingStart = noTrackingStart;
  resObj.hasTrackingStart = !noTrackingStart;

  resObj[Symbol.toPrimitive] = function (hint) {
    if (hint === 'string') return String(poolAvailable);
    return poolAvailable;
  };
  resObj.valueOf = function () {
    return poolAvailable;
  };

  return resObj;
}

/**
 * Preserved stock function for financial-year OLD STOCK row calculation.
 * Keeps today's exact formula so financial-year OLD STOCK is identical before and after.
 */
async function computeLivePlainStockForOldStock(bottleIdOrName, companyIdOrSources = null, targetDate = null, excludePlanIds = null, session = null, options = {}) {
  return computeLivePlainStock(bottleIdOrName, companyIdOrSources, targetDate, excludePlanIds, session, {
    ...options,
    forOldStock: true
  });
}

/**
 * Replays stock allocations for a bottle starting from startDate across all involved companies.
 * Day isolation: Plans with planDate < startDate are NEVER updated.
 */
async function replayStockAllocations(bottleRef, startDate, extraCompanyIds = [], userId = null, session = null, options = {}) {
  try {
    const bp = await resolveBottlePerBoxDoc(bottleRef, session);
    if (!bp) return { success: false, message: "Bottle not found" };

    const { bottleMatchCondition } = buildBottleRegexes(bp);

    const startCutoff = new Date(startDate);
    startCutoff.setUTCHours(0, 0, 0, 0);

    // 1. Fetch future plans (>= startCutoff)
    const [futureLacquer, futurePrinting] = await Promise.all([
      inSession(LacquerPlan.find({ isDeleted: false, $and: [bottleMatchCondition, { planDate: { $gte: startCutoff } }] }), session).lean(),
      inSession(PrintingPlan.find({ isDeleted: false, coatingShade: { $regex: /^PLAIN$/i }, $and: [bottleMatchCondition, { planDate: { $gte: startCutoff } }] }), session).lean()
    ]);

    // 2. Identify all involved company IDs
    const involvedSet = new Set();
    extraCompanyIds.forEach(id => id && involvedSet.add((id._id || id).toString()));

    [...futureLacquer, ...futurePrinting].forEach(p => {
      if (p.companyId) involvedSet.add(p.companyId.toString());
      if (p.canonicalCompanyId) involvedSet.add(p.canonicalCompanyId.toString());
      (p.stockSources || []).forEach(s => s && involvedSet.add((s._id || s).toString()));
      (p.stockAllocation || []).forEach(a => a.companyId && involvedSet.add((a.companyId._id || a.companyId).toString()));
      (p.qtyEntries || []).forEach(entry => {
        (entry.stockAllocation || []).forEach(a => a.companyId && involvedSet.add((a.companyId._id || a.companyId).toString()));
      });
    });

    const involvedCompanyIds = Array.from(involvedSet).filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));

    // 3. Preload all Incomings for involved companies and bp._id
    const incomingsByCompany = new Map();
    const allIncomings = await inSession(Incoming.find({
      isDeleted: false,
      billToId: { $in: involvedCompanyIds },
      'items.bottleId': bp._id
    }).sort({ documentDate: 1 }), session).lean();

    for (const inc of allIncomings) {
      const cid = inc.billToId.toString();
      if (!incomingsByCompany.has(cid)) incomingsByCompany.set(cid, []);
      let itemQty = 0;
      for (const item of (inc.items || [])) {
        if (item.bottleId && item.bottleId.toString() === bp._id.toString()) {
          itemQty += Number(item.totalQty) || (Number(item.qty) * Number(item.box || 1)) || 0;
        }
      }
      incomingsByCompany.get(cid).push({
        date: new Date(inc.documentDate || inc.date || inc.createdAt),
        qty: itemQty
      });
    }

    // 4. Precompute total allocations before startCutoff from plans < startCutoff
    const runningAllocated = new Map(); // cidStr -> number
    for (const cid of involvedCompanyIds) {
      runningAllocated.set(cid.toString(), 0);
    }

    const [priorLacquer, priorPrinting] = await Promise.all([
      inSession(LacquerPlan.find({
        isDeleted: false,
        $and: [
          bottleMatchCondition,
          { planDate: { $lt: startCutoff } },
          {
            $or: [
              { 'stockAllocation.companyId': { $in: involvedCompanyIds } },
              {
                $and: [
                  { $or: [{ canonicalCompanyId: { $in: involvedCompanyIds } }, { companyId: { $in: involvedCompanyIds } }] },
                  { $or: [{ stockAllocation: { $exists: false } }, { stockAllocation: { $size: 0 } }] }
                ]
              }
            ]
          }
        ]
      }), session).lean(),
      inSession(PrintingPlan.find({
        isDeleted: false,
        coatingShade: { $regex: /^PLAIN$/i },
        $and: [
          bottleMatchCondition,
          { planDate: { $lt: startCutoff } },
          {
            $or: [
              { 'stockAllocation.companyId': { $in: involvedCompanyIds } },
              {
                $and: [
                  { companyId: { $in: involvedCompanyIds } },
                  { $or: [{ stockAllocation: { $exists: false } }, { stockAllocation: { $size: 0 } }] }
                ]
              }
            ]
          }
        ]
      }), session).lean()
    ]);

    for (const lp of priorLacquer) {
      if (Array.isArray(lp.stockAllocation) && lp.stockAllocation.length > 0) {
        for (const a of lp.stockAllocation) {
          const cidStr = a.companyId ? a.companyId.toString() : '';
          if (runningAllocated.has(cidStr)) {
            runningAllocated.set(cidStr, runningAllocated.get(cidStr) + (Number(a.qty) || 0));
          }
        }
      } else {
        const cidStr = (lp.canonicalCompanyId || lp.companyId)?.toString();
        if (cidStr && runningAllocated.has(cidStr)) {
          const coatedQty = getStockCoatedQty(lp);
          const carried = Number(lp.carriedFromCoatedQty) || 0;
          runningAllocated.set(cidStr, runningAllocated.get(cidStr) + Math.max(0, coatedQty - carried));
        }
      }
      for (const allocation of getStockRejectionAllocations(lp)) {
        if (runningAllocated.has(allocation.companyId)) {
          runningAllocated.set(allocation.companyId, runningAllocated.get(allocation.companyId) + allocation.qty);
        }
      }
    }

    for (const pp of priorPrinting) {
      if (Array.isArray(pp.stockAllocation) && pp.stockAllocation.length > 0) {
        for (const a of pp.stockAllocation) {
          const cidStr = a.companyId ? a.companyId.toString() : '';
          if (runningAllocated.has(cidStr)) {
            runningAllocated.set(cidStr, runningAllocated.get(cidStr) + (Number(a.qty) || 0));
          }
        }
      } else {
        const cidStr = pp.companyId?.toString();
        if (cidStr && runningAllocated.has(cidStr)) {
          runningAllocated.set(cidStr, runningAllocated.get(cidStr) + (Number(pp.producedQty) || 0));
        }
      }
      for (const allocation of getPrintingReadyRejectionAllocations(pp)) {
        if (runningAllocated.has(allocation.companyId)) {
          runningAllocated.set(allocation.companyId, runningAllocated.get(allocation.companyId) + allocation.qty);
        }
      }
    }

    // 5. Fetch companies for ordering & names
    const companies = !session
      ? (await getCompaniesCached()).filter(c => involvedCompanyIds.some(id => String(id) === String(c._id)))
      : await inSession(Company.find({ _id: { $in: involvedCompanyIds } }), session).lean();
    const companyNameMap = new Map(companies.map(c => [c._id.toString(), c.name || '']));

    // 6. Combine and deterministically sort future plans:
    // planDate asc, then createdAt asc, then _id asc
    const taggedPlans = [
      ...futureLacquer.map(p => ({ ...p, planType: 'lacquer' })),
      ...futurePrinting.map(p => ({ ...p, planType: 'printing' }))
    ];

    taggedPlans.sort((a, b) => {
      const dDiff = new Date(a.planDate).getTime() - new Date(b.planDate).getTime();
      if (dDiff !== 0) return dDiff;
      const cDiff = new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
      if (cDiff !== 0) return cDiff;
      return String(a._id).localeCompare(String(b._id));
    });

    const shortfalls = [];

    // Helper: calculate available for cid up to planDate
    const getAvailable = (cidStr, planDate) => {
      const pEnd = new Date(planDate);
      pEnd.setUTCHours(23, 59, 59, 999);
      const incList = incomingsByCompany.get(cidStr) || [];
      let totalInc = 0;
      for (const inc of incList) {
        if (inc.date <= pEnd) {
          totalInc += inc.qty;
        }
      }
      const allocated = runningAllocated.get(cidStr) || 0;
      return Math.max(0, totalInc - allocated);
    };

    // 7. Iterate through future plans and recompute allocations
    for (const plan of taggedPlans) {
      const planCid = (plan.canonicalCompanyId || plan.companyId)?.toString();

      // Determine sources list
      let rawSources = (plan.stockSources || []).map(s => s ? (s._id || s).toString() : null).filter(Boolean);
      if (rawSources.length === 0 && planCid) {
        rawSources = [planCid];
      }

      // Order: own company first (if in stockSources), then supplier companies (selection order, ties by name)
      const orderedSources = [];
      if (planCid && rawSources.includes(planCid)) {
        orderedSources.push(planCid);
      }
      const otherSources = rawSources.filter(s => s !== planCid);
      otherSources.sort((a, b) => {
        const nameA = companyNameMap.get(a) || '';
        const nameB = companyNameMap.get(b) || '';
        return nameA.localeCompare(nameB);
      });
      orderedSources.push(...otherSources);

      // Snapshot of opening available stock before this plan's allocation
      let combinedOpeningBeforePlan = 0;
      for (const srcId of orderedSources) {
        combinedOpeningBeforePlan += getAvailable(srcId, plan.planDate);
      }

      // Quantity to allocate
      const carried = Number(plan.carriedFromCoatedQty) || 0;
      const Q = plan.planType === 'lacquer'
        ? Math.max(0, getStockCoatedQty(plan) - carried)
        : (Number(plan.producedQty) || 0);

      // Preserve user-entered stockAllocation! Never overwrite user split.
      const existingAlloc = Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0
        ? plan.stockAllocation
        : (planCid ? [{ companyId: new mongoose.Types.ObjectId(planCid), qty: Q }] : []);

      const carriedAllocMap = new Map();
      if (Array.isArray(plan.carriedStockAllocation)) {
        for (const ca of plan.carriedStockAllocation) {
          const cId = (ca.companyId?._id || ca.companyId)?.toString();
          if (cId) carriedAllocMap.set(cId, (carriedAllocMap.get(cId) || 0) + (Number(ca.qty) || 0));
        }
      }
      let shortfallQty = 0;
      for (const a of existingAlloc) {
        const aCid = (a.companyId?._id || a.companyId)?.toString();
        const aQty = Number(a.qty) || 0;
        if (aCid && aQty > 0) {
          const carriedPart = carriedAllocMap.get(aCid) || 0;
          const netTargetDateQty = Math.max(0, aQty - carriedPart);
          const avail = getAvailable(aCid, plan.planDate);
          if (netTargetDateQty > avail) {
            shortfallQty += (netTargetDateQty - Math.max(0, avail));
          }
          runningAllocated.set(aCid, (runningAllocated.get(aCid) || 0) + netTargetDateQty);
        }
      }
      const rejectionAllocations = plan.planType === 'lacquer'
        ? getStockRejectionAllocations(plan)
        : getPrintingReadyRejectionAllocations(plan);
      for (const allocation of rejectionAllocations) {
        const available = getAvailable(allocation.companyId, plan.planDate);
        if (allocation.qty > available) {
          shortfallQty += allocation.qty - Math.max(0, available);
        }
        runningAllocated.set(
          allocation.companyId,
          (runningAllocated.get(allocation.companyId) || 0) + allocation.qty
        );
      }

      const hasShortfall = shortfallQty > 0;
      if (hasShortfall) {
        shortfalls.push({
          planId: plan._id,
          planType: plan.planType,
          planDate: plan.planDate,
          companyId: planCid,
          shortfallQty
        });
      }

      // Update plan document in MongoDB (DAY ISOLATION: planDate >= startCutoff guaranteed)
      // Notice: stockAllocation is NEVER modified by replay!
      if (plan.planType === 'lacquer') {
        await inSession(LacquerPlan.updateOne(
          { _id: plan._id },
          {
            $set: {
              allocationShortfall: hasShortfall,
              shortfallQty,
              plainStock: combinedOpeningBeforePlan
            }
          }
        ), session);
      } else {
        await inSession(PrintingPlan.updateOne(
          { _id: plan._id },
          {
            $set: {
              allocationShortfall: hasShortfall,
              shortfallQty,
              plainBottleStock: combinedOpeningBeforePlan
            }
          }
        ), session);
      }
    }

    // 8. Recompute cumulative PlainBottleStock for all involved companies
    for (const cid of involvedCompanyIds) {
      await recomputePlainStock(options.useResolvedBottleDoc ? bp : bp._id, cid, userId, null, session);
    }

    return {
      success: true,
      shortfalls
    };
  } catch (err) {
    console.error("Error in replayStockAllocations:", err);
    throw err;
  }
}

/**
 * Validates stock before creating or updating a plan row.
 * Returns breakdown and checks if requested quantity exceeds combined available stock.
 */
async function validateStockBeforeSave(planDate, bottleName, companyId, stockSources, requestedQty, excludePlanId = null, options = {}) {
  const bp = await resolveBottlePerBoxDoc(bottleName);
  if (!bp) {
    throw new Error("Plain bottle not found");
  }

  // Check companyId
  if (companyId) {
    const allComps = await getCompaniesCached();
    const comp = allComps.find(c => String(c._id) === String(companyId)) || null;
    if (comp && comp.isStockSupplier) {
      throw new Error("Stock supplier companies cannot be used as the plan company.");
    }
  }

  // Normalize and validate stockSources
  let sources = Array.isArray(stockSources) ? stockSources.map(s => s ? (s._id || s).toString() : null).filter(Boolean) : [];
  if (sources.length === 0 && companyId) {
    sources = [(companyId._id || companyId).toString()];
  }

  const cidStr = companyId ? (companyId._id || companyId).toString() : null;
  const targetDate = planDate ? new Date(planDate) : new Date();
  const endOfDay = new Date(targetDate);
  endOfDay.setUTCHours(23, 59, 59, 999);
  const connInfo = await getConnectedBottleInfo(companyId, bp._id, null);
  const hasConnections = Boolean(connInfo && connInfo.isConnected && Array.isArray(connInfo.bottles) && connInfo.bottles.length > 1);
  const poolBottles = hasConnections ? connInfo.bottles : [bp];
  const poolBottleIds = poolBottles.map(b => b?._id || b).filter(Boolean);

  const companiesWithIncoming = await getCompaniesWithBottleIncoming(
    poolBottles,
    endOfDay,
    null,
    options.includeNonSupplierSources === true
  );
  const eligibleSourceIds = new Set(companiesWithIncoming.map(company => company._id.toString()));

  const sourceDocs = await inSession(Company.find({ _id: { $in: sources }, isDeleted: { $ne: true } }).lean(), null);
  const sourceDocMap = new Map(sourceDocs.map(c => [c._id.toString(), c]));

  const stockDocs = await inSession(PlainBottleStock.find({
    bottleId: { $in: poolBottleIds },
    companyId: { $in: sources },
    isDeleted: { $ne: true }
  }).select('companyId availableQuantity').lean(), null);
  const stockCompIds = new Set(stockDocs.map(s => s.companyId?.toString()).filter(Boolean));

  const existingSourceIds = new Set(
    (Array.isArray(options.existingSources) ? options.existingSources : [])
      .map(s => (s?._id || s)?.toString())
      .filter(Boolean)
  );
  if (excludePlanId) {
    const LacquerPlan = require('../models/LacquerPlan');
    const exPlan = await inSession(LacquerPlan.findById(excludePlanId).select('stockSources').lean(), null);
    (exPlan?.stockSources || []).forEach(s => existingSourceIds.add((s?._id || s)?.toString()));
  }

  for (const src of sources) {
    if (cidStr && src === cidStr) continue;
    const srcComp = sourceDocMap.get(src);
    const isShayona = Boolean(srcComp?.name && /shayona/i.test(srcComp.name));
    const isStockSupplier = Boolean(srcComp?.isStockSupplier);
    const isEligible = eligibleSourceIds.has(src) || isShayona || isStockSupplier || stockCompIds.has(src) || existingSourceIds.has(src);
    if (!isEligible) {
      throw new Error("Invalid stock sources. Select a company with Incoming stock for this bottle.");
    }
  }

  // Fetch live stock for the selected sources
  const stockRes = await computeLivePlainStock(bp._id, sources, planDate, excludePlanId, null, options);
  const combinedAvailable = stockRes.available !== undefined ? stockRes.available : Number(stockRes);

  const breakdownParts = (stockRes.sources || []).map(s => `${s.companyName}: ${s.available}`);
  const breakdownText = breakdownParts.length > 0 ? `<${breakdownParts.join(', ')}>` : '';

  // If date is before opening stock date or line has no tracking start, no stock warnings or availability blocks apply
  if (stockRes.isPriorToOpening || stockRes.noTrackingStart) {
    return {
      valid: true,
      combinedAvailable,
      combinedOpening: stockRes.openingStock,
      sources: stockRes.sources,
      breakdownText
    };
  }

  if (Number(requestedQty) > combinedAvailable) {
    const displayAvailable = Math.max(0, Number(combinedAvailable) || 0);
    const err = new Error(`Only ${displayAvailable} bottles available from the selected stock (${breakdownText})`);
    err.statusCode = 400;
    err.combinedAvailable = combinedAvailable;
    err.breakdown = stockRes.sources;
    throw err;
  }

  return {
    valid: true,
    combinedAvailable,
    combinedOpening: stockRes.openingStock,
    sources: stockRes.sources,
    breakdownText
  };
}

/**
 * Reconciles stock on startup for all active records across the system
 */
async function reconcileAllActiveStock(options = {}) {
  try {
    const { lastNHours = 24, skipIfEmpty = true } = options;
    const cutoffDate = new Date(Date.now() - lastNHours * 3600 * 1000);

    const incomings = await Incoming.find({
      isDeleted: false,
      $or: [
        { updatedAt: { $gte: cutoffDate } },
        { createdAt: { $gte: cutoffDate } }
      ]
    }).lean();

    const pairs = new Set();
    for (const inc of incomings) {
      for (const item of (inc.items || [])) {
        if (item.bottleId && inc.billToId) {
          pairs.add(`${inc.billToId}:::${item.bottleId}`);
        }
      }
    }

    const lacquers = await LacquerPlan.find({
      isDeleted: false,
      $or: [
        { updatedAt: { $gte: cutoffDate } },
        { createdAt: { $gte: cutoffDate } }
      ]
    }).lean();

    for (const lp of lacquers) {
      const cId = lp.canonicalCompanyId || lp.companyId;
      if (cId && lp.bottleName) {
        pairs.add(`${cId}:::${lp.bottleName}`);
      }
    }

    const printings = await PrintingPlan.find({
      isDeleted: false,
      $or: [
        { updatedAt: { $gte: cutoffDate } },
        { createdAt: { $gte: cutoffDate } }
      ]
    }).lean();

    for (const pp of printings) {
      if (pp.companyId && pp.bottleName) {
        pairs.add(`${pp.companyId}:::${pp.bottleName}`);
      }
    }

    if (skipIfEmpty && pairs.size === 0) {
      console.log('[Stock] Reconcile skipped: no recent changes in last', lastNHours, 'hours');
      return;
    }

    console.log('[Stock] Reconciling', pairs.size, 'active (company, bottle) pairs from last', lastNHours, 'hours');
    for (const pair of pairs) {
      const [compId, bRef] = pair.split(':::');
      await recomputePlainStock(bRef, compId);
    }
  } catch (err) {
    console.error("reconcileAllActiveStock error:", err.message);
  }
}


/**
 * Returns available sources info for a canonical bottle on a given plan date.
 * Indicates whether any stock supplier company has the bottle (hasIncoming = true).
 */
async function getBottleSourcesInfo(bottleRef, companyId, planDate, excludePlanIds = null, options = {}) {
  const bp = await resolveBottlePerBoxDoc(bottleRef);
  if (!bp) {
    return {
      hasSuppliers: false,
      eligibleSuppliers: [],
      eligibleIncomingCompanies: [],
      sources: []
    };
  }

  const cidStr = companyId ? (companyId._id || companyId).toString() : null;
  const targetDate = planDate ? new Date(planDate) : new Date();
  const endOfDay = new Date(targetDate);
  endOfDay.setUTCHours(23, 59, 59, 999);

  const poolBottles = await getPoolBottles(cidStr, bp);
  const eligibleCompanies = await getCompaniesWithBottleIncoming(
    poolBottles.length > 0 ? poolBottles : bp,
    endOfDay,
    null,
    options.includeNonSupplierSources === true
  );

  const allSourceIds = [cidStr, ...eligibleCompanies.map(company => company._id.toString())].filter(Boolean);
  const excludedPlanIds = options.useResolvedBottleDoc && excludePlanIds ? String(excludePlanIds) : excludePlanIds;
  const stockRes = await computeLivePlainStock(
    options.useResolvedBottleDoc ? bp : bp._id,
    allSourceIds,
    targetDate,
    excludedPlanIds,
    null,
    options
  );

  const stockSources = stockRes.sources || [];
  const ownSource = stockSources.find(s => s.companyId && s.companyId.toString() === cidStr);
  const eligibleSources = eligibleCompanies.map(company => {
    const found = stockSources.find(src => src.companyId && src.companyId.toString() === company._id.toString());
    return {
      companyId: company._id.toString(),
      companyName: company.name,
      available: found ? found.available : 0,
      remaining: found ? found.remaining : 0,
      openingStock: found ? found.openingStock : 0,
      hasIncoming: true,
      isStockSupplier: company.isStockSupplier === true
    };
  });
  const eligibleSuppliers = eligibleSources.filter(source => source.isStockSupplier);
  const eligibleIncomingCompanies = options.includeNonSupplierSources === true
    ? eligibleSources.filter(source => !source.isStockSupplier)
    : [];

  const sourceMap = new Map();
  if (ownSource) {
    sourceMap.set(ownSource.companyId.toString(), ownSource);
  }
  for (const src of eligibleSources) {
    sourceMap.set(src.companyId.toString(), src);
  }
  const uniqueSources = Array.from(sourceMap.values());

  return {
    hasSuppliers: eligibleSuppliers.length > 0,
    eligibleSuppliers,
    eligibleIncomingCompanies,
    ownCompany: ownSource ? {
      companyId: ownSource.companyId.toString(),
      companyName: ownSource.companyName,
      available: ownSource.available,
      remaining: ownSource.remaining,
      openingStock: ownSource.openingStock
    } : null,
    sources: uniqueSources,
    plainStock: ownSource ? ownSource.available : stockRes.plainStock,
    remainingPlainStock: ownSource ? ownSource.remaining : stockRes.remaining,
    openingStock: ownSource ? ownSource.openingStock : stockRes.openingStock,
    lines: stockRes.lines || [],
    hasConnections: stockRes.hasConnections || false,
    connectedBottles: stockRes.connectedBottles || []
  };
}


/**
 * Validates user-entered stock split per row.
 */
async function validateStockAllocation(planDate, bottleRef, companyId, stockSources, requestedQty, userAllocation = null, excludePlanId = null, session = null, carriedAllocation = null, options = {}) {
  const bp = await resolveBottlePerBoxDoc(bottleRef, session);
  if (!bp) {
    throw new Error("Plain bottle not found");
  }

  // Reject stock supplier as plan company
  if (companyId) {
    let comp = null;
    if (!session) {
      const allComps = await getCompaniesCached();
      comp = allComps.find(c => String(c._id) === String(companyId)) || null;
    } else {
      comp = await inSession(Company.findById(companyId), session).lean();
    }
    if (comp && comp.isStockSupplier) {
      throw new Error("Stock supplier companies cannot be used as the plan company.");
    }
  }

  const cidStr = companyId ? (companyId._id || companyId).toString() : null;

  // Normalize sources
  let sources = Array.isArray(stockSources) ? stockSources.map(s => s ? (s._id || s).toString() : null).filter(Boolean) : [];
  if (sources.length === 0 && cidStr) {
    sources = [cidStr];
  }

  const targetDate = planDate ? new Date(planDate) : new Date();
  const endOfDay = new Date(targetDate);
  endOfDay.setUTCHours(23, 59, 59, 999);
  const connInfo = await getConnectedBottleInfo(companyId, bp._id, session);
  const hasConnections = Boolean(connInfo && connInfo.isConnected && Array.isArray(connInfo.bottles) && connInfo.bottles.length > 1);
  const poolBottles = hasConnections ? connInfo.bottles : [bp];
  const poolBottleIds = poolBottles.map(b => b?._id || b).filter(Boolean);

  const companiesWithIncoming = await getCompaniesWithBottleIncoming(
    poolBottles,
    endOfDay,
    session,
    options.includeNonSupplierSources === true
  );
  const eligibleSourceMap = new Map(companiesWithIncoming.map(company => [company._id.toString(), company]));

  const sourceDocs = !session
    ? (await getCompaniesCached()).filter(c => sources.includes(String(c._id)))
    : await inSession(Company.find({ _id: { $in: sources }, isDeleted: { $ne: true } }).lean(), session);
  const sourceDocMap = new Map(sourceDocs.map(c => [c._id.toString(), c]));

  const stockDocs = await inSession(PlainBottleStock.find({
    bottleId: { $in: poolBottleIds },
    companyId: { $in: sources },
    isDeleted: { $ne: true }
  }).select('companyId availableQuantity').lean(), session);
  const stockCompIds = new Set(stockDocs.map(s => s.companyId?.toString()).filter(Boolean));

  const existingSourceIds = new Set(
    (Array.isArray(options.existingSources) ? options.existingSources : [])
      .map(s => (s?._id || s)?.toString())
      .filter(Boolean)
  );
  if (excludePlanId) {
    const LacquerPlan = require('../models/LacquerPlan');
    const exPlan = await inSession(LacquerPlan.findById(excludePlanId).select('stockSources').lean(), session);
    (exPlan?.stockSources || []).forEach(s => existingSourceIds.add((s?._id || s)?.toString()));
  }

  for (const src of sources) {
    if (cidStr && src === cidStr) continue;
    const srcComp = sourceDocMap.get(src);
    const isShayona = Boolean(srcComp?.name && /shayona/i.test(srcComp.name));
    const isStockSupplier = Boolean(srcComp?.isStockSupplier);
    const isEligible = eligibleSourceMap.has(src) || isShayona || isStockSupplier || stockCompIds.has(src) || existingSourceIds.has(src);
    if (!isEligible) {
      throw new Error("Invalid stock sources. Select a company with Incoming stock for this bottle.");
    }
  }

  // Compute live available stock for each selected source
  // Upfront Bottle Per Box master validation
  if (userAllocation && Array.isArray(userAllocation)) {
    for (const a of userAllocation) {
      if (Number(a.qty) > 0) {
        const bRef = a.bottleId || a.bottleName || bp._id;
        const bpDoc = await resolveBottlePerBoxDoc(bRef, session);
        const bName = bpDoc?.plainBottleName || bpDoc?.bottleName || a.bottleName || bp.plainBottleName || bp.bottleName;
        const bpb = Number(bpDoc?.bottlePerBox) || Number(bpDoc?.boxQty) || Number(bp.bottlePerBox) || Number(bp.boxQty) || 0;
        if (!bpb || bpb <= 0) {
          throw new Error(`Missing Bottle Per Box master for ${bName}. Please configure Bottle Per Box before allocating stock.`);
        }
      }
    }
  }

  const excludedPlanId = options.useResolvedBottleDoc && excludePlanId ? String(excludePlanId) : excludePlanId;
  const { getOrLoadStock } = require("./erpCache");
  let stockRes;
  if (!session && !excludedPlanId) {
    const dateKey = planDate ? new Date(planDate).toISOString().slice(0, 10) : '';
    const sKey = `livePlain:${getStockVersion()}:${bp._id}:${sources.slice().sort().join(',')}:${dateKey}:${options.processType || ''}:${options.useResolvedBottleDoc ? '1' : '0'}`;
    if (options.stockContext && options.stockContext.has(sKey)) {
      stockRes = options.stockContext.get(sKey);
    } else {
      const { value } = await getOrLoadStock(sKey, () =>
        computeLivePlainStock(
          options.useResolvedBottleDoc ? bp : bp._id,
          sources,
          planDate,
          excludedPlanId,
          session,
          options
        )
      );
      stockRes = value;
      if (options.stockContext) options.stockContext.set(sKey, stockRes);
    }
  } else {
    stockRes = await computeLivePlainStock(
      options.useResolvedBottleDoc ? bp : bp._id,
      sources,
      planDate,
      excludedPlanId,
      session,
      options
    );
  }
  const availMap = new Map();
  const nameMap = new Map();
  for (const s of (stockRes.sources || [])) {
    const sId = s.companyId ? s.companyId.toString() : '';
    availMap.set(sId, Number(s.available) || 0);
    nameMap.set(sId, s.companyName || 'Company');
  }

  const reqQty = Number(requestedQty) || 0;
  let finalAllocation = [];

  // Dates before the opening stock date remain exempt; an untracked source has zero available stock.
  if (stockRes.isPriorToOpening) {
    const defaultAlloc = userAllocation && Array.isArray(userAllocation) && userAllocation.length > 0
      ? userAllocation.map(a => ({
        companyId: a.companyId,
        bottleId: a.bottleId || null,
        bottleName: a.bottleName || '',
        bottlePerBox: Number(a.bottlePerBox) || null,
        qty: Number(a.qty) || 0
      }))
      : [{
        companyId: new mongoose.Types.ObjectId(sources[0] || cidStr),
        qty: reqQty
      }];
    return {
      valid: true,
      allocation: defaultAlloc,
      stockSources: sources,
      combinedAvailable: stockRes.available,
      combinedOpening: stockRes.openingStock,
      sources: stockRes.sources
    };
  }

  const carriedAllocMap = new Map();
  if (Array.isArray(carriedAllocation)) {
    for (const ca of carriedAllocation) {
      const cId = (ca.companyId?._id || ca.companyId)?.toString();
      const bId = (ca.bottleId?._id || ca.bottleId)?.toString() || '';
      if (cId) {
        carriedAllocMap.set(cId, (carriedAllocMap.get(cId) || 0) + (Number(ca.qty) || 0));
        if (bId) {
          carriedAllocMap.set(`${cId}_${bId}`, (carriedAllocMap.get(`${cId}_${bId}`) || 0) + (Number(ca.qty) || 0));
        }
      }
    }
  }

  const totalCarriedAlloc = Array.isArray(carriedAllocation)
    ? carriedAllocation.reduce((sum, ca) => sum + (Number(ca.qty) || 0), 0)
    : 0;
  if (totalCarriedAlloc > 0 && reqQty < totalCarriedAlloc) {
    throw new Error(`Cannot reduce quantity below carried quantity of ${totalCarriedAlloc} (requested ${reqQty})`);
  }

  const isUneditedImport = Boolean(options.isUneditedImport || (options.importedFromId && !options.isEditedAfterImport));
  if (isUneditedImport && (!userAllocation || !Array.isArray(userAllocation) || userAllocation.length === 0) && Array.isArray(carriedAllocation) && carriedAllocation.length > 0) {
    userAllocation = carriedAllocation.map(ca => ({ ...ca }));
  }

  // Case 1: Single source selected
  if (sources.length <= 1) {
    const soleSource = sources[0] || cidStr;
    const avail = availMap.get(soleSource) || 0;
    const compName = nameMap.get(soleSource) || (soleSource === cidStr ? 'Own Company' : 'Supplier');
    const carriedPart = carriedAllocMap.get(soleSource) || 0;
    const netToCheck = Math.max(0, reqQty - carriedPart);

    if (userAllocation && Array.isArray(userAllocation) && userAllocation.length > 0) {
      let sum = 0;
      for (const a of userAllocation) {
        const aCid = (a.companyId?._id || a.companyId)?.toString();
        const q = Number(a.qty) || 0;
        if (aCid !== soleSource) {
          throw new Error("Allocation company does not match selected source.");
        }
        const aBid = (a.bottleId?._id || a.bottleId)?.toString();
        const lKey = aBid ? `${aCid}_${aBid}` : `${aCid}_single`;
        const lineAvail = stockRes.lines ? stockRes.lines.find(l => l.key === lKey || (l.companyId === aCid && (!aBid || l.bottleId === aBid))) : null;
        const lineAvailable = lineAvail ? lineAvail.available : avail;
        const carriedLinePart = (aBid ? carriedAllocMap.get(`${aCid}_${aBid}`) : null) ?? (carriedAllocMap.get(aCid) || 0);
        if (carriedLinePart > 0 && q < carriedLinePart) {
          throw new Error(`Cannot reduce ${lineAvail ? lineAvail.label : compName} below carried quantity of ${carriedLinePart} (entered ${q})`);
        }
        const netLineToCheck = Math.max(0, q - carriedLinePart);
        if (netLineToCheck > 0 && netLineToCheck > lineAvailable) {
          throw new Error(`Only ${Math.max(0, lineAvailable)} bottles available from ${lineAvail ? lineAvail.label : compName} (requested ${netLineToCheck})`);
        }
        sum += q;
      }
      if (!isUneditedImport && sum !== reqQty) {
        throw new Error(`Split must add up to ${reqQty} (now ${sum})`);
      }
      if (netToCheck > 0 && netToCheck > avail) {
        throw new Error(`Only ${Math.max(0, avail)} bottles available from ${compName} (requested ${netToCheck})`);
      }
      finalAllocation = userAllocation.map(a => {
        const aCid = (a.companyId?._id || a.companyId)?.toString();
        const aBid = (a.bottleId?._id || a.bottleId)?.toString();
        return {
          companyId: aCid && mongoose.isValidObjectId(aCid) ? new mongoose.Types.ObjectId(aCid) : a.companyId,
          bottleId: aBid && mongoose.isValidObjectId(aBid) ? new mongoose.Types.ObjectId(aBid) : (a.bottleId || null),
          bottleName: a.bottleName || '',
          bottlePerBox: Number(a.bottlePerBox) || null,
          qty: Number(a.qty)
        };
      });
    } else {
      if (netToCheck > 0 && netToCheck > avail) {
        throw new Error(`Only ${Math.max(0, avail)} bottles available from ${compName} (requested ${netToCheck})`);
      }
      finalAllocation = [{
        companyId: new mongoose.Types.ObjectId(soleSource),
        qty: reqQty
      }];
    }
  } else {
    // Case 2: Multiple sources selected (2 or more)
    if (!userAllocation || !Array.isArray(userAllocation) || userAllocation.length === 0) {
      const err = new Error("A stock split is required when multiple stock sources are selected.");
      err.statusCode = 400;
      throw err;
    }

    let sum = 0;
    for (const a of userAllocation) {
      const aCid = (a.companyId?._id || a.companyId)?.toString();
      const q = Number(a.qty);
      if (isNaN(q) || !Number.isInteger(q) || q < 0) {
        throw new Error("Split quantities must be non-negative integers.");
      }
      if (!sources.includes(aCid)) {
        throw new Error("Company in split is not one of the selected stock sources.");
      }
      const aBid = (a.bottleId?._id || a.bottleId)?.toString();
      const lKey = aBid ? `${aCid}_${aBid}` : `${aCid}_single`;
      const lineAvail = stockRes.lines ? stockRes.lines.find(l => l.key === lKey || (l.companyId === aCid && (!aBid || l.bottleId === aBid))) : null;
      const avail = lineAvail ? lineAvail.available : (availMap.get(aCid) || 0);
      const compName = nameMap.get(aCid) || 'Company';
      const label = lineAvail ? lineAvail.label : compName;
      const carriedLinePart = (aBid ? carriedAllocMap.get(`${aCid}_${aBid}`) : null) ?? (carriedAllocMap.get(aCid) || 0);
      if (carriedLinePart > 0 && q < carriedLinePart) {
        throw new Error(`Cannot reduce ${label} below carried quantity of ${carriedLinePart} (entered ${q})`);
      }
      const netToCheck = Math.max(0, q - carriedLinePart);
      if (netToCheck > 0 && netToCheck > avail) {
        throw new Error(`Only ${Math.max(0, avail)} bottles available from ${label} (requested ${netToCheck})`);
      }
      sum += q;
    }

    if (!isUneditedImport && sum !== reqQty) {
      throw new Error(`Split must add up to ${reqQty} (now ${sum})`);
    }

    finalAllocation = userAllocation.map(a => {
      const aCid = (a.companyId?._id || a.companyId)?.toString();
      const aBid = (a.bottleId?._id || a.bottleId)?.toString();
      return {
        companyId: aCid && mongoose.isValidObjectId(aCid) ? new mongoose.Types.ObjectId(aCid) : a.companyId,
        bottleId: aBid && mongoose.isValidObjectId(aBid) ? new mongoose.Types.ObjectId(aBid) : (a.bottleId || null),
        bottleName: a.bottleName || '',
        bottlePerBox: Number(a.bottlePerBox) || null,
        qty: Number(a.qty)
      };
    });
  }

  // Enrich finalAllocation with bottle info and compute bottleSplits / readyBoxes
  const bottleMap = new Map();
  for (const item of finalAllocation) {
    const bRef = item.bottleId || item.bottleName || bp._id;
    const bpDoc = await resolveBottlePerBoxDoc(bRef, session);
    const bIdStr = (bpDoc?._id || item.bottleId || bp._id).toString();
    const bName = bpDoc?.plainBottleName || bpDoc?.bottleName || item.bottleName || bp.plainBottleName || bp.bottleName;
    const bpb = Number(bpDoc?.bottlePerBox) || Number(bpDoc?.boxQty) || Number(bp.bottlePerBox) || Number(bp.boxQty) || 0;

    if (item.qty > 0 && (!bpb || bpb <= 0)) {
      throw new Error(`Missing Bottle Per Box master for ${bName}. Please configure Bottle Per Box before allocating stock.`);
    }

    item.bottleId = bpDoc?._id || item.bottleId || bp._id;
    item.bottleName = bName;
    item.bottlePerBox = bpb;

    if (!bottleMap.has(bIdStr)) {
      bottleMap.set(bIdStr, {
        bottleId: item.bottleId,
        bottleName: bName,
        bottlePerBox: bpb,
        qty: 0
      });
    }
    bottleMap.get(bIdStr).qty += (Number(item.qty) || 0);
  }

  const bottleSplits = [];
  for (const [bIdStr, bInfo] of bottleMap.entries()) {
    const bpb = bInfo.bottlePerBox;
    const rBoxes = bpb > 0 ? Math.floor(bInfo.qty / bpb) : 0;
    const lQty = bpb > 0 ? (bInfo.qty % bpb) : bInfo.qty;
    bottleSplits.push({
      bottleId: bInfo.bottleId,
      bottleName: bInfo.bottleName,
      bottlePerBox: bpb,
      qty: bInfo.qty,
      readyBoxes: rBoxes,
      looseQty: lQty
    });
  }

  const totalReadyBoxes = bottleSplits.reduce((sum, b) => sum + (b.readyBoxes || 0), 0);
  const totalLooseQty = bottleSplits.reduce((sum, b) => sum + (b.looseQty || 0), 0);
  const bottlePerBoxLines = bottleSplits.map(b => `${b.bottleName} – ${b.bottlePerBox}`);
  const readyBoxesLines = bottleSplits.map(b => `${b.bottleName}: ${b.readyBoxes} box${b.looseQty ? ' (' + b.looseQty + ' loose)' : ''}`);

  return {
    valid: true,
    isValid: true,
    stockSources: sources.filter(s => s && mongoose.isValidObjectId(s)).map(s => new mongoose.Types.ObjectId(s)),
    stockAllocation: finalAllocation,
    bottleSplits,
    bottlePerBoxLines,
    readyBoxesLines,
    readyBoxes: totalReadyBoxes,
    looseQty: totalLooseQty,
    combinedAvailable: stockRes.available,
    sources: stockRes.sources
  };
}

/**
 * Shared function to produce per-source available & remaining stock
 * for a pool (company, canonical plain bottle) as of a date.
 * If excludePlanIds is provided, the row/plan being edited is excluded
 * from same-day deductions so its own allocation is not double-counted.
 */
async function getPoolSourceStock({
  bottleRef,
  companyId = null,
  planDate = null,
  excludePlanIds = null,
  stockSources = null,
  session = null,
  options = {}
}) {
  const cidStr = companyId ? (companyId._id || companyId).toString() : null;
  let sources = [];
  if (stockSources) {
    sources = (Array.isArray(stockSources) ? stockSources : String(stockSources).split(',')).map(s => s.trim()).filter(Boolean);
  } else if (cidStr) {
    sources = [cidStr];
  }
  return computeLivePlainStock(
    bottleRef,
    sources,
    planDate,
    excludePlanIds,
    session,
    { includeNonSupplierSources: true, ...options }
  );
}

/**
 * Shared helper getPoolBottles(companyId, plainBottleId)
 * Returns the group's bottles (or only the single bottle if it's in no group).
 * Everything below uses this helper. Cache nothing across requests.
 */
async function getPoolBottles(companyId, plainBottleId, session = null) {
  let targetCompanyId = companyId;
  let targetBottle = plainBottleId;
  let targetSession = session;
  if (!targetBottle) {
    targetBottle = companyId;
    targetCompanyId = null;
  }
  const bp = await resolveBottlePerBoxDoc(targetBottle, targetSession);
  if (!bp) return [];

  const connInfo = await getConnectedBottleInfo(targetCompanyId, bp, targetSession);
  if (connInfo && connInfo.connection && Array.isArray(connInfo.bottles) && connInfo.bottles.length > 0) {
    return connInfo.bottles;
  }

  const BottleGroup = require("../models/BottleGroup");

  try {
    let group = null;
    if (!targetSession) {
      const allGroups = await getBottleGroupsCached();
      const bpIdStr = String(bp._id);
      group = allGroups.find(g =>
        Array.isArray(g.bottleIds) && g.bottleIds.some(b => String(b._id || b) === bpIdStr)
      ) || null;
    } else {
      group = await inSession(
        BottleGroup.findOne({
          isDeleted: false,
          bottleIds: bp._id
        }).populate("bottleIds"),
        targetSession
      ).lean();
    }

    if (group && Array.isArray(group.bottleIds) && group.bottleIds.length > 0) {
      const validMembers = group.bottleIds.filter(b => b && !b.isDeleted);
      if (validMembers.length > 0) {
        const hasBp = validMembers.some(b => b._id.toString() === bp._id.toString());
        if (!hasBp) {
          validMembers.unshift(bp);
        }
        return validMembers;
      }
    }
  } catch (err) {
    // Ignore group check error
  }

  return [bp];
}

const normalizeStockId = value => {
  const id = value?._id || value;
  return id === null || id === undefined ? "" : id.toString();
};

const normalizeStockBottleName = value => String(value || "").trim().toUpperCase();

const parseStockLineKeys = value => {
  if (Array.isArray(value)) return value.map(key => String(key || "").trim()).filter(Boolean);
  return String(value || "").split(",").map(key => key.trim()).filter(Boolean);
};

const getStockAllocationLineKey = allocation => {
  const key = allocation?.lineKey || allocation?.key;
  if (key) return String(key);
  const companyId = normalizeStockId(allocation?.companyId);
  const bottleId = normalizeStockId(allocation?.bottleId || allocation?.plainBottleId);
  return companyId && bottleId ? `${companyId}_${bottleId}` : "";
};

const getSelectedStockAllocations = row => {
  const currentAllocations = Array.isArray(row?.stockAllocation) ? row.stockAllocation : [];
  const initialAllocations = Array.isArray(row?.stockAllocationInitial) ? row.stockAllocationInitial : [];
  const entryAllocations = Array.isArray(row?.qtyEntries)
    ? row.qtyEntries.flatMap(entry => Array.isArray(entry?.stockAllocation) ? entry.stockAllocation : [])
    : [];

  return [
    ...(currentAllocations.length > 0 ? currentAllocations : initialAllocations),
    ...(currentAllocations.length > 0 || initialAllocations.length > 0 ? [] : entryAllocations),
    ...(Array.isArray(row?.carriedStockAllocation) ? row.carriedStockAllocation : [])
  ];
};

async function computeSelectedPlainStock(
  bottle,
  rows,
  planDate,
  excludePlanIds = null,
  session = null,
  options = {},
  stockResult = null
) {
  const rowList = Array.isArray(rows) ? rows : [];
  const selectedSources = new Set();
  const explicitLineKeys = new Set();

  for (const row of rowList) {
    const ownerId = normalizeStockId(row?.companyId);
    const rowSources = new Set();
    for (const source of (Array.isArray(row?.stockSources) ? row.stockSources : [])) {
      const sourceId = normalizeStockId(source);
      if (sourceId) rowSources.add(sourceId);
    }

    for (const allocation of getSelectedStockAllocations(row)) {
      const aQty = Number(allocation?.qty) || 0;
      if (aQty <= 0) continue;
      const sourceId = normalizeStockId(allocation?.companyId);
      if (sourceId) rowSources.add(sourceId);
      const lineKey = getStockAllocationLineKey(allocation);
      if (lineKey) explicitLineKeys.add(lineKey);
    }

    for (const lineKey of parseStockLineKeys(row?.stockLineKeys)) {
      explicitLineKeys.add(lineKey);
      const sourceId = lineKey.split("_")[0];
      if (sourceId) rowSources.add(sourceId);
    }

    if (rowSources.size === 0 && ownerId) rowSources.add(ownerId);
    rowSources.forEach(sourceId => selectedSources.add(sourceId));
  }

  const sourceIds = Array.from(selectedSources);
  const stock = stockResult || await computeLivePlainStock(
    bottle,
    sourceIds,
    planDate,
    excludePlanIds,
    session,
    options
  );
  const stockLines = Array.isArray(stock?.lines) ? stock.lines : [];
  const selectedLineKeys = new Set(explicitLineKeys);

  if (selectedLineKeys.size === 0) {
    for (const row of rowList) {
      const ownerId = normalizeStockId(row?.companyId);
      const rowSources = new Set((Array.isArray(row?.stockSources) ? row.stockSources : [])
        .map(normalizeStockId)
        .filter(Boolean));
      if (rowSources.size === 0 && ownerId) rowSources.add(ownerId);

      for (const line of stockLines) {
        const lineSourceId = normalizeStockId(line?.companyId);
        const sourceMatches = rowSources.has(lineSourceId) || lineSourceId === ownerId;
        if (sourceMatches && (line?.isDefault || !line?.isConnected)) {
          if (line?.key) selectedLineKeys.add(String(line.key));
        }
      }
    }

    if (selectedLineKeys.size === 0) {
      stockLines.filter(line => line?.isDefault && line?.key).forEach(line => {
        selectedLineKeys.add(String(line.key));
      });
    }
    if (selectedLineKeys.size === 0 && stockLines.length > 0) {
      stockLines.forEach(line => {
        if (line?.key) selectedLineKeys.add(String(line.key));
      });
    }
  }

  const selectedLines = stockLines.filter(line => selectedLineKeys.has(String(line?.key || "")));
  const selectedStock = selectedLines.reduce((result, line) => {
    result.plainStock += Number(line?.available) || 0;
    result.openingStock += Number(line?.openingStock ?? line?.available) || 0;
    result.sameDayCoated += Number(line?.sameDayCoated) || 0;
    result.remaining += Number(line?.remaining ?? line?.available) || 0;
    const companyId = normalizeStockId(line?.companyId);
    if (companyId) {
      const source = result.sources.get(companyId) || {
        companyId,
        companyName: line?.companyName || line?.sourceName || "Company",
        plainStock: 0,
        openingStock: 0
      };
      source.plainStock += Number(line?.available) || 0;
      source.openingStock += Number(line?.openingStock ?? line?.available) || 0;
      result.sources.set(companyId, source);
    }
    return result;
  }, {
    plainStock: 0,
    openingStock: 0,
    sameDayCoated: 0,
    remaining: 0,
    sources: new Map()
  });

  const distinctCompanyNames = Array.from(new Set(selectedLines.map(l => l.companyName).filter(Boolean)));
  const badgeText = stockLines.length >= 2
    ? (distinctCompanyNames.length > 1 ? distinctCompanyNames.join(' + ') : (distinctCompanyNames[0] || ''))
    : '';

  const noTrackingStart = selectedLines.length > 0
    ? selectedLines.every(l => l.noTrackingStart)
    : Boolean(stock?.noTrackingStart);

  return {
    stock,
    sourceIds,
    openingImportTime: stock?.openingImportTime ||
      stock?.sources?.find(source => source.openingImportTime)?.openingImportTime ||
      null,
    selectedLines,
    selectedLineKeys: Array.from(selectedLineKeys),
    plainStock: selectedStock.plainStock,
    available: selectedStock.plainStock,
    remaining: selectedStock.remaining,
    openingStock: selectedStock.openingStock,
    sameDayCoated: selectedStock.sameDayCoated,
    sources: Array.from(selectedStock.sources.values()),
    lines: stockLines,
    distinctCompanyNames,
    badgeText,
    isPriorToOpening: Boolean(stock?.isPriorToOpening),
    noTrackingStart,
    hasTrackingStart: !noTrackingStart
  };
}

const normalizeBottleBreakdownName = value => String(value || "").trim().toUpperCase();
const getBottleBreakdownId = value => (value?._id || value)?.toString() || "";

function getEffectivePrintingBpb(plan, masterBpb) {
  const rowBpb = Number(plan?.boxQty);
  if (Number.isFinite(rowBpb) && rowBpb > 0) return rowBpb;
  const resolvedMasterBpb = Number(masterBpb);
  return Number.isFinite(resolvedMasterBpb) && resolvedMasterBpb > 0 ? resolvedMasterBpb : 0;
}

async function computePlanBottleBreakdowns(rows, {
  plainOnly = false,
  quantitySelector,
  bottlePerBoxMasters
} = {}) {
  const plans = Array.isArray(rows) ? rows : [];
  const masters = bottlePerBoxMasters || await BottlePerBox.find({ isDeleted: { $ne: true } })
    .select("_id plainBottleName bottleName bottleNames bottlePerBox")
    .lean();
  const masterById = new Map();
  const masterByAlias = new Map();
  for (const master of masters) {
    masterById.set(master._id.toString(), master);
    for (const alias of [master.plainBottleName, master.bottleName, ...(master.bottleNames || [])]) {
      const key = normalizeBottleBreakdownName(alias);
      if (key && !masterByAlias.has(key)) masterByAlias.set(key, master);
    }
  }

  const connCache = new Map();
  const getCachedConnInfo = async (compId, bRef) => {
    const cStr = (compId?._id || compId || "").toString();
    const bStr = normalizeBottleBreakdownName(bRef);
    const cacheKey = `${cStr}::${bStr}`;
    if (connCache.has(cacheKey)) return connCache.get(cacheKey);
    try {
      const info = await getConnectedBottleInfo(compId, bRef);
      connCache.set(cacheKey, info);
      return info;
    } catch (e) {
      connCache.set(cacheKey, null);
      return null;
    }
  };

  // 1. Derive lines for all rows
  const derivedPlans = await Promise.all(plans.map(async r => {
    if (!r || (plainOnly && normalizeBottleBreakdownName(r.coatingShade) !== "PLAIN")) {
      return null;
    }
    const isRowPrinting = Boolean(
      r.printingPlanId ||
      (r.coatingCompletedQty === undefined && r.coatedQty === undefined && (r.producedQty !== undefined || r.printingToBeDone !== undefined || r.printingVariant !== undefined))
    );
    const res = await deriveRowLines(r, null, isRowPrinting);
    return { row: r, isRowPrinting, ...res };
  }));

  // 2. Partition rows into bottle/connection groups
  const groups = new Map();
  for (let idx = 0; idx < plans.length; idx++) {
    const r = plans[idx];
    if (!r || (plainOnly && normalizeBottleBreakdownName(r.coatingShade) !== "PLAIN")) {
      continue;
    }
    const compId = r.canonicalCompanyId || r.companyId?._id || r.companyId;
    const bRef = r.plainBottleName || r.plainBottle || r.bottleName;
    const connInfo = await getCachedConnInfo(compId, bRef);
    const cStr = (compId?._id || compId || "").toString();
    let groupKey;
    if (connInfo && connInfo.isConnected) {
      groupKey = `${cStr}::conn_${connInfo.connection?._id || (connInfo.bottleIdStrings || []).sort().join('_')}`;
    } else {
      groupKey = `${cStr}::single_${normalizeBottleBreakdownName(bRef)}`;
    }
    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        connInfo,
        compId,
        bRef,
        items: []
      });
    }
    groups.get(groupKey).items.push({ idx, row: r, dp: derivedPlans[idx] });
  }

  const results = new Array(plans.length).fill(null);

  // 3. Process each group independently
  for (const group of groups.values()) {
    const groupBottlesMap = new Map();
    const groupAllowed = await getAllowedBottleGroupSet(group.compId, group.bRef);

    // Discover from derived lines (strictly within the row's own bottle / connection group)
    for (const item of group.items) {
      if (!item.dp) continue;
      for (const l of item.dp.lines) {
        if ((l.totalQty > 0 || l.carriedQty > 0 || l.newQty > 0) && isBottleInAllowedGroup(l.bottleId, l.bottleName, groupAllowed)) {
          const bKey = l.bottleId || normalizeBottleBreakdownName(l.bottleName);
          const master = (l.bottleId && masterById.get(l.bottleId.toString())) || null;
          const resolvedName = master?.plainBottleName || master?.bottleName || l.bottleName;
          const resolvedBpb = Number(master?.bottlePerBox) > 0 ? Number(master.bottlePerBox) : (l.bottlePerBox || null);
          if (!groupBottlesMap.has(bKey)) {
            groupBottlesMap.set(bKey, {
              bottleId: l.bottleId,
              bottleName: resolvedName,
              bottlePerBox: resolvedBpb
            });
          }
        }
      }
    }

    // Discover from connection info
    if (group.connInfo && group.connInfo.isConnected && Array.isArray(group.connInfo.bottles)) {
      // Sort so the primary/referenced bottle in group comes first if matching
      const sortedConnBottles = [...group.connInfo.bottles].sort((a, b) => {
        const aName = normalizeBottleBreakdownName(a.plainBottleName || a.bottleName);
        const bName = normalizeBottleBreakdownName(b.plainBottleName || b.bottleName);
        const targetName = normalizeBottleBreakdownName(group.bRef);
        if (aName === targetName) return -1;
        if (bName === targetName) return 1;
        return 0;
      });
      for (const b of sortedConnBottles) {
        const bKey = b._id.toString();
        const connName = b.plainBottleName || b.bottleName;
        const connBpb = Number(b.bottlePerBox) || null;
        if (!groupBottlesMap.has(bKey)) {
          groupBottlesMap.set(bKey, {
            bottleId: bKey,
            bottleName: connName,
            bottlePerBox: connBpb
          });
        } else {
          const existing = groupBottlesMap.get(bKey);
          if (connName) existing.bottleName = connName;
          if (connBpb) existing.bottlePerBox = connBpb;
        }
      }
    }

    // Fallback if no bottles discovered
    if (groupBottlesMap.size === 0 && group.items.length > 0) {
      for (const item of group.items) {
        const r = item.row;
        const bName = r.plainBottleName || r.plainBottle || r.bottleName;
        const bKey = r.bottleId?.toString() || normalizeBottleBreakdownName(bName);
        if (bKey && !groupBottlesMap.has(bKey)) {
          groupBottlesMap.set(bKey, {
            bottleId: r.bottleId?.toString() || null,
            bottleName: bName,
            bottlePerBox: Number(r.boxQty) || null
          });
        }
      }
    }

    const groupInUseBottles = Array.from(groupBottlesMap.values());
    const groupBottlePerBoxLines = groupInUseBottles.length > 1
      ? groupInUseBottles.map(b => {
        const master = (b.bottleId && masterById.get(b.bottleId))
          || masterByAlias.get(normalizeBottleBreakdownName(b.bottleName))
          || null;
        const bpb = Number(master?.bottlePerBox) > 0 ? Number(master.bottlePerBox) : (Number(b.bottlePerBox) || null);
        return bpb ? `${bpb} (${b.bottleName})` : `Missing Bottle Per Box master (${b.bottleName})`;
      })
      : groupInUseBottles.map(b => {
        const master = (b.bottleId && masterById.get(b.bottleId))
          || masterByAlias.get(normalizeBottleBreakdownName(b.bottleName))
          || null;
        const bpb = Number(master?.bottlePerBox) > 0 ? Number(master.bottlePerBox) : (Number(b.bottlePerBox) || null);
        return bpb ? String(bpb) : `Missing Bottle Per Box master (${b.bottleName})`;
      });

    for (const item of group.items) {
      const row = item.row;
      const dp = item.dp;
      if (!dp) {
        results[item.idx] = null;
        continue;
      }

      const bottleBreakdown = groupInUseBottles.map(b => {
        const matchingLines = dp.lines.filter(l => {
          if (b.bottleId && l.bottleId) {
            return l.bottleId.toString() === b.bottleId.toString();
          }
          return (l.bottleName && b.bottleName && normalizeBottleBreakdownName(l.bottleName) === normalizeBottleBreakdownName(b.bottleName));
        });
        let qty = matchingLines.reduce((s, l) => s + l.totalQty, 0);
        if (qty === 0 && Array.isArray(row.bottleSplits) && row.bottleSplits.length > 0) {
          const split = row.bottleSplits.find(s => {
            const sBid = (s.bottleId?._id || s.bottleId)?.toString();
            if (b.bottleId && sBid) {
              return sBid === b.bottleId.toString();
            }
            return (s.bottleName && b.bottleName && normalizeBottleBreakdownName(s.bottleName) === normalizeBottleBreakdownName(b.bottleName));
          });
          if (split && Number(split.qty) > 0) {
            qty = Number(split.qty);
          }
        }
        if (qty === 0 && (!Array.isArray(row.bottleSplits) || row.bottleSplits.length === 0)) {
          const rBottleName = row.plainBottleName || row.plainBottle || row.bottleName;
          const rBottleId = (row.plainBottleId || row.bottleId)?.toString();
          if ((b.bottleId && rBottleId && b.bottleId.toString() === rBottleId) ||
            (b.bottleName && rBottleName && normalizeBottleBreakdownName(b.bottleName) === normalizeBottleBreakdownName(rBottleName))) {
            const rowQty = Number(item.dp.isRowPrinting
              ? (row.producedQty !== undefined && row.producedQty !== null ? row.producedQty : (row.coatingCompletedQty !== undefined ? row.coatingCompletedQty : row.coatedQty))
              : getStockCoatedQty(row)) || 0;
            if (rowQty > 0) {
              qty = rowQty;
            }
          }
        }

        const master = (b.bottleId && masterById.get(b.bottleId))
          || masterByAlias.get(normalizeBottleBreakdownName(b.bottleName))
          || null;
        const rowUsesManualBpb = item.dp.isRowPrinting &&
          !(group.connInfo && group.connInfo.isConnected) &&
          groupInUseBottles.length === 1;
        const bpb = rowUsesManualBpb
          ? getEffectivePrintingBpb(row, master?.bottlePerBox || b.bottlePerBox)
          : (Number(master?.bottlePerBox) > 0 ? Number(master.bottlePerBox) : (Number(b.bottlePerBox) || 0));
        const hasMaster = Number.isFinite(bpb) && bpb > 0;
        const readyBoxes = hasMaster ? Math.floor(qty / bpb) : null;
        const looseQty = hasMaster ? (qty % bpb) : null;
        return {
          bottleId: b.bottleId,
          bottleName: b.bottleName,
          bottlePerBox: hasMaster ? bpb : null,
          qty,
          readyBoxes,
          looseQty
        };
      });

      const hasMissingMaster = bottleBreakdown.some(b => b.readyBoxes === null);
      const totalReadyBoxes = hasMissingMaster ? null : bottleBreakdown.reduce((s, b) => s + (b.readyBoxes || 0), 0);
      const totalLooseQty = hasMissingMaster ? null : bottleBreakdown.reduce((s, b) => s + (b.looseQty || 0), 0);

      const readyBoxesLines = groupInUseBottles.length > 1
        ? bottleBreakdown.map(b => b.readyBoxes === null ? `Missing Bottle Per Box master (${b.bottleName})` : `${b.readyBoxes} (${b.bottleName}) · Loose: ${b.looseQty}`)
        : [];

      results[item.idx] = {
        bottleBreakdown,
        readyBoxes: totalReadyBoxes,
        looseQty: totalLooseQty,
        showLooseQty: !hasMissingMaster && ((totalReadyBoxes || 0) > 0 || (totalLooseQty || 0) > 0),
        bottlePerBoxLines: item.dp.isRowPrinting &&
          !(group.connInfo && group.connInfo.isConnected) &&
          groupInUseBottles.length === 1
          ? bottleBreakdown.map(b => b.bottlePerBox ? String(b.bottlePerBox) : `Missing Bottle Per Box master (${b.bottleName})`)
          : groupBottlePerBoxLines,
        readyBoxesLines
      };
    }
  }

  return results;
}
async function deductDraftQuantitiesFromLines(lines = [], draftRows = [], {
  quantitySelector,
  rejectionSelector,
  isPrinting = false,
  session = null,
  openingTime = null
} = {}) {
  const getRej = rejectionSelector || (row => {
    if (row.rejectionQty !== undefined && row.rejectionQty !== null && row.rejectionQty !== '') return Number(row.rejectionQty) || 0;
    if (row.coatingRejectedQty !== undefined && row.coatingRejectedQty !== null && row.coatingRejectedQty !== '') return Number(row.coatingRejectedQty) || 0;
    if (row.readyRejectionQty !== undefined && row.readyRejectionQty !== null && row.readyRejectionQty !== '') return Number(row.readyRejectionQty) || 0;
    if (Array.isArray(row.qtyEntries) && row.qtyEntries.length > 0) {
      return row.qtyEntries.filter(e => !e.isDeleted).reduce((sum, e) => sum + (Number(e.rejectionQty) || 0), 0);
    }
    return (Number(row.rejectionBoxes) || 0) * (Number(row.boxQty) || 0) + (Number(row.rejectionLooseQty) || 0);
  });

  const clonedLines = (lines || []).map(line => ({
    ...line,
    baselineAvailable: Number(line.available) || 0,
    deduction: 0
  }));

  const deductionByLineKey = new Map();

  for (const r of (draftRows || [])) {
    if (openingTime && r.draftKey === undefined) {
      const rowDate = r.planDate ? new Date(r.planDate) : null;
      const openingDay = new Date(openingTime);
      openingDay.setUTCHours(0, 0, 0, 0);
      if (rowDate && !Number.isNaN(rowDate.getTime())) {
        rowDate.setUTCHours(0, 0, 0, 0);
        if (rowDate >= openingDay) continue;
      }
    }

    // Unified line derivation: every row has lines[] = { carriedQty, newQty, totalQty }
    let rowLines = [];
    const draftOptions = { preferRawCoatedQty: r.draftKey !== undefined };
    const postOpeningPlan = getPostOpeningAllocationPlan(r, isPrinting, openingTime, r.planDate, draftOptions);
    if (postOpeningPlan) {
      const derived = await deriveRowLines(postOpeningPlan, session, isPrinting, 0, draftOptions);
      rowLines = derived?.lines || [];
    } else if (Array.isArray(r.lines) && r.lines.length > 0 && r.lines.some(l => l.newQty !== undefined)) {
      rowLines = r.lines;
    } else {
      const derived = await deriveRowLines(r, session, isPrinting, 0, draftOptions);
      rowLines = derived?.lines || [];
    }

    if (rowLines && rowLines.length > 0) {
      const netQtyByLineKey = new Map();
      for (const rl of rowLines) {
        const netQty = Number(rl.newQty) || 0;
        const matched = clonedLines.find(l =>
          (rl.key && l.key === rl.key) ||
          (String(rl.companyId) === String(l.companyId) &&
            ((rl.bottleId && l.bottleId && String(rl.bottleId) === String(l.bottleId)) ||
              (rl.bottleName && l.bottleName && rl.bottleName.trim().toLowerCase() === l.bottleName.trim().toLowerCase())))
        );
        const lKey = matched ? matched.key : (clonedLines.find(l => l.isDefault)?.key || clonedLines[0]?.key);
        if (lKey) {
          netQtyByLineKey.set(lKey, (netQtyByLineKey.get(lKey) || 0) + netQty);
        }
      }
      for (const [lKey, netQty] of netQtyByLineKey) {
        if (netQty !== 0) {
          deductionByLineKey.set(lKey, (deductionByLineKey.get(lKey) || 0) + netQty);
        }
      }
    } else {
      const qty = quantitySelector ? quantitySelector(r) : Number(getStockCoatedQty(r, true)) || 0;
      const totalCarried = Number(r.carriedFromCoatedQty || r.carriedProducedQty || r.carriedFromProducedQty) || 0;
      const netTotal = Math.max(0, qty - totalCarried);
      if (netTotal > 0) {
        const rowLineKeys = parseStockLineKeys(r.stockLineKeys);
        let targetLine = null;
        if (rowLineKeys.length === 1) {
          targetLine = clonedLines.find(l => l.key === rowLineKeys[0]);
        }
        if (!targetLine) {
          targetLine = clonedLines.find(l => l.isDefault) || clonedLines[0];
        }
        if (targetLine) {
          deductionByLineKey.set(targetLine.key, (deductionByLineKey.get(targetLine.key) || 0) + netTotal);
        }
      }
    }

    const entryRejAllocs = isPrinting ? getPrintingReadyRejectionAllocations(r) : getStockRejectionAllocations(r);
    if (entryRejAllocs.length > 0) {
      for (const ra of entryRejAllocs) {
        const matched = clonedLines.find(l =>
          String(l.companyId) === String(ra.companyId) &&
          ((ra.bottleId && l.bottleId && String(l.bottleId) === String(ra.bottleId)) ||
            (ra.bottleName && l.bottleName && l.bottleName.trim().toLowerCase() === ra.bottleName.trim().toLowerCase()))
        ) || clonedLines.find(l => String(l.companyId) === String(ra.companyId)) || clonedLines.find(l => l.isDefault) || clonedLines[0];
        if (matched && ra.qty > 0) {
          deductionByLineKey.set(matched.key, (deductionByLineKey.get(matched.key) || 0) + ra.qty);
        }
      }
    } else {
      const rej = getRej(r);
      if (rej > 0) {
        const rBid = (r.plainBottleId?._id || r.plainBottleId || r.bottleId?._id || r.bottleId)?.toString();
        const rBname = (r.bottleName || r.plainBottle || '').trim().toLowerCase();
        const targetLine = clonedLines.find(l =>
          (rBid && l.bottleId && String(l.bottleId) === rBid) ||
          (rBname && l.bottleName && l.bottleName.trim().toLowerCase() === rBname)
        ) || clonedLines.find(l => l.isDefault) || clonedLines[0];
        if (targetLine) {
          deductionByLineKey.set(targetLine.key, (deductionByLineKey.get(targetLine.key) || 0) + rej);
        }
      }
    }
  }

  for (const line of clonedLines) {
    const deduct = deductionByLineKey.get(line.key) || 0;
    line.deduction = deduct;
    line.available = line.baselineAvailable - deduct;
  }

  return {
    lines: clonedLines,
    deductionByLineKey
  };
}

function computeBottleBoxDetails(bottleId, bottleName, qty, fallbackBpb = null, masterById = null, masterByAlias = null) {
  let master = null;
  if (bottleId && masterById && masterById.has(bottleId.toString())) {
    master = masterById.get(bottleId.toString());
  }
  if (!master && bottleName && masterByAlias) {
    const k = normalizeBottleBreakdownName(bottleName);
    if (k && masterByAlias.has(k)) master = masterByAlias.get(k);
  }
  const bpb = Number(master?.bottlePerBox) > 0
    ? Number(master.bottlePerBox)
    : (Number(fallbackBpb) > 0 ? Number(fallbackBpb) : null);

  const hasMaster = Number.isFinite(bpb) && bpb > 0;
  const numQty = Number(qty) || 0;
  const readyBoxes = hasMaster ? Math.floor(numQty / bpb) : null;
  const looseQty = hasMaster ? (numQty % bpb) : null;

  return {
    bottleId: bottleId ? bottleId.toString() : null,
    bottleName: master?.plainBottleName || master?.bottleName || bottleName || "",
    bottlePerBox: hasMaster ? bpb : null,
    qty: numQty,
    readyBoxes,
    looseQty,
    boxes: readyBoxes || 0,
    loose: looseQty || 0
  };
}

/**
 * Shared stock warning evaluator for Lacquer and Printing plans.
 * Need = max(0, orderTotal - completedTotal) (rejections are not counted as completed).
 * Yellow only when !skipWarning && available !== null && Need > available.
 */
function evaluateStockWarning({
  orderTotal = 0,
  completedTotal = 0,
  availableStock = null,
  skipWarning = false,
  completedLabel = "Coating completed",
  requirementLabel = "Total order",
  stockLabel = "Plain stock",
  sourceMessage = ""
} = {}) {
  const totalOrder = Number(orderTotal) || 0;
  const completed = Number(completedTotal) || 0;
  const need = Math.max(0, totalOrder - completed);
  const hasAvailable = availableStock !== null && availableStock !== undefined && Number.isFinite(Number(availableStock));
  const available = hasAvailable ? Number(availableStock) : null;
  const stockWarning = !skipWarning && available !== null && need > available;
  const shortBy = stockWarning ? Math.max(0, need - available) : 0;
  const warningMessage = stockWarning
    ? `${requirementLabel}: ${totalOrder}${completedLabel ? ` · ${completedLabel}: ${completed}` : ""} · Need: ${need} · ${stockLabel}: ${available} · Short by: ${shortBy}${sourceMessage ? ` · Sources: ${sourceMessage}` : ""}`
    : "";

  return {
    stockWarning,
    hasWarning: stockWarning,
    totalOrder,
    completed,
    need,
    available,
    shortBy,
    overBy: shortBy,
    warningMessage
  };
}

/**
 * Batch loader for Incoming stock quantities across multiple stock keys.
 * Executes a single bounded Incoming query for all required companyIds and bottleIds,
 * then aggregates quantities per key respecting each key's dateCutoff.
 *
 * @param {Array<{ key: string, companyIds: Array<string|ObjectId>, bottleIds: Array<string|ObjectId>, dateCutoff?: Date|string|null }>} stockKeys
 * @param {{ session?: ClientSession|null }} options
 * @returns {Promise<Map<string, number>>}
 */
async function loadIncomingStockBatch(stockKeys = [], { session = null } = {}) {
  const result = new Map();
  if (!Array.isArray(stockKeys) || stockKeys.length === 0) return result;

  const allCompanyIds = new Set();
  const allBottleIds = new Set();
  const validKeys = [];
  for (const sk of stockKeys) {
    if (!sk || !sk.key || !Array.isArray(sk.companyIds) || !Array.isArray(sk.bottleIds)) continue;
    const cids = sk.companyIds.filter(cid => cid && mongoose.Types.ObjectId.isValid(String(cid)));
    const bids = sk.bottleIds.filter(bid => bid && mongoose.Types.ObjectId.isValid(String(bid)));
    if (cids.length === 0 || bids.length === 0) continue;
    validKeys.push({ ...sk, cids, bids });
    for (const cid of cids) allCompanyIds.add(String(cid));
    for (const bid of bids) allBottleIds.add(String(bid));
  }

  if (allCompanyIds.size === 0 || allBottleIds.size === 0) return result;

  const compOids = Array.from(allCompanyIds).map(id => new mongoose.Types.ObjectId(id));
  const bottleOids = Array.from(allBottleIds).map(id => new mongoose.Types.ObjectId(id));

  const query = Incoming.find({
    isDeleted: { $ne: true },
    billToId: { $in: compOids },
    "items.bottleId": { $in: bottleOids }
  })
    .select("billToId documentDate date createdAt isImported items.bottleId items.box items.qty items.totalQty")
    .lean();

  const docs = await inSession(query, session);

  const byComp = new Map();
  for (const doc of docs) {
    const cid = doc.billToId ? String(doc.billToId) : "";
    if (!cid) continue;
    const docDate = doc.documentDate || doc.date || doc.createdAt;
    const dateMs = docDate ? new Date(docDate).getTime() : 0;
    if (!byComp.has(cid)) byComp.set(cid, []);
    byComp.get(cid).push({ dateMs, isImported: Boolean(doc.isImported), items: doc.items || [] });
  }

  for (const sk of validKeys) {
    const cutoffMs = sk.dateCutoff ? new Date(sk.dateCutoff).getTime() : Infinity;
    const bottleSet = new Set(sk.bids.map(b => String(b)));
    let total = 0;
    for (const cid of sk.cids) {
      const compDocs = byComp.get(String(cid));
      if (!compDocs) continue;
      for (const d of compDocs) {
        if (!sk.forOldStock && d.isImported) continue;
        if (d.dateMs > cutoffMs) continue;
        for (const it of d.items) {
          if (it.bottleId && bottleSet.has(String(it.bottleId))) {
            total += Number(it.totalQty) || (Number(it.qty) * Number(it.box || 1)) || 0;
          }
        }
      }
    }
    result.set(sk.key, total);
  }

  return result;
}

function canUseIncomingBatch({ stockContext, companyId, bottleId, session }) {
  if (session || !stockContext || typeof stockContext.get !== 'function') return false;
  const contextStockVersion = stockContext.get('stockVersion');
  if (contextStockVersion !== undefined && contextStockVersion !== getStockVersion()) return false;
  if (!stockContext.get('incomingStockDocs')) return false;
  const cov = stockContext.get('incomingStockCoverage');
  if (!cov || !cov.complete) return false;
  if (!companyId || !bottleId) return false;
  return cov.companyIds.has(String(companyId)) && cov.bottleIds.has(String(bottleId));
}

function canUsePlanBatch({ stockContext, companyId, key, session }) {
  if (session || !stockContext || typeof stockContext.get !== 'function') return false;
  const contextStockVersion = stockContext.get('stockVersion');
  if (contextStockVersion !== undefined && contextStockVersion !== getStockVersion()) return false;
  if (!stockContext.get(key)) return false;
  const cov = stockContext.get('planBatchCoverage');
  if (!cov || !cov.complete || !companyId) return false;
  return cov.companyIds.has(String(companyId));
}

async function resolveActiveOpeningStock(companyId, bottle, session = null, options = {}) {
  if (!companyId || !bottle?._id) return null;
  const canonicalName = bottle.plainBottleName || bottle.bottleName;
  const key = `${String(companyId)}:${String(bottle._id)}`;
  const opBatchMap = options.openingStockMap || (options.stockContext && typeof options.stockContext.get === 'function' ? options.stockContext.get('openingStockMap') : null);
  const contextStockVersion = options.stockContext?.get?.('stockVersion');
  const openingBatchIsCurrent = contextStockVersion === undefined || contextStockVersion === getStockVersion();
  if (!session && openingBatchIsCurrent && opBatchMap && opBatchMap.has(key)) {
    return opBatchMap.get(key);
  }
  return inSession(OpeningStock.findOne({
    company: companyId,
    $or: [
      { bottleId: bottle._id },
      ...(canonicalName ? [{ canonicalPlainBottle: new RegExp(`^${escapeRegex(canonicalName)}$`, 'i') }] : [])
    ],
    isActive: true
  }), session).lean();
}

async function resolveManualPlainStockOpening(companyId, bottle, endOfDay, session = null) {
  if (!companyId || !bottle?._id) return null;
  const filter = {
    type: "plain_stock",
    companyId,
    bottleId: bottle._id,
    isDeleted: { $ne: true },
  };
  if (endOfDay) filter.date = { $lte: endOfDay };

  const entry = await inSession(
    SummaryStockEntry.findOne(filter).sort({ date: -1, updatedAt: -1, createdAt: -1 }),
    session
  ).lean();
  if (!entry) return null;

  return {
    entryId: entry._id,
    qty: Number(entry.allocatedQty ?? entry.qty) || 0,
    asOfDate: entry.date,
    importedAt: entry.updatedAt || entry.createdAt,
  };
}

/**
 * Batch loader for active OpeningStock snapshots across multiple (companyId, bottleId, canonicalName) keys.
 * Executes a single bounded OpeningStock query for all required companyIds.
 *
 * @param {Array<{ key: string, companyId: string|ObjectId, bottleId: string|ObjectId, canonicalName?: string }>} stockKeys
 * @param {{ session?: ClientSession|null }} options
 * @returns {Promise<Map<string, Object|null>>}
 */
async function loadOpeningStockBatch(stockKeys = [], { session = null } = {}) {
  const result = new Map();
  if (!Array.isArray(stockKeys) || stockKeys.length === 0) return result;

  const compIds = new Set();
  const validKeys = [];
  for (const sk of stockKeys) {
    if (!sk || !sk.key || !sk.companyId || !mongoose.Types.ObjectId.isValid(String(sk.companyId))) continue;
    compIds.add(String(sk.companyId));
    validKeys.push(sk);
  }
  if (compIds.size === 0) return result;

  const compOids = Array.from(compIds).map(id => new mongoose.Types.ObjectId(id));
  const bottleOids = [];
  const canonNames = [];
  for (const sk of validKeys) {
    if (sk.bottleId && mongoose.Types.ObjectId.isValid(String(sk.bottleId))) {
      bottleOids.push(new mongoose.Types.ObjectId(String(sk.bottleId)));
    }
    if (sk.canonicalName) {
      canonNames.push(new RegExp(`^${escapeRegex(String(sk.canonicalName).trim())}$`, 'i'));
    }
  }
  const opFilter = {
    company: { $in: compOids },
    isActive: true
  };
  if (bottleOids.length > 0 || canonNames.length > 0) {
    opFilter.$or = [];
    if (bottleOids.length > 0) opFilter.$or.push({ bottleId: { $in: bottleOids } });
    if (canonNames.length > 0) opFilter.$or.push({ canonicalPlainBottle: { $in: canonNames } });
  }
  const docs = await inSession(
    OpeningStock.find(opFilter).lean(),
    session
  );

  for (const sk of validKeys) {
    const cidStr = String(sk.companyId);
    const bidStr = sk.bottleId ? String(sk.bottleId) : '';
    const canonLower = sk.canonicalName ? String(sk.canonicalName).trim().toLowerCase() : '';
    const matched = docs.find(d =>
      String(d.company) === cidStr &&
      (
        (bidStr && d.bottleId && String(d.bottleId) === bidStr) ||
        (canonLower && d.canonicalPlainBottle && String(d.canonicalPlainBottle).trim().toLowerCase() === canonLower)
      )
    ) || null;
    result.set(sk.key, matched);
  }

  return result;
}

module.exports = {
  deriveRowLines,
  resolveEffectivePlanSplits,
  resolveBottlePerBoxDoc,
  getEffectivePrintingBpb,
  computeBottleBoxDetails,
  getConnectedBottleInfo: (...args) => require('./connectedBottlesHelper').getConnectedBottleInfo(...args),
  itemMatchesConnectedBottles: (...args) => require('./connectedBottlesHelper').itemMatchesConnectedBottles(...args),
  computePlanBottleBreakdowns,
  getPoolBottles,
  getPlanLineAllocation,
  recomputePlainStock,
  computeLivePlainStock,
  computeLivePlainStockForOldStock,
  computeSelectedPlainStock,
  deductDraftQuantitiesFromLines,
  getPoolSourceStock,
  replayStockAllocations,
  validateStockBeforeSave,
  validateStockAllocation,
  getBottleSourcesInfo,
  getStockRejectionAllocations,
  getPrintingReadyRejectionAllocations,
  getStockRejectionQtyForCompany,
  getPrintingReadyRejectionQtyForCompany,
  isStockMovementAfterOpening,
  resolveManualPlainStockOpening,
  reconcileAllActiveStock,
  evaluateStockWarning,
  loadIncomingStockBatch,
  loadOpeningStockBatch,
  getCompaniesWithBottleIncoming
};
