import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useDispatch, useSelector } from 'react-redux';
import { useNavigate, useParams, useLocation } from 'react-router-dom';
import { fetchPrintingPlanById, updatePrintingPlan, clearCurrentPlan, createPrintingPlan, deletePrintingPlan } from '../../redux/slices/printingPlanSlice';
import { fetchBottleSpecs } from '../../redux/slices/bottleSpecSlice';
import { fetchBrands } from '../../redux/slices/brandSlice';
import { fetchVariants } from '../../redux/slices/variantSlice';
import { fetchBottlePerBoxes } from '../../redux/slices/bottlePerBoxSlice';
import { fetchCompanies } from '../../redux/slices/companySlice';
import { fetchPrintingTypes } from '../../redux/slices/printingTypeSlice';
import { fetchPrintingColors } from '../../redux/slices/printingColorSlice';
import { fetchItemTypes } from '../../redux/slices/itemTypeSlice';
import Select from 'react-select';
import CreatableSelect from 'react-select/creatable';
import API from '../../services/api';
import Swal from 'sweetalert2';
import { useAbility } from '@casl/react';
import { AbilityContext } from '../../context/AbilityContext';
import { usePrintingPlanLanguage } from '../../hooks/usePrintingPlanLanguage';
import {
  fetchPrintingPlanCalculations,
  fetchPrintingStockPoolTotal,
  fetchPrintingStockPoolWarnings,
  buildPrintingStockAllocation,
  getActivePrintingLineKeys as resolveActivePrintingLineKeys,
  getPrintingStockLineKeys
} from '../../utils/printingPlanCalcs';
import { hasPositiveLooseQty, formatLooseText } from '../../utils/planQuantityUtils';

const getLineStockDisplay = line => {
  const baseline = Number(line?.baselineAvailable);
  return Number.isFinite(baseline) ? baseline : (Number(line?.available) || 0);
};

const getStockLineKeys = getPrintingStockLineKeys;

const getCarriedReadyQty = item => {
  const carriedAllocations = Array.isArray(item?.carriedStockAllocation) ? item.carriedStockAllocation : [];
  const allocationTotal = carriedAllocations.reduce((total, allocation) => total + (Number(allocation.qty) || 0), 0);
  return allocationTotal > 0
    ? allocationTotal
    : Number(item?.carriedProducedQty || item?.carriedFromProducedQty) || 0;
};

export const sortTypesList = (types = []) => {
  const getRank = (name) => {
    const s = (name || '').trim().toUpperCase();
    if (s.includes('GP')) return 1;
    if (s.includes('LID')) return 2;
    if (s.includes('BULK')) return 3;
    return 4;
  };
  return [...types].sort((a, b) => {
    const rankA = getRank(a.name);
    const rankB = getRank(b.name);
    if (rankA !== rankB) return rankA - rankB;
    return (a.name || '').localeCompare(b.name || '');
  });
};

export const getItemTypeSpecificOptions = (it) => {
  if (!it) return [];
  const optsSet = new Set();
  if (Array.isArray(it.options)) {
    it.options.forEach(opt => {
      const val = typeof opt === 'string' ? opt.trim() : (opt?.name || opt?.value || '').trim();
      if (val) optsSet.add(val);
    });
  }
  if (optsSet.size === 0 && it.name && it.name.trim()) {
    optsSet.add(it.name.trim());
  }
  return Array.from(optsSet).map(o => ({ value: o, label: o }));
};

export const getOrderedHeaders = (selectedItemTypeOptions = {}, sortedTypes = []) => {
  const ordered = [];
  sortedTypes.forEach(it => {
    const typeOptions = selectedItemTypeOptions[it.name] || [];
    typeOptions.forEach(opt => {
      if (!ordered.includes(opt)) ordered.push(opt);
    });
  });
  Object.keys(selectedItemTypeOptions).forEach(k => {
    if (!sortedTypes.some(it => it.name === k)) {
      (selectedItemTypeOptions[k] || []).forEach(opt => {
        if (!ordered.includes(opt)) ordered.push(opt);
      });
    }
  });
  return ordered;
};


const computePrintingSplitSuggestion = (qty, sources, sourcesAvailMap, ownCompId) => {
  const reqQty = Number(qty) || 0;
  const ownCompStr = (ownCompId?._id || ownCompId)?.toString();
  if (reqQty <= 0) {
    return sources.map(s => ({ companyId: (s?._id || s)?.toString(), qty: 0 }));
  }
  const sorted = [...sources].sort((a, b) => {
    const aStr = (a?._id || a)?.toString();
    const bStr = (b?._id || b)?.toString();
    if (aStr === ownCompStr) return -1;
    if (bStr === ownCompStr) return 1;
    return 0;
  });
  let remaining = reqQty;
  const result = [];
  for (const s of sorted) {
    const sId = (s?._id || s)?.toString();
    const avail = sourcesAvailMap.get(sId) ?? 0;
    const part = Math.min(remaining, Math.max(0, avail));
    result.push({ companyId: sId, qty: part });
    remaining -= part;
  }
  if (remaining > 0 && result.length > 0) {
    result[result.length - 1].qty += remaining;
  }
  return result;
};

const getLivePrintingSourceAvailability = (stockData, rows, currentItem, sourceId, bottleName, bottlePerBoxes, planCompanyId, excludeCurrentItem = false) => {
  const sourceIdString = (sourceId?._id || sourceId)?.toString();
  const source = [
    ...(stockData?.sources || []),
    ...(stockData?.eligibleSuppliers || []),
    ...(stockData?.eligibleIncomingCompanies || [])
  ].find(item => (item.companyId?._id || item.companyId)?.toString() === sourceIdString);
  const available = Number(source?.available);
  if (!Number.isFinite(available)) return 0;

  const canonicalBottle = (name) => {
    const bottleNameUpper = String(name || '').trim().toUpperCase();
    const bottle = (bottlePerBoxes || []).find(item => {
      const names = (Array.isArray(item.bottleNames) && item.bottleNames.length > 0)
        ? item.bottleNames
        : [item.bottleName || item.plainBottleName].filter(Boolean);
      return names.some(alias => String(alias).trim().toUpperCase() === bottleNameUpper) ||
        String(item.plainBottleName || item.bottleName || '').trim().toUpperCase() === bottleNameUpper;
    });
    return String(bottle?.plainBottleName || bottle?.bottleName || bottleNameUpper).trim().toUpperCase();
  };
  const bottleKey = canonicalBottle(bottleName);
  const allocated = (rows || []).reduce((total, row) => {
    if ((row.coatingShade || '').trim().toUpperCase() !== 'PLAIN' ||
        canonicalBottle(row.plainBottle || row.bottleName) !== bottleKey) return total;
    if (row === currentItem && excludeCurrentItem) return total;
    if (row !== currentItem && row._id) return total;

    const compAllocs = (row.stockAllocation || []).filter(item =>
      (item.companyId?._id || item.companyId)?.toString() === sourceIdString
    );
    if (compAllocs.length > 0) {
      return total + compAllocs.reduce((acc, item) => acc + (Number(item.qty) || 0), 0);
    }

    const rowSources = (row.stockSources?.length ? row.stockSources : [planCompanyId])
      .map(item => (item?._id || item)?.toString());
    if (rowSources.length === 1 && rowSources[0] === sourceIdString && Number(row.producedQty) > 0) {
      return total + Number(row.producedQty);
    }
    return total;
  }, 0);

  return Math.max(0, available - allocated);
};

const getExpandedVariantSelectionKey = (companyId, brandId, bottleName) => [
  (companyId?._id || companyId || '').toString(),
  (brandId?._id || brandId || '').toString(),
  String(bottleName || '').trim().toUpperCase()
].join('::');

export default function EditPrintingPlan() {
  const { id } = useParams();
  const dispatch = useDispatch();
  const canEditColoredStock = useAbility(AbilityContext).can('edit', 'printingplan-colored-stock');
  const navigate = useNavigate();
  const location = useLocation();

  const { bottleSpecs } = useSelector((state) => state.bottleSpecs);
  const { brands } = useSelector((state) => state.brands);
  const { variants } = useSelector((state) => state.variants);
  const { items: bottlePerBoxes } = useSelector((state) => state.bottlePerBox);
  const { companies } = useSelector((state) => state.companies);
  const { items: printingTypes = [] } = useSelector((state) => state.printingType || {});
  const { items: printingColors = [] } = useSelector((state) => state.printingColor || {});
  const { itemTypes = [] } = useSelector((state) => state.itemTypes || {});
  const { currentPlan, loading, error } = useSelector((state) => state.printingPlans);
  const { labels, language, toggleLanguage } = usePrintingPlanLanguage();

  const [showMissingPlainBottleModal, setShowMissingPlainBottleModal] = useState(false);
  const [missingPlainBottleData, setMissingPlainBottleData] = useState({
    bottleName: '', brandId: '', companyId: '', companyName: '', brandName: '', bottlePerBox: '', printingTypeId: '', printingColorId: '', itemIndex: null, status: true
  });
  const [creatingSpec, setCreatingSpec] = useState(false);
  const [directCompanies, setDirectCompanies] = useState([]);

  const [planDate, setPlanDate] = useState('');
  const [groupChangedFields, setGroupChangedFields] = useState([]);
  const [existingGroupPlans, setExistingGroupPlans] = useState([]);
  const [resolverError, setResolverError] = useState('');

  const [block, setBlock] = useState({
    companyId: '',
    brandId: '',
    selectedItemTypeOptions: {},
    items: []
  });
  const coloredStockSavePromises = useRef(new Map());

  const [companyPlainBottles, setCompanyPlainBottles] = useState({});
  const [connectedVariantsBySelection, setConnectedVariantsBySelection] = useState({});
  const [connectedVariantErrors, setConnectedVariantErrors] = useState({});
  const connectedVariantRequestKeys = useRef(new Set());
  const [openDropdownId, setOpenDropdownId] = useState(null);
  const [dropdownPos, setDropdownPos] = useState({ top: 0, left: 0, transform: 'none', maxHeight: '260px' });

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (!e.target.closest('.stock-from-dropdown') && !e.target.closest('.stock-from-popup')) {
        setOpenDropdownId(null);
      }
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, []);
  const calculationRequests = useRef(new Map());
  const warningRequestId = useRef(0);
  const bottleBreakdownRequestId = useRef(0);
  const bottleBreakdownPreviewJson = JSON.stringify((block.items || [])
    .map((item, itemIndex) => {
      if (!item.bottleName && !item.readyBoxes) return null;
      return {
        draftKey: String(itemIndex),
        footerGroupKey: 'edit',
        companyId: block.companyId,
        bottleName: item.bottleName,
        plainBottle: item.plainBottle || item.bottleName,
        coatingShade: item.coatingShade,
        boxQty: item.boxQty,
        producedQty: item.producedQty,
        readyBoxes: item.readyBoxes,
        selectedLineKeys: getStockLineKeys(item).split(',').filter(Boolean),
        stockAllocation: item.stockAllocation || item.stockAllocationInitial || [],
        stockAllocationInitial: item.stockAllocationInitial || [],
        bottleSplits: item.bottleSplits || []
      };
    })
    .filter(Boolean));

  useEffect(() => {
    const rows = JSON.parse(bottleBreakdownPreviewJson);
    if (rows.length === 0) return undefined;
    const requestId = ++bottleBreakdownRequestId.current;
    const controller = new AbortController();
    const timeout = setTimeout(async () => {
      try {
        const response = await API.post('/printing-plan/stats/bottle-breakdown', { rows }, { signal: controller.signal });
        if (requestId !== bottleBreakdownRequestId.current) return;
        const results = new Map((response.data?.data?.rows || []).map(row => [row.draftKey, row]));
        const readyBoxesFooterTotal = response.data?.data?.footerTotals?.edit;
        setBlock(current => {
          let changed = false;
          const items = (current.items || []).map((item, itemIndex) => {
            const result = results.get(String(itemIndex));
            if (!result || !result.bottleBreakdown) return item;
            if (item.readyBoxes === result.readyBoxes
              && item.looseQty === result.looseQty
              && JSON.stringify(item.bottleBreakdown || []) === JSON.stringify(result.bottleBreakdown || [])
              && JSON.stringify(item.bottlePerBoxLines || []) === JSON.stringify(result.bottlePerBoxLines || [])) {
              return item;
            }
            changed = true;
            return {
              ...item,
              bottleBreakdown: result.bottleBreakdown,
              bottlePerBoxLines: result.bottlePerBoxLines,
              readyBoxesLines: result.readyBoxesLines,
              readyBoxes: result.readyBoxes,
              looseQty: result.looseQty,
              showLooseQty: result.showLooseQty
            };
          });
          if (current.readyBoxesFooterTotal !== readyBoxesFooterTotal) changed = true;
          return changed ? { ...current, items, readyBoxesFooterTotal } : current;
        });
      } catch (error) {
        if (!controller.signal.aborted && requestId === bottleBreakdownRequestId.current) {
          console.error('Failed to preview Printing bottle breakdowns:', error);
        }
      }
    }, 180);
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [bottleBreakdownPreviewJson]);

  const refreshPlainStockWarnings = async targetBlock => {
    const warningRows = (targetBlock?.items || []).map((item, itemIndex) => ({
      ...item,
      draftKey: String(itemIndex),
      companyId: item.companyId || targetBlock.companyId,
      brandId: item.brandId || targetBlock.brandId,
      planDate: item.planDate || planDate
    })).filter(row => (row.coatingShade || '').trim().toUpperCase() === 'PLAIN');
    if (warningRows.length === 0) return;
    const requestId = warningRequestId.current + 1;
    warningRequestId.current = requestId;
    const warnings = await fetchPrintingStockPoolWarnings({
      rows: warningRows,
      companyId: targetBlock.companyId,
      brandId: targetBlock.brandId,
      planDate,
      excludePlanIds: id
    });
    if (warningRequestId.current !== requestId) return;
    const warningsByKey = new Map(warnings.map(warning => [String(warning.draftKey), warning]));
    setBlock(currentBlock => ({
      ...currentBlock,
      items: (currentBlock.items || []).map((item, itemIndex) => {
        if ((item.coatingShade || '').trim().toUpperCase() !== 'PLAIN') return item;
        const warning = warningsByKey.get(String(itemIndex)) || null;
        return {
          ...item,
          plainStockWarning: warning,
          lines: warning?.lines || item.lines,
          isExceedingStock: !!warning?.hasWarning
        };
      })
    }));
  };

  useEffect(() => {
    const rawCompanyId = block.companyId?._id || block.companyId?.value || block.companyId?.id || (typeof block.companyId === 'string' ? block.companyId : '');
    const companyId = rawCompanyId ? String(rawCompanyId) : '';
    const rawBrandId = block.brandId?._id || block.brandId?.value || block.brandId?.id || (typeof block.brandId === 'string' ? block.brandId : '');
    const brandId = rawBrandId ? String(rawBrandId) : '';
    const targets = new Map();
    (block.items || []).forEach(item => {
      const bottleName = item.plainBottle || item.bottleName;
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
          status: 'true',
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
        console.error('Failed to fetch connected bottle variants for Printing Plan:', error);
      });
    });
  }, [block]);

  useEffect(() => {
    const compId = block.companyId?._id || block.companyId;
    if (compId) {
      const cidStr = compId.toString();
      if (!companyPlainBottles[cidStr]) {
        API.get('/bottle-per-box/plain-bottles', { params: { companyId: cidStr } })
          .then(res => {
            if (res.data?.success) {
              setCompanyPlainBottles(prev => ({
                ...prev,
                [cidStr]: {
                  companyBottles: res.data.data || [],
                  otherBottles: res.data.otherBottles || []
                }
              }));
            }
          })
          .catch(err => console.error("Failed to fetch plain bottles for company", cidStr, err));
      }
    }
  }, [block.companyId]);

  useEffect(() => {
    dispatch(fetchBottlePerBoxes({ pagination: "false", status: true }));
    dispatch(fetchBottleSpecs({ limit: 1000, status: true }));
    dispatch(fetchBrands({ limit: 1000, status: true }));
    dispatch(fetchVariants({ limit: 1000, status: true }));
    dispatch(fetchCompanies({ pagination: 'false', page: 1, limit: 1000 }));
    dispatch(fetchPrintingTypes({ limit: 1000, status: true }));
    dispatch(fetchPrintingColors({ limit: 1000, status: true }));
    dispatch(fetchItemTypes({ page: 1, limit: 1000, status: true }));

    API.get('/company', { params: { pagination: 'false' } })
      .then(res => {
        const list = res.data?.data || (Array.isArray(res.data) ? res.data : []);
        if (Array.isArray(list) && list.length > 0) setDirectCompanies(list);
      })
      .catch(() => {});
  }, [dispatch]);

  useEffect(() => {
    const initializeData = async () => {
      let groupPlans = [];
      if (location.state?.savedBlock) {
        dispatch(fetchVariants({ pagination: 'false' }));
        setBlock(location.state.savedBlock);
        setExistingGroupPlans(location.state.editGroup || []);

        const { itemIndex, newVariantName, newCoatingShade, sPlanDate } = location.state;
        if (itemIndex !== undefined && newVariantName) {
          const updatedBlock = { ...location.state.savedBlock };
          updatedBlock.items[itemIndex].printingToBeDone = newVariantName;
          if (newCoatingShade) {
            updatedBlock.items[itemIndex].coatingShade = newCoatingShade;
          }
          setBlock(updatedBlock);
        }
        if (sPlanDate) setPlanDate(sPlanDate);
        window.history.replaceState({}, document.title);
        return;
      }

      if (location.state?.editGroup) {
        groupPlans = location.state.editGroup;
      } else {
        // Fallback if accessed without state (e.g., direct URL)
        const idArray = (id || '').split(',').map(s => s.trim()).filter(Boolean);
        try {
          if (idArray.length > 0) {
            const firstResponse = await API.get(`/printing-plan/${idArray[0]}`);
            groupPlans = firstResponse.data?.groupPlans || firstResponse.data?.data?.groupPlans || [];
            if (groupPlans.length === 0 && firstResponse.data?.data) {
              const remaining = await Promise.all(idArray.slice(1).map(singleId => API.get(`/printing-plan/${singleId}`)));
              groupPlans = [firstResponse.data.data, ...remaining.map(response => response.data?.data).filter(Boolean)];
            }
          }
        } catch (err) {
          console.error("Failed to fetch group plans", err);
        }
      }

      if (groupPlans.length > 0) {
        setExistingGroupPlans(groupPlans);
        setPlanDate(groupPlans[0].planDate ? new Date(groupPlans[0].planDate).toISOString().split('T')[0] : '');

        const companyId = groupPlans[0].companyId?._id || groupPlans[0].companyId || '';
        const brandId = groupPlans[0].brandId?._id || groupPlans[0].brandId || groupPlans[0].displayBrandId || '';
        const bottleName = groupPlans[0].bottleName || '';

        const existingHeaders = Array.from(new Set(
          groupPlans.flatMap(plan => [
            ...(Array.isArray(plan.componentHeadersList) ? plan.componentHeadersList : []),
            ...(Array.isArray(plan.components) ? plan.components.map(component => component.itemType || component.componentType) : [])
          ]).filter(Boolean)
        ));
        const initialItemTypeOptions = {};
        existingHeaders.forEach(header => {
          const hUpper = header.toUpperCase();
          const matchingType = (itemTypes || []).find(it => {
            const tUpper = it.name.toUpperCase();
            return hUpper.includes(tUpper) || (it.options || []).some(o => o.toUpperCase() === hUpper);
          });
          const typeKey = matchingType ? matchingType.name : (
            hUpper.includes('GP') ? 'GP' : (hUpper.includes('LID') ? 'LID' : (hUpper.includes('BULK') ? 'BULK' : 'Other'))
          );
          if (!initialItemTypeOptions[typeKey]) initialItemTypeOptions[typeKey] = [];
          if (!initialItemTypeOptions[typeKey].includes(header)) initialItemTypeOptions[typeKey].push(header);
        });

        const items = groupPlans.map(plan => {
          const compMap = {};
          if (Array.isArray(plan.components)) {
            plan.components.forEach(c => {
              const key = c.itemType || c.componentType;
              if (key) compMap[key] = c.quantity;
            });
          }

          const rawBottleName = plan.plainBottleName || plan.plainBottle || plan.bottleName || '';
          const bp = (bottlePerBoxes || []).find(b => {
            if ((b.plainBottleName || b.bottleName || '').trim().toUpperCase() === String(rawBottleName).trim().toUpperCase()) return true;
            const names = (Array.isArray(b.bottleNames) && b.bottleNames.length > 0)
              ? b.bottleNames
              : [b.bottleName || b.plainBottleName].filter(Boolean);
            return names.some(n => n.trim().toUpperCase() === String(rawBottleName).trim().toUpperCase());
          });
          const canonicalPlain = bp ? (bp.plainBottleName || bp.bottleName) : rawBottleName;

          const rowIsPlain = (plan.coatingShade || '').trim().toUpperCase() === 'PLAIN';
          const           rowStock = rowIsPlain
            ? (Number.isFinite(Number(plan.plainBottleStock)) ? Number(plan.plainBottleStock) : 0)
            : (Number.isFinite(Number(plan.coatedStockAvailable)) ? Number(plan.coatedStockAvailable) : 0);

          return {
            companyId: plan.companyId?._id || plan.companyId || companyId,
            plainBottle: canonicalPlain,
            bottleName: canonicalPlain,
            variantId: plan.resolvedVariantId ? [String(plan.resolvedVariantId)] : [],
            _id: plan._id,
            _originalVariantId: String(plan.variantId?._id || plan.variantId || ''),
            _changedFields: [],
            coatingShade: plan.coatingShade || '',
            brandId: plan.brandId?._id || plan.brandId || plan.displayBrandId || '',
            displayBrandName: plan.displayBrandName || '',
            brandName: plan.brandName || '',
            brandNotInMaster: Boolean(plan.brandNotInMaster),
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
            printingToBeDone: plan.resolvedVariantName || plan.printingToBeDone || '',
            importedVariantName: plan.printingToBeDone || '',
            textColor: plan.textColor || '',
            plainBottleStock: rowStock,
            stockSources: Array.isArray(plan.stockSources) ? plan.stockSources.map(s => (s._id || s).toString()) : (plan.companyId ? [plan.companyId.toString()] : []),
            stockAllocation: Array.isArray(plan.stockAllocation) && plan.stockAllocation.length > 0
              ? plan.stockAllocation
              : (Array.isArray(plan.stockAllocationInitial) ? plan.stockAllocationInitial : []),
            carriedStockAllocation: Array.isArray(plan.carriedStockAllocation) ? plan.carriedStockAllocation : [],
            bottleSplits: Array.isArray(plan.bottleSplits) ? plan.bottleSplits : [],
            carriedProducedQty: Number(plan.carriedProducedQty || plan.carriedFromProducedQty || 0),
            importedFromId: plan.importedFromId || null,
            isEditedAfterImport: plan.isEditedAfterImport || false,
            isExcelImported: Boolean(plan.originalImportedValues),
            importedStock: (plan.importedStock !== null && plan.importedStock !== undefined) ? plan.importedStock : '',
            coatedStockAvailable: rowStock,
            boxQty: plan.boxQty || '',
            orderQty: plan.orderQty || '',
            producedQty: plan.producedQty || 0,
            readyRejectionQty: plan.readyRejectionQty || 0,
            rejectionQty: plan.readyRejectionQty || 0,
            qtyEntries: Array.isArray(plan.qtyEntries) ? plan.qtyEntries : [],
            balanceToMake: plan.balanceToMake ?? 0,
            plainStockWarning: plan.plainStockWarning || null,
            isExceedingStock: !!plan.plainStockWarning?.hasWarning,
            hasChallan: Boolean(plan.hasChallan),
            dispatchPendingQty: plan.dispatchPendingQty ?? null,
            pendingBreakdown: plan.pendingBreakdown || [],
            soldBreakdown: plan.soldBreakdown || [],
            dispatchBalance: plan.hasChallan
              ? Math.max(0, (Number(plan.producedQty) || 0) - (Number(plan.soldQty) || 0))
              : 0,
            soldQty: plan.hasChallan ? (plan.soldQty ?? 0) : (plan.soldQty ?? null),
            noOfBoxes: plan.noOfBoxes || '',
            readyBoxes: plan.readyBoxes || '',
            looseQty: plan.looseQty,
            showLooseQty: plan.showLooseQty,
            bottleBreakdown: plan.bottleBreakdown || [],
            bottlePerBoxLines: plan.bottlePerBoxLines || [],
            readyBoxesLines: plan.readyBoxesLines || [],
            remarks: plan.remarks || '',
            components: compMap,
            sharedGroupId: 'grp_initial' // since Edit form only loads one bottle group, they all share this ID
          };
        });

        items.forEach(item => {
          if (item.stockAllocation && item.stockAllocation.length > 0 && Array.isArray(item.bottleSplits) && item.bottleSplits.length > 0) {
            item.stockAllocation = item.stockAllocation.map((a, idx) => {
              if (a.bottleId || a.bottleName) return a;
              const match = item.bottleSplits[idx] || item.bottleSplits.find(s => Number(s.qty) === Number(a.qty)) || item.bottleSplits[0];
              return {
                ...a,
                bottleId: (match.bottleId?._id || match.bottleId)?.toString() || null,
                bottleName: match.bottleName || '',
                bottlePerBox: Number(match.bottlePerBox) || Number(a.bottlePerBox) || null
              };
            });
          }
          if (item.carriedStockAllocation && item.carriedStockAllocation.length > 0 && Array.isArray(item.bottleSplits) && item.bottleSplits.length > 0) {
            item.carriedStockAllocation = item.carriedStockAllocation.map((ca, idx) => {
              if (ca.bottleId || ca.bottleName) return ca;
              const match = item.bottleSplits[idx] || item.bottleSplits.find(s => Number(s.qty) === Number(ca.qty)) || item.bottleSplits[0];
              return {
                ...ca,
                bottleId: (match.bottleId?._id || match.bottleId)?.toString() || null,
                bottleName: match.bottleName || '',
                bottlePerBox: Number(match.bottlePerBox) || Number(ca.bottlePerBox) || null
              };
            });
          }
        });

        setBlock({
          companyId,
          brandId,
          brandNotInMaster: Boolean(groupPlans[0]?.brandNotInMaster),
          brandName: groupPlans[0]?.brandName || '',
          selectedItemTypeOptions: initialItemTypeOptions,
          items,
          stockPoolTotal: 0
        });

        // For PLAIN shade rows on load, fetch live plain stock & supplier sources info
        const commonPlanDate = groupPlans[0]?.planDate
          ? (new Date(groupPlans[0].planDate).toISOString().split('T')[0])
          : planDate;
        const normalizedCompanyId = (companyId?._id || companyId)?.toString() || undefined;
        const warningRows = items.map((item, itemIndex) => ({
          ...item,
          draftKey: String(itemIndex),
          companyId: item.companyId || normalizedCompanyId,
          brandId: item.brandId || brandId,
          planDate: commonPlanDate
        })).filter(row => (row.coatingShade || '').trim().toUpperCase() === 'PLAIN');
        if (warningRows.length > 0) {
          fetchPrintingStockPoolWarnings({
            rows: warningRows,
            companyId: normalizedCompanyId,
            brandId,
            planDate: commonPlanDate,
            excludePlanIds: id
          }).then(warnings => {
            const warningsByKey = new Map(warnings.map(warning => [String(warning.draftKey), warning]));
            setBlock(currentBlock => ({
              ...currentBlock,
              items: (currentBlock.items || []).map((item, itemIndex) => {
                if ((item.coatingShade || '').trim().toUpperCase() !== 'PLAIN') return item;
                const warning = warningsByKey.get(String(itemIndex)) || null;
                return {
                  ...item,
                  plainStockWarning: warning,
                  isExceedingStock: !!warning?.hasWarning,
                  plainBottleStock: Number.isFinite(Number(item.plainBottleStock)) ? Number(item.plainBottleStock) : 0,
                  coatedStockAvailable: Number.isFinite(Number(item.coatedStockAvailable)) ? Number(item.coatedStockAvailable) : 0
                };
              })
            }));
          }).catch(error => console.error('Failed to load Printing plain-stock warnings in EditPrintingPlan:', error));
        }
        try {
          const stockPoolTotal = await fetchPrintingStockPoolTotal({
            rows: items,
            companyId: normalizedCompanyId,
            brandId,
            planDate: commonPlanDate
          });
          setBlock(prev => ({ ...prev, stockPoolTotal }));
        } catch (error) {
          console.error('Failed to fetch Printing stock total in EditPrintingPlan:', error);
        }

        items.forEach(async (it, idx) => {
          const isPlain = (it.coatingShade || '').trim().toUpperCase() === 'PLAIN';
          if (it.bottleName) {
            try {
              const pSources = (it.stockSources && it.stockSources.length > 0)
                ? it.stockSources
                : (normalizedCompanyId ? [normalizedCompanyId] : []);
              const sourcesStr = pSources.map(s => (s?._id || s)?.toString()).filter(Boolean).join(',');

              const lRes = await API.get('/printing-plan/stats/computed', {
                params: {
                  bottleName: it.bottleName,
                  companyId: normalizedCompanyId,
                  brandId: it.brandId || brandId || undefined,
                  coatingShade: it.coatingShade,
                  printingToBeDone: it.printingToBeDone || undefined,
                  planDate: commonPlanDate || undefined,
                  stockSources: sourcesStr,
                  stockLineKeys: getStockLineKeys(it),
                  includeSelectedStock: true,
                  planId: it._id || undefined,
                  excludePlanIds: isPlain ? (it._id || id) : undefined,
                  orderQty: it.orderQty,
                  readyQty: it.producedQty,
                  boxQty: it.boxQty
                }
              });
              if (lRes.data?.success) {
                const stats = lRes.data.data;
                setBlock(prev => {
                  const b = { ...prev };
                  if (b.items && b.items[idx]) {
                    b.items[idx].sources = stats.sources || [];
                    b.items[idx].lines = stats.lines || [];
                    b.items[idx].hasConnections = stats.hasConnections || false;
                    b.items[idx].connectedBottles = stats.connectedBottles || [];
                    b.items[idx].hasSuppliers = stats.hasSuppliers || false;
                    b.items[idx].eligibleSuppliers = stats.eligibleSuppliers || [];
                    b.items[idx].eligibleIncomingCompanies = stats.eligibleIncomingCompanies || [];
                    if (isPlain) {
                      if (stats.plainStock !== undefined) {
                        b.items[idx].plainBottleStock = stats.plainStock;
                        b.items[idx].coatedStockAvailable = stats.plainStock;
                        b.items[idx].readyQtyStockLimit = stats.editablePlainStock ?? stats.plainStock;
                      }
                    } else if (stats.coatedStockAvailable !== undefined) {
                      b.items[idx].plainBottleStock = stats.coatedStockAvailable;
                      b.items[idx].coatedStockAvailable = stats.coatedStockAvailable;
                    }
                  }
                  return b;
                });
              }
            } catch (e) {}
          }
        });
      }
    };

    initializeData();
  }, [id, location.state, itemTypes]);

  useEffect(() => {
    if (bottlePerBoxes?.length > 0 && block.items?.some(it => it.bottleName && !it.plainBottle)) {
      setBlock(prevBlock => ({
        ...prevBlock,
        items: prevBlock.items.map(it => {
          if (!it.plainBottle && it.bottleName) {
            const foundBox = bottlePerBoxes.find(b => {
              const names = (Array.isArray(b.bottleNames) && b.bottleNames.length > 0)
                ? b.bottleNames
                : [b.bottleName || b.plainBottleName].filter(Boolean);
              return names.map(n => n.trim().toUpperCase()).includes(it.bottleName.trim().toUpperCase());
            });
            if (foundBox) {
              return { ...it, plainBottle: foundBox.plainBottleName || foundBox.bottleName };
            }
          }
          return it;
        })
      }));
    }
  }, [bottlePerBoxes, block.items]);

  const handleItemTypeOptionsChange = (typeName, values) => {
    setGroupChangedFields(current => [...new Set([...current, 'itemTypes'])]);
    setBlock(prev => ({
      ...prev,
      selectedItemTypeOptions: {
        ...(prev.selectedItemTypeOptions || {}),
        [typeName]: values
      }
    }));
  };

  const handleAddVariantClick = (bottleName, brandId, itemIndex, colour, variantName = '') => {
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
        autoSelectVariantName: variantName || '',
        returnTo: `/printing-plan/edit/${id}`,
        savedBlock: block,
        editGroup: existingGroupPlans,
        itemIndex: itemIndex,
        companyId: block.companyId,
        brandId: brandId,
        sPlanDate: planDate
      }
    });
  };

  useEffect(() => {
    if (variants?.length > 0 && block.items.length > 0) {
      setBlock(prevBlock => {
        let changed = false;
        const newItems = prevBlock.items.map(item => {
          if (item.printingToBeDone && item.printingToBeDone.includes('-')) {
            const matchingOld = variants.find(v => `${v.variantName}-${v.detectedTextColor}` === item.printingToBeDone && v.bottleSpecId?.bottleName === item.bottleName);
            if (matchingOld) {
              changed = true;
              return { ...item, printingToBeDone: matchingOld.variantName };
            }
          }
          return item;
        });
        return changed ? { ...prevBlock, items: newItems } : prevBlock;
      });
    }
  }, [variants]);

  useEffect(() => {
    if (!block.companyId && block.brandId && brands?.length > 0) {
      const brand = brands.find(b => b._id === block.brandId);
      if (brand && brand.companyId) {
        setBlock(prev => ({ ...prev, companyId: brand.companyId._id || brand.companyId }));
      }
    }
  }, [brands, block.companyId, block.brandId]);

  const handleBlockChange = async (field, value) => {
    const changedFields = field === 'companyId' ? ['companyId', 'brandId'] : [field];
    if (String(block[field] || '') !== String(value || '')) {
      setGroupChangedFields(current => [...new Set([...current, ...changedFields])]);
    }
    const newBlock = { ...block, [field]: value };
    if (field === 'companyId') newBlock.brandId = '';
    setBlock(newBlock);
  };

  const addItemRow = () => {
    const newBlock = { ...block };
    newBlock.items.push({
      plainBottle: '',
      bottleName: '',
      sharedGroupId: 'grp_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      variantId: [], coatingShade: '',
      printingToBeDone: '', textColor: '',
      plainBottleStock: 0, boxQty: '',
      orderQty: '', producedQty: 0, balanceToMake: 0, dispatchBalance: 0, soldQty: 0, noOfBoxes: '', readyBoxes: '', remarks: '',
      components: {}
    });
    setBlock(newBlock);
  };

  const removeItemRow = (itemIndex) => {
    const newBlock = { ...block };
    if (newBlock.items.length > 1) {
      newBlock.items = newBlock.items.filter((_, i) => i !== itemIndex);
      setBlock(newBlock);
      refreshPlainStockWarnings(newBlock).catch(error =>
        console.error('Failed to refresh Printing plain-stock warnings:', error)
      );
      const requestKey = 'stock-pool-total';
      const requestId = (calculationRequests.current.get(requestKey) || 0) + 1;
      calculationRequests.current.set(requestKey, requestId);
      fetchPrintingStockPoolTotal({
        rows: newBlock.items,
        companyId: newBlock.companyId,
        brandId: newBlock.brandId,
        planDate
      }).then(stockPoolTotal => {
        if (calculationRequests.current.get(requestKey) !== requestId) return;
        setBlock(currentBlock => ({ ...currentBlock, stockPoolTotal }));
      }).catch(error => console.error('Failed to refresh Printing stock total:', error));
    }
  };

  const handleItemChange = async (itemIndex, field, value) => {
    const newBlock = { ...block };
    const currentRow = newBlock.items[itemIndex];
    currentRow._changedFields = [...new Set([...(currentRow._changedFields || []), field])];
    currentRow[field] = value;

    if (field === 'noOfBoxes') {
      const valStr = String(value ?? '').trim();
      if (valStr === '') {
        currentRow.noOfBoxes = '';
        currentRow.orderQty = '';
      } else {
        const noOfBoxes = parseFloat(valStr) || 0;
        const boxQty = parseFloat(currentRow.boxQty);
        currentRow.noOfBoxes = value;
        if (!isNaN(noOfBoxes) && !isNaN(boxQty) && boxQty > 0) {
          currentRow.orderQty = Math.round(noOfBoxes * boxQty);
        }
      }
      const orderQty = parseFloat(currentRow.orderQty) || 0;
      const producedQty = parseFloat(currentRow.producedQty) || 0;
      currentRow.balanceToMake = orderQty - producedQty;
    }

    if (field === 'orderQty') {
      const valStr = String(value ?? '').trim();
      if (valStr === '') {
        currentRow.orderQty = '';
        currentRow.noOfBoxes = '';
      } else {
        const orderQty = parseFloat(valStr) || 0;
        const boxQty = parseFloat(currentRow.boxQty);
        currentRow.orderQty = value;
        if (!isNaN(orderQty) && !isNaN(boxQty) && boxQty > 0) {
          currentRow.noOfBoxes = Math.ceil(orderQty / boxQty);
        }
      }
      const orderQty = parseFloat(currentRow.orderQty) || 0;
      const producedQty = parseFloat(currentRow.producedQty) || 0;
      currentRow.balanceToMake = orderQty - producedQty;
    }

    if (field === 'producedQty') {
      const orderQty = parseFloat(currentRow.orderQty) || 0;
      const producedQty = parseFloat(value) || 0;
      currentRow.balanceToMake = orderQty - producedQty;
    }

    if (field === 'boxQty') {
      const bQty = parseFloat(value);
      if (currentRow.sharedGroupId) {
        newBlock.items.forEach(r => {
          if (r.sharedGroupId === currentRow.sharedGroupId) {
            r.boxQty = value;
            if (!isNaN(bQty) && bQty > 0) {
              if (r.orderQty !== '' && r.orderQty !== null && r.orderQty !== undefined) {
                const oQty = parseFloat(r.orderQty) || 0;
                r.noOfBoxes = Math.ceil(oQty / bQty);
              } else if (r.noOfBoxes !== '' && r.noOfBoxes !== null && r.noOfBoxes !== undefined) {
                const nBoxes = parseFloat(r.noOfBoxes) || 0;
                r.orderQty = Math.round(nBoxes * bQty);
                const prod = parseFloat(r.producedQty) || 0;
                r.balanceToMake = r.orderQty - prod;
              }
            }
          }
        });
      } else {
        if (!isNaN(bQty) && bQty > 0) {
          if (currentRow.orderQty !== '' && currentRow.orderQty !== null && currentRow.orderQty !== undefined) {
            const oQty = parseFloat(currentRow.orderQty) || 0;
            currentRow.noOfBoxes = Math.ceil(oQty / bQty);
          } else if (currentRow.noOfBoxes !== '' && currentRow.noOfBoxes !== null && currentRow.noOfBoxes !== undefined) {
            const nBoxes = parseFloat(currentRow.noOfBoxes) || 0;
            currentRow.orderQty = Math.round(nBoxes * bQty);
            const prod = parseFloat(currentRow.producedQty) || 0;
            currentRow.balanceToMake = currentRow.orderQty - prod;
          }
        }
      }
    }

    if (field === 'coatingShade') {
      const isShrenoCompany = (companyOptions.find(o => o.value === newBlock.companyId)?.label || '').toLowerCase().includes('shreno');
      const selectedShades = Array.isArray(value)
        ? value.map(v => String(v).trim()).filter(Boolean)
        : (typeof value === 'string' ? [value.trim()].filter(Boolean) : []);

      if (isShrenoCompany && Array.isArray(value)) {
        const orderedShades = [...new Set(selectedShades)];
        if (orderedShades.length === 0) {
          currentRow.coatingShade = '';
          currentRow.printingToBeDone = '';
          currentRow.textColor = '';
          setBlock(newBlock);
          return;
        }

        const baseRow = {
          ...currentRow,
          coatingShade: orderedShades[0],
          printingToBeDone: '',
          textColor: '',
          orderQty: currentRow.orderQty || '',
          producedQty: currentRow.producedQty || 0,
          balanceToMake: currentRow.balanceToMake || 0,
          dispatchBalance: currentRow.dispatchBalance || 0,
          soldQty: currentRow.soldQty || 0,
          noOfBoxes: currentRow.noOfBoxes || '',
          readyBoxes: currentRow.readyBoxes || '',
          remarks: currentRow.remarks || '',
          sharedGroupId: currentRow.sharedGroupId || 'grp_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
        };

        const rowsToInsert = orderedShades.map((shade, index) => ({
          ...baseRow,
          coatingShade: shade,
          printingToBeDone: '',
          textColor: '',
          orderQty: index === 0 ? baseRow.orderQty : '',
          producedQty: index === 0 ? baseRow.producedQty : 0,
          balanceToMake: index === 0 ? baseRow.balanceToMake : 0,
          dispatchBalance: index === 0 ? baseRow.dispatchBalance : 0,
          soldQty: index === 0 ? baseRow.soldQty : 0,
          noOfBoxes: index === 0 ? baseRow.noOfBoxes : '',
          readyBoxes: index === 0 ? baseRow.readyBoxes : '',
          remarks: index === 0 ? baseRow.remarks : ''
        }));

        newBlock.items.splice(itemIndex, 1, ...rowsToInsert);
        setBlock(newBlock);
        return;
      }

      currentRow.coatingShade = selectedShades[0] || '';
    }

    if (field === 'plainBottle' || field === 'bottleName') {
      const selectedPlain = (value || '').trim();
      currentRow.plainBottle = selectedPlain;
      currentRow.bottleName = selectedPlain;

      const selectedBottle = (bottlePerBoxes || []).find(b => 
        (b.plainBottleName || b.bottleName || '').trim().toLowerCase() === selectedPlain.toLowerCase()
      );
      if (selectedBottle && selectedBottle.bottlePerBox) {
        currentRow.boxQty = selectedBottle.bottlePerBox;
        const bQty = parseFloat(currentRow.boxQty);
        if (!isNaN(bQty) && bQty > 0) {
          if (currentRow.orderQty !== '' && currentRow.orderQty !== null && currentRow.orderQty !== undefined) {
            currentRow.noOfBoxes = Math.ceil((parseFloat(currentRow.orderQty) || 0) / bQty);
          } else if (currentRow.noOfBoxes !== '' && currentRow.noOfBoxes !== null && currentRow.noOfBoxes !== undefined) {
            currentRow.orderQty = Math.round((parseFloat(currentRow.noOfBoxes) || 0) * bQty);
            const prod = parseFloat(currentRow.producedQty) || 0;
            currentRow.balanceToMake = currentRow.orderQty - prod;
          }
        }
      }

      let variantStillValid = false;
      if (currentRow.printingToBeDone && selectedPlain) {
        const groupedNames = new Set([selectedPlain.toUpperCase()]);
        if (selectedBottle) {
          const names = (Array.isArray(selectedBottle.bottleNames) && selectedBottle.bottleNames.length > 0)
            ? selectedBottle.bottleNames
            : [selectedBottle.bottleName || selectedBottle.plainBottleName].filter(Boolean);
          names.forEach(n => groupedNames.add(n.trim().toUpperCase()));
        }
        const matchingVariant = (variants || []).find(v => 
          v.variantName === currentRow.printingToBeDone && 
          (
            groupedNames.has((v.bottleSpecId?.bottleName || '').trim().toUpperCase()) ||
            (
              (companyOptions.find(o => o.value === newBlock.companyId)?.label || '').toLowerCase().includes('shreno') &&
              (v.bottleSpecId?.brandId?._id || v.bottleSpecId?.brandId || '').toString() ===
                (newBlock.brandId?._id || newBlock.brandId || '').toString()
            )
          )
        );
        if (matchingVariant) {
          variantStillValid = true;
          currentRow.coatingShade = matchingVariant.coatingShade || '';
          currentRow.textColor = matchingVariant.detectedTextColor || '';
        }
      }

      if (!variantStillValid) {
        currentRow.printingToBeDone = '';
        currentRow.coatingShade = '';
        currentRow.textColor = '';
        currentRow.variantId = [];
      }

      if (currentRow.sharedGroupId) {
        newBlock.items.forEach(r => {
          if (r.sharedGroupId === currentRow.sharedGroupId) {
            r.plainBottle = selectedPlain;
            r.bottleName = selectedPlain;
            r.boxQty = currentRow.boxQty;
            const bQty = parseFloat(r.boxQty);
            if (!isNaN(bQty) && bQty > 0) {
              if (r.orderQty !== '' && r.orderQty !== null && r.orderQty !== undefined) {
                r.noOfBoxes = Math.ceil((parseFloat(r.orderQty) || 0) / bQty);
              } else if (r.noOfBoxes !== '' && r.noOfBoxes !== null && r.noOfBoxes !== undefined) {
                r.orderQty = Math.round((parseFloat(r.noOfBoxes) || 0) * bQty);
                const prod = parseFloat(r.producedQty) || 0;
                r.balanceToMake = r.orderQty - prod;
              }
            }
          }
        });
      }
    }

    if (field === 'printingToBeDone' && Array.isArray(value) && value.length > 0) {
      let selectedVariants = value.map(selection => {
        if (selection?.variant) return selection.variant;
        const selectedValue = selection?.value ?? selection;
        return (variants || []).find(variant =>
          String(variant._id) === String(selectedValue) ||
          variant.variantName === String(selectedValue)
        );
      }).filter(Boolean);

      if (!currentRow.bottleName) {
        const matchingVariant = selectedVariants[0];
        if (matchingVariant) {
           const spec = (bottleSpecs || []).find(bs => bs._id === (matchingVariant.bottleSpecId?._id || matchingVariant.bottleSpecId));
           if (spec && spec.bottleName) {
               currentRow.bottleName = spec.bottleName.toUpperCase();
               const selectedBottle = (bottlePerBoxes || []).find(b => b.bottleName === currentRow.bottleName);
               if (selectedBottle && selectedBottle.bottlePerBox) {
                 currentRow.boxQty = selectedBottle.bottlePerBox;
               }
               if (!currentRow.plainBottle) {
                 const foundBox = (bottlePerBoxes || []).find(b => {
                   const names = (Array.isArray(b.bottleNames) && b.bottleNames.length > 0)
                     ? b.bottleNames
                     : [b.bottleName || b.plainBottleName].filter(Boolean);
                   return names.map(n => n.trim().toUpperCase()).includes(currentRow.bottleName.toUpperCase());
                 });
                 if (foundBox) {
                   currentRow.plainBottle = foundBox.plainBottleName || foundBox.bottleName;
                 }
               }
           }
        }
      }

      if (selectedVariants.length > 1) {
        const firstVariant = selectedVariants[0];
        currentRow.printingToBeDone = firstVariant.variantName;
        currentRow.variantId = [String(firstVariant._id)];
        currentRow.importedVariantName = '';
        currentRow._originalVariantId = String(firstVariant._id);
        
        if (!currentRow.sharedGroupId) {
          currentRow.sharedGroupId = 'grp_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
        }
        
        if (firstVariant) {
          if (firstVariant.coatingShade) currentRow.coatingShade = firstVariant.coatingShade;
          if (firstVariant.detectedTextColor) currentRow.textColor = firstVariant.detectedTextColor;
        }

        const rowsToAdd = [];
        for (let i = 1; i < selectedVariants.length; i++) {
            const selVar = selectedVariants[i];
            const varName = selVar.variantName;
            
            const clonedRow = {
                ...currentRow,
                _id: undefined, // ensure it's treated as new
                sharedGroupId: currentRow.sharedGroupId,
                printingToBeDone: varName,
                variantId: [String(selVar._id)],
                importedVariantName: '',
                _originalVariantId: String(selVar._id),
                coatingShade: selVar?.coatingShade || '',
                textColor: selVar?.detectedTextColor || '',
                orderQty: '',
                producedQty: 0,
                balanceToMake: 0,
                dispatchBalance: 0,
                soldQty: 0,
                noOfBoxes: '',
                readyBoxes: '',
                remarks: ''
            };
            
            if (clonedRow.bottleName && (newBlock.brandId || newBlock.companyId)) {
                API.get('/printing-plan/stats/computed', {
                    params: {
                        bottleName: clonedRow.bottleName,
                        brandId: newBlock.brandId,
                        coatingShade: clonedRow.coatingShade || "",
                        companyId: newBlock.companyId,
                        stockLineKeys: getStockLineKeys(clonedRow),
                        includeSelectedStock: true
                    }
                }).then(res => {
                    if (res.data?.success) {
                        setBlock(currentBlock => {
                            const b = { ...currentBlock };
                            const targetItem = b.items.find(i => i.printingToBeDone === varName && i.bottleName === clonedRow.bottleName);
                            if (targetItem) {
                                const stockVal = res.data.data.coatedStockAvailable;
                                targetItem.coatedStockAvailable = stockVal;
                                targetItem.plainBottleStock = stockVal;
                                targetItem.lines = res.data.data.lines || [];
                                targetItem.hasConnections = res.data.data.hasConnections || false;
                                targetItem.connectedBottles = res.data.data.connectedBottles || [];
                            }
                            return b;
                        });
                    }
                }).catch(console.error);
            }
            rowsToAdd.push(clonedRow);
        }
        newBlock.items.splice(itemIndex + 1, 0, ...rowsToAdd);
        selectedVariants = [firstVariant];
      }

      const selectedVariant = selectedVariants[0];
      if (selectedVariant) {
        currentRow.variantId = [String(selectedVariant._id)];
        currentRow.printingToBeDone = selectedVariant.variantName;
        currentRow.importedVariantName = '';
        currentRow._originalVariantId = String(selectedVariant._id);
      }
      if (selectedVariant) {
        if (selectedVariant.coatingShade) {
          currentRow.coatingShade = selectedVariant.coatingShade;
        }
        if (selectedVariant.detectedTextColor) {
          currentRow.textColor = selectedVariant.detectedTextColor;
        }
      }
      if (selectedVariant) currentRow.printingToBeDone = selectedVariant.variantName;
    } else if (field === 'printingToBeDone') {
        currentRow.printingToBeDone = '';
        currentRow.variantId = [];
    }

    setBlock(newBlock);

    const shouldFetchStats = ['orderQty', 'noOfBoxes', 'producedQty', 'boxQty', 'coatingShade', 'printingToBeDone', 'bottleName', 'plainBottle'].includes(field);
    if (shouldFetchStats && currentRow.bottleName) {
      try {
        const requestKey = `row:${itemIndex}`;
        const requestId = (calculationRequests.current.get(requestKey) || 0) + 1;
        calculationRequests.current.set(requestKey, requestId);
        const stats = await fetchPrintingPlanCalculations({
          row: currentRow,
          companyId: newBlock.companyId,
          brandId: currentRow.brandId || newBlock.brandId,
          planDate: planDate,
          excludePlanIds: currentRow._id || id
        });
        if (calculationRequests.current.get(requestKey) !== requestId) return;
        const stockPoolTotal = await fetchPrintingStockPoolTotal({
          rows: newBlock.items,
          companyId: newBlock.companyId,
          brandId: newBlock.brandId,
          planDate
        });
        if (calculationRequests.current.get(requestKey) !== requestId) return;
        const selectedSources = (currentRow.stockSources || (newBlock.companyId ? [newBlock.companyId] : []))
          .map(source => (source?._id || source)?.toString())
          .filter(Boolean);
        const sourceAvailability = new Map();
        selectedSources.forEach(sourceId => sourceAvailability.set(
          sourceId,
          getLivePrintingSourceAvailability(
            stats,
            newBlock.items,
            currentRow,
            sourceId,
            currentRow.plainBottle || currentRow.bottleName,
            bottlePerBoxes,
            newBlock.companyId,
            true
          )
        ));
        const shouldAutoAssign = field === 'producedQty' && (currentRow.coatingShade || '').trim().toUpperCase() === 'PLAIN';
        const computedFields = {
          balanceToMake: stats.balanceToMake,
          boxQty: (field === 'boxQty' || currentRow.boxQty) ? currentRow.boxQty : stats.boxQty,
          noOfBoxes: field === 'noOfBoxes' ? currentRow.noOfBoxes : (stats.noOfBoxes ?? currentRow.noOfBoxes),
          orderQty: field === 'noOfBoxes' ? currentRow.orderQty : (field === 'orderQty' ? currentRow.orderQty : (stats.orderQty ?? currentRow.orderQty)),
          completed: stats.completed,
          coatedStockAvailable: (field === 'producedQty' || field === 'readyRejectionQty' || field === 'rejectionQty')
            ? currentRow.coatedStockAvailable
            : stats.coatedStockAvailable,
          plainBottleStock: (field === 'producedQty' || field === 'readyRejectionQty' || field === 'rejectionQty')
            ? currentRow.plainBottleStock
            : ((currentRow.coatingShade || '').trim().toUpperCase() === 'PLAIN'
              ? (stats.plainStock ?? currentRow.plainBottleStock)
              : stats.coatedStockAvailable),
          readyQtyStockLimit: (currentRow.coatingShade || '').trim().toUpperCase() === 'PLAIN'
            ? (stats.editablePlainStock ?? stats.plainStock ?? currentRow.readyQtyStockLimit)
            : undefined,
          stockError: false,
          plainStockWarning: stats.plainStockWarning,
          isExceedingStock: !!stats.plainStockWarning?.hasWarning,
          sources: stats.sources || [],
          lines: stats.lines || [],
          hasConnections: stats.hasConnections || false,
          connectedBottles: stats.connectedBottles || [],
          hasSuppliers: stats.hasSuppliers,
          eligibleSuppliers: stats.eligibleSuppliers || [],
          eligibleIncomingCompanies: stats.eligibleIncomingCompanies || [],
          ...(shouldAutoAssign
            ? { stockAllocation: computePrintingSplitSuggestion(currentRow.producedQty, selectedSources, sourceAvailability, newBlock.companyId) }
            : {})
        };
        setBlock(currentBlock => {
            const nextBlock = { ...currentBlock, items: [...currentBlock.items], stockPoolTotal };
            const existingItem = nextBlock.items[itemIndex] || {};
            nextBlock.items[itemIndex] = {
              ...existingItem,
              ...computedFields,
              ...(field === 'noOfBoxes' ? { noOfBoxes: existingItem.noOfBoxes ?? currentRow.noOfBoxes, orderQty: existingItem.orderQty ?? currentRow.orderQty } : {}),
              ...(field === 'orderQty' ? { orderQty: existingItem.orderQty ?? currentRow.orderQty, noOfBoxes: existingItem.noOfBoxes ?? currentRow.noOfBoxes } : {})
            };
            return nextBlock;
          });
        refreshPlainStockWarnings(newBlock).catch(error =>
          console.error('Failed to refresh Printing plain-stock warnings:', error)
        );
      } catch (statsError) {
        console.error('Failed to fetch server Printing calculations:', statsError);
        setBlock(prev => {
          const nextBlock = { ...prev };
          const nextItems = [...(nextBlock.items || [])];
          if (nextItems[itemIndex]) {
            nextItems[itemIndex] = { ...nextItems[itemIndex], stockError: true, stockErrorMessage: statsError.response?.data?.message || 'Stock unavailable' };
          }
          nextBlock.items = nextItems;
          return nextBlock;
        });
        Swal.fire({ toast: true, position: 'top-end', icon: 'error', title: statsError.response?.data?.message || statsError.message || 'Failed to calculate Printing Plan values.', showConfirmButton: false, timer: 3500 });
      }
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

      await API.post('/bottle-per-box', {
        bottleName: bottleNameVal,
        plainBottleName: bottleNameVal,
        bottleNames: [bottleNameVal],
        bottlePerBox: bpbValue,
        brandId: missingPlainBottleData.brandId || undefined,
        printingTypeId: missingPlainBottleData.printingTypeId || undefined,
        printingColorId: missingPlainBottleData.printingColorId || undefined,
        status: true
      });

      if (missingPlainBottleData.brandId) {
        try {
          await API.post('/bottle-spec', {
            brandId: missingPlainBottleData.brandId,
            bottleName: bottleNameVal,
            printingTypeId: missingPlainBottleData.printingTypeId || null,
            printingColorId: missingPlainBottleData.printingColorId || null,
            isCoating: true,
            isPrinting: true,
            status: true,
            upsert: true
          });
        } catch (specErr) {
          console.warn('Could not create/update bottle spec from plain bottle modal:', specErr);
        }
      }

      await Promise.all([
        dispatch(fetchBottlePerBoxes({ pagination: 'false', status: true })).unwrap(),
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

      if (missingPlainBottleData.itemIndex !== null && missingPlainBottleData.itemIndex !== undefined) {
        handleItemChange(missingPlainBottleData.itemIndex, 'plainBottle', bottleNameVal);
        if (bpbValue) {
          handleItemChange(missingPlainBottleData.itemIndex, 'boxQty', bpbValue);
        }
      }
    } catch (err) {
      console.error('Error creating plain bottle:', err);
      Swal.fire('Error', err.response?.data?.message || err.message || 'Failed to create plain bottle', 'error');
    } finally {
      setCreatingSpec(false);
    }
  };

  

    const getActivePrintingLineKeys = resolveActivePrintingLineKeys;

    const handleTogglePrintingLine = async (itemIndex, lineKey, checked) => {
    const currentItem = block?.items[itemIndex];
    if (!currentItem) return;

    const lines = currentItem.lines || [];
    const currentKeys = getActivePrintingLineKeys(currentItem, block.companyId);
    if (!checked && currentKeys.length <= 1) return;

    let updatedKeys = [];
    if (checked) {
      updatedKeys = Array.from(new Set([...currentKeys, lineKey]));
    } else {
      updatedKeys = currentKeys.filter(k => k !== lineKey);
    }

    const checkedLines = lines.filter(l => updatedKeys.includes(l.key));
    const distinctSources = Array.from(new Set(checkedLines.map(l => l.companyId)));
    const immediateSelectedStock = checkedLines.reduce((sum, l) => sum + (Number(l.available) || 0), 0);

    const updatedBlock = { ...block };
    const curBottle = currentItem.bottleName;
    const currentItemIsPlain = (currentItem.coatingShade || '').trim().toUpperCase() === 'PLAIN';
    for (let i = 0; i < updatedBlock.items.length; i++) {
      const it = updatedBlock.items[i];
      const itemIsPlain = (it.coatingShade || '').trim().toUpperCase() === 'PLAIN';
      const shouldUpdateItem = it.bottleName === curBottle && (
        currentItemIsPlain ? itemIsPlain : i === itemIndex
      );
      if (shouldUpdateItem) {
        it.selectedLineKeys = updatedKeys;
        it.stockSources = distinctSources;
        it.readyQtyStockLimit = immediateSelectedStock;

        const reqQty = Number(it.producedQty) || 0;
        const newAlloc = buildPrintingStockAllocation(checkedLines, reqQty);
        it.stockAllocation = newAlloc;
        if (!itemIsPlain) it.bottleSplits = newAlloc;
      }
    }
    setBlock(updatedBlock);

    try {
      const res = await API.get('/printing-plan/stats/computed', {
        params: {
          bottleName: curBottle,
          companyId: block.companyId,
          planDate,
          stockSources: distinctSources.join(','),
          stockLineKeys: updatedKeys.join(','),
          includeSelectedStock: true,
          coatingShade: currentItem.coatingShade,
          orderQty: currentItem.orderQty,
          readyQty: currentItem.producedQty,
          boxQty: currentItem.boxQty,
          excludePlanIds: currentItem._id || id
        }
      });
      if (res.data?.success) {
        const freshLines = res.data.data.lines || [];
        const freshSelectedStock = Number(res.data.data.plainStock);
        const newBlock = { ...updatedBlock };
        for (let i = 0; i < newBlock.items.length; i++) {
          const it = newBlock.items[i];
          if (it.bottleName === curBottle && (it.coatingShade || '').trim().toUpperCase() === 'PLAIN') {
            it.sources = res.data.data.sources || [];
            it.lines = freshLines;
            it.hasConnections = res.data.data.hasConnections || false;
            it.connectedBottles = res.data.data.connectedBottles || [];
            it.plainBottleStock = freshSelectedStock;
            it.coatedStockAvailable = freshSelectedStock;
            it.readyQtyStockLimit = res.data.data.editablePlainStock ?? freshSelectedStock;
          }
        }
        setBlock(newBlock);
        refreshPlainStockWarnings(newBlock).catch(error =>
          console.error('Failed to refresh Printing plain-stock warnings:', error)
        );
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handlePrintingSplitChange = (itemIndex, lineKeyOrSourceId, val) => {
    setBlock(prevBlock => {
      const curBlock = { ...prevBlock };
      const curItems = [...curBlock.items];
      const it = { ...curItems[itemIndex], isEditedAfterImport: true };
      const lines = it.lines || [];
      const activeKeys = getActivePrintingLineKeys(it, curBlock.companyId);
      const checkedLines = lines.length > 0 ? lines.filter(l => activeKeys.includes(l.key)) : [];

      const parsedVal = val === '' ? '' : Math.max(0, parseInt(val, 10) || 0);
      let currentAlloc = Array.isArray(it.stockAllocation) ? [...it.stockAllocation] : [];

      if (checkedLines.length > 0) {
        const targetLine = checkedLines.find(l => l.key === lineKeyOrSourceId || l.companyId === lineKeyOrSourceId);
        if (!targetLine) return prevBlock;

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

        const sumQty = currentAlloc.reduce((sum, a) => sum + (Number(a.qty) || 0), 0);
        it.stockAllocation = currentAlloc;
        it.producedQty = sumQty;
        it.balanceToMake = Math.max(0, (Number(it.orderQty) || 0) - sumQty);
      } else {
        const sources = (it.stockSources || (curBlock.companyId ? [curBlock.companyId] : [])).map(id => (id?._id || id)?.toString());
        sources.forEach(sId => {
          if (!currentAlloc.some(a => (a.companyId?._id || a.companyId)?.toString() === sId)) {
            currentAlloc.push({ companyId: sId, qty: 0 });
          }
        });
        currentAlloc = currentAlloc.map(a => {
          const aId = (a.companyId?._id || a.companyId)?.toString();
          if (aId === lineKeyOrSourceId) return { companyId: aId, qty: parsedVal };
          return a;
        });
        const sumQty = currentAlloc.reduce((sum, a) => sum + (Number(a.qty) || 0), 0);
        it.stockAllocation = currentAlloc;
        it.producedQty = sumQty;
        it.balanceToMake = Math.max(0, (Number(it.orderQty) || 0) - sumQty);
      }

      curItems[itemIndex] = it;
      curBlock.items = curItems;
      return curBlock;
    });
  };

  const handleTogglePrintingSource = async (itemIndex, sourceId, checked) => {
    const currentItem = block?.items[itemIndex];
    if (!currentItem) return;

    const currentSources = (currentItem.stockSources || (block.companyId ? [block.companyId] : [])).map(id => (id?._id || id)?.toString());
    const targetIdStr = (sourceId?._id || sourceId)?.toString();
    if (!checked && currentSources.length <= 1) return; // At least one source must stay checked
    let updatedSources = [];
    if (checked) {
      updatedSources = Array.from(new Set([...currentSources, targetIdStr]));
    } else {
      updatedSources = currentSources.filter(id => id !== targetIdStr);
    }

    const immediateAvailMap = new Map();
    (currentItem.sources || []).forEach(s => {
      immediateAvailMap.set((s.companyId?._id || s.companyId)?.toString(), s.available ?? 0);
    });
    (currentItem.eligibleSuppliers || []).forEach(s => {
      const sId = (s.companyId?._id || s.companyId)?.toString();
      if (!immediateAvailMap.has(sId)) immediateAvailMap.set(sId, s.available ?? 0);
    });
    (currentItem.eligibleIncomingCompanies || []).forEach(s => {
      const sId = (s.companyId?._id || s.companyId)?.toString();
      if (!immediateAvailMap.has(sId)) immediateAvailMap.set(sId, s.available ?? 0);
    });

    const updatedBlock = { ...block };
    const curBottle = currentItem.bottleName;
    for (let i = 0; i < updatedBlock.items.length; i++) {
      const it = updatedBlock.items[i];
      if (it.bottleName === curBottle && (it.coatingShade || '').trim().toUpperCase() === 'PLAIN') {
        it.stockSources = updatedSources;
        if (updatedSources.length >= 2) {
          it.stockAllocation = computePrintingSplitSuggestion(it.producedQty, updatedSources, immediateAvailMap, block.companyId);
        }
      }
    }
    setBlock(updatedBlock);

    try {
      const res = await API.get('/printing-plan/stats/computed', {
        params: {
          bottleName: curBottle,
          companyId: block.companyId,
          coatingShade: currentItem.coatingShade,
          planDate: planDate,
          stockSources: updatedSources.join(','),
          stockLineKeys: (currentItem.selectedLineKeys || []).join(','),
          includeSelectedStock: true,
          excludePlanIds: currentItem._id || id,
          orderQty: currentItem.orderQty,
          readyQty: currentItem.producedQty,
          boxQty: currentItem.boxQty
        }
      });
      if (res.data?.success) {
        const plainStock = res.data.data.plainStock;
        const freshSources = res.data.data.sources || [];
        const freshEligible = res.data.data.eligibleSuppliers || [];
        const freshIncoming = res.data.data.eligibleIncomingCompanies || [];
        const freshStockData = {
          ...res.data.data,
          sources: freshSources,
          eligibleSuppliers: freshEligible,
          eligibleIncomingCompanies: freshIncoming
        };
        const availMap = new Map(updatedSources.map(sourceId => [
          (sourceId?._id || sourceId)?.toString(),
          getLivePrintingSourceAvailability(
            freshStockData,
            block.items,
            currentItem,
            sourceId,
            currentItem.plainBottle || currentItem.bottleName,
            bottlePerBoxes,
            block.companyId,
            true
          )
        ]));

        const newBlock = { ...updatedBlock };
        for (let i = 0; i < newBlock.items.length; i++) {
          const it = newBlock.items[i];
          if (it.bottleName === curBottle && (it.coatingShade || '').trim().toUpperCase() === 'PLAIN') {
            it.plainBottleStock = Number.isFinite(Number(plainStock)) ? Number(plainStock) : 0;
            it.coatedStockAvailable = it.plainBottleStock;
            it.readyQtyStockLimit = res.data.data.editablePlainStock ?? it.plainBottleStock;
            it.sources = freshSources;
            it.lines = res.data.data.lines || [];
            it.hasConnections = res.data.data.hasConnections || false;
            it.connectedBottles = res.data.data.connectedBottles || [];
            it.hasSuppliers = res.data.data.hasSuppliers;
            it.eligibleSuppliers = freshEligible;
            it.eligibleIncomingCompanies = freshIncoming;
            if (updatedSources.length >= 2) {
              it.stockAllocation = computePrintingSplitSuggestion(it.producedQty, updatedSources, availMap, block.companyId);
            }
          }
        }
        setBlock(newBlock);
        refreshPlainStockWarnings(newBlock).catch(error =>
          console.error('Failed to refresh Printing plain-stock warnings:', error)
        );
      }
    } catch (err) {
      console.error("Failed to fetch computed stock in EditPrintingPlan:", err);
    }
  };

  const saveColoredStock = item => {
    const itemId = String(item._id);
    const inFlightSave = coloredStockSavePromises.current.get(itemId);
    if (inFlightSave) return inFlightSave;

    const qty = Number(item.importedStock);
    if (item.importedStock === '' || !Number.isInteger(qty) || qty < 0) {
      return Promise.reject(new Error('Colored stock must be a non-negative whole number.'));
    }

    const request = API.put(`/printing-plan/${item._id}/colored-stock`, { qty })
      .then(() => {
        setBlock(currentBlock => ({
          ...currentBlock,
          items: currentBlock.items.map(currentItem => (
            String(currentItem._id) === itemId
              ? { ...currentItem, coloredStockEdited: false }
              : currentItem
          ))
        }));
      })
      .catch(error => {
        throw new Error(error.response?.data?.message || error.message || 'Failed to update colored stock.');
      })
      .finally(() => {
        coloredStockSavePromises.current.delete(itemId);
      });

    coloredStockSavePromises.current.set(itemId, request);
    return request;
  };

  const updateColoredStockDraft = (itemIndex, value, isAvailableBalance = false) => {
    setBlock(currentBlock => ({
      ...currentBlock,
      items: currentBlock.items.map((item, index) => {
        if (index !== itemIndex) return item;
        const quantity = value === '' ? '' : Number(value);
        return {
          ...item,
          importedStock: quantity === '' ? '' : quantity + (isAvailableBalance
            ? (Number(item.producedQty) || 0) + (Number(item.readyRejectionQty) || 0)
            : 0),
          coloredStockModified: true,
          coloredStockEdited: true
        };
      })
    }));
  };

  const handleColoredStockBlur = (item, value, isAvailableBalance = false) => {
    const enteredQuantity = value === '' ? '' : Number(value);
    const importedStock = enteredQuantity === '' ? '' : enteredQuantity + (isAvailableBalance
      ? (Number(item.producedQty) || 0) + (Number(item.readyRejectionQty) || 0)
      : 0);
    const stockChanged = item.coloredStockEdited || String(importedStock) !== String(item.importedStock);
    if (stockChanged && item._id && (item.coatingShade || '').trim().toUpperCase() !== 'PLAIN') {
      saveColoredStock({ ...item, importedStock }).catch(error => {
        Swal.fire('Error', error.message || 'Failed to update colored stock.', 'error');
      });
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();

    let hasError = false;

    if (!block.companyId || !block.brandId) {
      return Swal.fire('Error', 'Please select a Company and Brand.', 'error');
    }

    const hasColoredStockChanges = block.items.some(item => item.coloredStockModified);
    const unsavedColoredStock = block.items.filter(item =>
      item.coloredStockEdited && item._id && (item.coatingShade || '').trim().toUpperCase() !== 'PLAIN'
    );
    try {
      await Promise.all(unsavedColoredStock.map(saveColoredStock));
    } catch (error) {
      return Swal.fire('Error', error.message || 'Failed to save colored stock.', 'error');
    }

    const payloadUpdates = [];
    const payloadCreates = [];

    const isShreno = (companyOptions.find(o => o.value === block.companyId)?.label || '').toLowerCase().includes('shreno');
    const compHeaders = isShreno ? getOrderedHeaders(block.selectedItemTypeOptions, sortedActiveItemTypes) : [];

    block.items.forEach(item => {
      if (item.printingToBeDone || item.orderQty) {
        if (!item.orderQty) {
          hasError = true;
        } else {
          const componentsArray = compHeaders.map(ch => ({
            itemType: ch,
            componentType: ch,
            quantity: (item.components && item.components[ch] !== undefined && item.components[ch] !== '') ? Number(item.components[ch]) : 0
          }));

          const planData = {
            planDate: planDate,
            companyId: block.companyId,
            bottleName: item.bottleName,
            status: true,
            boxQty: item.boxQty || null,
            coatingShade: item.coatingShade || '',
            brandId: block.brandId,
            variantId: item.variantId?.[0] || undefined,
            printingToBeDone: item.importedVariantName || item.printingToBeDone || '',
            textColor: item.textColor || '',
            plainBottleStock: item.plainBottleStock || 0,
            stockSources: item.stockSources || (block.companyId ? [block.companyId] : []),
            stockAllocation: item.stockAllocation || [], 
            carriedStockAllocation: item.carriedStockAllocation || [],
            bottleSplits: item.bottleSplits || [],
            carriedProducedQty: Number(item.carriedProducedQty || 0),
            isEditedAfterImport: Boolean(item.isEditedAfterImport),
            importedFromId: item.importedFromId || undefined,
            orderQty: item.orderQty,
            producedQty: item.producedQty || 0,
            balanceToMake: item.balanceToMake || 0,
            dispatchBalance: item.dispatchBalance || 0,
            soldQty: item.soldQty || 0,
            noOfBoxes: item.noOfBoxes || null,
            readyBoxes: (item.readyBoxes !== '' && item.readyBoxes !== undefined && item.readyBoxes !== null) ? Number(item.readyBoxes) : null,
            remarks: item.remarks || '',
            componentHeadersList: compHeaders,
            components: componentsArray
          };

          if (item._id) {
            const changedFields = item._changedFields || [];
            if (!changedFields.length && !groupChangedFields.length) return;
            const updateData = { ...planData };
            if (!changedFields.includes('orderQty') && !changedFields.includes('noOfBoxes')) {
              delete updateData.orderQty;
            }
            if (!changedFields.includes('producedQty')) {
              delete updateData.producedQty;
            }
            payloadUpdates.push({ id: item._id, data: updateData });
          } else {
            payloadCreates.push(planData);
          }
        }
      }
    });

    if (hasError) {
      return Swal.fire('Error', 'Please fill in all required fields (Order Qty) for each entered row.', 'error');
    }

    let splitError = null;
    for (let i = 0; i < block.items.length; i++) {
      const item = block.items[i];
      if (item._id && !(item._changedFields || []).length && !groupChangedFields.length) continue;
      if (!item.bottleName) continue;
      const isPlain = (item.coatingShade || '').trim().toUpperCase() === 'PLAIN';
      const reqQty = Number(item.producedQty) || 0;
      const activePrintLineKeys = getActivePrintingLineKeys(item, block.companyId);
      const checkedLines = (item.lines && item.lines.length > 0)
        ? item.lines.filter(l => activePrintLineKeys.includes(l.key))
        : [];
      if ((isPlain || checkedLines.length >= 2) && reqQty > 0) {
        const activePrintLineKeys = getActivePrintingLineKeys(item, block.companyId);
        const checkedLines = (item.lines && item.lines.length > 0)
          ? item.lines.filter(l => activePrintLineKeys.includes(l.key))
          : [];
        const alloc = Array.isArray(item.stockAllocation) ? item.stockAllocation : [];
        const carriedAlloc = Array.isArray(item.carriedStockAllocation) ? item.carriedStockAllocation : [];
        const splits = Array.isArray(item.bottleSplits) ? item.bottleSplits : [];
        const isUneditedImport = (Boolean(item.importedFromId) || Number(item.carriedProducedQty || item.carriedFromProducedQty || 0) > 0) && !item.isEditedAfterImport;

        if (checkedLines.length >= 2) {
          let allocSum = 0;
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
              splitError = `Item ${i + 1}: Cannot reduce ${line.label || line.bottleName || line.companyName} below carried quantity of ${carriedPartQty}`;
              break;
            }

            allocSum += partQty;
          }
          if (!splitError && allocSum !== reqQty && !isUneditedImport) {
            splitError = `Item ${i + 1}: Split must add up to ${reqQty} (now ${allocSum})`;
            break;
          }
        } else {
          const selectedSources = (item.stockSources || (block.companyId ? [block.companyId] : [])).map(id => (id?._id || id)?.toString());
          if (selectedSources.length >= 2) {
            let allocSum = 0;
            for (const sId of selectedSources) {
              const compAllocations = alloc.filter(a => (a.companyId?._id || a.companyId)?.toString() === sId);
              const compQty = compAllocations.reduce((acc, a) => acc + (Number(a.qty) || 0), 0);
              allocSum += compQty;
            }
            if (!splitError && allocSum !== reqQty && !isUneditedImport) {
              splitError = `Item ${i + 1}: Split must add up to ${reqQty} (now ${allocSum})`;
              break;
            }
          }
        }
      }
    }

    if (splitError) {
      return Swal.fire('Error', splitError, 'error');
    }

    if (payloadUpdates.length === 0 && payloadCreates.length === 0 && !hasColoredStockChanges) {
      return Swal.fire('Error', 'Please ensure there is at least one valid entry.', 'error');
    }

    try {
      // Delete records that were removed from the UI
      const originalIds = existingGroupPlans.map(p => p._id);
      const currentIds = block.items.filter(item => item._id).map(item => item._id);
      const toDelete = originalIds.filter(id => !currentIds.includes(id));

      for (const delId of toDelete) {
        await dispatch(deletePrintingPlan(delId)).unwrap();
      }

      // Create new records
      if (payloadCreates.length > 0) {
        await dispatch(createPrintingPlan(payloadCreates)).unwrap();
      }

      // Update existing records
      for (const update of payloadUpdates) {
        await dispatch(updatePrintingPlan({ id: update.id, data: update.data })).unwrap();
      }

      Swal.fire('Success', 'Printing Plan group updated successfully', 'success');
      dispatch(clearCurrentPlan());
      navigate('/printing-plan');

    } catch (err) {
      Swal.fire('Error', err.message || 'Failed to update plan group', 'error');
    }
  };

  const uniqueBottleNames = Array.from(new Set(
    (bottleSpecs || []).map(b => b.bottleName).filter(name => name && name.trim() !== '')
  )).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })).map(name => ({ value: name, label: name }));

  const globalAllBottles = useMemo(() => {
    const allSpecBottles = (bottleSpecs || []).map(s => s.bottleName?.trim()).filter(Boolean);
    const allBPBBottles = (bottlePerBoxes || []).map(b => b.bottleName?.trim().toUpperCase()).filter(Boolean);
    return Array.from(new Set([...allBPBBottles, ...allSpecBottles])).filter(Boolean);
  }, [bottleSpecs, bottlePerBoxes]);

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
      const normKey = normalizeRollOn(name);
      if (name && !unique.has(normKey)) {
        unique.set(normKey, {
          value: b.plainBottleName || name,
          label: b.plainBottleName || name,
          plainBottleName: b.plainBottleName || name,
          bottlePerBox: b.bottlePerBox !== undefined ? b.bottlePerBox : null,
          boxWeight: b.boxWeight !== undefined ? b.boxWeight : null,
          bottlePerBoxData: b
        });
      }
    });

    return Array.from(unique.values()).sort((a, b) => (a.label || '').localeCompare(b.label || '', undefined, { numeric: true, sensitivity: 'base' }));
  }, [bottlePerBoxes]);

  const uniqueCoatingShades = Array.from(new Set([
    ...(variants || []).map(v => v.coatingShade),
    ...(bottleSpecs || []).map(s => s.coatingShade)
  ].filter(shade => shade && shade.trim() !== '')))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map(shade => ({ value: shade, label: shade }));

  const printingTypeOptions = useMemo(() => {
    return (printingTypes || []).map(t => ({ value: t._id, label: t.name }));
  }, [printingTypes]);

  const printingColorOptions = useMemo(() => {
    return (printingColors || []).map(c => ({ value: c._id, label: c.name }));
  }, [printingColors]);

  const sortedPrintingColors = useMemo(() => {
    return [...(printingColors || [])].sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' }));
  }, [printingColors]);

  const sortedPrintingTypes = useMemo(() => {
    return [...(printingTypes || [])].sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' }));
  }, [printingTypes]);

  const sortedUniqueTextColors = useMemo(() => {
    const fromVariants = (variants || []).map(v => v.detectedTextColor).filter(Boolean);
    const fromPrintingColors = (printingColors || []).map(pc => pc.name).filter(Boolean);
    const fromSpecs = (bottleSpecs || []).map(bs => bs.printingColorId?.name).filter(Boolean);
    return Array.from(new Set([...fromPrintingColors, ...fromVariants, ...fromSpecs]))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  }, [variants, printingColors, bottleSpecs]);

  const sortedActiveItemTypes = useMemo(() => {
    const active = (itemTypes || []).filter(it => !it.isDeleted && it.status !== false);
    return sortTypesList(active);
  }, [itemTypes]);

  const allCompanies = useMemo(() => {
    const fromRedux = Array.isArray(companies) ? companies : (companies?.data || companies?.companies || []);
    if (fromRedux.length > 0) return fromRedux;
    return directCompanies;
  }, [companies, directCompanies]);

  const companyOptions = useMemo(() => {
    return (allCompanies || [])
      .filter(c => c && c.status !== false && c.status !== 'inactive' && !c.isDeleted)
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' }))
      .map(c => ({ value: c._id, label: c.name }));
  }, [allCompanies]);

  const bCompanyId = block.companyId;
  const isShrenoCompany = companyOptions.find(o => o.value === bCompanyId)?.label?.toLowerCase().includes('shreno');
  const companyBrandIds = new Set(
    (brands || [])
      .filter(b => (b.companyId?._id || b.companyId)?.toString() === bCompanyId?.toString())
      .map(b => b._id.toString())
  );

  const companySpecs = (bottleSpecs || []).filter(s => {
    const bId = s.brandId?._id || s.brandId;
    return bId && companyBrandIds.has(bId.toString()) && !s.isDeleted;
  });

  const brandOptions = (brands || [])
    .filter(b => b.status && companyBrandIds.has(b._id.toString()))
    .sort((a, b) => (a.name || '').localeCompare(b.name || '', undefined, { numeric: true, sensitivity: 'base' }))
    .map(b => ({ value: b._id, label: b.name }));

  let blockPlainBottleOptions = [];
  const blockCompIdStr = (block.companyId?._id || block.companyId || '').toString();
  const cBottleInfo = companyPlainBottles[blockCompIdStr];
  if (cBottleInfo && cBottleInfo.companyBottles && cBottleInfo.companyBottles.length > 0) {
    if (block.brandId) {
      const matchingSpecs = companySpecs.filter(bs => (bs.brandId?._id || bs.brandId)?.toString() === block.brandId.toString());
      const matchingBottleNames = new Set(matchingSpecs.map(s => normalizeRollOn(s.bottleName)).filter(Boolean));
      blockPlainBottleOptions = cBottleInfo.companyBottles.filter(cb => {
        const norm = normalizeRollOn(cb.plainBottleName || cb.name);
        if (matchingBottleNames.has(norm)) return true;
        if (Array.isArray(cb.connectedBottleNames) && cb.connectedBottleNames.some(cn => matchingBottleNames.has(normalizeRollOn(cn)))) return true;
        if (cb.connectedTo && matchingBottleNames.has(normalizeRollOn(cb.connectedTo))) return true;
        const matchedBox = (bottlePerBoxes || []).find(b => normalizeRollOn(b.plainBottleName || b.bottleName) === norm);
        if (matchedBox) {
          const names = (Array.isArray(matchedBox.bottleNames) && matchedBox.bottleNames.length > 0)
            ? matchedBox.bottleNames
            : [matchedBox.bottleName || matchedBox.plainBottleName].filter(Boolean);
          return names.some(n => matchingBottleNames.has(normalizeRollOn(n)));
        }
        return false;
      }).map(cb => ({
        value: cb.plainBottleName || cb.name,
        label: cb.plainBottleName || cb.name,
        plainBottleName: cb.plainBottleName || cb.name,
        bottlePerBox: cb.bottlePerBox,
        boxWeight: cb.boxWeight,
        bottlePerBoxData: cb
      }));
    } else {
      blockPlainBottleOptions = cBottleInfo.companyBottles.map(cb => ({
        value: cb.plainBottleName || cb.name,
        label: cb.plainBottleName || cb.name,
        plainBottleName: cb.plainBottleName || cb.name,
        bottlePerBox: cb.bottlePerBox,
        boxWeight: cb.boxWeight,
        bottlePerBoxData: cb
      }));
    }
  } else if (block.brandId) {
    const matchingSpecs = companySpecs.filter(bs => (bs.brandId?._id || bs.brandId)?.toString() === block.brandId.toString());
    const matchingBottleNames = new Set(matchingSpecs.map(s => normalizeRollOn(s.bottleName)).filter(Boolean));

    blockPlainBottleOptions = plainBottleOptions.filter(opt => {
      const optName = normalizeRollOn(opt.value);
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

  const getDisplayedStock = item => {
    const isPlain = (item.coatingShade || '').trim().toUpperCase() === 'PLAIN';
    const hasImportedStock = item.importedStock !== '' && item.importedStock !== null && item.importedStock !== undefined;
    if (item.stockError) return 0;
    if (item.isExcelImported || (!isPlain && canEditColoredStock && item._id && hasImportedStock)) {
      return Math.max(
        0,
        (Number(item.importedStock) || 0) -
        (Number(item.producedQty) || 0) -
        (Number(item.readyRejectionQty) || 0)
      );
    }

    if (isPlain && item.lines?.length) {
      const activeLineKeys = getActivePrintingLineKeys(item, block.companyId);
      return item.lines
        .filter(line => activeLineKeys.includes(line.key))
        .reduce((sum, line) => sum + getLineStockDisplay(line), 0);
    }

    if (isPlain && item.sources?.length) {
      const selectedSources = (item.stockSources || (block.companyId ? [block.companyId] : []))
        .map(source => (source?._id || source)?.toString());
      const checkedSources = item.sources.filter(source =>
        selectedSources.includes((source.companyId?._id || source.companyId)?.toString())
      );
      if (checkedSources.length) {
        return checkedSources.reduce((sum, source) => sum + (Number(source.available) || 0), 0);
      }
    }

    return Number(isPlain ? item.plainBottleStock : item.coatedStockAvailable) || 0;
  };
  const totalDisplayedStock = block.items.reduce((total, item, index) => {
    const isPlain = (item.coatingShade || '').trim().toUpperCase() === 'PLAIN';
    const isShadeGrouped = Boolean(item.sharedGroupId && item.coatingShade && (isPlain || isShrenoCompany));
    const previousItem = block.items[index - 1];
    if (
      isShadeGrouped &&
      previousItem?.sharedGroupId === item.sharedGroupId &&
      (previousItem.coatingShade || '').trim().toUpperCase() === (item.coatingShade || '').trim().toUpperCase()
    ) {
      return total;
    }
    return total + getDisplayedStock(item);
  }, 0);

  if (loading && existingGroupPlans.length === 0) {
    return <div className="text-center py-5">Loading...</div>;
  }

  return (
    <>
      <div className="page-content printing-plan-page printing-plan-form-page">
        <div className="d-flex justify-content-between align-items-end mb-4 printing-plan-form-header">
          <div className="d-flex align-items-center gap-3">
            <button type="button" onClick={() => { dispatch(clearCurrentPlan()); navigate(-1); }} className="btn-ghost border-0 shadow-sm" style={{ width: 40, height: 40, borderRadius: 10, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <i className="bi bi-arrow-left fs-5" />
            </button>
            <div>
              <h1 className="page-title mb-0">{labels.edit} Group</h1>
              <p className="page-subtitle mb-0">Update multiple printing plan entries at once</p>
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
            <div className="dash-card border-0 shadow-sm p-4 printing-plan-form-card">
              {error && <div className="alert alert-danger">{error}</div>}
              {resolverError && <div className="alert alert-danger" role="alert">{resolverError}</div>}

              <form onSubmit={handleSubmit} className="printing-plan-form">
                <div className="mb-4 pb-4 border-bottom">
                  <label className="form-label fw-bold small">Common Plan Date <span className="text-danger">*</span></label>
                  <input type="date" className="form-control shadow-none w-auto"
                    value={planDate} onChange={(e) => {
                      const nextDate = e.target.value;
                      if (nextDate !== planDate) {
                        setGroupChangedFields(current => [...new Set([...current, 'planDate'])]);
                      }
                      setPlanDate(nextDate);
                    }} required />
                </div>

                <div className="bg-white border border-light-subtle rounded-3 p-4 mb-4 shadow-sm position-relative printing-plan-section">

                  <div className="row g-4 mb-4 bg-light p-3 rounded mx-0 align-items-end">
                    <div className="col-md-4">
                      <label className="form-label fw-bold small text-primary">{labels.company} <span className="text-danger">*</span></label>
                      <Select
                        options={companyOptions}
                        value={companyOptions.find(o => o.value === block.companyId) || null}
                        onChange={(selected) => handleBlockChange('companyId', selected ? selected.value : '')}
                        placeholder="Select company..."
                        isClearable={false}
                        required
                      />
                    </div>
                    <div className="col-md-5">
                      <label className="form-label fw-bold small text-primary">{labels.brand} <span className="text-danger">*</span></label>
                      <Select
                        options={brandOptions}
                        value={brandOptions.find(o => o.value === block.brandId) || null}
                        onChange={(selected) => handleBlockChange('brandId', selected ? selected.value : '')}
                        placeholder="Select brand..."
                        isClearable={false}
                        required
                      />
                      {block.brandNotInMaster && (
                        <div className="small text-danger mt-1">
                          Brand not found: {block.brandName || block.items?.[0]?.displayBrandName || 'unknown'}
                        </div>
                      )}
                    </div>
                    {isShrenoCompany && (
                      <div className="col-12 mt-3 pt-3 border-top">
                        <label className="form-label fw-bold small text-primary mb-2">Item Type Master</label>
                        <div className="row g-3">
                          {sortedActiveItemTypes.map((it) => {
                            const typeName = it.name;
                            const currentVals = block.selectedItemTypeOptions?.[typeName] || [];
                            const optList = getItemTypeSpecificOptions(it);
                            return (
                              <div key={it._id || typeName} className="col-md-4 col-sm-6">
                                <label className="form-label fw-bold small text-secondary mb-1">
                                  {typeName}
                                </label>
                                <CreatableSelect
                                  isMulti
                                  options={optList}
                                  value={currentVals.map(v => ({ value: v, label: v }))}
                                  onChange={(selected) => {
                                    const vals = (selected || []).map(s => s.value);
                                    handleItemTypeOptionsChange(typeName, vals);
                                  }}
                                  placeholder={`Select ${typeName} options...`}
                                  isClearable
                                  menuPortalTarget={document.body}
                                  styles={{ menuPortal: base => ({ ...base, zIndex: 9999 }) }}
                                />
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Colored Stock Input Section - shown to all users, read-only for those without permission */}
                  {block.items.some(item => item.isExcelImported) && (
                    <div className="alert alert-info mb-3 p-3">
                      <h6 className="fw-bold mb-3">📦 Colored Bottle Stock {!canEditColoredStock && <small className="text-muted">(read-only)</small>}</h6>
                      <div className="row g-2">
                        {block.items.map((item, itemIndex) => {
                          if (!item.isExcelImported || !item._id) return null;
                          const isPlain = (item.coatingShade || '').trim().toUpperCase() === 'PLAIN';
                          const isDisabled = !canEditColoredStock || isPlain;
                          return (
                            <div key={`colored-stock-${itemIndex}`} className="col-md-4">
                              <label className="form-label small fw-semibold mb-1">
                                {item.bottleName} ({item.coatingShade || 'NO SHADE'})
                                {isPlain && <span className="text-muted"> (Plain - read-only)</span>}
                              </label>
                              <input
                                type="number"
                                min="0"
                                step="1"
                                className="form-control form-control-sm"
                                placeholder="Enter total imported stock"
                                value={item.importedStock !== '' && item.importedStock !== null && item.importedStock !== undefined ? item.importedStock : ''}
                                onChange={event => updateColoredStockDraft(itemIndex, event.target.value)}
                                onBlur={event => !isDisabled && handleColoredStockBlur(item, event.currentTarget.value)}
                                readOnly={isDisabled}
                                disabled={isDisabled}
                                title={isPlain ? "Plain-shade rows cannot have their stock edited" : (canEditColoredStock ? "" : "You don't have permission to edit colored bottle stock")}
                              />
                              <small className="form-text text-muted d-block mt-1">
                                Available: {Math.max(0, (Number(item.importedStock) || 0) - (Number(item.producedQty) || 0) - (Number(item.readyRejectionQty) || 0))}
                              </small>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="d-flex align-items-center justify-content-between mb-3 mt-2">
                    <h6 className="fw-bold text-muted mb-0">PLAN ENTRIES</h6>
                  </div>

                  <div className="table-responsive mb-3 printing-plan-entry-table">
                    <table className="table table-bordered align-middle table-sm" style={{ minWidth: '2400px' }}>
                      <thead className="table-light">
                        <tr>
                          <th className="small text-muted text-center align-middle" style={{ width: '3%' }}>{labels.sr}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '15%', minWidth: '220px' }}>Plain Bottle <span className="text-danger">*</span></th>
                          <th className="small text-muted text-center align-middle" style={{ width: '14%', minWidth: '260px' }}>{labels.printingToBeDone}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '12%', minWidth: '200px' }}>{labels.coatingShade} <span className="text-danger">*</span></th>
                          <th className="small text-muted text-center align-middle" style={{ width: '8%', minWidth: '150px' }}>Text Color</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '8%', minWidth: '150px' }}>{labels.plainColouredBottleStock}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '7%' }}>{labels.orderQty} <span className="text-danger">*</span></th>
                          <th className="small text-muted text-center align-middle" style={{ width: '9%' }}>{labels.readyPrintedQty}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '9%' }}>{labels.balanceToMake}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '6%' }}>{labels.bottlePerBox}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '6%' }}>{labels.noOfOrderBoxes}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '6%' }}>{labels.readyBoxes}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '9%' }}>{labels.balanceToBeDispatched}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '5%' }}>{labels.soldQty}</th>
                          {isShrenoCompany && getOrderedHeaders(block.selectedItemTypeOptions, sortedActiveItemTypes).map((headerName, hIdx) => (
                            <th key={`comp_th_${hIdx}`} className="small text-primary text-center align-middle bg-primary-subtle" style={{ width: '6%', minWidth: '95px' }}>
                              {headerName}
                            </th>
                          ))}
                          <th className="small text-muted text-center align-middle" style={{ width: '15%', minWidth: '250px' }}>{labels.remarks}</th>
                          <th className="small text-muted text-center align-middle" style={{ width: '3%' }}></th>
                        </tr>
                      </thead>
                      <tbody className="border-top-0">
                        {(() => {
                          const visibleGroupSpans = {};
                          block.items.forEach(r => {
                            if (r.sharedGroupId) {
                              visibleGroupSpans[r.sharedGroupId] = (visibleGroupSpans[r.sharedGroupId] || 0) + 1;
                            }
                          });
                          const renderedGroups = new Set();
                          
                          return block.items.map((item, itemIndex) => {
                            const isGrouped = !!item.sharedGroupId;
                            const isFirstInGroup = isGrouped && !renderedGroups.has(item.sharedGroupId);
                            if (isFirstInGroup) renderedGroups.add(item.sharedGroupId);
                            const rowSpan = isGrouped ? visibleGroupSpans[item.sharedGroupId] : 1;
                            const renderGroupCell = !isGrouped || isFirstInGroup;

                            const isPlain = (item.coatingShade || '').trim().toUpperCase() === 'PLAIN';
                            let renderShadeGroupCell = true;
                            let shadeRowSpan = 1;
                            if (isGrouped && item.coatingShade && (isPlain || isShrenoCompany)) {
                              const currentShade = (item.coatingShade || '').trim().toUpperCase();
                              const prevRow = itemIndex > 0 ? block.items[itemIndex - 1] : null;
                              const prevShade = (prevRow?.coatingShade || '').trim().toUpperCase();
                              if (prevRow && prevRow.sharedGroupId === item.sharedGroupId && prevShade === currentShade) {
                                renderShadeGroupCell = false;
                              } else {
                                let count = 1;
                                for (let i = itemIndex + 1; i < block.items.length; i++) {
                                  const nextShade = (block.items[i].coatingShade || '').trim().toUpperCase();
                                  if (block.items[i].sharedGroupId === item.sharedGroupId && nextShade === currentShade) {
                                    count++;
                                  } else {
                                    break;
                                  }
                                }
                                shadeRowSpan = count;
                              }
                            }

                            let renderStockGroupCell = renderShadeGroupCell;
                            let stockRowSpan = shadeRowSpan;

                            const selectedPlain = (item.plainBottle || item.bottleName || '').trim();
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
                              const matchedCb = (cBottleInfo?.companyBottles || []).find(cb =>
                                (cb.plainBottleName || cb.name || '').trim().toLowerCase() === selectedPlain.toLowerCase()
                              );
                              if (matchedCb) {
                                if (Array.isArray(matchedCb.connectedBottleNames)) {
                                  matchedCb.connectedBottleNames.forEach(cn => groupedBottleNames.add(cn.trim().toUpperCase()));
                                }
                                if (matchedCb.connectedTo) {
                                  groupedBottleNames.add(matchedCb.connectedTo.trim().toUpperCase());
                                }
                              }
                            }

                            const matchingSpecs = selectedPlain
                              ? companySpecs.filter(bs => groupedBottleNames.has((bs.bottleName || '').trim().toUpperCase()) && (bs.brandId?._id || bs.brandId)?.toString() === block.brandId?.toString())
                              : companySpecs.filter(bs => (bs.brandId?._id || bs.brandId)?.toString() === block.brandId?.toString());
                            const matchingSpecIds = matchingSpecs.map(bs => bs._id);
                            const variantSelectionKey = getExpandedVariantSelectionKey(block.companyId, block.brandId, selectedPlain);
                            const expandedVariants = connectedVariantsBySelection[variantSelectionKey];

                          const selectedSiblingVariants = block.items
                            .filter((r, i) => i !== itemIndex && (r.plainBottle || r.bottleName) === (item.plainBottle || item.bottleName))
                            .map(r => r.variantId?.[0])
                            .filter(Boolean);

                          const variantCandidates = Array.isArray(expandedVariants)
                            ? expandedVariants
                            : (variants || []).filter(v => matchingSpecIds.includes(v.bottleSpecId?._id || v.bottleSpecId));
                          const seenVariantIds = new Set();
                          const rowVariantOptions = variantCandidates
                            .filter(v => v.variantName && !selectedSiblingVariants.includes(String(v._id)))
                            .reduce((options, variant) => {
                              const variantId = String(variant._id);
                              if (seenVariantIds.has(variantId)) return options;
                              seenVariantIds.add(variantId);
                              const groupOrder = Number(variant.bottleGroupOrder) || 0;
                              options.push({
                                value: variantId,
                                label: variant.variantName.trim(),
                                bottleName: String(variant.connectedBottleName || variant.bottleSpecId?.bottleName || '').trim(),
                                isConnectedBottle: Array.isArray(expandedVariants) && groupOrder > 0,
                                groupOrder,
                                variant
                              });
                              return options;
                            }, [])
                            .sort((a, b) => a.groupOrder - b.groupOrder || a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));

                          return (
                            <tr key={itemIndex}>
                              <td className="text-center text-muted">{itemIndex + 1}</td>
                              {renderGroupCell && (
                              <td rowSpan={rowSpan} className="align-middle" style={{ backgroundColor: isGrouped ? '#f8f9fa' : 'inherit' }}>
                                {(() => {
                                  const currentPlainVal = item.plainBottle || item.bottleName;
                                  let availablePlainBottleOptions = blockPlainBottleOptions;

                                  // Start with brand-specific bottles
                                  const allOtherBottles = (plainBottleOptions || [])
                                    .filter(pb => !blockPlainBottleOptions.some(opt => normalizeRollOn(opt.value || opt.label) === normalizeRollOn(pb.value || pb.label)));

                                  // Combine: brand bottles + all other bottles so search works everywhere
                                  availablePlainBottleOptions = [...blockPlainBottleOptions, ...allOtherBottles].sort((a, b) => (a.label || '').localeCompare(b.label || '', undefined, { numeric: true, sensitivity: 'base' }));

                                  // Build variant-related bottles set (for use in filterOption)
                                  let bottleNamesForCurrentVariant = null;
                                  if (item.printingToBeDone) {
                                    const selectedVariantName = item.printingToBeDone;
                                    const allVariantsWithSameName = (variants || []).filter(v =>
                                      v.variantName && v.variantName.trim().toUpperCase() === selectedVariantName.trim().toUpperCase()
                                    );
                                    const bottleSpecIds = new Set(allVariantsWithSameName.map(v => (v.bottleSpecId?._id || v.bottleSpecId)?.toString()).filter(Boolean));
                                    bottleNamesForCurrentVariant = new Set((bottleSpecs || [])
                                      .filter(bs => bottleSpecIds.has(bs._id?.toString()))
                                      .map(bs => normalizeRollOn(bs.bottleName))
                                      .filter(Boolean)
                                    );
                                  }

                                  if (currentPlainVal && !availablePlainBottleOptions.some(o => o.value === currentPlainVal)) {
                                    availablePlainBottleOptions = [{ value: currentPlainVal, label: currentPlainVal }, ...availablePlainBottleOptions].sort((a, b) => (a.label || '').localeCompare(b.label || '', undefined, { numeric: true, sensitivity: 'base' }));
                                  }

                                  return (
                                    <CreatableSelect
                                      options={availablePlainBottleOptions}
                                      value={availablePlainBottleOptions.find(opt => opt.value === currentPlainVal) || (currentPlainVal ? { value: currentPlainVal, label: currentPlainVal } : null)}
                                      onChange={(selected) => {
                                        if (!selected) {
                                          handleItemChange(itemIndex, 'plainBottle', '');
                                        } else {
                                          // Get the bottle name from the selected option
                                          const selectedBottleName = selected.label;
                                          
                                          // Look up the actual BottlePerBox data
                                          const bottlePerBoxData = (bottlePerBoxes || []).find(b =>
                                            normalizeRollOn(b.plainBottleName || b.bottleName || '') === normalizeRollOn(selectedBottleName || '') ||
                                            (b.bottleNames || []).some(name => normalizeRollOn(name) === normalizeRollOn(selectedBottleName || ''))
                                          );

                                          const bottleNameSet = new Set([
                                            selectedBottleName,
                                            ...(bottlePerBoxData?.bottleNames || [])
                                          ].map(normalizeRollOn).filter(Boolean));
                                          const hasBrandSpec = (bottleSpecs || []).some(spec =>
                                            (spec.brandId?._id || spec.brandId)?.toString() === (block.brandId?._id || block.brandId)?.toString() &&
                                            bottleNameSet.has(normalizeRollOn(spec.bottleName))
                                          );

                                          if (bottlePerBoxData && hasBrandSpec) {
                                            handleItemChange(itemIndex, 'plainBottle', selected?.value || '');
                                            
                                            // Auto-populate bottlePerBox if available
                                            if (bottlePerBoxData.bottlePerBox) {
                                              setBlock(prev => ({
                                                ...prev,
                                                items: prev.items.map((it, itIdx) =>
                                                  itIdx === itemIndex
                                                    ? { ...it, bottlePerBox: bottlePerBoxData.bottlePerBox }
                                                    : it
                                                )
                                              }));
                                            }
                                          } else {
                                            // Bottle does NOT exist in master - show modal to create it
                                            const compObj = companies.find(c => c._id === (block.companyId?._id || block.companyId));
                                            const brandObj = brands.find(b => b._id === (block.brandId?._id || block.brandId));
                                            setMissingPlainBottleData({
                                              bottleName: selectedBottleName,
                                              companyId: compObj?._id || block.companyId || '',
                                              brandId: brandObj?._id || block.brandId || '',
                                              companyName: compObj?.name || '',
                                              brandName: brandObj?.name || '',
                                              bottlePerBox: bottlePerBoxData?.bottlePerBox ?? '',
                                              printingTypeId: '',
                                              printingColorId: '',
                                              itemIndex: itemIndex,
                                              status: true
                                            });
                                            setShowMissingPlainBottleModal(true);
                                          }
                                        }
                                      }}
                                      onCreateOption={(inputValue) => {
                                        const compObj = companies.find(c => c._id === (block.companyId?._id || block.companyId));
                                        const brandObj = brands.find(b => b._id === (block.brandId?._id || block.brandId));
                                        setMissingPlainBottleData({
                                          bottleName: inputValue.trim(),
                                          companyId: compObj?._id || block.companyId || '',
                                          brandId: brandObj?._id || block.brandId || '',
                                          companyName: compObj?.name || '',
                                          brandName: brandObj?.name || '',
                                          bottlePerBox: '',
                                          printingTypeId: '',
                                          printingColorId: '',
                                          itemIndex: itemIndex,
                                          status: true
                                        });
                                        setShowMissingPlainBottleModal(true);
                                      }}
                                      placeholder={block.brandId ? "Select or type new Plain Bottle..." : "Select brand first..."}
                                      isDisabled={false}
                                      isClearable
                                      isSearchable
                                      closeMenuOnScroll={false}
                                      menuPosition="fixed"
                                      menuPlacement="auto"
                                      menuPortalTarget={document.body}
                                      styles={{
                                        menuPortal: base => ({ ...base, zIndex: 9999 }),
                                        control: base => ({
                                          ...base,
                                          borderColor: 'var(--bs-border-color-subtle, #dee2e6)',
                                          borderRadius: '0.375rem',
                                          minHeight: '31px',
                                          fontSize: '0.875rem'
                                        })
                                      }}
                                      filterOption={(option, rawInput) => {
                                        if (!rawInput) {
                                          // No search input - show ONLY brand-specific bottles
                                          const optionName = normalizeRollOn(option.value || option.label);
                                          return blockPlainBottleOptions.some(opt =>
                                            normalizeRollOn(opt.value || opt.label) === optionName
                                          );
                                        }
                                        const searchUpper = rawInput.trim().toUpperCase();
                                        const optionUpper = (option.label || '').toUpperCase();
                                        if (!optionUpper.includes(searchUpper)) {
                                          return false;
                                        }
                                        if (bottleNamesForCurrentVariant && bottleNamesForCurrentVariant.size > 0) {
                                          const optionName = normalizeRollOn(option.value || option.label);
                                          const matchedBottle = option.data?.bottlePerBoxData ||
                                            (bottlePerBoxes || []).find(b => [
                                              b.plainBottleName,
                                              b.bottleName,
                                              ...(b.bottleNames || [])
                                            ].some(name => normalizeRollOn(name) === optionName));
                                          const optionAliases = [
                                            option.value,
                                            option.label,
                                            matchedBottle?.plainBottleName,
                                            matchedBottle?.bottleName,
                                            ...(matchedBottle?.bottleNames || [])
                                          ];
                                          return optionAliases.some(name =>
                                            bottleNamesForCurrentVariant.has(normalizeRollOn(name))
                                          );
                                        }
                                        return true;
                                      }}
                                      formatCreateLabel={(inputValue) => `Create "${inputValue}"`}
                                    />
                                  );
                                })()}
                                {item.bottleNotInMaster && (
                                  <div className="small text-warning fw-semibold mt-1">
                                    <span title="Not in master">{item.bottleName || item.plainBottle} <span className="text-danger fw-bold">*</span></span> - not in master
                                  </div>
                                )}
                              </td>
                              )}
                              <td>
                                <div className="d-flex align-items-start gap-1">
                                  <div className="flex-grow-1" style={{ minWidth: 0 }}>
                                    <Select
                                      isMulti
                                      title={(item.variantMatchedBy === 'fuzzy' || item.variantMatchedByShade)
                                        ? `Matched to ${item.matchedVariantName || item.printingToBeDone} (typed: ${item.importedVariantName || item.printingToBeDone})`
                                        : undefined}
                                      options={rowVariantOptions}
                                      value={item.variantId?.length
                                        ? item.variantId.map(variantId => rowVariantOptions.find(option => option.value === String(variantId))).filter(Boolean)
                                        : (item.printingToBeDone ? [{
                                          value: `unresolved:${item._id || itemIndex}`,
                                          label: item.printingToBeDone,
                                          isUnresolved: true
                                        }] : [])}
                                      onChange={(selected) => handleItemChange(itemIndex, 'printingToBeDone', selected || [])}
                                      placeholder="Printing..."
                                      isClearable
                                      required={false}
                                      menuPortalTarget={document.body}
                                      formatOptionLabel={(option, { context }) => context === 'menu' ? (
                                        <span>
                                          {option.label}
                                          {option.isConnectedBottle && <small className="text-muted ms-1">{option.bottleName}</small>}
                                        </span>
                                      ) : option.label}
                                      styles={{
                                        menuPortal: base => ({ ...base, zIndex: 9999 }),
                                        valueContainer: base => ({ ...base, flexWrap: 'wrap', padding: '2px 4px' }),
                                        multiValue: base => ({ ...base, maxWidth: '100%' }),
                                        multiValueLabel: base => ({
                                          ...base,
                                          whiteSpace: 'normal',
                                          wordBreak: 'break-word',
                                          fontSize: '0.8rem',
                                          lineHeight: '1.2'
                                        })
                                      }}
                                    />
                                  </div>
                                  {!item.printingToBeDone && (
                                    <button
                                      type="button"
                                      onClick={() => handleAddVariantClick(item.bottleName, block.brandId, itemIndex, item.coatingShade, item.printingToBeDone)}
                                      className="btn btn-outline-primary px-2 shadow-none d-flex align-items-center justify-content-center gap-1"
                                      style={{ height: '38px', fontSize: '0.875rem' }}
                                      title="Add New Variant"
                                      disabled={!item.bottleName || !block.brandId}
                                    >
                                      <i className="bi bi-plus-lg" style={{ fontSize: '0.8rem' }}></i> Add
                                    </button>
                                  )}
                                </div>
                                {connectedVariantErrors[variantSelectionKey] && (
                                  <div className="small text-danger mt-1">{connectedVariantErrors[variantSelectionKey]}</div>
                                )}
                                {(item.variantNotInMaster || item.variantLinkedToDifferentBottle || item.variantWrongCompanyOrBrand || item.variantAmbiguous) && item.printingToBeDone && (
                                  <div className="small text-warning fw-semibold mt-1">
                                    <span title={item.variantWrongCompanyOrBrand ? "Variant belongs to another company or brand" : item.variantReason || (item.variantLinkedToDifferentBottle ? "Variant is in the master but not linked to this bottle" : item.variantAmbiguous ? "Variant name matches multiple master variants" : "Not in master")}>
                                      {item.printingToBeDone} <span className="text-danger fw-bold">*</span>
                                    </span> - {item.variantWrongCompanyOrBrand ? "wrong company or brand" : item.variantLinkedToDifferentBottle ? "not linked to this bottle" : item.variantAmbiguous ? "ambiguous master match" : "not in master"}
                                  </div>
                                )}
                                {item.bottleName && rowVariantOptions.length === 0 && (
                                  <div style={{ fontSize: '0.7rem' }} className="text-warning mt-1">
                                    <i className="bi bi-exclamation-triangle-fill me-1"></i>
                                    No variants. <button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleAddVariantClick(item.bottleName, block.brandId, itemIndex, item.coatingShade, item.printingToBeDone); }} className="text-decoration-underline text-warning fw-bold btn btn-link p-0 border-0 align-baseline" style={{ fontSize: 'inherit' }}>Add Variant</button>
                                  </div>
                                )}
                              </td>
                              {renderShadeGroupCell && (
                              <td rowSpan={shadeRowSpan} className="align-middle" style={{ backgroundColor: (isGrouped && shadeRowSpan > 1) ? '#f8f9fa' : 'inherit' }}>
                                {(() => {
                                  const isShrenoShade = (companyOptions.find(o => o.value === block.companyId)?.label || '').toLowerCase().includes('shreno');
                                  const shadeValue = isShrenoShade
                                    ? (Array.isArray(item.coatingShade) ? item.coatingShade : (item.coatingShade ? [item.coatingShade] : [])).map(s => ({ value: s, label: s }))
                                    : (item.coatingShade ? [{ value: item.coatingShade, label: item.coatingShade }] : []);

                                  return (
                                    <CreatableSelect
                                      isMulti={isShrenoShade}
                                      options={uniqueCoatingShades}
                                      value={isShrenoShade ? shadeValue : (shadeValue[0] || null)}
                                      onChange={(selected) => {
                                        if (isShrenoShade) {
                                          handleItemChange(itemIndex, 'coatingShade', selected ? selected.map(s => s.value) : []);
                                          return;
                                        }
                                        if (isGrouped && shadeRowSpan > 1) {
                                          const updatedBlock = { ...block };
                                          for (let i = itemIndex; i < itemIndex + shadeRowSpan; i++) {
                                            updatedBlock.items[i].coatingShade = selected ? selected.value : '';
                                          }
                                          setBlock(updatedBlock);
                                        }
                                        handleItemChange(itemIndex, 'coatingShade', selected?.value || '');
                                      }}
                                      placeholder={isShrenoShade ? 'Shades...' : 'Shade...'}
                                      isClearable
                                      required
                                      menuPortalTarget={document.body}
                                      styles={{ menuPortal: base => ({ ...base, zIndex: 9999 }) }}
                                      isValidNewOption={(inputValue, selectValue, selectOptions) => {
                                        if (!inputValue) return false;
                                        const lowerInput = inputValue.trim().toLowerCase();
                                        return !selectOptions.some(opt => opt.label.toLowerCase().includes(lowerInput));
                                      }}
                                      formatCreateLabel={(inputValue) => `Create "${inputValue.toUpperCase()}"`}
                                    />
                                  );
                                })()}
                              </td>
                              )}
                              <td className="align-middle">
                                <input
                                  type="text"
                                  className="form-control form-control-sm shadow-none text-center"
                                  value={item.textColor}
                                  onChange={(e) => handleItemChange(itemIndex, 'textColor', e.target.value)}
                                  placeholder="Text Color..."
                                   list="editPrintingPlanTextColorList"
                                 />
                              </td>
                              {renderStockGroupCell && (
                              <td
                                rowSpan={stockRowSpan}
                                className="align-middle"
                                style={{ backgroundColor: stockRowSpan > 1 ? '#f8f9fa' : undefined }}
                              >
                                {(() => {
                                  const isPlain = (item.coatingShade || '').trim().toUpperCase() === 'PLAIN';
                                  if (item.stockError) {
                                    return <div className="text-danger small fw-semibold text-center" title={item.stockErrorMessage || 'Stock unavailable'}>Stock unavailable</div>;
                                  }
                                  let displayStock = isPlain ? item.plainBottleStock : (item.coatedStockAvailable !== undefined ? item.coatedStockAvailable : 0);
                                  if (isPlain && item?.lines && item.lines.length > 0) {
                                    const activePrintLineKeys = getActivePrintingLineKeys(item, block.companyId);
                                    const checkedLines = item.lines.filter(l => activePrintLineKeys.includes(l.key));
                                    displayStock = checkedLines.reduce((sum, l) => sum + getLineStockDisplay(l), 0);
                                  } else if (isPlain && item?.sources && item.sources.length > 0) {
                                    const selectedSources = (item.stockSources || (block.companyId ? [block.companyId] : [])).map(id => (id?._id || id)?.toString());
                                    const checkedSources = item.sources.filter(s => selectedSources.includes((s.companyId?._id || s.companyId)?.toString()));
                                    if (checkedSources.length > 0) {
                                      displayStock = checkedSources.reduce((sum, s) => sum + (Number(s.available) || 0), 0);
                                    }
                                  } else if (!isPlain) {
                                    displayStock = item.coatedStockAvailable !== undefined ? item.coatedStockAvailable : 0;
                                  }
                                  if (item.isExcelImported) {
                                    const importedValue = (item.importedStock !== '' && item.importedStock !== null && item.importedStock !== undefined)
                                      ? Number(item.importedStock)
                                      : 0;
                                    const producedValue = Number(item.producedQty) || 0;
                                    const rejectedValue = Number(item.readyRejectionQty) || 0;
                                    const balanceValue = Math.max(0, importedValue - producedValue - rejectedValue);
                                    if (!isPlain && canEditColoredStock && item._id) {
                                      const editedStock = item.importedStock !== '' && item.importedStock !== null && item.importedStock !== undefined
                                        ? Math.max(0, Number(item.importedStock) - producedValue - rejectedValue)
                                        : displayStock;
                                      return (
                                        <input
                                          type="number"
                                          min="0"
                                          step="1"
                                          className="form-control form-control-sm shadow-none text-center"
                                          value={editedStock}
                                          onChange={event => updateColoredStockDraft(itemIndex, event.target.value, true)}
                                          onBlur={event => handleColoredStockBlur(item, event.currentTarget.value, true)}
                                          title="Edit total colored stock; available stock is reduced by printed and rejected quantities."
                                        />
                                      );
                                    }
                                    return <input type="number" className="form-control form-control-sm shadow-none text-center" value={balanceValue} readOnly />;
                                  }
                                  if (!isPlain && canEditColoredStock && item._id) {
                                    const producedValue = Number(item.producedQty) || 0;
                                    const rejectedValue = Number(item.readyRejectionQty) || 0;
                                    const editedStock = item.importedStock !== '' && item.importedStock !== null && item.importedStock !== undefined
                                      ? Math.max(0, Number(item.importedStock) - producedValue - rejectedValue)
                                      : displayStock;
                                    return (
                                      <input
                                        type="number"
                                        min="0"
                                        step="1"
                                        className="form-control form-control-sm shadow-none text-center"
                                        value={editedStock}
                                        onChange={event => updateColoredStockDraft(itemIndex, event.target.value, true)}
                                        onBlur={event => handleColoredStockBlur(item, event.currentTarget.value, true)}
                                        title="Edit total colored stock; available stock is reduced by printed and rejected quantities."
                                      />
                                    );
                                  }
                                  return <input type="number" className="form-control form-control-sm shadow-none text-center" value={displayStock} readOnly />;
                                })()}
                                {((item.coatingShade || '').trim().toUpperCase() === 'PLAIN' || (item.lines && item.lines.length >= 2)) && (() => {
                                  const hasBottle = Boolean(item.bottleName);
                                  if (!hasBottle) return null;
                                  if (!Array.isArray(item?.lines) || item.lines.length < 2) return null;
                                  const sameCompanyRows = block.items || [];

                                  const selectedSources = item.stockSources || (block.companyId ? [block.companyId] : []);
                                  const ownComp = (companies || []).find(c => (c._id?.toString() || c.toString()) === (block.companyId?._id || block.companyId)?.toString());
                                  const incomingSources = [
                                    ...(item.eligibleSuppliers || []),
                                    ...(item.eligibleIncomingCompanies || [])
                                  ].map(source => {
                                    const sourceId = (source.companyId?._id || source.companyId)?.toString();
                                    return (companies || []).find(c => (c._id || c).toString() === sourceId) || {
                                      _id: sourceId,
                                      name: source.companyName
                                    };
                                  });
                                  const activePrintLineKeys = getActivePrintingLineKeys(item, block.companyId);
                                            const checkedPrintCount = item?.lines && item.lines.length > 0
                                              ? item.lines.filter(l => activePrintLineKeys.includes(l.key)).length
                                              : selectedSources.length;
                                            const availableSources = Array.from(new Map(
                                    [ownComp, ...incomingSources]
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
                                          const dId = String(itemIndex);
                                          if (openDropdownId === dId) {
                                            setOpenDropdownId(null);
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
                                            setOpenDropdownId(dId);
                                          }
                                        }}
                                        aria-expanded={openDropdownId === String(itemIndex)}
                                        style={{ fontSize: '11px', whiteSpace: 'nowrap' }}
                                      >
                                        Stock from ({checkedPrintCount})
                                      </button>
                                      {openDropdownId === String(itemIndex) && createPortal(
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
                                                    {item?.lines && item.lines.length > 0 ? (
                                                      item.lines.map(line => {
                                                        const activeKeys = getActivePrintingLineKeys(item, block.companyId);
                                                        const isChecked = activeKeys.includes(line.key);
                                                        return (
                                                          <div className="form-check" key={line.key}>
                                                            <input
                                                              className="form-check-input"
                                                              type="checkbox"
                                                              id={`edit_print_line_${itemIndex}_${line.key}`}
                                                              checked={isChecked}
                                                              onChange={(e) => handleTogglePrintingLine(itemIndex, line.key, e.target.checked)}
                                                            />
                                                            <label className="form-check-label small" htmlFor={`edit_print_line_${itemIndex}_${line.key}`}>
                                                              {line.label}: <b>{getLineStockDisplay(line)}</b>
                                                            </label>
                                                          </div>
                                                        );
                                                      })
                                                    ) : (
                                                      availableSources.map(s => {
                                                        const sIdStr = (s._id || s).toString();
                                                        const isChecked = selectedSources.some(id => (id?._id || id)?.toString() === sIdStr);
                                                        const srcFound = (item.sources || []).find(src => (src.companyId?._id || src.companyId)?.toString() === sIdStr)
                                                          || (item.eligibleSuppliers || []).find(src => (src.companyId?._id || src.companyId)?.toString() === sIdStr)
                                                          || (item.eligibleIncomingCompanies || []).find(src => (src.companyId?._id || src.companyId)?.toString() === sIdStr);
                                                        const sAvail = srcFound?.available !== undefined
                                                          ? getLivePrintingSourceAvailability(item, sameCompanyRows, item, sIdStr, item.plainBottle || item.bottleName, bottlePerBoxes, block.companyId, false)
                                                          : (sIdStr === String(block.companyId?._id || block.companyId) ? (item.plainBottleStock || 0) : 0);
                                                        return (
                                                          <div className="form-check" key={sIdStr}>
                                                            <input
                                                              className="form-check-input"
                                                              type="checkbox"
                                                              id={`edit_print_src_${itemIndex}_${sIdStr}`}
                                                              checked={isChecked}
                                                              onChange={(e) => handleTogglePrintingSource(itemIndex, sIdStr, e.target.checked)}
                                                            />
                                                            <label className="form-check-label small" htmlFor={`edit_print_src_${itemIndex}_${sIdStr}`}>
                                                              {s.name}: <b>{sAvail}</b>
                                                            </label>
                                                          </div>
                                                        );
                                                      })
                                                    )}
                                        </div>,
                                        document.body
                                      )}
                                    </div>
                                  );
                                })()}
                              </td>
                              )}
                              <td>
                                <input type="number" className="form-control form-control-sm shadow-none text-center" value={item.orderQty} onChange={(e) => handleItemChange(itemIndex, 'orderQty', e.target.value)} min="1" required />
                              </td>
                              <td>
                                <input
                                  type="number"
                                  className="form-control form-control-sm shadow-none text-center"
                                  value={item.producedQty}
                                  onChange={(e) => handleItemChange(itemIndex, 'producedQty', e.target.value)}
                                  min="0"
                                />
                                {(item.coatingShade || '').trim().toUpperCase() === 'PLAIN' && (() => {
                                      const activeKeys = getActivePrintingLineKeys(item, block.companyId);
                                      let checkedLines = [];
                                      if (item?.lines && item.lines.length > 0) {
                                        checkedLines = item.lines.filter(l => activeKeys.includes(l.key));
                                      } else {
                                        const sList = item?.sources || [];
                                        const selectedSources = (item?.stockSources || [block.companyId]).map(s => (s?._id || s)?.toString());
                                        checkedLines = sList
                                          .filter(s => {
                                            const idStr = (s.companyId?._id || s.companyId)?.toString();
                                            return activeKeys.includes(idStr) || selectedSources.includes(idStr);
                                          })
                                          .map(s => {
                                            const sId = (s.companyId?._id || s.companyId)?.toString();
                                            const sName = s.companyName || 'Source';
                                            const bpb = Number(item?.boxQty) || null;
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

                                      const reqQty = Number(item.producedQty) || 0;
                                      const alloc = Array.isArray(item.stockAllocation) ? item.stockAllocation : [];
                                      const carriedAlloc = Array.isArray(item.carriedStockAllocation) ? item.carriedStockAllocation : [];
                                      const splits = Array.isArray(item.bottleSplits) ? item.bottleSplits : [];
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

                                      }
                                      const isUneditedImport = (Boolean(item.importedFromId) || Number(item.carriedProducedQty || item.carriedFromProducedQty || 0) > 0) && !item.isEditedAfterImport;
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
                                                    onChange={(e) => handlePrintingSplitChange(itemIndex, line.key, e.target.value)}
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
                              </td>
                              <td>
                                <input type="number" className={`form-control form-control-sm shadow-none text-center fw-bold ${Number(item.balanceToMake) > 0 ? 'text-danger' : 'text-success'}`} value={Number(item.balanceToMake ?? 0)} readOnly />
                              </td>
                              {renderGroupCell && (
                              <td rowSpan={rowSpan} className="align-middle" style={{ backgroundColor: isGrouped ? '#f8f9fa' : 'inherit' }}>
                                {(() => {
                                  const lines = item.bottlePerBoxLines || [];
                                  const isMultiBottle = (item.bottleBreakdown && item.bottleBreakdown.length > 1) || lines.length > 1;
                                  if (isMultiBottle) {
                                    return item.bottleBreakdown?.length > 0
                                      ? item.bottleBreakdown.map((line, lineIndex) => (
                                        <div key={lineIndex} className="mb-1 text-center">
                                          {line.bottlePerBox
                                            ? <>
                                              <div className="small fw-semibold">{line.bottlePerBox}</div>
                                              <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({line.bottleName})</div>
                                            </>
                                            : <div className="small text-danger">Missing Bottle Per Box master ({line.bottleName})</div>}
                                        </div>
                                      ))
                                      : lines.map((line, lineIndex) => (
                                        <div key={lineIndex} className="small text-nowrap fw-semibold text-center">{line}</div>
                                      ));
                                  }
                                  return (
                                    <div>
                                      <input
                                        type="number"
                                        className={`form-control form-control-sm shadow-none text-center ${!item.boxQty ? 'border-warning' : ''}`}
                                        value={item.boxQty ?? ''}
                                        onChange={(e) => handleItemChange(itemIndex, 'boxQty', e.target.value)}
                                        placeholder="Qty"
                                        min="1"
                                      />
                                      {!item.boxQty && (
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
                                <input
                                  type="number"
                                  className="form-control form-control-sm shadow-none text-center"
                                  value={item.noOfBoxes ?? ''}
                                  onChange={(e) => handleItemChange(itemIndex, 'noOfBoxes', e.target.value)}
                                  min="0"
                                />
                              </td>
                              <td>
                                {item.bottleBreakdown && (item.bottleBreakdown.length > 1 || item.bottleBreakdown.some(line => !line.bottlePerBox)) ? (
                                  item.bottleBreakdown.map((line, lineIndex) => (
                                    <div key={lineIndex} className="mb-1 text-center">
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
                                  ))
                                ) : (item.coatingShade || '').trim().toUpperCase() === 'PLAIN' ? (
                                  <>
                                    {item.readyBoxes ?? '—'}
                                    {item.showLooseQty && hasPositiveLooseQty(item.looseQty) && (
                                      <div className="small text-muted text-nowrap text-center">{formatLooseText(item.looseQty)}</div>
                                    )}
                                  </>
                                ) : item.readyBoxesLines && item.readyBoxesLines.length > 1 ? (
                                  <>
                                    <div className="fw-bold text-center">{item.readyBoxes}</div>
                                    {item.readyBoxesLines.map((line, idx) => (
                                      <div key={idx} className="small text-muted text-nowrap text-center">{line}</div>
                                    ))}
                                  </>
                                ) : (
                                  <>
                                    <input type="number" className="form-control form-control-sm shadow-none text-center" value={item.readyBoxes} onChange={(e) => handleItemChange(itemIndex, 'readyBoxes', e.target.value)} min="0" />
                                    {Number(item.boxQty) > 0 && (() => {
                                      const calcLoose = Math.max(0, (Number(item.producedQty) || 0) - ((Number(item.readyBoxes) || 0) * Number(item.boxQty)));
                                      return hasPositiveLooseQty(calcLoose) ? (
                                        <div className="small text-muted text-nowrap mt-1 text-center">{formatLooseText(calcLoose)}</div>
                                      ) : null;
                                    })()}
                                  </>
                                )}
                              </td>
                              <td className="text-center align-middle">
                                {(() => {
                                  if (!item.hasChallan && (item.soldQty === null || item.soldQty === undefined || Number(item.soldQty) <= 0)) {
                                    return <span className="text-muted">-</span>;
                                  }
                                  if (Array.isArray(item.pendingBreakdown) && item.pendingBreakdown.length > 0) {
                                    return item.pendingBreakdown.map((b, bIdx) => (
                                      <div key={bIdx} className="mb-1">
                                        <div className="small fw-semibold">{b.boxes}</div>
                                        {hasPositiveLooseQty(b.loose) && <div className="small text-muted text-nowrap">{formatLooseText(b.loose)}</div>}
                                        {item.pendingBreakdown.length > 1 && <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({b.bottleName})</div>}
                                      </div>
                                    ));
                                  }
                                  const qty = Number(item.dispatchPendingQty ?? item.dispatchBalance) || 0;
                                  const bpb = Number(item.boxQty) || 0;
                                  const boxes = bpb > 0 ? Math.floor(qty / bpb) : qty;
                                  const loose = bpb > 0 ? qty % bpb : 0;
                                  return (
                                    <>
                                      <div className="small fw-semibold">{boxes}</div>
                                      {bpb > 0 && hasPositiveLooseQty(loose) && (
                                        <div className="small text-muted text-nowrap mt-1">{formatLooseText(loose)}</div>
                                      )}
                                    </>
                                  );
                                })()}
                              </td>
                              <td className="text-center align-middle">
                                {(() => {
                                  if (!item.hasChallan && (item.soldQty === null || item.soldQty === undefined || Number(item.soldQty) <= 0)) {
                                    return <span className="text-muted">-</span>;
                                  }
                                  if (Array.isArray(item.soldBreakdown) && item.soldBreakdown.length > 0) {
                                    return item.soldBreakdown.map((b, bIdx) => (
                                      <div key={bIdx} className="mb-1">
                                        <div className="small fw-semibold">{b.boxes}</div>
                                        {hasPositiveLooseQty(b.loose) && <div className="small text-muted text-nowrap">{formatLooseText(b.loose)}</div>}
                                        {item.soldBreakdown.length > 1 && <div className="small text-muted text-nowrap" style={{ fontSize: '0.65rem', lineHeight: 1.1 }}>({b.bottleName})</div>}
                                      </div>
                                    ));
                                  }
                                  const qty = Number(item.soldQty) || 0;
                                  const bpb = Number(item.boxQty) || 0;
                                  const boxes = bpb > 0 ? Math.floor(qty / bpb) : qty;
                                  const loose = bpb > 0 ? qty % bpb : 0;
                                  return (
                                    <>
                                      <div className="small fw-semibold">{boxes}</div>
                                      {bpb > 0 && hasPositiveLooseQty(loose) && (
                                        <div className="small text-muted text-nowrap mt-1">{formatLooseText(loose)}</div>
                                      )}
                                    </>
                                  );
                                })()}
                              </td>
                              {isShrenoCompany && getOrderedHeaders(block.selectedItemTypeOptions, sortedActiveItemTypes).map((headerName, hIdx) => (
                                <td key={`comp_td_${hIdx}`} className="text-center align-middle">
                                  <input
                                    type="number"
                                    className="form-control form-control-sm shadow-none text-center"
                                    value={item.components?.[headerName] ?? ''}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      const newBlock = { ...block };
                                      const currentItem = newBlock.items[itemIndex];
                                      currentItem.components = {
                                        ...(currentItem.components || {}),
                                        [headerName]: val
                                      };
                                      setBlock(newBlock);
                                    }}
                                    min="0"
                                    placeholder="0"
                                  />
                                </td>
                              ))}
                              <td>
                                <input type="text" className="form-control form-control-sm shadow-none" value={item.remarks} onChange={(e) => handleItemChange(itemIndex, 'remarks', e.target.value)} />
                              </td>
                              <td className="text-center">
                                <button
                                  type="button"
                                  className="btn btn-sm btn-light text-danger rounded-circle shadow-sm"
                                  onClick={() => removeItemRow(itemIndex)}
                                  disabled={block.items.length === 1}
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
                            const totalOrderQty = block.items.reduce((sum, item) => sum + (parseFloat(item.orderQty) || 0), 0);
                            const totalNoOfBoxes = block.items.reduce((sum, item) => sum + (parseFloat(item.noOfBoxes) || 0), 0);
                            const totalReadyBoxes = block.readyBoxesFooterTotal === undefined ? 0 : block.readyBoxesFooterTotal;
                            const totalDispatchBalance = block.items.reduce((sum, item) => {
                              if (item.soldQty !== null && item.soldQty !== undefined && Number(item.soldQty) > 0) {
                                return sum + (parseFloat(item.dispatchPendingQty ?? item.dispatchBalance) || 0);
                              }
                              return sum;
                            }, 0);
                            const totalSoldQty = block.items.reduce((sum, item) => {
                              if (item.soldQty !== null && item.soldQty !== undefined && Number(item.soldQty) > 0) {
                                return sum + (parseFloat(item.soldQty) || 0);
                              }
                              return sum;
                            }, 0);

                            return (
                              <tr>
                                <td></td>
                                <td></td>
                                <td></td>
                                <td></td>
                                <td></td>
                                <td className="text-center">{totalDisplayedStock}</td>
                                <td className="text-center">{totalOrderQty}</td>
                                <td></td>
                                <td></td>
                                <td></td>
                                <td className="text-center">{totalNoOfBoxes}</td>
                                <td className="text-center">{totalReadyBoxes === null ? '—' : totalReadyBoxes}</td>
                                <td className="text-center">{totalDispatchBalance}</td>
                                <td className="text-center">{totalSoldQty}</td>
                                {isShrenoCompany && getOrderedHeaders(block.selectedItemTypeOptions, sortedActiveItemTypes).map((headerName, hIdx) => (
                                  <td key={`comp_foot_${hIdx}`}></td>
                                ))}
                                <td></td>
                                <td></td>
                              </tr>
                            );
                          })()}
                        </tfoot>
                      </table>
                  </div>

                  <div className="d-flex justify-content-between">
                    <button type="button" className="btn btn-sm btn-outline-primary shadow-sm" onClick={addItemRow}>
                      <i className="bi bi-plus-lg me-1"></i> Add Entry Row
                    </button>
                  </div>
                </div>

                <div className="d-flex gap-2 mt-4 user-form-actions border-top pt-4">
                  <button type="submit" className="btn-accent px-5 py-3 flex-grow-1" disabled={loading}>
                    <i className="bi bi-check2-circle me-2" /> {loading ? 'Saving...' : 'Save All Plans'}
                  </button>
                  <button type="button" onClick={() => { dispatch(clearCurrentPlan()); navigate('/printing-plan'); }} className="btn-ghost px-5 py-3 text-decoration-none text-center">
                    Cancel
                  </button>
                </div>
                <datalist id="editPrintingPlanTextColorList">
                {sortedUniqueTextColors.map(color => (
                  <option key={color} value={color} />
                ))}
              </datalist>
            </form>
            </div>
          </div>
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
                          closeMenuOnScroll={false}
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
                          closeMenuOnScroll={false}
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
    </div>
    </>
  );
}