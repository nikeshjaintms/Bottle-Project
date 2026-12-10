import { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate, useLocation, useParams } from 'react-router-dom';
import { fetchLacquerPlans } from '../../redux/slices/lacquerPlanSlice';
import { fetchBottleSpecs } from '../../redux/slices/bottleSpecSlice';
import { fetchBrands } from '../../redux/slices/brandSlice';
import { fetchVariants } from '../../redux/slices/variantSlice';
import { fetchBottlePerBoxes } from '../../redux/slices/bottlePerBoxSlice';
import { fetchCompanies } from '../../redux/slices/companySlice';
import { fetchPrintingTypes } from '../../redux/slices/printingTypeSlice';
import { fetchPrintingColors } from '../../redux/slices/printingColorSlice';
import Select from 'react-select';
import CreatableSelect from 'react-select/creatable';
import API from '../../services/api';
import Swal from 'sweetalert2';
import { useLacquerPlanLanguage } from '../../hooks/useLacquerPlanLanguage';
import { getBalanceToMake, getCoatedQty, isPlanRowCompleted } from '../../utils/lacquerPlanUtils';
import { hasPositiveLooseQty, formatLooseText } from '../../utils/planQuantityUtils';

// Pool key: (company, plain bottle id / canonical name), strictly NO brand and NO section in the key.
const getPoolKey = (companyId, bottleName, bottlePerBoxes = []) => {
  if (!companyId || !bottleName) return null;
  const bTrim = String(bottleName).trim().toUpperCase();
  const bp = (bottlePerBoxes || []).find(b => {
    if ((b.plainBottleName || b.bottleName || '').trim().toUpperCase() === bTrim) return true;
    const names = (Array.isArray(b.bottleNames) && b.bottleNames.length > 0)
      ? b.bottleNames
      : [b.bottleName || b.plainBottleName].filter(Boolean);
    return names.some(n => n.trim().toUpperCase() === bTrim);
  });
  const canonicalName = bp ? (bp.plainBottleName || bp.bottleName || bTrim).trim().toUpperCase() : bTrim;
  const cid = String(companyId?._id || companyId || '').trim();
  return `${cid}::${canonicalName}`;
};

const getCanonicalPlainBottleName = (bottleName, bottlePerBoxes = []) => {
  if (!bottleName) return '';
  const bTrim = String(bottleName).trim().toUpperCase();
  const bp = (bottlePerBoxes || []).find(b => {
    if ((b.plainBottleName || b.bottleName || '').trim().toUpperCase() === bTrim) return true;
    const names = (Array.isArray(b.bottleNames) && b.bottleNames.length > 0)
      ? b.bottleNames
      : [b.bottleName || b.plainBottleName].filter(Boolean);
    return names.some(n => n.trim().toUpperCase() === bTrim);
  });
  return bp ? (bp.plainBottleName || bp.bottleName || bTrim).trim().toUpperCase() : bTrim;
};

const getExpandedVariantSelectionKey = (companyId, brandId, bottleName) => [
  (companyId?._id || companyId || '').toString(),
  (brandId?._id || brandId || '').toString(),
  String(bottleName || '').trim().toUpperCase()
].join('::');

const getActiveLineKeys = (pk, poolData, row, poolLinesMap, poolSourcesMap, companies) => {
  if (poolLinesMap && poolLinesMap[pk] && poolLinesMap[pk].length > 0) {
    return poolLinesMap[pk];
  }
  const lines = poolData?.lines || [];
  if (lines.length === 0) {
    return (poolSourcesMap?.[pk] || row?.stockSources || [row?.companyId])
      .map(id => (id?._id || id)?.toString())
      .filter(id => (companies || []).some(c => (c._id || c)?.toString() === id));
  }
  const allAllocs = [
    ...(Array.isArray(row?.stockAllocation) ? row.stockAllocation : []),
    ...(Array.isArray(row?.carriedStockAllocation) ? row.carriedStockAllocation : [])
  ];
  if (allAllocs.length > 0) {
    const matched = lines.filter(l => allAllocs.some(a => {
      const aCid = (a.companyId?._id || a.companyId)?.toString();
      const aBid = (a.bottleId?._id || a.bottleId)?.toString();
      const aBName = (a.bottleName || '').trim().toLowerCase();
      const lBName = (l.bottleName || '').trim().toLowerCase();
      if (aCid && l.companyId && aCid !== l.companyId) return false;
      if (l.bottleId && aBid) return aBid === l.bottleId;
      if (lBName && aBName) return lBName === aBName;
      return true;
    })).map(l => l.key);
    if (matched.length > 0) return Array.from(new Set(matched));
  }
  if (Array.isArray(row?.bottleSplits) && row.bottleSplits.length > 0) {
    const matched = lines.filter(l => row.bottleSplits.some(s => {
      const sBid = (s.bottleId?._id || s.bottleId)?.toString();
      const sBName = (s.bottleName || '').trim().toLowerCase();
      const lBName = (l.bottleName || '').trim().toLowerCase();
      if (l.bottleId && sBid) return sBid === l.bottleId;
      if (lBName && sBName) return lBName === sBName;
      return false;
    })).map(l => l.key);
    if (matched.length > 0) return Array.from(new Set(matched));
  }
  if (Array.isArray(row?.stockSources) && row.stockSources.length > 0) {
    const sIds = row.stockSources.map(s => (s?._id || s)?.toString());
    const matched = lines.filter(l => sIds.includes(l.companyId) && (l.isDefault || !l.isConnected)).map(l => l.key);
    if (matched.length > 0) return matched;
  }
  const defaultKeys = lines.filter(l => l.isDefault).map(l => l.key);
  return defaultKeys.length > 0 ? defaultKeys : [lines[0].key];
};

const getLiveSourceAvailability = (poolData, rows, poolKey, sourceId, bottlePerBoxes, poolSourcesMap, excludeRowIndex = null) => {
  const sourceIdString = (sourceId?._id || sourceId)?.toString();
  const rowObj = (rows && excludeRowIndex !== null && rows[excludeRowIndex]) ? rows[excludeRowIndex] : null;
  const sourcesList = [
    ...(rowObj?.sources || []),
    ...(poolData?.sources || []),
    ...(poolData?.eligibleSuppliers || []),
    ...(poolData?.eligibleIncomingCompanies || [])
  ];
  const sourceData = sourcesList.find(source => (source.companyId?._id || source.companyId)?.toString() === sourceIdString);
  const baseAvailable = Number(sourceData?.available);
  if (Number.isFinite(baseAvailable)) return baseAvailable;
  return 0;
};

const createLineAllocation = (qty, lines) => {
  const primaryLine = lines.find(line => line.isDefault) || lines[0];
  const totalQty = Number(qty) || 0;
  return lines.map(line => ({
    companyId: line.companyId,
    companyName: line.companyName,
    bottleId: line.bottleId,
    bottleName: line.bottleName,
    bottlePerBox: line.bottlePerBox,
    qty: line === primaryLine ? totalQty : 0
  }));
};

const getStockLineKeys = row => (row?.stockAllocation || [])
  .map(allocation => {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString();
    return companyId && bottleId ? `${companyId}_${bottleId}` : '';
  })
  .filter(Boolean)
  .join(',');

const createSourceAllocation = (qty, sources, ownCompId) => {
  const sourceIds = Array.from(new Set((sources || [])
    .map(source => (source?._id || source)?.toString())
    .filter(Boolean)));
  const ownCompStr = (ownCompId?._id || ownCompId)?.toString();
  const primarySource = sourceIds.includes(ownCompStr) ? ownCompStr : sourceIds[0];
  const totalQty = Number(qty) || 0;
  return sourceIds.map(companyId => ({
    companyId,
    qty: companyId === primarySource ? totalQty : 0
  }));
};

export default function EditLacquerPlan() {
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const location = useLocation();

  const { bottleSpecs } = useSelector((state) => state.bottleSpecs);
  const { brands } = useSelector((state) => state.brands);
  const { variants } = useSelector((state) => state.variants);
  const { items: bottlePerBoxes } = useSelector((state) => state.bottlePerBox);
  const { companies } = useSelector((state) => state.companies);
  const { items: printingTypes = [] } = useSelector((state) => state.printingType || {});
  const { items: printingColors = [] } = useSelector((state) => state.printingColor || {});
  const { loading, error } = useSelector((state) => state.lacquerPlans);
  const { labels, language, toggleLanguage } = useLacquerPlanLanguage();

  const { id } = useParams();
  const { plans } = useSelector((state) => state.lacquerPlans || { plans: [] });
  const [deletedIds, setDeletedIds] = useState([]);
  const [groupPlanIds, setGroupPlanIds] = useState([]);
  const [isPlanLoading, setIsPlanLoading] = useState(true);
  const [resolverError, setResolverError] = useState('');

  const [planDate, setPlanDate] = useState('');
  const [openingStockMap, setOpeningStockMap] = useState({});
  const [poolSourcesMap, setPoolSourcesMap] = useState({});
  const [poolLinesMap, setPoolLinesMap] = useState({});
  const [openDropdownPk, setOpenDropdownPk] = useState(null);
  const [dropdownPos, setDropdownPos] = useState({ top: 0, left: 0, transform: 'none', maxHeight: '260px' });

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (!e.target.closest('.stock-from-dropdown') && !e.target.closest('.stock-from-popup')) {
        setOpenDropdownPk(null);
      }
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, []);

  const handleToggleLine = (pk, lineKey, checked) => {
    if (!pk) return;
    const [cid, bName] = pk.split('::');
    const poolData = openingStockMap[pk] || {};
    const lines = poolData.lines || [];
    const sampleRow = rows.find(r => getPoolKey(r.companyId, r.bottleName || r.plainBottle, bottlePerBoxes) === pk);
    const currentKeys = getActiveLineKeys(pk, poolData, sampleRow, poolLinesMap, poolSourcesMap, companies);
    if (!checked && currentKeys.length <= 1) return;

    let updatedKeys = [];
    if (checked) {
      updatedKeys = Array.from(new Set([...currentKeys, lineKey]));
    } else {
      updatedKeys = currentKeys.filter(k => k !== lineKey);
    }
    setPoolLinesMap(prev => ({ ...prev, [pk]: updatedKeys }));

    const checkedLines = lines.filter(l => updatedKeys.includes(l.key));
    const distinctSources = Array.from(new Set(checkedLines.map(l => l.companyId)));
    const immediateStock = checkedLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0);
    setPoolSourcesMap(prev => ({ ...prev, [pk]: distinctSources }));

    setRows(prevRows => prevRows.map(r => {
      const rPk = getPoolKey(r.companyId, r.bottleName || r.plainBottle, bottlePerBoxes);
      if (rPk === pk) {
        const reqQty = Number(r.coatedQty) || 0;
        return {
          ...r,
          plainStock: immediateStock,
          stockSources: distinctSources,
          stockAllocation: createLineAllocation(reqQty, checkedLines)
        };
      }
      return r;
    }));

    API.get('/lacquer-plan/stats/computed', {
      params: {
        bottleName: bName,
        companyId: cid,
        planDate,
        stockSources: distinctSources.join(','),
        stockLineKeys: updatedKeys.join(','),
        includeSelectedStock: true
      }
    }).then(res => {
      if (res.data?.success) {
        const plainStock = res.data.data.plainStock !== undefined ? res.data.data.plainStock : res.data.data.openingStock;
        const opStock = res.data.data.openingStock !== undefined ? res.data.data.openingStock : plainStock;
        const freshLines = res.data.data.lines || [];
        const freshStock = freshLines.length > 0
          ? freshLines.filter(l => updatedKeys.includes(l.key)).reduce((sum, l) => sum + (Number(l.available) || 0), 0)
          : (res.data.data.selectedPlainStock !== undefined ? Number(res.data.data.selectedPlainStock) : Number(plainStock));
        setOpeningStockMap(prev => ({
          ...prev,
          [pk]: {
            plainStock: Number.isFinite(Number(freshStock)) ? Number(freshStock) : (Number.isFinite(Number(plainStock)) ? Number(plainStock) : 0),
            selectedPlainStock: Number.isFinite(Number(freshStock)) ? Number(freshStock) : 0,
            openingStock: Number.isFinite(Number(opStock)) ? Number(opStock) : 0,
            sources: res.data.data.sources || [],
            lines: freshLines,
            hasConnections: res.data.data.hasConnections || false,
            connectedBottles: res.data.data.connectedBottles || [],
            hasSuppliers: res.data.data.hasSuppliers || false,
            eligibleSuppliers: res.data.data.eligibleSuppliers || [],
            eligibleIncomingCompanies: res.data.data.eligibleIncomingCompanies || []
          }
        }));
      }
    }).catch(e => console.error(e));
  };

  const handleToggleSource = (pk, sourceId, checked) => {
    if (!pk) return;
    const [cid, bName] = pk.split('::');
    const ownCompId = cid;
    const currentSources = (poolSourcesMap[pk] || [ownCompId])
      .map(id => (id?._id || id)?.toString())
      .filter(id => (companies || []).some(c => (c._id || c)?.toString() === id));
    const targetIdStr = (sourceId?._id || sourceId)?.toString();
    if (!checked && currentSources.length <= 1) return; // At least one source must stay checked

    let updatedSources = [];
    if (checked) {
      updatedSources = Array.from(new Set([...currentSources, targetIdStr]));
    } else {
      updatedSources = currentSources.filter(id => id !== targetIdStr);
    }
    setPoolSourcesMap(prev => ({ ...prev, [pk]: updatedSources }));

    setRows(prevRows => prevRows.map(r => {
      const rPk = getPoolKey(r.companyId, r.bottleName || r.plainBottle, bottlePerBoxes);
      if (rPk === pk) {
        return {
          ...r,
          stockSources: updatedSources,
          stockAllocation: createSourceAllocation(r.coatedQty, updatedSources, r.companyId)
        };
      }
      return r;
    }));

    // Trigger immediate fetch with new sources
    API.get('/lacquer-plan/stats/computed', {
      params: {
        bottleName: bName,
        companyId: cid,
        planDate,
        stockSources: updatedSources.join(','),
        includeSelectedStock: true
      }
    }).then(res => {
      if (res.data?.success) {
        const plainStock = res.data.data.plainStock !== undefined ? res.data.data.plainStock : res.data.data.openingStock;
        const opStock = res.data.data.openingStock !== undefined ? res.data.data.openingStock : plainStock;
        const freshSources = res.data.data.sources || [];
        setOpeningStockMap(prev => ({
          ...prev,
          [pk]: {
            plainStock: Number.isFinite(Number(plainStock)) ? Number(plainStock) : 0,
            openingStock: Number.isFinite(Number(opStock)) ? Number(opStock) : 0,
            sources: freshSources,
            lines: res.data.data.lines || [],
            hasConnections: res.data.data.hasConnections || false,
            connectedBottles: res.data.data.connectedBottles || [],
            hasSuppliers: res.data.data.hasSuppliers || false,
            eligibleSuppliers: res.data.data.eligibleSuppliers || [],
            eligibleIncomingCompanies: res.data.data.eligibleIncomingCompanies || []
          }
        }));

        setRows(prevRows => prevRows.map((r, rowIndex) => {
          const rPk = getPoolKey(r.companyId, r.bottleName || r.plainBottle, bottlePerBoxes);
          if (rPk === pk) {
            API.get('/lacquer-plan/stats/computed', {
              params: { bottleName: bName, companyId: cid, planDate, stockSources: updatedSources.join(','), excludePlanIds: r._id || id }
            }).then(rowRes => {
              if (rowRes.data?.success) {
                setRows(curr => {
                  const next = [...curr];
                  if (next[rowIndex]) {
                    next[rowIndex] = { ...next[rowIndex], sources: rowRes.data.data.sources || [] };
                  }
                  return next;
                });
              }
            }).catch(() => { });
          }
          return r;
        }));
      }
    }).catch(err => console.error("Error fetching updated sources stock on Edit:", err));
  };

  const handleSplitChange = (index, lineKeyOrSourceId, val) => {
    setRows(prevRows => {
      const updated = [...prevRows];
      const r = { ...updated[index], isEditedAfterImport: true };
      const pk = getPoolKey(r.companyId, r.bottleName || r.plainBottle, bottlePerBoxes);
      const poolData = openingStockMap[pk] || {};
      const activeKeys = getActiveLineKeys(pk, poolData, r, poolLinesMap, poolSourcesMap, companies);
      const checkedLines = (poolData?.lines && poolData.lines.length > 0)
        ? poolData.lines.filter(l => activeKeys.includes(l.key))
        : [];

      const parsedVal = val === '' ? '' : Math.max(0, parseInt(val, 10) || 0);
      let currentAlloc = Array.isArray(r.stockAllocation) ? [...r.stockAllocation] : [];

      if (checkedLines.length > 0) {
        const targetLine = checkedLines.find(l => l.key === lineKeyOrSourceId || l.companyId === lineKeyOrSourceId);
        if (!targetLine) return prevRows;

        checkedLines.forEach(l => {
          const exists = currentAlloc.some(a =>
            (a.companyId?._id || a.companyId)?.toString() === l.companyId &&
            (!l.bottleId || (a.bottleId?._id || a.bottleId)?.toString() === l.bottleId || a.bottleName === l.bottleName)
          );
          if (!exists) {
            currentAlloc.push({
              companyId: l.companyId,
              companyName: l.companyName,
              bottleId: l.bottleId,
              bottleName: l.bottleName,
              bottlePerBox: l.bottlePerBox,
              qty: 0
            });
          }
        });

        currentAlloc = currentAlloc.map(a => {
          const matches = (a.companyId?._id || a.companyId)?.toString() === targetLine.companyId &&
            (!targetLine.bottleId || (a.bottleId?._id || a.bottleId)?.toString() === targetLine.bottleId || a.bottleName === targetLine.bottleName);
          if (matches) {
            return {
              ...a,
              bottleId: targetLine.bottleId,
              bottleName: targetLine.bottleName,
              bottlePerBox: targetLine.bottlePerBox,
              qty: parsedVal
            };
          }
          return a;
        });

        currentAlloc = currentAlloc.filter(a => checkedLines.some(l =>
          (a.companyId?._id || a.companyId)?.toString() === l.companyId &&
          (!l.bottleId || (a.bottleId?._id || a.bottleId)?.toString() === l.bottleId || a.bottleName === l.bottleName)
        ));

        const totalQty = Number(r.coatedQty) || 0;
        const primaryLine = checkedLines.find(l => l.isDefault) || checkedLines[0];
        const primaryIndex = currentAlloc.findIndex(a =>
          (a.companyId?._id || a.companyId)?.toString() === primaryLine.companyId &&
          (!primaryLine.bottleId || (a.bottleId?._id || a.bottleId)?.toString() === primaryLine.bottleId || a.bottleName === primaryLine.bottleName)
        );
        if (targetLine.key !== primaryLine.key && totalQty > 0 && primaryIndex >= 0) {
          const otherQty = currentAlloc.reduce((sum, a, allocationIndex) =>
            sum + (allocationIndex === primaryIndex ? 0 : (Number(a.qty) || 0)), 0);
          currentAlloc[primaryIndex] = { ...currentAlloc[primaryIndex], qty: Math.max(0, totalQty - otherQty) };
          r.coatedQty = totalQty;
        } else {
          r.coatedQty = currentAlloc.reduce((sum, a) => sum + (Number(a.qty) || 0), 0);
        }
        r.stockAllocation = currentAlloc;
        r.balanceToMake = Math.max(0, (Number(r.orderQty) || 0) - (Number(r.coatedQty) || 0));
      } else {
        const sources = (poolSourcesMap[pk] || r.stockSources || [r.companyId]).map(id => (id?._id || id)?.toString());
        sources.forEach(sId => {
          if (!currentAlloc.some(a => (a.companyId?._id || a.companyId)?.toString() === sId)) {
            currentAlloc.push({ companyId: sId, qty: 0 });
          }
        });
        currentAlloc = currentAlloc.map(a => {
          const aId = (a.companyId?._id || a.companyId)?.toString();
          if (aId === (lineKeyOrSourceId?._id || lineKeyOrSourceId)?.toString()) {
            return { ...a, qty: parsedVal };
          }
          return a;
        });
        const totalQty = Number(r.coatedQty) || 0;
        const ownCompId = (r.companyId?._id || r.companyId)?.toString();
        const primarySource = sources.includes(ownCompId) ? ownCompId : sources[0];
        const targetSource = (lineKeyOrSourceId?._id || lineKeyOrSourceId)?.toString();
        if (targetSource !== primarySource && totalQty > 0) {
          const primaryIndex = currentAlloc.findIndex(a => (a.companyId?._id || a.companyId)?.toString() === primarySource);
          const otherQty = currentAlloc.reduce((sum, a, allocationIndex) =>
            sum + (allocationIndex === primaryIndex ? 0 : (Number(a.qty) || 0)), 0);
          if (primaryIndex >= 0) {
            currentAlloc[primaryIndex] = { ...currentAlloc[primaryIndex], qty: Math.max(0, totalQty - otherQty) };
            r.coatedQty = totalQty;
          } else {
            r.coatedQty = currentAlloc.reduce((sum, a) => sum + (Number(a.qty) || 0), 0);
          }
        } else {
          r.coatedQty = currentAlloc.reduce((sum, a) => sum + (Number(a.qty) || 0), 0);
        }
        r.stockAllocation = currentAlloc;
        r.balanceToMake = Math.max(0, (Number(r.orderQty) || 0) - (Number(r.coatedQty) || 0));
      }

      updated[index] = r;
      return updated;
    });
  };

  const [rows, setRows] = useState([
    {
      sectionId: 'edit_sec_0',
      companyId: '',
      brandId: '',
      bottleName: '',
      variantId: [],
      colour: '',
      process: 'C',
      plainStock: 0,
      boxQty: '',
      orderQty: '',
      coatedQty: '',
      balanceToMake: '',
      dispatchBalance: 0,
      soldQty: 0,
      noOfBoxes: '',
      remarks: ''
    }
  ]);
  const [stockWarnings, setStockWarnings] = useState({});
  const [readyBoxesFooterTotals, setReadyBoxesFooterTotals] = useState({});
  const [stockWarningPreviewError, setStockWarningPreviewError] = useState(false);
  const [stockWarningRetryNonce, setStockWarningRetryNonce] = useState(0);
  const stockWarningRequestId = useRef(0);
  const stockWarningContextKey = useMemo(() => rows.map(row => {
    const pk = getPoolKey(row.companyId, row.bottleName || row.plainBottle, bottlePerBoxes);
    const lineKeys = getActiveLineKeys(pk, openingStockMap[pk] || {}, row, poolLinesMap, poolSourcesMap, companies);
    return `${pk || ''}:${lineKeys.join(',')}`;
  }).join('|'), [rows, openingStockMap, poolLinesMap, poolSourcesMap, bottlePerBoxes, companies]);
  const [connectedVariantsBySelection, setConnectedVariantsBySelection] = useState({});
  const [connectedVariantErrors, setConnectedVariantErrors] = useState({});
  const connectedVariantRequestKeys = useRef(new Set());

  useEffect(() => {
    const targets = new Map();
    rows.forEach(row => {
      const companyId = (row.companyId?._id || row.companyId || '').toString();
      const brandId = (row.brandId?._id || row.brandId || '').toString();
      const bottleName = row.bottleName || row.plainBottle;
      if (!companyId || !bottleName) return;
      const key = getExpandedVariantSelectionKey(companyId, brandId, bottleName);
      if (!targets.has(key)) targets.set(key, { key, companyId, brandId, bottleName });
    });

    Array.from(targets.values()).forEach(target => {
      if (connectedVariantRequestKeys.current.has(target.key)) return;
      connectedVariantRequestKeys.current.add(target.key);
      API.get('/variant', {
        params: {
          includeConnected: 'true',
          companyId: target.companyId,
          brandId: target.brandId || undefined,
          bottleName: target.bottleName,
          pagination: 'false'
        }
      }).then(response => {
        if (!response.data?.success || !Array.isArray(response.data.data)) {
          throw new Error(response.data?.message || 'Invalid connected variant response.');
        }
        setConnectedVariantsBySelection(prev => ({ ...prev, [target.key]: response.data.data }));
        setConnectedVariantErrors(prev => {
          const next = { ...prev };
          delete next[target.key];
          return next;
        });
      }).catch(error => {
        connectedVariantRequestKeys.current.delete(target.key);
        const message = error.response?.data?.message || error.message || 'Failed to load connected bottle variants.';
        setConnectedVariantErrors(prev => ({ ...prev, [target.key]: message }));
        console.error('Failed to fetch connected bottle variants for Lacquer Plan:', error);
      });
    });
  }, [rows]);

  useEffect(() => {
    if (isPlanLoading || !planDate || !rows || rows.length === 0) {
      setStockWarnings({});
      setReadyBoxesFooterTotals({});
      setStockWarningPreviewError(false);
      return;
    }

    const requestId = ++stockWarningRequestId.current;
    const controller = new AbortController();
    const timeout = setTimeout(async () => {
      try {
        const response = await API.post('/lacquer-plan/layout', {
          planDate,
          excludePlanIds: Array.from(new Set([...groupPlanIds, ...deletedIds])),
          rows: rows.map((row, index) => {
            const pk = getPoolKey(row.companyId, row.bottleName || row.plainBottle, bottlePerBoxes);
            const poolData = openingStockMap[pk] || {};
            const lineKeys = getActiveLineKeys(pk, poolData, row, poolLinesMap, poolSourcesMap, companies);
            return {
              ...row,
              poolKey: pk,
              stockLineKeys: lineKeys.join(','),
              draftKey: String(index),
              footerGroupKey: String(row.sectionId || row.sharedGroupId || 'section_0')
            };
          })
        }, { signal: controller.signal });
        if (requestId !== stockWarningRequestId.current) return;
        const nextWarnings = {};
        for (const row of response.data?.data?.rows || []) {
          nextWarnings[Number(row.draftKey)] = row;
        }
        setStockWarnings(nextWarnings);
        setReadyBoxesFooterTotals(response.data?.data?.readyBoxesTotals || {});
        setStockWarningPreviewError(false);

        if (response.data?.data?.poolStocks) {
          setOpeningStockMap(prev => {
            const next = { ...prev };
            for (const [pKey, pVal] of Object.entries(response.data.data.poolStocks)) {
              if (next[pKey]) {
                next[pKey] = {
                  ...next[pKey],
                  plainStock: pVal.plainStock,
                  selectedPlainStock: pVal.plainStock,
                  lines: pVal.lines
                };
              }
            }
            return next;
          });
        }
      } catch (error) {
        if (!controller.signal.aborted && requestId === stockWarningRequestId.current) {
          console.error('Failed to preview Lacquer Plan stock warnings:', error);
          setReadyBoxesFooterTotals({});
          setStockWarningPreviewError(true);
        }
      }
    }, 250);

    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [isPlanLoading, planDate, rows, groupPlanIds, deletedIds, stockWarningContextKey, stockWarningRetryNonce]);

  const [showMissingSpecModal, setShowMissingSpecModal] = useState(false);
  const [missingSpecData, setMissingSpecData] = useState({
    bottleName: '', brandId: '', companyName: '', brandName: '', bottlePerBox: '', code: '', printingTypeId: '', printingColorId: '', rowIndex: null
  });

  const [showMissingPlainBottleModal, setShowMissingPlainBottleModal] = useState(false);
  const [missingPlainBottleData, setMissingPlainBottleData] = useState({
    bottleName: '', brandId: '', companyId: '', companyName: '', brandName: '', bottlePerBox: '', printingTypeId: '', printingColorId: '', status: true
  });
  const [creatingSpec, setCreatingSpec] = useState(false);

  // Compute shared plain stock pool stats across EVERY row in the entire form (all sections)
  // Pool key: (company, plain bottle id / canonical name), strictly NO brand and NO section in the key.
  const poolDerivedStats = useMemo(() => {
    const stats = {};

    rows.forEach((r, index) => {
      const pk = getPoolKey(r.companyId, r.bottleName || r.plainBottle, bottlePerBoxes);
      if (!pk) return;
      if (!stats[pk]) {
        const poolData = openingStockMap[pk];
        const plainStk = poolData && typeof poolData === 'object' ? poolData.plainStock : poolData;
        const openStk = poolData && typeof poolData === 'object' ? poolData.openingStock : poolData;
        // Available stock for this plan begins at remaining plainStock (accounting for earlier plans today)
        const base = Number.isFinite(Number(plainStk)) ? Number(plainStk) : (Number.isFinite(Number(openStk)) ? Number(openStk) : 0);
        stats[pk] = {
          plainStock: plainStk,
          openingStock: Number.isFinite(Number(openStk)) ? Number(openStk) : base,
          baseStock: base,
          shownStock: base,
          totalCoated: 0,
          rowCoatedByIndex: {},
          plainBottleName: getCanonicalPlainBottleName(r.bottleName || r.plainBottle, bottlePerBoxes)
        };
      }
      const carried = parseFloat(r.carriedFromCoatedQty) || 0;
      const rowCoated = Math.max(0, (parseFloat(r.coatedQty !== undefined && r.coatedQty !== '' ? r.coatedQty : r.coatingCompletedQty) || 0) - carried);
      stats[pk].totalCoated += rowCoated;
      stats[pk].rowCoatedByIndex[index] = rowCoated;
    });

    Object.keys(stats).forEach(pk => {
      const pool = stats[pk];
      const poolData = openingStockMap[pk];
      if (poolData) {
        const sampleRow = rows.find(r => getPoolKey(r.companyId, r.bottleName || r.plainBottle, bottlePerBoxes) === pk);
        const activeLineKeys = getActiveLineKeys(pk, poolData, sampleRow, poolLinesMap, poolSourcesMap, companies);
        let selectedStock;
        if (poolData.lines && poolData.lines.length > 0) {
          const checkedLines = poolData.lines.filter(l => activeLineKeys.includes(l.key));
          selectedStock = checkedLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0);
        } else if (poolData.sources && poolData.sources.length > 0) {
          const selectedSources = (poolSourcesMap?.[pk] || sampleRow?.stockSources || [sampleRow?.companyId])
            .map(id => (id?._id || id)?.toString())
            .filter(id => (companies || []).some(c => (c._id || c)?.toString() === id));
          const checkedSources = poolData.sources.filter(s => selectedSources.includes((s.companyId?._id || s.companyId)?.toString()));
          selectedStock = checkedSources.length > 0
            ? checkedSources.reduce((sum, s) => sum + (Number(s.available) || 0), 0)
            : Number(poolData.selectedPlainStock ?? poolData.plainStock);
        } else {
          selectedStock = Number(poolData.selectedPlainStock ?? poolData.plainStock);
        }
        if (Number.isFinite(selectedStock)) {
          pool.shownStock = selectedStock;
          pool.baseStock = selectedStock;
        }
      } else {
        const base = Number.isFinite(Number(pool.baseStock)) ? Number(pool.baseStock) : (Number.isFinite(Number(pool.plainStock)) ? Number(pool.plainStock) : null);
        pool.shownStock = base !== null ? base : (pool.plainStock ?? '-');
      }
      const totalAvail = Number.isFinite(Number(pool.baseStock)) ? Number(pool.baseStock) : (Number.isFinite(Number(pool.plainStock)) ? Number(pool.plainStock) : null);
      pool.isCoatedExceeded = totalAvail !== null && pool.totalCoated > totalAvail;
    });

    return stats;
  }, [rows, openingStockMap, bottlePerBoxes, poolLinesMap, poolSourcesMap, companies]);

  const [companyPlainBottles, setCompanyPlainBottles] = useState({});

  useEffect(() => {
    const companyIds = Array.from(new Set(rows.map(r => r.companyId).filter(Boolean)));
    companyIds.forEach(async (cid) => {
      if (!companyPlainBottles[cid]) {
        try {
          const res = await API.get('/bottle-per-box/plain-bottles', { params: { companyId: cid } });
          if (res.data?.success) {
            setCompanyPlainBottles(prev => ({
              ...prev,
              [cid]: {
                companyBottles: res.data.data || [],
                otherBottles: res.data.otherBottles || []
              }
            }));
          }
        } catch (err) {
          console.error("Failed to fetch plain bottles for company", cid, err);
        }
      }
    });
  }, [rows]);

  useEffect(() => {
    dispatch(fetchBottlePerBoxes({ pagination: 'false' }));
    dispatch(fetchBottleSpecs({ pagination: 'false', type: 'all' }));
    dispatch(fetchBrands({ pagination: 'false' }));
    dispatch(fetchVariants({ pagination: 'false' }));
    dispatch(fetchCompanies({ pagination: 'false' }));
    dispatch(fetchPrintingTypes({ pagination: 'false' }));
    dispatch(fetchPrintingColors({ pagination: 'false' }));
  }, [dispatch]);

  const poolsKeyString = rows
    .map(r => `${r.companyId || ''}::${r.bottleName || ''}`)
    .filter(Boolean)
    .join('|');

  // Keep opening stock map in sync when planDate, company, bottle, or bottlePerBoxes changes on Edit
  useEffect(() => {
    if (!planDate) return;
    const poolsToFetch = new Map();
    rows.forEach(r => {
      if (r.companyId && r.bottleName && !r.bottlePerBoxNotInMaster) {
        const pk = getPoolKey(r.companyId, r.bottleName, bottlePerBoxes);
        if (pk && !poolsToFetch.has(pk)) {
          poolsToFetch.set(pk, { companyId: r.companyId, bottleName: r.bottleName });
        }
      }
    });

    poolsToFetch.forEach(async ({ companyId, bottleName }, pk) => {
      try {
        const sampleRow = rows.find(r => getPoolKey(r.companyId, r.bottleName || r.plainBottle, bottlePerBoxes) === pk);
        const pkSources = poolSourcesMap[pk] || sampleRow?.stockSources || [companyId];
        const res = await API.get('/lacquer-plan/stats/computed', {
          params: {
            bottleName,
            companyId,
            planDate,
            stockSources: pkSources.join(','),
            stockLineKeys: getStockLineKeys(sampleRow),
            includeSelectedStock: true
          }
        });
        if (res.data?.success) {
          const plainStock = res.data.data.plainStock !== undefined ? res.data.data.plainStock : res.data.data.openingStock;
          const opStock = res.data.data.openingStock !== undefined ? res.data.data.openingStock : plainStock;
          const freshLines = res.data.data.lines || [];
          const activeKeys = getActiveLineKeys(pk, res.data.data, sampleRow, poolLinesMap, poolSourcesMap, companies);
          const freshSelectedStock = freshLines.length > 0
            ? freshLines.filter(l => activeKeys.includes(l.key)).reduce((sum, l) => sum + (Number(l.available) || 0), 0)
            : (res.data.data.selectedPlainStock !== undefined ? Number(res.data.data.selectedPlainStock) : Number(plainStock));
          setOpeningStockMap(prev => ({
            ...prev,
            [pk]: {
              plainStock: Number.isFinite(Number(freshSelectedStock)) ? Number(freshSelectedStock) : (Number.isFinite(Number(plainStock)) ? Number(plainStock) : 0),
              selectedPlainStock: Number.isFinite(Number(freshSelectedStock)) ? Number(freshSelectedStock) : 0,
              openingStock: Number.isFinite(Number(opStock)) ? Number(opStock) : 0,
              sources: res.data.data.sources || [],
              lines: freshLines,
              hasConnections: res.data.data.hasConnections || false,
              connectedBottles: res.data.data.connectedBottles || [],
              hasSuppliers: res.data.data.hasSuppliers || false,
              eligibleSuppliers: res.data.data.eligibleSuppliers || [],
              eligibleIncomingCompanies: res.data.data.eligibleIncomingCompanies || []
            }
          }));
        } else {
          setOpeningStockMap(prev => ({
            ...prev,
            [pk]: { error: true, errorMessage: res.data?.message || 'Stock unavailable', lines: [] }
          }));
        }
      } catch (err) {
        console.error("Failed to fetch computed plain stock on Edit", err);
        setOpeningStockMap(prev => ({
          ...prev,
          [pk]: { error: true, errorMessage: err.response?.data?.message || 'Stock unavailable', lines: [] }
        }));
      }
    });

    // Also fetch row-level stock with excludePlanIds: row._id for each row
    rows.forEach(async (r, rIdx) => {
      if (r.companyId && r.bottleName && !r.bottlePerBoxNotInMaster) {
        const pk = getPoolKey(r.companyId, r.bottleName, bottlePerBoxes);
        const pkSources = poolSourcesMap[pk] || r.stockSources || [r.companyId];
        try {
          const rowRes = await API.get('/lacquer-plan/stats/computed', {
            params: {
              bottleName: r.bottleName,
              companyId: r.companyId,
              planDate,
              stockSources: pkSources.join(','),
              stockLineKeys: getStockLineKeys(r),
              includeSelectedStock: true,
              excludePlanIds: r._id || id
            }
          });
          if (rowRes.data?.success) {
            setRows(prevRows => {
              if (!prevRows[rIdx]) return prevRows;
              const next = [...prevRows];
              next[rIdx] = {
                ...next[rIdx],
                sources: rowRes.data.data.sources || [],
                lines: rowRes.data.data.lines || [],
                hasConnections: rowRes.data.data.hasConnections || false,
                connectedBottles: rowRes.data.data.connectedBottles || [],
                eligibleSuppliers: rowRes.data.data.eligibleSuppliers || [],
                eligibleIncomingCompanies: rowRes.data.data.eligibleIncomingCompanies || []
              };
              return next;
            });
          }
        } catch (e) { }
      }
    });
  }, [planDate, poolsKeyString, bottlePerBoxes, id, groupPlanIds]);

  // Load the whole group from backend API
  useEffect(() => {
    if (!id) return;
    const firstId = id.split(',')[0].trim();
    if (!firstId) return;

    const loadPlanGroup = async () => {
      try {
        const res = await API.get(`/lacquer-plan/${firstId}`);
        if (res.data?.success && res.data.data) {
          const mainPlan = res.data.data;
          let initialPlanDate = '';
          if (mainPlan.planDate) {
            const parsed = new Date(mainPlan.planDate);
            if (!isNaN(parsed.getTime())) {
              initialPlanDate = parsed.toISOString().split('T')[0];
            }
          }
          setPlanDate(initialPlanDate);

          const plansToLoad = (res.data.groupPlans && res.data.groupPlans.length > 0)
            ? res.data.groupPlans
            : [mainPlan];

          const loadedGroupIds = res.data.groupPlanIds || plansToLoad.map(p => p._id);
          setGroupPlanIds(loadedGroupIds);

          // Stable sort so rows of the same brand are contiguous
          const sortedPlans = plansToLoad.some(plan => plan.isExcelViewOnly)
            ? [...plansToLoad]
            : [...plansToLoad].sort((a, b) => {
              const brandA = (a.brandId?._id || a.brandId || '').toString();
              const brandB = (b.brandId?._id || b.brandId || '').toString();
              if (brandA !== brandB) return brandA.localeCompare(brandB);
              return (a.rowSeq || 0) - (b.rowSeq || 0);
            });

          const brandSectionMap = new Map();
          let secCounter = 0;

          const initialRows = sortedPlans.map((plan, pIdx) => {
            const brandKey = (plan.brandId?._id || plan.brandId || plan.displayBrandId || `brand_${pIdx}`).toString();
            if (!brandSectionMap.has(brandKey)) {
              brandSectionMap.set(brandKey, `section_${secCounter++}`);
            }
            const sectionId = brandSectionMap.get(brandKey);
            const cleanProcess = (plan.process === 'C' || plan.process === 'C+P' || plan.process === 'C+F') ? plan.process : 'C';
            const persistedVariantName = String(plan.variantName || '').trim();
            const populatedVariantName = String(plan.variantId?.variantName || '').trim();
            const resolvedVariantId = plan.resolvedVariantId || '';
            const variantName = String(plan.resolvedVariantName || populatedVariantName || persistedVariantName).trim();
            const persistedVariantId = String(plan.variantId?._id || plan.variantId || '');

            const rawBottleName = plan.bottleName || '';
            const bp = (bottlePerBoxes || []).find(b => {
              if ((b.plainBottleName || b.bottleName || '').trim().toUpperCase() === String(rawBottleName).trim().toUpperCase()) return true;
              const names = (Array.isArray(b.bottleNames) && b.bottleNames.length > 0)
                ? b.bottleNames
                : [b.bottleName || b.plainBottleName].filter(Boolean);
              return names.some(n => n.trim().toUpperCase() === String(rawBottleName).trim().toUpperCase());
            });
            const canonicalPlain = bp ? (bp.plainBottleName || bp.bottleName) : rawBottleName;
            const plainBottleId = plan.plainBottleId || (bp ? bp._id.toString() : '');

            return {
              _id: plan._id,
              sectionId: sectionId,
              groupKey: plan.groupKey,
              rowSeq: plan.rowSeq || (pIdx + 1),
              companyId: plan.canonicalCompanyId || plan.companyId?._id || plan.companyId || '',
              brandId: plan.brandId?._id || plan.brandId || plan.displayBrandId || '',
              brandName: plan.brandName || '',
              displayBrandName: plan.displayBrandName || '',
              brandNotInMaster: Boolean(plan.brandNotInMaster),
              bottleName: canonicalPlain,
              plainBottle: canonicalPlain,
              plainBottleId: plainBottleId,
              bottleNotInMaster: Boolean(plan.bottleNotInMaster),
              bottleSpecNotInMaster: Boolean(plan.bottleSpecNotInMaster),
              bottlePerBoxNotInMaster: Boolean(plan.bottlePerBoxNotInMaster),
              variantNotInMaster: Boolean(plan.variantNotInMaster),
              variantLinkedToDifferentBottle: Boolean(plan.variantLinkedToDifferentBottle),
              variantWrongCompanyOrBrand: Boolean(plan.variantWrongCompanyOrBrand),
              variantAmbiguous: Boolean(plan.variantAmbiguous),
              variantReason: plan.variantReason || '',
              variantStoredIdRejectedReason: plan.variantStoredIdRejectedReason || null,
              variantMatchedBy: plan.variantMatchedBy || '',
              matchedVariantName: plan.matchedVariantName || '',
              variantMatchedByShade: Boolean(plan.variantMatchedByShade),
              variantId: resolvedVariantId ? [String(resolvedVariantId)] : [],
              _originalVariantId: persistedVariantId,
              variantName,
              importedVariantName: persistedVariantName || populatedVariantName,
              isExcelViewOnly: Boolean(plan.isExcelViewOnly),
              _changedFields: [],
              colour: plan.coatingShade || plan.colour || '',
              process: cleanProcess,
              plainStock: res.data.plainStock !== undefined ? res.data.plainStock : (plan.plainStock !== undefined ? plan.plainStock : 0),
              stockSources: Array.isArray(plan.stockSources) && plan.stockSources.length > 0 ? plan.stockSources.map(s => (s._id || s).toString()) : [plan.canonicalCompanyId || plan.companyId?._id || plan.companyId || ''],
              stockAllocation: Array.isArray(plan.stockAllocation) ? plan.stockAllocation : [],
              carriedStockAllocation: Array.isArray(plan.carriedStockAllocation) ? plan.carriedStockAllocation : [],
              bottleSplits: Array.isArray(plan.bottleSplits) ? plan.bottleSplits : [],
              readyBoxesLines: plan.readyBoxesLines || [],
              carriedFromCoatedQty: Number(plan.carriedFromCoatedQty || 0),
              importedFromId: plan.importedFromId || null,
              isEditedAfterImport: plan.isEditedAfterImport || false,
              boxQty: plan.boxQty || '',
              bottleBreakdown: plan.bottleBreakdown || [],
              bottlePerBoxLines: plan.bottlePerBoxLines || [],
              readyBoxes: plan.readyBoxes,
              looseQty: plan.looseQty,
              showLooseQty: plan.showLooseQty,
              orderQty: plan.orderQty || '',
              coatedQty: getCoatedQty(plan),
              coatingRejectedQty: plan.coatingRejectedQty || 0,
              rejectionQty: plan.coatingRejectedQty || 0,
              qtyEntries: Array.isArray(plan.qtyEntries) ? plan.qtyEntries : [],
              balanceToMake: getBalanceToMake(plan.orderQty, getCoatedQty(plan)),
              dispatchBalance: plan.isExcelViewOnly
                ? (plan.dispatchPendingQty !== undefined ? plan.dispatchPendingQty : (plan.dispatchBalance || 0))
                : Math.max(0, getCoatedQty(plan) - (Number(plan.soldQty) || 0)),
              soldQty: plan.soldQty || 0,
              noOfBoxes: plan.noOfBoxes || '',
              remarks: plan.remarks || ''
            };
          });

          initialRows.forEach(row => {
            if (row.stockAllocation && row.stockAllocation.length > 0 && Array.isArray(row.bottleSplits) && row.bottleSplits.length > 0) {
              row.stockAllocation = row.stockAllocation.map((a, idx) => {
                if (a.bottleId || a.bottleName) return a;
                const match = row.bottleSplits[idx] || row.bottleSplits.find(s => Number(s.qty) === Number(a.qty)) || row.bottleSplits[0];
                return {
                  ...a,
                  bottleId: (match.bottleId?._id || match.bottleId)?.toString() || null,
                  bottleName: match.bottleName || '',
                  bottlePerBox: Number(match.bottlePerBox) || Number(a.bottlePerBox) || null
                };
              });
            }
            if (row.carriedStockAllocation && row.carriedStockAllocation.length > 0 && Array.isArray(row.bottleSplits) && row.bottleSplits.length > 0) {
              row.carriedStockAllocation = row.carriedStockAllocation.map((ca, idx) => {
                if (ca.bottleId || ca.bottleName) return ca;
                const match = row.bottleSplits[idx] || row.bottleSplits.find(s => Number(s.qty) === Number(ca.qty)) || row.bottleSplits[0];
                return {
                  ...ca,
                  bottleId: (match.bottleId?._id || match.bottleId)?.toString() || null,
                  bottleName: match.bottleName || '',
                  bottlePerBox: Number(match.bottlePerBox) || Number(ca.bottlePerBox) || null
                };
              });
            }
            row.stockLineKeys = getStockLineKeys(row);
          });

          setRows(initialRows);
          const initialSourcesMap = {};
          initialRows.forEach(row => {
            const pk = getPoolKey(row.companyId, row.bottleName || row.plainBottle, bottlePerBoxes);
            if (pk && row.stockSources) {
              initialSourcesMap[pk] = row.stockSources;
            }
          });
          setPoolSourcesMap(initialSourcesMap);

          const newStockMap = {};
          initialRows.forEach(row => {
            if (row.companyId && row.bottleName) {
              const pk = getPoolKey(row.companyId, row.bottleName || row.plainBottle, bottlePerBoxes);
              if (pk) {
                const plainStock = res.data.plainStock !== undefined ? res.data.plainStock : res.data.openingStock;
                const opStock = res.data.openingStock !== undefined ? res.data.openingStock : plainStock;
                newStockMap[pk] = {
                  plainStock: Number.isFinite(Number(plainStock)) ? Number(plainStock) : 0,
                  openingStock: Number.isFinite(Number(opStock)) ? Number(opStock) : 0,
                  sources: res.data.sources || [],
                  lines: res.data.lines || [],
                  hasConnections: res.data.hasConnections || false,
                  connectedBottles: res.data.connectedBottles || [],
                  hasSuppliers: res.data.hasSuppliers || false,
                  eligibleSuppliers: res.data.eligibleSuppliers || [],
                  eligibleIncomingCompanies: res.data.eligibleIncomingCompanies || []
                };
              }
            }
          });
          setOpeningStockMap(prev => ({ ...prev, ...newStockMap }));
        }
      } catch (err) {
        console.error("Failed to load plan group in EditLacquerPlan", err);
      } finally {
        setIsPlanLoading(false);
      }
    };

    loadPlanGroup();
  }, [id]);

  useEffect(() => {
    if (location.state?.autoOpenMissingBottle && !loading && rows.length > 0) {
      const firstRow = rows[0] || {};
      const compId = location.state.missingCompanyId || firstRow.companyId?._id || firstRow.companyId || '';
      const compObj = companies.find(c => String(c._id) === String(compId));
      const bId = firstRow.brandId?._id || firstRow.brandId || '';
      const brandObj = brands.find(b => String(b._id) === String(bId));
      setMissingPlainBottleData({
        companyId: compId,
        companyName: location.state.missingCompanyName || compObj?.name || firstRow.companyName || '',
        brandId: bId,
        brandName: brandObj?.name || firstRow.brandName || '',
        bottleName: location.state.missingBottleName || firstRow.plainBottle || firstRow.bottleName || '',
        bottlePerBox: location.state.missingBottlePerBox || firstRow.bottlePerBox || '',
        rowIndex: 0,
      });
      setShowMissingPlainBottleModal(true);
    }
  }, [location.state?.autoOpenMissingBottle, loading, rows.length]);

  useEffect(() => {
    if (location.state?.savedRows) {
      const { savedRows, rowIndex, companyId: sCompanyId, brandId: sBrandId, planDate: sPlanDate } = location.state;
      const newVariantId = location.state.newVariantId;
      const shade = location.state.coatingShade || location.state.restoredFormData?.coatingShade || '';

      if (savedRows && newVariantId && rowIndex !== undefined && savedRows[rowIndex]) {
        dispatch(fetchVariants({ pagination: 'false' }));
        const targetRow = savedRows[rowIndex];
        const targetSectionId = targetRow.sectionId || targetRow.sharedGroupId;
        const restoredCompanyId = sCompanyId?._id || sCompanyId || targetRow.companyId?._id || targetRow.companyId || '';
        const restoredBrandId = sBrandId?._id || sBrandId || targetRow.brandId?._id || targetRow.brandId || '';
        const updatedRows = savedRows.map((row, index) => {
          const sameSection = targetSectionId
            ? (row.sectionId || row.sharedGroupId) === targetSectionId
            : index === rowIndex;
          return sameSection
            ? {
              ...row,
              companyId: restoredCompanyId,
              brandId: restoredBrandId
            }
            : { ...row };
        });
        updatedRows[rowIndex].variantId = [newVariantId];
        if (shade) {
          updatedRows[rowIndex].colour = shade;
        } else {
          const foundVar = (variants || []).find(v => v._id === newVariantId);
          if (foundVar?.coatingShade) {
            updatedRows[rowIndex].colour = foundVar.coatingShade;
          }
        }
        setRows(updatedRows);
        if (sPlanDate) setPlanDate(sPlanDate);
      }
      window.history.replaceState({}, document.title);
    }
  }, [location.state]);

  const addEntryRow = (groupId) => {
    setRows(prevRows => {
      const secRow = prevRows.find(r => (r.sectionId || r.groupKey) === groupId) || prevRows[0];
      const newRow = {
        sectionId: groupId || 'edit_sec_0',
        groupKey: secRow?.groupKey || '',
        companyId: secRow?.companyId || '',
        brandId: secRow?.brandId || '',
        bottleName: '',
        plainBottle: '',
        plainBottleId: '',
        printingTypeId: '',
        printingColorId: '',
        variantId: [],
        colour: '',
        coatingShade: '',
        textColor: '',
        process: 'C',
        plainStock: 0,
        plainBottleStock: 0,
        boxQty: '',
        orderQty: '',
        coatedQty: '',
        producedQty: 0,
        balanceToMake: '',
        dispatchBalance: 0,
        soldQty: 0,
        noOfBoxes: '',
        readyBoxes: '',
        remarks: '',
        components: {}
      };
      const lastSecRowIndex = prevRows.map(r => (r.sectionId || r.groupKey)).lastIndexOf(groupId);
      if (lastSecRowIndex !== -1) {
        const copy = [...prevRows];
        copy.splice(lastSecRowIndex + 1, 0, newRow);
        return copy;
      }
      return [...prevRows, newRow];
    });
  };

  const addNewSection = () => {
    const secId = 'section_' + Date.now();
    const baseRow = rows[0];
    setRows(prevRows => [
      ...prevRows,
      {
        sectionId: secId,
        groupKey: baseRow?.groupKey || '',
        companyId: baseRow?.companyId || '',
        brandId: '',
        bottleName: baseRow?.bottleName || '',
        plainBottle: baseRow?.plainBottle || baseRow?.bottleName || '',
        plainBottleId: baseRow?.plainBottleId || '',
        variantId: [],
        colour: '',
        process: 'C',
        plainStock: baseRow?.plainStock || 0,
        boxQty: baseRow?.boxQty || '',
        orderQty: '',
        coatedQty: '',
        balanceToMake: '',
        dispatchBalance: 0,
        soldQty: 0,
        noOfBoxes: '',
        remarks: ''
      }
    ]);
  };

  const removeSection = (groupId) => {
    const sectionRows = rows.filter(r => (r.sectionId || 'edit_sec_0') === groupId);
    const sectionIdsToDelete = sectionRows.map(r => r._id).filter(id => id);
    if (sectionIdsToDelete.length > 0) {
      setDeletedIds(prev => [...prev, ...sectionIdsToDelete]);
    }

    setRows(prevRows => {
      const newRows = prevRows.filter(r => (r.sectionId || 'edit_sec_0') !== groupId);
      if (newRows.length === 0) {
        const secId = 'section_' + Date.now();
        return [{
          sectionId: secId,
          companyId: '', brandId: '',
          bottleName: '', variantId: [], colour: '', process: 'C',
          plainStock: 0, boxQty: '', orderQty: '', coatedQty: '',
          balanceToMake: '', dispatchBalance: 0, soldQty: 0, noOfBoxes: '', remarks: ''
        }];
      }
      return newRows;
    });
  };

  const removeRow = (index) => {
    setRows(prevRows => {
      if (prevRows.length <= 1) return prevRows;
      const row = prevRows[index];
      if (row && row._id) {
        setDeletedIds(prev => [...prev, row._id]);
      }
      return prevRows.filter((_, i) => i !== index);
    });
  };

  const handleRowChange = async (index, field, value) => {
    const currentRowTarget = rows[index];
    if (!currentRowTarget) return;
    const markChanged = row => ({
      ...row,
      _changedFields: [...new Set([...(row._changedFields || []), field])]
    });

    if (field === 'companyId') {
      const secId = currentRowTarget.sectionId;
      const sectionRows = rows.filter(row => row.sectionId === secId);
      if (sectionRows.length && sectionRows.every(row => row.isExcelViewOnly)) {
        await resolveImportedSectionChange(secId, value, '', 'companyId');
        return;
      }
      setRows(prevRows => prevRows.map(r => {
        if (secId && r.sectionId === secId) {
          return {
            ...markChanged(r),
            companyId: value,
            brandId: '',
            bottleName: '',
            plainBottle: '',
            plainBottleId: '',
            variantId: []
          };
        }
        return r;
      }));
      return;
    }

    if (field === 'brandId') {
      const secId = currentRowTarget.sectionId;
      const sectionRows = rows.filter(row => row.sectionId === secId);
      if (sectionRows.length && sectionRows.every(row => row.isExcelViewOnly)) {
        await resolveImportedSectionChange(secId, currentRowTarget.companyId, value, 'brandId');
        return;
      }
      setRows(prevRows => prevRows.map(r => {
        if (secId && r.sectionId === secId) {
          return { ...markChanged(r), brandId: value, variantId: [] };
        }
        return r;
      }));
      return;
    }

    const newRows = rows.map((r, i) => i === index ? { ...r } : r);
    const currentRow = newRows[index];
    currentRow._changedFields = [...new Set([...(currentRow._changedFields || []), field])];

    let prevValue = currentRow[field]; // Capture BEFORE updating
    currentRow[field] = value;

    const syncAndSetRows = (rowsArray) => {
      setRows([...rowsArray]);
    };

    if (field === 'bottleName' || field === 'plainBottle' || field === 'plainBottleId') {
      // Handle both old string-based selection and new ID-based selection
      let valStr = '';
      let plainBottleId = '';

      if (field === 'plainBottleId') {
        if (!value) {
          currentRow.plainBottleId = '';
          currentRow.bottleName = '';
          currentRow.plainBottle = '';
          currentRow.printingTypeId = '';
          currentRow.printingColorId = '';
          currentRow.boxQty = '';
          currentRow.plainStock = 0;
          currentRow.variantId = [];
          currentRow.colour = '';
          syncAndSetRows(newRows);
          return;
        }

        plainBottleId = value;
        let selectedOption = plainBottleOptions.find(opt => opt.value === value);
        if (!selectedOption && typeof value === 'string' && value) {
          selectedOption = plainBottleOptions.find(opt =>
            (opt.label || '').trim().toLowerCase() === value.trim().toLowerCase() ||
            (opt.plainBottleName || '').trim().toLowerCase() === value.trim().toLowerCase()
          );
        }

        if (selectedOption) {
          valStr = selectedOption.plainBottleName || selectedOption.label;
          plainBottleId = selectedOption.value;
          currentRow.plainBottleId = plainBottleId;
          currentRow.bottleName = valStr;
          currentRow.plainBottle = valStr;
        } else {
          valStr = (currentRow.bottleName || value).trim();
          currentRow.plainBottleId = value;
          currentRow.bottleName = valStr;
          currentRow.plainBottle = valStr;
        }

        // Fetch printing type and color from BottleSpec
        try {
          const bottleSpecRes = await API.get('/bottle-spec', {
            params: {
              bottleName: valStr,
              brandId: currentRow.brandId,
              fields: 'printingTypeId,printingColorId'
            }
          });
          if (bottleSpecRes.data?.success && bottleSpecRes.data.data && bottleSpecRes.data.data.length > 0) {
            const spec = bottleSpecRes.data.data[0];
            if (spec.printingTypeId) {
              currentRow.printingTypeId = spec.printingTypeId._id || spec.printingTypeId;
            }
            if (spec.printingColorId) {
              currentRow.printingColorId = spec.printingColorId._id || spec.printingColorId;
            }
          }
        } catch (err) {
          console.error('Failed to fetch printing info from BottleSpec', err);
        }
      } else {
        // Old flow: bottleName/plainBottle string selected
        valStr = (value || '').trim();
        currentRow.bottleName = valStr;
        currentRow.plainBottle = valStr;
      }

      if (!valStr) {
        currentRow.boxQty = '';
        currentRow.plainStock = 0;
        currentRow.variantId = [];
        currentRow.colour = '';
        currentRow.printingTypeId = '';
        currentRow.printingColorId = '';
        syncAndSetRows(newRows);
        return;
      }

      const selectedBottle = (bottlePerBoxes || []).find(b =>
        (b.plainBottleName || b.bottleName || '').trim().toLowerCase() === valStr.toLowerCase() ||
        String(b._id) === String(plainBottleId)
      );
      const groupedNames = new Set([valStr.toUpperCase()]);
      if (selectedBottle) {
        const names = (Array.isArray(selectedBottle.bottleNames) && selectedBottle.bottleNames.length > 0)
          ? selectedBottle.bottleNames
          : [selectedBottle.bottleName || selectedBottle.plainBottleName].filter(Boolean);
        names.forEach(n => groupedNames.add(n.trim().toUpperCase()));
      }

      // Check if currently selected variant is still valid under the new bottleName
      let variantStillValid = false;
      let currentVariantName = '';
      if (currentRow.variantId && currentRow.variantId.length > 0) {
        const prevVar = (variants || []).find(v => (currentRow.variantId || []).includes(v._id) || v._id === currentRow.variantId[0]);
        if (prevVar) {
          currentVariantName = prevVar.variantName;
        }
      }

      if (currentVariantName) {
        const matchingVar = (variants || []).find(v => {
          if (!v.variantName || v.variantName.trim().toUpperCase() !== currentVariantName.trim().toUpperCase()) return false;
          const spec = (bottleSpecs || []).find(bs => bs._id?.toString() === (v.bottleSpecId?._id || v.bottleSpecId)?.toString());
          if (!spec) return false;
          const specBName = (spec.bottleName || '').trim().toUpperCase();
          const isShrenoCompany = (companies || []).some(company =>
            (company._id || company.value || '').toString() ===
            (currentRow.companyId?._id || currentRow.companyId || '').toString() &&
            (company.name || company.label || '').toLowerCase().includes('shreno')
          );
          const variantBrandId = (spec.brandId?._id || spec.brandId || '').toString();
          const selectedBrandId = (currentRow.brandId?._id || currentRow.brandId || '').toString();
          return groupedNames.has(specBName) ||
            (isShrenoCompany && variantBrandId === selectedBrandId);
        });

        if (matchingVar) {
          variantStillValid = true;
          currentRow.variantId = [matchingVar._id];
          if (matchingVar.coatingShade) {
            currentRow.colour = matchingVar.coatingShade;
          }
        }
      }

      if (!variantStillValid) {
        currentRow.variantId = [];
        currentRow.colour = '';
      }

      currentRow.boxQty = selectedBottle && selectedBottle.bottlePerBox ? selectedBottle.bottlePerBox : '';
      const bQty = parseFloat(currentRow.boxQty);
      if (!isNaN(bQty) && bQty > 0) {
        if (currentRow.orderQty !== '' && currentRow.orderQty !== null && currentRow.orderQty !== undefined) {
          currentRow.noOfBoxes = Math.ceil((parseFloat(currentRow.orderQty) || 0) / bQty);
        } else if (currentRow.noOfBoxes !== '' && currentRow.noOfBoxes !== null && currentRow.noOfBoxes !== undefined) {
          currentRow.orderQty = Math.round((parseFloat(currentRow.noOfBoxes) || 0) * bQty);
        }
      }


      if (valStr && currentRow.companyId) {
        try {
          const res = await API.get('/lacquer-plan/stats/computed', {
            params: { bottleName: valStr, companyId: currentRow.companyId, planDate, excludePlanIds: id, includeSelectedStock: true }
          });
          const fetchedLines = res.data?.data?.lines || [];
          const defKeys = fetchedLines.filter(l => l.isDefault).map(l => l.key);
          const activeKeys = defKeys.length > 0 ? defKeys : (fetchedLines.length > 0 ? [fetchedLines[0].key] : []);
          const computedSelectedStock = fetchedLines.length > 0
            ? fetchedLines.filter(l => activeKeys.includes(l.key)).reduce((sum, l) => sum + (Number(l.available) || 0), 0)
            : (res.data?.data?.selectedPlainStock !== undefined ? Number(res.data.data.selectedPlainStock) : (res.data?.success ? res.data.data.plainStock : 0));
          const fetchedStock = Number.isFinite(Number(computedSelectedStock)) ? Number(computedSelectedStock) : 0;
          const fetchedOpeningStock = res.data?.success && res.data.data.openingStock !== undefined ? res.data.data.openingStock : fetchedStock;
          const pk = getPoolKey(currentRow.companyId, valStr, bottlePerBoxes);
          if (pk) {
            setOpeningStockMap(prev => ({
              ...prev,
              [pk]: {
                plainStock: fetchedStock,
                selectedPlainStock: fetchedStock,
                openingStock: Number.isFinite(Number(fetchedOpeningStock)) ? Number(fetchedOpeningStock) : 0,
                sources: res.data?.data?.sources || [],
                lines: fetchedLines,
                hasConnections: res.data?.data?.hasConnections || false,
                connectedBottles: res.data?.data?.connectedBottles || [],
                hasSuppliers: res.data?.data?.hasSuppliers || false,
                eligibleSuppliers: res.data?.data?.eligibleSuppliers || [],
                eligibleIncomingCompanies: res.data?.data?.eligibleIncomingCompanies || []
              }
            }));
          }
          currentRow.plainStock = fetchedStock;

        } catch (err) {
          console.error("Failed to fetch plain stock", err);
        }
      } else {
        currentRow.plainStock = 0;
      }

      currentRow.balanceToMake = getBalanceToMake(
        parseFloat(currentRow.orderQty) || 0,
        parseFloat(currentRow.coatedQty) || 0
      );

      // Propagate bottle change to sibling rows in the same section bottle group
      const oldBottleUpper = (prevValue || '').trim().toUpperCase();
      newRows.forEach((r, rIdx) => {
        if (rIdx !== index && r.sectionId === currentRow.sectionId) {
          const rBottleUpper = (r.plainBottle || r.bottleName || '').trim().toUpperCase();
          if (!rBottleUpper || (oldBottleUpper && rBottleUpper === oldBottleUpper)) {
            r.plainBottleId = currentRow.plainBottleId;
            r.bottleName = currentRow.bottleName;
            r.plainBottle = currentRow.plainBottle;
            r.boxQty = currentRow.boxQty;
            r.plainStock = currentRow.plainStock;
            r.printingTypeId = currentRow.printingTypeId;
            r.printingColorId = currentRow.printingColorId;
          }
        }
      });
    }

    if (field === 'boxQty') {
      const boxQty = parseFloat(value);
      const curBottleUpper = (currentRow.plainBottle || currentRow.bottleName || '').trim().toUpperCase();
      newRows.forEach((r) => {
        if (r.sectionId === currentRow.sectionId) {
          const rBottleUpper = (r.plainBottle || r.bottleName || '').trim().toUpperCase();
          if (!curBottleUpper || rBottleUpper === curBottleUpper) {
            r.boxQty = value;
            if (!isNaN(boxQty) && boxQty > 0) {
              if (r.orderQty !== '' && r.orderQty !== null && r.orderQty !== undefined) {
                const orderQty = parseFloat(r.orderQty) || 0;
                r.noOfBoxes = Math.ceil(orderQty / boxQty);
              } else if (r.noOfBoxes !== '' && r.noOfBoxes !== null && r.noOfBoxes !== undefined) {
                const noOfBoxes = parseFloat(r.noOfBoxes) || 0;
                r.orderQty = Math.round(noOfBoxes * boxQty);
              }
            }
          }
        }
      });
    }

    if (field === 'noOfBoxes') {
      const valStr = String(value ?? '').trim();
      if (valStr === '') {
        currentRow.noOfBoxes = '';
        currentRow.orderQty = '';
      } else {
        const noOfBoxes = parseFloat(valStr) || 0;
        const boxQty = parseFloat(currentRow.boxQty);
        if (!isNaN(noOfBoxes) && !isNaN(boxQty) && boxQty > 0) {
          currentRow.orderQty = Math.round(noOfBoxes * boxQty);
        }
      }
    }

    if (field === 'orderQty') {
      const orderQty = parseFloat(value) || 0;
      const boxQty = parseFloat(currentRow.boxQty);
      if (!isNaN(orderQty) && !isNaN(boxQty) && boxQty > 0) {
        currentRow.noOfBoxes = Math.ceil(orderQty / boxQty);
      }
      const coatedQty = parseFloat(currentRow.coatedQty);
      currentRow.balanceToMake = getBalanceToMake(orderQty, !isNaN(coatedQty) ? coatedQty : 0);
    }

    if (field === 'coatedQty') {
      let newCoatedQty = parseFloat(value);
      if (isNaN(newCoatedQty)) newCoatedQty = 0;
      currentRow.coatedQty = value === '' ? '' : newCoatedQty;
      const orderQty = parseFloat(currentRow.orderQty);
      currentRow.balanceToMake = getBalanceToMake(!isNaN(orderQty) ? orderQty : 0, newCoatedQty);

      const pk = getPoolKey(currentRow.companyId, currentRow.bottleName || currentRow.plainBottle, bottlePerBoxes);
      const pData = openingStockMap[pk] || {};
      const aKeys = getActiveLineKeys(pk, pData, currentRow, poolLinesMap, poolSourcesMap, companies);
      const cLines = (pData?.lines && pData.lines.length > 0) ? pData.lines.filter(l => aKeys.includes(l.key)) : [];
      if (cLines.length > 0) {
        currentRow.stockAllocation = createLineAllocation(newCoatedQty, cLines);
      } else {
        const sources = poolSourcesMap[pk] || currentRow.stockSources || [currentRow.companyId];
        if (sources.length > 0) {
          currentRow.stockAllocation = createSourceAllocation(newCoatedQty, sources, currentRow.companyId);
        }
      }
    }

    if (field === 'colour') {
      const companyName = (companies || []).find(c => (c._id || c)?.toString() === (currentRow.companyId?._id || currentRow.companyId)?.toString())?.name || '';
      const isShrenoRow = companyName.toLowerCase().includes('shreno');
      const selectedShades = Array.isArray(value)
        ? value.map(v => String(v).trim()).filter(Boolean)
        : (typeof value === 'string' ? [value.trim()].filter(Boolean) : []);

      currentRow.colourSelection = selectedShades;
      if (isShrenoRow && Array.isArray(value)) {
        const orderedShades = [...new Set(selectedShades)];
        const nextRows = [...rows];
        if (orderedShades.length === 0) {
          nextRows[index] = {
            ...markChanged(nextRows[index]),
            colour: '',
            colourSelection: [],
            variantId: [],
            variantName: '',
            importedVariantName: '',
            _originalVariantId: '',
            _changedFields: [...new Set([...(nextRows[index]._changedFields || []), 'colour', 'variantId'])]
          };
          setRows(nextRows);
          return;
        }

        const firstShade = orderedShades[0];
        nextRows[index] = {
          ...markChanged(nextRows[index]),
          colour: firstShade,
          colourSelection: [firstShade],
          variantId: [],
          variantName: '',
          importedVariantName: '',
          _originalVariantId: '',
          _changedFields: [...new Set([...(nextRows[index]._changedFields || []), 'colour', 'variantId'])]
        };

        const extraRows = orderedShades.slice(1).map((shade) => ({
          ...nextRows[index],
          colour: shade,
          colourSelection: [shade],
          variantId: [],
          orderQty: nextRows[index].orderQty || '',
          noOfBoxes: nextRows[index].noOfBoxes || '',
          coatedQty: nextRows[index].coatedQty || '',
          balanceToMake: nextRows[index].balanceToMake || '',
          dispatchBalance: nextRows[index].dispatchBalance || 0,
          soldQty: nextRows[index].soldQty || 0,
          remarks: nextRows[index].remarks || '',
          sectionId: nextRows[index].sectionId,
          companyId: nextRows[index].companyId,
          brandId: nextRows[index].brandId,
          bottleName: nextRows[index].bottleName,
          plainBottle: nextRows[index].plainBottle,
          plainBottleId: nextRows[index].plainBottleId,
          process: nextRows[index].process,
          boxQty: nextRows[index].boxQty,
          plainStock: nextRows[index].plainStock,
          readyBoxes: nextRows[index].readyBoxes || '',
          coatingShade: shade,
        }));

        nextRows.splice(index + 1, 0, ...extraRows);
        setRows(nextRows);
        return;
      }

      currentRow.variantId = [];
      currentRow.colour = selectedShades[0] || '';

      currentRow.balanceToMake = getBalanceToMake(
        parseFloat(currentRow.orderQty) || 0,
        parseFloat(currentRow.coatedQty) || 0
      );
    }

    if (field === 'variantId') {
      const rowsToAdd = [];
      if (!value || value.length === 0) {
        currentRow.variantId = [];
        const companyName = (companies || []).find(c => (c._id || c)?.toString() === (currentRow.companyId?._id || currentRow.companyId)?.toString())?.name || '';
        if (companyName.toLowerCase().includes('shreno')) {
          currentRow.variantName = '';
          currentRow.importedVariantName = '';
          currentRow._originalVariantId = '';
          const selectedShades = Array.isArray(currentRow.colourSelection)
            ? currentRow.colourSelection.filter(Boolean)
            : [];
          currentRow.colourSelection = selectedShades.length
            ? selectedShades
            : (currentRow.colour ? [currentRow.colour] : []);
          currentRow.colour = currentRow.colour || currentRow.colourSelection[0] || '';
        } else {
          currentRow.colour = '';
        }
        currentRow.coatedQty = '';
        currentRow.balanceToMake = '';
      } else if (value.length > 1) {
        currentRow.variantId = [value[0]];

        let firstBottleName = currentRow.bottleName;
        const firstVariant = (variants || []).find(v => v._id === value[0]);
        if (firstVariant) {
          currentRow.variantName = firstVariant.variantName;
          currentRow.importedVariantName = '';
          currentRow._originalVariantId = String(firstVariant._id);
          if (firstVariant.coatingShade) {
            currentRow.colour = firstVariant.coatingShade;
          }
          if (!firstBottleName) {
            const spec = (bottleSpecs || []).find(bs => bs._id?.toString() === (firstVariant.bottleSpecId?._id || firstVariant.bottleSpecId)?.toString());
            if (spec && spec.bottleName) {
              let derivedPlain = spec.bottleName.toUpperCase();
              const foundBox = (bottlePerBoxes || []).find(b => {
                const names = (Array.isArray(b.bottleNames) && b.bottleNames.length > 0)
                  ? b.bottleNames
                  : [b.bottleName || b.plainBottleName].filter(Boolean);
                return names.map(n => n.trim().toUpperCase()).includes(derivedPlain);
              });
              if (foundBox) {
                derivedPlain = (foundBox.plainBottleName || foundBox.bottleName).trim().toUpperCase();
              }
              firstBottleName = derivedPlain;
              currentRow.bottleName = derivedPlain;
              currentRow.plainBottle = derivedPlain;
              if (foundBox && foundBox._id) {
                currentRow.plainBottleId = foundBox._id;
              }
              const selectedBottle = foundBox || (bottlePerBoxes || []).find(b =>
                (b.plainBottleName || b.bottleName || '').trim().toUpperCase() === derivedPlain
              );
              if (selectedBottle && selectedBottle.bottlePerBox) {
                currentRow.boxQty = selectedBottle.bottlePerBox;
              }
            }
          }
        }

        for (let i = 1; i < value.length; i++) {
          const vid = value[i];
          const selVar = (variants || []).find(v => v._id === vid);

          const clonedRow = {
            ...currentRow,
            sectionId: currentRow.sectionId,
            groupKey: currentRow.groupKey,
            bottleName: firstBottleName || currentRow.bottleName || '',
            plainBottle: firstBottleName || currentRow.plainBottle || currentRow.bottleName || '',
            plainBottleId: currentRow.plainBottleId || '',
            variantId: [vid],
            variantName: selVar?.variantName || currentRow.variantName,
            importedVariantName: '',
            _originalVariantId: String(vid),
            colour: selVar?.coatingShade || '',
            boxQty: currentRow.boxQty,
            plainStock: currentRow.plainStock,
            orderQty: '',
            noOfBoxes: '',
            coatedQty: '',
            balanceToMake: '',
            dispatchBalance: 0,
            soldQty: 0,
            remarks: ''
          };
          delete clonedRow._id;
          rowsToAdd.push(clonedRow);
        }

        newRows.splice(index + 1, 0, ...rowsToAdd);
      } else {
        const firstVal = value[0];
        currentRow.variantId = [firstVal];
        const selectedVariant = (variants || []).find(v => v._id === firstVal);
        if (selectedVariant) {
          currentRow.variantName = selectedVariant.variantName;
          currentRow.importedVariantName = '';
          currentRow._originalVariantId = String(selectedVariant._id);
          if (selectedVariant.coatingShade) {
            currentRow.colour = selectedVariant.coatingShade;
          }
          if (!currentRow.bottleName) {
            const spec = (bottleSpecs || []).find(bs => bs._id?.toString() === (selectedVariant.bottleSpecId?._id || selectedVariant.bottleSpecId)?.toString());
            if (spec && spec.bottleName) {
              let derivedPlain = spec.bottleName.toUpperCase();
              const foundBox = (bottlePerBoxes || []).find(b => {
                const names = (Array.isArray(b.bottleNames) && b.bottleNames.length > 0)
                  ? b.bottleNames
                  : [b.bottleName || b.plainBottleName].filter(Boolean);
                return names.map(n => n.trim().toUpperCase()).includes(derivedPlain);
              });
              if (foundBox) {
                derivedPlain = (foundBox.plainBottleName || foundBox.bottleName).trim().toUpperCase();
              }
              currentRow.bottleName = derivedPlain;
              currentRow.plainBottle = derivedPlain;
              if (foundBox && foundBox._id) {
                currentRow.plainBottleId = foundBox._id;
              }
              const selectedBottle = foundBox || (bottlePerBoxes || []).find(b =>
                (b.plainBottleName || b.bottleName || '').trim().toUpperCase() === derivedPlain
              );
              if (selectedBottle && selectedBottle.bottlePerBox) {
                currentRow.boxQty = selectedBottle.bottlePerBox;
              }
            }
          }
        }
      }

      // Immediately commit rows so UI updates without waiting for network
      syncAndSetRows(newRows);

      // Asynchronously fetch plainStock for currentRow if needed
      if (currentRow.bottleName && currentRow.companyId) {
        const excludeIdsStr = groupPlanIds.length > 0 ? groupPlanIds.join(',') : id;
        const stockPoolKey = getPoolKey(currentRow.companyId, currentRow.bottleName, bottlePerBoxes);
        const stockSources = poolSourcesMap[stockPoolKey] || currentRow.stockSources || [currentRow.companyId];
        API.get('/lacquer-plan/stats/computed', {
          params: {
            bottleName: currentRow.bottleName,
            companyId: currentRow.companyId,
            planDate,
            stockSources: stockSources.map(source => (source?._id || source).toString()).join(','),
            excludePlanIds: excludeIdsStr
          }
        }).then(res => {
          if (res.data?.success) {
            const fetchedStock = res.data.data.plainStock !== undefined ? res.data.data.plainStock : 0;
            const fetchedOpeningStock = res.data.data.openingStock !== undefined ? res.data.data.openingStock : fetchedStock;
            const pk = getPoolKey(currentRow.companyId, currentRow.bottleName || currentRow.plainBottle, bottlePerBoxes);
            if (pk) {
              setOpeningStockMap(prev => ({
                ...prev,
                [pk]: {
                  plainStock: Number.isFinite(Number(fetchedStock)) ? Number(fetchedStock) : 0,
                  openingStock: Number.isFinite(Number(fetchedOpeningStock)) ? Number(fetchedOpeningStock) : 0,
                  sources: res.data?.data?.sources || [],
                  lines: res.data?.data?.lines || [],
                  hasConnections: res.data?.data?.hasConnections || false,
                  connectedBottles: res.data?.data?.connectedBottles || [],
                  hasSuppliers: res.data?.data?.hasSuppliers || false,
                  eligibleSuppliers: res.data?.data?.eligibleSuppliers || [],
                  eligibleIncomingCompanies: res.data?.data?.eligibleIncomingCompanies || []
                }
              }));
            }
            setRows(currentRows => {
              const rArray = [...currentRows];
              if (rArray[index]) {
                rArray[index] = { ...rArray[index], plainStock: fetchedStock };
              }
              return rArray;
            });
          }
        }).catch(console.error);
      }

      // Asynchronously fetch plainStock for any cloned rows in rowsToAdd
      if (rowsToAdd.length > 0) {
        const excludeIdsStr = groupPlanIds.length > 0 ? groupPlanIds.join(',') : id;
        rowsToAdd.forEach(clonedRow => {
          const vid = clonedRow.variantId[0];
          if (clonedRow.bottleName && clonedRow.companyId) {
            const stockPoolKey = getPoolKey(clonedRow.companyId, clonedRow.bottleName, bottlePerBoxes);
            const stockSources = poolSourcesMap[stockPoolKey] || clonedRow.stockSources || [clonedRow.companyId];
            API.get('/lacquer-plan/stats/computed', {
              params: {
                bottleName: clonedRow.bottleName,
                companyId: clonedRow.companyId,
                brandId: clonedRow.brandId,
                colour: clonedRow.colour,
                planDate,
                stockSources: stockSources.map(source => (source?._id || source).toString()).join(','),
                excludePlanIds: excludeIdsStr
              }
            }).then(res => {
              if (res.data?.success) {
                setRows(currentRows => {
                  const rArray = [...currentRows];
                  const targetRow = rArray.find(r => r.variantId && r.variantId[0] === vid && r.bottleName === clonedRow.bottleName);
                  if (targetRow) {
                    targetRow.plainStock = res.data.data.plainStock !== undefined ? res.data.data.plainStock : targetRow.plainStock;
                  }
                  return rArray;
                });
              }
            }).catch(console.error);
          }
        });
      }
      return;
    }

    // Commit rows for all other fields
    syncAndSetRows(newRows);
  };

  const resolveImportedSectionChange = async (sectionId, companyId, brandId, changedField) => {
    const sectionRows = rows.filter(row => row.sectionId === sectionId);
    const resolvedCompanyId = changedField === 'companyId'
      ? companyId
      : (companyId || sectionRows.find(row => row.companyId)?.companyId || '');
    const changedRows = rows.map(row => {
      if (row.sectionId !== sectionId) return row;
      const changed = {
        ...row,
        companyId: resolvedCompanyId,
        brandId,
        _changedFields: [...new Set([...(row._changedFields || []), changedField])]
      };
      return changed;
    });
    const changedSectionRows = changedRows.filter(row => row.sectionId === sectionId);
    try {
      setResolverError('');
      const response = await API.post('/lacquer-plan/resolve-variants', {
        rows: changedSectionRows.map(row => ({
          companyId: resolvedCompanyId,
          brandId: row.brandId || null,
          brandName: row.brandName,
          plainBottleId: row.plainBottleId,
          bottleName: row.bottleName || row.plainBottle || '',
          variantId: row._originalVariantId || row.variantId?.[0] || null,
          variantName: row.importedVariantName || row.variantName,
          coatingShade: row.colour || row.coatingShade || ''
        }))
      });
      if (!response.data?.success || !Array.isArray(response.data.data)) {
        throw new Error(response.data?.message || 'Variant resolution returned an invalid response.');
      }
      let sectionIndex = 0;
      const resolvedRows = changedRows.map(row => {
        if (row.sectionId !== sectionId) return row;
        const resolution = response.data.data[sectionIndex++];
        const resolvedBrandId = row.brandId || resolution.resolvedBrandId || '';
        const matchedBrand = (brands || []).find(item => String(item._id) === String(resolvedBrandId));
        return {
          ...row,
          brandId: resolvedBrandId,
          displayBrandName: matchedBrand?.name || resolution.resolvedBrandName || row.brandName || '',
          brandNotInMaster: !resolvedBrandId,
          variantId: resolution.resolvedVariantId ? [String(resolution.resolvedVariantId)] : [],
          variantName: resolution.resolvedVariantName || row.importedVariantName || row.variantName,
          variantNotInMaster: Boolean(resolution.variantNotInMaster),
          variantLinkedToDifferentBottle: Boolean(resolution.variantLinkedToDifferentBottle),
          variantWrongCompanyOrBrand: Boolean(resolution.variantWrongCompanyOrBrand),
          variantAmbiguous: Boolean(resolution.variantAmbiguous),
          variantReason: resolution.variantResolutionReason || '',
          variantStoredIdRejectedReason: resolution.variantStoredIdRejectedReason || null,
          variantMatchedBy: resolution.variantMatchedBy || '',
          matchedVariantName: resolution.matchedVariantName || '',
          variantMatchedByShade: Boolean(resolution.variantMatchedByShade)
        };
      });
      setRows(resolvedRows);
    } catch (error) {
      console.error('Failed to resolve imported Lacquer variants after company/brand change:', error);
      setResolverError(error.response?.data?.message || error.message || 'Failed to resolve variants after changing company or brand.');
    }
  };

  const handleSaveMissingSpec = async () => {
    if (!missingSpecData.bottleName) return;
    setCreatingSpec(true);
    try {
      await API.post('/bottle-spec', {
        brandId: missingSpecData.brandId,
        bottleName: missingSpecData.bottleName,
        code: missingSpecData.code,
        printingTypeId: missingSpecData.printingTypeId,
        printingColorId: missingSpecData.printingColorId,
        isCoating: true,
        status: true
      });

      if (missingSpecData.bottlePerBox) {
        await API.post('/bottle-per-box', {
          bottleName: missingSpecData.bottleName,
          bottlePerBox: missingSpecData.bottlePerBox,
          status: true
        });
      }

      await dispatch(fetchBottleSpecs({ pagination: 'false', type: 'all' })).unwrap();
      await dispatch(fetchBottlePerBoxes({ pagination: 'false' })).unwrap();

      Swal.fire({
        icon: 'success',
        title: 'Specs Created',
        text: `"${missingSpecData.bottleName}" spec created for ${missingSpecData.brandName}!`,
        toast: true,
        position: 'top-end',
        showConfirmButton: false,
        timer: 3000
      });

      setShowMissingSpecModal(false);

      if (missingSpecData.rowIndex !== null) {
        const newRows = [...rows];
        const currentRow = newRows[missingSpecData.rowIndex];
        currentRow.bottleName = missingSpecData.bottleName.toUpperCase();
        currentRow.variantId = [];
        currentRow.colour = '';
        currentRow.plainStock = 0;
        currentRow.boxQty = missingSpecData.bottlePerBox || '';
        setRows(newRows);
      }

    } catch (err) {
      Swal.fire('Error', err.response?.data?.message || err.message || 'Failed to create specs', 'error');
    } finally {
      setCreatingSpec(false);
    }
  };

  const handleSaveMissingPlainBottle = async () => {
    if (!missingPlainBottleData.bottleName || !missingPlainBottleData.bottleName.trim()) {
      Swal.fire('Error', 'Please enter a Plain Bottle name', 'error');
      return;
    }
    setCreatingSpec(true);
    try {
      const bottleNameVal = missingPlainBottleData.bottleName.trim();
      const bpbValue = missingPlainBottleData.bottlePerBox !== '' && missingPlainBottleData.bottlePerBox !== null && missingPlainBottleData.bottlePerBox !== undefined
        ? Number(missingPlainBottleData.bottlePerBox)
        : null;

      // 1. Create / upsert bottle-per-box with brand & printing info
      const bpbRes = await API.post('/bottle-per-box', {
        bottleName: bottleNameVal,
        plainBottleName: bottleNameVal,
        bottleNames: [bottleNameVal],
        bottlePerBox: bpbValue,
        brandId: missingPlainBottleData.brandId || undefined,
        printingTypeId: missingPlainBottleData.printingTypeId || undefined,
        printingColorId: missingPlainBottleData.printingColorId || undefined,
        status: true
      });

      // 2. Also ensure BottleSpec is explicitly created or upserted if brandId is available
      if (missingPlainBottleData.brandId) {
        try {
          await API.post('/bottle-spec', {
            brandId: missingPlainBottleData.brandId,
            bottleName: bottleNameVal,
            printingTypeId: missingPlainBottleData.printingTypeId || null,
            printingColorId: missingPlainBottleData.printingColorId || null,
            bottlePerBox: bpbValue,
            isCoating: true,
            isPrinting: true,
            status: true,
            upsert: true
          });
        } catch (specErr) {
          console.warn('Could not create/update bottle spec from plain bottle modal:', specErr);
        }
      }

      // 3. Refresh both bottlePerBoxes and bottleSpecs
      await Promise.all([
        dispatch(fetchBottlePerBoxes({ pagination: 'false' })).unwrap(),
        dispatch(fetchBottleSpecs({ pagination: 'false', type: 'all' })).unwrap()
      ]);

      Swal.fire({
        icon: 'success',
        title: 'Plain Bottle Created',
        text: `"${bottleNameVal}" created successfully for ${missingPlainBottleData.companyName || 'plan'}!`,
        showConfirmButton: false,
        timer: 2500,
        toast: true,
        position: 'top-end',
      });

      setShowMissingPlainBottleModal(false);

      const missingVarRows = rows.filter(r => !r.variantId);
      if (missingVarRows.length > 0) {
        const missingNames = missingVarRows.map(r => r.variantName || r.importedVariantName || 'Variant').join(', ');
        const vRes = await Swal.fire({
          icon: 'warning',
          title: missingVarRows.length > 1 ? 'Variants Not Found!' : 'Variant Not Found!',
          text: `Variant(s) ${missingNames} not found for "${bottleNameVal}". Please add them to continue.`,
          showCancelButton: true,
          confirmButtonText: '+ Add Variant',
          cancelButtonText: 'Cancel',
        });
        if (vRes.isConfirmed) {
          const firstMissingIdx = rows.findIndex(r => !r.variantId && r.variantName);
          const targetR = rows[firstMissingIdx] || rows[0];
          navigate('/variants/add', {
            state: {
              returnTo: window.location.pathname,
              savedRows: rows,
              rowIndex: firstMissingIdx >= 0 ? firstMissingIdx : 0,
              companyId: targetR?.companyId || missingPlainBottleData.companyId,
              brandId: targetR?.brandId || missingPlainBottleData.brandId,
              bottleName: bottleNameVal,
              variantName: targetR?.variantName || '',
              coatingShade: targetR?.colour || targetR?.coatingShade || '',
              planDate,
            },
          });
          return;
        }
      }

      if (missingPlainBottleData.rowIndex !== undefined && missingPlainBottleData.rowIndex !== null) {
        const targetBottleId = bpbRes.data?.data?._id || bottleNameVal;
        const targetRowIndex = missingPlainBottleData.rowIndex;
        const targetRow = rows[targetRowIndex];
        const sectionId = targetRow?.sectionId || targetRow?.groupKey;
        const compId = targetRow?.companyId || missingPlainBottleData.companyId;

        let fetchedStock = 0;
        let fetchedOpeningStock = 0;
        if (bottleNameVal && compId) {
          try {
            const res = await API.get('/lacquer-plan/stats/computed', {
              params: { bottleName: bottleNameVal, companyId: compId, planDate }
            });
            if (res.data?.success) {
              fetchedStock = res.data.data.plainStock || 0;
              fetchedOpeningStock = res.data.data.openingStock !== undefined ? res.data.data.openingStock : fetchedStock;
              const pk = getPoolKey(compId, bottleNameVal, [{ plainBottleName: bottleNameVal, bottleName: bottleNameVal, _id: targetBottleId }]);
              if (pk) {
                setOpeningStockMap(prev => ({
                  ...prev,
                  [pk]: {
                    plainStock: Number.isFinite(Number(fetchedStock)) ? Number(fetchedStock) : 0,
                    openingStock: Number.isFinite(Number(fetchedOpeningStock)) ? Number(fetchedOpeningStock) : 0
                  }
                }));
              }
            }
          } catch (stkErr) {
            console.error('Failed to fetch stock for new plain bottle', stkErr);
          }
        }

        setRows(prevRows => {
          return prevRows.map((r, rIdx) => {
            const isTargetRow = rIdx === targetRowIndex;
            const isSibling = sectionId && (r.sectionId === sectionId || r.groupKey === sectionId);
            if (isTargetRow || isSibling) {
              const updated = {
                ...r,
                brandId: missingPlainBottleData.brandId || r.brandId,
                brandName: missingPlainBottleData.brandName || r.brandName,
                plainBottleId: targetBottleId,
                bottleName: bottleNameVal,
                plainBottle: bottleNameVal,
                boxQty: bpbValue !== null ? bpbValue : r.boxQty,
                printingTypeId: missingPlainBottleData.printingTypeId || r.printingTypeId,
                printingColorId: missingPlainBottleData.printingColorId || r.printingColorId,
                plainStock: fetchedStock
              };
              if (isTargetRow) {
                updated.variantId = [];
                updated.colour = '';
              }
              return updated;
            }
            return r;
          });
        });
      }

    } catch (error) {
      console.error('Error creating plain bottle:', error);
      Swal.fire({ icon: 'error', title: 'Error', text: error.response?.data?.message || 'Failed to create plain bottle' });
    } finally {
      setCreatingSpec(false);
    }
  };

  const handleCreatePrintingTypeForPlainBottle = async (inputValue) => {
    if (!inputValue || !inputValue.trim()) return;
    const name = inputValue.trim();
    const existing = (printingTypes || []).find(t => t.name?.trim().toLowerCase() === name.toLowerCase());
    if (existing) {
      setMissingPlainBottleData(prev => ({ ...prev, printingTypeId: existing._id }));
      return;
    }
    try {
      const res = await API.post('/printing-type', { name, status: true });
      if (res.data?._id) {
        setMissingPlainBottleData(prev => ({ ...prev, printingTypeId: res.data._id }));
        dispatch(fetchPrintingTypes({ pagination: 'false' }));
        Swal.fire({ icon: 'success', title: 'Printing Type Created', text: `Created "${name}"`, timer: 1500, showConfirmButton: false, toast: true, position: 'top-end' });
      }
    } catch (err) {
      console.error('Error creating printing type:', err);
      Swal.fire('Error', err.response?.data?.message || err.response?.data || err.message || 'Failed to create printing type', 'error');
    }
  };

  const handleCreatePrintingColorForPlainBottle = async (inputValue) => {
    if (!inputValue || !inputValue.trim()) return;
    const name = inputValue.trim();
    const existing = (printingColors || []).find(c => c.name?.trim().toLowerCase() === name.toLowerCase());
    if (existing) {
      setMissingPlainBottleData(prev => ({ ...prev, printingColorId: existing._id }));
      return;
    }
    const pTypeId = missingPlainBottleData.printingTypeId || (printingTypes && printingTypes[0]?._id);
    if (!pTypeId) {
      return Swal.fire('Notice', 'Please select or create a Printing Type first.', 'info');
    }
    try {
      const res = await API.post('/printing-color', { printingTypeId: pTypeId, name, status: true });
      if (res.data?._id) {
        setMissingPlainBottleData(prev => ({ ...prev, printingColorId: res.data._id }));
        dispatch(fetchPrintingColors({ pagination: 'false' }));
        Swal.fire({ icon: 'success', title: 'Printing Color Created', text: `Created "${name}"`, timer: 1500, showConfirmButton: false, toast: true, position: 'top-end' });
      }
    } catch (err) {
      console.error('Error creating printing color:', err);
      Swal.fire('Error', err.response?.data?.message || err.response?.data || err.message || 'Failed to create printing color', 'error');
    }
  };

  const handleCreatePrintingTypeForSpec = async (inputValue) => {
    if (!inputValue || !inputValue.trim()) return;
    const name = inputValue.trim();
    const existing = (printingTypes || []).find(t => t.name?.trim().toLowerCase() === name.toLowerCase());
    if (existing) {
      setMissingSpecData(prev => ({ ...prev, printingTypeId: existing._id }));
      return;
    }
    try {
      const res = await API.post('/printing-type', { name, status: true });
      if (res.data?._id) {
        setMissingSpecData(prev => ({ ...prev, printingTypeId: res.data._id }));
        dispatch(fetchPrintingTypes({ pagination: 'false' }));
        Swal.fire({ icon: 'success', title: 'Printing Type Created', text: `Created "${name}"`, timer: 1500, showConfirmButton: false, toast: true, position: 'top-end' });
      }
    } catch (err) {
      console.error('Error creating printing type:', err);
      Swal.fire('Error', err.response?.data?.message || err.response?.data || err.message || 'Failed to create printing type', 'error');
    }
  };

  const handleCreatePrintingColorForSpec = async (inputValue) => {
    if (!inputValue || !inputValue.trim()) return;
    const name = inputValue.trim();
    const existing = (printingColors || []).find(c => c.name?.trim().toLowerCase() === name.toLowerCase());
    if (existing) {
      setMissingSpecData(prev => ({ ...prev, printingColorId: existing._id }));
      return;
    }
    const pTypeId = missingSpecData.printingTypeId || (printingTypes && printingTypes[0]?._id);
    if (!pTypeId) {
      return Swal.fire('Notice', 'Please select or create a Printing Type first.', 'info');
    }
    try {
      const res = await API.post('/printing-color', { printingTypeId: pTypeId, name, status: true });
      if (res.data?._id) {
        setMissingSpecData(prev => ({ ...prev, printingColorId: res.data._id }));
        dispatch(fetchPrintingColors({ pagination: 'false' }));
        Swal.fire({ icon: 'success', title: 'Printing Color Created', text: `Created "${name}"`, timer: 1500, showConfirmButton: false, toast: true, position: 'top-end' });
      }
    } catch (err) {
      console.error('Error creating printing color:', err);
      Swal.fire('Error', err.response?.data?.message || err.response?.data || err.message || 'Failed to create printing color', 'error');
    }
  };

  const handleAddVariantClick = (bottleName, brandId, rowIndex, colour) => {
    let existingSpec = (bottleSpecs || []).find(bs => bs.bottleName === bottleName && (bs.brandId?._id || bs.brandId)?.toString() === brandId?.toString());

    if (!existingSpec && bottleName) {
      const selectedBottle = (bottlePerBoxes || []).find(b =>
        (b.plainBottleName || b.bottleName || '').trim().toLowerCase() === bottleName.toLowerCase()
      );
      const groupedNames = new Set([bottleName.toUpperCase()]);
      if (selectedBottle) {
        const names = (Array.isArray(selectedBottle.bottleNames) && selectedBottle.bottleNames.length > 0)
          ? selectedBottle.bottleNames
          : [selectedBottle.bottleName || selectedBottle.plainBottleName].filter(Boolean);
        names.forEach(n => groupedNames.add(n.trim().toUpperCase()));
      }
      existingSpec = (bottleSpecs || []).find(bs =>
        (bs.brandId?._id || bs.brandId)?.toString() === brandId?.toString() &&
        groupedNames.has((bs.bottleName || '').trim().toUpperCase())
      );
    }

    let specId = existingSpec ? existingSpec._id : null;

    if (!existingSpec) {
      return Swal.fire('Error', 'Please save the bottle spec first.', 'error');
    }

    navigate('/variants/add', {
      state: {
        autoSelectSpecId: specId,
        autoSelectCoatingShade: colour || '',
        coatingShade: colour || '',
        variantName: rows[rowIndex]?.variantName || '',
        returnTo: `/lacquer-plan/edit/${id}`,
        savedRows: rows,
        rowIndex: rowIndex,
        companyId: rows[rowIndex]?.companyId,
        brandId: rows[rowIndex]?.brandId,
        planDate
      }
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();

    if (rows.some(r => !r.companyId || !r.brandId)) {
      return Swal.fire('Error', 'Please select Company and Brand for all sections.', 'error');
    }

    for (const pk of Object.keys(poolDerivedStats)) {
      const pool = poolDerivedStats[pk];
      if (pool && pool.isCoatedExceeded) {
        Swal.fire({
          icon: 'error',
          title: 'Coating Completed Qty Exceeds Available Stock',
          text: `Only ${pool.baseStock} bottles available for ${pool.plainBottleName}.`,
          confirmButtonColor: '#d33'
        });
        return;
      }
    }

    // Validate per-row stock splits for multiple sources / connected bottles
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const r = rows[rIdx];
      if (!r.bottleName) continue;
      const rPk = getPoolKey(r.companyId, r.bottleName, bottlePerBoxes);
      const pData = openingStockMap[rPk] || {};
      const activeLineKeys = getActiveLineKeys(rPk, pData, r, poolLinesMap, poolSourcesMap, companies);
      let checkedLines = [];
      if (pData?.lines && pData.lines.length > 0) {
        checkedLines = pData.lines.filter(l => activeLineKeys.includes(l.key));
      } else {
        const sList = pData?.sources || [];
        const curRowComp = (r.companyId?._id || r.companyId)?.toString();
        const sSources = (poolSourcesMap[rPk] || r.stockSources || [curRowComp]).map(s => (s?._id || s)?.toString());
        checkedLines = sList
          .filter(s => {
            const idStr = (s.companyId?._id || s.companyId)?.toString();
            return activeLineKeys.includes(idStr) || sSources.includes(idStr);
          })
          .map(s => {
            const sId = (s.companyId?._id || s.companyId)?.toString();
            const sName = s.companyName || 'Source';
            const bpb = Number(r?.boxQty) || null;
            return {
              key: sId,
              companyId: sId,
              companyName: sName,
              label: sName,
              available: Number(s.available) || 0,
              bottlePerBox: bpb,
              hasMaster: true
            };
          });
      }

      const q = Number(r.coatedQty) || 0;
      const alloc = Array.isArray(r.stockAllocation) ? r.stockAllocation : [];
      const carriedAlloc = Array.isArray(r.carriedStockAllocation) ? r.carriedStockAllocation : [];
      const splits = Array.isArray(r.bottleSplits) ? r.bottleSplits : [];
      const isUneditedImport = (Boolean(r.importedFromId) || Number(r.carriedFromCoatedQty || 0) > 0) && !r.isEditedAfterImport;

      if (checkedLines.length >= 2) {
        let sum = 0;
        for (let lIdx = 0; lIdx < checkedLines.length; lIdx++) {
          const line = checkedLines[lIdx];
          const partObj = alloc.find(a => (
            (a.companyId?._id || a.companyId)?.toString() === line.companyId &&
            (!line.bottleId || (a.bottleId?._id || a.bottleId)?.toString() === line.bottleId || (a.bottleName && line.bottleName && a.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase()))
          )) || (alloc.length === checkedLines.length && !alloc[0]?.bottleId && !alloc[0]?.bottleName ? alloc[lIdx] : null)
            || (splits.find(s => (s.bottleId?._id || s.bottleId)?.toString() === line.bottleId || (s.bottleName && line.bottleName && s.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase())));
          const carriedPartObj = carriedAlloc.find(ca => (
            (ca.companyId?._id || ca.companyId)?.toString() === line.companyId &&
            (!line.bottleId || (ca.bottleId?._id || ca.bottleId)?.toString() === line.bottleId || (ca.bottleName && line.bottleName && ca.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase()))
          )) || (carriedAlloc.length === checkedLines.length && !carriedAlloc[0]?.bottleId && !carriedAlloc[0]?.bottleName ? carriedAlloc[lIdx] : null);
          const carriedPartQty = carriedPartObj ? Number(carriedPartObj.qty) : 0;
          const partQty = (partObj !== undefined && partObj.qty !== null && partObj.qty !== '') ? Number(partObj.qty) : carriedPartQty;

          if (carriedPartQty > 0 && partQty < carriedPartQty) {
            Swal.fire('Error', `Row ${rIdx + 1}: Cannot reduce ${line.label || line.bottleName || line.companyName} below carried quantity of ${carriedPartQty}`, 'error');
            return;
          }

          const netPartQty = Math.max(0, partQty - carriedPartQty);
          if (netPartQty > line.available) {
            Swal.fire('Error', `Row ${rIdx + 1}: Only ${line.available} bottles available for ${line.label || line.bottleName || line.companyName}`, 'error');
            return;
          }
          sum += partQty;
        }
        if (!isUneditedImport && sum !== q) {
          Swal.fire('Error', `Row ${rIdx + 1}: Split must add up to ${q} (now ${sum})`, 'error');
          return;
        }
      } else {
        const sources = poolSourcesMap[rPk] || r.stockSources || [r.companyId];
        if (sources.length >= 2) {
          let sum = 0;
          for (const sId of sources) {
            const sAvail = getLiveSourceAvailability(pData, rows, rPk, sId, bottlePerBoxes, poolSourcesMap, rIdx);
            const comp = (companies || []).find(c => (c._id || c)?.toString() === (sId?._id || sId)?.toString());
            const sName = comp?.name || 'Company';
            const compAllocations = alloc.filter(a => (a.companyId?._id || a.companyId)?.toString() === (sId?._id || sId)?.toString());
            const compQty = compAllocations.reduce((acc, a) => acc + (Number(a.qty) || 0), 0);
            if (compQty > sAvail) {
              Swal.fire('Error', `Row ${rIdx + 1}: Only ${sAvail} bottles available for ${sName}`, 'error');
              return;
            }
            sum += compQty;
          }
          if (!isUneditedImport && sum !== q) {
            Swal.fire('Error', `Row ${rIdx + 1}: Split must add up to ${q} (now ${sum})`, 'error');
            return;
          }
        }
      }
    }

    const newPayloads = [];
    const promises = [];
    let hasError = false;
    let hasDuplicate = false;
    const comboSet = new Set();

    rows.forEach((row) => {
      if (row.isExcelViewOnly && row._id && !(row._changedFields || []).length) return;
      if (row.bottleName) {
        const companyName = companyOptions.find(o => o.value === row.companyId)?.label || (companies || []).find(c => c._id === row.companyId)?.name || '';
        const isShreno = companyName.toLowerCase().includes('shreno');

        if (!isShreno && (!row.variantId || row.variantId.length === 0) && !row.variantName) {
          hasError = true;
        }
        if (!row.colour || !row.orderQty || !row.process) {
          hasError = true;
        }

        const effectiveExclude = groupPlanIds.length > 0 ? groupPlanIds.join(',') : id;

        if (row.variantId && row.variantId.length > 0) {
          row.variantId.forEach(vid => {
            const comboKey = `${row.companyId.toString()}-${row.brandId.toString()}-${row.bottleName.trim().toLowerCase()}-${vid.toString()}`;
            if (comboSet.has(comboKey)) {
              hasDuplicate = true;
            }
            comboSet.add(comboKey);

            const changedFields = row._changedFields || [];
            if (
              row.isExcelViewOnly &&
              row._id &&
              changedFields.length > 0 &&
              changedFields.every(fieldName => fieldName === 'variantId')
            ) {
              promises.push(API.put(`/lacquer-plan/${row._id}`, {
                variantOnlyEdit: true,
                variantId: vid
              }));
              return;
            }

            const rowPoolKey = getPoolKey(row.companyId, row.bottleName, bottlePerBoxes);
            const rowShownStock = rowPoolKey && poolDerivedStats[rowPoolKey]
              ? poolDerivedStats[rowPoolKey].shownStock
              : (parseFloat(row.plainStock) || 0);

            const payloadData = {
              planDate: planDate,
              companyId: row.companyId,
              bottleName: row.bottleName,
              status: true,
              boxQty: row.boxQty || null,
              variantId: vid,
              colour: row.colour || '',
              coatingShade: row.colour || '',
              brandId: row.brandId,
              process: row.process,
              orderQty: row.orderQty,
              coatedQty: row.coatedQty || 0,
              coatingCompletedQty: row.coatedQty || 0,
              balanceToMake: row.balanceToMake || 0,
              dispatchBalance: row.dispatchBalance || 0,
              dispatchPendingQty: row.dispatchBalance || 0,
              soldQty: row.soldQty || 0,
              noOfBoxes: row.noOfBoxes || null,
              remarks: row.remarks || '',
              plainStock: rowShownStock,
              stockSources: (row.stockSources || (poolSourcesMap[rowPoolKey] || [row.companyId])).map(s => (s?._id || s)?.toString()).filter(Boolean),
              stockAllocation: (row.stockAllocation || []).map(a => ({
                companyId: (a.companyId?._id || a.companyId)?.toString(),
                bottleId: (a.bottleId?._id || a.bottleId)?.toString(),
                bottleName: a.bottleName,
                bottlePerBox: Number(a.bottlePerBox) || null,
                qty: Number(a.qty) || 0
              })),
              carriedStockAllocation: row.carriedStockAllocation || [],
              bottleSplits: row.bottleSplits || [],
              carriedFromCoatedQty: Number(row.carriedFromCoatedQty || 0),
              isEditedAfterImport: Boolean(row.isEditedAfterImport),
              importedFromId: row.importedFromId || undefined,
              stockWarningAcknowledged: true,
              excludePlanIds: effectiveExclude,
              allFormRows: rows
            };

            if (row._id) {
              promises.push(API.put(`/lacquer-plan/${row._id}`, payloadData));
            } else {
              newPayloads.push(payloadData);
            }
          });
        } else if (isShreno || row.variantName) {
          const comboKey = `${row.companyId.toString()}-${row.brandId.toString()}-${row.bottleName.trim().toLowerCase()}-${(row.colour || '').trim().toLowerCase()}`;
          if (comboSet.has(comboKey)) {
            hasDuplicate = true;
          }
          comboSet.add(comboKey);

          const rowPoolKey = getPoolKey(row.companyId, row.bottleName, bottlePerBoxes);
          const rowShownStock = rowPoolKey && poolDerivedStats[rowPoolKey]
            ? poolDerivedStats[rowPoolKey].shownStock
            : (parseFloat(row.plainStock) || 0);

          const payloadData = {
            planDate: planDate,
            companyId: row.companyId,
            bottleName: row.bottleName,
            status: true,
            boxQty: row.boxQty || null,
            variantId: null,
            variantName: row.importedVariantName || row.variantName || '',
            colour: row.colour || '',
            coatingShade: row.colour || '',
            brandId: row.brandId,
            process: row.process,
            orderQty: row.orderQty,
            coatedQty: row.coatedQty || 0,
            coatingCompletedQty: row.coatedQty || 0,
            balanceToMake: row.balanceToMake || 0,
            dispatchBalance: row.dispatchBalance || 0,
            dispatchPendingQty: row.dispatchBalance || 0,
            soldQty: row.soldQty || 0,
            noOfBoxes: row.noOfBoxes || null,
            remarks: row.remarks || '',
            plainStock: rowShownStock,
            stockWarningAcknowledged: true,
            excludePlanIds: effectiveExclude,
            allFormRows: rows
          };

          if (row._id) {
            promises.push(API.put(`/lacquer-plan/${row._id}`, payloadData));
          } else {
            newPayloads.push(payloadData);
          }
        }
      }
    });

    if (newPayloads.length > 0) {
      promises.push(API.post('/lacquer-plan', newPayloads));
    }

    deletedIds.forEach(delId => {
      promises.push(API.delete(`/lacquer-plan/${delId}`));
    });

    if (hasError) return Swal.fire('Error', 'Please fill in all required fields (Bottle Name, Coating Shade, Process, Order Qty, and Variant where applicable) for each entered row.', 'error');
    if (hasDuplicate) return Swal.fire('Error', 'This Bottle Name and Variant/Shade combination is repeated.', 'error');
    if (promises.length === 0) {
      if (rows.some(row => row.isExcelViewOnly && row._id && !(row._changedFields || []).length)) {
        Swal.fire('Success', 'Plan group is unchanged.', 'success');
        navigate('/lacquer-plan');
        return;
      }
      return Swal.fire('Error', 'Please ensure at least one valid entry is provided.', 'error');
    }

    Swal.fire({ title: 'Saving...', allowOutsideClick: false, didOpen: () => Swal.showLoading() });

    Promise.all(promises).then(() => {
      Swal.fire('Success', 'Plan group updated successfully', 'success');
      navigate('/lacquer-plan');
    }).catch(err => {
      Swal.fire('Error', err.response?.data?.message || 'Failed to update plan group', 'error');
    });
  };

  const companyOptions = useMemo(() => {
    return (companies || [])
      .filter(c => c && c.status !== false && !c.isDeleted && !c.isStockSupplier)
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }))
      .map(c => ({ value: c._id, label: c.name }));
  }, [companies]);

  const uniqueCoatingShades = Array.from(new Set([
    ...(variants || []).map(v => v.coatingShade),
    ...(bottleSpecs || []).map(s => s.coatingShade)
  ].filter(shade => shade && shade.trim() !== '')))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map(shade => ({ value: shade, label: shade }));

  const sortedPrintingColors = useMemo(() => {
    return [...(printingColors || [])].sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' }));
  }, [printingColors]);

  const sortedPrintingTypes = useMemo(() => {
    return [...(printingTypes || [])].sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' }));
  }, [printingTypes]);

  const printingTypeOptions = useMemo(() => {
    return (sortedPrintingTypes || []).map(pt => ({ value: pt._id, label: pt.name }));
  }, [sortedPrintingTypes]);

  const printingColorOptions = useMemo(() => {
    return (sortedPrintingColors || []).map(pc => ({ value: pc._id, label: pc.name }));
  }, [sortedPrintingColors]);

  const normalizeRollOn = (str) => {
    if (!str) return '';
    return String(str)
      .trim()
      .toUpperCase()
      .replace(/\s+/g, ' ')
      .replace(/ROLL\s*ON/g, 'ROLLON')
      .replace(/ROLL-ON/g, 'ROLLON');
  };

  const plainBottleOptions = useMemo(() => {
    const unique = new Map();
    (bottlePerBoxes || []).forEach(b => {
      const name = (b.plainBottleName || b.bottleName || '').trim();
      const id = b._id?.toString() || name;
      const normKey = normalizeRollOn(name);
      if (name && !unique.has(normKey)) {
        unique.set(normKey, {
          value: id,  // Store the BottlePerBox ID
          label: b.plainBottleName || name,
          plainBottleName: b.plainBottleName || name,
          bottlePerBox: b.bottlePerBox !== undefined ? b.bottlePerBox : null,
          boxWeight: b.boxWeight !== undefined ? b.boxWeight : null,
          bottlePerBoxData: b  // Store full object for reference
        });
      }
    });

    return Array.from(unique.values()).sort((a, b) => (a.label || '').localeCompare(b.label || '', undefined, { numeric: true, sensitivity: 'base' }));
  }, [bottlePerBoxes]);



  return (
    <div className="page-content lacquer-plan-page lacquer-plan-form-page">
      <div className="d-flex justify-content-between align-items-end mb-4 lacquer-plan-form-header">
        <div className="d-flex align-items-center gap-3">
          <button type="button" onClick={() => navigate(-1)} className="btn-ghost border-0 shadow-sm" style={{ width: 40, height: 40, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <i className="bi bi-arrow-left fs-5" />
          </button>
          <div>
            <h1 className="page-title mb-0">Edit Plan</h1>
            <p className="page-subtitle mb-0">Update multiple lacquer plan entries</p>
          </div>
        </div>
        <div>
          <button onClick={toggleLanguage} className="btn btn-outline-secondary shadow-sm px-3 py-2 rounded-3 fw-bold">
            {language === 'en' ? 'ગુજરાતી' : 'English'}
          </button>
        </div>
      </div>

      <div className="row justify-content-center">
        <div className="col-xl-12 col-lg-12">
          <div className="dash-card border-0 shadow-sm p-4 lacquer-plan-form-card">
            {error && <div className="alert alert-danger">{error}</div>}
            {resolverError && <div className="alert alert-danger" role="alert">{resolverError}</div>}

            <form onSubmit={handleSubmit} className="lacquer-plan-form">
              <div className="row g-3 mb-4 pb-4 border-bottom align-items-center">
                <div className="col-md-3">
                  <label className="form-label fw-bold small">Common Plan Date <span className="text-danger">*</span></label>
                  <input type="date" className="form-control shadow-none"
                    value={planDate} onChange={(e) => setPlanDate(e.target.value)} required />
                </div>
              </div>
              {stockWarningPreviewError && (
                <div className="small text-danger mb-3" role="status">
                  Stock check unavailable,{' '}
                  <button type="button" className="btn btn-link btn-sm p-0 align-baseline" onClick={() => setStockWarningRetryNonce(value => value + 1)}>
                    retry
                  </button>
                </div>
              )}

              <div className="bg-white border border-light-subtle rounded-3 p-4 mb-4 shadow-sm position-relative lacquer-plan-section">


                {(() => {
                  // Helper: Get canonical bottle key for grouping (normalized)
                  const getBottleKey = (row) => {
                    if (!row.plainBottle && !row.bottleName) return null;
                    return (row.plainBottle || row.bottleName || '').trim().toUpperCase();
                  };

                  // Helper: Reorder rows within group so same bottles are contiguous
                  const reorderByBottle = (items) => {
                    if (items.length <= 1) return items;
                    const reordered = [];
                    const processed = new Set();

                    items.forEach((row, idx) => {
                      if (processed.has(idx)) return;
                      const bottleKey = getBottleKey(row);

                      if (bottleKey) {
                        // Collect all rows with this bottle (in order of appearance)
                        const group = items
                          .map((r, i) => ({ row: r, idx: i }))
                          .filter(({ idx: i, row: r }) => !processed.has(i) && getBottleKey(r) === bottleKey)
                          .map(({ idx: i, row: r }) => {
                            processed.add(i);
                            return r;
                          });
                        reordered.push(...group);
                      } else {
                        // Empty bottle: keep as is, each its own group
                        reordered.push(row);
                        processed.add(idx);
                      }
                    });

                    return reordered;
                  };

                  const groupedSections = [];
                  rows.forEach((row, idx) => {
                    const groupId = row.sectionId || 'edit_sec_0';
                    let group = groupedSections.find(g => g.id === groupId);
                    if (!group) {
                      group = { id: groupId, bottleName: row.bottleName, items: [] };
                      groupedSections.push(group);
                    }
                    group.items.push({ ...row, originalIndex: idx });
                  });

                  // Reorder items within each section by bottle
                  groupedSections.forEach(group => {
                    group.items = reorderByBottle(group.items);
                  });

                  return groupedSections.map((group, groupIndex) => {
                    const gCompanyId = group.items[0]?.companyId;
                    const gBrandId = group.items[0]?.brandId;
                    const gCompanyName = companyOptions.find(o => o.value === gCompanyId)?.label || (companies || []).find(c => c._id === gCompanyId)?.name || '';
                    const isShrenoSection = gCompanyName.toLowerCase().includes('shreno');
                    const companyBrandIds = new Set(
                      (brands || [])
                        .filter(b => (b.companyId?._id || b.companyId)?.toString() === gCompanyId?.toString())
                        .map(b => b._id.toString())
                    );
                    const companySpecs = (bottleSpecs || []).filter(s => {
                      const bId = s.brandId?._id || s.brandId;
                      return bId && companyBrandIds.has(bId.toString());
                    });
                    const brandOptions = (brands || [])
                      .filter(b => b.status && companyBrandIds.has(b._id.toString()))
                      .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' }))
                      .map(b => ({ value: b._id, label: b.name }));
                    let filteredBottleOptions = [];
                    const cBottleInfo = companyPlainBottles[gCompanyId];
                    if (cBottleInfo && cBottleInfo.companyBottles && cBottleInfo.companyBottles.length > 0) {
                      if (gBrandId) {
                        const matchingSpecs = (bottleSpecs || []).filter(bs => (bs.brandId?._id || bs.brandId)?.toString() === gBrandId.toString());
                        const matchingBottleNames = new Set(matchingSpecs.map(s => normalizeRollOn(s.bottleName)).filter(Boolean));
                        filteredBottleOptions = cBottleInfo.companyBottles.filter(cb => {
                          const norm = normalizeRollOn(cb.plainBottleName || cb.name);
                          if (matchingBottleNames.has(norm)) return true;
                          const matchedBox = (bottlePerBoxes || []).find(b => normalizeRollOn(b.plainBottleName || b.bottleName) === norm);
                          if (matchedBox) {
                            const names = (Array.isArray(matchedBox.bottleNames) && matchedBox.bottleNames.length > 0)
                              ? matchedBox.bottleNames
                              : [matchedBox.bottleName || matchedBox.plainBottleName].filter(Boolean);
                            return names.some(n => matchingBottleNames.has(normalizeRollOn(n)));
                          }
                          return false;
                        }).map(cb => ({
                          value: cb.id,
                          label: cb.plainBottleName || cb.name,
                          plainBottleName: cb.plainBottleName || cb.name,
                          bottlePerBox: cb.bottlePerBox,
                          boxWeight: cb.boxWeight,
                          bottlePerBoxData: cb
                        }));
                      } else {
                        filteredBottleOptions = cBottleInfo.companyBottles.map(cb => ({
                          value: cb.id,
                          label: cb.plainBottleName || cb.name,
                          plainBottleName: cb.plainBottleName || cb.name,
                          bottlePerBox: cb.bottlePerBox,
                          boxWeight: cb.boxWeight,
                          bottlePerBoxData: cb
                        }));
                      }
                    } else if (gBrandId) {
                      const matchingSpecs = (bottleSpecs || []).filter(bs => (bs.brandId?._id || bs.brandId)?.toString() === gBrandId.toString());
                      const matchingBottleNames = new Set(matchingSpecs.map(s => normalizeRollOn(s.bottleName)).filter(Boolean));

                      filteredBottleOptions = plainBottleOptions.filter(opt => {
                        const optName = normalizeRollOn(opt.label || opt.plainBottleName);
                        if (matchingBottleNames.has(optName)) return true;
                        const matchedBox = (bottlePerBoxes || []).find(b =>
                          normalizeRollOn(b.plainBottleName || b.bottleName) === optName
                        );
                        if (matchedBox) {
                          const names = (Array.isArray(matchedBox.bottleNames) && matchedBox.bottleNames.length > 0)
                            ? matchedBox.bottleNames
                            : [matchedBox.bottleName || matchedBox.plainBottleName].filter(Boolean);
                          return names.some(n => matchingBottleNames.has(normalizeRollOn(n)));
                        }
                        return false;
                      });
                    }

                    return (
                      <div key={group.id} className="mb-4 bg-white rounded-3 shadow-sm border p-4">

                        <div className="row g-4 mb-4 bg-light p-3 rounded mx-0">
                          <div className="col-md-4">
                            <label className="form-label fw-bold small text-primary">{labels.company} <span className="text-danger">*</span></label>
                            <Select
                              options={companyOptions}
                              value={companyOptions.find(o => String(o.value) === String(gCompanyId)) || null}
                              onChange={(selected) => handleRowChange(group.items[0].originalIndex, 'companyId', selected ? selected.value : '')}
                              placeholder="Select company..."
                              isClearable
                              required
                            />
                          </div>
                          <div className="col-md-5">
                            <label className="form-label fw-bold small text-primary">{labels.brand} <span className="text-danger">*</span></label>
                            <Select
                              options={brandOptions}
                              value={brandOptions.find(o => String(o.value) === String(gBrandId)) || null}
                              onChange={(selected) => handleRowChange(group.items[0].originalIndex, 'brandId', selected ? selected.value : '')}
                              placeholder={gCompanyId ? "Select brand..." : "Select company first..."}
                              isDisabled={!gCompanyId}
                              isClearable
                              required
                            />
                            {group.items[0]?.brandNotInMaster && (
                              <div className="small text-danger mt-1">
                                Brand not found: {group.items[0]?.brandName || group.items[0]?.displayBrandName || 'unknown'}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="d-flex justify-content-between align-items-center mb-3 pb-2 border-bottom lacquer-plan-group-toolbar">
                          {(() => {
                            const companyName = gCompanyName || `Company ${groupIndex}`;
                            const brandName = (brandOptions.find(o => String(o.value) === String(gBrandId))?.label) || '';
                            return (
                              <h5 className="mb-0 text-primary fw-bold">
                                <i className="bi bi-box-seam me-2"></i>
                                {brandName ? `${companyName} - ${brandName}` : companyName}
                              </h5>
                            );
                          })()}
                          {groupedSections.length > 1 && (
                            <button type="button" className="btn btn-sm btn-outline-danger" onClick={() => removeSection(group.id)}>
                              <i className="bi bi-trash me-1"></i> Remove Section
                            </button>
                          )}
                        </div>

                        <div className="table-responsive mb-3 lacquer-plan-entry-table">
                          <table className="table table-bordered align-middle table-sm" style={{ minWidth: '2400px' }}>
                            <thead className="table-light">
                              <tr>
                                <th className="small text-muted text-center align-middle" style={{ width: '3%' }}>#</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '12%', minWidth: '200px' }}>Plain Bottle <span className="text-danger">*</span></th>
                                <th className="small text-muted text-center align-middle" style={{ width: '12%', minWidth: '200px' }}>{labels.variant} {!isShrenoSection && <span className="text-danger">*</span>}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '12%', minWidth: '200px' }}>{labels.coatingShade} <span className="text-danger">*</span></th>
                                <th className="small text-muted text-center align-middle" style={{ width: '6%' }}>{labels.process} <span className="text-danger">*</span></th>
                                <th className="small text-muted text-center align-middle" style={{ width: '6%' }}>{labels.plainStock}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '7%' }}>{labels.orderQty} <span className="text-danger">*</span></th>
                                <th className="small text-muted text-center align-middle" style={{ width: '9%' }}>{labels.coatingCompletedQty}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '9%' }}>{labels.balanceToMake}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '6%' }}>{labels.bottlePerBox}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '6%' }}>{labels.noOfOrderBoxes}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '6%' }}>{labels.readyBoxes || 'Ready Boxes'}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '9%' }}>{labels.dispatchPendingQty}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '5%' }}>{labels.soldQty}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '15%', minWidth: '250px' }}>{labels.remarks}</th>
                                <th className="small text-muted text-center align-middle" style={{ width: '3%' }}></th>
                              </tr>
                            </thead>
                            <tbody className="border-top-0">
                              {(() => {
                                return group.items.map((rowItem, localIndex) => {
                                  const index = rowItem.originalIndex;
                                  const row = rowItem;

                                  const currentBottle = (row.plainBottle || row.bottleName || '').trim().toUpperCase();
                                  const prevRow = localIndex > 0 ? group.items[localIndex - 1] : null;
                                  const prevBottle = (prevRow?.plainBottle || prevRow?.bottleName || '').trim().toUpperCase();

                                  // Calculate rowSpan for merged cells (now rows are reordered by bottle, so groups are contiguous)
                                  const isContinuation = !!currentBottle && !!prevRow && prevBottle === currentBottle;
                                  const renderGroupCell = !isContinuation;  // Only render if first row of group

                                  let rowSpan = 1;
                                  if (renderGroupCell && currentBottle) {
                                    // Count contiguous rows with same bottle
                                    let count = 1;
                                    for (let i = localIndex + 1; i < group.items.length; i++) {
                                      const nextBottle = (group.items[i]?.plainBottle || group.items[i]?.bottleName || '').trim().toUpperCase();
                                      if (nextBottle === currentBottle) {
                                        count++;
                                      } else {
                                        break;
                                      }
                                    }
                                    rowSpan = count;
                                  }
                                  const isGrouped = rowSpan > 1 || isContinuation;

                                  const rowPoolKey = getPoolKey(row.companyId, row.bottleName, bottlePerBoxes);
                                  const poolInfo = rowPoolKey ? poolDerivedStats[rowPoolKey] : null;
                                  const currentShownStock = poolInfo !== undefined && poolInfo !== null ? poolInfo.shownStock : (parseFloat(row.plainStock) || 0);

                                  const warningDetails = stockWarnings[index];
                                  const rowIsExceeding = Boolean(warningDetails?.stockWarning);
                                  const rowTooltip = warningDetails?.warningMessage || '';

                                  const renderShadeGroupCell = true;
                                  const renderProcessCell = true;

                                  // Determine available plain bottle options for this row/section
                                  const currentPlainVal = row.plainBottle || row.bottleName;
                                  let availablePlainBottleOptions = filteredBottleOptions;

                                  // Add ALL plain bottles as options (not just brand-specific ones)
                                  const allPlainBottleOptions = (plainBottleOptions || [])
                                    .filter(pb => !filteredBottleOptions.some(opt => opt.value === pb.value || normalizeRollOn(opt.label || opt.plainBottleName) === normalizeRollOn(pb.label || pb.plainBottleName)))
                                    .map(pb => ({ value: pb.value, label: pb.label, plainBottleName: pb.plainBottleName }));

                                  // Combine: brand bottles first, then all other bottles
                                  availablePlainBottleOptions = [...filteredBottleOptions, ...allPlainBottleOptions].sort((a, b) => (a.label || '').localeCompare(b.label || '', undefined, { numeric: true, sensitivity: 'base' }));

                                  // Build variant-related bottles set (for use in filterOption)
                                  let bottleNamesForCurrentVariant = null;
                                  const currentVarId = (row.variantId && row.variantId.length > 0) ? row.variantId[0] : null;
                                  if (currentVarId) {
                                    const currentVar = (variants || []).find(v => v._id === currentVarId);
                                    if (currentVar && currentVar.variantName) {
                                      const selectedVariantName = currentVar.variantName.trim().toUpperCase();

                                      // Find ALL variants with this same variantName across all specs
                                      const allVariantsWithSameName = (variants || []).filter(v =>
                                        v.variantName && v.variantName.trim().toUpperCase() === selectedVariantName
                                      );

                                      // Get all unique bottle spec IDs from all these variants
                                      const bottleSpecIds = new Set(allVariantsWithSameName.map(v => (v.bottleSpecId?._id || v.bottleSpecId)?.toString()).filter(Boolean));

                                      // Get all bottle names from these specs
                                      bottleNamesForCurrentVariant = new Set((bottleSpecs || [])
                                        .filter(bs => bottleSpecIds.has(bs._id?.toString()))
                                        .map(bs => bs.bottleName?.trim().toUpperCase())
                                        .filter(Boolean)
                                      );
                                    }
                                  }

                                  if (currentPlainVal && !availablePlainBottleOptions.some(o => o.value === currentPlainVal)) {
                                    availablePlainBottleOptions = [{ value: currentPlainVal, label: currentPlainVal }, ...availablePlainBottleOptions].sort((a, b) => (a.label || '').localeCompare(b.label || '', undefined, { numeric: true, sensitivity: 'base' }));
                                  }

                                  const selectedPlain = (currentPlainVal || '').trim();
                                  let groupedBottleNames = new Set();
                                  if (selectedPlain) {
                                    groupedBottleNames.add(selectedPlain.toUpperCase());
                                    const matchedBox = (bottlePerBoxes || []).find(b =>
                                      (b.plainBottleName || b.bottleName || '').trim().toLowerCase() === selectedPlain.toLowerCase()
                                    );
                                    if (matchedBox) {
                                      const names = (Array.isArray(matchedBox.bottleNames) && matchedBox.bottleNames.length > 0)
                                        ? matchedBox.bottleNames
                                        : [matchedBox.bottleName || matchedBox.plainBottleName].filter(Boolean);
                                      names.forEach(n => groupedBottleNames.add(n.trim().toUpperCase()));
                                    }
                                  }

                                  const matchingSpecs = (bottleSpecs || []).filter(bs => {
                                    const specBrandId = (bs.brandId?._id || bs.brandId)?.toString();
                                    if (gBrandId && specBrandId !== gBrandId.toString()) return false;
                                    if (!gBrandId && gCompanyId && (!specBrandId || !companyBrandIds.has(specBrandId))) return false;
                                    if (selectedPlain) {
                                      const specBName = (bs.bottleName || '').trim().toUpperCase();
                                      return groupedBottleNames.has(specBName);
                                    }
                                    return true;
                                  });
                                  const matchingSpecIdSet = new Set(
                                    matchingSpecs.map(bs => (bs._id?._id || bs._id)?.toString()).filter(Boolean)
                                  );
                                  const variantSelectionKey = getExpandedVariantSelectionKey(gCompanyId, gBrandId, selectedPlain);
                                  const expandedVariants = connectedVariantsBySelection[variantSelectionKey];
                                  const variantSource = Array.isArray(expandedVariants) ? expandedVariants : (variants || []);
                                  (expandedVariants || []).forEach(v => {
                                    const variantSpecId = (v.bottleSpecId?._id || v.bottleSpecId)?.toString();
                                    if (variantSpecId) matchingSpecIdSet.add(variantSpecId);
                                  });

                                  const selectedSiblingVariantNames = new Set(
                                    group.items
                                      .filter((r, i) => i !== localIndex && (r.plainBottle || r.bottleName) && (r.plainBottle || r.bottleName).trim().toUpperCase() === (row.plainBottle || row.bottleName || '').trim().toUpperCase())
                                      .flatMap(r => r.variantId || [])
                                      .map(vid => (variants || []).find(v => v._id === vid)?.variantName?.trim().toUpperCase())
                                      .filter(Boolean)
                                  );

                                  const seenVariantNames = new Set();
                                  const variantOptions = [];
                                  variantSource
                                    .filter(v => {
                                      const vSpec = v.bottleSpecId;
                                      const vSpecId = (vSpec?._id || vSpec)?.toString();
                                      if (vSpecId && matchingSpecIdSet.has(vSpecId)) return true;
                                      if (vSpec && typeof vSpec === 'object' && vSpec.bottleName) {
                                        const vBrandId = (vSpec.brandId?._id || vSpec.brandId)?.toString();
                                        if (gBrandId && vBrandId && vBrandId !== gBrandId.toString()) return false;
                                        const vBName = (vSpec.bottleName || '').trim().toUpperCase();
                                        if (selectedPlain && !groupedBottleNames.has(vBName)) return false;
                                        return true;
                                      }
                                      return false;
                                    })
                                    .filter(v => v.variantName)
                                    .forEach(v => {
                                      const vNameUpper = v.variantName.trim().toUpperCase();
                                      if (!seenVariantNames.has(vNameUpper) && !selectedSiblingVariantNames.has(vNameUpper)) {
                                        seenVariantNames.add(vNameUpper);
                                        const groupOrder = Number(v.bottleGroupOrder) || 0;
                                        variantOptions.push({
                                          value: v._id,
                                          label: v.variantName.trim(),
                                          bottleName: String(v.connectedBottleName || v.bottleSpecId?.bottleName || '').trim(),
                                          isConnectedBottle: Array.isArray(expandedVariants) && groupOrder > 0,
                                          groupOrder
                                        });
                                      }
                                    });
                                  variantOptions.sort((a, b) => a.groupOrder - b.groupOrder || a.label.localeCompare(b.label));

                                  const uniqueVariantIds = Array.from(new Set(row.variantId || []));
                                  const selectedVariantObjects = uniqueVariantIds.map(vid => {
                                    const found = variantOptions.find(o => o.value === vid);
                                    if (found) return found;
                                    const vObj = variantSource.find(v => v._id === vid);
                                    return vObj ? { value: vid, label: vObj.variantName } : null;
                                  }).filter(Boolean);
                                  if (selectedVariantObjects.length === 0 && row.variantName) {
                                    selectedVariantObjects.push({
                                      value: '__temporary_variant__',
                                      label: row.variantName,
                                      isTemporaryVariant: true
                                    });
                                  }

                                  return (
                                    <tr key={index}>
                                      <td className="text-center text-muted">{localIndex + 1}</td>
                                      {renderGroupCell && (
                                        <td rowSpan={rowSpan} className="align-middle" style={{ backgroundColor: isGrouped ? '#f8f9fa' : 'inherit' }}>
                                          <CreatableSelect
                                            options={availablePlainBottleOptions}
                                            value={availablePlainBottleOptions.find(opt => opt.value === (row.plainBottleId || currentPlainVal)) || (currentPlainVal ? { value: currentPlainVal, label: currentPlainVal } : null)}
                                            onChange={(selected) => {
                                              if (!selected) {
                                                handleRowChange(index, 'plainBottleId', '');
                                              } else {
                                                // Get the bottle name from the selected option
                                                const selectedBottleName = selected.plainBottleName || selected.label;

                                                // Look up the actual BottlePerBox data
                                                const bottlePerBoxData = (bottlePerBoxes || []).find(b =>
                                                  String(b._id) === String(selected.value) ||
                                                  normalizeRollOn(b.plainBottleName || b.bottleName || '').trim() === normalizeRollOn(selectedBottleName || '').trim()
                                                );

                                                const bottleNameSet = new Set([
                                                  selectedBottleName,
                                                  ...(bottlePerBoxData?.bottleNames || [])
                                                ].map(normalizeRollOn).filter(Boolean));
                                                const hasBrandSpec = (bottleSpecs || []).some(spec =>
                                                  (spec.brandId?._id || spec.brandId)?.toString() === gBrandId?.toString() &&
                                                  bottleNameSet.has(normalizeRollOn(spec.bottleName))
                                                );

                                                if (bottlePerBoxData && hasBrandSpec) {
                                                  // Bottle exists in master - proceed normally
                                                  handleRowChange(index, 'plainBottleId', selected.value);

                                                  // Auto-populate boxQty if bottle has bottlePerBox value
                                                  if (bottlePerBoxData && bottlePerBoxData.bottlePerBox) {
                                                    handleRowChange(index, 'boxQty', bottlePerBoxData.bottlePerBox);
                                                  }
                                                } else {
                                                  // Bottle does NOT exist in master - show modal to create it
                                                  setMissingPlainBottleData({
                                                    bottleName: selectedBottleName,
                                                    companyId: gCompanyId || '',
                                                    brandId: gBrandId || '',
                                                    companyName: companies.find(c => c._id === gCompanyId)?.name || '',
                                                    brandName: brands.find(b => b._id === gBrandId)?.name || '',
                                                    bottlePerBox: bottlePerBoxData?.bottlePerBox ?? '',
                                                    printingTypeId: '',
                                                    printingColorId: '',
                                                    rowIndex: index,
                                                    status: true
                                                  });
                                                  setShowMissingPlainBottleModal(true);
                                                }
                                              }
                                            }}
                                            onCreateOption={(inputValue) => {
                                              // Open modal to create new plain bottle
                                              setMissingPlainBottleData({
                                                bottleName: inputValue.trim(),
                                                companyId: gCompanyId || '',
                                                brandId: gBrandId || '',
                                                companyName: companies.find(c => c._id === gCompanyId)?.name || '',
                                                brandName: brands.find(b => b._id === gBrandId)?.name || '',
                                                bottlePerBox: '',
                                                printingTypeId: '',
                                                printingColorId: '',
                                                rowIndex: index,
                                                status: true
                                              });
                                              setShowMissingPlainBottleModal(true);
                                            }}
                                            filterOption={(option, rawInput) => {
                                              if (!rawInput) {
                                                // No search input - show ONLY brand-specific bottles
                                                return filteredBottleOptions.some(opt => opt.value === option.value);
                                              }

                                              // User is searching
                                              const searchUpper = rawInput.trim().toUpperCase();
                                              const optionUpper = option.label.toUpperCase();

                                              // Must match the search text
                                              if (!optionUpper.includes(searchUpper)) {
                                                return false;
                                              }

                                              // If a variant is selected, only show bottles related to that variant
                                              if (bottleNamesForCurrentVariant && bottleNamesForCurrentVariant.size > 0) {
                                                return bottleNamesForCurrentVariant.has(optionUpper);
                                              }

                                              // Otherwise show all matching bottles
                                              return true;
                                            }}
                                            placeholder={gBrandId ? "Select or type new Plain Bottle..." : "Select brand first..."}
                                            isDisabled={false}
                                            isClearable
                                            menuPortalTarget={document.body}
                                            styles={{ menuPortal: base => ({ ...base, zIndex: 9999 }) }}
                                            isSearchable
                                            allowCreateWhileLoading={true}
                                          />
                                          {row.bottleNotInMaster && (
                                            <div className="small text-warning fw-semibold mt-1">
                                              <span title="Not in master">{row.bottleName || row.plainBottle} <span className="text-danger fw-bold">*</span></span> - not in master
                                            </div>
                                          )}
                                        </td>
                                      )}
                                      <td>
                                        <div className="d-flex align-items-start gap-1">
                                          <div className="flex-grow-1" style={{ minWidth: 0 }}>
                                            <Select
                                              isMulti
                                              title={(row.variantMatchedBy === 'fuzzy' || row.variantMatchedByShade)
                                                ? `Matched to ${row.matchedVariantName || row.variantName} (typed: ${row.importedVariantName || row.variantName})`
                                                : undefined}
                                              options={variantOptions}
                                              value={selectedVariantObjects}
                                              onChange={(selected) => handleRowChange(index, 'variantId', selected ? selected.map(s => s.value) : [])}
                                              placeholder={isShrenoSection ? "Variant (optional)..." : "Variant..."}
                                              isClearable
                                              required={!isShrenoSection && !row.variantName}
                                              menuPortalTarget={document.body}
                                              formatOptionLabel={(option, { context }) => context === 'menu' ? (
                                                <span>
                                                  {option.label}
                                                  {option.isConnectedBottle && <small className="text-muted ms-1">{option.bottleName}</small>}
                                                </span>
                                              ) : option.label}
                                              styles={{
                                                menuPortal: base => ({ ...base, zIndex: 9999 }),
                                                valueContainer: base => ({ ...base, flexWrap: 'nowrap' }),
                                                multiValue: base => ({ ...base, minWidth: 0 }),
                                                multiValueLabel: base => ({ ...base, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' })
                                              }}
                                            />
                                          </div>
                                          {(!row.variantId || row.variantId.length === 0) && (
                                            <button
                                              type="button"
                                              onClick={() => handleAddVariantClick(row.bottleName || row.plainBottle, gBrandId, index, row.colour)}
                                              className="btn btn-outline-primary px-2 shadow-none d-flex align-items-center justify-content-center gap-1"
                                              style={{ height: '38px', fontSize: '0.875rem' }}
                                              title="Add New Variant"
                                              disabled={!(row.bottleName || row.plainBottle) || !gBrandId}
                                            >
                                              <i className="bi bi-plus-lg" style={{ fontSize: '0.8rem' }}></i> Add
                                            </button>
                                          )}
                                        </div>
                                        {connectedVariantErrors[variantSelectionKey] && (
                                          <div className="small text-danger mt-1">{connectedVariantErrors[variantSelectionKey]}</div>
                                        )}
                                        {(row.variantNotInMaster || row.variantLinkedToDifferentBottle || row.variantWrongCompanyOrBrand || row.variantAmbiguous) && row.variantName && (
                                          <div className="small text-warning fw-semibold mt-1">
                                            <span title={row.variantWrongCompanyOrBrand ? "Variant belongs to another company or brand" : row.variantReason || (row.variantLinkedToDifferentBottle ? "Variant is in the master but not linked to this bottle" : row.variantAmbiguous ? "Variant name matches multiple master variants" : "Not in master")}>
                                              {row.variantName} <span className="text-danger fw-bold">*</span>
                                            </span> - {row.variantWrongCompanyOrBrand ? "wrong company or brand" : row.variantLinkedToDifferentBottle ? "not linked to this bottle" : row.variantAmbiguous ? "ambiguous master match" : "not in master"}
                                          </div>
                                        )}
                                        {(row.bottleName || row.plainBottle) && variantOptions.length === 0 && !isShrenoSection && (
                                          <div style={{ fontSize: '0.7rem' }} className="text-warning mt-1">
                                            <i className="bi bi-exclamation-triangle-fill me-1"></i>
                                            No variants. <button type="button" onClick={() => handleAddVariantClick(row.bottleName || row.plainBottle, gBrandId, index, row.colour)} className="text-decoration-underline text-warning fw-bold btn btn-link p-0 border-0 align-baseline" style={{ fontSize: 'inherit' }}>Add Variant</button>
                                          </div>
                                        )}
                                      </td>
                                      <td className="align-middle">
                                        {(() => {
                                          const companyName = (companies || []).find(c => (c._id || c)?.toString() === (row.companyId?._id || row.companyId)?.toString())?.name || '';
                                          const isShrenoShadeRow = companyName.toLowerCase().includes('shreno');
                                          const shadeValue = isShrenoShadeRow
                                            ? (Array.isArray(row.colourSelection) ? row.colourSelection : (row.colour ? [row.colour] : [])).map(s => ({ value: s, label: s }))
                                            : (row.colour ? [{ value: row.colour, label: row.colour }] : []);

                                          return (
                                            <CreatableSelect
                                              isMulti={isShrenoShadeRow}
                                              options={uniqueCoatingShades}
                                              value={isShrenoShadeRow ? shadeValue : (shadeValue[0] || null)}
                                              onChange={(selected) => {
                                                if (isShrenoShadeRow) {
                                                  handleRowChange(index, 'colour', selected ? selected.map(s => s.value) : []);
                                                  return;
                                                }
                                                handleRowChange(index, 'colour', selected ? selected.value : '');
                                              }}
                                              placeholder={isShrenoShadeRow ? 'Shades...' : 'Shade...'}
                                              isClearable
                                              required
                                              menuPortalTarget={document.body}
                                              styles={{ menuPortal: base => ({ ...base, zIndex: 9999 }) }}
                                              isValidNewOption={(inputValue, selectValue, selectOptions) => {
                                                if (!inputValue) return false;
                                                const lowerInput = inputValue.trim().toLowerCase();
                                                return !selectOptions.some(opt => opt.label.toLowerCase().includes(lowerInput));
                                              }}
                                              formatCreateLabel={(inputValue) => `Create "${inputValue}"`}
                                            />
                                          );
                                        })()}
                                      </td>
                                      <td className="align-middle">
                                        <select className="form-select form-select-sm shadow-none" value={row.process} onChange={(e) => handleRowChange(index, 'process', e.target.value)} required>
                                          <option value="C">C</option>
                                          <option value="C+P">C+P</option>
                                          <option value="C+F">C+F</option>
                                          {!["C", "C+P", "C+F"].includes(row.process) && row.process && (
                                            <option value={row.process}>{row.process}</option>
                                          )}
                                        </select>
                                      </td>
                                      {renderGroupCell && (
                                        <td rowSpan={rowSpan} className={`align-middle text-center ${rowIsExceeding ? 'bg-warning text-dark' : ''}`} style={{ backgroundColor: isGrouped && !rowIsExceeding ? '#f8f9fa' : undefined }} title={rowTooltip}>
                                          {(() => {
                                            const pk = getPoolKey(row.companyId, row.bottleName || row.plainBottle, bottlePerBoxes);
                                            const preview = stockWarnings[index];
                                            const poolData = openingStockMap[pk] || {};
                                            if (poolData?.error || (stockWarningPreviewError && !preview && poolData?.plainStock === undefined)) {
                                              return <div className="text-danger small fw-semibold text-center" title={poolData?.errorMessage || 'Stock unavailable'}>Stock unavailable</div>;
                                            }
                                            const activeLineKeys = getActiveLineKeys(pk, poolData, row, poolLinesMap, poolSourcesMap, companies);
                                            let cellStock;
                                            if (preview && preview.plainStock !== undefined && preview.plainStock !== null) {
                                              cellStock = preview.plainStock;
                                            } else if (poolData?.lines && poolData.lines.length > 0) {
                                              const checkedLines = poolData.lines.filter(l => activeLineKeys.includes(l.key));
                                              cellStock = checkedLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0);
                                            } else if (poolData?.sources && poolData.sources.length > 0) {
                                              const selectedSources = (poolSourcesMap[pk] || row.stockSources || [row.companyId])
                                                .map(id => (id?._id || id)?.toString())
                                                .filter(id => (companies || []).some(c => (c._id || c)?.toString() === id));
                                              const checkedSources = poolData.sources.filter(s => selectedSources.includes((s.companyId?._id || s.companyId)?.toString()));
                                              cellStock = checkedSources.length > 0
                                                ? checkedSources.reduce((sum, s) => sum + (Number(s.available) || 0), 0)
                                                : Number(poolData.selectedPlainStock ?? poolData.plainStock ?? currentShownStock) || 0;
                                            } else {
                                              cellStock = Number(poolData.selectedPlainStock ?? poolData.plainStock ?? currentShownStock) || 0;
                                            }
                                            return <input type="number" className={`form-control form-control-sm shadow-none text-center ${rowIsExceeding ? 'bg-warning text-dark fw-bold' : ''}`} value={cellStock} readOnly title={rowTooltip} />;
                                          })()}
                                          {(() => {
                                            const hasBottle = Boolean(row.bottleName || row.plainBottle);
                                            if (!hasBottle) return null;
                                            const pk = getPoolKey(row.companyId, row.bottleName || row.plainBottle, bottlePerBoxes);
                                            const selectedSources = (poolSourcesMap[pk] || row.stockSources || [row.companyId]).map(id => (id?._id || id)?.toString()).filter(id => (companies || []).some(c => (c._id || c)?.toString() === id));
                                            const ownComp = (companies || []).find(c => (c._id?.toString() || c.toString()) === (row.companyId?._id || row.companyId)?.toString());
                                            const stockSuppliers = (companies || []).filter(c => c.isStockSupplier);
                                            const poolData = openingStockMap[pk] || {};
                                            const preview = stockWarnings[index];
                                            const linesToRender = (preview?.lines && preview.lines.length > 0) ? preview.lines : (poolData?.lines || []);
                                            if (linesToRender.length < 2) return null;

                                            const incomingSources = [
                                              ...(poolData.eligibleSuppliers || []),
                                              ...(poolData.eligibleIncomingCompanies || [])
                                            ].map(source => {
                                              const sourceId = (source.companyId?._id || source.companyId)?.toString();
                                              return (companies || []).find(c => (c._id || c).toString() === sourceId) || {
                                                _id: sourceId,
                                                name: source.companyName
                                              };
                                            });

                                            const activeLineKeys = getActiveLineKeys(pk, poolData, row, poolLinesMap, poolSourcesMap, companies);
                                            const checkedCount = poolData?.lines && poolData.lines.length > 0
                                              ? poolData.lines.filter(l => activeLineKeys.includes(l.key)).length
                                              : selectedSources.length;
                                            const availableSources = Array.from(new Map(
                                              [ownComp, ...stockSuppliers, ...incomingSources]
                                                .filter(Boolean)
                                                .map(source => [(source._id || source).toString(), source])
                                            ).values());
                                            return (
                                              <div className="dropdown mt-1 position-relative stock-from-dropdown">
                                                <button
                                                  className="btn btn-sm btn-outline-secondary py-0 px-1 w-100 dropdown-toggle"
                                                  type="button"
                                                  onClick={(e) => {
                                                    e.preventDefault();
                                                    e.stopPropagation();
                                                    if (openDropdownPk === pk) {
                                                      setOpenDropdownPk(null);
                                                    } else {
                                                      const rect = e.currentTarget.getBoundingClientRect();
                                                      const spaceBelow = window.innerHeight - rect.bottom;
                                                      const spaceAbove = rect.top;
                                                      const openUp = spaceBelow < 280 && spaceAbove > spaceBelow;
                                                      const maxH = Math.min(260, Math.max(100, Math.floor((openUp ? spaceAbove : spaceBelow) - 10)));
                                                      setDropdownPos({
                                                        top: openUp ? (rect.top - 4) : (rect.bottom + 4),
                                                        left: Math.max(10, Math.min(window.innerWidth - 250, rect.left + (rect.width / 2) - 110)),
                                                        transform: openUp ? 'translateY(-100%)' : 'none',
                                                        maxHeight: `${maxH}px`
                                                      });
                                                      setOpenDropdownPk(pk);
                                                    }
                                                  }}
                                                  aria-expanded={openDropdownPk === pk}
                                                  style={{ fontSize: '11px', whiteSpace: 'nowrap' }}
                                                >
                                                  Stock from ({checkedCount})
                                                </button>
                                                {openDropdownPk === pk && createPortal(
                                                  <div
                                                    className="dropdown-menu show p-2 shadow stock-from-popup"
                                                    style={{
                                                      minWidth: '220px',
                                                      maxWidth: '320px',
                                                      maxHeight: dropdownPos.maxHeight || '260px',
                                                      overflowY: 'auto',
                                                      zIndex: 99999,
                                                      display: 'block',
                                                      position: 'fixed',
                                                      top: `${dropdownPos.top}px`,
                                                      left: `${dropdownPos.left}px`,
                                                      transform: dropdownPos.transform,
                                                      backgroundColor: '#fff',
                                                      border: '1px solid rgba(0,0,0,0.15)',
                                                      borderRadius: '6px',
                                                      boxShadow: '0 0.5rem 1rem rgba(0,0,0,0.175)'
                                                    }}
                                                    onClick={(e) => e.stopPropagation()}
                                                  >
                                                    <div className="small fw-bold text-muted mb-1 text-uppercase" style={{ fontSize: '11px' }}>Available Plain Stock:</div>
                                                    {(() => {
                                                      const preview = stockWarnings[index];
                                                      const linesToRender = (preview?.lines && preview.lines.length > 0) ? preview.lines : (poolData?.lines || []);
                                                      if (linesToRender.length > 0) {
                                                        return linesToRender.map(line => {
                                                          const isChecked = activeLineKeys.includes(line.key);
                                                          return (
                                                            <div className="form-check" key={line.key}>
                                                              <input
                                                                className="form-check-input"
                                                                type="checkbox"
                                                                id={`edit_line_${index}_${line.key}`}
                                                                checked={isChecked}
                                                                onChange={(e) => handleToggleLine(pk, line.key, e.target.checked)}
                                                              />
                                                              <label className="form-check-label small" htmlFor={`edit_line_${index}_${line.key}`}>
                                                                {line.label}: <b>{line.available}</b>
                                                              </label>
                                                            </div>
                                                          );
                                                        });
                                                      }
                                                      return availableSources.map(s => {
                                                        const sIdStr = (s._id || s).toString();
                                                        const isChecked = selectedSources.some(id => (id?._id || id)?.toString() === sIdStr);
                                                        const srcFound = (poolData?.sources || []).find(src => (src.companyId?._id || src.companyId)?.toString() === sIdStr)
                                                          || (poolData?.eligibleSuppliers || []).find(src => (src.companyId?._id || src.companyId)?.toString() === sIdStr)
                                                          || (poolData?.eligibleIncomingCompanies || []).find(src => (src.companyId?._id || src.companyId)?.toString() === sIdStr);
                                                        const sAvail = srcFound?.available !== undefined
                                                          ? getLiveSourceAvailability(poolData, rows, pk, sIdStr, bottlePerBoxes, poolSourcesMap, index)
                                                          : (sIdStr === String(row.companyId?._id || row.companyId) ? currentShownStock : 0);
                                                        return (
                                                          <div className="form-check" key={sIdStr}>
                                                            <input
                                                              className="form-check-input"
                                                              type="checkbox"
                                                              id={`edit_src_${index}_${sIdStr}`}
                                                              checked={isChecked}
                                                              onChange={(e) => handleToggleSource(pk, sIdStr, e.target.checked)}
                                                            />
                                                            <label className="form-check-label small" htmlFor={`edit_src_${index}_${sIdStr}`}>
                                                              {s.name}: <b>{sAvail}</b>
                                                            </label>
                                                          </div>
                                                        );
                                                      });
                                                    })()}
                                                  </div>,
                                                  document.body
                                                )}
                                              </div>
                                            );
                                          })()}
                                        </td>
                                      )}
                                      <td className={rowIsExceeding ? 'bg-warning text-dark' : ''} title={rowTooltip}>
                                        <input
                                          type="number"
                                          className={`form-control form-control-sm shadow-none text-center ${rowIsExceeding ? 'bg-warning text-dark fw-bold' : ''}`}
                                          value={row.orderQty}
                                          onChange={(e) => handleRowChange(index, 'orderQty', e.target.value)}
                                          title={rowTooltip}
                                          onBlur={() => {
                                            if (rowIsExceeding && warningDetails?.openingStock !== null) {
                                              Swal.fire({
                                                toast: true,
                                                position: 'top-end',
                                                icon: 'warning',
                                                title: labels.orderExceedsOpeningStock || 'Order Qty exceeds opening plain bottle stock',
                                                text: `Opening Stock: ${warningDetails.openingStock}`,
                                                showConfirmButton: false,
                                                timer: 3000
                                              });
                                            }
                                          }}
                                          min="1"
                                          required
                                        />
                                      </td>
                                      <td>
                                        <input
                                          type="number"
                                          className={`form-control form-control-sm shadow-none text-center ${poolInfo && poolInfo.isCoatedExceeded ? 'border-danger bg-danger bg-opacity-10 text-danger fw-bold' : ''}`}
                                          value={row.coatedQty}
                                          onChange={(e) => handleRowChange(index, 'coatedQty', e.target.value)}
                                          title={poolInfo && poolInfo.isCoatedExceeded ? `Only ${poolInfo.baseStock} bottles available for ${poolInfo.plainBottleName}` : ''}
                                        />
                                        {(() => {
                                          const pk = getPoolKey(row.companyId, row.bottleName || row.plainBottle, bottlePerBoxes);
                                          const poolData = openingStockMap[pk] || {};
                                          const activeKeys = getActiveLineKeys(pk, poolData, row, poolLinesMap, poolSourcesMap, companies);
                                          let checkedLines = [];
                                          if (poolData?.lines && poolData.lines.length > 0) {
                                            checkedLines = poolData.lines.filter(l => activeKeys.includes(l.key));
                                          } else {
                                            const sList = poolData?.sources || [];
                                            const curRowComp = (row.companyId?._id || row.companyId)?.toString();
                                            const sSources = (poolSourcesMap[pk] || row.stockSources || [curRowComp]).map(s => (s?._id || s)?.toString());
                                            checkedLines = sList
                                              .filter(s => {
                                                const idStr = (s.companyId?._id || s.companyId)?.toString();
                                                return activeKeys.includes(idStr) || sSources.includes(idStr);
                                              })
                                              .map(s => {
                                                const sId = (s.companyId?._id || s.companyId)?.toString();
                                                const sName = s.companyName || 'Source';
                                                const bpb = Number(row?.bottlePerBox) || null;
                                                return {
                                                  key: sId,
                                                  companyId: sId,
                                                  companyName: sName,
                                                  label: sName,
                                                  available: Number(s.available) || 0,
                                                  bottlePerBox: bpb,
                                                  hasMaster: true
                                                };
                                              });
                                          }

                                          if (checkedLines.length < 2) return null;

                                          const reqQty = Number(row.coatedQty) || 0;
                                          const alloc = Array.isArray(row.stockAllocation) ? row.stockAllocation : [];
                                          const carriedAlloc = Array.isArray(row.carriedStockAllocation) ? row.carriedStockAllocation : [];
                                          const splits = Array.isArray(row.bottleSplits) ? row.bottleSplits : [];
                                          let allocSum = 0;
                                          let errorMsg = null;

                                          for (let lIdx = 0; lIdx < checkedLines.length; lIdx++) {
                                            const line = checkedLines[lIdx];
                                            const partObj = alloc.find(a => (
                                              (a.companyId?._id || a.companyId)?.toString() === line.companyId &&
                                              (!line.bottleId || (a.bottleId?._id || a.bottleId)?.toString() === line.bottleId || (a.bottleName && line.bottleName && a.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase()))
                                            )) || (alloc.length === checkedLines.length && !alloc[0]?.bottleId && !alloc[0]?.bottleName ? alloc[lIdx] : null)
                                              || (splits.find(s => (s.bottleId?._id || s.bottleId)?.toString() === line.bottleId || (s.bottleName && line.bottleName && s.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase())));
                                            const carriedPartObj = carriedAlloc.find(ca => (
                                              (ca.companyId?._id || ca.companyId)?.toString() === line.companyId &&
                                              (!line.bottleId || (ca.bottleId?._id || ca.bottleId)?.toString() === line.bottleId || (ca.bottleName && line.bottleName && ca.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase()))
                                            )) || (carriedAlloc.length === checkedLines.length && !carriedAlloc[0]?.bottleId && !carriedAlloc[0]?.bottleName ? carriedAlloc[lIdx] : null);
                                            const carriedPartQty = carriedPartObj ? Number(carriedPartObj.qty) : 0;
                                            const partQty = (partObj !== undefined && partObj.qty !== null && partObj.qty !== '') ? Number(partObj.qty) : carriedPartQty;
                                            allocSum += partQty;

                                            if (carriedPartQty > 0 && partQty < carriedPartQty && !errorMsg) {
                                              errorMsg = `Cannot reduce ${line.label} below carried quantity of ${carriedPartQty}`;
                                            }

                                            const netPartQty = Math.max(0, partQty - carriedPartQty);
                                            if (netPartQty > line.available && !errorMsg) {
                                              errorMsg = `Only ${line.available} bottles available for ${line.label}`;
                                            }
                                          }
                                          const isUneditedImport = (Boolean(row.importedFromId) || Number(row.carriedFromCoatedQty || 0) > 0) && !row.isEditedAfterImport;
                                          if (!errorMsg && allocSum !== reqQty && !isUneditedImport) {
                                            errorMsg = `Split must add up to ${reqQty} (now ${allocSum})`;
                                          }

                                          return (
                                            <div className="mt-1">
                                              <div className="d-flex flex-wrap gap-1 align-items-center justify-content-center" style={{ fontSize: '11px' }}>
                                                {checkedLines.map((line, lIdx) => {
                                                  const partObj = alloc.find(a => (
                                                    (a.companyId?._id || a.companyId)?.toString() === line.companyId &&
                                                    (!line.bottleId || (a.bottleId?._id || a.bottleId)?.toString() === line.bottleId || (a.bottleName && line.bottleName && a.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase()))
                                                  )) || (alloc.length === checkedLines.length && !alloc[0]?.bottleId && !alloc[0]?.bottleName ? alloc[lIdx] : null)
                                                    || (splits.find(s => (s.bottleId?._id || s.bottleId)?.toString() === line.bottleId || (s.bottleName && line.bottleName && s.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase())));
                                                  const carriedPartObjInput = carriedAlloc.find(ca => (
                                                    (ca.companyId?._id || ca.companyId)?.toString() === line.companyId &&
                                                    (!line.bottleId || (ca.bottleId?._id || ca.bottleId)?.toString() === line.bottleId || (ca.bottleName && line.bottleName && ca.bottleName.trim().toLowerCase() === line.bottleName.trim().toLowerCase()))
                                                  )) || (carriedAlloc.length === checkedLines.length && !carriedAlloc[0]?.bottleId && !carriedAlloc[0]?.bottleName ? carriedAlloc[lIdx] : null);
                                                  const carriedPartQtyInput = carriedPartObjInput ? Number(carriedPartObjInput.qty) : 0;
                                                  const partQty = (partObj !== undefined && partObj.qty !== null && partObj.qty !== '') ? partObj.qty : (carriedPartQtyInput > 0 ? carriedPartQtyInput : 0);
                                                  const bpbText = line.bottlePerBox ? ` (${line.bottlePerBox})` : '';
                                                  const hasMaster = line.hasMaster !== false && Boolean(line.bottlePerBox);
                                                  return (
                                                    <div key={line.key} className="d-flex align-items-center gap-1" title={!hasMaster ? `No Bottle Per Box master for ${line.bottleName || line.label}` : `Bottle Per Box: ${line.bottlePerBox}`}>
                                                      <span className={`badge ${hasMaster ? 'bg-secondary' : 'bg-danger'}`} style={{ fontSize: '10px' }}>
                                                        {line.label}{bpbText}
                                                      </span>
                                                      <input
                                                        type="number"
                                                        className={`form-control form-control-sm text-center p-0 ${!hasMaster ? 'is-invalid bg-light' : ''}`}
                                                        style={{ width: '60px', height: '24px', fontSize: '11px' }}
                                                        value={hasMaster ? partQty : ''}
                                                        onChange={(e) => handleSplitChange(index, line.key, e.target.value)}
                                                        disabled={!hasMaster}
                                                        min="0"
                                                        placeholder={!hasMaster ? 'N/A' : '0'}
                                                      />
                                                    </div>
                                                  );
                                                })}
                                              </div>
                                              {checkedLines.some(l => !l.hasMaster || !l.bottlePerBox) && (
                                                <div className="text-danger fw-bold text-center mt-1" style={{ fontSize: '0.70rem', lineHeight: '1.2' }}>
                                                  <i className="bi bi-exclamation-triangle-fill me-1"></i>
                                                  Missing Bottle Per Box master for: {checkedLines.filter(l => !l.hasMaster || !l.bottlePerBox).map(l => l.bottleName || l.label).join(', ')}
                                                </div>
                                              )}
                                              {errorMsg && (
                                                <div className="text-danger fw-bold text-center mt-1" style={{ fontSize: '0.72rem', lineHeight: '1.2' }}>
                                                  <i className="bi bi-exclamation-circle-fill me-1"></i>
                                                  {errorMsg}
                                                </div>
                                              )}
                                            </div>
                                          );
                                        })()}
                                        {poolInfo && poolInfo.isCoatedExceeded && (() => {
                                          const thisRowCoated = poolInfo.rowCoatedByIndex[index] || 0;
                                          const otherRowsCoated = poolInfo.totalCoated - thisRowCoated;
                                          const remainingForThisRow = poolInfo.baseStock - otherRowsCoated;
                                          const thisRowExceeds = thisRowCoated > remainingForThisRow;
                                          if (thisRowExceeds) {
                                            return (
                                              <div className="text-danger fw-bold text-center mt-1" style={{ fontSize: '0.72rem', lineHeight: '1.2' }}>
                                                <i className="bi bi-exclamation-circle-fill me-1"></i>
                                                Only {remainingForThisRow} bottles available for {poolInfo.plainBottleName} (after {otherRowsCoated} from other rows).
                                              </div>
                                            );
                                          }
                                          return null;
                                        })()}
                                      </td>
                                      <td>
                                        <input type="number" className="form-control form-control-sm shadow-none text-center" value={row.balanceToMake} onChange={(e) => handleRowChange(index, 'balanceToMake', e.target.value)} />
                                        {isPlanRowCompleted(row) && (
                                          <span className="badge bg-success d-block mt-1" style={{ fontSize: 10 }}>COMPLETED</span>
                                        )}
                                      </td>
                                      {renderGroupCell && (
                                        <td rowSpan={rowSpan} className="align-middle text-center" style={{ backgroundColor: isGrouped ? '#f8f9fa' : 'inherit' }}>
                                          {(() => {
                                            const preview = stockWarnings[index] || {};
                                            const lines = preview.bottlePerBoxLines || row.bottlePerBoxLines || [];
                                            const breakdown = preview.bottleBreakdown || row.bottleBreakdown || [];
                                            const isMultiBottle = breakdown.length > 1 || lines.length > 1;
                                            if (isMultiBottle) {
                                              return breakdown.length > 0
                                                ? breakdown.map((line, lineIndex) => (
                                                  <div key={lineIndex} className="mb-1">
                                                    {line.bottlePerBox
                                                      ? <>
                                                        <div className="small fw-semibold">{line.bottlePerBox}</div>
                                                        <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({line.bottleName})</div>
                                                      </>
                                                      : <div className="small text-danger">Missing Bottle Per Box master ({line.bottleName})</div>}
                                                  </div>
                                                ))
                                                : lines.map((line, lineIndex) => (
                                                  <div key={lineIndex} className="small text-nowrap fw-semibold">{line}</div>
                                                ));
                                            }
                                            return (
                                              <div>
                                                <input
                                                  type="number"
                                                  className={`form-control form-control-sm shadow-none text-center ${!row.boxQty ? 'border-warning' : ''}`}
                                                  value={row.boxQty ?? ''}
                                                  onChange={(e) => handleRowChange(index, 'boxQty', e.target.value)}
                                                  placeholder="Qty"
                                                  min="1"
                                                />
                                                {!row.boxQty && (
                                                  <div className="text-danger text-center mt-1" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>
                                                    No Master (Enter Qty)
                                                  </div>
                                                )}
                                              </div>
                                            );
                                          })()}
                                        </td>
                                      )}
                                      <td>
                                        <input type="number" className="form-control form-control-sm shadow-none text-center" value={row.noOfBoxes} onChange={(e) => handleRowChange(index, 'noOfBoxes', e.target.value)} min="0" />
                                      </td>
                                      <td className="text-center">
                                        {(() => {
                                          const preview = stockWarnings[index] || {};
                                          const breakdown = preview.bottleBreakdown || row.bottleBreakdown || [];
                                          if (breakdown.length > 1 || breakdown.some(line => !line.bottlePerBox)) {
                                            return breakdown.map((line, lineIndex) => (
                                              <div key={lineIndex} className="mb-1">
                                                {line.readyBoxes === null
                                                  ? <div className="small text-danger">Missing Bottle Per Box master ({line.bottleName})</div>
                                                  : <>
                                                    <div className="small fw-semibold">{line.readyBoxes}</div>
                                                    {hasPositiveLooseQty(line.looseQty) && (
                                                      <div className="small text-muted text-nowrap">{formatLooseText(line.looseQty)}</div>
                                                    )}
                                                    <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({line.bottleName})</div>
                                                  </>}
                                              </div>
                                            ));
                                          }
                                          return (
                                            <>
                                              {stockWarningPreviewError || preview.readyBoxes === null || preview.readyBoxes === undefined
                                                ? '—'
                                                : preview.readyBoxes}
                                              {!stockWarningPreviewError && preview.showLooseQty && hasPositiveLooseQty(preview.looseQty) && (
                                                <div className="small text-muted text-nowrap">{formatLooseText(preview.looseQty)}</div>
                                              )}
                                            </>
                                          );
                                        })()}
                                      </td>
                                      <td className="text-center align-middle">
                                        {(() => {
                                          const qty = Number(row.dispatchBalance) || 0;
                                          const bpb = Number(row.boxQty) || 0;
                                          const boxes = bpb > 0 ? Math.floor(qty / bpb) : qty;
                                          const loose = bpb > 0 ? qty % bpb : 0;
                                          return (
                                            <>
                                              <input
                                                type="number"
                                                className="form-control form-control-sm shadow-none text-center"
                                                value={boxes}
                                                onChange={(e) => {
                                                  const newBoxes = Math.max(0, Number(e.target.value) || 0);
                                                  handleRowChange(index, 'dispatchBalance', bpb > 0 ? newBoxes * bpb + loose : newBoxes);
                                                }}
                                                min="0"
                                              />
                                              {bpb > 0 && hasPositiveLooseQty(loose) && (
                                                <div className="small text-muted text-nowrap mt-1">{formatLooseText(loose)}</div>
                                              )}
                                            </>
                                          );
                                        })()}
                                      </td>
                                      <td className="text-center align-middle">
                                        {(() => {
                                          const qty = Number(row.soldQty) || 0;
                                          const bpb = Number(row.boxQty) || 0;
                                          const boxes = bpb > 0 ? Math.floor(qty / bpb) : qty;
                                          const loose = bpb > 0 ? qty % bpb : 0;
                                          return (
                                            <>
                                              <input
                                                type="number"
                                                className="form-control form-control-sm shadow-none text-center"
                                                value={boxes}
                                                onChange={(e) => {
                                                  const newBoxes = Math.max(0, Number(e.target.value) || 0);
                                                  handleRowChange(index, 'soldQty', bpb > 0 ? newBoxes * bpb + loose : newBoxes);
                                                }}
                                                min="0"
                                              />
                                              {bpb > 0 && hasPositiveLooseQty(loose) && (
                                                <div className="small text-muted text-nowrap mt-1">{formatLooseText(loose)}</div>
                                              )}
                                            </>
                                          );
                                        })()}
                                      </td>
                                      <td>
                                        <input type="text" className="form-control form-control-sm shadow-none" value={row.remarks} onChange={(e) => handleRowChange(index, 'remarks', e.target.value)} />
                                      </td>
                                      <td className="text-center align-middle">
                                        <button
                                          type="button"
                                          className="btn btn-sm btn-light text-danger rounded-circle shadow-sm"
                                          onClick={() => removeRow(index)}
                                          disabled={rows.length === 1}
                                        >
                                          <i className="bi bi-trash"></i>
                                        </button>
                                      </td>
                                    </tr>
                                  );
                                });
                              })()}
                            </tbody>
                            <tfoot className="table-light fw-bold">
                              {(() => {
                                const stockByBottle = new Map();
                                group.items.forEach(row => {
                                  const poolKey = getPoolKey(row.companyId, row.bottleName || row.plainBottle, bottlePerBoxes);
                                  if (!poolKey || stockByBottle.has(poolKey)) return;
                                  const rowIndex = rows.findIndex(r => r === row || (r._id && row._id && String(r._id) === String(row._id)));
                                  const preview = rowIndex >= 0 ? stockWarnings[rowIndex] : null;
                                  let cellStockVal = null;
                                  if (preview && preview.plainStock !== undefined && preview.plainStock !== null) {
                                    cellStockVal = Number(preview.plainStock);
                                  }
                                  const stockValue = (cellStockVal !== null && Number.isFinite(cellStockVal))
                                    ? cellStockVal
                                    : (poolDerivedStats[poolKey]?.shownStock ?? row.plainStock ?? 0);
                                  const numericStock = Number(stockValue);
                                  if (Number.isFinite(numericStock)) stockByBottle.set(poolKey, numericStock);
                                });
                                const totalPlainStock = Array.from(stockByBottle.values()).reduce((sum, stock) => sum + stock, 0);
                                const totalOrderQty = group.items.reduce((sum, row) => sum + (Number(row.orderQty) || 0), 0);
                                const totalNoOfBoxes = group.items.reduce((sum, row) => sum + (Number(row.noOfBoxes) || 0), 0);
                                const totalReadyBoxes = readyBoxesFooterTotals[group.id] === undefined
                                  ? 0
                                  : readyBoxesFooterTotals[group.id];
                                const totalDispatchPending = group.items.reduce((sum, row) => sum + (Number(row.dispatchBalance) || 0), 0);
                                const totalSoldQty = group.items.reduce((sum, row) => sum + (Number(row.soldQty) || 0), 0);

                                return (
                                  <tr>
                                    <td colSpan={5}></td>
                                    <td className="text-center">{totalPlainStock}</td>
                                    <td className="text-center">{totalOrderQty}</td>
                                    <td></td>
                                    <td></td>
                                    <td></td>
                                    <td className="text-center">{totalNoOfBoxes}</td>
                                    <td className="text-center">{totalReadyBoxes === null ? '—' : totalReadyBoxes}</td>
                                    <td className="text-center">{totalDispatchPending}</td>
                                    <td className="text-center">{totalSoldQty}</td>
                                    <td></td>
                                    <td></td>
                                  </tr>
                                );
                              })()}
                            </tfoot>
                          </table>
                        </div>

                        {/* No acknowledgement banner — stock exceeded rows are highlighted yellow inline */}

                        <div className="d-flex justify-content-between">
                          <button type="button" className="btn btn-sm btn-outline-primary shadow-sm" onClick={() => addEntryRow(group.id)}>
                            <i className="bi bi-plus-lg me-1"></i> Add Entry Row
                          </button>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>

              <div className="d-flex justify-content-start mb-4">
                <button type="button" className="btn btn-dark shadow-sm px-4" onClick={addNewSection}>
                  <i className="bi bi-plus-circle-fill me-2"></i> Add New Bottle Plan Section
                </button>
              </div>

              <div className="d-flex gap-2 mt-4 user-form-actions border-top pt-4">
                <button type="submit" className="btn-accent px-5 py-3 flex-grow-1" disabled={loading}>
                  <i className="bi bi-check2-circle me-2" /> {loading ? 'Saving...' : 'Save All Plans'}
                </button>
                <button type="button" onClick={() => navigate('/lacquer-plan')} className="btn-ghost px-5 py-3 text-decoration-none text-center">
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>

      {showMissingSpecModal && (
        <div className="modal fade show d-block" style={{ backgroundColor: 'rgba(15, 23, 42, 0.6)', zIndex: 1050, backdropFilter: 'blur(6px)' }}>
          <div className="modal-dialog modal-dialog-centered" style={{ maxWidth: '540px' }}>
            <div className="modal-content border-0 shadow-lg rounded-4 overflow-hidden" style={{ boxShadow: '0 20px 40px rgba(0,0,0,0.2)' }}>
              <div className="modal-header border-bottom-0 py-3 px-4 d-flex align-items-center justify-content-between" style={{ background: 'linear-gradient(135deg, var(--accent, #00aeef), #8b5cf6)', color: '#ffffff' }}>
                <h5 className="modal-title fw-bold text-white mb-0 d-flex align-items-center gap-2" style={{ fontSize: '1.15rem' }}>
                  <i className="bi bi-gear-fill fs-5"></i>
                  Add Bottle Specs
                </h5>
                <button type="button" className="btn-close btn-close-white shadow-none" onClick={() => setShowMissingSpecModal(false)}></button>
              </div>
              <div className="modal-body p-4 bg-white">
                <div className="alert py-3 px-3 small mb-4 rounded-3 border-0 d-flex gap-2 align-items-start" style={{ background: 'rgba(0, 174, 239, 0.08)', border: '1px solid rgba(0, 174, 239, 0.25)', color: 'var(--text-primary, #1e293b)' }}>
                  <i className="bi bi-info-circle-fill mt-1 flex-shrink-0" style={{ color: 'var(--accent, #00aeef)', fontSize: '1.1rem' }}></i>
                  <div>Bottle <strong style={{ color: 'var(--accent, #00aeef)' }}>{missingSpecData.bottleName}</strong> is missing specifications for this Brand. Please add it to continue.</div>
                </div>
                <div className="row g-3 mb-3">
                  <div className="col-md-6">
                    <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Company</label>
                    <input type="text" className="form-control shadow-none rounded-3 py-2 fw-semibold" style={{ backgroundColor: '#f8fafc', borderColor: '#e2e8f0', color: 'var(--text-primary, #1e293b)' }} value={missingSpecData.companyName} disabled />
                  </div>
                  <div className="col-md-6">
                    <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Brand</label>
                    <input type="text" className="form-control shadow-none rounded-3 py-2 fw-semibold" style={{ backgroundColor: '#f8fafc', borderColor: '#e2e8f0', color: 'var(--accent, #00aeef)' }} value={missingSpecData.brandName} disabled />
                  </div>
                </div>
                <div className="mb-3">
                  <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Bottle Name</label>
                  <input
                    type="text"
                    className="form-control shadow-none rounded-3 py-2 fw-bold"
                    style={{ backgroundColor: '#f8fafc', borderColor: '#e2e8f0', color: 'var(--text-primary, #1e293b)' }}
                    value={missingSpecData.bottleName}
                    disabled
                  />
                </div>

                <div className="mb-3">
                  <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Bottle Code</label>
                  <input
                    type="text"
                    className="form-control shadow-none bg-white rounded-3 py-2"
                    style={{ borderColor: '#e2e8f0' }}
                    value={missingSpecData.code}
                    onChange={(e) => setMissingSpecData({ ...missingSpecData, code: e.target.value })}
                    placeholder="Optional code"
                  />
                </div>

                <div className="row g-3 mb-3">
                  <div className="col-md-6">
                    <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Printing Type</label>
                    <CreatableSelect
                      options={printingTypeOptions}
                      value={printingTypeOptions.find(o => o.value === missingSpecData.printingTypeId) || (missingSpecData.printingTypeId ? { value: missingSpecData.printingTypeId, label: missingSpecData.printingTypeId } : null)}
                      onChange={(selected) => setMissingSpecData({ ...missingSpecData, printingTypeId: selected ? selected.value : '' })}
                      onCreateOption={handleCreatePrintingTypeForSpec}
                      placeholder="Select or type new..."
                      isClearable
                      isSearchable
                      closeMenuOnScroll={(e) => true}
                      menuPosition="fixed"
                      menuPlacement="auto"
                      menuPortalTarget={document.body}
                      styles={{
                        menuPortal: base => ({ ...base, zIndex: 9999 }),
                        control: (base, state) => ({
                          ...base,
                          borderColor: state.isFocused ? 'var(--accent, #00aeef)' : '#e2e8f0',
                          borderRadius: '0.5rem',
                          minHeight: '38px',
                          boxShadow: state.isFocused ? '0 0 0 3px rgba(0, 174, 239, 0.15)' : 'none',
                          '&:hover': {
                            borderColor: 'var(--accent, #00aeef)'
                          }
                        })
                      }}
                      formatCreateLabel={(inputValue) => `Create "${inputValue}"`}
                    />
                  </div>
                  <div className="col-md-6">
                    <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Printing Color</label>
                    <CreatableSelect
                      options={printingColorOptions}
                      value={printingColorOptions.find(o => o.value === missingSpecData.printingColorId) || (missingSpecData.printingColorId ? { value: missingSpecData.printingColorId, label: missingSpecData.printingColorId } : null)}
                      onChange={(selected) => setMissingSpecData({ ...missingSpecData, printingColorId: selected ? selected.value : '' })}
                      onCreateOption={handleCreatePrintingColorForSpec}
                      placeholder="Select or type new..."
                      isClearable
                      isSearchable
                      closeMenuOnScroll={(e) => true}
                      menuPosition="fixed"
                      menuPlacement="auto"
                      menuPortalTarget={document.body}
                      styles={{
                        menuPortal: base => ({ ...base, zIndex: 9999 }),
                        control: (base, state) => ({
                          ...base,
                          borderColor: state.isFocused ? 'var(--accent, #00aeef)' : '#e2e8f0',
                          borderRadius: '0.5rem',
                          minHeight: '38px',
                          boxShadow: state.isFocused ? '0 0 0 3px rgba(0, 174, 239, 0.15)' : 'none',
                          '&:hover': {
                            borderColor: 'var(--accent, #00aeef)'
                          }
                        })
                      }}
                      formatCreateLabel={(inputValue) => `Create "${inputValue}"`}
                    />
                  </div>
                </div>

                <div>
                  <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Bottle Per Box</label>
                  <input
                    type="number"
                    className="form-control shadow-none bg-white rounded-3 py-2"
                    style={{ borderColor: '#e2e8f0' }}
                    value={missingSpecData.bottlePerBox}
                    onChange={(e) => setMissingSpecData({ ...missingSpecData, bottlePerBox: e.target.value })}
                    placeholder="Enter quantity per box"
                    min="1"
                  />
                </div>
              </div>
              <div className="modal-footer bg-light bg-opacity-50 border-top px-4 py-3 d-flex justify-content-end gap-2" style={{ borderColor: 'var(--card-border, #e2e8f0)' }}>
                <button type="button" className="btn-ghost px-4 py-2" onClick={() => setShowMissingSpecModal(false)}>Cancel</button>
                <button type="button" className="btn-accent px-4 py-2 d-flex align-items-center gap-2" onClick={handleSaveMissingSpec} disabled={creatingSpec}>
                  {creatingSpec ? (
                    <><span className="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Saving...</>
                  ) : (
                    <><i className="bi bi-check2-circle"></i> Save Spec</>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showMissingPlainBottleModal && (
        <div className="modal fade show d-block" style={{ backgroundColor: 'rgba(15, 23, 42, 0.6)', zIndex: 1050, backdropFilter: 'blur(6px)' }}>
          <div className="modal-dialog modal-dialog-centered" style={{ maxWidth: '540px' }}>
            <div className="modal-content border-0 shadow-lg rounded-4 overflow-hidden" style={{ boxShadow: '0 20px 40px rgba(0,0,0,0.2)' }}>
              <div className="modal-header border-bottom-0 py-3 px-4 d-flex align-items-center justify-content-between" style={{ background: 'linear-gradient(135deg, var(--accent, #00aeef), #8b5cf6)', color: '#ffffff' }}>
                <h5 className="modal-title fw-bold text-white mb-0 d-flex align-items-center gap-2" style={{ fontSize: '1.15rem' }}>
                  <i className="bi bi-plus-circle-fill fs-5"></i>
                  Add Plain Bottle
                </h5>
                <button type="button" className="btn-close btn-close-white shadow-none" onClick={() => setShowMissingPlainBottleModal(false)}></button>
              </div>
              <div className="modal-body p-4 bg-white">
                <div className="alert py-3 px-3 small mb-4 rounded-3 border-0 d-flex gap-2 align-items-start" style={{ background: 'rgba(0, 174, 239, 0.08)', border: '1px solid rgba(0, 174, 239, 0.25)', color: 'var(--text-primary, #1e293b)' }}>
                  <i className="bi bi-info-circle-fill mt-1 flex-shrink-0" style={{ color: 'var(--accent, #00aeef)', fontSize: '1.1rem' }}></i>
                  <div>Plain Bottle <strong style={{ color: 'var(--accent, #00aeef)' }}>{missingPlainBottleData.bottleName}</strong> is missing from the <strong>Bottle Per Box master</strong>. Please add it to continue.</div>
                </div>
                <div className="row g-3 mb-3">
                  <div className="col-md-6">
                    <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Company</label>
                    <input type="text" className="form-control shadow-none rounded-3 py-2 fw-semibold" style={{ backgroundColor: '#f8fafc', borderColor: '#e2e8f0', color: 'var(--text-primary, #1e293b)' }} value={missingPlainBottleData.companyName} disabled />
                  </div>
                  <div className="col-md-6">
                    <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Brand</label>
                    {missingPlainBottleData.brandId && missingPlainBottleData.brandName ? (
                      <input type="text" className="form-control shadow-none rounded-3 py-2 fw-semibold" style={{ backgroundColor: '#f8fafc', borderColor: '#e2e8f0', color: 'var(--accent, #00aeef)' }} value={missingPlainBottleData.brandName} disabled />
                    ) : (
                      <select
                        className="form-select shadow-none rounded-3 py-2 fw-semibold"
                        style={{ borderColor: '#e2e8f0', color: 'var(--text-primary, #1e293b)' }}
                        value={missingPlainBottleData.brandId || ''}
                        onChange={(e) => {
                          const sel = brands.find(b => String(b._id) === String(e.target.value));
                          setMissingPlainBottleData({
                            ...missingPlainBottleData,
                            brandId: e.target.value,
                            brandName: sel?.name || '',
                          });
                        }}
                      >
                        <option value="">Select Brand...</option>
                        {(brands || [])
                          .filter(b => !missingPlainBottleData.companyId || !b.companyId || String(b.companyId?._id || b.companyId) === String(missingPlainBottleData.companyId))
                          .map(b => (
                            <option key={b._id} value={b._id}>{b.name}</option>
                          ))}
                      </select>
                    )}
                  </div>
                </div>
                <div className="mb-3">
                  <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Plain Bottle Name</label>
                  <input
                    type="text"
                    className="form-control shadow-none bg-white rounded-3 py-2 fw-bold"
                    style={{ borderColor: 'var(--accent, #00aeef)', borderWidth: '1.5px', color: 'var(--text-primary, #1e293b)' }}
                    value={missingPlainBottleData.bottleName}
                    onChange={(e) => setMissingPlainBottleData({ ...missingPlainBottleData, bottleName: e.target.value })}
                    placeholder="Enter Plain Bottle Name"
                  />
                </div>

                <div className="mb-3">
                  <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Bottle Per Box</label>
                  <input
                    type="number"
                    className="form-control shadow-none bg-white rounded-3 py-2"
                    style={{ borderColor: '#e2e8f0' }}
                    value={missingPlainBottleData.bottlePerBox}
                    onChange={(e) => setMissingPlainBottleData({ ...missingPlainBottleData, bottlePerBox: e.target.value })}
                    placeholder="Enter quantity per box"
                    min="1"
                  />
                </div>

                <div className="row g-3">
                  <div className="col-md-6">
                    <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Printing Type</label>
                    <CreatableSelect
                      options={printingTypeOptions}
                      value={printingTypeOptions.find(o => o.value === missingPlainBottleData.printingTypeId) || (missingPlainBottleData.printingTypeId ? { value: missingPlainBottleData.printingTypeId, label: missingPlainBottleData.printingTypeId } : null)}
                      onChange={(selected) => setMissingPlainBottleData({ ...missingPlainBottleData, printingTypeId: selected ? selected.value : '' })}
                      onCreateOption={handleCreatePrintingTypeForPlainBottle}
                      placeholder="Select or type new..."
                      isClearable
                      isSearchable
                      closeMenuOnScroll={(e) => true}
                      menuPosition="fixed"
                      menuPlacement="auto"
                      menuPortalTarget={document.body}
                      styles={{
                        menuPortal: base => ({ ...base, zIndex: 9999 }),
                        control: (base, state) => ({
                          ...base,
                          borderColor: state.isFocused ? 'var(--accent, #00aeef)' : '#e2e8f0',
                          borderRadius: '0.5rem',
                          minHeight: '38px',
                          boxShadow: state.isFocused ? '0 0 0 3px rgba(0, 174, 239, 0.15)' : 'none',
                          '&:hover': {
                            borderColor: 'var(--accent, #00aeef)'
                          }
                        })
                      }}
                      formatCreateLabel={(inputValue) => `Create "${inputValue}"`}
                    />
                  </div>
                  <div className="col-md-6">
                    <label className="form-label text-uppercase small fw-bold mb-1" style={{ color: 'var(--text-secondary, #475569)', fontSize: '0.75rem', letterSpacing: '0.5px' }}>Printing Color</label>
                    <CreatableSelect
                      options={printingColorOptions}
                      value={printingColorOptions.find(o => o.value === missingPlainBottleData.printingColorId) || (missingPlainBottleData.printingColorId ? { value: missingPlainBottleData.printingColorId, label: missingPlainBottleData.printingColorId } : null)}
                      onChange={(selected) => setMissingPlainBottleData({ ...missingPlainBottleData, printingColorId: selected ? selected.value : '' })}
                      onCreateOption={handleCreatePrintingColorForPlainBottle}
                      placeholder="Select or type new..."
                      isClearable
                      isSearchable
                      closeMenuOnScroll={(e) => true}
                      menuPosition="fixed"
                      menuPlacement="auto"
                      menuPortalTarget={document.body}
                      styles={{
                        menuPortal: base => ({ ...base, zIndex: 9999 }),
                        control: (base, state) => ({
                          ...base,
                          borderColor: state.isFocused ? 'var(--accent, #00aeef)' : '#e2e8f0',
                          borderRadius: '0.5rem',
                          minHeight: '38px',
                          boxShadow: state.isFocused ? '0 0 0 3px rgba(0, 174, 239, 0.15)' : 'none',
                          '&:hover': {
                            borderColor: 'var(--accent, #00aeef)'
                          }
                        })
                      }}
                      formatCreateLabel={(inputValue) => `Create "${inputValue}"`}
                    />
                  </div>
                </div>
              </div>
              <div className="modal-footer bg-light bg-opacity-50 border-top px-4 py-3 d-flex justify-content-end gap-2" style={{ borderColor: 'var(--card-border, #e2e8f0)' }}>
                <button type="button" className="btn-ghost px-4 py-2" onClick={() => setShowMissingPlainBottleModal(false)}>Cancel</button>
                <button type="button" className="btn-accent px-4 py-2 d-flex align-items-center gap-2" onClick={handleSaveMissingPlainBottle} disabled={creatingSpec}>
                  {creatingSpec ? (
                    <><span className="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span> Saving...</>
                  ) : (
                    <><i className="bi bi-plus-circle"></i> Create Plain Bottle</>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
