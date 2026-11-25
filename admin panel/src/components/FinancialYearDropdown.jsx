import React, { useState, useEffect, useCallback } from 'react';
import API from '../services/api';
import { useFinancialYear, normalizeFY } from '../context/FinancialYearContext';

export { normalizeFY };

/**
 * Shared Financial Year Dropdown component for all modules.
 * Renders only years with entries, plus current year (calculated from server today),
 * plus "All years" as the last option.
 * Connected to the shared FinancialYearContext (Topbar and page filter stay in 100% sync).
 */
export default function FinancialYearDropdown({
  module = 'incoming',
  value,
  onChange,
  className = 'form-select form-select-sm border-light-subtle bg-light shadow-none w-100',
  style = { borderRadius: 10, height: 38 },
  refreshTrigger
}) {
  const { selectedFY, setFinancialYear } = useFinancialYear();
  const [years, setYears] = useState([]);
  const [currentYear, setCurrentYear] = useState('');
  const [loading, setLoading] = useState(false);

  const fetchYears = useCallback(async () => {
    if (!module) return;
    try {
      setLoading(true);
      let res;
      try {
        res = await API.get(`/financial-years/${module}`);
      } catch (err) {
        res = await API.get(`/${module}/financial-years`);
      }

      if (res && res.data) {
        const fetchedYears = Array.isArray(res.data.years) ? res.data.years : [];
        const fetchedCurrent = res.data.currentYear || '';

        setYears(fetchedYears);
        if (fetchedCurrent) {
          setCurrentYear(fetchedCurrent);
        }

        const activeNormalized = normalizeFY(value || selectedFY);
        if (!selectedFY || (!fetchedYears.includes(activeNormalized) && activeNormalized !== 'all')) {
          if (fetchedCurrent) {
            setFinancialYear(fetchedCurrent);
            if (onChange) onChange(fetchedCurrent);
          }
        }
      }
    } catch (err) {
      console.error(`Error loading financial years for ${module}:`, err);
    } finally {
      setLoading(false);
    }
  }, [module, value, selectedFY, setFinancialYear, onChange]);

  useEffect(() => {
    fetchYears();
  }, [fetchYears, refreshTrigger]);

  useEffect(() => {
    const handleRefresh = () => {
      fetchYears();
    };
    window.addEventListener('financialYearsRefresh', handleRefresh);
    return () => {
      window.removeEventListener('financialYearsRefresh', handleRefresh);
    };
  }, [fetchYears]);

  const handleChange = (e) => {
    const selected = e.target.value;
    setFinancialYear(selected);
    if (onChange) {
      onChange(selected);
    }
  };

  const selectedValue = normalizeFY(value || selectedFY) || currentYear || 'all';

  return (
    <select
      data-testid="financial-year-dropdown"
      data-module={module}
      className={className}
      style={style}
      value={selectedValue}
      onChange={handleChange}
      disabled={loading && years.length === 0}
    >
      {years.map((y) => (
        <option key={y} value={y}>
          {y}
        </option>
      ))}
      <option value="all">All years</option>
    </select>
  );
}
