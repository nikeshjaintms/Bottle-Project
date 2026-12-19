import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, lazy, Suspense } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Link, useNavigate, useSearchParams, useOutlet, useLocation } from 'react-router-dom';
import { fetchLacquerPlans, deleteLacquerPlan } from '../../redux/slices/lacquerPlanSlice';
import { fetchCompanies } from '../../redux/slices/companySlice';
import { fetchBrands } from '../../redux/slices/brandSlice';
import { fetchBottlePerBoxes } from '../../redux/slices/bottlePerBoxSlice';
import { useAbility } from '@casl/react';
import { AbilityContext } from '../../context/AbilityContext';
import API from '../../services/api';
import Swal from 'sweetalert2';
import Select from 'react-select';

const ImportExcelModal = lazy(() => import('./ImportExcelModal'));
import { OrderQtyModal, CoatingQtyModal } from '../../components/LacquerQuantityModals';
import { useLacquerPlanLanguage } from '../../hooks/useLacquerPlanLanguage';
import {
  useLacquerPlanInfiniteScroll,
  getSavedLacquerListState,
  saveLacquerListState,
  clearSavedLacquerListState
} from '../../hooks/useLacquerPlanInfiniteScroll';
import { sortLacquerPlans } from '../../utils/lacquerPlanSort';
import { buildContiguousGroups, buildMultipleContiguousGroups } from '../../utils/tableGrouping';
import { getBalanceToMake, isPlanRowCompleted, getCoatedQty } from '../../utils/lacquerPlanUtils';
import { hasPositiveLooseQty, formatLooseText } from '../../utils/planQuantityUtils';
import ZoomControl from '../../components/ZoomControl';

const DoubleScrollContainer = ({ children }) => {
  const topScrollRef = React.useRef(null);
  const bottomScrollRef = React.useRef(null);
  const contentRef = React.useRef(null);
  const [contentWidth, setContentWidth] = React.useState(0);

  const isSyncingLeft = React.useRef(false);
  const isSyncingRight = React.useRef(false);

  const handleTopScroll = (e) => {
    if (isSyncingLeft.current) {
      isSyncingLeft.current = false;
      return;
    }
    if (bottomScrollRef.current && topScrollRef.current) {
      isSyncingRight.current = true;
      bottomScrollRef.current.scrollLeft = topScrollRef.current.scrollLeft;
    }
  };

  const handleBottomScroll = (e) => {
    if (isSyncingRight.current) {
      isSyncingRight.current = false;
      return;
    }
    if (topScrollRef.current && bottomScrollRef.current) {
      isSyncingLeft.current = true;
      topScrollRef.current.scrollLeft = bottomScrollRef.current.scrollLeft;
    }
  };

  React.useEffect(() => {
    if (!bottomScrollRef.current) return;

    const updateWidth = () => {
      if (bottomScrollRef.current) {
        const sw = bottomScrollRef.current.scrollWidth;
        setContentWidth(prev => (prev !== sw ? sw : prev));
      }
    };

    const resizeObserver = new ResizeObserver(() => {
      updateWidth();
    });

    resizeObserver.observe(bottomScrollRef.current);
    if (bottomScrollRef.current.firstElementChild) {
      resizeObserver.observe(bottomScrollRef.current.firstElementChild);
    }

    updateWidth();

    return () => resizeObserver.disconnect();
  }, [children]);

  return (
    <div className="lacquer-plan-double-scroll">
      <div
        ref={topScrollRef}
        onScroll={handleTopScroll}
        style={{ overflowX: 'auto', marginBottom: '4px', height: '14px' }}
        className="top-scrollbar"
      >
        <div style={{ width: contentWidth > 0 ? contentWidth : '100%', height: '1px' }}></div>
      </div>
      <div
        ref={bottomScrollRef}
        onScroll={handleBottomScroll}
        style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: 'calc(100vh - 220px)', minHeight: '500px' }}
        className="companies-list-desktop lacquer-plan-main-scroll"
      >
        <div ref={contentRef} style={{ display: 'inline-block', minWidth: '100%' }}>
          {children}
        </div>
      </div>
    </div>
  );
};

export default function LacquerPlan() {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const outlet = useOutlet();
  const location = useLocation();
  const isChildRoute = /\/lacquer-plan\/(add|edit|view)(\/|$)/i.test(location.pathname);
  const [searchParams] = useSearchParams();
  const urlDate = searchParams.get('date');
  const ability = useAbility(AbilityContext);
  const { plans, loading } = useSelector((state) => state.lacquerPlans);
  const { companies } = useSelector((state) => state.companies || { companies: [] });
  const { brands } = useSelector((state) => state.brands || { brands: [] });
  const { items: bottlePerBoxes = [] } = useSelector((state) => state.bottlePerBox || { items: [] });
  const { labels, toggleLanguage, language } = useLacquerPlanLanguage();

  const [allCompaniesList, setAllCompaniesList] = useState([]);

  const initialSavedRef = useRef(undefined);
  if (initialSavedRef.current === undefined) {
    const rawSaved = getSavedLacquerListState();
    initialSavedRef.current = (!urlDate || (rawSaved && rawSaved.selectedDate === urlDate)) ? rawSaved : null;
  }
  const savedState = initialSavedRef.current;
  const today = new Date();
  const getTodayStr = () => {
    const date = new Date();
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };
  const [selectedDate, setSelectedDate] = useState(urlDate || savedState?.selectedDate || getTodayStr());

  useEffect(() => {
    if (urlDate) {
      setSelectedDate(urlDate);
    }
  }, [urlDate]);
  const [showImportModal, setShowImportModal] = useState(false);

  const firstDay = new Date(today.getFullYear(), today.getMonth(), 1);
  const lastDay = new Date(today.getFullYear(), today.getMonth() + 1, 0);

  // Helper to format date nicely with local timezone offset without shifting
  const formatDateString = (dateObj) => {
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const d = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  const [fromDate, setFromDate] = useState(savedState?.fromDate || '');
  const [toDate, setToDate] = useState(savedState?.toDate || '');
  const [search, setSearch] = useState(savedState?.search || '');
  const [selectedCompanyId, setSelectedCompanyId] = useState(savedState?.selectedCompanyId || '');
  const [selectedPlainBottle, setSelectedPlainBottle] = useState('');
  const [dateCompanies, setDateCompanies] = useState([]);

  useEffect(() => {
    const controller = new AbortController();
    const params = {
      date: (!fromDate && !toDate) ? selectedDate : '',
      fromDate,
      toDate
    };
    API.get('/lacquer-plan/companies', { params, signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        const list = Array.isArray(res.data?.data) ? res.data.data : [];
        setDateCompanies(list);
        setSelectedCompanyId((prev) => {
          if (list.length === 0) return '';
          if (prev && list.some((c) => String(c._id) === String(prev))) return prev;
          return String(list[0]._id);
        });
      })
      .catch((err) => {
        if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') return;
        setDateCompanies([]);
      });
    return () => controller.abort();
  }, [selectedDate, fromDate, toDate]);
  const [selectedBrandId, setSelectedBrandId] = useState(savedState?.selectedBrandId || '');

  const [importing, setImporting] = useState(false);
  const [zoom, setZoom] = useState(() => (savedState?.zoom ? savedState.zoom : 100));

  // Infinite scroll hook with server-side pagination & whole-block preservation
  const infiniteScroll = useLacquerPlanInfiniteScroll({
    selectedDate: (!fromDate && !toDate) ? selectedDate : '',
    fromDate,
    toDate,
    search,
    selectedCompanyId,
    plainBottle: selectedPlainBottle,
    selectedBrandId
  }, savedState);

  const hasLoadedOnceRef = useRef(Boolean(savedState && Array.isArray(savedState.items) && savedState.items.length > 0));
  const lastLoadedAtRef = useRef(savedState?.lastLoadedAt || Date.now());
  const wasChildRouteRef = useRef(isChildRoute);

  const latestScrollRef = useRef({
    scrollX: savedState?.scrollX || 0,
    scrollY: savedState?.scrollY || 0,
    tableScrollLeft: savedState?.tableScrollLeft || 0,
    tableScrollTop: savedState?.tableScrollTop || 0
  });
  const isChildRouteRef = useRef(isChildRoute);
  isChildRouteRef.current = isChildRoute;
  useEffect(() => {
    const onWinScroll = () => {
      if (isChildRouteRef.current) return;
      latestScrollRef.current.scrollX = window.scrollX;
      latestScrollRef.current.scrollY = window.scrollY;
    };
    const onTableScroll = (e) => {
      if (isChildRouteRef.current) return;
      const target = e.target;
      if (target && target.classList && target.classList.contains('lacquer-plan-main-scroll')) {
        latestScrollRef.current.tableScrollLeft = target.scrollLeft;
        latestScrollRef.current.tableScrollTop = target.scrollTop;
      }
    };
    window.addEventListener('scroll', onWinScroll, { passive: true });
    document.addEventListener('scroll', onTableScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener('scroll', onWinScroll);
      document.removeEventListener('scroll', onTableScroll, { capture: true });
    };
  }, []);

  const latestStateRef = useRef({});
  latestStateRef.current = {
    selectedDate, fromDate, toDate, search, selectedCompanyId, selectedBrandId, zoom,
    items: infiniteScroll.items,
    totals: infiniteScroll.totals,
    cursor: infiniteScroll.cursor,
    hasMore: infiniteScroll.hasMore,
    lastLoadedAt: lastLoadedAtRef.current
  };
  useEffect(() => {
    return () => {
      const el = document.querySelector('.lacquer-plan-main-scroll');
      saveLacquerListState({
        ...latestStateRef.current,
        scrollX: latestScrollRef.current.scrollX,
        scrollY: latestScrollRef.current.scrollY,
        tableScrollLeft: el && !isChildRouteRef.current ? el.scrollLeft : latestScrollRef.current.tableScrollLeft,
        tableScrollTop: el && !isChildRouteRef.current ? el.scrollTop : latestScrollRef.current.tableScrollTop
      });
    };
  }, []);

  // Modal state management for quantity cells
  const [showOrderQtyModal, setShowOrderQtyModal] = useState(false);
  const [showCoatingQtyModal, setShowCoatingQtyModal] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState(null);
  const [sendingPlanId, setSendingPlanId] = useState(null);

  const openOrderQtyModal = (plan) => {
    setSelectedPlan(plan);
    setShowOrderQtyModal(true);
  };

  const openCoatingQtyModal = (plan) => {
    setSelectedPlan(plan);
    setShowCoatingQtyModal(true);
  };

  const handleModalSave = () => {
    // Refresh in place without hiding rows or resetting scroll. A short delay ensures
    // stock replay/recompute writes are visible before the list refetch.
    window.setTimeout(() => {
      infiniteScroll.refreshInBackground(Math.max(infiniteScroll.items.length, 10));
    }, 300);
  };

  const fetchPlans = () => {
    infiniteScroll.refreshInBackground(Math.max(infiniteScroll.items.length, 10));
  };

  useEffect(() => {
    dispatch(fetchCompanies({ pagination: 'false' }));
    dispatch(fetchBrands({ pagination: 'false' }));
    dispatch(fetchBottlePerBoxes({ pagination: 'false' }));
  }, [dispatch]);

  // Initial load on mount (skip while on a child route like /add, /edit/:id, /view/:id)
  useEffect(() => {
    if (isChildRoute) return;
    if (location.state?.refreshPlanMaster) {
      hasLoadedOnceRef.current = true;
      lastLoadedAtRef.current = Date.now();
      infiniteScroll.refreshInBackground(Math.max(infiniteScroll.items.length, 10));
      clearSavedLacquerListState();
      navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
      return;
    }
    if (savedState && Array.isArray(savedState.items) && savedState.items.length > 0) {
      hasLoadedOnceRef.current = true;
      const restoreScroll = () => {
        const el = document.querySelector('.lacquer-plan-main-scroll');
        const topEl = document.querySelector('.top-scrollbar');
        if (topEl) topEl.scrollLeft = savedState.tableScrollLeft || 0;
        if (el) {
          el.scrollLeft = savedState.tableScrollLeft || 0;
          el.scrollTop = savedState.tableScrollTop || 0;
        }
        window.scrollTo(savedState.scrollX || 0, savedState.scrollY || 0);
      };
      requestAnimationFrame(() => {
        restoreScroll();
        setTimeout(restoreScroll, 60);
      });
      infiniteScroll.checkAndRefreshLight(savedState.lastLoadedAt, savedState.items.length).then((r) => {
        if (r?.serverTime) lastLoadedAtRef.current = r.serverTime;
        requestAnimationFrame(restoreScroll);
      });
    } else if (!hasLoadedOnceRef.current) {
      hasLoadedOnceRef.current = true;
      lastLoadedAtRef.current = Date.now();
      infiniteScroll.resetAndLoad();
    }
  }, []);

  // Restore scroll & run light delta check when returning from child route (Add/Edit/View)
  useLayoutEffect(() => {
    const prevChild = wasChildRouteRef.current;
    wasChildRouteRef.current = isChildRoute;
    if (prevChild && !isChildRoute) {
      if (!hasLoadedOnceRef.current) {
        hasLoadedOnceRef.current = true;
        lastLoadedAtRef.current = Date.now();
        infiniteScroll.resetAndLoad();
        return;
      }
      const restoreScroll = () => {
        const el = document.querySelector('.lacquer-plan-main-scroll');
        const topEl = document.querySelector('.top-scrollbar');
        if (topEl) topEl.scrollLeft = latestScrollRef.current.tableScrollLeft || 0;
        if (el) {
          el.scrollLeft = latestScrollRef.current.tableScrollLeft || 0;
          el.scrollTop = latestScrollRef.current.tableScrollTop || 0;
        }
        window.scrollTo(latestScrollRef.current.scrollX || 0, latestScrollRef.current.scrollY || 0);
      };
      restoreScroll();
      requestAnimationFrame(restoreScroll);
      infiniteScroll.checkAndRefreshLight(lastLoadedAtRef.current, Math.max(infiniteScroll.items.length, 10)).then((r) => {
        if (r?.serverTime) lastLoadedAtRef.current = r.serverTime;
        requestAnimationFrame(restoreScroll);
      });
    }
  }, [isChildRoute]);

  // IntersectionObserver for sentinel
  useEffect(() => {
    const observerOptions = {
      root: null,
      rootMargin: '600px',
      threshold: 0.01
    };

    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && infiniteScroll.hasMore && infiniteScroll.status !== 'loadingMore' && !infiniteScroll.error) {
        infiniteScroll.loadNextPage();
      }
    }, observerOptions);

    if (infiniteScroll.sentinelRef.current) {
      observer.observe(infiniteScroll.sentinelRef.current);
    }

    return () => {
      observer.disconnect();
    };
  }, [infiniteScroll.hasMore, infiniteScroll.status, infiniteScroll.error]);

  const isFirstMount = useRef(true);

  // Keep API sync with debounced reset on filter changes
  useEffect(() => {
    if (isFirstMount.current) {
      isFirstMount.current = false;
      return;
    }
    const delayDebounceFn = setTimeout(() => {
      clearSavedLacquerListState();
      window.scrollTo(0, 0);
      const el = document.querySelector('.lacquer-plan-main-scroll');
      if (el) { el.scrollLeft = 0; el.scrollTop = 0; }
      infiniteScroll.resetAndLoad();
    }, 500);
    return () => clearTimeout(delayDebounceFn);
  }, [selectedDate, fromDate, toDate, search, selectedCompanyId, selectedBrandId]);

  const handleCompanyChange = (companyId) => {
    setSelectedCompanyId(companyId);
    setSelectedPlainBottle('');
    if (companyId && selectedBrandId && companyId !== 'UNASSIGNED') {
      // Check if selected brand belongs to the newly selected company
      const brandObj = brands?.find(b => b._id === selectedBrandId);
      if (brandObj) {
        const bCompId = (brandObj.companyId?._id || brandObj.companyId)?.toString();
        const bComp = (brandObj.company?._id || brandObj.company)?.toString();
        if (bCompId !== companyId?.toString() && bComp !== companyId?.toString()) {
          setSelectedBrandId(''); // Reset if invalid combo
        }
      }
    }
  };

  const handleReset = () => {
    clearSavedLacquerListState();
    const todayStr = getTodayStr();

    setSelectedDate(todayStr);
    setFromDate('');
    setToDate('');
    setSearch('');
    setSelectedCompanyId('');
    setSelectedPlainBottle('');
    setSelectedBrandId('');
    dispatch(fetchLacquerPlans({ date: todayStr, pagination: 'false' }));
  };

  const companySelectOptions = useMemo(() => {
    if (dateCompanies.length === 0) {
      return [{ value: '', label: 'All Companies' }];
    }
    return [
      { value: '', label: 'All Companies' },
      ...dateCompanies.map(c => ({ value: c._id, label: c.name }))
    ];
  }, [dateCompanies]);

  const activeCompanySummaries = useMemo(() => {
    const map = new Map();
    (plans || []).forEach(plan => {
      const cid = (plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId) || 'UNASSIGNED').toString();
      const cname = plan.companyName || (cid === 'UNASSIGNED' ? 'UNASSIGNED' : 'Unknown');
      if (!map.has(cid)) {
        map.set(cid, { id: cid, name: cname, count: 0 });
      }
      map.get(cid).count++;
    });
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  }, [plans]);

  const plainBottleOptions = useMemo(() => {
    const names = new Set();
    (bottlePerBoxes || []).forEach((bottle) => {
      const plainName = String(bottle.plainBottleName || '').trim();
      if (plainName) names.add(plainName);
    });
    return [
      { value: '', label: 'All Plain Bottles' },
      ...Array.from(names).sort((a, b) => a.localeCompare(b)).map(name => ({ value: name, label: name }))
    ];
  }, [bottlePerBoxes]);

  const brandOptions = useMemo(() => {
    return [
      { value: '', label: 'All Brands' },
      ...(brands || []).map((brand) => ({ value: brand._id, label: brand.name }))
    ];
  }, [brands]);

  const rawFilteredPlans = infiniteScroll.items || [];
  const filteredPlans = useMemo(() => {
    if (!selectedPlainBottle) return rawFilteredPlans;
    return rawFilteredPlans.filter((plan) => (plan.plainBottle || plan.bottleName || '').trim() === selectedPlainBottle);
  }, [rawFilteredPlans, selectedPlainBottle]);


  const handleDelete = (id) => {
    Swal.fire({
      title: 'Delete Plan Row?',
      text: 'Do you really want to delete this individual plan row?',
      icon: 'warning',
      showCancelButton: true,
      confirmButtonColor: '#e91e63',
      confirmButtonText: 'Yes, delete it!'
    }).then((result) => {
      if (result.isConfirmed) {
        dispatch(deleteLacquerPlan(id)).then(() => {
          infiniteScroll.removeItem(id);
          infiniteScroll.refreshInBackground(Math.max(infiniteScroll.items.length - 1, 10));
          Swal.fire('Deleted!', 'Plan row has been deleted.', 'success');
        });
      }
    });
  };

  const handleSendToReadyToDispatch = async (plan) => {
    if (!ability.can('send', 'lacquerplan')) return;
    if (sendingPlanId) return;

    try {
      const process = (plan.process || '').trim().toUpperCase();
      if (process !== 'C') {
        Swal.fire({
          icon: 'warning',
          title: 'Not Allowed',
          text: 'Only Process C rows can be sent to Ready To Dispatch.',
          toast: true,
          position: 'top-end',
          timer: 4000,
          showConfirmButton: false
        });
        return;
      }

      const coated = Number(plan.coatingCompletedQty ?? plan.coatedQty ?? 0);
      const alreadySent = Number(plan.sentToReadyQty || 0);
      const sendQty = Math.max(0, coated - alreadySent);

      if (sendQty <= 0) {
        Swal.fire({
          icon: 'info',
          title: 'Nothing new to send',
          text: 'Nothing new to send to Ready To Dispatch.',
          toast: true,
          position: 'top-end',
          timer: 3000,
          showConfirmButton: false
        });
        return;
      }

      const rowLabel = `${plan.plainBottle || plan.plainBottleName || plan.bottleName || '-'}${plan.variantId?.variantName || plan.variantName ? ' - ' + (plan.variantId?.variantName || plan.variantName) : ''}${plan.coatingShade || plan.colour ? ' (' + (plan.coatingShade || plan.colour) + ')' : ''}`;

      const confirmResult = await Swal.fire({
        title: 'Send to Ready To Dispatch',
        html: `
          <div class="text-start py-2">
            <p class="mb-2"><strong>Row:</strong> ${rowLabel}</p>
            <p class="mb-2"><strong>Quantity to send:</strong> <span class="text-primary fw-bold fs-5">${sendQty}</span></p>
            <p class="mb-0 text-muted">Sent to Ready To Dispatch: ${alreadySent}</p>
          </div>
        `,
        icon: 'question',
        showCancelButton: true,
        confirmButtonText: 'Confirm',
        cancelButtonText: 'Cancel',
        confirmButtonColor: '#00aeef',
      });

      if (!confirmResult.isConfirmed) return;

      setSendingPlanId(plan._id);

      const response = await API.post('/ready-to-dispatch/from-plan', {
        source: 'lacquer',
        planId: plan._id,
        expectedOldSent: alreadySent
      });

      if (response.data.success) {
        Swal.fire({
          icon: 'success',
          title: 'Sent to Ready To Dispatch',
          text: `${sendQty} units sent successfully.`,
          toast: true,
          position: 'top-end',
          timer: 3000,
          showConfirmButton: false
        });
        fetchPlans();
      }
    } catch (error) {
      console.error('Error sending to Ready To Dispatch:', error);
      const errMsg = error.response?.data?.message
        || error.response?.data?.msg
        || (typeof error.response?.data === 'string' ? error.response.data : null)
        || error.message
        || 'Failed to send to Ready To Dispatch';
      Swal.fire({
        icon: 'error',
        title: 'Error',
        text: errMsg
      });
    } finally {
      setSendingPlanId(null);
    }
  };

  const handleImportPrevious = async () => {
    const formatImportDate = value => {
      const [year, month, day] = String(value || '').slice(0, 10).split('-');
      return year && month && day ? `${day}-${month}-${year}` : String(value || '');
    };

    try {
      const defaultPrevDate = new Date(selectedDate);
      defaultPrevDate.setDate(defaultPrevDate.getDate() - 1);
      const defaultPrevDateStr = defaultPrevDate.toISOString().split('T')[0];

      const result = await Swal.fire({
        title: labels.importPreviousPlan || 'Import Previous Plan?',
        html: `
          <p class="mb-3 text-muted">Select the date you want to import the Lacquer Plan from.</p>
          <div class="form-group text-start px-3">
            <label class="form-label fw-bold small text-muted">Source Date <span class="text-danger">*</span></label>
            <input type="date" id="swal-source-date" class="form-control shadow-none" style="border-radius: 8px" value="${defaultPrevDateStr}" max="${defaultPrevDateStr}">
          </div>
          <p class="mt-3 mb-0 small text-muted">This will copy all plans from the selected date and create new entries for <strong>${selectedDate}</strong>.</p>
        `,
        icon: 'question',
        showCancelButton: true,
        confirmButtonColor: '#3085d6',
        cancelButtonColor: '#d33',
        confirmButtonText: 'Yes, import it!',
        preConfirm: () => {
          const sourceDate = document.getElementById('swal-source-date').value;
          if (!sourceDate) {
            Swal.showValidationMessage('Please select a source date');
          }
          return sourceDate;
        }
      });

      if (!result.isConfirmed) {
        return;
      }

      const sourceDate = result.value;
      const importScope = selectedCompanyId ? { companyId: selectedCompanyId } : {};

      setImporting(true);
      let response = await API.post('/lacquer-plan/import-previous', { targetDate: selectedDate, sourceDate, ...importScope });
      let effectiveSourceDate = response.data.sourceDate || sourceDate;
      if (response.data.requiresSourceDateConfirmation) {
        setImporting(false);
        const effectiveSourceDateLabel = response.data.sourceDateLabel || formatImportDate(effectiveSourceDate);
        const sourceDateConfirmation = await Swal.fire({
          title: 'Import Earlier Plan?',
          text: `Plans from ${effectiveSourceDateLabel} will be imported into ${formatImportDate(selectedDate)}.`,
          icon: 'question',
          showCancelButton: true,
          confirmButtonText: 'Import This Plan',
          cancelButtonText: 'Cancel'
        });
        if (!sourceDateConfirmation.isConfirmed) return;

        setImporting(true);
        response = await API.post('/lacquer-plan/import-previous', {
          targetDate: selectedDate,
          sourceDate: effectiveSourceDate,
          ...importScope
        });
        effectiveSourceDate = response.data.sourceDate || effectiveSourceDate;
      }

      if (response.data.success) {
        const effectiveSourceDateLabel = response.data.sourceDateLabel || formatImportDate(effectiveSourceDate);
        if (response.data.requiresConfirmation) {
          setImporting(false);
          const isExisting = response.data.hasExistingImport;
          const choice = await Swal.fire({
            title: isExisting ? 'Previous Plan Already Imported' : 'Previous Plan Modified',
            html: isExisting
              ? `
                <p class="text-muted mb-2">Plans from <strong>${effectiveSourceDateLabel}</strong> will be imported.</p>
                <p class="text-muted mb-2">This date already has imports from <strong>${effectiveSourceDateLabel}</strong>.</p>
                <p class="mb-0 fw-bold">How would you like to proceed?</p>
              `
              : `
                <p class="text-muted mb-2">Plans from <strong>${effectiveSourceDateLabel}</strong> will be imported.</p>
                <p class="text-muted mb-2">The source plan has <strong>${response.data.editedCount || 'several'}</strong> entry(s) that were manually edited after import.</p>
                <p class="mb-0 fw-bold">How would you like to carry forward this plan?</p>
              `,
            icon: isExisting ? 'question' : 'warning',
            showCancelButton: true,
            showDenyButton: true,
            confirmButtonText: isExisting ? 'Update imported records & Add new' : 'Import with changes',
            confirmButtonColor: '#3085d6',
            denyButtonText: isExisting ? 'Add only new records (Keep existing untouched)' : 'Import without changes',
            denyButtonColor: '#10b981',
            cancelButtonText: 'Cancel'
          });

          if (!choice.isConfirmed && !choice.isDenied) {
            return;
          }

          const importMode = choice.isConfirmed ? 'with_changes' : 'without_changes';
          setImporting(true);
          const finalRes = await API.post('/lacquer-plan/import-previous', {
            targetDate: selectedDate,
            sourceDate: effectiveSourceDate,
            importMode,
            ...importScope
          });

          if (finalRes.data.success) {
            fetchPlans();
            const summaryMsg = finalRes.data.message || `${finalRes.data.carriedCount || 0} rows carried, ${finalRes.data.completedSentCount || 0} completed rows sent to Ready To Dispatch, ${finalRes.data.notCarriedCount || 0} not carried`;
            Swal.fire('Import Complete', `Plans from ${finalRes.data.sourceDateLabel || effectiveSourceDateLabel}: ${summaryMsg}`, 'success');
          }
        } else {
          fetchPlans();
          const summaryMsg = response.data.message || `${response.data.carriedCount || 0} rows carried, ${response.data.completedSentCount || 0} completed rows sent to Ready To Dispatch, ${response.data.notCarriedCount || 0} not carried`;
          Swal.fire('Import Complete', `Plans from ${effectiveSourceDateLabel}: ${summaryMsg}`, 'success');
        }
      }
    } catch (err) {
      Swal.fire('Error', err.response?.data?.message || 'Failed to import previous day', 'error');
    } finally {
      setImporting(false);
    }
  };

  const [exporting, setExporting] = useState(false);
  const exportingRef = useRef(false);
  const exportAbortRef = useRef(null);

  useEffect(() => {
    return () => {
      if (exportAbortRef.current) {
        exportAbortRef.current.abort();
      }
    };
  }, []);

  const handleExport = async () => {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    const controller = new AbortController();
    exportAbortRef.current = controller;
    try {
      const params = {
        date: (!fromDate && !toDate) ? selectedDate : '',
        fromDate,
        toDate,
        search,
        companyId: selectedCompanyId,
        brandId: selectedBrandId,
        pagination: 'false',
        export: 'true'
      };
      const res = await API.get('/lacquer-plan', { params, signal: controller.signal });
      const allPlans = res.data?.data || [];
      if (allPlans.length === 0) {
        Swal.fire('No Data', 'There is no data to export for the selected filters.', 'info');
        return;
      }

      const { downloadLacquerPlanExcel } = await import('../../utils/lacquerPlanExport');
      await downloadLacquerPlanExcel(allPlans, {
        selectedDate: (!fromDate && !toDate) ? selectedDate : '',
        fromDate,
        toDate,
        companies: companies || []
      });
    } catch (err) {
      if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') return;
      console.error(err);
      Swal.fire('Export Failed', 'An error occurred while generating the export.', 'error');
    } finally {
      if (exportAbortRef.current === controller) {
        exportAbortRef.current = null;
      }
      exportingRef.current = false;
      setExporting(false);
    }
  };

  const renderGroupedTables = (planList, showDate = false) => {
    if (!planList || planList.length === 0) {
      return renderDailyTable([], showDate, 0);
    }
    const groupedByCompany = {};
    planList.forEach(plan => {
      const compId = (plan.canonicalCompanyId || (plan.companyId?._id || plan.companyId) || 'UNASSIGNED').toString();
      const compName = plan.companyName || (compId === 'UNASSIGNED' ? 'UNASSIGNED' : 'Unassigned');
      if (!groupedByCompany[compId]) {
        groupedByCompany[compId] = { id: compId, name: compId === 'UNASSIGNED' ? 'UNASSIGNED' : compName, plans: [] };
      }
      groupedByCompany[compId].plans.push(plan);
    });

    let currentSrNo = 0;
    const sortedCompIds = Object.keys(groupedByCompany).sort((a, b) =>
      groupedByCompany[a].name.localeCompare(groupedByCompany[b].name, undefined, { numeric: true, sensitivity: 'base' })
    );

    return sortedCompIds.map((compId) => {
      const groupData = groupedByCompany[compId];
      const startSrNo = currentSrNo;
      currentSrNo += groupData.plans.length;

      const sortedPlans = groupData.plans; // Maintain exact server block sort order
      return (
        <div key={compId} className="mb-4">
          <h5 className="text-center py-3 bg-light border-top border-bottom text-uppercase fw-bold text-dark tracking-wide mb-0" style={{ letterSpacing: '2px' }}>
            {groupData.name}
          </h5>
          {renderDailyTable(sortedPlans, showDate, startSrNo)}
        </div>
      );
    });
  };


  const renderBottleQtyCell = (breakdown, totalPieces) => {
    if (totalPieces === null || totalPieces === undefined) {
      return '-';
    }
    if (!breakdown || breakdown.length === 0) {
      return totalPieces === 0 ? 0 : totalPieces;
    }
    if (totalPieces === 0 && breakdown.length <= 1) {
      return 0;
    }
    const showBottleDetails = breakdown.length > 1;
    return (
      <>
        {breakdown.map((item, idx) => (
          <div key={idx} className="mb-1 text-center">
            <div className="small fw-semibold">{item.boxes}</div>
            {hasPositiveLooseQty(item.loose) && (
              <div className="small text-muted text-nowrap">{formatLooseText(item.loose)}</div>
            )}
            {showBottleDetails && item.bottleName && (
              <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>
                ({item.bottleName})
              </div>
            )}
            {showBottleDetails && (
              <div className="small text-muted" style={{ fontSize: '0.65rem' }}>{item.pieces} pcs</div>
            )}
          </div>
        ))}
      </>
    );
  };

  const renderDailyTable = (planList, showDate = false, startSrNo = 0) => {
    const contiguousPlanList = planList;
    const showVariantColumn = contiguousPlanList.length === 0 || contiguousPlanList.some(plan => {
      const companyId = plan.companyId?._id || plan.companyId;
      const companyName = plan.companyName
        || plan.companyId?.name
        || (companies || []).find(company => String(company._id || company) === String(companyId))?.name
        || '';
      if (!companyName.toLowerCase().includes('shreno')) return true;

      const variantId = plan.variantId?._id || plan.variantId;
      return Boolean(
        plan.resolvedVariantName
        || plan.variantName
        || plan.variantId?.variantName
        || (typeof variantId === 'string' && variantId.trim())
      );
    });


    return (
      <table className="data-table" style={{ minWidth: '1800px', borderCollapse: 'separate', borderSpacing: 0 }}>
        <thead style={{ position: 'sticky', top: 0, zIndex: 10 }}>
          <tr style={{ background: 'linear-gradient(135deg, var(--accent), #8b5cf6)', color: 'white' }}>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.sr}</th>
            {showDate && <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.date}</th>}
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.bottleName}</th>
            {showVariantColumn && <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white', minWidth: '220px' }}>{labels.variant}</th>}
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white', minWidth: '150px' }}>{labels.coatingShade}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.brand}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.process}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.plainStock}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.orderQty}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.coatingCompletedQty}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.balanceToMake}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.bottlePerBox}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.noOfOrderBoxes}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.readyBoxes || 'Ready Boxes'}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.dispatchPendingQty}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.soldQty}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.remarks}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ minWidth: 220, fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.actions || 'Actions'}</th>
          </tr>
        </thead>
        <tbody style={{ fontSize: '17px', fontWeight: 800 }}>
          {contiguousPlanList.length > 0 ? contiguousPlanList.map((plan, index) => {

            // Dynamically calculate pool block, brand, and process spans
            const getBlockKey = (p) => p.blockKey || `${p.planDate ? new Date(p.planDate).toISOString().split('T')[0] : ''}__${String(p.canonicalCompanyId || (p.companyId?._id || p.companyId) || p.companyName || 'UNASSIGNED').trim()}__${p.canonicalBottleNormalized || p.plainBottle || p.plainBottleName || p.bottleName || ''}`;
            const getBrandKey = (p) => (p.brandId?._id || p.brandId || p.brandName || '').toString().trim().toLowerCase();
            const getProcessKey = (p) => String(p.process || '').trim().toUpperCase();
            const displayVariantName = plan.resolvedVariantName || plan.variantId?.variantName || plan.variantName;

            const curBlockKey = getBlockKey(plan);
            const prevPlan = index > 0 ? contiguousPlanList[index - 1] : null;
            const prevBlockKey = prevPlan ? getBlockKey(prevPlan) : null;
            const isFirstInBottleVisualGroup = !prevPlan || prevBlockKey !== curBlockKey;

            const getPlainBottleCellKey = (p) => `${getBlockKey(p)}__${String(p.bottleName || p.plainBottleName || p.plainBottle || '').trim().toUpperCase()}`;
            const curPlainBottleCellKey = getPlainBottleCellKey(plan);
            const prevPlainBottleCellKey = prevPlan ? getPlainBottleCellKey(prevPlan) : null;
            const isFirstInPlainBottleCell = !prevPlan || prevPlainBottleCellKey !== curPlainBottleCellKey;
            let plainBottleRowSpan = 1;
            if (isFirstInPlainBottleCell) {
              for (let i = index + 1; i < contiguousPlanList.length; i++) {
                if (getPlainBottleCellKey(contiguousPlanList[i]) === curPlainBottleCellKey) {
                  plainBottleRowSpan++;
                } else {
                  break;
                }
              }
            }

            let bottleVisualRowSpan = 1;
            if (isFirstInBottleVisualGroup) {
              for (let i = index + 1; i < contiguousPlanList.length; i++) {
                if (getBlockKey(contiguousPlanList[i]) === curBlockKey) {
                  bottleVisualRowSpan++;
                } else {
                  break;
                }
              }
            }

            let renderShadeGroupCell = true;
            let shadeRowSpan = 1;
            // Coating shade grouping removed - each row will display its own shade

            const curProcessKey = getProcessKey(plan);
            const prevProcessKey = prevPlan ? getProcessKey(prevPlan) : null;
            const isFirstInProcess = plan.isFirstInProcess !== undefined ? plan.isFirstInProcess : (isFirstInBottleVisualGroup || prevProcessKey !== curProcessKey);

            let processRowSpan = plan.processSpan !== undefined ? plan.processSpan : 1;
            if (plan.processSpan === undefined && isFirstInProcess) {
              processRowSpan = 1;
              for (let i = index + 1; i < contiguousPlanList.length; i++) {
                const nextPlan = contiguousPlanList[i];
                if (getBlockKey(nextPlan) === curBlockKey && getProcessKey(nextPlan) === curProcessKey) {
                  processRowSpan++;
                } else {
                  break;
                }
              }
            }

            const curBrandKey = getBrandKey(plan);
            const prevBrandKey = prevPlan ? getBrandKey(prevPlan) : null;
            const isFirstInBrand = plan.isFirstInBrand !== undefined ? plan.isFirstInBrand : (isFirstInProcess || prevBrandKey !== curBrandKey);

            let brandRowSpan = plan.brandSpan !== undefined ? plan.brandSpan : 1;
            if (plan.brandSpan === undefined && isFirstInBrand) {
              brandRowSpan = 1;
              for (let i = index + 1; i < contiguousPlanList.length; i++) {
                const nextPlan = contiguousPlanList[i];
                if (getBlockKey(nextPlan) === curBlockKey && getProcessKey(nextPlan) === curProcessKey && getBrandKey(nextPlan) === curBrandKey) {
                  brandRowSpan++;
                } else {
                  break;
                }
              }
            }

            const isFirstInBottleGroup = isFirstInBottleVisualGroup;
            const isFirstInGroup = isFirstInBottleVisualGroup;

            const rowClasses = [
              'align-middle',
              'transition-all',
              'hover-bg-light',
              isFirstInBottleGroup && index !== 0 ? 'bottle-group-divider' : '',
              isFirstInGroup ? 'border-top' : 'border-bottom'
            ].filter(Boolean).join(' ');

            return (
              <tr key={plan._id || index} className={rowClasses}>
                <td className="py-3 ps-4 text-start">
                  <span className="text-muted fw-bolder" style={{ fontSize: 16, fontWeight: 800 }}>{(startSrNo + index + 1).toString().padStart(2, '0')}</span>
                </td>
                {showDate && <td className="py-3 text-center">{new Date(plan.planDate).toLocaleDateString()}</td>}

                {isFirstInPlainBottleCell && (
                  <td className="py-3 text-center fw-bolder text-dark align-middle" style={{ fontSize: 17, fontWeight: 800 }} rowSpan={plainBottleRowSpan}>
                    {plan.bottleName || '*'}{plan.bottleNotInMaster && <> <span title="Not in master" className="text-danger fw-bold">*</span></>}
                  </td>
                )}

                {showVariantColumn && (
                  <td className="py-3 text-center align-middle" style={{ minWidth: '220px' }}>
                    {displayVariantName ? (
                      <span
                        className="badge bg-soft-primary text-primary px-3 py-2 variant-badge"
                        style={{ fontSize: 18, fontWeight: 800, display: 'inline-block', whiteSpace: 'nowrap', lineHeight: '1.3' }}
                        title={(plan.variantMatchedBy === 'fuzzy' || plan.variantMatchedByShade)
                          ? `Matched to ${plan.matchedVariantName || displayVariantName} (typed: ${plan.variantName || ''})`
                          : undefined}
                      >
                        {displayVariantName}{(plan.variantNotInMaster || plan.variantLinkedToDifferentBottle || plan.variantWrongCompanyOrBrand || plan.variantAmbiguous) && (
                          <> <span
                            title={plan.variantWrongCompanyOrBrand ? "Variant belongs to another company or brand" : plan.variantReason || (plan.variantLinkedToDifferentBottle ? "Variant is in the master but not linked to this bottle" : plan.variantAmbiguous ? "Variant name matches multiple master variants" : "Not in master")}
                            className="text-danger fw-bold"
                          >*</span></>
                        )}
                      </span>
                    ) : '-'}
                  </td>
                )}
                {renderShadeGroupCell && (
                  <td className="py-3 text-center align-middle" rowSpan={shadeRowSpan}>
                    {(plan.coatingShade || plan.colour) ? (
                      <span className="badge bg-soft-warning text-warning-accent px-3 py-2 text-wrap shade-badge" style={{ fontSize: 18, fontWeight: 800, maxWidth: '300px', display: 'inline-block', whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: '1.3' }}>{plan.coatingShade || plan.colour}</span>
                    ) : '-'}
                  </td>
                )}
                <td className="py-3 text-center text-accent fw-bolder align-middle" style={{ fontWeight: 800 }}>
                  {plan.displayBrandName || plan.brandId?.name || plan.brandName || '-'}
                </td>

                {isFirstInProcess && (
                  <td className="py-3 text-center align-middle" rowSpan={processRowSpan}>
                    <span className="badge bg-light text-dark border px-3 py-2 fw-bolder" style={{ fontSize: 17, fontWeight: 800 }}>{plan.process}</span>
                  </td>
                )}

                {(() => {
                  const isRowExceeding = Boolean(plan.stockWarning);
                  const rowTooltip = plan.warningMessage || plan.stockWarningTooltip || plan.stockResolutionWarning || '';
                  const isBlockExceeding = Boolean(plan.stockWarning);
                  const groupTooltip = plan.warningMessage || plan.groupStockWarningTooltip || plan.stockResolutionWarning || '';

                  return (
                    <>
                      {isFirstInBottleVisualGroup && (
                        <td className={`py-3 text-center align-middle ${isBlockExceeding ? 'bg-warning text-dark' : ''}`} rowSpan={bottleVisualRowSpan} title={groupTooltip}>
                          <div className="fw-bold">{plan.plainStock !== null && plan.plainStock !== undefined ? plan.plainStock : (plan.stockResolutionWarning ? '-' : 0)}</div>
                          {plan.stockResolutionWarning && (
                            <div className="text-danger small" title={plan.stockResolutionWarning}>Stock master missing</div>
                          )}
                          {(() => {
                            if (plan.badgeText) {
                              return (
                                <div className="mt-1" title={groupTooltip}>
                                  <span className="badge bg-info text-dark" style={{ fontSize: '10px', cursor: 'help' }}>
                                    {plan.badgeText}
                                  </span>
                                </div>
                              );
                            }
                            const sourceBreakdown = (Array.isArray(plan.sourceStockBreakdown) ? plan.sourceStockBreakdown : [])
                              .filter(source => (Number(source.openingStock) > 0 || Number(source.plainStock) > 0));
                            const suppliers = (companies || []).filter(c => c.isStockSupplier).map(c => c._id.toString());
                            const sourceSupplier = sourceBreakdown.some(source => suppliers.includes(String(source.companyId)));
                            if (sourceBreakdown.length > 1 || sourceSupplier) {
                              const names = Array.from(new Set(sourceBreakdown.map(source => source.companyName).filter(Boolean)));
                              const tooltip = sourceBreakdown
                                .map(source => `${source.companyName}: ${source.openingStock}`)
                                .join(' | ');
                              return (
                                <div className="mt-1" title={tooltip}>
                                  <span className="badge bg-info text-dark" style={{ fontSize: '10px', cursor: 'help' }}>
                                    {names.join(' + ')}
                                  </span>
                                </div>
                              );
                            }
                            const allocs = Array.isArray(plan.stockAllocation) ? plan.stockAllocation : [];
                            const hasSupplier = allocs.some(a => suppliers.includes((a.companyId?._id || a.companyId)?.toString()));
                            if (allocs.length > 1 || hasSupplier) {
                              const names = Array.from(new Set(allocs.map(a => {
                                const cId = (a.companyId?._id || a.companyId)?.toString();
                                return a.companyName || a.companyId?.name || (companies || []).find(c => c._id === cId)?.name || 'Company';
                              }).filter(Boolean)));
                              const tooltip = allocs.map(a => {
                                const cId = (a.companyId?._id || a.companyId)?.toString();
                                const name = a.companyName || a.companyId?.name || (companies || []).find(c => c._id === cId)?.name || 'Company';
                                return `${name}: ${a.qty}`;
                              }).join(' | ');
                              return (
                                <div className="mt-1" title={tooltip}>
                                  <span className="badge bg-info text-dark" style={{ fontSize: '10px', cursor: 'help' }}>
                                    {names.join(' + ')}
                                  </span>
                                </div>
                              );
                            }
                            return null;
                          })()}
                          {plan.allocationShortfall && (
                            <div className="badge bg-danger mt-1 d-block text-wrap" style={{ fontSize: '10px' }} title={`Stock short by ${plan.shortfallQty || 0} after an earlier change`}>
                              Stock short by {plan.shortfallQty || 0} after an earlier change
                            </div>
                          )}
                        </td>
                      )}
                      <td className={`py-3 text-center fw-bold ${isRowExceeding ? 'bg-warning text-dark' : ''}`} style={{ cursor: 'pointer' }} onClick={() => openOrderQtyModal(plan)} title={rowTooltip}>
                        {plan.orderQty !== null && plan.orderQty !== undefined ? plan.orderQty : '-'}
                      </td>
                    </>
                  );
                })()}
                <td className="py-3 text-center" style={{ cursor: 'pointer' }} onClick={() => openCoatingQtyModal(plan)} title={plan.usedFromTooltip || "Click to add Coating Completed Qty"}>
                  <div>{getCoatedQty(plan)}</div>
                  {Number(plan.coatingRejectedQty) > 0 && (
                    <div className="small text-muted">Rejected: {plan.coatingRejectedQty}</div>
                  )}
                  {(() => {
                    if (!Array.isArray(plan.usedFrom) || plan.usedFrom.length === 0) return null;
                    const splitLine = plan.usedFrom.map(u => `${u.label || u.companyName} ${u.qty}`).join(' · ');
                    return (
                      <div className="small text-muted text-wrap font-monospace mt-1" style={{ fontSize: '11px', lineHeight: '1.2' }} title={plan.usedFromTooltip}>
                        {splitLine}
                      </div>
                    );
                  })()}
                </td>
                <td className={`py-3 text-center fw-bold ${plan.balanceToMake <= 0 ? 'text-success' : 'text-danger'}`}>
                  {plan.balanceToMake !== null && plan.balanceToMake !== undefined ? Number(plan.balanceToMake) : '-'}
                  {plan.isClosed || plan.productionStatus === 'CLOSED' ? (
                    <span className="d-block mt-1 badge bg-secondary" style={{ fontSize: 10 }}>CLOSED</span>
                  ) : isPlanRowCompleted(plan) ? (
                    <span className="d-block mt-1 badge bg-success" style={{ fontSize: 10 }}>COMPLETED</span>
                  ) : null}
                </td>
                {isFirstInBottleVisualGroup && (
                  <td className="py-3 text-center align-middle" rowSpan={bottleVisualRowSpan}>
                    {plan.bottlePerBoxLines && (plan.bottlePerBoxLines.length > 1 || plan.bottleBreakdown?.some(line => !line.bottlePerBox)) ? (
                      plan.bottleBreakdown?.length > 0
                        ? plan.bottleBreakdown.map((line, idx) => (
                          <div key={idx} className="mb-1">
                            {line.bottlePerBox
                              ? <>
                                <div className="small fw-semibold">{line.bottlePerBox}</div>
                                <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({line.bottleName})</div>
                              </>
                              : <div className="small text-danger">Missing Bottle Per Box master ({line.bottleName})</div>}
                          </div>
                        ))
                        : plan.bottlePerBoxLines.map((line, idx) => (
                          <div key={idx} className="small text-nowrap fw-semibold">{line}</div>
                        ))
                    ) : (
                      plan.boxQty !== null && plan.boxQty !== undefined && plan.boxQty > 0
                        ? plan.boxQty
                        : (plan.bottleBreakdown?.[0]?.bottlePerBox || '-')
                    )}
                  </td>
                )}
                <td className="py-3 text-center">{plan.noOfBoxes ? plan.noOfBoxes : (plan.boxQty > 0 && plan.orderQty > 0 ? Math.ceil(plan.orderQty / plan.boxQty) : (plan.noOfBoxes ?? '-'))}</td>
                <td className="py-3 text-center">
                  {plan.bottleBreakdown && (plan.bottleBreakdown.length > 1 || plan.bottleBreakdown.some(line => !line.bottlePerBox)) ? (
                    <>
                      {plan.bottleBreakdown.map((line, idx) => (
                        <div key={idx} className="mb-1">
                          {line.readyBoxes === null
                            ? <div className="small text-danger">Missing Bottle Per Box master ({line.bottleName})</div>
                            : <>
                              <div className="small fw-semibold">{line.readyBoxes}</div>
                              {hasPositiveLooseQty(line.looseQty) && (
                                <div className="small text-muted">{formatLooseText(line.looseQty)}</div>
                              )}
                              <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({line.bottleName})</div>
                            </>}
                        </div>
                      ))}
                    </>
                  ) : (
                    <>
                      {plan.readyBoxes !== null && plan.readyBoxes !== undefined ? plan.readyBoxes : '—'}
                      {plan.showLooseQty && hasPositiveLooseQty(plan.looseQty) && (
                        <div className="small text-muted">{formatLooseText(plan.looseQty)}</div>
                      )}
                    </>
                  )}
                </td>
                <td className="py-3 text-center">{renderBottleQtyCell(plan.pendingBreakdown, plan.dispatchPendingQty)}</td>
                <td className="py-3 text-center">{renderBottleQtyCell(plan.soldBreakdown, plan.soldQty)}</td>
                <td className="py-3 text-center small text-muted">{plan.remarks || '-'}</td>
                <td className="py-3 text-center text-nowrap" style={{ minWidth: 220 }}>
                  <div className="d-flex align-items-center gap-2 justify-content-center">
                    <Link to={`/lacquer-plan/view/${plan._id}`} className="btn btn-outline-info border-0 rounded-3 shadow-none p-2" title="View">
                      <i className="bi bi-eye fs-4"></i>
                    </Link>
                    {(() => {
                      const currentBrandKey = (plan.brandId?._id || plan.brandId || plan.brandName || '').toString().trim().toLowerCase();
                      const currentProcess = String(plan.process || '').trim().toUpperCase();
                      const bottlePlans = contiguousPlanList.filter(p => {
                        const sameBlock = plan.importGroupId
                          ? p.importGroupId === plan.importGroupId
                          : (plan.blockKey ? p.blockKey === plan.blockKey : p._id === plan._id);
                        const sameBrand = ((p.brandId?._id || p.brandId || p.brandName || '').toString().trim().toLowerCase() === currentBrandKey);
                        const sameProcess = (String(p.process || '').trim().toUpperCase() === currentProcess);
                        return sameBlock && sameBrand && sameProcess;
                      });
                      const editUrl = `/lacquer-plan/edit/${bottlePlans.map(p => p._id).join(',')}`;
                      return (
                        <Link
                          to={editUrl}
                          state={{ groupVariantIds: bottlePlans.map(p => p.variantId?._id || p.variantId) }}
                          onClick={async (e) => {
                            const bName = (plan.plainBottle || plan.bottleName || '').trim();
                            if (!bName) return;
                            e.preventDefault();
                            if (plan.bottlePerBoxNotInMaster) {
                              const message = plan.bottleSpecNotInMaster
                                ? `"${bName}" is missing from the Bottle Per Box master and Bottle Specifications.`
                                : `"${bName}" exists in Bottle Specifications, but not in the Bottle Per Box master.`;
                              const result = await Swal.fire({
                                icon: 'warning',
                                title: 'Bottle Per Box entry required',
                                text: `${message} Add a Bottle Per Box configuration to continue.`,
                                showCancelButton: true,
                                confirmButtonText: '+ Add Plain Bottle',
                                cancelButtonText: 'Cancel',
                              });
                              if (result.isConfirmed) {
                                navigate('/bottle-per-box/add', {
                                  state: {
                                    prefillName: bName,
                                    returnTo: `${location.pathname}${location.search}`,
                                    returnState: { refreshPlanMaster: true },
                                  },
                                });
                              }
                              return;
                            }
                            navigate(editUrl, {
                              state: {
                                groupVariantIds: bottlePlans.map(p => p.variantId?._id || p.variantId),
                              },
                            });
                          }}
                          className="btn btn-outline-primary border-0 rounded-3 shadow-none p-2"
                          title="Edit Bottle Plan"
                        >
                          <i className="bi bi-pencil-square fs-4"></i>
                        </Link>
                      );
                    })()}
                    {ability && ability.can('send', 'lacquerplan') && (() => {
                      const actions = plan.readyActions;
                      if (!actions || !actions.visible) return null;

                      return (
                        <button
                          type="button"
                          onClick={() => handleSendToReadyToDispatch(plan)}
                          disabled={sendingPlanId === plan._id}
                          className="btn btn-outline-success border-0 rounded-3 shadow-none p-2"
                          title="Send to Ready To Dispatch"
                        >
                          <i className="bi bi-send fs-4"></i>
                        </button>
                      );
                    })()}
                    <button onClick={() => handleDelete(plan._id)} className="btn btn-outline-danger border-0 rounded-3 shadow-none p-2" title="Delete">
                      <i className="bi bi-trash fs-4"></i>
                    </button>
                  </div>
                </td>
              </tr>
            );
          }) : (
            <tr>
              <td colSpan={showDate ? "18" : "17"} className="text-center py-5 text-muted">No plans found</td>
            </tr>
          )}
        </tbody>
        <tfoot>
          {(() => {
            const totalOrderQty = contiguousPlanList.reduce((sum, p) => sum + (Number(p.orderQty) || 0), 0);
            const totalNoOfBoxes = contiguousPlanList.reduce((sum, p) => sum + (Number(p.noOfBoxes) || 0), 0);
            const totalReadyBoxes = contiguousPlanList.reduce((sum, p) => {
              if (Array.isArray(p.bottleBreakdown) && (p.bottleBreakdown.length > 1 || p.bottleBreakdown.some(line => !line.bottlePerBox))) {
                return sum + p.bottleBreakdown.reduce((bSum, line) => bSum + (Number(line.readyBoxes) || 0), 0);
              }
              return sum + (Number(p.readyBoxes) || 0);
            }, 0);
            const totalLooseQty = contiguousPlanList.reduce((sum, p) => {
              if (Array.isArray(p.bottleBreakdown) && (p.bottleBreakdown.length > 1 || p.bottleBreakdown.some(line => !line.bottlePerBox))) {
                return sum + p.bottleBreakdown.reduce((bSum, line) => bSum + (Number(line.looseQty) || 0), 0);
              }
              return sum + (p.showLooseQty && p.looseQty !== null && p.looseQty !== undefined ? (Number(p.looseQty) || 0) : 0);
            }, 0);
            const totalDispatchPending = contiguousPlanList.reduce((sum, p) => {
              if (p.soldQty !== null && p.soldQty !== undefined && Number(p.soldQty) > 0) {
                return sum + (Number(p.dispatchPendingQty) || 0);
              }
              return sum;
            }, 0);
            const totalSoldQty = contiguousPlanList.reduce((sum, p) => {
              if (p.soldQty !== null && p.soldQty !== undefined && Number(p.soldQty) > 0) {
                return sum + (Number(p.soldQty) || 0);
              }
              return sum;
            }, 0);

            return (
              <tr style={{ background: '#f8f9fa', fontWeight: 'bold' }}>
                <td colSpan={showDate ? 8 : 7} className="text-end py-2 px-3 fw-bold">Total:</td>
                <td className="text-center py-2 fw-bold">
                  {totalOrderQty}
                </td>
                <td colSpan={3}></td>
                <td className="text-center py-2 fw-bold">
                  {totalNoOfBoxes}
                </td>
                <td className="text-center py-2 fw-bold">
                  <div>{totalReadyBoxes}</div>
                  {hasPositiveLooseQty(totalLooseQty) && (
                    <div className="small text-muted fw-normal" style={{ fontSize: '0.75rem' }}>{formatLooseText(totalLooseQty)}</div>
                  )}
                </td>
                <td className="text-center py-2 fw-bold">
                  {totalDispatchPending}
                </td>
                <td className="text-center py-2 fw-bold">
                  {totalSoldQty}
                </td>
                <td colSpan={2}></td>
              </tr>
            );
          })()}
        </tfoot>
      </table>
    );
  };

  return (
    <>
      <div
        className="page-content lacquer-plan-page lacquer-plan-list"
        style={isChildRoute ? { position: 'fixed', left: '-100000px', top: 0, width: '100%', visibility: 'hidden', pointerEvents: 'none' } : undefined}
      >
        <style>{`
        tr.bottle-group-divider > td {
          border-top: 2px solid #adb5bd !important;
        }
        .data-table th, .data-table td {
          border-right: 1px solid #dee2e6;
        }
        .data-table td:first-child, .data-table th:first-child {
          border-left: 1px solid #dee2e6;
        }
        
        /* Zoom-Aware Workspace */
        .zoomable-workspace {
          --z: var(--zoom-scale, 1);
          font-size: calc(14px * var(--z));
        }
        .zoomable-workspace table.data-table {
          min-width: calc(1800px * var(--z)) !important;
        }
        .zoomable-workspace th, .zoomable-workspace td {
          padding: calc(1rem * var(--z)) calc(0.5rem * var(--z)) !important;
        }
        .zoomable-workspace th {
          font-size: calc(15px * var(--z)) !important;
        }
        .zoomable-workspace h5 {
          font-size: calc(1.25rem * var(--z)) !important;
          padding: calc(1rem * var(--z)) 0 !important;
          letter-spacing: calc(2px * var(--z)) !important;
        }
        .zoomable-workspace .badge {
          font-size: calc(11px * var(--z)) !important;
          padding: calc(0.25rem * var(--z)) calc(0.5rem * var(--z)) !important;
        }
        .zoomable-workspace .variant-badge {
          font-size: calc(14px * var(--z)) !important;
          padding: calc(0.35rem * var(--z)) calc(0.65rem * var(--z)) !important;
          font-weight: 600 !important;
          white-space: nowrap !important;
        }
        .zoomable-workspace .shade-badge {
          font-size: calc(14px * var(--z)) !important;
          padding: calc(0.35rem * var(--z)) calc(0.65rem * var(--z)) !important;
          font-weight: 600 !important;
        }
        .zoomable-workspace .btn {
          font-size: calc(14px * var(--z)) !important;
          padding: calc(0.25rem * var(--z)) calc(0.5rem * var(--z)) !important;
        }
        .zoomable-workspace .btn i {
          font-size: calc(16px * var(--z)) !important;
        }
      `}</style>
        <div className="page-header d-flex align-items-center justify-content-between companies-page-header lacquer-plan-list-header">
          <div>
            <h1 className="page-title">Lacquer Plan</h1>
            <p className="page-subtitle">Manage and track your lacquer plans</p>
          </div>
          <div className="d-flex align-items-center gap-3 productions-page-actions lacquer-plan-list-actions">
            <button onClick={toggleLanguage} className="btn btn-outline-secondary shadow-sm px-3 py-2 rounded-3 fw-bold">
              {language === 'en' ? 'ગુજરાતી' : 'English'}
            </button>
            <button onClick={handleExport} disabled={exporting} className="btn btn-outline-primary shadow-sm px-4 py-2 rounded-3">
              {exporting ? (
                <><span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span> Exporting...</>
              ) : (
                <><i className="bi bi-file-earmark-excel-fill me-2" /> Export Excel</>
              )}
            </button>
            <button onClick={() => setShowImportModal(true)} className="btn btn-outline-success shadow-sm px-4 py-2 rounded-3">
              <i className="bi bi-file-earmark-excel-fill me-2" /> {labels.importExcel}
            </button>
            {(!fromDate && !toDate) && (
              <button
                onClick={handleImportPrevious}
                className="btn btn-outline-secondary shadow-sm px-3 py-2 rounded-3 fw-bold"
                disabled={importing}
                title="Import Previous Plan into selected date"
              >
                {importing ? (
                  <><span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span> Importing...</>
                ) : (
                  <><i className="bi bi-arrow-down-square me-2" /> Import Previous Plan</>
                )}
              </button>
            )}
            <Link to={`/lacquer-plan/add?date=${selectedDate}`} className="btn-accent shadow-sm px-4 py-2 rounded-3">
              <i className="bi bi-plus-lg me-2" /> {labels.addPlan}
            </Link>
          </div>
        </div>

        <div className="dash-card mb-4">
          <div className="dash-card-body p-3 border-bottom bg-white companies-dash-toolbar">
            <div className="row g-3 align-items-end productions-filters-panel">
              {/* Date Filter */}
              <div className="col-12 col-sm-6 col-md-4 col-lg-2">
                <label className="small text-muted fw-bold mb-1 d-block">{labels.date}</label>
                <input
                  type="date"
                  className="form-control form-control-sm border-light-subtle bg-light shadow-none w-100"
                  value={selectedDate}
                  onChange={(e) => {
                    setSelectedDate(e.target.value);
                    setFromDate('');
                    setToDate('');
                  }}
                  style={{ borderRadius: 10, height: 38 }}
                />
              </div>

              {/* From Date Filter */}
              <div className="col-12 col-sm-6 col-md-4 col-lg-2">
                <label className="small text-muted fw-bold mb-1 d-block">{labels.fromDate}</label>
                <input
                  type="date"
                  className="form-control form-control-sm border-light-subtle bg-light shadow-none w-100"
                  value={fromDate}
                  onChange={(e) => {
                    setFromDate(e.target.value);
                    setSelectedDate('');
                  }}
                  style={{ borderRadius: 10, height: 38 }}
                />
              </div>

              {/* To Date Filter */}
              <div className="col-12 col-sm-6 col-md-4 col-lg-2">
                <label className="small text-muted fw-bold mb-1 d-block">{labels.toDate}</label>
                <input
                  type="date"
                  className="form-control form-control-sm border-light-subtle bg-light shadow-none w-100"
                  value={toDate}
                  onChange={(e) => {
                    setToDate(e.target.value);
                    setSelectedDate('');
                  }}
                  style={{ borderRadius: 10, height: 38 }}
                />
              </div>

              {/* Company Filter */}
              <div className="col-12 col-sm-6 col-md-4 col-lg-2">
                <label className="small text-muted fw-bold mb-1 d-block">{labels.company}</label>
                <Select
                  options={[{ value: '', label: 'All Companies' }, ...(companies || []).map(c => ({ value: c._id, label: c.name })), { value: 'UNASSIGNED', label: 'UNASSIGNED' }]}
                  value={selectedCompanyId ? (selectedCompanyId === 'UNASSIGNED' ? { value: 'UNASSIGNED', label: 'UNASSIGNED' } : { value: selectedCompanyId, label: companies?.find(c => c._id === selectedCompanyId)?.name || 'Unknown' }) : { value: '', label: 'All Companies' }}
                  onChange={(option) => handleCompanyChange(option.value)}
                  classNamePrefix="react-select"
                  menuPortalTarget={document.body}
                  menuPosition="fixed"
                  styles={{ menuPortal: base => ({ ...base, zIndex: 9999 }) }}
                />
              </div>

              {/* Plain Bottle Filter */}
              <div className="col-12 col-sm-6 col-md-4 col-lg-2">
                <label className="small text-muted fw-bold mb-1 d-block">{labels.plainBottle || 'Plain Bottle'}</label>
                <Select
                  options={plainBottleOptions}
                  value={plainBottleOptions.find(opt => opt.value === selectedPlainBottle) || { value: '', label: 'All Plain Bottles' }}
                  onChange={(option) => setSelectedPlainBottle(option?.value || '')}
                  classNamePrefix="react-select"
                  menuPortalTarget={document.body}
                  menuPosition="fixed"
                  styles={{ menuPortal: base => ({ ...base, zIndex: 9999 }) }}
                />
              </div>

              {/* Brand Filter */}
              <div className="col-12 col-sm-6 col-md-4 col-lg-2">
                <label className="small text-muted fw-bold mb-1 d-block">Brand</label>
                <Select
                  options={brandOptions}
                  value={selectedBrandId ? { value: selectedBrandId, label: brands?.find(b => b._id === selectedBrandId)?.name || 'Unknown' } : { value: '', label: 'All Brands' }}
                  onChange={(option) => setSelectedBrandId(option.value)}
                  classNamePrefix="react-select"
                  menuPortalTarget={document.body}
                  menuPosition="fixed"
                  styles={{ menuPortal: base => ({ ...base, zIndex: 9999 }) }}
                />
              </div>

              {/* Search */}
              <div className="col-12 col-sm-6 col-md-4 col-lg-2">
                <label className="small text-muted fw-bold mb-1 d-block">Search</label>
                <div className="search-input-wrapper position-relative">
                  <i className="bi bi-search text-muted position-absolute top-50 start-0 translate-middle-y ms-3" style={{ pointerEvents: 'none' }} />
                  <input
                    type="text"
                    className="form-control form-control-sm border-light-subtle bg-light ps-5 shadow-none w-100"
                    placeholder="Search bottle name..."
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    style={{ borderRadius: 10, height: 38 }}
                  />
                </div>
              </div>

              {/* Buttons */}
              <div className="col-12 col-sm-6 col-md-4 col-lg-2">
                <button
                  onClick={handleReset}
                  type="button"
                  className="btn btn-sm btn-light border-light-subtle w-100"
                  style={{ borderRadius: 10, fontWeight: 600, height: 38 }}
                >
                  Reset Filters
                </button>
              </div>
              {/* Zoom Control */}
              <div className="col-12 col-md-auto ms-md-auto d-flex align-items-end justify-content-end mt-3 mt-md-0 lacquer-plan-zoom-control-wrapper">
                <ZoomControl value={zoom} onChange={setZoom} />
              </div>
            </div>
          </div>

          <div className="p-0 position-relative">
            {infiniteScroll.isRefreshing && infiniteScroll.items.length > 0 && (
              <div className="progress" style={{ height: '3px', borderRadius: 0, position: 'sticky', top: 0, zIndex: 20 }}>
                <div className="progress-bar progress-bar-striped progress-bar-animated bg-primary" style={{ width: '100%' }} />
              </div>
            )}
            {/* Data Rendering */}
            {infiniteScroll.status === 'loadingFirst' && infiniteScroll.items.length === 0 ? (
              <div className="lacquer-plan-loading-first">
                <div className="progress" style={{ height: '3px', borderRadius: 0 }}>
                  <div className="progress-bar progress-bar-striped progress-bar-animated bg-primary" style={{ width: '100%' }} />
                </div>
                <div className="p-3">
                  {[...Array(6)].map((_, idx) => (
                    <div key={idx} className="placeholder-glow d-flex gap-3 py-2 border-bottom">
                      <span className="placeholder col-1 rounded" style={{ height: '18px' }} />
                      <span className="placeholder col-2 rounded" style={{ height: '18px' }} />
                      <span className="placeholder col-2 rounded" style={{ height: '18px' }} />
                      <span className="placeholder col-3 rounded" style={{ height: '18px' }} />
                      <span className="placeholder col-2 rounded" style={{ height: '18px' }} />
                      <span className="placeholder col-1 rounded" style={{ height: '18px' }} />
                    </div>
                  ))}
                </div>
              </div>
            ) : infiniteScroll.status === 'error' ? (
              <div className="text-center py-5 lacquer-plan-error-state" style={{ minHeight: '400px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                <div className="bg-danger bg-opacity-10 rounded-circle d-flex align-items-center justify-content-center mb-4" style={{ width: '80px', height: '80px' }}>
                  <i className="bi bi-exclamation-triangle text-danger" style={{ fontSize: '2rem' }}></i>
                </div>
                <h4 className="text-dark fw-bold mb-2">Error Loading Plans</h4>
                <p className="text-muted mb-3">{infiniteScroll.error || 'An error occurred while loading lacquer plans'}</p>
                <button onClick={() => infiniteScroll.retryLoad()} className="btn btn-danger py-2 px-4" style={{ borderRadius: '8px' }}>
                  <i className="bi bi-arrow-clockwise me-2"></i> Retry
                </button>
              </div>
            ) : (!infiniteScroll.items || infiniteScroll.items.length === 0) ? (
              <div className="text-center py-5 lacquer-plan-empty-state" style={{ minHeight: '400px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
                <div className="bg-light rounded-circle d-flex align-items-center justify-content-center mb-4" style={{ width: '80px', height: '80px' }}>
                  <i className="bi bi-calendar-x text-muted" style={{ fontSize: '2rem' }}></i>
                </div>
                <h4 className="text-dark fw-bold mb-2">No Lacquer Plan Found for This Date</h4>
                <p className="text-muted mb-3">No lacquer plans found for the selected filters</p>

                <div className="d-flex gap-3 align-items-center justify-content-center lacquer-plan-empty-actions">
                  <div className="lacquer-plan-empty-action">
                    <Link to={`/lacquer-plan/add?date=${selectedDate}`} className="btn btn-accent py-2 w-100 d-flex align-items-center justify-content-center" style={{ borderRadius: '8px', whiteSpace: 'nowrap' }}>
                      <i className="bi bi-plus-circle me-2"></i> Create New Plan
                    </Link>
                  </div>
                  {(!fromDate && !toDate) && (
                    <div className="lacquer-plan-empty-action">
                      <button
                        onClick={handleImportPrevious}
                        className="btn btn-outline-secondary py-2 w-100 d-flex align-items-center justify-content-center"
                        style={{ borderRadius: '8px', whiteSpace: 'nowrap' }}
                        disabled={importing}
                      >
                        {importing ? (
                          <><span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span> Importing...</>
                        ) : (
                          <><i className="bi bi-arrow-down-square me-2"></i> Import Previous Plan</>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <DoubleScrollContainer>
                <div className="zoomable-workspace" style={{ '--zoom-scale': zoom / 100 }}>
                  {renderGroupedTables(infiniteScroll.items, !!(fromDate || toDate))}
                  {/* Sentinel for infinite scroll - mounted after first page loads */}
                  <div ref={infiniteScroll.sentinelRef} style={{ height: '600px' }} className="lacquer-plan-sentinel" />
                </div>
              </DoubleScrollContainer>
            )}
            {/* Loading more indicator */}
            {infiniteScroll.status === 'loadingMore' && (
              <div className="text-center py-4 border-top lacquer-plan-loading-more">
                <div className="spinner-border spinner-border-sm text-primary" role="status">
                  <span className="visually-hidden">Loading more...</span>
                </div>
                <div className="text-muted small mt-2">Loading more lacquer plans...</div>
              </div>
            )}
            {/* End of records indicator */}
            {infiniteScroll.status !== 'loadingFirst' && !infiniteScroll.hasMore && infiniteScroll.items.length > 0 && (
              <div className="text-center py-4 border-top text-muted small lacquer-plan-no-more">
                No more records
              </div>
            )}
          </div>
        </div>

        {showImportModal && (
          <Suspense fallback={null}>
            <ImportExcelModal
              show={showImportModal}
              onClose={() => setShowImportModal(false)}
              onImportComplete={() => fetchPlans()}
            />
          </Suspense>
        )}

        {selectedPlan && (
          <>
            <OrderQtyModal
              show={showOrderQtyModal}
              plan={selectedPlan}
              onClose={() => {
                setShowOrderQtyModal(false);
                setSelectedPlan(null);
              }}
              onSave={() => {
                setShowOrderQtyModal(false);
                setSelectedPlan(null);
                handleModalSave();
              }}
            />

            <CoatingQtyModal
              key={selectedPlan._id}
              show={showCoatingQtyModal}
              plan={selectedPlan}
              onClose={() => {
                setShowCoatingQtyModal(false);
                setSelectedPlan(null);
              }}
              onSave={() => {
                setShowCoatingQtyModal(false);
                setSelectedPlan(null);
                handleModalSave();
              }}
            />
          </>
        )}
      </div>
      {outlet}
    </>
  );
}
