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
let savedLacquerListState = null;
export const getSavedLacquerListState = () => {
  if (!savedLacquerListState) return null;
  if (savedLacquerListState.userId && savedLacquerListState.userId !== getActiveUserId()) {
    savedLacquerListState = null;
    return null;
  }
  return savedLacquerListState;
};
export const saveLacquerListState = (state) => {
  savedLacquerListState = state ? { ...state, userId: getActiveUserId() } : null;
};
export const clearSavedLacquerListState = () => { savedLacquerListState = null; };

/**
 * Custom hook for infinite scroll pagination on Lacquer Plan list
 * State machine: status = 'idle' | 'loadingFirst' | 'loadingMore' | 'error' | 'done'
 * Features:
 * - 20s timeout with AbortController
 * - Deduplication by _id
 * - Independent totals aggregation fetch
 * - In-place updates/removals for actions without scroll jumps
 */
export const useLacquerPlanInfiniteScroll = (filters, initialSavedState = null) => {
  const { selectedDate, fromDate, toDate, search, selectedCompanyId, selectedBrandId } = filters;

  const hasInitialSaved = Boolean(initialSavedState && Array.isArray(initialSavedState.items) && initialSavedState.items.length > 0);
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
  const sentinelRef = useRef(null);
  const loadTimeoutRef = useRef(null);

  // Fetch totals independently (no timeout, no blocking list)
  const fetchTotals = useCallback(async () => {
    try {
      const params = {
        date: (!fromDate && !toDate) ? selectedDate : '',
        fromDate,
        toDate,
        search,
        companyId: selectedCompanyId,
        brandId: selectedBrandId
      };

      const res = await API.get('/lacquer-plan/totals', { params });
      return res.data?.data || null;
    } catch (err) {
      console.error('Failed to fetch lacquer plan totals:', err);
      return null;
    }
  }, [selectedDate, fromDate, toDate, search, selectedCompanyId, selectedBrandId]);

  // Fetch paginated page with 20-second timeout
  const fetchPage = useCallback(async (pageCursor, requestId) => {
    return new Promise(async (resolve, reject) => {
      try {
        const params = {
          limit: 10,
          date: (!fromDate && !toDate) ? selectedDate : '',
          fromDate,
          toDate,
          search,
          companyId: selectedCompanyId,
          brandId: selectedBrandId
        };

        if (pageCursor) {
          params.cursor = pageCursor;
        }

        const parentController = abortControllerRef.current;
        const pageController = new AbortController();
        if (parentController?.signal?.aborted) {
          return resolve(null);
        }
        const onParentAbort = () => pageController.abort();
        parentController?.signal?.addEventListener('abort', onParentAbort, { once: true });

        let timedOut = false;
        const timeoutHandle = setTimeout(() => {
          timedOut = true;
          pageController.abort();
        }, 60000);

        try {
          const res = await API.get('/lacquer-plan/paginated', {
            params,
            signal: pageController.signal
          });

          // Check for stale response
          if (requestId !== requestIdRef.current) {
            return resolve(null);
          }

          resolve({
            items: res.data?.data?.items || [],
            nextCursor: res.data?.data?.nextCursor || null,
            hasMore: res.data?.data?.hasMore || false
          });
        } finally {
          clearTimeout(timeoutHandle);
          parentController?.signal?.removeEventListener('abort', onParentAbort);
        }
      } catch (err) {
        if (err.name === 'AbortError' || err.name === 'CanceledError' || err.code === 'ERR_CANCELED' || err.message === 'canceled') {
          if (typeof timedOut !== 'undefined' && timedOut) {
            return reject(new Error('Request timed out. Please retry.'));
          }
          return resolve(null);
        }
        reject(err);
      }
    });
  }, [selectedDate, fromDate, toDate, search, selectedCompanyId, selectedBrandId]);

  // Reset and reload from first page
  const resetAndLoad = useCallback(async () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    if (loadTimeoutRef.current) {
      clearTimeout(loadTimeoutRef.current);
    }

    abortControllerRef.current = new AbortController();
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;

    setStatus('loadingFirst');
    setError(null);
    setItems([]);
    setCursor(null);
    setHasMore(true);
    loadedIdsRef.current = new Set();

    try {
      const pageData = await fetchPage(null, requestId);

      if (requestId === requestIdRef.current) {
        if (pageData) {
          setItems(pageData.items);
          setCursor(pageData.nextCursor);
          setHasMore(pageData.hasMore);
          pageData.items.forEach(item => loadedIdsRef.current.add(String(item._id)));
          setStatus(pageData.items.length === 0 ? 'done' : 'idle');
        } else {
          setStatus('idle');
        }
      }
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'CanceledError' || err.code === 'ERR_CANCELED' || err.message === 'canceled') {
        return;
      }
      if (requestId === requestIdRef.current) {
        setError(err.message || 'Failed to load lacquer plans');
        setStatus('error');
      }
    }

    // Fetch totals independently
    fetchTotals().then(totalsData => {
      if (requestId === requestIdRef.current) {
        setTotals(totalsData);
      }
    });
  }, [fetchPage, fetchTotals]);

  // Load next page
  const loadNextPage = useCallback(async () => {
    if (status === 'loadingMore' || !hasMore || !cursor) return;

    const requestId = requestIdRef.current;
    setStatus('loadingMore');

    try {
      const pageData = await fetchPage(cursor, requestId);

      if (requestId === requestIdRef.current && pageData) {
        const newItems = pageData.items.filter(item => !loadedIdsRef.current.has(String(item._id)));
        newItems.forEach(item => loadedIdsRef.current.add(String(item._id)));

        setItems(prev => [...prev, ...newItems]);
        setCursor(pageData.nextCursor);
        setHasMore(pageData.hasMore);
        setStatus('idle');
      } else if (requestId === requestIdRef.current) {
        setStatus('idle');
      }
    } catch (err) {
      if (err.name === 'AbortError' || err.name === 'CanceledError' || err.code === 'ERR_CANCELED' || err.message === 'canceled') {
        if (requestId === requestIdRef.current) {
          setStatus('idle');
        }
        return;
      }
      if (requestId === requestIdRef.current) {
        setError(err.message || 'Failed to load more plans');
        setStatus('error');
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
      const res = await API.get('/lacquer-plan/changes', { params: { since: sinceMs || '' } });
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

  // Update item in place (no full reload, keeps scroll position)
  const updateItem = useCallback((id, updates) => {
    setItems(prev => prev.map(item => {
      if (String(item._id) === String(id)) {
        return { ...item, ...updates };
      }
      return item;
    }));
  }, []);

  // Remove item in place (for delete action)
  const removeItem = useCallback((id) => {
    setItems(prev => {
      const target = prev.find(i => String(i._id) === String(id));
      if (!target) return prev;
      loadedIdsRef.current.delete(String(id));
      const filtered = prev.filter(i => String(i._id) !== String(id));

      // Recalculate block spans if deleted row belonged to a block
      if (target.blockKey) {
        const blockRows = filtered.filter(i => i.blockKey === target.blockKey);
        const newBlockSize = blockRows.length;
        return filtered.map(item => {
          if (item.blockKey === target.blockKey) {
            const idxInBlock = blockRows.indexOf(item);
            return {
              ...item,
              blockSize: newBlockSize,
              blockIndex: idxInBlock,
              isFirstInBlock: (idxInBlock === 0),
              bottleSpan: (idxInBlock === 0) ? newBlockSize : 0,
              stockSpan: (idxInBlock === 0) ? newBlockSize : 0
            };
          }
          return item;
        });
      }
      return filtered;
    });
  }, []);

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
