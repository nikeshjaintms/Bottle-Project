import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, lazy, Suspense } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { Link, useParams, useNavigate, useSearchParams, useOutlet, useLocation } from 'react-router-dom';
import { fetchPrintingPlans, deletePrintingPlan } from '../../redux/slices/printingPlanSlice';
import { fetchCompanies } from '../../redux/slices/companySlice';
import { fetchBrands } from '../../redux/slices/brandSlice';
import { fetchBottlePerBoxes } from '../../redux/slices/bottlePerBoxSlice';
import { useAbility } from '@casl/react';
import { AbilityContext } from '../../context/AbilityContext';
import API from '../../services/api';
import Swal from 'sweetalert2';
import Select from 'react-select';
const ImportExcelModal = lazy(() => import('./ImportExcelModal'));
import { usePrintingPlanLanguage } from '../../hooks/usePrintingPlanLanguage';
import {
  usePrintingPlanInfiniteScroll,
  getSavedPrintingListState,
  savePrintingListState,
  clearSavedPrintingListState
} from '../../hooks/usePrintingPlanInfiniteScroll';
import { sortPrintingPlans } from '../../utils/printingPlanSort';
import { buildMultipleContiguousGroups } from '../../utils/tableGrouping';
import ZoomControl from '../../components/ZoomControl';
import { PrintingOrderQtyModal, PrintingReadyQtyModal } from '../../components/PrintingQuantityModals';
import { getBalanceToMake, hasPositiveLooseQty, formatLooseText } from '../../utils/planQuantityUtils';

const getReadyRejectionQty = (plan) => {
  const summarizedQty = Number(plan.readyRejectionQty) || 0;
  const historyQty = (Array.isArray(plan.qtyEntries) ? plan.qtyEntries : [])
    .filter(entry => !entry.isDeleted && (entry.subType === 'ready' || entry.subType === 'carried'))
    .reduce((total, entry) => total + (Number(entry.rejectionQty) || 0), 0);

  return Math.max(summarizedQty, historyQty);
};

const DoubleScrollContainer = ({ children, onScrollNearBottom }) => {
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
    if (onScrollNearBottom && bottomScrollRef.current) {
      const { scrollTop, scrollHeight, clientHeight } = bottomScrollRef.current;
      if (scrollTop + clientHeight >= scrollHeight - 300) {
        onScrollNearBottom();
      }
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
    <div className="printing-plan-double-scroll">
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
        style={{ overflowX: 'auto', overflowY: 'auto', maxHeight: 'calc(100vh - 240px)' }}
        className="companies-list-desktop printing-plan-main-scroll"
      >
        <div ref={contentRef} style={{ display: 'inline-block', minWidth: '100%' }}>
          {children}
        </div>
      </div>
    </div>
  );
};

export default function PrintingPlan() {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const outlet = useOutlet();
  const location = useLocation();
  const isChildRoute = /\/printing-plan\/(add|edit|view)(\/|$)/i.test(location.pathname);
  const [searchParams] = useSearchParams();
  const urlDate = searchParams.get('date');
  const ability = useAbility(AbilityContext);
  const { plans, loading } = useSelector((state) => state.printingPlans);
  const { companies } = useSelector((state) => state.companies || { companies: [] });
  const { brands } = useSelector((state) => state.brands || { brands: [] });
  const { items: bottlePerBoxes = [] } = useSelector((state) => state.bottlePerBox || { items: [] });
  const { labels, language, toggleLanguage } = usePrintingPlanLanguage();

  const getTodayStr = () => {
    const d = new Date();
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  };
  const initialSavedRef = useRef(undefined);
  if (initialSavedRef.current === undefined) {
    const rawSaved = getSavedPrintingListState();
    initialSavedRef.current = (!urlDate || (rawSaved && rawSaved.selectedDate === urlDate)) ? rawSaved : null;
  }
  const savedState = initialSavedRef.current;
  const [selectedDate, setSelectedDate] = useState(urlDate || savedState?.selectedDate || getTodayStr());

  useEffect(() => {
    if (urlDate) {
      setSelectedDate(urlDate);
    }
  }, [urlDate]);

  const [showImportModal, setShowImportModal] = useState(false);
  const [quantityModal, setQuantityModal] = useState({ type: null, plan: null });

  const [fromDate, setFromDate] = useState(savedState?.fromDate || '');
  const [toDate, setToDate] = useState(savedState?.toDate || '');
  const [search, setSearch] = useState(savedState?.search || '');
  const [selectedCompanyId, setSelectedCompanyId] = useState(savedState?.selectedCompanyId || '');
  const [selectedPlainBottle, setSelectedPlainBottle] = useState('');
  const [dateCompanies, setDateCompanies] = useState([]);
  const [dateCompaniesLoaded, setDateCompaniesLoaded] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setDateCompaniesLoaded(false);
    const params = {
      date: (!fromDate && !toDate) ? selectedDate : '',
      fromDate,
      toDate
    };
    API.get('/printing-plan/companies', { params, signal: controller.signal })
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
        setSelectedCompanyId('');
    setSelectedPlainBottle('');
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setDateCompaniesLoaded(true);
        }
      });
    return () => controller.abort();
  }, [selectedDate, fromDate, toDate]);
  const [selectedBrandId, setSelectedBrandId] = useState(savedState?.selectedBrandId || '');

  const [importing, setImporting] = useState(false);
  const [sendingPlanId, setSendingPlanId] = useState(null);
  const [zoom, setZoom] = useState(() => (savedState?.zoom ? savedState.zoom : 100));

  // Initialize infinite scroll hook with current filters
  const infiniteScroll = usePrintingPlanInfiniteScroll({
    selectedDate: (!fromDate && !toDate) ? selectedDate : '',
    fromDate,
    toDate,
    search,
    selectedCompanyId,
    brandId: selectedBrandId,
    plainBottle: selectedPlainBottle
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
      if (target && target.classList && target.classList.contains('printing-plan-main-scroll')) {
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
      const el = document.querySelector('.printing-plan-main-scroll');
      savePrintingListState({
        ...latestStateRef.current,
        scrollX: latestScrollRef.current.scrollX,
        scrollY: latestScrollRef.current.scrollY,
        tableScrollLeft: el && !isChildRouteRef.current ? el.scrollLeft : latestScrollRef.current.tableScrollLeft,
        tableScrollTop: el && !isChildRouteRef.current ? el.scrollTop : latestScrollRef.current.tableScrollTop
      });
    };
  }, []);

  const fetchPlans = () => {
    infiniteScroll.refreshInBackground(Math.max(infiniteScroll.items.length, 10));
  };

  const openQuantityModal = (type, plan) => setQuantityModal({ type, plan });

  useEffect(() => {
    dispatch(fetchCompanies({ pagination: 'false' }));
    dispatch(fetchBrands({ pagination: 'false' }));
    dispatch(fetchBottlePerBoxes({ pagination: 'false' }));
  }, [dispatch]);

  const isFirstMount = useRef(true);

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

  useEffect(() => {
    if (!dateCompaniesLoaded) return;

    if (isFirstMount.current) {
      isFirstMount.current = false;
      if (isChildRoute) return;
      if (location.state?.refreshPlanMaster) {
        hasLoadedOnceRef.current = true;
        lastLoadedAtRef.current = Date.now();
        infiniteScroll.refreshInBackground(Math.max(infiniteScroll.items.length, 10));
        clearSavedPrintingListState();
        navigate(`${location.pathname}${location.search}`, { replace: true, state: null });
        return;
      }
      if (savedState && Array.isArray(savedState.items) && savedState.items.length > 0) {
        hasLoadedOnceRef.current = true;
        const restoreScroll = () => {
          const el = document.querySelector('.printing-plan-main-scroll');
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
      } else {
        hasLoadedOnceRef.current = true;
        lastLoadedAtRef.current = Date.now();
        infiniteScroll.resetAndLoad();
      }
      return;
    }
    const delayDebounceFn = setTimeout(() => {
      clearSavedPrintingListState();
      window.scrollTo(0, 0);
      const el = document.querySelector('.printing-plan-main-scroll');
      if (el) { el.scrollLeft = 0; el.scrollTop = 0; }
      lastLoadedAtRef.current = Date.now();
      infiniteScroll.resetAndLoad();
    }, 400);
    return () => clearTimeout(delayDebounceFn);
  }, [selectedDate, fromDate, toDate, search, selectedCompanyId, dateCompaniesLoaded]);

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
        const el = document.querySelector('.printing-plan-main-scroll');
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
      lastLoadedAtRef.current = Date.now();
      infiniteScroll.refreshInBackground(Math.max(infiniteScroll.items.length, 10))
        .then(() => requestAnimationFrame(restoreScroll));
    }
  }, [isChildRoute]);

  useEffect(() => {
    if (isChildRoute) return undefined;

    const refreshIfChanged = () => {
      infiniteScroll.checkAndRefreshLight(
        lastLoadedAtRef.current,
        Math.max(latestStateRef.current.items.length, 10)
      ).then((result) => {
        if (result?.serverTime) lastLoadedAtRef.current = result.serverTime;
      });
    };

    window.addEventListener('focus', refreshIfChanged);
    return () => window.removeEventListener('focus', refreshIfChanged);
  }, [isChildRoute, infiniteScroll.checkAndRefreshLight]);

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

  const displayedItems = useMemo(() => {
    if (!selectedPlainBottle) return infiniteScroll.items || [];
    return (infiniteScroll.items || []).filter((plan) => (plan.plainBottle || plan.bottleName || '').trim() === selectedPlainBottle);
  }, [infiniteScroll.items, selectedPlainBottle]);

  const handleReset = () => {
    clearSavedPrintingListState();
    const todayStr = getTodayStr();

    setSelectedDate(todayStr);
    setFromDate('');
    setToDate('');
    setSearch('');
    setSelectedCompanyId('');
    setSelectedPlainBottle('');
    setSelectedBrandId('');
  };

  const handleDelete = (id) => {
    Swal.fire({
      title: 'Are you sure?',
      text: 'Do you really want to delete this plan?',
      icon: 'warning',
      showCancelButton: true,
      confirmButtonColor: '#e91e63',
      confirmButtonText: 'Yes, delete it!'
    }).then(async (result) => {
      if (!result.isConfirmed) return;

      try {
        const action = await dispatch(deletePrintingPlan(id));
        if (!deletePrintingPlan.fulfilled.match(action)) {
          const msg = action.payload || 'Failed to delete plan';
          Swal.fire('Delete failed', msg, 'error');
          return;
        }

        infiniteScroll.removeItem(id);
        infiniteScroll.refreshInBackground(Math.max(infiniteScroll.items.length - 1, 10));
        Swal.fire('Deleted!', 'Plan has been deleted.', 'success');
      } catch (error) {
        Swal.fire('Delete failed', error?.message || 'Failed to delete plan', 'error');
      }
    });
  };

  const handleSendToReadyToDispatch = async (plan) => {
    if (!ability.can('send', 'printingplan')) return;
    if (sendingPlanId) return;

    try {
      const printed = Number(plan.producedQty ?? plan.printedQty ?? 0);
      const alreadySent = Number(plan.sentToReadyQty || 0);
      const sendQty = Math.max(0, printed - alreadySent);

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

      const rowLabel = `${plan.plainBottle || plan.plainBottleName || plan.bottleName || '-'}${plan.printingToBeDone ? ' - ' + plan.printingToBeDone : ''}${plan.coatingShade ? ' (' + plan.coatingShade + ')' : ''}`;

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
        source: 'printing',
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
        title: 'Import Previous Plan?',
        html: `
          <p class="mb-3 text-muted">Select the date you want to import the Printing Plan from.</p>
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
      let response = await API.post('/printing-plan/import-previous', { targetDate: selectedDate, sourceDate, ...importScope });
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
        response = await API.post('/printing-plan/import-previous', {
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
          const choice = await Swal.fire({
            title: 'Previous Plan Modified',
            html: `
              <p class="text-muted mb-2">Plans from <strong>${effectiveSourceDateLabel}</strong> will be imported.</p>
              <p class="text-muted mb-2">The source plan has <strong>${response.data.editedCount}</strong> entry(s) that were manually edited after import.</p>
              <p class="mb-0 fw-bold">How would you like to carry forward this plan?</p>
            `,
            icon: 'warning',
            showCancelButton: true,
            showDenyButton: true,
            confirmButtonText: 'Import with changes',
            confirmButtonColor: '#3085d6',
            denyButtonText: 'Import without changes',
            denyButtonColor: '#10b981',
            cancelButtonText: 'Cancel'
          });

          if (!choice.isConfirmed && !choice.isDenied) {
            return;
          }

          const importMode = choice.isConfirmed ? 'with_changes' : 'without_changes';
          setImporting(true);
          const finalRes = await API.post('/printing-plan/import-previous', {
            targetDate: selectedDate,
            sourceDate: effectiveSourceDate,
            importMode,
            ...importScope
          });

          if (finalRes.data.success) {
            fetchPlans();
            Swal.fire(
              'Imported!',
              `Plans from ${finalRes.data.sourceDateLabel || effectiveSourceDateLabel} imported ${importMode === 'with_changes' ? 'with edited changes' : 'with original values'}.`,
              'success'
            );
          }
        } else {
          fetchPlans();
          Swal.fire('Imported!', `Plans from ${effectiveSourceDateLabel} imported successfully.`, 'success');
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
      const res = await API.get('/printing-plan', { params, signal: controller.signal });
      const allPlans = res.data?.data || [];
      if (allPlans.length === 0) {
        Swal.fire('No Data', 'There is no data to export for the selected filters.', 'info');
        return;
      }
      const { downloadPrintingPlanExcel } = await import('../../utils/printingPlanExport');
      await downloadPrintingPlanExcel({
        plans: allPlans,
        date: (!fromDate && !toDate) ? selectedDate : '',
        fromDate,
        toDate,
        companies
      });
    } catch (err) {
      if (err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED') return;
      console.error(err);
      Swal.fire('Export Failed', err.message || 'An error occurred while generating the export.', 'error');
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

    // Sort plans by bottle size and other criteria
    const sortedPlanList = [...planList].sort(sortPrintingPlans);

    const groupedByCompany = {};
    sortedPlanList.forEach(plan => {
      const compId = (plan.canonicalCompanyId || plan.companyId?._id || plan.companyId || plan.brandId?.companyId?._id || plan.brandId?.company?._id || plan.company?._id || 'UNASSIGNED').toString();
      const compName = plan.companyName || plan.companyId?.name || plan.company?.name || plan.brandId?.companyId?.name || plan.brandId?.company?.name || (compId === 'UNASSIGNED' ? 'UNASSIGNED' : 'Unassigned');
      if (!groupedByCompany[compId]) {
        groupedByCompany[compId] = { id: compId, name: compId === 'UNASSIGNED' ? 'UNASSIGNED' : (compName || 'Unassigned'), plans: [] };
      }
      groupedByCompany[compId].plans.push(plan);
    });

    const sortedCompIds = Object.keys(groupedByCompany).sort((a, b) =>
      groupedByCompany[a].name.localeCompare(groupedByCompany[b].name, undefined, { numeric: true, sensitivity: 'base' })
    );

    let currentSrNo = 0;
    return sortedCompIds.map(compId => {
      const groupData = groupedByCompany[compId];
      const startSrNo = currentSrNo;
      currentSrNo += groupData.plans.length;
      return (
        <div key={groupData.id} className="mb-4">
          <h5 className="text-center py-3 bg-light border-top border-bottom text-uppercase fw-bold text-dark tracking-wide mb-0" style={{ letterSpacing: '2px' }}>
            {groupData.name}
          </h5>
          {renderDailyTable(groupData.plans, showDate, startSrNo)}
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

    const isShreno = planList.length > 0 && (planList[0].companyName || planList[0].companyId?.name || planList[0].company?.name || '').toUpperCase().includes('SHRENO');

    const getBoundary = (r) => `${r.canonicalCompanyId || r.companyId?._id || r.companyId || r.companyName || r.company || 'UNASSIGNED'}_${r.planDate}`;

    // Use a stable ID for non-grouped SHRENO columns instead of Math.random()
    const getRowStableId = (r) => r._id || `temp-${r.excelRowNumber || r.srNo || Math.floor(Math.random() * 1000000)}`;

    const groupConfigs = [
      {
        idKey: '_cBottle', keySelector: r => {
          // Extract plain bottle name from plainBottleName (backend field), plainBottle, or BottleSpec lookup
          // This ensures PLAIN and colored rows of the same bottle get grouped together
          const plainName = (r.plainBottleName || r.plainBottle || r.bottleName || '').trim().toUpperCase();
          return `${getBoundary(r)}_${plainName}`;
        }
      },
      {
        idKey: '_cShade', keySelector: r => {
          const shade = (r.coatingShade || '').trim().toUpperCase();
          // Only group if shade is PLAIN, otherwise each row stands alone
          if (shade === 'PLAIN') {
            return `${getBoundary(r)}_${(r.plainBottle || r.bottleName || '').trim().toUpperCase()}_${shade}`;
          }
          return `nogroup_${getRowStableId(r)}`;
        }
      },
      { idKey: '_cPrinting', keySelector: r => isShreno ? `nogroup_${getRowStableId(r)}` : `${getBoundary(r)}_${(r.plainBottle || r.bottleName || '').trim().toUpperCase()}_${r.coatingShade}_${r.printingToBeDone}` },
      { idKey: '_cTextColor', keySelector: r => isShreno ? `nogroup_${getRowStableId(r)}` : `${getBoundary(r)}_${(r.plainBottle || r.bottleName || '').trim().toUpperCase()}_${r.coatingShade}_${r.printingToBeDone}_${r.textColor}` },
      {
        idKey: '_cStock', keySelector: r => {
          const shade = (r.coatingShade || '').trim().toUpperCase();
          const bName = (isShreno
            ? (r.plainBottleName || r.plainBottle || r.bottleName || '')
            : (r.plainBottle || r.bottleName || '')
          ).trim().toUpperCase();
          if (isShreno) return `${getBoundary(r)}_${bName}_${shade}`;
          if (shade !== 'PLAIN') return `nogroup_${getRowStableId(r)}`;
          return `${getBoundary(r)}_${bName}_${shade}`;
        }
      },
      { idKey: '_cBoxQty', keySelector: r => `${getBoundary(r)}_${(r.plainBottleName || r.plainBottle || r.bottleName || '').trim().toUpperCase()}` }
    ];

    const { contiguousList: contiguousPlanList, groupSpans } = buildMultipleContiguousGroups(planList, groupConfigs);

    const renderedSets = {
      _cBottle: new Set(),
      _cShade: new Set(),
      _cPrinting: new Set(),
      _cTextColor: new Set(),
      _cStock: new Set(),
      _cBoxQty: new Set()
    };

    const shrenoComponentHeaders = isShreno
      ? Array.from(new Set(contiguousPlanList.flatMap(plan => [
        ...(Array.isArray(plan.componentHeadersList) ? plan.componentHeadersList : []),
        ...(Array.isArray(plan.components) ? plan.components.map(component => component.itemType || component.componentType) : [])
      ]).filter(Boolean)))
      : [];

    const hasPrintingToBeDone = contiguousPlanList.some(p => p.printingToBeDone || p.variantId?.variantName || p.variantName);

    return (
      <table className="data-table" style={{ minWidth: '1800px', borderCollapse: 'separate', borderSpacing: 0 }}>
        <thead style={{ position: 'sticky', top: 0, zIndex: 10 }}>
          <tr style={{ background: 'linear-gradient(135deg, var(--accent), #8b5cf6)', color: 'white' }}>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.sr}</th>
            {showDate && <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.date}</th>}
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.bottleName}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white', minWidth: '150px' }}>{labels.coatingShade}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.brand}</th>
            {hasPrintingToBeDone && <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white', minWidth: '220px' }}>{labels.printingToBeDone}</th>}
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{isShreno && language === 'gu' ? 'ટાઈપ' : labels.textColor}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.plainColouredBottleStock}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.orderQty}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.readyPrintedQty}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.balanceToMake}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.bottlePerBox}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.noOfOrderBoxes}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.readyBoxes}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.balanceToBeDispatched}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.soldQty}</th>
            {shrenoComponentHeaders.map((comp, idx) => (
              <th key={`comp_th_${idx}`} className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{comp}</th>
            ))}
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.remarks}</th>
            <th className="py-3 text-uppercase fw-bolder text-center" style={{ width: 100, fontSize: '15px', backgroundColor: 'var(--accent)', color: 'white' }}>{labels.actions}</th>
          </tr>
        </thead>
        <tbody style={{ fontSize: '17px', fontWeight: 800 }}>
          {contiguousPlanList.length > 0 ? contiguousPlanList.map((plan, index) => {

            const readyRejectionQty = getReadyRejectionQty(plan);
            const renderGroupedTd = (colKey, content, className = "py-3 text-center align-middle") => {
              const groupId = plan[colKey];
              if (!groupId) return <td className={className}>{content}</td>;
              const isFirst = !renderedSets[colKey].has(groupId);
              if (isFirst) {
                renderedSets[colKey].add(groupId);
                const rSpan = groupSpans[colKey][groupId] || 1;
                return <td className={className} rowSpan={rSpan}>{content}</td>;
              }
              return null;
            };

            const isFirstInBottleBlock = index === 0 || contiguousPlanList[index - 1]._cBottle !== plan._cBottle;

            const rowClasses = [
              'align-middle',
              'transition-all',
              'hover-bg-light',
              isFirstInBottleBlock && index !== 0 ? 'bottle-group-divider' : '',
              (!renderedSets._cBottle.has(plan._cBottle)) ? 'border-top' : 'border-bottom'
            ].filter(Boolean).join(' ');

            const isBottleFirst = !renderedSets._cBottle.has(plan._cBottle);
            const isShadeFirst = !renderedSets._cShade.has(plan._cShade);
            const isPrintingFirst = !renderedSets._cPrinting.has(plan._cPrinting);
            const isTextFirst = !renderedSets._cTextColor.has(plan._cTextColor);

            return (
              <tr key={plan._id || index} className={rowClasses}>
                <td className="py-3 ps-4 text-start">
                  <span className="text-muted fw-bolder" style={{ fontSize: 16, fontWeight: 800 }}>{(startSrNo + index + 1).toString().padStart(2, '0')}</span>
                </td>
                {showDate && <td className="py-3 text-center">{new Date(plan.planDate).toLocaleDateString()}</td>}

                {renderGroupedTd('_cBottle', (
                  <>
                    {plan.plainBottleName || plan.plainBottle || plan.bottleName || '*'}
                    {plan.bottleNotInMaster && <> <span title="Not in master" className="text-danger fw-bold">*</span></>}
                  </>
                ), "py-3 text-center fw-bolder text-dark align-middle")}

                {renderGroupedTd('_cShade', plan.coatingShade ? (
                  <span className="badge bg-soft-warning text-warning-accent px-3 py-2 text-wrap shade-badge" style={{ fontSize: 18, fontWeight: 800, maxWidth: '300px', display: 'inline-block', whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: '1.3' }}>{plan.coatingShade}</span>
                ) : '-')}

                <td className="py-3 text-center text-accent fw-bolder align-middle" style={{ fontWeight: 800 }}>
                  {plan.displayBrandName || plan.brandId?.name || plan.brandName || '-'}
                </td>

                {hasPrintingToBeDone && (
                  <td className="py-3 text-center align-middle">
                    <span
                      className="badge bg-soft-primary text-primary px-3 py-2 text-wrap printing-badge"
                      style={{ fontSize: 18, fontWeight: 800, maxWidth: '340px', display: 'inline-block', whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: '1.3' }}
                      title={(plan.variantMatchedBy === 'fuzzy' || plan.variantMatchedByShade)
                        ? `Matched to ${plan.matchedVariantName || plan.resolvedVariantName || plan.printingToBeDone} (typed: ${plan.printingToBeDone || ''})`
                        : undefined}
                    >
                      {plan.resolvedVariantName || plan.printingToBeDone || plan.variantId?.variantName || plan.variantName || '-'}
                      {(plan.variantNotInMaster || plan.variantLinkedToDifferentBottle || plan.variantWrongCompanyOrBrand || plan.variantAmbiguous) && (
                        <> <span
                          title={plan.variantWrongCompanyOrBrand ? "Variant belongs to another company or brand" : plan.variantReason || (plan.variantLinkedToDifferentBottle ? "Variant is in the master but not linked to this bottle" : plan.variantAmbiguous ? "Variant name matches multiple master variants" : "Not in master")}
                          className="text-danger fw-bold"
                        >*</span></>
                      )}
                    </span>
                  </td>
                )}

                {renderGroupedTd('_cTextColor', (
                  <span className="badge bg-soft-secondary text-secondary px-3 py-1.5 text-wrap text-color-badge" style={{ fontSize: 16, fontWeight: 800, maxWidth: '220px', display: 'inline-block', whiteSpace: 'normal', wordBreak: 'break-word', lineHeight: '1.3' }}>{plan.textColor || '-'}</span>
                ))}

                {renderGroupedTd('_cStock', (() => {
                  const isPlain = (plan.coatingShade || '').trim().toUpperCase() === 'PLAIN';
                  const allocs = Array.isArray(plan.stockAllocation) ? plan.stockAllocation : [];
                  const suppliers = (companies || []).filter(c => c.isStockSupplier).map(c => c._id.toString());
                  const hasSupplier = allocs.some(a => suppliers.includes((a.companyId?._id || a.companyId)?.toString()));
                  const names = allocs.map(a => {
                    const cId = (a.companyId?._id || a.companyId)?.toString();
                    return a.companyName || a.companyId?.name || (companies || []).find(c => c._id === cId)?.name || 'Company';
                  });
                  const distinctNames = Array.from(new Set(names.filter(Boolean)));
                  const badgeText = plan.badgeText || (distinctNames.length > 0 ? distinctNames.join(' + ') : '');
                  const showBadge = isPlain && (plan.badgeText ? Boolean(plan.badgeText) : (distinctNames.length > 1 || hasSupplier || (distinctNames.length === 1 && allocs.length > 1)));
                  const tooltip = allocs.map(a => {
                    const cId = (a.companyId?._id || a.companyId)?.toString();
                    const n = a.companyName || a.companyId?.name || (companies || []).find(c => c._id === cId)?.name || 'Company';
                    const b = a.bottleName ? ` (${a.bottleName})` : '';
                    return `${n}${b}: ${a.qty || 0}`;
                  }).join(', ');

                  return (
                    <>
                      <div>
                        {plan.plainBottleStockDisplay ?? plan.plainBottleStock ?? ''}
                      </div>
                      {showBadge && badgeText && (
                        <span
                          className="badge bg-soft-info text-info border border-info border-opacity-25 px-1 py-0 mt-1 d-inline-block"
                          style={{ fontSize: '10px', cursor: 'help' }}
                          title={tooltip}
                        >
                          {badgeText}
                        </span>
                      )}
                      {plan.allocationShortfall && (
                        <div className="badge bg-danger text-white mt-1 d-block" style={{ fontSize: '10px' }} title={`Shortfall: ${plan.shortfallQty || ''}`}>
                          Shortfall: {plan.shortfallQty}
                        </div>
                      )}
                    </>
                  );
                })(), 'py-3 text-center align-middle')}

                <td
                  className="py-3 text-center fw-bold align-middle"
                  style={{ cursor: 'pointer' }}
                  onClick={() => openQuantityModal('order', plan)}
                  title={plan.plainStockWarning ? plan.plainStockWarning.tooltip : 'Click to add Order Qty'}
                >
                  {plan.orderQty !== null && plan.orderQty !== undefined ? plan.orderQty : '-'}
                </td>

                <td
                  className="py-3 text-center align-middle"
                  style={{ cursor: 'pointer' }}
                  onClick={() => openQuantityModal('ready', plan)}
                  title={(plan.coatingShade || '').trim().toUpperCase() === 'PLAIN' && plan.usedFromTooltip ? plan.usedFromTooltip : 'Click to add Ready (Printed) Qty'}
                >
                  <div>{plan.producedQty !== null && plan.producedQty !== undefined ? plan.producedQty : 0}</div>
                  {readyRejectionQty > 0 && (
                    <div className="small text-danger fw-semibold">Rejected: {readyRejectionQty}</div>
                  )}
                  {plan.completed && <span className="badge bg-success mt-1">Completed</span>}
                  {(plan.coatingShade || '').trim().toUpperCase() === 'PLAIN' && Array.isArray(plan.usedFrom) && plan.usedFrom.length > 0 && (
                    <div className="small text-muted text-wrap font-monospace mt-1" style={{ fontSize: '11px', lineHeight: '1.2' }} title={plan.usedFromTooltip}>
                      {plan.usedFrom.map(u => `${u.companyName} ${u.qty}`).join(' · ')}
                    </div>
                  )}
                </td>

                <td className={`py-3 text-center fw-bold align-middle ${plan.balanceToMake > 0 ? 'text-danger' : 'text-success'}`}>
                  {plan.balanceToMake !== null && plan.balanceToMake !== undefined ? Number(plan.balanceToMake) : '-'}
                </td>

                {renderGroupedTd('_cBoxQty', (
                  plan.bottlePerBoxLines
                    && (plan.bottlePerBoxLines.length > 1 || plan.bottleBreakdown?.some(line => !line.bottlePerBox)) ? (
                    plan.bottleBreakdown?.length > 0
                      ? plan.bottleBreakdown.map((line, idx) => (
                        <div key={idx} className="mb-1 text-center">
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
                    plan.boxQty !== null && plan.boxQty !== undefined && plan.boxQty > 0 ? plan.boxQty : (plan.bottleBreakdown?.[0]?.bottlePerBox || '-')
                  )
                ))}

                <td className="py-3 text-center align-middle">{plan.noOfBoxes ? plan.noOfBoxes : (plan.boxQty > 0 && plan.orderQty > 0 ? Math.ceil(plan.orderQty / plan.boxQty) : (plan.noOfBoxes ?? '-'))}</td>
                <td className="py-3 text-center align-middle">
                  {plan.bottleBreakdown
                    && (plan.bottleBreakdown.length > 1 || plan.bottleBreakdown.some(line => !line.bottlePerBox)) ? (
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
                <td className="py-3 text-center align-middle">{renderBottleQtyCell(plan.pendingBreakdown, plan.dispatchPendingQty !== undefined ? plan.dispatchPendingQty : plan.dispatchBalance)}</td>
                <td className="py-3 text-center align-middle">{renderBottleQtyCell(plan.soldBreakdown, plan.soldQty)}</td>

                {shrenoComponentHeaders.map((comp, idx) => {
                  const compData = plan.components?.find(c => (c.itemType || c.componentType) === comp);
                  return <td key={`comp_td_${idx}`} className="py-3 text-center align-middle fw-bold">{compData ? compData.quantity : '-'}</td>;
                })}

                <td className="py-3 text-center small text-muted align-middle">{plan.remarks || '-'}</td>

                <td className="py-3 text-center">
                  <div className="d-flex gap-2 justify-content-center">
                    <Link to={`/printing-plan/view/${plan._id}`} className="btn btn-outline-info border-0 rounded-3 shadow-none p-2" title="View">
                      <i className="bi bi-eye fs-4"></i>
                    </Link>
                    <>
                      <Link
                        to={`/printing-plan/edit/${(() => {
                          const curBottle = (plan.plainBottle || plan.bottleName || '').trim().toUpperCase();
                          const curBrand = (plan.brandId?._id || plan.brandId || plan.brandName || '').toString();
                          const matchingPlans = contiguousPlanList.filter(p => {
                            if (plan.importGroupId && p.importGroupId === plan.importGroupId) return true;
                            const pBottle = (p.plainBottle || p.bottleName || '').trim().toUpperCase();
                            const pBrand = (p.brandId?._id || p.brandId || p.brandName || '').toString();
                            return pBottle === curBottle && pBrand === curBrand;
                          });
                          return (matchingPlans.length > 0 ? matchingPlans : [plan]).map(p => p._id).join(',');
                        })()}`}
                        state={{
                          editGroup: (() => {
                            const curBottle = (plan.plainBottle || plan.bottleName || '').trim().toUpperCase();
                            const curBrand = (plan.brandId?._id || plan.brandId || plan.brandName || '').toString();
                            const matchingPlans = contiguousPlanList.filter(p => {
                              const pBottle = (p.plainBottle || p.bottleName || '').trim().toUpperCase();
                              const pBrand = (p.brandId?._id || p.brandId || p.brandName || '').toString();
                              return pBottle === curBottle && pBrand === curBrand;
                            });
                            return matchingPlans.length > 0 ? matchingPlans : [plan];
                          })()
                        }}
                        className="btn btn-outline-primary border-0 rounded-3 shadow-none p-2"
                        title="Edit Group"
                        onClick={async (e) => {
                          const bName = (plan.plainBottle || plan.bottleName || '').trim();
                          if (!bName) return;
                          e.preventDefault();
                          const curBottle = bName.toUpperCase();
                          const curBrand = (plan.brandId?._id || plan.brandId || plan.brandName || '').toString();
                          const matchingPlans = contiguousPlanList.filter(p => {
                            if (plan.importGroupId && p.importGroupId === plan.importGroupId) return true;
                            const pBottle = (p.plainBottle || p.bottleName || '').trim().toUpperCase();
                            const pBrand = (p.brandId?._id || p.brandId || p.brandName || '').toString();
                            return pBottle === curBottle && pBrand === curBrand;
                          });
                          const groupList = matchingPlans.length > 0 ? matchingPlans : [plan];
                          const editUrl = `/printing-plan/edit/${groupList.map(p => p._id).join(',')}`;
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
                              editGroup: groupList,
                            },
                          });
                        }}
                      >
                        <i className="bi bi-pencil-square fs-4"></i>
                      </Link>
                      {ability && ability.can('send', 'printingplan') && Number(plan.producedQty || plan.printedQty || 0) > 0 && (
                        <button
                          type="button"
                          onClick={() => handleSendToReadyToDispatch(plan)}
                          disabled={sendingPlanId === plan._id}
                          className="btn btn-outline-success border-0 rounded-3 shadow-none p-2"
                          title="Send to Ready To Dispatch"
                        >
                          <i className="bi bi-send fs-4"></i>
                        </button>
                      )}
                      <button onClick={() => handleDelete(plan._id)} className="btn btn-outline-danger border-0 rounded-3 shadow-none p-2" title="Delete">
                        <i className="bi bi-trash fs-4"></i>
                      </button>
                    </>
                  </div>
                </td>
              </tr>
            );
          }) : (
            <tr>
              <td colSpan={showDate ? "20" : "19"} className="text-center py-5 text-muted">No plans found</td>
            </tr>
          )}

          {/* Loading spinner row */}
          {infiniteScroll.loading && (
            <tr>
              <td colSpan={showDate ? "20" : "19"} className="text-center py-4 text-muted">
                <div className="spinner-border spinner-border-sm text-primary me-2" role="status" />
                <span>Loading next page...</span>
              </td>
            </tr>
          )}

          {/* Error retry row */}
          {infiniteScroll.error && (
            <tr>
              <td colSpan={showDate ? "20" : "19"} className="text-center py-4">
                <div className="alert alert-danger mb-0 d-inline-block">
                  <strong>Error:</strong> {infiniteScroll.error}
                  <button
                    onClick={() => infiniteScroll.retryLoad()}
                    className="btn btn-sm btn-outline-danger ms-2"
                  >
                    <i className="bi bi-arrow-clockwise me-1" /> Retry
                  </button>
                </div>
              </td>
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
                const val = p.dispatchPendingQty !== undefined && p.dispatchPendingQty !== null ? p.dispatchPendingQty : p.dispatchBalance;
                return sum + (Number(val) || 0);
              }
              return sum;
            }, 0);
            const totalSoldQty = contiguousPlanList.reduce((sum, p) => {
              if (p.soldQty !== null && p.soldQty !== undefined && Number(p.soldQty) > 0) {
                return sum + (Number(p.soldQty) || 0);
              }
              return sum;
            }, 0);

            const beforeOrderQtyColSpan = 6 + (showDate ? 1 : 0) + (hasPrintingToBeDone ? 1 : 0);
            const afterSoldQtyColSpan = 2 + (shrenoComponentHeaders ? shrenoComponentHeaders.length : 0);

            return (
              <tr style={{ background: '#f8f9fa', fontWeight: 'bold' }}>
                <td colSpan={beforeOrderQtyColSpan} className="text-end py-2 px-3 fw-bold">Total:</td>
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
                <td colSpan={afterSoldQtyColSpan}></td>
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
        className="page-content printing-plan-page printing-plan-list"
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
        .zoomable-workspace .printing-badge,
        .zoomable-workspace .shade-badge,
        .zoomable-workspace .text-color-badge {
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
      <div className="page-header d-flex align-items-center justify-content-between companies-page-header printing-plan-list-header">
        <div>
          <h1 className="page-title mb-0">Printing Plan</h1>
          <p className="page-subtitle mb-0">Manage and track your printing plans</p>
        </div>
        <div className="d-flex align-items-center gap-3 productions-page-actions printing-plan-list-actions">
          <button onClick={toggleLanguage} className="btn btn-outline-secondary shadow-sm px-3 py-2 rounded-3 fw-bold">
            {language === 'en' ? 'ગુજરાતી' : 'English'}
          </button>
          {(!fromDate && !toDate && infiniteScroll.items && infiniteScroll.items.length > 0) && (
            <button
              onClick={handleImportPrevious}
              className="btn btn-outline-secondary shadow-sm px-3 py-2 rounded-3 fw-bold"
              disabled={importing}
            >
              {importing ? (
                <><span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span> Importing...</>
              ) : (
                <><i className="bi bi-clock-history me-2" /> {labels.importPreviousPlan || 'Import Previous Plan'}</>
              )}
            </button>
          )}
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
          <Link to={`/printing-plan/add?date=${selectedDate}`} className="btn-accent shadow-sm px-4 py-2 rounded-3">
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
              <label className="small text-muted fw-bold mb-1 d-block">{labels.company || 'Company'}</label>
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
              <label className="small text-muted fw-bold mb-1 d-block">{labels.search}</label>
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
            <div className="col-12 col-md-auto ms-md-auto d-flex align-items-end justify-content-end mt-3 mt-md-0 printing-plan-zoom-wrapper">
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
            <div className="printing-plan-loading-first">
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
            <div className="text-center py-5 printing-plan-error-state" style={{ minHeight: '400px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
              <div className="bg-danger bg-opacity-10 rounded-circle d-flex align-items-center justify-content-center mb-4" style={{ width: '80px', height: '80px' }}>
                <i className="bi bi-exclamation-triangle text-danger" style={{ fontSize: '2rem' }}></i>
              </div>
              <h4 className="text-dark fw-bold mb-2">Error Loading Plans</h4>
              <p className="text-muted mb-3">{infiniteScroll.error || 'An error occurred while loading the printing plans'}</p>
              <button onClick={() => infiniteScroll.retryLoad()} className="btn btn-danger py-2 px-4" style={{ borderRadius: '8px' }}>
                <i className="bi bi-arrow-clockwise me-2"></i> Retry
              </button>
            </div>
          ) : infiniteScroll.items.length === 0 ? (
            <div className="text-center py-5 printing-plan-empty-state" style={{ minHeight: '400px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center' }}>
              <div className="bg-light rounded-circle d-flex align-items-center justify-content-center mb-4" style={{ width: '80px', height: '80px' }}>
                <i className="bi bi-calendar-x text-muted" style={{ fontSize: '2rem' }}></i>
              </div>
              <h4 className="text-dark fw-bold mb-2">No Printing Plan Found</h4>
              <p className="text-muted mb-3">No printing plans found for the selected filters</p>

              <div className="d-flex gap-3 align-items-center justify-content-center printing-plan-empty-actions">
                <div className="printing-plan-empty-action">
                  <Link to={`/printing-plan/add?date=${selectedDate}`} className="btn btn-accent py-2 w-100 d-flex align-items-center justify-content-center" style={{ borderRadius: '8px', whiteSpace: 'nowrap' }}>
                    <i className="bi bi-plus-circle me-2"></i> Create New Plan
                  </Link>
                </div>
                {(!fromDate && !toDate) && (
                  <div className="printing-plan-empty-action">
                    <button
                      onClick={handleImportPrevious}
                      className="btn btn-outline-secondary py-2 w-100 d-flex align-items-center justify-content-center"
                      style={{ borderRadius: '8px', whiteSpace: 'nowrap' }}
                      disabled={importing}
                    >
                      {importing ? (
                        <><span className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span> Importing...</>
                      ) : (
                        <><i className="bi bi-clock-history me-2"></i> Import Previous Plan</>
                      )}
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <DoubleScrollContainer onScrollNearBottom={() => {
              if (infiniteScroll.hasMore && infiniteScroll.status !== 'loadingMore' && !infiniteScroll.error) {
                infiniteScroll.loadNextPage();
              }
            }}>
              <div className="zoomable-workspace" style={{ '--zoom-scale': zoom / 100 }}>
                {renderGroupedTables(displayedItems, !!(fromDate || toDate))}
                {/* Sentinel for infinite scroll - always rendered once list is loaded */}
                <div ref={infiniteScroll.sentinelRef} style={{ height: '20px' }} />
              </div>
            </DoubleScrollContainer>
          )}
          {/* Loading more indicator */}
          {infiniteScroll.status === 'loadingMore' && (
            <div className="text-center py-4 border-top">
              <div className="spinner-border spinner-border-sm text-primary" role="status">
                <span className="visually-hidden">Loading more...</span>
              </div>
            </div>
          )}
          {/* No more records indicator */}
          {infiniteScroll.items.length > 0 && !infiniteScroll.hasMore && (
            <div className="text-center py-4 text-muted border-top">
              <p className="mb-0"><small>No more records</small></p>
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
      {quantityModal.type === 'order' && (
        <PrintingOrderQtyModal
          show
          plan={quantityModal.plan}
          onClose={() => setQuantityModal({ type: null, plan: null })}
          onSave={fetchPlans}
        />
      )}
      {quantityModal.type === 'ready' && (
        <PrintingReadyQtyModal
          show
          plan={quantityModal.plan}
          onClose={() => setQuantityModal({ type: null, plan: null })}
          onSave={fetchPlans}
        />
      )}
      </div>
      {outlet}
    </>
  );
}
