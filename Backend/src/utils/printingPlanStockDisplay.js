const hasNumericValue = value =>
  value !== null &&
  value !== undefined &&
  String(value).trim() !== '' &&
  Number.isFinite(Number(value));

const hasImportedStock = value => hasNumericValue(value) && Number(value) >= 0;

const getImportedStockBalance = (stock, printedQty, rejectionQty = 0) => {
  if (!hasImportedStock(stock)) return null;

  return Math.max(
    0,
    Number(stock) - Math.max(0, Number(printedQty) || 0) - Math.max(0, Number(rejectionQty) || 0)
  );
};

const getReadyRejectionQty = plan => {
  if (hasNumericValue(plan?.readyRejectionQty)) return Number(plan.readyRejectionQty);
  return (plan?.qtyEntries || [])
    .filter(entry => !entry.isDeleted && (entry.subType === "ready" || entry.subType === "carried"))
    .reduce((sum, entry) => sum + (Number(entry.rejectionQty) || 0), 0);
};

const getImportedPlainStockDisplay = (plan, liveStock) => {
  return hasNumericValue(liveStock) ? Number(liveStock) : null;
};

module.exports = {
  getImportedPlainStockDisplay,
  getImportedStockBalance,
  hasImportedStock
};
