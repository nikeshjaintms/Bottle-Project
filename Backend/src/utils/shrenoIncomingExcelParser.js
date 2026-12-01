const xlsx = require('xlsx');
const { matchBottleNameFromMaster } = require('./bottleMatching');

const STOCK_BLOCK_LABELS = new Set([
  'TOTAL DISPATCH', 'COATED', 'COATING OK', 'READY TO DISPATCH',
  'PENDING ORDER', 'PENDING ORDERS', 'SHAYONA USE', 'AROMA USE',
  'PLAIN BOTTLE AVL', 'PLAIN BOTTLE AVAILABLE',
  'PLAIN REJECTION/BROKEN', 'PROCESS REJECTION/BROKEN',
  'COATING REJECTION/BROKEN', 'PRINTING REJECTION/BROKEN', 'BOTTLE PROBLEM',
  'PLAIN JAR AVL', 'SAMPLE', 'SAMPLES', 'SAMPLS'
]);

const TOTAL_ROW_REGEX = /^(GRAND\s*|SUB\s*|NET\s*)?TOTAL$/i;
const VEHICLE_HEADER_REGEX = /^(?:vehicle|veh\.?|truck|lorry|gadi)\s*(?:no\.?|number|#)?$/i;
const VEHICLE_INLINE_REGEX = /^(?:vehicle|veh\.?|truck|lorry|gadi)\s*(?:no\.?|number|#)?\s*[:\-–=]\s*(.+)$/i;
const DISPATCH_SECTION_HEADER_REGEX = /^(?:dispatch\s*date|g\.?\s*pass(?:\s*no\.?)?|gate\s*pass|product\s*name)$/i;

const hasVal = (v) => v !== undefined && v !== null && String(v).trim() !== '';

const normText = (v) => String(v || '').trim().replace(/\s+/g, ' ');

const normalizeVehicleNo = (v) => {
  if (!hasVal(v)) return '';
  return String(v).trim().toUpperCase();
};

const extractLabelledVehicleNo = (sheet, endRowIdx, maxColIdx, getCellFn = getCellWithMerge) => {
  for (let r = 0; r <= endRowIdx; r++) {
    for (let c = 0; c <= maxColIdx; c++) {
      const txt = normText(getCellFn(sheet, r, c).value);
      if (!txt) continue;
      const inlineMatch = txt.match(VEHICLE_INLINE_REGEX);
      if (inlineMatch && inlineMatch[1]) {
        const val = normalizeVehicleNo(inlineMatch[1]);
        if (val && !/^(?:NA|NONE|NIL|-)$/i.test(val)) return val;
      }
      if (VEHICLE_HEADER_REGEX.test(txt.replace(/:$/, '')) && c + 1 <= maxColIdx) {
        const nextVal = normalizeVehicleNo(getCellFn(sheet, r, c + 1).value);
        if (nextVal && !/^(?:NA|NONE|NIL|-)$/i.test(nextVal)) return nextVal;
      }
    }
  }
  return '';
};

const normBottleExact = (v) => normText(v).toUpperCase();

const parseNumericStrict = (v) => {
  if (!hasVal(v)) return { provided: false, valid: true, value: null };
  if (typeof v === 'number') {
    return Number.isFinite(v)
      ? { provided: true, valid: true, value: v }
      : { provided: true, valid: false, value: null };
  }
  const cleaned = String(v).replace(/,/g, '').trim();
  if (!cleaned) return { provided: false, valid: true, value: null };
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    return { provided: true, valid: false, value: null };
  }
  const num = Number(cleaned);
  return Number.isFinite(num)
    ? { provided: true, valid: true, value: num }
    : { provided: true, valid: false, value: null };
};

/**
 * Resolve cell value at (r, c), consulting !merges if direct cell is blank.
 * Also reports whether (r, c) is a non-top-left continuation of a merge range.
 */
const getCellWithMerge = (sheet, r, c) => {
  if (!sheet || r < 0 || c < 0) return { value: undefined, isMergedContinuation: false };
  const directCell = sheet[xlsx.utils.encode_cell({ r, c })];
  const directVal = directCell ? directCell.v : undefined;
  if (hasVal(directVal)) {
    return { value: directVal, isMergedContinuation: false };
  }
  const merges = sheet['!merges'];
  if (Array.isArray(merges)) {
    for (const m of merges) {
      if (r >= m.s.r && r <= m.e.r && c >= m.s.c && c <= m.e.c) {
        const tlCell = sheet[xlsx.utils.encode_cell({ r: m.s.r, c: m.s.c })];
        const tlVal = tlCell ? tlCell.v : undefined;
        const isMergedContinuation = !(r === m.s.r && c === m.s.c);
        return { value: tlVal, isMergedContinuation };
      }
    }
  }
  return { value: directVal, isMergedContinuation: false };
};

/**
 * Detect SHRENO 10-col Incoming header layout inside columns A..J (0..9) across rows 1..5.
 */
const detectShrenoIncomingHeader = (sheet, maxRow) => {
  const limitRow = Math.min(4, maxRow);
  const patterns = {
    srNo: /^SR\.?\s*NO\.?$|^SR\.?$/i,
    poDate: /^PO\s*DATE$/i,
    poNo: /^PO\s*NO$/i,
    poOrderQty: /^PO\s*ORDER\s*QTY$/i,
    description: /^DESCRIPTION$/i,
    date: /^DATE$/i,
    challanNo: /^CHALLAN\s*NO$/i,
    noOfBox: /^NO\s*OF\s*BOX$|^BOX$/i,
    qty: /^QTY$/i,
    incomingQty: /^INCOMING\s*QTY$|^TOTAL\s*QTY$/i,
    vehicleNo: VEHICLE_HEADER_REGEX
  };

  for (let r = 0; r <= limitRow; r++) {
    const colMap = {};
    let hits = 0;
    let incomingMaxCol = 9;
    for (let c = 0; c <= 12; c++) {
      const txt = normText(getCellWithMerge(sheet, r, c).value).toUpperCase();
      if (!txt) continue;
      if (c >= 8 && DISPATCH_SECTION_HEADER_REGEX.test(txt)) {
        incomingMaxCol = c - 1;
        break;
      }
      if (c > 9 && !VEHICLE_HEADER_REGEX.test(txt)) continue;
      for (const [key, rx] of Object.entries(patterns)) {
        if (colMap[key] === undefined && rx.test(txt)) {
          colMap[key] = c;
          if (key !== 'vehicleNo') hits++;
          if (c > incomingMaxCol) incomingMaxCol = c;
          break;
        }
      }
    }
    const isShrenoHeader = colMap.poNo !== undefined && colMap.incomingQty !== undefined && hits >= 6;
    if (isShrenoHeader) {
      return {
        isShrenoHeader: true,
        headerRowIndex: r,
        incomingMaxCol,
        colMap: {
          srNo: colMap.srNo ?? 0,
          poDate: colMap.poDate ?? 1,
          poNo: colMap.poNo ?? 2,
          poOrderQty: colMap.poOrderQty ?? 3,
          description: colMap.description ?? 4,
          date: colMap.date ?? 5,
          challanNo: colMap.challanNo ?? 6,
          noOfBox: colMap.noOfBox ?? 7,
          qty: colMap.qty ?? 8,
          incomingQty: colMap.incomingQty ?? 9,
          vehicleNo: colMap.vehicleNo ?? -1
        }
      };
    }
  }
  return { isShrenoHeader: false, headerRowIndex: -1, incomingMaxCol: 9, colMap: null };
};

/**
 * Match bottle name strictly by exact trimmed, case-insensitive, collapsed-space comparison (no fuzzy).
 */
/**
 * Match bottle name strictly by exact trimmed, case-insensitive, collapsed-space comparison.
 */
const findExactMasterBottle = (text, exactBottles) => {
  const target = normBottleExact(text);
  if (!target || !Array.isArray(exactBottles)) return null;
  for (const b of exactBottles) {
    if (normBottleExact(b.plainBottleName) === target) return b;
    if (normBottleExact(b.bottleName) === target) return b;
    if (Array.isArray(b.rawBottleNames) && b.rawBottleNames.some(alias => normBottleExact(alias) === target)) {
      return b;
    }
  }
  return null;
};

/**
 * Strip leading zeros from integer numeric runs (e.g. "PSR-0198-0185" -> "PSR-198-185")
 * while keeping decimals like "1.55" or "0.5" intact.
 */
const stripLeadingZerosFromNumbers = (str) =>
  String(str || '').replace(/(^|[^0-9.])0+(\d+)/g, '$1$2');

/**
 * Match bottle name using the same multi-stage master matcher as TPP
 * (exact + alias -> alphanumeric strict -> word-prefix -> fuzzy >= 0.75),
 * trying primaryText first and falling back to sheetName if primaryText is unmatched.
 */
const matchShrenoBottleLikeTpp = (primaryText, sheetName, masterBottles) => {
  if (!Array.isArray(masterBottles) || masterBottles.length === 0) {
    return { bottle: null, method: 'NONE', ambiguous: false, matchNote: null, suggestedBottles: [], suggestion: null };
  }

  const tryMatch = (candidateText) => {
    const clean = normText(candidateText);
    if (!clean) return null;
    const res = matchBottleNameFromMaster(clean, masterBottles);
    if (res && !res.unmatched && res.bottleName && res.bottleName !== 'MISSING') {
      const bottle = res.matchedBottle || masterBottles.find(b => b.bottleName === res.bottleName) || findExactMasterBottle(res.bottleName, masterBottles);
      if (bottle) return { bottle, res };
    }
    return { bottle: null, res };
  };

  const tryMatchWithZeroFallback = (candidateText) => {
    const firstAttempt = tryMatch(candidateText);
    if (firstAttempt?.bottle || firstAttempt?.res?.ambiguous) {
      return firstAttempt;
    }
    const clean = normText(candidateText);
    const noZeros = stripLeadingZerosFromNumbers(clean);
    if (noZeros && noZeros !== clean) {
      const zeroAttempt = tryMatch(noZeros);
      if (zeroAttempt?.bottle || zeroAttempt?.res?.ambiguous) {
        return zeroAttempt;
      }
    }
    return firstAttempt;
  };

  const primaryAttempt = tryMatchWithZeroFallback(primaryText);
  if (primaryAttempt?.bottle) {
    return {
      bottle: primaryAttempt.bottle,
      method: primaryAttempt.res?.isFuzzy ? 'ROW_FUZZY_TPP' : 'ROW_MATCH_TPP',
      ambiguous: false,
      matchNote: primaryAttempt.res?.matchNote || null,
      suggestedBottles: [],
      suggestion: primaryAttempt.res?.suggestion || null
    };
  }
  if (primaryAttempt?.res?.ambiguous) {
    return {
      bottle: null,
      method: 'AMBIGUOUS',
      ambiguous: true,
      matchNote: null,
      suggestedBottles: primaryAttempt.res.suggestedBottles || [],
      suggestion: primaryAttempt.res.suggestion || null
    };
  }

  const sheetClean = normText(sheetName);
  if (sheetClean && normBottleExact(sheetClean) !== normBottleExact(primaryText)) {
    const sheetAttempt = tryMatchWithZeroFallback(sheetClean);
    if (sheetAttempt?.bottle) {
      return {
        bottle: sheetAttempt.bottle,
        method: sheetAttempt.res?.isFuzzy ? 'SHEET_FUZZY_TPP' : 'SHEET_FALLBACK_TPP',
        ambiguous: false,
        matchNote: sheetAttempt.res?.matchNote || null,
        suggestedBottles: [],
        suggestion: sheetAttempt.res?.suggestion || null
      };
    }
    if (sheetAttempt?.res?.ambiguous || sheetAttempt?.res?.suggestedBottles?.length > 0) {
      return {
        bottle: null,
        method: sheetAttempt?.res?.ambiguous ? 'AMBIGUOUS' : 'UNMATCHED',
        ambiguous: Boolean(sheetAttempt?.res?.ambiguous),
        matchNote: null,
        suggestedBottles: sheetAttempt.res.suggestedBottles,
        suggestion: sheetAttempt.res.suggestion || null
      };
    }

    // Fallback when sheet name encodes "<CODE>-<DESIGN>" without parentheses (e.g. "PSR-550-425-14OZ BABY BOY")
    const codePrefixMatch = sheetClean.match(/^([A-Z]{1,5}-?\d{2,4}-\d{2,4})(?:\s*-\s*|\s+)(.+)$/i);
    if (codePrefixMatch && codePrefixMatch[1]) {
      const prefixAttempt = tryMatchWithZeroFallback(codePrefixMatch[1]);
      if (prefixAttempt?.bottle) {
        return {
          bottle: prefixAttempt.bottle,
          method: prefixAttempt.res?.isFuzzy ? 'SHEET_FUZZY_TPP' : 'SHEET_FALLBACK_TPP',
          ambiguous: false,
          matchNote: prefixAttempt.res?.matchNote || null,
          suggestedBottles: [],
          suggestion: prefixAttempt.res?.suggestion || null
        };
      }
    }
  }

  return {
    bottle: null,
    method: 'UNMATCHED',
    ambiguous: false,
    matchNote: null,
    suggestedBottles: primaryAttempt?.res?.suggestedBottles || [],
    suggestion: primaryAttempt?.res?.suggestion || null
  };
};

/**
 * Parse one SHRENO Incoming worksheet (columns A..J only, header+1 up to TOTAL row).
 */
const parseShrenoWorksheet = ({
  sheet,
  sheetName,
  exactBottles,
  resolvedCompany,
  parseDate
}) => {
  const ref = sheet['!ref'];
  if (!ref) {
    return {
      incomingRecords: [],
      poOnlyRowsCount: 0,
      checksum: null
    };
  }

  const xlsxRange = xlsx.utils.decode_range(ref);
  const maxRow = xlsxRange.e.r;

  const detected = detectShrenoIncomingHeader(sheet, maxRow);
  const headerRowIndex = detected.headerRowIndex !== -1 ? detected.headerRowIndex : 1; // Row 2 default -> data starts row 3
  const colMap = detected.colMap || {
    srNo: 0, poDate: 1, poNo: 2, poOrderQty: 3, description: 4,
    date: 5, challanNo: 6, noOfBox: 7, qty: 8, incomingQty: 9, vehicleNo: -1
  };
  const incomingMaxCol = detected.incomingMaxCol ?? 9;
  const labelledVehicleNo = headerRowIndex > 0
    ? extractLabelledVehicleNo(sheet, headerRowIndex - 1, incomingMaxCol, getCellWithMerge)
    : '';
  const hasVehicleNoColumn = colMap.vehicleNo !== -1 || Boolean(labelledVehicleNo);

  // Locate TOTAL row inside columns A..J so we stop strictly before it (and ignore stock/dispatch/rejection blocks)
  let totalRowIndex = -1;
  for (let r = headerRowIndex + 1; r <= maxRow; r++) {
    for (let c = 0; c <= 9; c++) {
      const cellTxt = normText(getCellWithMerge(sheet, r, c).value).toUpperCase();
      if (cellTxt && TOTAL_ROW_REGEX.test(cellTxt)) {
        totalRowIndex = r;
        break;
      }
    }
    if (totalRowIndex !== -1) break;
  }

  const endRow = totalRowIndex !== -1 ? totalRowIndex - 1 : maxRow;

  const incomingRecords = [];
  let poOnlyRowsCount = 0;

  // Inheritance state across rows in this sheet
  const poMap = new Map();
  const countedPoOrderQtyByPoNo = new Set();
  const vehicleByChallan = new Map();
  let lastPo = { poDate: null, poNo: null, poOrderQty: null };
  let lastNonEmptyDescription = null;
  let lastVehicleNo = labelledVehicleNo || '';

  // Checksum accumulators
  let importedBoxTotal = 0;
  let importedIncomingQtyTotal = 0;
  let computedPoOrderQtyTotal = 0;

  for (let r = headerRowIndex + 1; r <= endRow; r++) {
    const srCell = getCellWithMerge(sheet, r, colMap.srNo);
    const poDateCell = getCellWithMerge(sheet, r, colMap.poDate);
    const poNoCell = getCellWithMerge(sheet, r, colMap.poNo);
    const poOrderQtyCell = getCellWithMerge(sheet, r, colMap.poOrderQty);
    const descCell = getCellWithMerge(sheet, r, colMap.description);
    const dateCell = getCellWithMerge(sheet, r, colMap.date);
    const challanCell = getCellWithMerge(sheet, r, colMap.challanNo);
    const boxCell = getCellWithMerge(sheet, r, colMap.noOfBox);
    const qtyCell = getCellWithMerge(sheet, r, colMap.qty);
    const incQtyCell = getCellWithMerge(sheet, r, colMap.incomingQty);
    const vehicleCell = colMap.vehicleNo !== -1 ? getCellWithMerge(sheet, r, colMap.vehicleNo) : { value: undefined };

    const rowCellsAtoJ = [
      srCell.value, poDateCell.value, poNoCell.value, poOrderQtyCell.value, descCell.value,
      dateCell.value, challanCell.value, boxCell.value, qtyCell.value, incQtyCell.value,
      ...(colMap.vehicleNo !== -1 ? [vehicleCell.value] : [])
    ];
    if (!rowCellsAtoJ.some(hasVal)) continue;

    // Ignore secondary stock-position / sub-header rows inside A..J if any appear before TOTAL
    const descClean = normText(descCell.value);
    const descUpper = descClean.toUpperCase();
    const isRepeatHeader = normText(srCell.value).toUpperCase().startsWith('SR') && descUpper === 'DESCRIPTION';
    if (isRepeatHeader) continue;
    if (STOCK_BLOCK_LABELS.has(descUpper) || rowCellsAtoJ.some(v => STOCK_BLOCK_LABELS.has(normText(v).toUpperCase()))) {
      continue;
    }

    const isOldStock = descUpper === 'OLD STOCK';
    const hasDeliveryValue =
      hasVal(dateCell.value) ||
      hasVal(challanCell.value) ||
      hasVal(boxCell.value) ||
      hasVal(qtyCell.value) ||
      hasVal(incQtyCell.value);

    // Track PO fields and count explicit PO order qty once per PO (unless distinct unmerged line qty on same merged PO)
    const rowPoNo = hasVal(poNoCell.value) ? normText(poNoCell.value) : null;
    const rowPoDate = hasVal(poDateCell.value) ? parseDate(poDateCell.value) : null;
    const poQtyParsed = parseNumericStrict(poOrderQtyCell.value);
    const rowPoOrderQty = poQtyParsed.provided && poQtyParsed.valid && poQtyParsed.value >= 0 ? poQtyParsed.value : null;

    if (!isOldStock) {
      if (hasVal(poOrderQtyCell.value) && !poOrderQtyCell.isMergedContinuation && rowPoOrderQty !== null) {
        if (!rowPoNo) {
          computedPoOrderQtyTotal += rowPoOrderQty;
        } else if (!countedPoOrderQtyByPoNo.has(rowPoNo)) {
          computedPoOrderQtyTotal += rowPoOrderQty;
          countedPoOrderQtyByPoNo.add(rowPoNo);
        } else {
          // Repeated PO NO on same sheet: only add if row explicitly has a new non-merged order qty (e.g. MIC EXPORT row 5)
          const prevPo = poMap.get(rowPoNo);
          if (prevPo && prevPo.poOrderQty !== null && rowPoOrderQty !== prevPo.poOrderQty) {
            computedPoOrderQtyTotal += rowPoOrderQty;
          }
        }
      }
    }

    let effPoDate = null;
    let effPoNo = null;
    let effPoOrderQty = null;

    if (!isOldStock) {
      if (rowPoNo) {
        const existingPo = poMap.get(rowPoNo);
        effPoNo = rowPoNo;
        effPoDate = rowPoDate || existingPo?.poDate || null;
        effPoOrderQty = rowPoOrderQty !== null ? rowPoOrderQty : (existingPo?.poOrderQty ?? null);

        if (!existingPo) {
          poMap.set(rowPoNo, { poDate: effPoDate, poNo: rowPoNo, poOrderQty: effPoOrderQty });
        } else {
          if (!existingPo.poDate && effPoDate) existingPo.poDate = effPoDate;
          if (existingPo.poOrderQty === null && effPoOrderQty !== null) existingPo.poOrderQty = effPoOrderQty;
        }
        lastPo = { poDate: effPoDate, poNo: effPoNo, poOrderQty: effPoOrderQty };
      } else if (hasVal(poDateCell.value) || hasVal(poOrderQtyCell.value)) {
        // Row starts a PO header group that omits PO NO (e.g. MIC EXPORT row 7)
        effPoNo = null;
        effPoDate = rowPoDate;
        effPoOrderQty = rowPoOrderQty;
        lastPo = { poDate: effPoDate, poNo: null, poOrderQty: effPoOrderQty };
      } else {
        // Pure continuation row: inherit from nearest PO header above
        effPoNo = lastPo.poNo;
        effPoDate = lastPo.poDate;
        effPoOrderQty = lastPo.poOrderQty;
      }
    }

    // Track last non-empty description above (excluding OLD STOCK) even on PO-only rows
    if (!isOldStock && descClean) {
      lastNonEmptyDescription = descClean;
    }

    // PO-only rows have PO info but no delivery values -> not an incoming entry
    if (!isOldStock && !hasDeliveryValue) {
      if (hasVal(poNoCell.value) || hasVal(poOrderQtyCell.value) || hasVal(poDateCell.value)) {
        poOnlyRowsCount++;
      }
      continue;
    }

    const record = {
      excelRowNumber: r + 1,
      isValid: true,
      errors: [],
      isContinuationRow: !hasVal(poNoCell.value) && !hasVal(poDateCell.value) && !hasVal(poOrderQtyCell.value) && !isOldStock,
      sourceFormat: 'SHRENO',
      recordType: 'INCOMING',
      isOpeningBalance: isOldStock,
      companyId: resolvedCompany?._id ? resolvedCompany._id.toString() : null,
      companyName: resolvedCompany?.name || 'SHRENO',
      sheetName,
      bottleResolutionMethod: isOldStock
        ? 'SHEET_NAME_OLD_STOCK'
        : (descClean ? 'ROW_DESCRIPTION_EXACT' : (lastNonEmptyDescription ? 'INHERITED_DESCRIPTION_EXACT' : 'SHEET_NAME_EXACT'))
    };

    if (isOldStock) {
      const incQtyParsed = parseNumericStrict(incQtyCell.value);
      record.poDate = null;
      record.poNo = null;
      record.poOrderQty = null;
      record.incomingDate = null;
      record.challanNo = 'OLD STOCK';
      record.noOfBox = 0;
      record.qty = 0;
      record.totalQty = incQtyParsed.valid && incQtyParsed.value !== null ? incQtyParsed.value : 0;

      const bottleText = normText(sheetName);
      const matchInfo = matchShrenoBottleLikeTpp(bottleText, sheetName, exactBottles);
      if (matchInfo.bottle) {
        record.bottleNameRaw = matchInfo.bottle.plainBottleName || matchInfo.bottle.bottleName || bottleText;
        record.bottleId = String(matchInfo.bottle._id);
        if (matchInfo.matchNote) {
          record.matchNote = matchInfo.matchNote;
        }
      } else {
        record.bottleNameRaw = bottleText || 'MISSING';
        record.bottleId = null;
        if (matchInfo.suggestedBottles?.length > 0) {
          record.suggestedBottles = matchInfo.suggestedBottles;
        }
        record.errors.push(matchInfo.ambiguous
          ? `Bottle "${record.bottleNameRaw}": ${matchInfo.suggestion}`
          : `Bottle "${record.bottleNameRaw}": bottle not found in master`);
      }

      importedIncomingQtyTotal += record.totalQty;
    } else {
      const incomingDateParsed = hasVal(dateCell.value) ? parseDate(dateCell.value) : null;
      const boxParsed = parseNumericStrict(boxCell.value);
      const qtyParsed = parseNumericStrict(qtyCell.value);
      const incQtyParsed = parseNumericStrict(incQtyCell.value);

      record.poDate = effPoDate;
      record.poNo = effPoNo;
      record.poOrderQty = effPoOrderQty;
      record.incomingDate = incomingDateParsed;
      record.challanNo = hasVal(challanCell.value) ? normText(challanCell.value) : null;
      if (hasVehicleNoColumn) {
        const directVeh = normalizeVehicleNo(vehicleCell.value);
        const chKey = record.challanNo ? record.challanNo.toUpperCase() : '';
        if (directVeh) {
          record.vehicleNo = directVeh;
          if (chKey) vehicleByChallan.set(chKey, directVeh);
          lastVehicleNo = directVeh;
        } else if (chKey && vehicleByChallan.has(chKey)) {
          record.vehicleNo = vehicleByChallan.get(chKey);
        } else if (record.isContinuationRow && !chKey && lastVehicleNo) {
          record.vehicleNo = lastVehicleNo;
        } else if (labelledVehicleNo) {
          record.vehicleNo = labelledVehicleNo;
        } else {
          record.vehicleNo = null;
        }
      } else {
        record.vehicleNo = null;
      }
      record.noOfBox = boxParsed.provided && boxParsed.valid ? boxParsed.value : 0;
      record.qty = qtyParsed.provided && qtyParsed.valid ? qtyParsed.value : 0;
      record.totalQty = incQtyParsed.provided && incQtyParsed.valid
        ? incQtyParsed.value
        : (record.noOfBox * record.qty);

      if (hasVal(poDateCell.value) && (!rowPoDate || isNaN(rowPoDate.getTime()))) {
        record.errors.push('INVALID PO DATE');
      }
      if (poQtyParsed.provided && (!poQtyParsed.valid || poQtyParsed.value < 0)) {
        record.errors.push('INVALID PO QUANTITY');
      }
      if (hasVal(dateCell.value) && (!incomingDateParsed || isNaN(incomingDateParsed.getTime()))) {
        record.errors.push('INVALID DATE');
      }
      if (boxParsed.provided && !boxParsed.valid) {
        record.errors.push('INVALID BOX');
      }
      if (qtyParsed.provided && !qtyParsed.valid) {
        record.errors.push('INVALID QTY');
      }
      if (incQtyParsed.provided && !incQtyParsed.valid) {
        record.errors.push('INVALID INCOMING QTY');
      }

      // Bottle name rule: row description -> nearest non-empty description above -> sheet name (matched like TPP)
      const effectiveBottleText = descClean || lastNonEmptyDescription || normText(sheetName);
      const matchInfo = matchShrenoBottleLikeTpp(effectiveBottleText, sheetName, exactBottles);
      if (matchInfo.bottle) {
        record.bottleNameRaw = matchInfo.bottle.plainBottleName || matchInfo.bottle.bottleName || effectiveBottleText;
        record.bottleId = String(matchInfo.bottle._id);
        record.bottleResolutionMethod = matchInfo.method;
        if (matchInfo.matchNote) {
          record.matchNote = matchInfo.matchNote;
        }
      } else {
        record.bottleNameRaw = effectiveBottleText || 'MISSING';
        record.bottleId = null;
        if (matchInfo.suggestedBottles?.length > 0) {
          record.suggestedBottles = matchInfo.suggestedBottles;
        }
        record.errors.push(matchInfo.ambiguous
          ? `Bottle "${record.bottleNameRaw}": ${matchInfo.suggestion}`
          : `Bottle "${record.bottleNameRaw}": bottle not found in master`);
      }

      importedBoxTotal += record.noOfBox;
      importedIncomingQtyTotal += record.totalQty;
    }

    record.isValid = record.errors.length === 0;
    incomingRecords.push(record);
  }

  let checksum = null;
  if (totalRowIndex !== -1) {
    const totD = parseNumericStrict(getCellWithMerge(sheet, totalRowIndex, colMap.poOrderQty).value);
    const totH = parseNumericStrict(getCellWithMerge(sheet, totalRowIndex, colMap.noOfBox).value);
    const totJ = parseNumericStrict(getCellWithMerge(sheet, totalRowIndex, colMap.incomingQty).value);

    const expectedPoOrderQty = totD.valid && totD.value !== null ? totD.value : 0;
    const expectedBox = totH.valid && totH.value !== null ? totH.value : 0;
    const expectedIncomingQty = totJ.valid && totJ.value !== null ? totJ.value : 0;

    const poOrderQtyMatch = computedPoOrderQtyTotal === expectedPoOrderQty;
    const boxMatch = importedBoxTotal === expectedBox;
    const incomingQtyMatch = importedIncomingQtyTotal === expectedIncomingQty;

    checksum = {
      totalRowNumber: totalRowIndex + 1,
      importedBoxTotal,
      expectedBox,
      boxMatch,
      importedIncomingQtyTotal,
      expectedIncomingQty,
      incomingQtyMatch,
      computedPoOrderQtyTotal,
      expectedPoOrderQty,
      poOrderQtyMatch,
      poOnlyRowsCount,
      warning: !poOrderQtyMatch
        ? `PO Order Qty total mismatch on sheet "${sheetName}": computed ${computedPoOrderQtyTotal} vs sheet TOTAL ${expectedPoOrderQty}`
        : null
    };
  }

  return {
    incomingRecords,
    poOnlyRowsCount,
    checksum,
    hasVehicleNoColumn
  };
};

module.exports = {
  getCellWithMerge,
  detectShrenoIncomingHeader,
  findExactMasterBottle,
  matchShrenoBottleLikeTpp,
  parseShrenoWorksheet,
  VEHICLE_HEADER_REGEX,
  VEHICLE_INLINE_REGEX,
  DISPATCH_SECTION_HEADER_REGEX,
  normalizeVehicleNo,
  extractLabelledVehicleNo
};
