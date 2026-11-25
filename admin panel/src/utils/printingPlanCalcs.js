import API from '../services/api';

export const fetchPrintingPlanCalculations = async ({
  row,
  companyId,
  brandId,
  planDate,
  excludePlanIds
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
      stockLineKeys: (Array.isArray(row.selectedLineKeys) && row.selectedLineKeys.length > 0
        ? row.selectedLineKeys
        : (row.stockAllocation || []).map(allocation => {
          const allocationCompanyId = (allocation.companyId?._id || allocation.companyId)?.toString();
          const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString();
          return allocationCompanyId && bottleId ? `${allocationCompanyId}_${bottleId}` : '';
        }).filter(Boolean)).join(','),
      includeSelectedStock: true,
      orderQty: row.orderQty,
      readyQty: row.producedQty,
      boxQty: row.boxQty,
      excludePlanIds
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
      stockLineKeys: (Array.isArray(row.selectedLineKeys) && row.selectedLineKeys.length > 0
        ? row.selectedLineKeys
        : (row.stockAllocation || []).map(allocation => {
          const allocationCompanyId = (allocation.companyId?._id || allocation.companyId)?.toString();
          const bottleId = (allocation.bottleId?._id || allocation.bottleId)?.toString();
          return allocationCompanyId && bottleId ? `${allocationCompanyId}_${bottleId}` : '';
        }).filter(Boolean)
      ).join(',')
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
