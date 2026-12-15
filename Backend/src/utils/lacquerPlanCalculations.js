const calculateBalanceToMake = (orderQty, completedQty) =>
  (Number(orderQty) || 0) - (Number(completedQty) || 0);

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

const getStockCoatedQty = (plan, preferRaw = false) => {
  if (!plan) return 0;
  if (!preferRaw && plan.stockCoatedQty !== undefined && plan.stockCoatedQty !== null && plan.stockCoatedQty !== "") {
    const stockCoatedQty = Number(plan.stockCoatedQty);
    if (Number.isFinite(stockCoatedQty)) return stockCoatedQty;
  }
  return getCoatingCompletedQty(plan);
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

/**
 * Compute delta-based stock coated qty update
 * 
 * Delta rule:
 * - If row has existing stockCoatedQty: newStockCoatedQty = previous + (submitted - rawCoated)
 * - If row is old (no stockCoatedQty): newStockCoatedQty = submitted (backward compat)
 * - Never below 0
 * 
 * @param {Object} existingPlan - The existing plan document
 * @param {Number} submittedCoatingQty - The new coating completed qty submitted
 * @returns {Object} { newStockCoatedQty, delta }
 */
const computeDeltaStockCoatedQty = (existingPlan, submittedCoatingQty) => {
  if (!existingPlan) {
    return { newStockCoatedQty: submittedCoatingQty, delta: 0 };
  }

  const rawCoatingCompletedQty = getCoatingCompletedQty(existingPlan);
  const delta = Number(submittedCoatingQty) - Number(rawCoatingCompletedQty);
  
  const hasExistingStockCoatedQty = 
    existingPlan.stockCoatedQty !== undefined && 
    existingPlan.stockCoatedQty !== null && 
    existingPlan.stockCoatedQty !== "";
  
  if (hasExistingStockCoatedQty) {
    // Delta rule: apply offset
    const previousStockCoatedQty = Number(existingPlan.stockCoatedQty);
    const newStockCoatedQty = Math.max(0, previousStockCoatedQty + delta);
    return { newStockCoatedQty, delta };
  } else {
    // Old row: set from submitted value
    return { newStockCoatedQty: Math.max(0, Number(submittedCoatingQty)), delta };
  }
};

/**
 * Apply delta to stock allocation
 * 
 * For multi-line plans, maintain the proportion of each allocation line
 * relative to the total, then apply delta to each line.
 * 
 * @param {Array} existingAllocation - Existing stockAllocation array
 * @param {Object} existingPlan - The existing plan document
 * @param {Number} delta - The change in coating qty
 * @param {Number} previousCoatingCompletedQty - Raw coating completed qty before this save
 * @returns {Array} Updated stockAllocation
 */
const applyDeltaToStockAllocation = (existingAllocation, existingPlan, delta, previousCoatingCompletedQty) => {
  if (!Array.isArray(existingAllocation) || existingAllocation.length === 0) {
    return existingAllocation;
  }

  if (delta === 0) {
    return existingAllocation;
  }

  const hasExistingStockCoatedQty = 
    existingPlan && 
    existingPlan.stockCoatedQty !== undefined && 
    existingPlan.stockCoatedQty !== null && 
    existingPlan.stockCoatedQty !== "";

  if (!hasExistingStockCoatedQty) {
    // Old row: keep allocation as-is
    return existingAllocation;
  }

  // Apply delta proportionally to each line maintaining the ratio
  const previousStockCoatedQty = getStockCoatedQty(existingPlan);
  const totalAllocationQty = existingAllocation.reduce((sum, a) => sum + (Number(a.qty) || 0), 0);
  
  if (totalAllocationQty === 0 || delta === 0) {
    return existingAllocation;
  }

  const updatedAllocation = existingAllocation.map((allocation, index, array) => {
    const allocQty = Number(allocation.qty) || 0;
    // Calculate this line's proportion of the total
    const proportion = allocQty / totalAllocationQty;
    // Apply delta proportionally
    const allocDelta = Math.round(proportion * delta);
    
    return {
      ...allocation,
      qty: Math.max(0, allocQty + allocDelta)
    };
  });

  return updatedAllocation;
};

module.exports = {
  calculateBalanceToMake,
  getCoatingCompletedQty,
  getStockCoatedQty,
  getCoatingRejectedQty,
  getStockDeductibleRejectedQty,
  getEntryRejectionQty,
  getActiveCoatingEntryQty,
  isCoatingHistoryEntry,
  computeDeltaStockCoatedQty,
  applyDeltaToStockAllocation
};
