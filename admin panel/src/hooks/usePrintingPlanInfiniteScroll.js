import { useState, useRef, useCallback, useEffect } from 'react';
import API from '../services/api';

// In-memory state (survives SPA navigation, resets on F5 / refresh / new tab / user change)
const getActiveUserId = () => {
  try {
    const raw = localStorage.getItem('user');
    return raw ? String(JSON.parse(raw)?._id || '') : '';
  } catch {
    return '';
  }
};
let savedPrintingListState = null;
export const getSavedPrintingListState = () => {
  if (!savedPrintingListState) return null;
  if (savedPrintingListState.userId && savedPrintingListState.userId !== getActiveUserId()) {
    savedPrintingListState = null;
    return null;
  }
  return savedPrintingListState;
};
export const savePrintingListState = (state) => {
  savedPrintingListState = state ? { ...state, userId: getActiveUserId() } : null;
};
export const clearSavedPrintingListState = () => { savedPrintingListState = null; };

/**
 * Custom hook for infinite scroll pagination on Printing Plan list
 * Robust state machine: status = idle | loadingFirst | loadingMore | error | done
 * No timeout can leave status stuck; totals and list fetch independently
 */
export const usePrintingPlanInfiniteScroll = (filters, initialSavedState = null) => {
  const { selectedDate, fromDate, toDate, search, selectedCompanyId } = filters;

  const hasInitialSaved = Boolean(initialSavedState && Array.isArray(initialSavedState.items) && initialSavedState.items.length > 0);
  // State machine for list (not a boolean 'loading')
  const [status, setStatus] = useState('idle'); // idle | loadingFirst | loadingMore | error | done
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [items, setItems] = useState(() => hasInitialSaved ? initialSavedState.items : []);
  const [totals, setTotals] = useState(() => hasInitialSaved ? (initialSavedState.totals || null) : null);
  const [cursor, setCursor] = useState(() => hasInitialSaved ? (initialSavedState.cursor || null) : null);
  const [hasMore, setHasMore] = useState(() => hasInitialSaved ? Boolean(initialSavedState.hasMore) : true);
  const [error, setError] = useState(null);

  // Request management
  const abortControllerRef = useRef(null);
  const requestIdRef = useRef(0);
  const loadedIdsRef = useRef(new Set(hasInitialSaved ? initialSavedState.items.map(i => String(i._id)) : []));
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const loadingMoreRef = useRef(false);
  const sentinelRef = useRef(null);
  const loadTimeoutRef = useRef(null);

  const updateItem = useCallback((id, updates) => {
    setItems(prev => prev.map(item => String(item._id) === String(id) ? { ...item, ...updates } : item));
  }, []);

  const removeItem = useCallback((id) => {
    setItems(prev => {
      const filtered = prev.filter(item => String(item._id) !== String(id));
      loadedIdsRef.current.delete(String(id));
      return filtered;
    });
  }, []);

  // Fetch totals independently (no timeout, no blocking other requests)
  const fetchTotals = useCallback(async () => {
    try {
      const params = {
        date: (!fromDate && !toDate) ? selectedDate : '',
        fromDate,
        toDate,
        search,
        companyId: selectedCompanyId
      };

      const res = await API.get('/printing-plan/totals', { params });
      return res.data?.data || null;
    } catch (err) {
      console.error('Failed to fetch printing plan totals:', err);
      return null; // Silent fail, don't block list
    }
  }, [selectedDate, fromDate, toDate, search, selectedCompanyId]);

  // Fetch paginated page with 20-second timeout
  const fetchPage = useCallback(async (pageC, requestId) => {
    const params = {
      limit: 10,
      date: (!fromDate && !toDate) ? selectedDate : '',
      fromDate,
      toDate,
      search,
      companyId: selectedCompanyId
    };

    if (pageC) {
      params.cursor = pageC;
    }

    const parentController = abortControllerRef.current;
    const pageController = new AbortController();
    if (parentController?.signal?.aborted) {
      return null;
    }
    const onParentAbort = () => pageController.abort();
    parentController?.signal?.addEventListener('abort', onParentAbort, { once: true });

    let timedOut = false;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      pageController.abort();
    }, 60000);

    try {
      const res = await API.get('/printing-plan/paginated', {
        params,
        signal: pageController.signal
      });

      if (requestId !== requestIdRef.current) {
        return null;
      }

      return {
        items: res.data?.data?.items || [],
        nextCursor: res.data?.data?.nextCursor || null,
        hasMore: res.data?.data?.hasMore || false
      };
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'CanceledError' || err.code === 'ERR_CANCELED' || err.message === 'canceled') {
        if (timedOut) {
          throw new Error('Request timed out. Please retry.');
        }
        return null;
      }
      throw err;
    } finally {
      clearTimeout(timeoutHandle);
      parentController?.signal?.removeEventListener('abort', onParentAbort);
    }
  }, [selectedDate, fromDate, toDate, search, selectedCompanyId]);

  // Reset and reload from first page
  const resetAndLoad = useCallback(async () => {
    // Abort previous request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    if (loadTimeoutRef.current) {
      clearTimeout(loadTimeoutRef.current);
    }

    abortControllerRef.current = new AbortController();
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    loadingMoreRef.current = false;

    setStatus('loadingFirst');
    setError(null);
    setItems([]);
    setCursor(null);
    setHasMore(true);
    loadedIdsRef.current = new Set();

    try {
      const pageData = await fetchPage(null, requestId);

      // Only update if this is still the current request
      if (requestId === requestIdRef.current) {
        if (pageData) {
          setItems(pageData.items);
          setCursor(pageData.nextCursor);
          setHasMore(pageData.hasMore);
          pageData.items.forEach(item => loadedIdsRef.current.add(String(item._id)));
          setStatus(pageData.items.length === 0 ? 'done' : 'idle');
        } else {
          // pageData is null (stale or aborted), don't change status
          setStatus('idle');
        }
      }
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'CanceledError' || err.code === 'ERR_CANCELED' || err.message === 'canceled') {
        return;
      }
      if (requestId === requestIdRef.current) {
        setError(err.message || 'Failed to load printing plans');
        setStatus('error');
      }
    }

    // Fetch totals independently (fire and forget)
    fetchTotals().then(totalsData => {
      if (requestId === requestIdRef.current && totalsData) {
        setTotals(totalsData);
      }
    });
  }, [fetchPage, fetchTotals]);

  // Load next page
  const loadNextPage = useCallback(async () => {
    if (loadingMoreRef.current || status === 'loadingMore' || !hasMore || !cursor) return;

    const requestId = requestIdRef.current;
    loadingMoreRef.current = true;
    setStatus('loadingMore');

    try {
      const pageData = await fetchPage(cursor, requestId);

      if (requestId === requestIdRef.current && pageData) {
        const newItems = pageData.items.filter(item => !loadedIdsRef.current.has(String(item._id)));
        pageData.items.forEach(item => loadedIdsRef.current.add(String(item._id)));

        setItems(prev => [...prev, ...newItems]);
        setCursor(pageData.nextCursor);
        setHasMore(pageData.hasMore);
        setStatus('idle');
      } else if (requestId === requestIdRef.current) {
        setStatus('idle');
      }
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'CanceledError' || err.code === 'ERR_CANCELED' || err.message === 'canceled') {
        return;
      }
      if (requestId === requestIdRef.current) {
        setError(err.message || 'Failed to load more');
        setStatus('error');
      }
    } finally {
      if (requestId === requestIdRef.current) {
        loadingMoreRef.current = false;
      }
    }
  }, [status, hasMore, cursor, fetchPage]);

  // Background refresh: keep existing rows visible, re-fetch same number of pages (10 at a time), replace in place
  const refreshInBackground = useCallback(async (targetCount = null) => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    if (loadTimeoutRef.current) {
      clearTimeout(loadTimeoutRef.current);
    }

    abortControllerRef.current = new AbortController();
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    loadingMoreRef.current = false;

    const desiredCount = Math.max(10, targetCount || itemsRef.current.length || 10);
    const pagesToFetch = Math.max(1, Math.ceil(desiredCount / 10));
    setIsRefreshing(true);

    try {
      const collected = [];
      const seenIds = new Set();
      let nextC = null;
      let more = false;

      for (let p = 0; p < pagesToFetch; p++) {
        const pageData = await fetchPage(p === 0 ? null : nextC, requestId);
        if (requestId !== requestIdRef.current || !pageData) return;
        for (const it of pageData.items) {
          const idStr = String(it._id);
          if (!seenIds.has(idStr)) {
            seenIds.add(idStr);
            collected.push(it);
          }
        }
        nextC = pageData.nextCursor;
        more = pageData.hasMore;
        if (!more || !nextC) break;
      }

      if (requestId === requestIdRef.current) {
        loadedIdsRef.current = seenIds;
        setItems(collected);
        setCursor(nextC);
        setHasMore(more);
        setError(null);
        setStatus(collected.length === 0 ? 'done' : 'idle');
      }
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'CanceledError' || err.code === 'ERR_CANCELED' || err.message === 'canceled') {
        return;
      }
    } finally {
      if (requestId === requestIdRef.current) {
        setIsRefreshing(false);
      }
    }

    fetchTotals().then(totalsData => {
      if (requestId === requestIdRef.current && totalsData) {
        setTotals(totalsData);
      }
    });
  }, [fetchPage, fetchTotals]);

  const checkAndRefreshLight = useCallback(async (sinceMs, targetCount = null) => {
    try {
      const res = await API.get('/printing-plan/changes', { params: { since: sinceMs || '' } });
      if (res.data && res.data.changed === false) {
        return { changed: false, serverTime: res.data.serverTime || Date.now() };
      }
      await refreshInBackground(targetCount);
      return { changed: true, serverTime: res.data?.serverTime || Date.now() };
    } catch {
      await refreshInBackground(targetCount);
      return { changed: true, serverTime: Date.now() };
    }
  }, [refreshInBackground]);

  // Retry on error
  const retryLoad = useCallback(() => {
    if (status === 'error' && cursor) {
      loadNextPage();
    } else if (status === 'error') {
      resetAndLoad();
    }
  }, [status, cursor, loadNextPage, resetAndLoad]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      if (loadTimeoutRef.current) {
        clearTimeout(loadTimeoutRef.current);
      }
    };
  }, []);

  // For backwards compatibility, expose 'loading' boolean
  const loading = status === 'loadingFirst' || status === 'loadingMore';

  return {
    items,
    totals,
    cursor,
    hasMore,
    loading,
    isRefreshing,
    status,
    error,
    sentinelRef,
    resetAndLoad,
    refreshInBackground,
    checkAndRefreshLight,
    loadNextPage,
    retryLoad,
    updateItem,
    removeItem
  };
};
