/**
 * Washing Normalizer Utility
 * 
 * Recognizes washing suffix variations and extracts base bottle name.
 * Supports patterns like: -WASHING, - WASHING, (WASHING), /WASHING, _WASHING
 * Also handles typos: WOSHING, WASH ING
 * Case-insensitive and handles extra spaces.
 */

/**
 * Normalize a bottle name by extracting washing suffix if present
 * @param {string} bottleName - Raw bottle name from input
 * @returns {{baseBottleName: string, isWashing: boolean}} - Base bottle and washing flag
 */
function normalizeWashingVariant(bottleName) {
  if (!bottleName || typeof bottleName !== 'string') {
    return { baseBottleName: '', isWashing: false };
  }

  const original = bottleName.trim();
  if (!original) {
    return { baseBottleName: '', isWashing: false };
  }

  // Pattern to match washing suffixes with various separators and typo variants
  // Matches: -WASHING, - WASHING, (WASHING), /WASHING, _WASHING, (WOSHING), (WASH ING), etc.
  // Handle parentheses as optional separators
  const washingPattern = /\s*[\-\s\/_]*\(?\s*(?:WASHING|WOSHING|WASH\s+ING)\s*\)?\s*$/i;

  const match = original.match(washingPattern);
  if (match) {
    const baseBottleName = original.slice(0, -match[0].length).trim();
    return {
      baseBottleName,
      isWashing: true
    };
  }

  return {
    baseBottleName: original,
    isWashing: false
  };
}

/**
 * Check if a bottle name appears to already have a washing suffix
 * @param {string} bottleName - Bottle name to check
 * @returns {boolean} - True if bottle name contains washing suffix
 */
function hasWashingSuffix(bottleName) {
  if (!bottleName || typeof bottleName !== 'string') {
    return false;
  }

  const washingPattern = /\s*[\-\s\/_]*\(?\s*(?:WASHING|WOSHING|WASH\s+ING)\s*\)?\s*$/i;
  return washingPattern.test(bottleName.trim());
}

/**
 * Format display name with washing suffix
 * @param {string} baseBottleName - Base bottle name
 * @param {boolean} isWashing - Whether this is a washing bottle
 * @returns {string} - Formatted display name
 */
function formatDisplayBottleName(baseBottleName, isWashing) {
  if (!baseBottleName || typeof baseBottleName !== 'string') {
    return '';
  }

  const trimmed = baseBottleName.trim();
  if (!trimmed) {
    return '';
  }

  // Prevent duplicate suffixes
  if (isWashing && !hasWashingSuffix(trimmed)) {
    return `${trimmed} - WASHING`;
  }

  return trimmed;
}

module.exports = {
  normalizeWashingVariant,
  hasWashingSuffix,
  formatDisplayBottleName
};
