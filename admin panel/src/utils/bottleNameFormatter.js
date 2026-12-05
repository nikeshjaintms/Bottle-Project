/**
 * Bottle Name Formatter Utility
 * 
 * Provides consistent formatting for bottle display names across the frontend.
 * Handles washing suffix display without duplication.
 */

/**
 * Format bottle display name with washing suffix if applicable
 * @param {Object} bottle - Bottle object with bottleName, plainBottleName, etc.
 * @param {boolean} isWashing - Whether this is a washing bottle
 * @returns {string} - Formatted display name
 */
export const formatBottleDisplayName = (bottle, isWashing = false) => {
  if (!bottle) {
    return '';
  }

  // Get the bottle name from various possible fields
  const bottleName = bottle.bottleName || bottle.plainBottleName || '';
  
  if (!bottleName) {
    return '';
  }

  // Check if the bottle name already contains a washing suffix to prevent duplication
  if (hasWashingSuffix(bottleName)) {
    return bottleName;
  }

  // Add washing suffix if applicable
  if (isWashing) {
    return `${bottleName} - WASHING`;
  }

  return bottleName;
};

/**
 * Format display name from raw string bottle name and isWashing flag
 * @param {string} rawBottleName - Raw bottle name
 * @param {boolean} isWashing - Whether this is a washing bottle
 * @returns {string} - Formatted display name
 */
export const formatBottleNameFromString = (rawBottleName, isWashing = false) => {
  if (!rawBottleName || typeof rawBottleName !== 'string') {
    return '';
  }

  const trimmed = rawBottleName.trim();
  
  if (!trimmed) {
    return '';
  }

  // Check if already has washing suffix to prevent duplication
  if (hasWashingSuffix(trimmed)) {
    return trimmed;
  }

  // Add washing suffix if applicable
  if (isWashing) {
    return `${trimmed} - WASHING`;
  }

  return trimmed;
};

/**
 * Check if a bottle name appears to already have a washing suffix
 * @param {string} bottleName - Bottle name to check
 * @returns {boolean} - True if bottle name contains washing suffix
 */
export const hasWashingSuffix = (bottleName) => {
  if (!bottleName || typeof bottleName !== 'string') {
    return false;
  }

  // Pattern to match washing suffixes with various separators and typo variants
  const washingPattern = /\s*(?:[-\s/_()]*(?:WASHING|WOSHING|WASH\s+ING)\s*)+$/i;
  return washingPattern.test(bottleName.trim());
};

/**
 * Extract washing status and base name from a display name
 * @param {string} displayName - Display name that may contain washing suffix
 * @returns {{baseName: string, isWashing: boolean}} - Base name and washing flag
 */
export const extractWashingInfo = (displayName) => {
  if (!displayName || typeof displayName !== 'string') {
    return { baseName: '', isWashing: false };
  }

  const trimmed = displayName.trim();
  const washingPattern = /\s*(?:[-\s/_()]*(?:WASHING|WOSHING|WASH\s+ING)\s*)+$/i;
  
  const match = trimmed.match(washingPattern);
  if (match) {
    return {
      baseName: trimmed.slice(0, -match[0].length).trim(),
      isWashing: true
    };
  }

  return {
    baseName: trimmed,
    isWashing: false
  };
};
