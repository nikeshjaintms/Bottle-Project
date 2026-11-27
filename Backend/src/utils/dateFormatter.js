/**
 * Shared date formatting utility
 * Formats dates in dd.mm.yy format (matching Summary module export format)
 * Timezone-safe: uses local date interpretation (not UTC conversion)
 */

/**
 * Format a Date to dd.mm.yy (e.g., 30.10.26)
 * Matches the Summary export format exactly
 * @param {Date|string|null} d - The date to format
 * @returns {string} Formatted date or empty string if invalid
 */
function formatDateDDMMYY(d) {
  if (!d) return "";
  const dateObj = new Date(d);
  if (isNaN(dateObj.getTime())) return String(d);
  const day = String(dateObj.getDate()).padStart(2, "0");
  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
  const year = String(dateObj.getFullYear()).slice(-2);
  return `${day}.${month}.${year}`;
}

/**
 * Format a Date to dd/mm/yyyy (e.g., 30/10/2026)
 * For display in longer formats
 * @param {Date|string|null} d - The date to format
 * @returns {string} Formatted date or empty string if invalid
 */
function formatDateDDMMYYYY(d) {
  if (!d) return "";
  const dateObj = new Date(d);
  if (isNaN(dateObj.getTime())) return String(d);
  const day = String(dateObj.getDate()).padStart(2, "0");
  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
  const year = String(dateObj.getFullYear());
  return `${day}/${month}/${year}`;
}

module.exports = {
  formatDateDDMMYY,
  formatDateDDMMYYYY
};
