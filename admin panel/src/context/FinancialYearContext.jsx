import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import API from '../services/api';

const FinancialYearContext = createContext(null);

export function normalizeFY(val) {
  if (!val || String(val).trim().toLowerCase() === 'all' || String(val).trim().toLowerCase() === 'all years') {
    return 'all';
  }
  const match = String(val).match(/(\d{4})/);
  if (match) {
    const startYear = parseInt(match[1], 10);
    return `FY ${startYear}-${startYear + 1}`;
  }
  return String(val);
}

export function toBackendFY(val) {
  if (!val || String(val).trim().toLowerCase() === 'all' || String(val).trim().toLowerCase() === 'all years') {
    return 'all';
  }
  const match = String(val).match(/(\d{4})/);
  if (match) {
    const startYear = parseInt(match[1], 10);
    return `${startYear}-${String(startYear + 1).slice(-2)}`;
  }
  return String(val);
}

let inFlightFYPromise = null;
let cachedFYData = null;

export function FinancialYearProvider({ children }) {
  const [selectedFY, setSelectedFYState] = useState(() => {
    const sessionVal = sessionStorage.getItem('selectedFinancialYear');
    return sessionVal ? normalizeFY(sessionVal) : '';
  });
  const [currentFY, setCurrentFY] = useState('');
  const [availableFYs, setAvailableFYs] = useState([]);
  const [loading, setLoading] = useState(false);

  const loadFinancialYears = useCallback(async (force = false) => {
    try {
      setLoading(true);
      let data = !force ? cachedFYData : null;
      if (!data) {
        if (!inFlightFYPromise || force) {
          inFlightFYPromise = (async () => {
            try {
              const r = await API.get('/financial-years/summary');
              return r?.data || null;
            } catch (err) {
              const r = await API.get('/financial-years/incoming');
              return r?.data || null;
            } finally {
              inFlightFYPromise = null;
            }
          })();
        }
        data = await inFlightFYPromise;
        if (data) cachedFYData = data;
      }

      if (data) {
        const fetchedYears = Array.isArray(data.years) ? data.years : [];
        const fetchedCurrent = data.currentYear || '';

        setAvailableFYs(fetchedYears);
        if (fetchedCurrent) {
          setCurrentFY(fetchedCurrent);
        }

        const sessionVal = sessionStorage.getItem('selectedFinancialYear');
        if (!sessionVal) {
          // New session default to current financial year
          if (fetchedCurrent) {
            setSelectedFYState(fetchedCurrent);
            sessionStorage.setItem('selectedFinancialYear', fetchedCurrent);
          }
        } else {
          // Verify sessionVal exists or is 'all'
          const norm = normalizeFY(sessionVal);
          if (fetchedYears.includes(norm) || norm === 'all') {
            setSelectedFYState(norm);
          } else if (fetchedCurrent) {
            setSelectedFYState(fetchedCurrent);
            sessionStorage.setItem('selectedFinancialYear', fetchedCurrent);
          }
        }
      }
    } catch (err) {
      console.error('Error loading financial years in context:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadFinancialYears();

    const handleRefresh = () => {
      loadFinancialYears(true);
    };
    window.addEventListener('financialYearsRefresh', handleRefresh);
    return () => {
      window.removeEventListener('financialYearsRefresh', handleRefresh);
    };
  }, [loadFinancialYears]);

  const setFinancialYear = useCallback((newVal) => {
    const norm = normalizeFY(newVal);
    setSelectedFYState(norm);
    sessionStorage.setItem('selectedFinancialYear', norm);
    window.dispatchEvent(new CustomEvent('financialYearChanged', { detail: norm }));
  }, []);

  const value = {
    selectedFY: selectedFY || currentFY || 'all',
    setFinancialYear,
    currentFY,
    availableFYs,
    loading,
    refreshYears: loadFinancialYears
  };

  return (
    <FinancialYearContext.Provider value={value}>
      {children}
    </FinancialYearContext.Provider>
  );
}

export function useFinancialYear() {
  const context = useContext(FinancialYearContext);
  if (!context) {
    throw new Error('useFinancialYear must be used within a FinancialYearProvider');
  }
  return context;
}

export default FinancialYearContext;
