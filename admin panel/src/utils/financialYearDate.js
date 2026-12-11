export function getDefaultDateForFinancialYear(financialYear) {
  const today = new Date().toISOString().split('T')[0];
  const match = String(financialYear || '').match(/(\d{4})/);
  if (!match) return today;

  const startYear = Number(match[1]);
  const startDate = `${startYear}-04-01`;
  const endDate = `${startYear + 1}-03-31`;
  if (today < startDate) return startDate;
  if (today > endDate) return endDate;
  return today;
}
