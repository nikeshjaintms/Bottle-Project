/**
 * importedFilter.js
 * 
 * Single source of truth for filtering imported documents (Incoming, Dispatch, ShrenoIncoming).
 * Per Prompt BR: imported records are real data and are included in stock recompute, allocations,
 * dropdown options, reconcile, and downstream inventory calculations.
 */

// Query fragment: exclude imported documents from stock calculations
const NOT_IMPORTED_FILTER = {
  isImported: { $ne: true }
};

/**
 * Returns a filter query object excluding imported documents
 * @param {Object} [additionalFilter={}] - Existing query filter
 * @returns {Object} Combined filter
 */
function getNotImportedFilter(additionalFilter = {}) {
  return {
    ...additionalFilter,
    isImported: { $ne: true }
  };
}

/**
 * Returns an aggregation $match stage excluding imported documents
 * @param {Object} [additionalMatch={}] - Existing match object
 * @returns {Object} Aggregation pipeline stage
 */
function getNotImportedMatch(additionalMatch = {}) {
  return {
    $match: {
      ...additionalMatch,
      isImported: { $ne: true }
    }
  };
}

module.exports = {
  NOT_IMPORTED_FILTER,
  getNotImportedFilter,
  getNotImportedMatch
};
