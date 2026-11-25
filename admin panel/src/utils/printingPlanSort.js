import { derivePlainBottleName } from './derivePlainBottleName.js';

export function normalizeBottleName(name) {
  if (!name) return '';
  return String(name)
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .replace(/\bROLL\s+ON\b/g, 'ROLLON')
    .replace(/\bROLL-ON\b/g, 'ROLLON');
}

export function getCanonicalPlainBottle(plan) {
  if (!plan) return '';
  const raw = plan.plainBottle || plan.plainBottleName || derivePlainBottleName(plan.bottleName) || plan.bottleName || '';
  return normalizeBottleName(raw);
}

export function extractBottleSize(bottleName) {
  if (!bottleName) return Infinity;
  const unitMatch = String(bottleName).match(/(\d+(?:\.\d+)?)\s*(ML|OZ|GM|KG)/i);
  if (unitMatch) {
    let val = parseFloat(unitMatch[1]);
    const unit = unitMatch[2].toUpperCase();
    if (unit === 'OZ') val *= 29.5735;
    if (unit === 'KG') val *= 1000;
    return val;
  }
  const match = String(bottleName).match(/(\d+(?:\.\d+)?)/);
  if (match) {
    return parseFloat(match[1]);
  }
  return Infinity;
}

export function compareBottleNames(aName, bName) {
  const sizeA = extractBottleSize(aName);
  const sizeB = extractBottleSize(bName);

  if (sizeA !== sizeB) {
    return sizeA - sizeB;
  }

  return String(aName || '').localeCompare(String(bName || ''), undefined, { numeric: true, sensitivity: 'base' });
}

export function compareBrands(aBrand, bBrand) {
  if (!aBrand && !bBrand) return 0;
  if (!aBrand) return 1;
  if (!bBrand) return -1;

  const brandA = String(aBrand).toLowerCase();
  const brandB = String(bBrand).toLowerCase();
  if (brandA < brandB) return -1;
  if (brandA > brandB) return 1;
  return 0;
}

export function sortPrintingPlans(a, b) {
  const isShreno = (a.companyId?.name || a.companyName || a.company?.name || '')?.toUpperCase().includes('SHRENO');
  if (isShreno && a.excelRowNumber && b.excelRowNumber) {
      return a.excelRowNumber - b.excelRowNumber;
  }

  const companyA = (a.companyId?.name || a.companyName || a.company?.name || '').trim();
  const companyB = (b.companyId?.name || b.companyName || b.company?.name || '').trim();
  const companyCompare = companyA.localeCompare(companyB, undefined, { numeric: true, sensitivity: 'base' });
  if (companyCompare !== 0) return companyCompare;

  // 1. Plain Bottle (Group all variants belonging to the same plain bottle together)
  const bottleA = getCanonicalPlainBottle(a);
  const bottleB = getCanonicalPlainBottle(b);
  const bottleCompare = compareBottleNames(bottleA, bottleB);
  if (bottleCompare !== 0) return bottleCompare;

  if (isShreno) {
    const brandA = a.brandId?.name || a.brandName;
    const brandB = b.brandId?.name || b.brandName;
    const brandCompare = compareBrands(brandA, brandB);
    if (brandCompare !== 0) return brandCompare;

    const shadeA = String(a.coatingShade || '').toLowerCase();
    const shadeB = String(b.coatingShade || '').toLowerCase();
    if (shadeA < shadeB) return -1;
    if (shadeA > shadeB) return 1;

    const varA = String(a.printingToBeDone || '').toLowerCase();
    const varB = String(b.printingToBeDone || '').toLowerCase();
    if (varA < varB) return -1;
    if (varA > varB) return 1;

    const textA = String(a.textColor || '').toLowerCase();
    const textB = String(b.textColor || '').toLowerCase();
    if (textA < textB) return -1;
    if (textA > textB) return 1;

    return 0;
  }

  // 1.5. Source Group ID (keeps Excel merged groups strictly contiguous)
  if (a.sourceGroupId && b.sourceGroupId) {
      if (a.sourceGroupId < b.sourceGroupId) return -1;
      if (a.sourceGroupId > b.sourceGroupId) return 1;
  } else if (a.sourceGroupId) {
      return -1;
  } else if (b.sourceGroupId) {
      return 1;
  }

  // 2. Brand Name
  const brandA = a.brandId?.name || a.brandName;
  const brandB = b.brandId?.name || b.brandName;
  const brandCompare = compareBrands(brandA, brandB);
  if (brandCompare !== 0) return brandCompare;

  // 3. Import Group and Index / GroupId (strictly preserves same-group sequence as Lacquer Plan)
  const groupA = a.importGroupId || a.groupId || a.lacquerPlanId?.importGroupId || a.lacquerPlanId?.groupId ? String(a.importGroupId || a.groupId || a.lacquerPlanId?.importGroupId || a.lacquerPlanId?.groupId) : '';
  const groupB = b.importGroupId || b.groupId || b.lacquerPlanId?.importGroupId || b.lacquerPlanId?.groupId ? String(b.importGroupId || b.groupId || b.lacquerPlanId?.importGroupId || b.lacquerPlanId?.groupId) : '';
  if (groupA && groupB) {
    if (groupA === groupB) {
      const idxA = a.importGroupIndex ?? a.lacquerPlanId?.importGroupIndex ?? null;
      const idxB = b.importGroupIndex ?? b.lacquerPlanId?.importGroupIndex ?? null;
      if (idxA !== null && idxB !== null && Number(idxA) !== Number(idxB)) {
        return Number(idxA) - Number(idxB);
      }
    } else {
      const groupComp = groupA.localeCompare(groupB);
      if (groupComp !== 0) return groupComp;
    }
  } else if (groupA !== groupB) {
    return groupA ? -1 : 1;
  }

  // 4. Saved Row Sequence (rowOrder or rowSeq - matches Lacquer Plan row order)
  const getRowOrder = (p) => {
    if (p.lacquerPlanId && typeof p.lacquerPlanId === 'object' && p.lacquerPlanId.rowOrder !== undefined && p.lacquerPlanId.rowOrder !== null) {
      return Number(p.lacquerPlanId.rowOrder);
    }
    if (p.lacquerPlanId && typeof p.lacquerPlanId === 'object' && p.lacquerPlanId.rowSeq !== undefined && p.lacquerPlanId.rowSeq !== null) {
      return Number(p.lacquerPlanId.rowSeq);
    }
    if (p.rowOrder !== undefined && p.rowOrder !== null && Number(p.rowOrder) !== 1) {
      return Number(p.rowOrder);
    }
    if (p.rowSeq !== undefined && p.rowSeq !== null) {
      return Number(p.rowSeq);
    }
    if (p.rowOrder !== undefined && p.rowOrder !== null) {
      return Number(p.rowOrder);
    }
    return null;
  };

  const orderA = getRowOrder(a);
  const orderB = getRowOrder(b);
  if (orderA !== null && orderB !== null && orderA !== orderB) {
    return orderA - orderB;
  }
  if (orderA !== null && orderB === null) return -1;
  if (orderA === null && orderB !== null) return 1;

  // 5. Creation sequence tiebreaker (for rows imported/synced sequentially)
  const timeA = a.createdAt ? new Date(a.createdAt).getTime() : (a.lacquerPlanId?.createdAt ? new Date(a.lacquerPlanId.createdAt).getTime() : null);
  const timeB = b.createdAt ? new Date(b.createdAt).getTime() : (b.lacquerPlanId?.createdAt ? new Date(b.lacquerPlanId.createdAt).getTime() : null);
  if (timeA !== null && timeB !== null && timeA !== timeB) {
    return timeA - timeB;
  }

  // 6. Variant / Printing To Be Done
  const varA = String(a.printingToBeDone || a.printingVariant || a.variantName || '').toLowerCase();
  const varB = String(b.printingToBeDone || b.printingVariant || b.variantName || '').toLowerCase();
  if (varA < varB) return -1;
  if (varA > varB) return 1;

  // 7. Coating Shade (fallback when row order/sequence is absent or identical)
  const shadeA = String(a.coatingShade || '').toLowerCase();
  const shadeB = String(b.coatingShade || '').toLowerCase();
  if (shadeA < shadeB) return -1;
  if (shadeA > shadeB) return 1;

  // 8. Text Color
  const textA = String(a.textColor || '').toLowerCase();
  const textB = String(b.textColor || '').toLowerCase();
  if (textA < textB) return -1;
  if (textA > textB) return 1;

  // 9. Deterministic ID tiebreak
  return String(a._id || '').localeCompare(String(b._id || ''));
}
