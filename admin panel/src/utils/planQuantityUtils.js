export const getBalanceToMake = (orderQty, completedQty) =>
  (Number(orderQty) || 0) - (Number(completedQty) || 0);

/**
 * Returns true only when looseQty is a finite number strictly greater than 0.
 */
export const hasPositiveLooseQty = (looseQty) => {
  if (looseQty === null || looseQty === undefined || looseQty === '') return false;
  const num = Number(looseQty);
  return Number.isFinite(num) && num > 0;
};

/**
 * Formats "Loose: <n>" when looseQty > 0, or returns an empty string otherwise.
 */
export const formatLooseText = (looseQty) =>
  hasPositiveLooseQty(looseQty) ? `Loose: ${Number(looseQty)}` : '';
