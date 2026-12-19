import React, { useState, useEffect, useCallback } from 'react';
import API from '../services/api';
import { useFinancialYear, normalizeFY } from '../context/FinancialYearContext';

export { normalizeFY };

// Module-level cache & in-flight deduplication for /financial-years/:module
const fyModuleCache = new Map(); // module -> { years, currentYear, ts }
const fyInFlight = new Map();    // module -> Promise
const FY_CACHE_TTL_MS = 15000;

if (typeof window !== 'undefined') {
  window.__invalidateFYCache = () => {
    fyModuleCache.clear();
  };
}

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

  const fetchYears = useCallback(async (force = false) => {
    if (!module) return;
    const now = Date.now();
    const cached = !force ? fyModuleCache.get(module) : null;
    if (cached && now - cached.ts < FY_CACHE_TTL_MS) {
      setYears(cached.years);
      if (cached.currentYear) setCurrentYear(cached.currentYear);
      return;
    }

    try {
      setLoading(true);
      let reqPromise = !force ? fyInFlight.get(module) : null;
      if (!reqPromise) {
        reqPromise = (async () => {
          try {
            return await API.get(`/financial-years/${module}`);
          } catch (err) {
            return await API.get(`/${module}/financial-years`);
          }
        })().finally(() => {
          fyInFlight.delete(module);
        });
        fyInFlight.set(module, reqPromise);
      }
      const res = await reqPromise;

      if (res && res.data) {
        const fetchedYears = Array.isArray(res.data.years) ? res.data.years : [];
        const fetchedCurrent = res.data.currentYear || '';

        fyModuleCache.set(module, { years: fetchedYears, currentYear: fetchedCurrent, ts: Date.now() });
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
