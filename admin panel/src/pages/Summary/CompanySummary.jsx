import { useFinancialYear } from '../../context/FinancialYearContext';
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom';
import Select from 'react-select';
import FinancialYearDropdown from '../../components/FinancialYearDropdown';
import Swal from 'sweetalert2';
import api from '../../services/api';
import { useSummaryLanguage } from '../../hooks/useSummaryLanguage';
import { compareBottleNames } from '../../utils/printingPlanSort';
import { formatBottleDisplayName } from '../../utils/bottleNameFormatter';
import ShayonaUseBox from './ShayonaUseBox';
import SummaryStockEntryBox from './SummaryStockEntryBox';
import ConnectedPlainStockBox from './ConnectedPlainStockBox';

const sortOldStockFirst = (items) => {
  if (!Array.isArray(items) || items.length === 0) return items || [];
  const isOldStock = (r) => {
    const num = String(r?.challanNo || r?.deliveryNumber || '').trim().toUpperCase();
    return num === 'OLD STOCK' || r?.isOldStock || r?.isOpeningBalance;
  };
  const oldStock = [];
  const regular = [];
  for (const item of items) {
    if (isOldStock(item)) {
      oldStock.push(item);
    } else {
      regular.push(item);
    }
  }
  return [...oldStock, ...regular];
};

export default function CompanySummary({ stockPosition = {} }) {
  const { companyId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { labels, language, toggleLanguage } = useSummaryLanguage();
  
  // Stock Position state - per bottle
  const [localStockPosition, setLocalStockPosition] = useState({});
  const [connectedGroupBottles, setConnectedGroupBottles] = useState([]);
  const [connectedTargetBottleId, setConnectedTargetBottleId] = useState('');
  const [editingCell, setEditingCell] = useState(null);
  const [editValue, setEditValue] = useState('');
  const [savingCell, setSavingCell] = useState(null);
  const [stockPositionLoading, setStockPositionLoading] = useState(false);
  const [stockPosAsOfDate, setStockPosAsOfDate] = useState(null);
  const stockPositionRequestRef = useRef(0);
  const liveStockRequestRef = useRef(0);

  // Stock position row definitions (static, never changes)
  const STOCK_POSITION_KEYS = [
    { key: 'totalIncoming', label: 'TOTAL INCOMING' },
    { key: 'totalDispatch', label: 'TOTAL DISPATCH' },
    { key: 'coated', label: 'COATED' },
    { key: 'readyToDispatch', label: 'READY TO DISPATCH' },
    { key: 'pendingOrders', label: 'PENDING ORDERS' },
    { key: 'shayonaUse', label: 'SHAYONA USE' },
    { key: 'plainBottleAvailable', label: 'PLAIN BOTTLE AVL' },
    { key: 'sample', label: 'SAMPLE' },
    { key: 'plainRejectionBroken', label: 'PLAIN REJECTION/BROKEN' },
    { key: 'processRejectionBroken', label: 'PROCESS REJECTION/BROKEN' }
  ];

  // Get current values for display (separate from structure)
  const getStockPositionValue = (key) => localStockPosition[key] ?? 0;

  // Company state
  const [company, setCompany] = useState(null);
  const [isShreno, setIsShreno] = useState(false);
  const [isPgpCompany, setIsPgpCompany] = useState(false);

  // Bottles state
  const [bottles, setBottles] = useState([]);
  const [selectedBottleId, setSelectedBottleId] = useState('');
  const stockBottleId = connectedTargetBottleId || selectedBottleId;

  useEffect(() => {
    if (!companyId || !selectedBottleId || !String(selectedBottleId).startsWith('conn_')) {
      setConnectedGroupBottles([]);
      setConnectedTargetBottleId('');
      return;
    }
    api.get('/summary-stock-entry/connected-group-info', { params: { companyId, bottleId: selectedBottleId } })
      .then((res) => {
        const bottles = res.data?.data?.bottles || [];
        setConnectedGroupBottles(bottles);
        if (bottles.length > 0) setConnectedTargetBottleId(bottles[0]._id);
      })
      .catch(() => {
        setConnectedGroupBottles([]);
        setConnectedTargetBottleId('');
      });
  }, [companyId, selectedBottleId]);
  const [hasInitializedBottle, setHasInitializedBottle] = useState(false);

  // Filter states
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [searchFilter, setSearchFilter] = useState('');
  const [debouncedSearchFilter, setDebouncedSearchFilter] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchFilter(searchFilter);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchFilter]);
    const { selectedFY: financialYear, setFinancialYear } = useFinancialYear();
  const [exporting, setExporting] = useState(false);

  // Overview data
  const [overviewData, setOverviewData] = useState([]);
  const [grandTotals, setGrandTotals] = useState(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [sortField, setSortField] = useState('bottleName');
  const [sortOrder, setSortOrder] = useState('asc');

  const PAGE_SIZE = 10;

  // Infinite-scroll cursor state for Incoming (10 rows per load)
  const [incomingItems, setIncomingItems] = useState([]);
  const [incomingTotals, setIncomingTotals] = useState(null);
  const [incomingTotal, setIncomingTotal] = useState(0);
  const [incomingHasMore, setIncomingHasMore] = useState(false);
  const [incomingLoading, setIncomingLoading] = useState(false);
  const [incomingLoadingMore, setIncomingLoadingMore] = useState(false);
  const [incomingError, setIncomingError] = useState(null);
  const incomingAbortControllerRef = useRef(null);
  const incomingRequestIdRef = useRef(0);
  const incomingCursorRef = useRef(null);
  const incomingHasMoreRef = useRef(false);
  const incomingLoadingMoreRef = useRef(false);
  const incomingScrollRef = useRef(null);
  const incomingSentinelRef = useRef(null);

  // Infinite-scroll cursor state for Dispatch (10 rows per load)
  const [dispatchItems, setDispatchItems] = useState([]);
  const [dispatchTotals, setDispatchTotals] = useState(null);
  const [dispatchTotal, setDispatchTotal] = useState(0);
  const [dispatchHasMore, setDispatchHasMore] = useState(false);
  const [dispatchLoading, setDispatchLoading] = useState(false);
  const [dispatchLoadingMore, setDispatchLoadingMore] = useState(false);
  const [dispatchError, setDispatchError] = useState(null);
  const dispatchAbortControllerRef = useRef(null);
  const dispatchRequestIdRef = useRef(0);
  const dispatchCursorRef = useRef(null);
  const dispatchHasMoreRef = useRef(false);
  const dispatchLoadingMoreRef = useRef(false);
  const dispatchScrollRef = useRef(null);
  const dispatchSentinelRef = useRef(null);

  // Infinite-scroll cursor state for Packing Material (SHRENO only, 10 rows per load)
  const [packingItems, setPackingItems] = useState([]);
  const [packingTotals, setPackingTotals] = useState(null);
  const [packingTotal, setPackingTotal] = useState(0);
  const [packingHasMore, setPackingHasMore] = useState(false);
  const [packingLoading, setPackingLoading] = useState(false);
  const [packingLoadingMore, setPackingLoadingMore] = useState(false);
  const [packingError, setPackingError] = useState(null);
  const packingAbortControllerRef = useRef(null);
  const packingRequestIdRef = useRef(0);
  const packingCursorRef = useRef(null);
  const packingHasMoreRef = useRef(false);
  const packingLoadingMoreRef = useRef(false);
  const packingScrollRef = useRef(null);
  const packingSentinelRef = useRef(null);

  // Live Stock state (for PLAIN coating shade only)
  const [liveStockTotals, setLiveStockTotals] = useState(null);
  const [liveStockLoading, setLiveStockLoading] = useState(false);

  // Initialize stock position from prop on mount
  useEffect(() => {
    if (stockPosition && Object.keys(stockPosition).length > 0) {
      setLocalStockPosition(stockPosition);
    }
  }, []); // Empty dependency - run only on mount

  // Connected bottles share one pooled stock position; function entries use stockBottleId.
  useEffect(() => {
    // Only fetch when bottle selection actually changes
    if (!selectedBottleId || selectedBottleId === 'all') {
      setLocalStockPosition({});
      setStockPosAsOfDate(null);
      setStockPositionLoading(false);
      return;
    }

    const requestId = ++stockPositionRequestRef.current;
    let isMounted = true;
    const fetchStockPositions = async () => {
      setStockPositionLoading(true);
      try {
        const res = await api.get(`/summary/company/${companyId}/bottle/${selectedBottleId}/stock-positions`, {
          params: { financialYear: financialYear || undefined, toDate: toDate || undefined }
        });
        if (isMounted && requestId === stockPositionRequestRef.current) {
          setLocalStockPosition(res.data?.data?.stock_positions || {});
          setStockPosAsOfDate(res.data?.data?.asOfDate || null);
        }
      } catch (err) {
        console.error('Failed to load bottle stock positions:', err);
        if (isMounted && requestId === stockPositionRequestRef.current) {
          setLocalStockPosition({});
        }
      } finally {
        if (isMounted && requestId === stockPositionRequestRef.current) {
          setStockPositionLoading(false);
        }
      }
    };

    fetchStockPositions();
    return () => { isMounted = false; };
  }, [companyId, selectedBottleId, financialYear, toDate]);

  const refreshStockViews = useCallback(async () => {
    if (!companyId || !selectedBottleId || selectedBottleId === 'all') return;

    const positionRequestId = ++stockPositionRequestRef.current;
    const liveRequestId = ++liveStockRequestRef.current;
    try {
      const [positionsRes, liveStockRes] = await Promise.all([
        api.get(`/summary/company/${companyId}/bottle/${selectedBottleId}/stock-positions`, {
          params: { financialYear: financialYear || undefined, toDate: toDate || undefined },
        }),
        api.get('/summary/live-stock', {
          params: { companyId, bottleId: selectedBottleId, toDate: toDate || undefined },
        }),
      ]);

      if (positionRequestId !== stockPositionRequestRef.current) return;
      setLocalStockPosition(positionsRes.data?.data?.stock_positions || {});
      setStockPosAsOfDate(positionsRes.data?.data?.asOfDate || null);

      if (liveRequestId === liveStockRequestRef.current && liveStockRes.data?.success && liveStockRes.data?.data) {
        setLiveStockTotals({
          isConnection: Boolean(liveStockRes.data.data.isConnection),
          connectionName: liveStockRes.data.data.connectionName || '',
          bottles: Array.isArray(liveStockRes.data.data.bottles) ? liveStockRes.data.data.bottles : [],
          totalAvailable: Number(liveStockRes.data.data.totalAvailable) || 0,
          availableBoxes: Number(liveStockRes.data.data.availableBoxes) || 0,
        });
      } else if (liveRequestId === liveStockRequestRef.current) {
        setLiveStockTotals(null);
      }
    } catch (err) {
      console.error('Failed to refresh stock views:', err);
    }
  }, [companyId, selectedBottleId, financialYear, toDate]);

  const saveStockPosition = async (key, value) => {
    if (!selectedBottleId || selectedBottleId === 'all') {
      Swal.fire('Error', 'Please select a specific bottle first', 'error');
      return;
    }

    setSavingCell(key);
    const numValue = Number(value) || 0;
    const originalValue = localStockPosition[key] ?? 0;

    try {
      // Build payload with all current stock position values
      const payload = {
        [key]: numValue,
        totalIncoming: key === 'totalIncoming' ? numValue : (localStockPosition.totalIncoming ?? 0),
        totalDispatch: key === 'totalDispatch' ? numValue : (localStockPosition.totalDispatch ?? 0),
        coated: key === 'coated' ? numValue : (localStockPosition.coated ?? 0),
        readyToDispatch: key === 'readyToDispatch' ? numValue : (localStockPosition.readyToDispatch ?? 0),
        pendingOrders: key === 'pendingOrders' ? numValue : (localStockPosition.pendingOrders ?? 0),
        shayonaUse: key === 'shayonaUse' ? numValue : (localStockPosition.shayonaUse ?? 0),
        plainBottleAvailable: key === 'plainBottleAvailable' ? numValue : (localStockPosition.plainBottleAvailable ?? 0),
        sample: key === 'sample' ? numValue : (localStockPosition.sample ?? 0),
        plainRejectionBroken: key === 'plainRejectionBroken' ? numValue : (localStockPosition.plainRejectionBroken ?? 0),
        processRejectionBroken: key === 'processRejectionBroken' ? numValue : (localStockPosition.processRejectionBroken ?? 0)
      };

      // Call bottle-specific API
      const res = await api.post(`/summary/company/${companyId}/bottle/${selectedBottleId}/stock-positions`, payload);
      
      // Update local state with returned values
      if (res.data?.data?.stock_positions) {
        setLocalStockPosition(res.data.data.stock_positions);
      }

      // Show success
      Swal.fire({
        icon: 'success',
        title: 'Saved',
        timer: 1500,
        showConfirmButton: false,
        toast: true,
        position: 'top-end'
      });
    } catch (err) {
      console.error('Failed to save stock position:', err);
      
      // Revert to original value on error
      setLocalStockPosition(prev => ({
        ...prev,
        [key]: originalValue
      }));

      // Show error
      Swal.fire({
        icon: 'error',
        title: 'Error',
        text: err.response?.data?.message || 'Failed to save',
        timer: 2000,
        showConfirmButton: false,
        toast: true,
        position: 'top-end'
      });
    } finally {
      setSavingCell(null);
      setEditingCell(null);
      setEditValue('');
    }
  };

  const handleCellClick = (key, value) => {
    setEditingCell(key);
    setEditValue(String(value ?? 0));
  };

  const handleCellChange = (e) => {
    const newValue = e.target.value;
    // Only allow numbers
    if (newValue === '' || /^\d+$/.test(newValue)) {
      setEditValue(newValue);
    }
  };

  const handleCellBlur = (key) => {
    // Save if value changed, otherwise just close edit mode
    if (editValue !== String(localStockPosition[key] ?? 0)) {
      saveStockPosition(key, editValue);
    } else {
      setEditingCell(null);
      setEditValue('');
    }
  };

  const handleCellKeyDown = (e, key) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (editValue !== String(localStockPosition[key] ?? 0)) {
        saveStockPosition(key, editValue);
      } else {
        setEditingCell(null);
        setEditValue('');
      }
    } else if (e.key === 'Escape') {
      setEditingCell(null);
      setEditValue('');
    }
  };

  // 1. Fetch Bottles for this Company & determine default
  useEffect(() => {
    let isMounted = true;
    const fetchBottles = async () => {
      try {
        const res = await api.get('/summary/bottles', { params: { companyId } });
        if (!isMounted) return;

        const data = res.data?.data;
        const bList = data?.bottles || [];
        const sortedBList = [...bList].sort((a, b) => compareBottleNames(a.bottleName, b.bottleName));
        setBottles(sortedBList);
        setCompany(data?.company);
        setIsShreno(Boolean(data?.company?.isShreno));
        const compName = String(data?.company?.name || '').trim().toUpperCase();
        setIsPgpCompany(compName.includes('PGP') || compName.includes('PGPL'));

        if (!hasInitializedBottle) {
          const defaultId = data?.mostRecentBottleId || (sortedBList.length > 0 ? sortedBList[0]._id : 'all');
          setSelectedBottleId(defaultId);
          setHasInitializedBottle(true);
        }
      } catch (err) {
        console.error('Failed to load company bottles:', err);
      }
    };

    fetchBottles();
    return () => { isMounted = false; };
  }, [companyId, hasInitializedBottle]);

  // 2. Fetch Overview Data when "all" bottles selected
  useEffect(() => {
    if (selectedBottleId !== 'all') return;

    let isMounted = true;
    const fetchOverview = async () => {
      setOverviewLoading(true);
      try {
        const res = await api.get('/summary/overview', {
          params: {
            companyId,
            fromDate,
            toDate,
            search: debouncedSearchFilter,
            financialYear
          }
        });
        if (isMounted) {
          setOverviewData(res.data?.data?.overview || []);
          setGrandTotals(res.data?.data?.grandTotals || null);
          if (res.data?.data?.company) {
            setCompany(res.data.data.company);
            setIsShreno(Boolean(res.data.data.company.isShreno));
            const compName = String(res.data.data.company.name || '').trim().toUpperCase();
            setIsPgpCompany(compName.includes('PGP') || compName.includes('PGPL'));
          }
        }
      } catch (err) {
        console.error('Failed to load summary overview:', err);
      } finally {
        if (isMounted) setOverviewLoading(false);
      }
    };

    fetchOverview();
    return () => { isMounted = false; };
  }, [companyId, selectedBottleId, fromDate, toDate, debouncedSearchFilter, financialYear]);

  // ========== Infinite Scroll Helpers ==========

  const fetchTotals = useCallback(async (section) => {
    try {
      let url = '';
      if (section === 'incoming') {
        url = '/summary/incoming-totals';
      } else if (section === 'dispatch') {
        url = '/summary/dispatch-totals';
      } else if (section === 'packing') {
        url = '/summary/shreno-incoming-totals';
      }

      if (!url) return null;

      const params = {
        fromDate,
        toDate,
        search: debouncedSearchFilter,
        financialYear
      };

      if (section !== 'packing') {
        params.companyId = companyId;
        // Send bottleId if not showing all
        if (selectedBottleId && selectedBottleId !== 'all') {
          params.bottleId = selectedBottleId;
        }
      }

      const res = await api.get(url, { params });
      return res.data?.data || null;
    } catch (err) {
      // Silently handle abort/cancel errors
      if (err.code === 'ECONNABORTED' || err.name === 'AbortError' || err.message?.includes('canceled')) {
        return null;
      }
      console.error(`Failed to fetch ${section} totals:`, err);
      return null;  // Return null instead of throwing to prevent Promise.all from failing
    }
  }, [companyId, selectedBottleId, fromDate, toDate, debouncedSearchFilter, financialYear]);

  const fetchPaginatedItems = useCallback(async (section, cursorVal, requestId, includeTotals = false) => {
    try {
      let url = '';
      if (section === 'incoming') {
        url = '/summary/incoming-paginated';
      } else if (section === 'dispatch') {
        url = '/summary/dispatch-paginated';
      } else if (section === 'packing') {
        url = '/summary/shreno-incoming-paginated';
      }

      if (!url) return null;

      const params = {
        limit: PAGE_SIZE,
        fromDate,
        toDate,
        search: debouncedSearchFilter,
        financialYear
      };
      if (includeTotals) {
        params.includeTotals = '1';
      }
      if (cursorVal) {
        params.cursor = cursorVal;
      } else {
        params.page = 1;
      }

      if (section !== 'packing') {
        params.companyId = companyId;
        if (selectedBottleId && selectedBottleId !== 'all') {
          params.bottleId = selectedBottleId;
        }
      }

      const abortController = section === 'incoming'
        ? incomingAbortControllerRef.current
        : section === 'dispatch'
        ? dispatchAbortControllerRef.current
        : packingAbortControllerRef.current;

      const res = await api.get(url, {
        params,
        signal: abortController?.signal
      });

      const currentRequestId = section === 'incoming'
        ? incomingRequestIdRef.current
        : section === 'dispatch'
        ? dispatchRequestIdRef.current
        : packingRequestIdRef.current;

      if (requestId !== currentRequestId) {
        return null;
      }

      return {
        items: res.data?.data?.items || [],
        total: Number(res.data?.data?.total) || 0,
        nextCursor: res.data?.data?.nextCursor || null,
        hasMore: Boolean(res.data?.data?.hasMore),
        totals: res.data?.data?.totals || null
      };
    } catch (err) {
      if (err.code === 'ECONNABORTED' || err.name === 'AbortError' || err.message?.includes('canceled')) {
        return null;
      }
      console.error(`Failed to fetch ${section} items:`, err);
      throw err;
    }
  }, [companyId, selectedBottleId, fromDate, toDate, debouncedSearchFilter, financialYear]);

  const getSectionRefs = useCallback((section) => {
    if (section === 'incoming') {
      return {
        abortRef: incomingAbortControllerRef,
        reqRef: incomingRequestIdRef,
        cursorRef: incomingCursorRef,
        hasMoreRef: incomingHasMoreRef,
        loadingMoreRef: incomingLoadingMoreRef,
        scrollRef: incomingScrollRef,
        sentinelRef: incomingSentinelRef,
        setLoadingState: setIncomingLoading,
        setLoadingMoreState: setIncomingLoadingMore,
        setHasMoreState: setIncomingHasMore,
        setErrorState: setIncomingError,
        setItemsState: setIncomingItems,
        setTotalState: setIncomingTotal,
        setTotalsState: setIncomingTotals,
      };
    }
    if (section === 'dispatch') {
      return {
        abortRef: dispatchAbortControllerRef,
        reqRef: dispatchRequestIdRef,
        cursorRef: dispatchCursorRef,
        hasMoreRef: dispatchHasMoreRef,
        loadingMoreRef: dispatchLoadingMoreRef,
        scrollRef: dispatchScrollRef,
        sentinelRef: dispatchSentinelRef,
        setLoadingState: setDispatchLoading,
        setLoadingMoreState: setDispatchLoadingMore,
        setHasMoreState: setDispatchHasMore,
        setErrorState: setDispatchError,
        setItemsState: setDispatchItems,
        setTotalState: setDispatchTotal,
        setTotalsState: setDispatchTotals,
      };
    }
    return {
      abortRef: packingAbortControllerRef,
      reqRef: packingRequestIdRef,
      cursorRef: packingCursorRef,
      hasMoreRef: packingHasMoreRef,
      loadingMoreRef: packingLoadingMoreRef,
      scrollRef: packingScrollRef,
      sentinelRef: packingSentinelRef,
      setLoadingState: setPackingLoading,
      setLoadingMoreState: setPackingLoadingMore,
      setHasMoreState: setPackingHasMore,
      setErrorState: setPackingError,
      setItemsState: setPackingItems,
      setTotalState: setPackingTotal,
      setTotalsState: setPackingTotals,
    };
  }, []);

  const loadSectionInitial = useCallback(async (section) => {
    const s = getSectionRefs(section);
    if (s.abortRef.current) {
      s.abortRef.current.abort();
    }
    s.abortRef.current = new AbortController();
    s.reqRef.current += 1;
    const requestId = s.reqRef.current;

    s.cursorRef.current = null;
    s.hasMoreRef.current = false;
    s.loadingMoreRef.current = false;
    s.setHasMoreState(false);
    s.setLoadingMoreState(false);
    s.setItemsState([]);
    s.setLoadingState(true);
    s.setErrorState(null);
    if (s.scrollRef.current) {
      s.scrollRef.current.scrollTop = 0;
    }

    try {
      const pageData = await fetchPaginatedItems(section, null, requestId, true);

      if (requestId === s.reqRef.current && pageData) {
        if (pageData.totals !== undefined && pageData.totals !== null) {
          s.setTotalsState(pageData.totals);
        }
        s.setItemsState(pageData.items);
        s.setTotalState(pageData.total);
        s.cursorRef.current = pageData.nextCursor;
        s.hasMoreRef.current = Boolean(pageData.hasMore);
        s.setHasMoreState(Boolean(pageData.hasMore));
      }
    } catch (err) {
      if (requestId === s.reqRef.current && err.name !== 'AbortError' && err.code !== 'ECONNABORTED') {
        s.setErrorState(err.message || `Failed to load ${section} items`);
      }
    } finally {
      if (requestId === s.reqRef.current) {
        s.setLoadingState(false);
      }
    }
  }, [getSectionRefs, fetchTotals, fetchPaginatedItems]);

  const loadSectionMore = useCallback(async (section) => {
    const s = getSectionRefs(section);
    if (!s.hasMoreRef.current || s.loadingMoreRef.current || !s.cursorRef.current) return;

    const requestId = s.reqRef.current;
    s.loadingMoreRef.current = true;
    s.setLoadingMoreState(true);
    s.setErrorState(null);

    try {
      const pageData = await fetchPaginatedItems(section, s.cursorRef.current, requestId);
      if (requestId === s.reqRef.current && pageData) {
        s.setItemsState((prev) => {
          const seen = new Set(prev.map((r) => r._id));
          const merged = [...prev];
          for (const row of pageData.items) {
            if (!seen.has(row._id)) {
              seen.add(row._id);
              merged.push(row);
            }
          }
          return merged;
        });
        s.setTotalState(pageData.total);
        s.cursorRef.current = pageData.nextCursor;
        s.hasMoreRef.current = Boolean(pageData.hasMore);
        s.setHasMoreState(Boolean(pageData.hasMore));
      }
    } catch (err) {
      if (requestId === s.reqRef.current && err.name !== 'AbortError' && err.code !== 'ECONNABORTED') {
        s.setErrorState(err.message || `Failed to load more ${section} items`);
      }
    } finally {
      if (requestId === s.reqRef.current) {
        s.loadingMoreRef.current = false;
        s.setLoadingMoreState(false);
      }
    }
  }, [getSectionRefs, fetchPaginatedItems]);

  const retryLoad = useCallback((section) => {
    const s = getSectionRefs(section);
    if (s.cursorRef.current && s.hasMoreRef.current) {
      loadSectionMore(section);
    } else {
      loadSectionInitial(section);
    }
  }, [getSectionRefs, loadSectionInitial, loadSectionMore]);

  const handleDispatchRemark = async (row) => {
    if (!row.docId || !row.itemId) {
      Swal.fire('Error', 'Unable to identify the dispatch item for this remark.', 'error');
      return;
    }

    const currentRemark = row.remarks && row.remarks !== '-' ? row.remarks : '';
    const result = await Swal.fire({
      title: currentRemark ? 'Edit Dispatch Remark' : 'Add Dispatch Remark',
      input: 'textarea',
      inputValue: currentRemark,
      inputPlaceholder: 'Enter dispatch remark...',
      inputAttributes: { 'aria-label': 'Dispatch remark' },
      showCancelButton: true,
      confirmButtonText: currentRemark ? 'Save Remark' : 'Add Remark',
      cancelButtonText: 'Cancel'
    });

    if (!result.isConfirmed) return;

    const remarks = (result.value || '').trim();
    try {
      await api.put(`/dispatch/${row.docId}/items/${row.itemId}/remark`, { remarks });
      setDispatchItems(items =>
        items.map(item =>
          String(item.docId) === String(row.docId) && String(item.itemId) === String(row.itemId)
            ? { ...item, remarks: remarks || '-' }
            : item
        )
      );
      Swal.fire({
        icon: 'success',
        title: 'Remark Saved',
        timer: 1500,
        showConfirmButton: false,
        toast: true,
        position: 'top-end'
      });
    } catch (err) {
      Swal.fire('Error', err.response?.data?.message || 'Failed to save dispatch remark.', 'error');
    }
  };

  // ========== Reset & reload first 10 rows on filter / bottle / company / FY change ==========
  const filterKey = `${companyId}|${selectedBottleId}|${fromDate}|${toDate}|${debouncedSearchFilter}|${financialYear}`;

  useEffect(() => {
    if (!selectedBottleId || selectedBottleId === 'all') return;
    loadSectionInitial('incoming');
    loadSectionInitial('dispatch');
    if (isShreno) {
      loadSectionInitial('packing');
    }
  }, [filterKey, selectedBottleId, isShreno, loadSectionInitial]);

  // Attach IntersectionObserver (root = scroll box) + scroll listener for each section
  useEffect(() => {
    if (!selectedBottleId || selectedBottleId === 'all') return;
    const sections = isShreno ? ['incoming', 'dispatch', 'packing'] : ['incoming', 'dispatch'];
    const cleanups = [];

    sections.forEach((section) => {
      const s = getSectionRefs(section);
      const rootEl = s.scrollRef.current;
      const sentinelEl = s.sentinelRef.current;
      if (!rootEl) return;

      const onScroll = () => {
        if (rootEl.scrollTop + rootEl.clientHeight >= rootEl.scrollHeight - 80) {
          loadSectionMore(section);
        }
      };
      rootEl.addEventListener('scroll', onScroll, { passive: true });
      cleanups.push(() => rootEl.removeEventListener('scroll', onScroll));

      if (sentinelEl && typeof IntersectionObserver !== 'undefined') {
        const observer = new IntersectionObserver(
          (entries) => {
            if (entries.some((e) => e.isIntersecting)) {
              loadSectionMore(section);
            }
          },
          { root: rootEl, rootMargin: '80px', threshold: 0 }
        );
        observer.observe(sentinelEl);
        cleanups.push(() => observer.disconnect());
      }
    });

    return () => cleanups.forEach((fn) => fn());
  }, [selectedBottleId, isShreno, getSectionRefs, loadSectionMore]);

  // Auto-fill when loaded rows are too short to fill the scroll box
  useEffect(() => {
    if (!incomingLoading && !incomingLoadingMore && incomingHasMore && incomingScrollRef.current) {
      const el = incomingScrollRef.current;
      if (el.scrollHeight <= el.clientHeight + 20) {
        loadSectionMore('incoming');
      }
    }
  }, [incomingItems, incomingHasMore, incomingLoading, incomingLoadingMore, loadSectionMore]);

  useEffect(() => {
    if (!dispatchLoading && !dispatchLoadingMore && dispatchHasMore && dispatchScrollRef.current) {
      const el = dispatchScrollRef.current;
      if (el.scrollHeight <= el.clientHeight + 20) {
        loadSectionMore('dispatch');
      }
    }
  }, [dispatchItems, dispatchHasMore, dispatchLoading, dispatchLoadingMore, loadSectionMore]);

  useEffect(() => {
    if (isShreno && !packingLoading && !packingLoadingMore && packingHasMore && packingScrollRef.current) {
      const el = packingScrollRef.current;
      if (el.scrollHeight <= el.clientHeight + 20) {
        loadSectionMore('packing');
      }
    }
  }, [isShreno, packingItems, packingHasMore, packingLoading, packingLoadingMore, loadSectionMore]);

  // ========== Fetch Live Stock for selected bottle (PLAIN coating shade) ==========

  useEffect(() => {
    if (!selectedBottleId || selectedBottleId === 'all') return;

    const requestId = ++liveStockRequestRef.current;
    let isMounted = true;
    const fetchLiveStock = async () => {
      setLiveStockLoading(true);
      setLiveStockTotals(null);
      try {
        const res = await api.get('/summary/live-stock', {
          params: {
            companyId,
            bottleId: selectedBottleId,
            toDate: toDate || undefined
          }
        });
        if (isMounted && requestId === liveStockRequestRef.current) {
          if (res.data?.success && res.data?.data) {
            const totalAvailable = Number(res.data.data.totalAvailable) || 0;
            const availableBoxes = Number(res.data.data.availableBoxes) || 0;
            setLiveStockTotals({
              isConnection: Boolean(res.data.data.isConnection),
              connectionName: res.data.data.connectionName || '',
              bottles: Array.isArray(res.data.data.bottles) ? res.data.data.bottles : [],
              totalAvailable,
              availableBoxes
            });
          } else {
            setLiveStockTotals(null);
          }
        }
      } catch {
        // Silently fail if live stock is unavailable - this is not critical
        if (isMounted && requestId === liveStockRequestRef.current) {
          setLiveStockTotals(null);
        }
      } finally {
        if (isMounted && requestId === liveStockRequestRef.current) setLiveStockLoading(false);
      }
    };

    fetchLiveStock();
    return () => { isMounted = false; };
  }, [companyId, selectedBottleId, toDate]);

  const handleBottleChange = (newBottleId) => {
    setSelectedBottleId(newBottleId);
  };

  const handleResetFilters = () => {
    setFromDate('');
    setToDate('');
    setSearchFilter('');
  };

  // Helper formatters
  const formatNum = (num) => (Number(num) || 0).toLocaleString('en-IN');
  const formatDate = (dateStr) => {
    if (!dateStr) return '-';
    try {
      const d = new Date(dateStr);
      return d.toLocaleDateString('en-GB');
    } catch {
      return dateStr;
    }
  };

  // Sorted Overview data
  const sortedOverview = useMemo(() => {
    if (!overviewData || overviewData.length === 0) return [];
    return [...overviewData].sort((a, b) => {
      let aVal = a[sortField];
      let bVal = b[sortField];
      if (typeof aVal === 'string') {
        aVal = aVal.toLowerCase();
        bVal = (bVal || '').toLowerCase();
        return sortOrder === 'asc' ? aVal.localeCompare(bVal) : bVal.localeCompare(aVal);
      }
      aVal = Number(aVal) || 0;
      bVal = Number(bVal) || 0;
      return sortOrder === 'asc' ? aVal - bVal : bVal - aVal;
    });
  }, [overviewData, sortField, sortOrder]);

  const toggleSort = (field) => {
    if (sortField === field) {
      setSortOrder(prev => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortField(field);
      setSortOrder('asc');
    }
  };

  const bottleSelectOptions = useMemo(() => {
    const sortedBottles = [...bottles].sort((a, b) => compareBottleNames(a.bottleName, b.bottleName));
    return [
      { value: 'all', label: `★ ${labels.allBottles}` },
      ...sortedBottles.map((b) => ({
        value: b._id,
        label: b.isUnmatched ? `⚠️ ${b.bottleName} (Unmatched)` : b.bottleName,
        searchNames: b.searchNames || [b.bottleName, b.plainBottleName].filter(Boolean)
      }))
    ];
  }, [bottles, labels.allBottles]);

  const selectedBottleObj = bottles.find(b => b._id === selectedBottleId);

  const handleExportExcel = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const params = {};
      if (financialYear) params.financialYear = financialYear;
      if (fromDate) params.fromDate = fromDate;
      if (toDate) params.toDate = toDate;

      const res = await api.get(`/summary/company/${companyId}/export-excel`, {
        params,
        responseType: 'blob'
      });

      // Check if response is actually a JSON error message inside a blob
      if (res.data && res.data.type === 'application/json') {
        const text = await res.data.text();
        let errJson = {};
        try {
          errJson = JSON.parse(text);
        } catch (e) {}
        if (res.status === 404 || errJson.message?.includes('No data')) {
          Swal.fire('No Data', errJson.message || 'There is no data to export for this company.', 'info');
        } else {
          Swal.fire('Export Failed', errJson.message || 'An error occurred while generating the export.', 'error');
        }
        return;
      }

      // Extract filename from response header or default
      let filename = `${company?.name || 'Company'}_SUMMARY.xlsx`;
      const disposition = res.headers?.['content-disposition'] || res.headers?.['Content-Disposition'];
      if (disposition && disposition.includes('filename=')) {
        const match = disposition.match(/filename=["']?([^"';]+)["']?/);
        if (match && match[1]) filename = match[1];
      }

      const url = window.URL.createObjectURL(new Blob([res.data]));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Export error:', err);
      if (err.response && err.response.data instanceof Blob) {
        try {
          const text = await err.response.data.text();
          const errJson = JSON.parse(text);
          if (err.response.status === 404 || errJson.message?.includes('No data')) {
            Swal.fire('No Data', errJson.message || 'There is no data to export for this company.', 'info');
            return;
          }
          Swal.fire('Export Failed', errJson.message || 'An error occurred while generating the export.', 'error');
          return;
        } catch (parseErr) {
          // ignore
        }
      }
      Swal.fire('Export Failed', err.response?.data?.message || err.message || 'An error occurred while generating the export.', 'error');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="page-content summary-container">
      <div className="summary-header d-flex align-items-center justify-content-between flex-wrap gap-3">
        <div className="summary-company-heading d-flex align-items-center gap-3">
          <button
            onClick={() => navigate('/summary')}
            className="btn-ghost border-0"
            style={{
              width: 40,
              height: 40,
              borderRadius: 10,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer'
            }}
            title={labels.backToCompanies}
            aria-label={labels.backToCompanies}
          >
            <i className="bi bi-arrow-left" style={{ fontSize: 20 }} />
          </button>
          <div>
            <div className="summary-company-title-row d-flex align-items-center gap-2">
              <h1 className="page-title summary-company-name mb-0">{company?.name || 'Company Summary'}</h1>
              {isShreno ? (
                <span className="summary-header-badge bg-warning-subtle text-warning-emphasis border border-warning-subtle">
                  <i className="bi bi-star-fill text-warning" /> {labels.shrenoCompany}
                </span>
              ) : (
                <span className="summary-header-badge bg-primary-subtle text-primary border border-primary-subtle">
                  <i className="bi bi-building" /> {labels.normalCompany}
                </span>
              )}
            </div>
            <div className="summary-subtitle-row mb-0 mt-1">
              {selectedBottleId === 'all' ? (
                <span className="text-muted">{labels.overviewTitle}</span>
              ) : (
                <>
                  <span className="text-muted fw-500">{labels.bottleDetailTitle}:</span>
                  <span className="summary-bottle-highlight">
                    {selectedBottleObj?.bottleName || 'Bottle Log'}
                  </span>
                  {selectedBottleObj?.isUnmatched && (
                    <span className="badge rounded-pill bg-danger-subtle text-danger border border-danger-subtle px-2 py-0.5" style={{ fontSize: '11px', fontWeight: 600 }}>
                      {labels.unmatchedBadge}
                    </span>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        <div className="d-flex align-items-center gap-2">
          <button
            onClick={handleExportExcel}
            disabled={exporting}
            className="btn btn-outline-success summary-export-btn d-flex align-items-center gap-2"
            title="Export Excel"
          >
            <i className="bi bi-file-earmark-excel-fill fs-6" />
            <span>{exporting ? 'Exporting...' : 'Export Excel'}</span>
          </button>
          <button
            onClick={toggleLanguage}
            className="btn btn-outline-primary summary-lang-btn d-flex align-items-center gap-2"
            title="Toggle English / Gujarati"
          >
            <i className="bi bi-translate fs-6" />
            <span>{labels.languageToggle}</span>
          </button>
        </div>
      </div>

      <div className="summary-filter-card">
        <div className="row g-3 align-items-end">
          <div className="col-12 col-md-4 col-lg-4">
            <label className="summary-filter-label">
              <i className="bi bi-funnel me-1" /> {labels.bottle}
            </label>
            <Select
              id="bottle-filter-select"
              className="react-select-container"
              classNamePrefix="react-select"
              options={bottleSelectOptions}
              value={bottleSelectOptions.find((o) => o.value === selectedBottleId) || null}
              onChange={(opt) => handleBottleChange(opt ? opt.value : 'all')}
              placeholder={labels.searchBottles}
              isSearchable
              styles={{
                control: (base) => ({
                  ...base,
                  minHeight: 38,
                  borderRadius: 10,
                  borderColor: '#cbd5e1',
                  backgroundColor: '#f8fafc',
                  boxShadow: 'none',
                  fontSize: '0.9rem',
                  '&:hover': {
                    borderColor: '#94a3b8'
                  }
                }),
                menu: (base) => ({
                  ...base,
                  zIndex: 9999,
                  borderRadius: 10,
                  boxShadow: '0 10px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)'
                }),
                option: (base, state) => ({
                  ...base,
                  backgroundColor: state.isSelected ? '#3b82f6' : state.isFocused ? '#eff6ff' : '#ffffff',
                  color: state.isSelected ? '#ffffff' : '#1e293b',
                  fontSize: '0.875rem',
                  fontWeight: state.isSelected ? 600 : 400,
                  padding: '8px 12px',
                  cursor: 'pointer'
                })
              }}
            />
          </div>

          <div className="col-6 col-md-2 col-lg-2 summary-fy-filter">
            <label className="summary-filter-label">Financial Year</label>
            <FinancialYearDropdown
              module="summary"
              value={financialYear}
              onChange={(val) => setFinancialYear(val)}
              className="form-select summary-input"
              style={{ minHeight: 38, borderRadius: 10, fontSize: '0.9rem' }}
            />
          </div>
          <div className="col-6 col-md-2 col-lg-2">
            <label className="summary-filter-label">{labels.fromDate}</label>
            <input
              type="date"
              className="form-control summary-input"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
            />
          </div>

          <div className="col-6 col-md-2 col-lg-2">
            <label className="summary-filter-label">{labels.toDate}</label>
            <input
              type="date"
              className="form-control summary-input"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
            />
          </div>

          <div className="col-8 col-md-3 col-lg-3">
            <label className="summary-filter-label">
              <i className="bi bi-search me-1" /> Search
            </label>
            <input
              type="text"
              className="form-control summary-input"
              placeholder={selectedBottleId === 'all' ? labels.searchBottles : labels.searchRecords}
              value={searchFilter}
              onChange={(e) => setSearchFilter(e.target.value)}
            />
          </div>

          <div className="col-4 col-md-1 col-lg-1 d-flex">
            <button
              className="btn btn-light border summary-input w-100 d-flex align-items-center justify-content-center"
              onClick={handleResetFilters}
              title={labels.reset}
            >
              <i className="bi bi-arrow-counterclockwise fs-6" />
            </button>
          </div>
        </div>
      </div>

      {selectedBottleId === 'all' ? (
        <div className="overview-card">
          <div className="p-3 border-bottom d-flex align-items-center justify-content-between flex-wrap gap-2 bg-light">
            <div className="fw-bold fs-6 text-dark">
              <i className="bi bi-table me-2 text-primary" />
              {labels.overviewTitle} ({sortedOverview.length} {labels.records})
            </div>
            <div className="text-muted small">
              Click any bottle row to inspect its side-by-side ledger
            </div>
          </div>

          <div className="overview-table-wrapper">
            <table className="overview-table">
              <thead>
                <tr>
                  <th onClick={() => toggleSort('bottleName')} style={{ minWidth: 220 }}>
                    {labels.ovBottle}{' '}
                    {sortField === 'bottleName' && (
                      <i className={`bi bi-arrow-${sortOrder === 'asc' ? 'up' : 'down'} text-primary`} />
                    )}
                  </th>
                  <th onClick={() => toggleSort('incomingTotal')} className="num-col table-col-incoming">
                    {labels.ovIncoming}{' '}
                    {sortField === 'incomingTotal' && (
                      <i className={`bi bi-arrow-${sortOrder === 'asc' ? 'up' : 'down'}`} />
                    )}
                  </th>
                  <th onClick={() => toggleSort('dispatchTotal')} className="num-col table-col-dispatch">
                    {labels.ovDispatch}{' '}
                    {sortField === 'dispatchTotal' && (
                      <i className={`bi bi-arrow-${sortOrder === 'asc' ? 'up' : 'down'}`} />
                    )}
                  </th>
                  <th onClick={() => toggleSort('difference')} className="num-col">
                    {labels.ovDifference} (Inc − Disp){' '}
                    {sortField === 'difference' && (
                      <i className={`bi bi-arrow-${sortOrder === 'asc' ? 'up' : 'down'}`} />
                    )}
                  </th>
                  {isShreno && (
                    <th onClick={() => toggleSort('shrenoIncomingTotal')} className="num-col table-col-shreno">
                      {labels.ovShreno}{' '}
                      {sortField === 'shrenoIncomingTotal' && (
                        <i className={`bi bi-arrow-${sortOrder === 'asc' ? 'up' : 'down'}`} />
                      )}
                    </th>
                  )}
                  {isShreno && (
                    <th onClick={() => toggleSort('shrenoDifference')} className="num-col">
                      PM Diff (PM − Disp){' '}
                      {sortField === 'shrenoDifference' && (
                        <i className={`bi bi-arrow-${sortOrder === 'asc' ? 'up' : 'down'}`} />
                      )}
                    </th>
                  )}
                  <th className="text-center" style={{ width: 100 }}>
                    {labels.ovAction}
                  </th>
                </tr>
              </thead>
              <tbody>
                {overviewLoading ? (
                  <tr>
                    <td colSpan={isShreno ? 7 : 5} className="py-5 text-center text-muted">
                      <div className="spinner-border text-primary mb-2" />
                      <div>{labels.loading}</div>
                    </td>
                  </tr>
                ) : sortedOverview.length === 0 ? (
                  <tr>
                    <td colSpan={isShreno ? 7 : 5} className="py-5 text-center text-muted">
                      {labels.noRecords}
                    </td>
                  </tr>
                ) : (
                  sortedOverview.map((row) => (
                    <tr
                      key={row.bottleId}
                      onClick={() => handleBottleChange(row.bottleId)}
                      title="Click to view side-by-side bottle details"
                    >
                      <td>
                        <div className="d-flex align-items-center gap-2">
                          <span className="fw-semibold text-dark">{row.bottleName}</span>
                          {row.isUnmatched && (
                            <span className="badge-unmatched" title={labels.unmatchedTooltip}>
                              <i className="bi bi-exclamation-triangle-fill" /> {labels.unmatchedBadge}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="num-col table-col-incoming fw-bold text-success">
                        {formatNum(row.incomingTotal)}
                      </td>
                      <td className="num-col table-col-dispatch fw-bold text-indigo">
                        {formatNum(row.dispatchTotal)}
                      </td>
                      <td
                        className={`num-col fw-bold ${row.difference < 0 ? 'text-danger' : 'text-primary'
                          }`}
                      >
                        {formatNum(row.difference)}
                      </td>
                      {isShreno && (
                        <td className="num-col table-col-shreno fw-bold text-amber">
                          {formatNum(row.shrenoIncomingTotal)}
                        </td>
                      )}
                      {isShreno && (
                        <td
                          className={`num-col fw-bold ${row.shrenoDifference < 0 ? 'text-danger' : 'text-dark'
                            }`}
                        >
                          {formatNum(row.shrenoDifference)}
                        </td>
                      )}
                      <td className="text-center">
                        <button
                          className="btn btn-sm btn-outline-primary rounded-pill px-3 py-1"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleBottleChange(row.bottleId);
                          }}
                        >
                          <i className="bi bi-eye" />
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
              {grandTotals && sortedOverview.length > 0 && (
                <tfoot>
                  <tr>
                    <td>{labels.grandTotal} ({grandTotals.bottleCount} Bottles)</td>
                    <td className="num-col table-col-incoming">
                      {formatNum(grandTotals.incomingTotal)}
                    </td>
                    <td className="num-col table-col-dispatch">
                      {formatNum(grandTotals.dispatchTotal)}
                    </td>
                    <td
                      className={`num-col ${grandTotals.difference < 0 ? 'text-danger' : 'text-primary'
                        }`}
                    >
                      {formatNum(grandTotals.difference)}
                    </td>
                    {isShreno && (
                      <td className="num-col table-col-shreno">
                        {formatNum(grandTotals.shrenoIncomingTotal)}
                      </td>
                    )}
                    {isShreno && (
                      <td
                        className={`num-col ${grandTotals.shrenoDifference < 0 ? 'text-danger' : 'text-dark'
                          }`}
                      >
                        {formatNum(grandTotals.shrenoDifference)}
                      </td>
                    )}
                    <td />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        </div>
      ) : (
        <div>
          <div className="summary-kpi-strip">
            <div className="summary-kpi-card theme-incoming">
              <div className="kpi-title">{labels.totalIncoming}</div>
              <div className="kpi-val">
                {formatNum(incomingTotals?.totalQty || 0)}
              </div>
              <div className="kpi-subtext">
                {formatNum(incomingTotals?.totalBoxes || 0)} {labels.boxes} (
                {formatNum(incomingTotals?.recordCount ?? incomingTotal)} {labels.records})
              </div>
            </div>

            <div className="summary-kpi-card theme-dispatch">
              <div className="kpi-title">{labels.totalDispatch}</div>
              <div className="kpi-val">
                {formatNum(dispatchTotals?.totalQty || 0)}
              </div>
              <div className="kpi-subtext">
                {formatNum(dispatchTotals?.totalBoxes || 0)} {labels.boxes} (
                {formatNum(dispatchTotals?.recordCount ?? dispatchTotal)} {labels.records})
              </div>
            </div>

            <div
              className={`summary-kpi-card theme-difference ${((incomingTotals?.totalQty || 0) - (dispatchTotals?.totalQty || 0)) < 0 ? 'negative' : ''
                }`}
            >
              <div className="kpi-title">{labels.netDifference}</div>
              <div className="kpi-val">
                {formatNum((incomingTotals?.totalQty || 0) - (dispatchTotals?.totalQty || 0))}
              </div>
              <div className="kpi-subtext">
                {formatNum((incomingTotals?.totalBoxes || 0) - (dispatchTotals?.totalBoxes || 0))} {labels.boxes} net
              </div>
            </div>

            {selectedBottleId !== 'all' && (
              <div className="summary-kpi-card theme-incoming">
                <div className="kpi-title">Live Stock</div>
                <div className="kpi-val">
                  {liveStockLoading ? (
                    <div className="spinner-border spinner-border-sm mt-2" />
                  ) : (
                    formatNum(liveStockTotals?.totalAvailable || 0)
                  )}
                </div>
                <div className="kpi-subtext">
                  {formatNum(liveStockTotals?.availableBoxes || 0)} boxes available
                </div>
                {liveStockTotals?.isConnection && liveStockTotals.bottles?.length > 0 && (
                  <div className="live-stock-breakdown mt-2">
                    <div className="live-stock-breakdown-values fw-bold text-dark">
                      {liveStockTotals.bottles
                        .map((bottle) => formatNum(bottle.totalAvailable))
                        .join(' + ')}
                    </div>
                    <div className="live-stock-breakdown-names mt-1">
                      {liveStockTotals.bottles.map((bottle) => (
                        <div key={bottle.bottleId} className="text-muted small">
                          {bottle.bottleName}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {isShreno && (
              <div className="summary-kpi-card theme-shreno">
                <div className="kpi-title">{labels.totalPackingMaterial}</div>
                <div className="kpi-val">
                  {formatNum(packingTotals?.totalQty || 0)}
                </div>
                <div className="kpi-subtext">
                  {formatNum(packingTotals?.recordCount ?? packingTotal)} {labels.records}
                </div>
              </div>
            )}
          </div>

          <div className={`summary-blocks-grid ${isShreno ? 'three-blocks' : 'two-blocks'}`}>
            {/* INCOMING BLOCK */}
            <div className="summary-block-card">
              <div className="block-header incoming-header">
                <h3 className="block-header-title">
                  <i className="bi bi-box-arrow-in-down" />
                  <span>{labels.blockIncoming}</span>
                </h3>
                <span className="block-header-pill">
                  {formatNum(incomingTotals?.totalQty || 0)} {labels.pcs}
                </span>
              </div>

              <div ref={incomingScrollRef} className="summary-table-scroll incoming-table-scroll">
                <table className="summary-table">
                  <thead>
                    <tr>
                      <th style={{ width: 45 }} className="fw-bold">{labels.incSr}</th>
                      <th className="fw-bold">Bottle</th>
                      {(isShreno || isPgpCompany) && (
                        <>
                          <th className="fw-bold">{labels.incPoDate}</th>
                          <th className="fw-bold">{labels.incPoNo}</th>
                          <th className="num-col fw-bold">{labels.incPoQty}</th>
                        </>
                      )}
                      <th className="fw-bold">{labels.incDate}</th>
                      <th className="fw-bold">{labels.incChallanNo}</th>
                      <th className="fw-bold">Remark</th>
                      <th className="num-col fw-bold">{labels.incBox}</th>
                      <th className="num-col fw-bold">{labels.incQty}</th>
                      <th className="num-col fw-bold">{labels.incTotal}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(() => {
                      let srCounter = 0;
                      const showSummaryPoCols = isShreno || isPgpCompany;
                      const getPoKey = (r) => {
                        if (!r || r.isOldStock) return null;
                        const poNo = String(r.poNo || '').trim();
                        const poDate = r.poDate ? formatDate(r.poDate) : '';
                        const poQty = Number(r.poOrderQty) || 0;
                        if (!poNo && !poDate && !poQty) return null;
                        return `${poDate}|${poNo}|${poQty}`;
                      };

                      return incomingItems.map((row, idx) => {
                        const srDisplay = row.isOldStock ? "—" : ++srCounter;
                        const curKey = showSummaryPoCols ? getPoKey(row) : null;
                        const prevKey = (showSummaryPoCols && idx > 0) ? getPoKey(incomingItems[idx - 1]) : null;
                        const isFirstInPoGroup = !curKey || curKey !== prevKey;
                        let poRowSpan = 1;
                        if (showSummaryPoCols && curKey && isFirstInPoGroup) {
                          for (let j = idx + 1; j < incomingItems.length; j++) {
                            if (getPoKey(incomingItems[j]) === curKey) poRowSpan++;
                            else break;
                          }
                        }

                        return (
                      <tr key={row._id} style={row.isOldStock ? { backgroundColor: '#f8fafc' } : undefined}>
                        <td className="text-muted fw-semibold">
                          {srDisplay}
                        </td>
                        <td className="fw-500 text-dark">
                          {formatBottleDisplayName(row, row.isWashing) || '-'}
                          {row.isOldStock && (
                            <span className="badge bg-primary-subtle text-primary border border-primary-subtle ms-2" style={{ fontSize: '10px', fontWeight: 600 }}>
                              OLD STOCK
                            </span>
                          )}
                        </td>
                        {showSummaryPoCols && isFirstInPoGroup && (
                          <>
                            <td rowSpan={poRowSpan}>{formatDate(row.poDate)}</td>
                            <td rowSpan={poRowSpan} className="text-muted">{row.poNo || '-'}</td>
                            <td rowSpan={poRowSpan} className="num-col">{row.poOrderQty ? formatNum(row.poOrderQty) : '-'}</td>
                          </>
                        )}
                        <td>{(row.isOldStock || /^\s*old\s*stock\s*$/i.test(String(row.challanNo || row.deliveryNumber || ''))) ? '' : formatDate(row.date)}</td>
                        <td className="fw-bold text-dark">{row.challanNo}{row.isImported && <span className="badge bg-secondary-subtle text-secondary border ms-1" style={{ fontSize: 10 }}>Imported</span>}</td>
                        <td className="text-truncate" style={{ maxWidth: 150 }} title={row.remark || ''}>{row.remark || '-'}</td>
                        <td className="num-col">{formatNum(row.box)}</td>
                        <td className="num-col text-muted">{formatNum(row.qty)}</td>
                        <td className="num-col bold-num text-success">
                          {formatNum(row.totalQty)}
                        </td>
                      </tr>
                        );
                      });
                    })()}
                    {incomingLoading && (
                      <tr>
                        <td colSpan={(isShreno || isPgpCompany) ? 11 : 8} className="py-3 text-center">
                          <div className="spinner-border spinner-border-sm text-success" />
                        </td>
                      </tr>
                    )}
                    {incomingError && (
                      <tr>
                        <td colSpan={(isShreno || isPgpCompany) ? 11 : 8} className="py-2 text-center">
                          <button
                            className="btn btn-sm btn-link text-danger"
                            onClick={() => retryLoad('incoming')}
                          >
                            Couldn't load - Retry
                          </button>
                        </td>
                      </tr>
                    )}
                    {!incomingLoading && incomingItems.length === 0 && !incomingError && (
                      <tr>
                        <td colSpan={(isShreno || isPgpCompany) ? 11 : 8} className="py-3 text-center text-muted small">
                          {labels.noRecords}
                        </td>
                      </tr>
                    )}
                  </tbody>
                  {incomingItems.length > 0 && (
                    <tfoot>
                      <tr>
                        <td colSpan={(isShreno || isPgpCompany) ? 8 : 5}>TOTAL</td>
                        <td className="num-col bold-num">
                          {formatNum(incomingTotals?.totalBoxes || 0)}
                        </td>
                        <td />
                        <td className="num-col bold-num text-success">
                          {formatNum(incomingTotals?.totalQty || 0)}
                        </td>
                      </tr>
                    </tfoot>
                  )}
                </table>
                {incomingLoadingMore && (
                  <div className="py-2 text-center text-muted small">
                    <span className="spinner-border spinner-border-sm text-success me-2" />
                    Loading more records...
                  </div>
                )}
                {!incomingLoading && !incomingLoadingMore && !incomingHasMore && incomingItems.length > 0 && (
                  <div className="py-2 text-center text-muted small">
                    No more records
                  </div>
                )}
                <div ref={incomingSentinelRef} style={{ height: 1, width: '100%' }} />
              </div>
            </div>

            {/* DISPATCH BLOCK */}
            <div className="summary-block-card">
              <div className="block-header dispatch-header">
                <h3 className="block-header-title">
                  <i className="bi bi-truck" />
                  <span>{labels.blockDispatch}</span>
                </h3>
                <span className="block-header-pill">
                  {formatNum(dispatchTotals?.totalQty || 0)} {labels.pcs}
                </span>
              </div>

              <div ref={dispatchScrollRef} className={`summary-table-scroll dispatch-table-scroll${isShreno ? ' shreno-dispatch-table-scroll' : ''}`}>
                <table className="summary-table">
                  <thead>
                    <tr>
                      <th style={{ width: 45 }} className="fw-bold">Sr No</th>
                      <th className="fw-bold">Bottle</th>
                      <th className="fw-bold">{labels.dispDate}</th>
                      <th className="fw-bold">G.PASS NO</th>
                      {isShreno ? (
                        <th className="fw-bold">PRODUCT NAME</th>
                      ) : (
                        <>
                          <th style={{ textAlign: 'center' }} className="fw-bold">COATING</th>
                          <th style={{ textAlign: 'center' }} className="fw-bold">PRINTING</th>
                          <th className="fw-bold">TEXT COLOR</th>
                        </>
                      )}
                      <th className="num-col fw-bold">{labels.dispBox}</th>
                      <th className="num-col fw-bold">{labels.dispQty}</th>
                      <th className="num-col fw-bold">{labels.dispDispatchQty}</th>
                      <th className="fw-bold" style={{ width: 220, minWidth: 220 }}>REMARK</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dispatchItems.map((row, idx) => (
                      <tr key={row._id}>
                        <td className="text-muted fw-semibold" style={{ width: 45 }}>
                          {idx + 1}
                        </td>
                        <td className="fw-500 text-dark">
                          {row.bottleName || row.plainBottleName || '-'}
                        </td>
                        <td>{formatDate(row.date || row.dispatchDate)}</td>
                        <td className="fw-bold text-dark">{row.gatePassNo || row.dcNo || '-'}{row.isImported && <span className="badge bg-secondary-subtle text-secondary border ms-1" style={{ fontSize: 10 }}>Imported</span>}</td>
                        {isShreno ? (
                          <td style={{ textAlign: 'center', minWidth: '120px' }}>
                            {row.coating || '-'} - {row.printing || '-'} - {row.detectedTextColor || '-'}
                          </td>
                        ) : (
                          <>
                            <td style={{ textAlign: 'center', minWidth: '120px' }}>{row.coating || '-'}</td>
                            <td style={{ textAlign: 'center', minWidth: '120px' }}>{row.printing || '-'}</td>
                            <td style={{ textAlign: 'center', minWidth: '120px' }}>{row.detectedTextColor || '-'}</td>
                          </>
                        )}
                        <td className="num-col">{formatNum(row.box || 0)}</td>
                        <td className="num-col text-muted">{formatNum(row.qty || 0)}</td>
                        <td className="num-col bold-num text-indigo">
                          {formatNum(row.totalQty || 0)}
                        </td>
                        <td style={{ width: 220, minWidth: 220, maxWidth: 260 }}>
                          {row.remarks && row.remarks !== '-' ? (
                            <button
                              type="button"
                              className="btn btn-link text-dark text-decoration-none text-start w-100 p-0"
                              style={{ cursor: 'pointer', fontSize: '12px' }}
                              onClick={() => handleDispatchRemark(row)}
                              title={row.remarks}
                            >
                              <span className="d-inline-block text-truncate" style={{ maxWidth: 220, verticalAlign: 'middle' }}>
                                {row.remarks}
                              </span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm btn-outline-secondary text-start w-100"
                              style={{ cursor: 'pointer', padding: '6px 9px', fontSize: '12px' }}
                              onClick={() => handleDispatchRemark(row)}
                              title="Add dispatch remark"
                            >
                              + Add Remark
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                    {dispatchLoading && (
                      <tr>
                        <td colSpan={isShreno ? 9 : 11} className="py-3 text-center">
                          <div className="spinner-border spinner-border-sm text-indigo" />
                        </td>
                      </tr>
                    )}
                    {dispatchError && (
                      <tr>
                        <td colSpan={isShreno ? 9 : 11} className="py-2 text-center">
                          <button
                            className="btn btn-sm btn-link text-danger"
                            onClick={() => retryLoad('dispatch')}
                          >
                            Couldn't load - Retry
                          </button>
                        </td>
                      </tr>
                    )}
                    {!dispatchLoading && dispatchItems.length === 0 && !dispatchError && (
                      <tr>
                        <td colSpan={isShreno ? 9 : 11} className="py-3 text-center text-muted small">
                          {labels.noRecords}
                        </td>
                      </tr>
                    )}
                  </tbody>
                  {dispatchItems.length > 0 && (
                    <tfoot>
                      <tr>
                        <td colSpan={isShreno ? 4 : 7}>TOTAL</td>
                        <td className="num-col bold-num">
                          {formatNum(dispatchTotals?.totalBoxes || 0)}
                        </td>
                        <td />
                        <td className="num-col bold-num text-indigo">
                          {formatNum(dispatchTotals?.totalQty || 0)}
                        </td>
                        <td />
                      </tr>
                    </tfoot>
                  )}
                </table>
                {dispatchLoadingMore && (
                  <div className="py-2 text-center text-muted small">
                    <span className="spinner-border spinner-border-sm text-indigo me-2" />
                    Loading more records...
                  </div>
                )}
                {!dispatchLoading && !dispatchLoadingMore && !dispatchHasMore && dispatchItems.length > 0 && (
                  <div className="py-2 text-center text-muted small">
                    No more records
                  </div>
                )}
                <div ref={dispatchSentinelRef} style={{ height: 1, width: '100%' }} />
              </div>
            </div>

            {/* PACKING MATERIAL BLOCK (SHRENO ONLY) */}
            {isShreno && (
              <div className="summary-block-card">
                <div className="block-header shreno-header">
                  <h3 className="block-header-title">
                    <i className="bi bi-box-seam" />
                    <span>{labels.blockPackingMaterial}</span>
                  </h3>
                  <span className="block-header-pill">
                    {formatNum(packingTotals?.totalQty || 0)} {labels.pcs}
                  </span>
                </div>

                <div ref={packingScrollRef} className="summary-table-scroll packing-table-scroll">
                  <table className="summary-table">
                    <thead>
                      <tr>
                        <th className="fw-bold">{labels.pmDate || 'DATE'}</th>
                        <th className="fw-bold">{labels.pmItemType}</th>
                        <th className="fw-bold">{labels.pmConfig}</th>
                        <th className="num-col fw-bold">{labels.pmQty}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {packingItems.map((row) => (
                        <tr key={row._id}>
                          <td>{(row.isOldStock || /^\s*old\s*stock\s*$/i.test(String(row.challanNo || row.deliveryNumber || ''))) ? '' : formatDate(row.date)}</td>
                          <td>{row.itemType}</td>
                          <td>{row.configuration}</td>
                          <td className="num-col bold-num text-warning-emphasis">
                            {formatNum(row.quantity)}
                          </td>
                        </tr>
                      ))}
                      {packingLoading && (
                        <tr>
                          <td colSpan={4} className="py-3 text-center">
                            <div className="spinner-border spinner-border-sm text-warning" />
                          </td>
                        </tr>
                      )}
                      {packingError && (
                        <tr>
                          <td colSpan={4} className="py-2 text-center">
                            <button
                              className="btn btn-sm btn-link text-danger"
                              onClick={() => retryLoad('packing')}
                            >
                              Couldn't load - Retry
                            </button>
                          </td>
                        </tr>
                      )}
                      {!packingLoading && packingItems.length === 0 && !packingError && (
                        <tr>
                          <td colSpan={4} className="py-3 text-center text-muted small">
                            {labels.noRecords}
                          </td>
                        </tr>
                      )}
                    </tbody>
                    {packingItems.length > 0 && (
                      <tfoot>
                        <tr>
                          <td colSpan={3}>TOTAL</td>
                          <td className="num-col bold-num text-warning-emphasis">
                            {formatNum(packingTotals?.totalQty || 0)}
                          </td>
                        </tr>
                      </tfoot>
                    )}
                  </table>
                  {packingLoadingMore && (
                    <div className="py-2 text-center text-muted small">
                      <span className="spinner-border spinner-border-sm text-warning me-2" />
                      Loading more records...
                    </div>
                  )}
                  {!packingLoading && !packingLoadingMore && !packingHasMore && packingItems.length > 0 && (
                    <div className="py-2 text-center text-muted small">
                      No more records
                    </div>
                  )}
                  <div ref={packingSentinelRef} style={{ height: 1, width: '100%' }} />
                </div>
              </div>
            )}
          </div>
          {selectedBottleId && selectedBottleId !== 'all' && (
            <section className="summary-stock-position" aria-labelledby="stock-position-title">
              <h3 id="stock-position-title" className="summary-stock-position-title block-header-title">
                Stock Position - {selectedBottleObj?.bottleName || 'Bottle'}
                {stockPosAsOfDate && (
                  <small className="text-muted ms-2 fw-normal" style={{ fontSize: '0.75rem' }}>
                    as of {stockPosAsOfDate}
                  </small>
                )}
              </h3>
              {stockPositionLoading ? (
                <div className="text-center py-3">
                  <div className="spinner-border spinner-border-sm text-primary" />
                </div>
              ) : (
                <table className="summary-stock-position-table">
                  <tbody>
                    {STOCK_POSITION_KEYS.map(row => (
                      <tr key={row.key}>
                        <th scope="row">{row.label}</th>
                        <td
                          className={`stock-position-value-cell ${editingCell === row.key ? 'editing' : ''} ${savingCell === row.key ? 'saving' : ''}`}
                          style={{
                            cursor: savingCell === row.key ? 'not-allowed' : 'pointer',
                            opacity: savingCell === row.key ? 0.6 : 1
                          }}
                          onClick={() => savingCell !== row.key && handleCellClick(row.key, getStockPositionValue(row.key))}
                        >
                          {editingCell === row.key ? (
                            <input
                              type="text"
                              className="stock-position-input"
                              value={editValue}
                              onChange={handleCellChange}
                              onBlur={() => handleCellBlur(row.key)}
                              onKeyDown={(e) => handleCellKeyDown(e, row.key)}
                              disabled={savingCell === row.key}
                              autoFocus
                            />
                          ) : (
                            <span className="stock-position-text">
                              {savingCell === row.key && (
                                <i className="bi bi-hourglass-split spinner me-2" style={{ animation: 'spin 1s linear infinite' }} />
                              )}
                              {getStockPositionValue(row.key)}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>
          )}
          {selectedBottleId && selectedBottleId !== 'all' && connectedGroupBottles.length > 0 && (
            <div
              className="mt-3 mb-2 px-2 py-1 rounded-2 border bg-white shadow-sm"
              style={{ maxWidth: '520px' }}
            >
              <label className="form-label form-label-sm fw-semibold text-secondary mb-0">
                Bottle (Connected Group)
              </label>
              <select
                className="form-select form-select-sm"
                value={connectedTargetBottleId}
                onChange={(e) => setConnectedTargetBottleId(e.target.value)}
              >
                {connectedGroupBottles.map((b) => (
                  <option key={b._id} value={b._id}>
                    {b.plainBottleName || b.bottleName}
                  </option>
                ))}
              </select>
            </div>
          )}
          {selectedBottleId && selectedBottleId !== 'all' && (
            <ShayonaUseBox
              companyId={companyId}
              companyName={company?.name || ''}
              bottleId={stockBottleId}
              financialYear={financialYear}
              onChanged={refreshStockViews}
            />
          )}
          {selectedBottleId && selectedBottleId !== 'all' && (
            <>
              <SummaryStockEntryBox
                type="plain_stock"
                companyId={companyId}
                bottleId={stockBottleId}
                financialYear={financialYear}
                onChanged={refreshStockViews}
              />
              <SummaryStockEntryBox
                type="plain_rejection"
                companyId={companyId}
                bottleId={stockBottleId}
                financialYear={financialYear}
                onChanged={refreshStockViews}
              />
              <SummaryStockEntryBox
                type="process_rejection"
                companyId={companyId}
                bottleId={stockBottleId}
                financialYear={financialYear}
                onChanged={refreshStockViews}
              />
              <ConnectedPlainStockBox
                companyId={companyId}
                bottleId={selectedBottleId}
                companyName={company?.name}
                financialYear={financialYear}
                onChanged={refreshStockViews}
              />
            </>
          )}
        </div>
      )}
    </div>
  );
}
