const calculateBalanceToMake = (orderQty, completedQty) =>
  (Number(orderQty) || 0) - (Number(completedQty) || 0);

const getReadyEntryQty = (plan, entry) => {
  const qty = Number(entry?.qty);
  return Number.isFinite(qty) ? qty : 0;
};

const getQtyEntryTotal = (plan, subType) =>
  (Array.isArray(plan?.qtyEntries) ? plan.qtyEntries : [])
    .filter(entry => !entry.isDeleted && entry.subType === subType)
    .reduce((sum, entry) => sum + getReadyEntryQty(plan, entry), 0);

const getPrintingReadyQty = plan => {
  if (!plan) return 0;
  const baseline = Number(plan.producedQtyInitial);
  if (plan.producedQtyInitial !== undefined && plan.producedQtyInitial !== null && Number.isFinite(baseline)) {
    return baseline + getQtyEntryTotal(plan, "ready");
  }
  const storedQty = Number(plan.producedQty ?? plan.printedQty ?? plan.readyQty);
  return Number.isFinite(storedQty) ? storedQty : 0;
};

const getCoatingCompletedQty = plan => {
  if (!plan) return 0;
  const coatingCompletedQty = Number(plan.coatingCompletedQty);
  const coatedQty = Number(plan.coatedQty);
  if (Number.isFinite(coatingCompletedQty) && Number.isFinite(coatedQty)) {
    return Math.max(coatingCompletedQty, coatedQty);
  }
  if (Number.isFinite(coatingCompletedQty)) return coatingCompletedQty;
  if (Number.isFinite(coatedQty)) return coatedQty;
  return 0;
};

const getPlanReadyQty = (plan, planType) =>
  planType === "LacquerPlan" ? getCoatingCompletedQty(plan) : getPrintingReadyQty(plan);

const normalizeBottleLineName = value =>
  String(value || "").trim().toUpperCase().replace(/\s+/g, "").replace(/\s*\.\s*/g, "");

const getBottleLineReadyQty = line => {
  const qty = Number(line?.readyQty ?? line?.readyPieces ?? line?.qty);
  return Number.isFinite(qty) && qty > 0 ? qty : 0;
};

const splitManualQtyAcrossBottleLines = (value, lines, plan = {}) => {
  const list = Array.isArray(lines) ? lines : [];
  if (!list.length) return [];

  const quantity = Number(value);
  const total = Number.isFinite(quantity) && quantity > 0 ? quantity : 0;
  const primaryId = (plan.plainBottleId?._id || plan.plainBottleId || plan.bottleId?._id || plan.bottleId)?.toString();
  const primaryName = normalizeBottleLineName(plan.plainBottleName || plan.plainBottle || plan.bottleName);
  let primaryIndex = list.findIndex(line => {
    const lineId = (line.bottleId?._id || line.bottleId)?.toString();
    return primaryId && lineId === primaryId;
  });
  if (primaryIndex < 0 && primaryName) {
    primaryIndex = list.findIndex(line => normalizeBottleLineName(line.bottleName) === primaryName);
  }
  if (primaryIndex < 0) primaryIndex = 0;

  const readyTotal = list.reduce((sum, line) => sum + getBottleLineReadyQty(line), 0);
  const shares = list.map(() => 0);
  if (readyTotal <= 0) {
    shares[primaryIndex] = total;
    return shares;
  }

  let allocated = 0;
  list.forEach((line, index) => {
    const readyQty = getBottleLineReadyQty(line);
    if (readyQty <= 0) return;
    shares[index] = Math.floor(total * readyQty / readyTotal);
    allocated += shares[index];
  });
  shares[primaryIndex] += total - allocated;
  return shares;
};

const getStockCoatedQty = (plan, preferRaw = false) => {
  if (!plan) return 0;
  if (!preferRaw && plan.stockCoatedQty !== undefined && plan.stockCoatedQty !== null && plan.stockCoatedQty !== "") {
    const stockCoatedQty = Number(plan.stockCoatedQty);
    if (Number.isFinite(stockCoatedQty)) return stockCoatedQty;
  }
  return getCoatingCompletedQty(plan);
};

const computeDeltaStockCoatedQty = (plan, submittedCoatedQty) => {
  const submittedQty = Number(submittedCoatedQty);
  if (!Number.isFinite(submittedQty) || submittedQty < 0) {
    throw new RangeError("Coating completed quantity must be a non-negative number.");
  }

  const previousRawCoatedQty = getCoatingCompletedQty(plan);
  const previousStockCoatedQty = getStockCoatedQty(plan);
  const delta = submittedQty - previousRawCoatedQty;

  return {
    previousRawCoatedQty,
    previousStockCoatedQty,
    delta,
    newStockCoatedQty: Math.max(0, previousStockCoatedQty + delta)
  };
};

const applyDeltaToStockAllocation = (
  allocations,
  plan,
  delta,
  previousRawCoatedQty,
  previousStockCoatedQty
) => {
  const hasStockSnapshot = plan?.stockCoatedQty !== undefined &&
    plan?.stockCoatedQty !== null &&
    plan?.stockCoatedQty !== "";
  const baseStockQty = Number.isFinite(Number(previousStockCoatedQty))
    ? Number(previousStockCoatedQty)
    : (hasStockSnapshot
      ? getStockCoatedQty(plan)
      : (Number.isFinite(Number(previousRawCoatedQty))
        ? Number(previousRawCoatedQty)
        : getStockCoatedQty(plan)));
  const targetQty = Math.max(0, baseStockQty + (Number(delta) || 0));
  const currentAllocation = Array.isArray(plan?.stockAllocation) ? plan.stockAllocation : [];
  const getTotal = values => values.reduce((sum, item) => sum + Math.max(0, Number(item.qty) || 0), 0);
  const submittedAllocation = Array.isArray(allocations) ? allocations : [];

  if (
    Number(delta) === 0 &&
    getTotal(currentAllocation) === targetQty &&
    (submittedAllocation.length === 0 || getTotal(submittedAllocation) !== targetQty)
  ) {
    return currentAllocation.map(item => ({ ...item }));
  }

  let source = submittedAllocation.length > 0 ? submittedAllocation : currentAllocation;
  let sourceTotal = getTotal(source);
  if (sourceTotal === 0 && currentAllocation.length > 0) {
    source = currentAllocation;
    sourceTotal = getTotal(source);
  }

  if (source.length === 0 && targetQty > 0) {
    const companyId = plan?.companyId?._id || plan?.companyId;
    source = companyId
      ? [{
        companyId,
        bottleId: plan?.bottleId || undefined,
        bottleName: plan?.bottleName || undefined,
        qty: targetQty
      }]
      : [];
    sourceTotal = getTotal(source);
  }

  if (source.length > 0 && sourceTotal === 0 && targetQty > 0) {
    source = source.map((item, index) => ({ ...item, qty: index === 0 ? targetQty : 0 }));
    sourceTotal = targetQty;
  }

  if (source.length === 0 || sourceTotal === 0) {
    return source.map(item => ({ ...item, qty: 0 }));
  }

  let allocatedQty = 0;
  return source.map((item, index) => {
    const qty = index === source.length - 1
      ? targetQty - allocatedQty
      : Math.floor(targetQty * Math.max(0, Number(item.qty) || 0) / sourceTotal);
    allocatedQty += qty;
    return { ...item, qty };
  });
};

const isCoatingHistoryEntry = entry =>
  entry.subType === "coated" ||
  entry.type === "coatedQty" ||
  (entry.type === "edit-adjustment" && entry.subType === "coated");

const isRejectionHistoryEntry = entry =>
  isCoatingHistoryEntry(entry) ||
  (entry.type === "coatingCompletedQty" && entry.subType === "carried");

const getEntryRejectionQty = (entry, boxQty = 0) => {
  if (entry.rejectionQty !== undefined && entry.rejectionQty !== null) {
    const rejectionQty = Number(entry.rejectionQty);
    if (Number.isInteger(rejectionQty)) {
      if ((entry.type === 'subtracted' || entry.action === 'subtract') && rejectionQty > 0) {
        return -rejectionQty;
      }
      return rejectionQty;
    }
  }
  const rawBoxes = Number(entry.rejectionBoxes) || 0;
  const rawLoose = Number(entry.rejectionLooseQty) || 0;
  if (!Number.isInteger(rawBoxes) || !Number.isInteger(rawLoose)) return 0;
  const boxes = rawBoxes;
  const loose = rawLoose;
  const total = boxes * (Number(boxQty) || 0) + loose;
  if ((entry.type === 'subtracted' || entry.action === 'subtract') && total > 0) {
    return -total;
  }
  return total;
};

const getCoatingRejectedQty = (entries, boxQty = 0) =>
  (Array.isArray(entries) ? entries : [])
    .filter(entry =>
      !entry.isDeleted &&
      isRejectionHistoryEntry(entry) &&
      ((entry.type === "coatingCompletedQty" && entry.subType === "carried") || (Number(entry.qty) || 0) > 0 || getEntryRejectionQty(entry, boxQty) !== 0)
    )
    .reduce((sum, entry) => sum + getEntryRejectionQty(entry, boxQty), 0);

const getStockDeductibleRejectedQty = (entries, boxQty = 0) =>
  (Array.isArray(entries) ? entries : [])
    .filter(entry =>
      !entry.isDeleted &&
      entry.subType !== "carried" &&
      isCoatingHistoryEntry(entry) &&
      ((Number(entry.qty) || 0) > 0 || getEntryRejectionQty(entry, boxQty) !== 0)
    )
    .reduce((sum, entry) => sum + getEntryRejectionQty(entry, boxQty), 0);

const getActiveCoatingEntryQty = entries =>
  (Array.isArray(entries) ? entries : [])
    .filter(entry => !entry.isDeleted && isCoatingHistoryEntry(entry))
    .reduce((sum, entry) => sum + (Number(entry.qty) || 0), 0);

module.exports = {
  calculateBalanceToMake,
  getReadyEntryQty,
  getQtyEntryTotal,
  getPrintingReadyQty,
  getPlanReadyQty,
  splitManualQtyAcrossBottleLines,
  getCoatingCompletedQty,
  getStockCoatedQty,
  computeDeltaStockCoatedQty,
  applyDeltaToStockAllocation,
  getCoatingRejectedQty,
  getStockDeductibleRejectedQty,
  getEntryRejectionQty,
  getActiveCoatingEntryQty,
  isCoatingHistoryEntry
};
