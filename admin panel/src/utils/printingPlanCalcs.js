import API from '../services/api';

export const getPrintingStockLineKeys = row => (Array.isArray(row?.selectedLineKeys) && row.selectedLineKeys.length > 0
  ? row.selectedLineKeys
  : [
    ...(Array.isArray(row?.stockAllocation) && row.stockAllocation.length > 0
      ? row.stockAllocation
      : (Array.isArray(row?.stockAllocationInitial) ? row.stockAllocationInitial : [])),
    ...(Array.isArray(row?.carriedStockAllocation) ? row.carriedStockAllocation : [])
  ].map(allocation => {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString();
    return companyId && bottleId ? `${companyId}_${bottleId}` : '';
  }).filter(Boolean)).join(',');

export const buildPrintingStockAllocation = (lines, quantity) => {
  const selectedLines = Array.isArray(lines) ? lines : [];
  const requestedQty = Number(quantity) || 0;
  if (selectedLines.length === 0) return [];

  if (selectedLines.length === 1) {
    const line = selectedLines[0];
    return [{
      companyId: line.companyId,
      companyName: line.companyName,
      bottleId: line.bottleId,
      bottleName: line.bottleName,
      bottlePerBox: line.bottlePerBox,
      qty: requestedQty
    }];
  }

  let remaining = requestedQty;
  const allocations = [...selectedLines]
    .sort((a, b) => (a.isDefault ? -1 : (b.isDefault ? 1 : 0)))
    .map(line => {
      const qty = Math.min(remaining, Math.max(0, Number(line.available) || 0));
      remaining -= qty;
      return {
        companyId: line.companyId,
        companyName: line.companyName,
        bottleId: line.bottleId,
        bottleName: line.bottleName,
        bottlePerBox: line.bottlePerBox,
        qty
      };
    });

  if (remaining > 0) allocations[0].qty += remaining;
  return allocations;
};

export const getActivePrintingLineKeys = (item, blockCompanyId) => {
  const lines = item?.lines || [];
  const selectedLineKeys = Array.isArray(item?.selectedLineKeys) ? item.selectedLineKeys : [];
  if (selectedLineKeys.length > 0) {
    const validKeys = lines.length > 0
      ? selectedLineKeys.filter(key => lines.some(line => line.key === key))
      : selectedLineKeys;
    if (validKeys.length > 0) return Array.from(new Set(validKeys));
  }
  if (lines.length === 0) {
    return (item?.stockSources || (blockCompanyId ? [blockCompanyId] : []))
      .map(id => (id?._id || id)?.toString())
      .filter(Boolean);
  }

  const activeAllocations = Array.isArray(item?.stockAllocation) && item.stockAllocation.length > 0
    ? item.stockAllocation
    : (Array.isArray(item?.stockAllocationInitial) ? item.stockAllocationInitial : []);
  const allocations = [
    ...activeAllocations,
    ...(Array.isArray(item?.carriedStockAllocation) ? item.carriedStockAllocation : [])
  ];
  const bottleAllocations = allocations.filter(allocation => allocation.bottleId || allocation.bottleName);
  const matchesAllocation = (allocation, line) => {
    const companyId = (allocation.companyId?._id || allocation.companyId)?.toString();
    const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString();
    const bottleName = String(allocation.bottleName || '').trim().toLowerCase();
    if (companyId && line.companyId && companyId !== line.companyId) return false;
    if (bottleId) return bottleId === line.bottleId;
    if (bottleName) return bottleName === String(line.bottleName || '').trim().toLowerCase();
    return true;
  };
  if (bottleAllocations.length > 0) {
    const matched = lines.filter(line =>
      bottleAllocations.some(allocation => matchesAllocation(allocation, line))
    ).map(line => line.key);
    if (matched.length > 0) return Array.from(new Set(matched));
  }

  const hasCoatedQuantities = lines.some(line => Object.prototype.hasOwnProperty.call(line, 'coatedQty'));
  if (!hasCoatedQuantities) {
    const allocated = lines.filter(line =>
      allocations.some(allocation => matchesAllocation(allocation, line))
    ).map(line => line.key);
    if (allocated.length > 0) return Array.from(new Set(allocated));
  }

  const bottleSplits = (Array.isArray(item?.bottleSplits) ? item.bottleSplits : [])
    .filter(split => Number(split.qty) > 0 && (split.bottleId || split.bottleName));
  if (bottleSplits.length > 0) {
    const matched = lines.filter(line =>
      bottleSplits.some(split => matchesAllocation(split, line))
    ).map(line => line.key);
    if (matched.length > 0) return Array.from(new Set(matched));
  }

  const coatedLines = lines.filter(line => Number(line.coatedQty) > 0);
  if (coatedLines.length > 0) return coatedLines.map(line => line.key);

  const sourceIds = (item?.stockSources || (blockCompanyId ? [blockCompanyId] : []))
    .map(source => (source?._id || source)?.toString());
  const sourceLines = lines.filter(line =>
    sourceIds.includes(line.companyId) && (line.isDefault || !line.isConnected)
  ).map(line => line.key);
  if (sourceLines.length > 0) return sourceLines;

  const defaultKeys = lines.filter(line => line.isDefault).map(line => line.key);
  return defaultKeys.length > 0 ? defaultKeys : [lines[0].key];
};

export const fetchPrintingPlanCalculations = async ({
  row,
  companyId,
  brandId,
  planDate,
  excludePlanIds,
  planId
}) => {
  const response = await API.get('/printing-plan/stats/computed', {
    params: {
      bottleName: row.plainBottle || row.bottleName,
      brandId: brandId || undefined,
      coatingShade: row.coatingShade || '',
      printingToBeDone: row.printingToBeDone || row.printingVariant || '',
      companyId: (companyId?._id || companyId)?.toString(),
      planDate,
      stockSources: (row.stockSources || (companyId ? [companyId] : []))
        .map(source => (source?._id || source)?.toString()).join(','),
      stockLineKeys: getPrintingStockLineKeys(row),
      includeSelectedStock: true,
      orderQty: row.orderQty,
      readyQty: row.producedQty,
      boxQty: row.boxQty,
      excludePlanIds,
      planId
    }
  });
  if (!response.data?.success || !response.data.data) {
    throw new Error(response.data?.message || 'Printing calculations were not returned.');
  }
  return response.data.data;
};

const requestPrintingStockPoolSummary = async ({
  rows,
  companyId,
  brandId,
  planDate,
  excludePlanIds
}) => {
  const response = await API.post('/printing-plan/stats/stock-total', {
    companyId: (companyId?._id || companyId)?.toString(),
    brandId: (brandId?._id || brandId)?.toString(),
    planDate,
    excludePlanIds,
    rows: (rows || []).map(row => ({
      _id: row._id,
      draftKey: row.draftKey,
      sharedGroupId: row.sharedGroupId,
      plainBottle: row.plainBottle || row.plainBottleName || row.bottleName,
      bottleName: row.bottleName || row.plainBottle,
      brandId: (row.brandId?._id || row.brandId || brandId?._id || brandId)?.toString(),
      companyId: (row.companyId?._id || row.companyId || companyId?._id || companyId)?.toString(),
      planDate: row.planDate || planDate,
      coatingShade: row.coatingShade || '',
      printingToBeDone: row.printingToBeDone || row.printingVariant || '',
      orderQty: Number(row.orderQty) || 0,
      producedQty: Number(row.producedQty) || 0,
      readyRejectionQty: Number(row.readyRejectionQty !== undefined ? row.readyRejectionQty : row.rejectionQty) || 0,
      rejectionQty: Number(row.rejectionQty !== undefined ? row.rejectionQty : row.readyRejectionQty) || 0,
      qtyEntries: Array.isArray(row.qtyEntries) ? row.qtyEntries : [],
      stockSources: (Array.isArray(row.stockSources) ? row.stockSources : [])
        .map(source => (source?._id || source)?.toString()),
      stockAllocation: (Array.isArray(row.stockAllocation) ? row.stockAllocation : []).map(allocation => ({
        companyId: (allocation.companyId?._id || allocation.companyId)?.toString(),
        bottleId: (allocation.bottleId?._id || allocation.bottleId)?.toString(),
        bottleName: allocation.bottleName,
        qty: Number(allocation.qty) || 0
      })),
      stockLineKeys: getPrintingStockLineKeys(row)
    }))
  });
  if (!response.data?.success || !response.data.data) {
    throw new Error(response.data?.message || 'Printing stock totals were not returned.');
  }
  return response.data.data;
};

export const fetchPrintingStockPoolTotal = async (args) => {
  const data = await requestPrintingStockPoolSummary(args);
  return Number(data.totalStock) || 0;
};

export const fetchPrintingStockPoolWarnings = async (args) => {
  const data = await requestPrintingStockPoolSummary(args);
  return Array.isArray(data.warnings) ? data.warnings : [];
};
