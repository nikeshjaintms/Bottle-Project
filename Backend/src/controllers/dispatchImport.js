/**
 * General Dispatch Importer - Supports TPP and SHRENO layouts
 * 
 * Rules:
 * - The bottle name comes ONLY from the sheet name.
 * - Validate ONLY the sheet name against the Bottle master, with the same normalization as Incoming.
 * - The product name cell is stored as the product description and is NEVER validated against the master.
 * - If a sheet name is not in master: every row of that sheet is invalid with ONE grouped message per sheet:
 *     Sheet "<name>": bottle not found in master (N rows)
 * - Valid rows are ALWAYS imported, even when other rows or sheets are invalid.
 * - Multiset duplicates rule: row is existing only if a non-deleted record of same company has same bottle,
 *     dispatch date, gate pass (blank = blank), product text, box and qty.
 *     Count existing (N) and file rows (M) and insert M - N.
 * - Reconcile identity: valid rows = inserted + skipped duplicates + failed.
 */

const xlsx = require('xlsx');
const mongoose = require('mongoose');
const Company = require('../models/Company');
const BottlePerBox = require('../models/BottlePerBox');
const Brand = require('../models/Brand');
const BottleSpec = require('../models/Bottlespecs');
const Variant = require('../models/Variant');
const PrintingType = require('../models/PrintingType');
const Dispatch = require('../models/Dispatch');
const { matchBottleNameFromMaster, normalizeBottleForMatching } = require('../utils/bottleMatching');
const { computePlainBottleKeys, updatePlainBottleKeysAtomic, normalizeBottleName } = require('../utils/computePlainBottleKeys');
const { resolveCompanyFromFilename, resolveImportTargetCompany } = require('../utils/companyFromFilename');
const { getImportMasterBottles } = require('../utils/getImportMasterBottles');

/**
 * Split a dispatch PRODUCT NAME string into coating (shade), variant (print design),
 * and textColor / printType without losing any text.
 */
function splitDispatchProductName(rawProductName) {
  const raw = String(rawProductName || '').replace(/\s+/g, ' ').trim();
  if (!raw) {
    return {
      coating: '',
      variant: '',
      textColor: '',
      printTypeName: '',
      printingType: '',
      productText: ''
    };
  }

  if (/^plain\s*return$/i.test(raw)) {
    return {
      coating: 'PLAIN RETURN',
      variant: '',
      textColor: '',
      printTypeName: '',
      printingType: '',
      productText: raw
    };
  }

  const parts = raw.split('-').map(p => p.trim()).filter(Boolean);
  let coating = '';
  let variant = '';
  let textColor = '';

  if (parts.length <= 1) {
    coating = raw;
  } else if (parts.length === 2) {
    coating = parts[0];
    variant = parts[1];
  } else if (parts.length === 3) {
    coating = parts[0];
    variant = parts[1];
    textColor = parts[2];
  } else {
    const last = parts[parts.length - 1];
    const prev = parts[parts.length - 2];
    const isTrailingModifier = /^(WITH\s+(CAP|LID)|MIX\s*COLOR|\d+\s*PC(\s*GP)?|\d+\s*PASS)$/i.test(last);
    const prevIsPrint = /\b(FOIL|ORG|ORGANIC|DECAL|COLOR)\b/i.test(prev);

    coating = parts[0];
    if (isTrailingModifier && prevIsPrint) {
      variant = parts.slice(1, -2).join('-');
      textColor = parts.slice(-2).join('-');
    } else {
      variant = parts.slice(1, -1).join('-');
      textColor = last;
    }
  }

  let printTypeName = '';
  const printingType = textColor || '';
  if (textColor) {
    const hasFoil = /\bFOIL\b/i.test(textColor);
    const hasOrg = /\b(ORG|ORGANIC)\b/i.test(textColor);
    const hasDecal = /\bDECAL\b/i.test(textColor);
    if (hasFoil && hasOrg) printTypeName = 'FOIL AND  ORG';
    else if (hasFoil) printTypeName = 'FOIL';
    else if (hasOrg) printTypeName = 'ORGANIC';
    else if (hasDecal) printTypeName = 'DECAL';
  }

  return {
    coating,
    variant,
    textColor,
    printTypeName,
    printingType,
    productText: raw
  };
}

function getNumericCellVal(cell) {
  if (!cell) return null;
  if (typeof cell.v === 'number' && !isNaN(cell.v)) return cell.v;
  const raw = cell.w !== undefined ? cell.w : cell.v;
  if (raw === undefined || raw === null) return null;
  const s = String(raw).replace(/,/g, '').trim();
  if (!s) return null;
  const n = Number(s);
  return isNaN(n) ? null : n;
}

/**
 * Read the stock summary block as read-only informational metadata.
 */
function extractDispatchStockBlock(worksheet, startRow = 0, minCol = 0, maxCol = null) {
  const result = {
    totalIncoming: null,
    totalDispatch: null,
    coated: null,
    readyToDispatch: null,
    plainBottleAvailable: null,
    sample: null,
    processRejectionBroken: null,
    plainRejectionBroken: null,
    foundAny: false
  };
  if (!worksheet || !worksheet['!ref']) return result;

  const range = xlsx.utils.decode_range(worksheet['!ref']);
  const endR = range.e.r;
  const endC = maxCol !== null ? Math.min(maxCol, range.e.c) : range.e.c;

  for (let r = Math.max(0, startRow); r <= endR; r++) {
    for (let c = Math.max(0, minCol); c <= endC; c++) {
      const cell = worksheet[xlsx.utils.encode_cell({ r, c })];
      if (!cell) continue;
      const rawText = String(cell.w !== undefined ? cell.w : cell.v || '').trim().toUpperCase().replace(/\s+/g, ' ');
      if (!rawText) continue;

      let key = null;
      if (rawText === 'TOTAL INCOMING') key = 'totalIncoming';
      else if (rawText === 'TOTAL DISPATCH') key = 'totalDispatch';
      else if (rawText === 'COATED') key = 'coated';
      else if (rawText === 'READY TO DISPATCH') key = 'readyToDispatch';
      else if (rawText === 'PLAIN JAR AVL' || rawText === 'PLAIN BOTTLE AVL' || rawText === 'PLAIN BOTTLE AVAILABLE') key = 'plainBottleAvailable';
      else if (rawText === 'SAMPLE' || rawText === 'SAMPLS') key = 'sample';
      else if (rawText === 'PROCESS REJECTION/BROKEN' || rawText.includes('PROCESS REJECTION')) key = 'processRejectionBroken';
      else if (rawText === 'PLAIN REJECTION/BROKEN' || rawText === 'REJECTION/BROKEN' || rawText.includes('PLAIN REJECTION')) key = 'plainRejectionBroken';

      if (key && result[key] === null) {
        const valCell = worksheet[xlsx.utils.encode_cell({ r, c: c + 1 })];
        const parsed = getNumericCellVal(valCell);
        if (parsed !== null) {
          result[key] = parsed;
          result.foundAny = true;
        }
      }
    }
  }

  return result;
}

/**
 * Safely extract text from cell value
 */
const getCellText = (cellValue) => {
  if (cellValue == null) return '';
  if (typeof cellValue === 'object' && cellValue.richText) {
    return cellValue.richText.map(x => x.text).join('');
  }
  return String(cellValue).trim();
};

/**
 * Helper to get lowercase text for comparison
 */
const getLowText = (cellValue) => {
  return getCellText(cellValue).toLowerCase();
};

/**
 * Get value directly from worksheet by absolute address
 */
const getCell = (worksheet, r, c) => {
  const cellRef = xlsx.utils.encode_cell({ r, c });
  const cell = worksheet[cellRef];
  return cell ? cell.v : undefined;
};

/**
 * Look up cell, consulting real merged ranges (!merges) if cell has no direct value
 */
const getMergedCellValue = (worksheet, r, c) => {
  if (r === undefined || c === undefined || r === null || c === null || r < 0 || c < 0) return null;
  const directVal = getCell(worksheet, r, c);
  if (directVal !== undefined && directVal !== null && String(directVal).trim() !== '') {
    return directVal;
  }
  if (worksheet && worksheet['!merges'] && Array.isArray(worksheet['!merges'])) {
    for (const m of worksheet['!merges']) {
      if (r >= m.s.r && r <= m.e.r && c >= m.s.c && c <= m.e.c) {
        const tlVal = getCell(worksheet, m.s.r, m.s.c);
        if (tlVal !== undefined && tlVal !== null && String(tlVal).trim() !== '') {
          return tlVal;
        }
      }
    }
  }
  return directVal;
};

/**
 * Parse numeric value (handle commas, plus notation like "52+(67)", "500+(1*20)", "22(141)")
 */
const parseBoxAndLoose = (v) => {
  if (v === null || v === undefined) return { box: 0, loose: 0 };
  if (typeof v === 'number') return { box: isNaN(v) ? 0 : v, loose: 0 };
  const s = String(v).replace(/,/g, '').trim();
  if (!s) return { box: 0, loose: 0 };
  const direct = Number(s);
  if (!isNaN(direct)) return { box: direct, loose: 0 };

  const notationMatch = s.match(/^(\d+(?:\.\d+)?)\s*(?:\+\s*)?\(\s*(?:(\d+(?:\.\d+)?)\s*\*\s*)?(\d+(?:\.\d+)?)\s*\)$/);
  if (notationMatch) {
    const box = Number(notationMatch[1]) || 0;
    const mult = notationMatch[2] ? Number(notationMatch[2]) : 1;
    const looseVal = Number(notationMatch[3]) || 0;
    return { box, loose: mult * looseVal };
  }

  const leadingNum = s.match(/^(\d+(?:\.\d+)?)/);
  return { box: leadingNum ? (Number(leadingNum[1]) || 0) : 0, loose: 0 };
};

const parseNumber = (v) => {
  const s = String(v == null ? '' : v).replace(/,/g, '').trim();
  if (!s) return 0;
  const n = Number(s);
  if (!isNaN(n)) return n;
  return parseBoxAndLoose(s).box;
};

/**
 * Parse dates from various formats (Excel serial number, DD.MM.YY, DD/MM/YY, etc.)
 */
const parseDate = (value) => {
  if (!value) return null;
  if (typeof value === 'number') {
    const excelEpoch = new Date(1900, 0, 1);
    const date = new Date(excelEpoch.getTime() + (value - 1) * 24 * 60 * 60 * 1000);
    return isNaN(date.getTime()) ? null : date;
  }
  if (value instanceof Date) {
    return isNaN(value.getTime()) ? null : value;
  }
  
  const str = String(value).trim();
  if (!str) return null;
  
  const dotMatch = str.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
  if (dotMatch) {
    let day = parseInt(dotMatch[1]);
    let month = parseInt(dotMatch[2]);
    let year = parseInt(dotMatch[3]);
    if (year < 100) year = year < 50 ? year + 2000 : year + 1900;
    const date = new Date(year, month - 1, day);
    return isNaN(date.getTime()) ? null : date;
  }
  
  const slashMatch = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slashMatch) {
    let day = parseInt(slashMatch[1]);
    let month = parseInt(slashMatch[2]);
    let year = parseInt(slashMatch[3]);
    if (year < 100) year = year < 50 ? year + 2000 : year + 1900;
    const date = new Date(year, month - 1, day);
    return isNaN(date.getTime()) ? null : date;
  }
  
  const date = new Date(str);
  return isNaN(date.getTime()) ? null : date;
};

/**
 * Expand bottle master with aliases (e.g. "30 ML ZC GC (VICTOR)" -> "30 ML VICTOR", "30 ML ZC GC", "VICTOR")
 */
const expandBottleWithAliases = (bottle) => {
  if (!bottle) return bottle;
  const names = new Set(bottle.bottleNames || []);
  if (bottle.bottleName) names.add(bottle.bottleName);
  if (bottle.plainBottleName) names.add(bottle.plainBottleName);

  for (const name of Array.from(names)) {
    const parenMatch = name.match(/^(.*?)\s*\((.*?)\)\s*$/);
    if (parenMatch) {
      const beforeParen = parenMatch[1].trim(); // e.g. '30 ML ZC GC'
      const insideParen = parenMatch[2].trim(); // e.g. 'VICTOR'
      names.add(beforeParen);
      names.add(insideParen);

      const capMatch = beforeParen.match(/^(\d+(?:\.\d+)?\s*(?:ML|GM|L|KG))\b/i);
      if (capMatch) {
        names.add(`${capMatch[1]} ${insideParen}`);
      }
    }
  }
  return {
    ...bottle,
    bottleNames: Array.from(names)
  };
};

/**
 * Filter bottles by company to ensure bottles belonging to other companies are not matched
 */
const getCompanyFilteredBottles = async (companyId, allCompanies, rawBottles) => {
  const expandedBottles = rawBottles.map(expandBottleWithAliases);
  if (!companyId) return expandedBottles;

  const comp = allCompanies.find(c => String(c._id) === String(companyId));
  if (!comp) return expandedBottles;

  const companyBrands = await Brand.find({ companyId: comp._id, isDeleted: { $ne: true } }).select('_id').lean();
  const companyBrandIds = companyBrands.map(b => b._id);
  const companySpecs = await BottleSpec.find({ brandId: { $in: companyBrandIds }, isDeleted: { $ne: true } }).select('bottleName').lean();
  const companyBottleNames = new Set(companySpecs.map(s => (s.bottleName || '').trim()).filter(Boolean));

  const otherBrands = await Brand.find({ companyId: { $ne: comp._id }, isDeleted: { $ne: true } }).select('_id').lean();
  const otherBrandIds = otherBrands.map(b => b._id);
  const otherSpecs = await BottleSpec.find({ brandId: { $in: otherBrandIds }, isDeleted: { $ne: true } }).select('bottleName').lean();
  const otherBottleNames = new Set(otherSpecs.map(s => (s.bottleName || '').trim()).filter(Boolean));

  const otherCompanyNamesList = allCompanies
    .filter(c => String(c._id) !== String(comp._id))
    .map(c => c.name.trim())
    .filter(n => n.length >= 3 && !['THE', 'AND'].includes(n.toUpperCase()));

  return expandedBottles.filter(b => {
    const allNames = [b.bottleName, b.plainBottleName, ...(b.bottleNames || [])].filter(Boolean);

    const inThisCompany = allNames.some(n => companyBottleNames.has(n.trim()));
    if (inThisCompany) return true;

    const inOtherCompany = allNames.some(n => otherBottleNames.has(n.trim()));
    if (inOtherCompany) return false;

    const hasOtherCompanyName = otherCompanyNamesList.some(compName => 
      allNames.some(n => new RegExp(`\\b${compName}\\b`, 'i').test(n))
    );
    if (hasOtherCompanyName) return false;

    return true;
  });
};

/**
 * Parse dispatch sheet using absolute cell addresses
 * 
 * Bottle Resolution (same as Incoming):
 * 1. Check outer name: sheetName against bottle master.
 * 2. Check inner name: bottle name written in the sheet (e.g. Column D "bottle name" column).
 * 3. If either matches master, that bottle is used.
 */
const parseDispatchSheet = (worksheet, sheetName, bottles, rawBottles = null) => {
  const range = xlsx.utils.decode_range(worksheet['!ref'] || 'A1:A1');
  const maxRow = range.e.r;
  const maxCol = range.e.c;
  
  // Find marker: scan rows 0-9 for text containing "dispatch" (case-insensitive)
  let markerRow = -1;
  let markerCol = -1;
  
  for (let r = 0; r <= Math.min(9, maxRow); r++) {
    for (let c = 0; c <= maxCol; c++) {
      const text = getLowText(getCell(worksheet, r, c));
      if (text.includes('dispatch')) {
        // Reject headers and totals
        if (/^dispatch date|^dispatch qty|^dispatch detail|^total dispatch/.test(text)) {
          continue;
        }
        // Reject TOTAL DISPATCH in left columns (part of different block)
        if (text.includes('total dispatch') && c < 5) {
          continue;
        }
        markerRow = r;
        markerCol = c;
        break;
      }
    }
    if (markerRow >= 0) break;
  }
  
  if (markerRow < 0) {
    return {
      error: 'No section title containing "dispatch" found in rows 1-10',
      marker: null,
      records: []
    };
  }
  
  const markerCellRef = xlsx.utils.encode_cell({ r: markerRow, c: markerCol });
  const markerText = getLowText(getCell(worksheet, markerRow, markerCol));
  const isShrenoDispatch = markerText.includes('shreno');

  // Find header columns in the 2 rows below marker (supports both 1-row and 2-row merged headers like TPP)
  const columns = {};
  let headerRow = markerRow + 1;
  for (let r = markerRow + 1; r <= Math.min(markerRow + 2, maxRow); r++) {
    let rowCols = 0;
    for (let c = markerCol; c <= maxCol; c++) {
      const text = getLowText(getCell(worksheet, r, c));
      if (!text) continue;
      // Stop before REJECTION DETAIL / right-side unrelated blocks in Shreno
      if (isShrenoDispatch && columns.total !== undefined && c > columns.total) break;

      if (/dispatch date|^date$/.test(text) && columns.date === undefined) { columns.date = c; rowCols++; }
      else if (/pass|d\.?\s*c\.?\s*no|challan|gate/.test(text) && columns.gate === undefined) { columns.gate = c; rowCols++; }
      else if (/^product\s*name$|^product$|^description$|^item\s*name$/.test(text) && columns.productName === undefined) { columns.productName = c; rowCols++; }
      else if (/^coating/.test(text) && columns.coating === undefined) { columns.coating = c; rowCols++; }
      else if (/^printing/.test(text) && columns.printing === undefined) { columns.printing = c; rowCols++; }
      else if (/^foil$|^organic$/.test(text) && columns[text] === undefined) { columns[text] = c; rowCols++; }
      else if (/^box/.test(text) && columns.box === undefined) { columns.box = c; rowCols++; }
      else if (/^qty/.test(text) && columns.qty === undefined) { columns.qty = c; rowCols++; }
      else if (/^dispatch\s*qty$|^total$/.test(text) && columns.total === undefined) { columns.total = c; rowCols++; }
      else if (/^remark/.test(text) && columns.remarks === undefined) { columns.remarks = c; rowCols++; }
    }
    if (rowCols > 0) {
      headerRow = r;
    }
  }
  const usesProductNameCol = columns.productName !== undefined && columns.coating === undefined && columns.printing === undefined;
  
  // Date and (qty or total) are optional in header; if not found, columns remain undefined
  // and row values will default gracefully
  
  // DUAL BOTTLE DETECTION (OUTER → INNER FALLBACK, same as Incoming):
  // Step 1: Try to match the sheet name to a master bottle (Outer)
  let sheetBottleMatch = matchBottleNameFromMaster(sheetName, bottles);
  if ((sheetBottleMatch.unmatched || sheetBottleMatch.bottleName === 'MISSING') && Array.isArray(rawBottles)) {
    const rawMatch = matchBottleNameFromMaster(sheetName, rawBottles);
    if (!rawMatch.unmatched && rawMatch.bottleName && rawMatch.bottleName !== 'MISSING') {
      sheetBottleMatch = rawMatch;
    }
  }
  let sheetBottleId = sheetBottleMatch.bottleName;
  let sheetBottleResolutionMethod = 'OUTER';



  let isSheetBottleValid = Boolean(sheetBottleId && sheetBottleId !== 'MISSING');
  let matchedBottleName = isSheetBottleValid ? sheetBottleId : null;

  // Step 2: If outer (sheet name) didn't match, try inner (row text) fallback (same as Incoming)
  let distinctBottlesFound = new Set();
  let innerRowResults = [];

  if (!isSheetBottleValid) {

    let candidateCols = [];
    for (let r = 0; r <= Math.min(6, maxRow); r++) {
      for (let c = 0; c <= Math.min(10, maxCol); c++) {
        const text = getLowText(getCell(worksheet, r, c));
        if (text.includes('bottle') && (text.includes('name') || text.includes('desc') || text === 'bottle')) {
          if (!candidateCols.includes(c)) candidateCols.push(c);
        }
      }
    }
    // Also include default incoming bottle columns: index 3 (Col D) for TPP, index 4 (Col E) for SHRENO
    if (!candidateCols.includes(3)) candidateCols.push(3);
    if (!candidateCols.includes(4)) candidateCols.push(4);

    let innerAmbiguousMatch = null;
    for (let r = 0; r <= maxRow; r++) {
      for (const col of candidateCols) {
        const val = getCellText(getCell(worksheet, r, col));
        if (val && !/^old\s*stock$|^bottle|^total|^sr|^challan|^date/i.test(val.trim())) {
          const innerMatch = matchBottleNameFromMaster(val.trim(), bottles);
          const innerBottleId = innerMatch.bottleName;
          if (innerMatch.ambiguous && !innerAmbiguousMatch) {
            innerAmbiguousMatch = innerMatch;
          }
          if (innerBottleId && innerBottleId !== 'MISSING') {
            distinctBottlesFound.add(innerBottleId);
            innerRowResults.push({ row: r + 1, col, text: val.trim(), bottleId: innerBottleId, match: innerMatch });
          }
        }
      }
    }

    if (distinctBottlesFound.size === 1) {
      sheetBottleId = Array.from(distinctBottlesFound)[0];
      const winningInner = innerRowResults.find(ir => ir.bottleId === sheetBottleId);
      sheetBottleResolutionMethod = winningInner?.match?.isFuzzy ? 'INNER_FUZZY_SINGLE' : 'INNER_FALLBACK_SINGLE';
      matchedBottleName = sheetBottleId;
      sheetBottleMatch = winningInner?.match || { bottleName: sheetBottleId };
      isSheetBottleValid = true;
    } else if (distinctBottlesFound.size > 1) {
      const ambNames = Array.from(distinctBottlesFound);
      sheetBottleResolutionMethod = 'INNER_AMBIGUOUS';
      sheetBottleMatch = {
        bottleName: 'MISSING',
        unmatched: true,
        ambiguous: true,
        ambiguousCandidates: ambNames,
        suggestion: `bottle name is ambiguous: ${ambNames.join(', ')}`
      };
    } else if (innerAmbiguousMatch && !sheetBottleMatch?.ambiguous) {
      sheetBottleMatch = innerAmbiguousMatch;
    }
  } else {

  }
  
  // Parse data rows
  const records = [];
  let lastDate = '';
  let lastGate = '';
  let lastShade = '';
  let lastProductNameRaw = '';
  let endRow = null;
  const dataStartRow = headerRow + 1;
  const stockStopRegex = /^(total\s+incoming|total\s+dispatch|coated|ready\s+to\s+dispatch|plain\s+(jar|bottle)\s+avl|sample|sampls|process\s+rejection|plain\s+rejection|rejection\/broken)/i;

  for (let r = dataStartRow; r <= maxRow; r++) {
    // Check for end marker (TOTAL / GRAND TOTAL row in any column before/up to total)
    const totalRowRegex = /^(?:grand\s*|sub\s*|net\s*)?total(?:\s+dispatch)?$/i;
    let isTotalRow = false;
    for (let c = markerCol; c <= maxCol; c++) {
      if (c === columns.total) continue;
      const cellTxt = getLowText(getCell(worksheet, r, c));
      if (cellTxt && totalRowRegex.test(cellTxt)) {
        isTotalRow = true;
        break;
      }
    }
    if (isTotalRow) {
      endRow = r;
      break;
    }
    const prodColText = columns.productName !== undefined ? getLowText(getCell(worksheet, r, columns.productName)) : '';
    if ((isShrenoDispatch || usesProductNameCol) && prodColText && stockStopRegex.test(prodColText)) {
      break;
    }

    // Check if row has any data in the tracked columns
    let hasAnyData = false;
    for (const col of Object.values(columns)) {
      const val = getCellText(getMergedCellValue(worksheet, r, col));
      if (val) {
        hasAnyData = true;
        break;
      }
    }
    if (!hasAnyData) continue;

    // Extract values with real merges and fallback inheritance
    const dateCell = getMergedCellValue(worksheet, r, columns.date);
    const dateText = getCellText(dateCell);

    const gateCell = getMergedCellValue(worksheet, r, columns.gate);
    const gateText = getCellText(gateCell);

    const isNewGroup = (dateText && dateText !== lastDate) || (gateText && gateText !== lastGate);
    if (dateText) lastDate = dateText;
    if (gateText) lastGate = gateText;
    if (isNewGroup) lastProductNameRaw = '';

    if (isShrenoDispatch || usesProductNameCol) {
      const productNameRaw = columns.productName !== undefined
        ? getCellText(getMergedCellValue(worksheet, r, columns.productName))
        : '';
      if (productNameRaw) {
        lastProductNameRaw = productNameRaw;
      }
      const effectiveProductName = productNameRaw || (!isNewGroup ? lastProductNameRaw : '');
      const { box, loose } = parseBoxAndLoose(getMergedCellValue(worksheet, r, columns.box));
      const qty = parseNumber(getMergedCellValue(worksheet, r, columns.qty));
      const totalCell = getMergedCellValue(worksheet, r, columns.total);
      let total = parseNumber(totalCell);
      if (!total && box > 0 && qty > 0) total = box * qty + loose;
      const remarks = columns.remarks !== undefined ? getCellText(getMergedCellValue(worksheet, r, columns.remarks)) : '';

      // Require at least a product name or box/total
      if (!effectiveProductName && !box && !total) continue;

      const split = splitDispatchProductName(effectiveProductName);
      const isValid = isSheetBottleValid;
      const errors = isValid
        ? []
        : [sheetBottleMatch?.ambiguous
            ? `Sheet "${sheetName}": ${sheetBottleMatch.suggestion}`
            : `Sheet "${sheetName}": bottle not found in master`];

      records.push({
        excelRow: r + 1,
        rowNumber: r + 1,
        date: dateText || lastDate,
        gatePass: gateText || lastGate,
        bottleSheetName: sheetName,
        bottleNameRaw: matchedBottleName || sheetName,
        bottleId: matchedBottleName || 'MISSING',
        matchNote: sheetBottleMatch?.matchNote || null,
        shade: split.coating,
        variant: split.variant,
        printingType: split.printingType,
        printTypeName: split.printTypeName,
        textColor: split.textColor,
        foil: null,
        organic: null,
        productText: split.productText,
        box,
        qty,
        total,
        remarks: '',
        isValid,
        errors
      });
      continue;
    }

    const shadeCell = getMergedCellValue(worksheet, r, columns.coating);
    let shadeText = getCellText(shadeCell);
    if (!shadeText && !isNewGroup) {
      shadeText = lastShade;
    }
    if (shadeText) {
      lastShade = shadeText;
    } else if (isNewGroup) {
      lastShade = '';
    }

    const variant = getCellText(getMergedCellValue(worksheet, r, columns.printing));
    const foil = getCellText(getMergedCellValue(worksheet, r, columns.foil));
    const organic = getCellText(getMergedCellValue(worksheet, r, columns.organic));
    const box = parseNumber(getMergedCellValue(worksheet, r, columns.box));
    const qty = parseNumber(getMergedCellValue(worksheet, r, columns.qty));
    const total = parseNumber(getMergedCellValue(worksheet, r, columns.total));
    const remarks = columns.remarks !== undefined ? getCellText(getMergedCellValue(worksheet, r, columns.remarks)) : '';

    if (!variant && !total && !box && !shadeText && !gateText && !dateText && !remarks) continue;

    // Read foil detail sub-columns into Print Type & text color
    let textColor = '';
    let printTypeName = '';
    let printingType = '';

    if (foil && organic) {
      textColor = `${foil} / ${organic}`;
      printTypeName = 'FOIL AND  ORG';
      printingType = `${foil}/foil, ${organic}/organic`;
    } else if (organic) {
      textColor = organic;
      printTypeName = 'ORGANIC';
      printingType = `${organic}/organic`;
    } else if (foil) {
      textColor = foil;
      printTypeName = 'FOIL';
      printingType = `${foil}/foil`;
    }
    
    // Product text is stored purely as product description - never validated against master
    const productParts = [shadeText, variant, foil, organic].filter(Boolean);
    const productText = productParts.join(' ').trim() || shadeText || variant || '';
    
    // Row is valid if and only if the sheet bottle matched master
    const isValid = isSheetBottleValid;
    const errors = isValid
      ? []
      : [sheetBottleMatch?.ambiguous
          ? `Sheet "${sheetName}": ${sheetBottleMatch.suggestion}`
          : `Sheet "${sheetName}": bottle not found in master`];
    
    records.push({
      excelRow: r + 1,
      rowNumber: r + 1,
      date: dateText || lastDate,
      gatePass: gateText || lastGate,
      bottleSheetName: sheetName,
      bottleNameRaw: matchedBottleName || sheetName,
      bottleId: matchedBottleName || 'MISSING',
      matchNote: sheetBottleMatch?.matchNote || null,
      shade: shadeText,
      variant,
      printingType,
      printTypeName,
      textColor,
      foil: foil || null,
      organic: organic || null,
      productText,
      box,
      qty,
      total: total || (box * qty),
      remarks,
      isValid,
      errors
    });
  }

  // Group records into groups: sheetName + date + gatePass
  const groups = [];
  let currentGroup = null;
  for (const rec of records) {
    const groupKey = `${sheetName}__${rec.date}__${rec.gatePass}`;
    if (!currentGroup || currentGroup.groupKey !== groupKey) {
      currentGroup = {
        groupKey,
        bottleSheetName: sheetName,
        bottleName: matchedBottleName,
        date: rec.date,
        gatePass: rec.gatePass,
        shade: rec.shade,
        subtotalQty: 0,
        lines: [],
        isValid: true,
        hasInvalid: false
      };
      groups.push(currentGroup);
    }
    currentGroup.lines.push(rec);
    currentGroup.subtotalQty += Number(rec.total) || 0;
    if (!rec.isValid) {
      currentGroup.hasInvalid = true;
    }
  }
  for (const g of groups) {
    g.isValid = g.lines.some(l => l.isValid);
  }
  
  const sumTotal = records.reduce((a, x) => a + x.total, 0);
  const declaredTotal = endRow !== null ? parseNumber(getCell(worksheet, endRow, columns.total)) : null;

  let stockBlock = null;
  let totalDispatchDiffNote = null;
  if (isShrenoDispatch) {
    const colVals = Object.values(columns).filter(v => typeof v === 'number');
    const maxDispCol = colVals.length ? Math.max(...colVals) : maxCol;
    const stockStartRow = endRow !== null ? endRow + 1 : dataStartRow;
    const extracted = extractDispatchStockBlock(worksheet, stockStartRow, markerCol, maxDispCol + 1);
    if (extracted && extracted.foundAny) {
      stockBlock = extracted;
      if (extracted.totalDispatch !== null && extracted.totalDispatch !== sumTotal) {
        totalDispatchDiffNote = `Sheet TOTAL DISPATCH (${extracted.totalDispatch}) differs from imported dispatch sum (${sumTotal}).`;
      }
    }
  }
  
  return {
    error: null,
    marker: markerCellRef,
    markerRow,
    markerCol,
    columns,
    records,
    rejectionRows: [],
    groups,
    groupsCount: groups.length,
    endRow: endRow === null ? null : endRow + 1,
    sumTotal,
    declaredTotal,
    stockBlock,
    totalDispatchDiffNote,
    sheetBottleMatch,
    isSheetBottleValid,
    matchedBottleName,
    resolutionMethod: sheetBottleResolutionMethod
  };
};

/**
 * Isolated parser for PGPL Dispatch ("PGPL - dispatch" right-hand block M-W).
 * Never invoked for non-PGPL sheets.
 */
function parsePgplDispatchSheet(worksheet, sheetName, bottles, matchBottleFn) {
  if (!worksheet || !worksheet['!ref']) {
    return { error: 'Empty worksheet', records: [] };
  }

  const range = xlsx.utils.decode_range(worksheet['!ref']);
  const maxRow = range.e.r;
  const maxCol = range.e.c;

  let markerRow = -1;
  let markerCol = -1;
  for (let r = 0; r <= Math.min(9, maxRow); r++) {
    for (let c = 0; c <= maxCol; c++) {
      const text = getLowText(getCell(worksheet, r, c));
      if (text.includes('pgpl') && text.includes('dispatch')) {
        markerRow = r;
        markerCol = c;
        break;
      }
    }
    if (markerRow >= 0) break;
  }

  if (markerRow < 0) {
    let hasDispatchDateHeader = false;
    for (let r = 0; r <= Math.min(9, maxRow); r++) {
      for (let c = 0; c <= Math.min(5, maxCol); c++) {
        if (getLowText(getCell(worksheet, r, c)) === 'dispatch date') {
          hasDispatchDateHeader = true;
          break;
        }
      }
      if (hasDispatchDateHeader) break;
    }
    if (hasDispatchDateHeader) {
      return {
        error: 'Multi-bottle stacked layout (e.g. Sheet1 without "PGPL - dispatch" block) is not supported for single-bottle sheet import; please split each bottle into its own sheet.',
        marker: null,
        records: []
      };
    }
    return {
      error: 'No "PGPL - dispatch" section title found in rows 1-10',
      marker: null,
      records: []
    };
  }

  const columns = {};
  let headerRow = markerRow + 1;
  for (let r = markerRow + 1; r <= Math.min(markerRow + 2, maxRow); r++) {
    let foundOnRow = 0;
    for (let c = markerCol; c <= maxCol; c++) {
      const text = getLowText(getCell(worksheet, r, c));
      if (!text) continue;
      if (/^po\s*no$/.test(text) && columns.poNo === undefined) { columns.poNo = c; foundOnRow++; }
      else if (/^po\s*qty$/.test(text) && columns.poQty === undefined) { columns.poQty = c; foundOnRow++; }
      else if (/^challan\s*no$/.test(text) && columns.challanNo === undefined) { columns.challanNo = c; foundOnRow++; }
      else if (/^challan\s*qty$/.test(text) && columns.challanQty === undefined) { columns.challanQty = c; foundOnRow++; }
      else if (/^dispatch\s*date$|^date$/.test(text) && columns.date === undefined) { columns.date = c; foundOnRow++; }
      else if (/g\.?\s*pass|gate\s*pass|pass\s*no/.test(text) && columns.gate === undefined) { columns.gate = c; foundOnRow++; }
      else if (/^product\s*name$|^product$/.test(text) && columns.product === undefined) { columns.product = c; foundOnRow++; }
      else if (/^box$/.test(text) && columns.box === undefined) { columns.box = c; foundOnRow++; }
      else if (/^qty$/.test(text) && columns.qty === undefined) { columns.qty = c; foundOnRow++; }
      else if (/^total$/.test(text) && columns.total === undefined) { columns.total = c; foundOnRow++; }
      else if (/^remark/.test(text) && columns.remarks === undefined) { columns.remarks = c; foundOnRow++; }
    }
    if (foundOnRow >= 3) {
      headerRow = r;
      break;
    }
  }

  let sheetBottleMatch = matchBottleFn(sheetName, bottles);
  let matchedBottleName = (sheetBottleMatch.bottleName && sheetBottleMatch.bottleName !== 'MISSING') ? sheetBottleMatch.bottleName : null;
  let resolutionMethod = matchedBottleName ? (sheetBottleMatch.isFuzzy ? 'OUTER_FUZZY' : 'OUTER') : 'UNRESOLVED';

  if (!matchedBottleName && !sheetBottleMatch?.ambiguous) {
    let bottleCol = 7;
    for (let r = 0; r <= Math.min(6, maxRow); r++) {
      for (let c = 0; c < markerCol; c++) {
        const t = getLowText(getCell(worksheet, r, c));
        if (t === 'bottle name' || t === 'bottle') { bottleCol = c; break; }
      }
    }
    for (let r = headerRow + 1; r <= maxRow; r++) {
      const val = getCellText(getCell(worksheet, r, bottleCol));
      if (val && !/^total|^plain|^sample|^ready|^rejection/i.test(val)) {
        const m = matchBottleFn(val, bottles);
        if (m.bottleName && m.bottleName !== 'MISSING') {
          matchedBottleName = m.bottleName;
          sheetBottleMatch = m;
          resolutionMethod = m.isFuzzy ? 'INNER_FUZZY_SINGLE' : 'INNER_FALLBACK_SINGLE';
          break;
        }
        if (m.ambiguous) {
          sheetBottleMatch = m;
          resolutionMethod = 'INNER_AMBIGUOUS';
          break;
        }
      }
    }
  }

  const isSheetBottleValid = Boolean(matchedBottleName);
  const records = [];
  const rejectionRows = [];

  let lastPoNo = '';
  let lastPoQty = null;
  let lastChallanNo = '';
  let lastChallanQty = null;
  let lastDate = '';
  let lastGate = '';
  let endRow = null;

  for (let r = headerRow + 1; r <= maxRow; r++) {
    const dateColLow = getLowText(getCell(worksheet, r, columns.date));
    const prodColLow = getLowText(getCell(worksheet, r, columns.product));
    if (dateColLow === 'total' || prodColLow === 'total') {
      endRow = r;
      break;
    }

    const poNoText = getCellText(getMergedCellValue(worksheet, r, columns.poNo));
    const poQtyVal = getNumericCellVal(getMergedCellValue(worksheet, r, columns.poQty));

    const challanNoText = getCellText(getMergedCellValue(worksheet, r, columns.challanNo));
    const challanQtyVal = getNumericCellVal(getMergedCellValue(worksheet, r, columns.challanQty));

    const dateText = getCellText(getMergedCellValue(worksheet, r, columns.date));
    const gateText = getCellText(getMergedCellValue(worksheet, r, columns.gate));
    const productRaw = getCellText(getMergedCellValue(worksheet, r, columns.product));

    const { box, loose } = parseBoxAndLoose(getMergedCellValue(worksheet, r, columns.box));
    const qty = parseNumber(getMergedCellValue(worksheet, r, columns.qty));
    let total = getNumericCellVal(getMergedCellValue(worksheet, r, columns.total));
    if ((total === null || total === 0) && box > 0 && qty > 0) {
      total = box * qty + loose;
    }
    const remarksText = getCellText(getMergedCellValue(worksheet, r, columns.remarks));
    const remarksNum = getNumericCellVal(getMergedCellValue(worksheet, r, columns.remarks));

    if (!dateText && !gateText && !productRaw && !box && !qty && !total && !poNoText && !challanNoText && !remarksText) {
      continue;
    }

    if (poNoText) {
      lastPoNo = poNoText;
      lastPoQty = poQtyVal;
    } else if (poQtyVal !== null) {
      lastPoQty = poQtyVal;
    }

    if (challanNoText) {
      lastChallanNo = challanNoText;
      lastChallanQty = challanQtyVal;
    } else if (challanQtyVal !== null) {
      lastChallanQty = challanQtyVal;
    }

    if (/^broken\b/i.test(productRaw)) {
      const brokenQty = (total && total > 0) ? total : (remarksNum !== null ? remarksNum : (box || 0));
      rejectionRows.push({
        excelRow: r + 1,
        date: dateText || lastDate,
        gatePass: gateText || lastGate,
        productName: productRaw,
        poNo: poNoText || lastPoNo,
        challanNo: challanNoText || lastChallanNo,
        qty: brokenQty,
        remarks: remarksText
      });
      continue;
    }

    if (!productRaw && !box && !total) {
      continue;
    }

    if (dateText) lastDate = dateText;
    if (gateText) lastGate = gateText;

    const split = splitDispatchProductName(productRaw);
    const isValid = isSheetBottleValid;
    const errors = isValid
      ? []
      : [sheetBottleMatch?.ambiguous
          ? `Sheet "${sheetName}": ${sheetBottleMatch.suggestion}`
          : `Sheet "${sheetName}": bottle not found in master`];

    records.push({
      excelRow: r + 1,
      rowNumber: r + 1,
      date: dateText || lastDate,
      gatePass: gateText || lastGate,
      poNo: poNoText || lastPoNo || '',
      poQty: poQtyVal !== null ? poQtyVal : lastPoQty,
      challanNo: challanNoText || lastChallanNo || '',
      challanQty: challanQtyVal !== null ? challanQtyVal : lastChallanQty,
      bottleSheetName: sheetName,
      bottleNameRaw: matchedBottleName || sheetName,
      bottleId: matchedBottleName || 'MISSING',
      matchNote: sheetBottleMatch?.matchNote || null,
      shade: split.coating,
      variant: split.variant,
      printingType: split.printingType,
      printTypeName: split.printTypeName,
      textColor: split.textColor,
      foil: null,
      organic: null,
      productText: split.productText,
      box,
      qty,
      total: Number(total) || 0,
      remarks: remarksText,
      isValid,
      errors
    });
  }

  const groups = [];
  let currentGroup = null;
  for (const rec of records) {
    const groupKey = `${sheetName}__${rec.date}__${rec.gatePass}`;
    if (!currentGroup || currentGroup.groupKey !== groupKey) {
      currentGroup = {
        groupKey,
        bottleSheetName: sheetName,
        bottleName: matchedBottleName,
        date: rec.date,
        gatePass: rec.gatePass,
        shade: rec.shade,
        subtotalQty: 0,
        lines: [],
        isValid: true,
        hasInvalid: false
      };
      groups.push(currentGroup);
    }
    currentGroup.lines.push(rec);
    currentGroup.subtotalQty += Number(rec.total) || 0;
    if (!rec.isValid) currentGroup.hasInvalid = true;
  }
  for (const g of groups) {
    g.isValid = g.lines.some(l => l.isValid);
  }

  const sumTotal = records.reduce((a, x) => a + (Number(x.total) || 0), 0);
  const declaredTotal = endRow !== null ? getNumericCellVal(getCell(worksheet, endRow, columns.total)) : null;

  const stockStartRow = endRow !== null ? endRow + 1 : headerRow + 1;
  const stockBlock = extractDispatchStockBlock(worksheet, stockStartRow, 0, maxCol);

  let totalDispatchDiffNote = null;
  if (stockBlock.totalDispatch !== null && stockBlock.totalDispatch !== sumTotal) {
    totalDispatchDiffNote = `Sheet TOTAL DISPATCH (${stockBlock.totalDispatch}) differs from imported dispatch sum (${sumTotal}).`;
  }

  return {
    error: null,
    marker: xlsx.utils.encode_cell({ r: markerRow, c: markerCol }),
    markerRow,
    markerCol,
    columns,
    records,
    rejectionRows,
    groups,
    groupsCount: groups.length,
    endRow: endRow === null ? null : endRow + 1,
    sumTotal,
    declaredTotal,
    stockBlock,
    totalDispatchDiffNote,
    sheetBottleMatch,
    isSheetBottleValid,
    matchedBottleName,
    resolutionMethod
  };
}

const normalizeText = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const getLineSig = (bottle, shade, variant, box, qty, total) => {
  const b = normalizeBottleName(bottle) || normalizeText(bottle);
  const s = normalizeText(shade);
  const v = normalizeText(variant);
  const bx = Number(box) || 0;
  const q = Number(qty) || 0;
  const t = Number(total) || 0;
  return `${b}__${s}__${v}__${bx}__${q}__${t}`;
};

/**
 * Preview API
 */
exports.previewDispatchImport = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, message: 'No file uploaded' });
    }

    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const allCompanies = await Company.find({ isDeleted: { $ne: true } }).lean();

    // Resolve target company:
    // 1. Explicit company match in uploaded filename (e.g. mcnore -> MCNORE, pgp -> PGP GLASS JAMBUSAR)
    // 2. Requested companyId (when imported from inside a company's list page without company in filename)
    const companyTarget = resolveImportTargetCompany({
      filename: req.file.originalname,
      requestedCompanyId: req.body?.companyId,
      companies: allCompanies
    });

    if (!companyTarget.company) {
      return res.status(400).json({
        success: false,
        message: `Could not identify company from file name "${req.file.originalname}". Please include the company name in the file name (e.g. MCNORE, PGP, TPP) or import from inside that company.`
      });
    }

    const resolvedCompanyId = companyTarget.company._id.toString();
    const resolvedCompanyName = companyTarget.company.name;
    const companyResolutionSource = companyTarget.source;
    
    // Use BottleSpec as the master source for imports, with BottlePerBox as fallback
    const rawBottles = await getImportMasterBottles(companyTarget.company._id);
    const bottles = rawBottles.map(expandBottleWithAliases);
    const previewCanonicalBpbs = await BottlePerBox.find({ isDeleted: false }).lean();
    const previewBpbById = new Map(previewCanonicalBpbs.map(b => [String(b._id), b]));

    // Build bottle name to id map
    const bottleNameToId = new Map();
    for (const b of bottles) {
      if (b.bottleName) bottleNameToId.set(b.bottleName, b._id);
      if (b.plainBottleName) bottleNameToId.set(b.plainBottleName, b._id);
      if (Array.isArray(b.bottleNames)) {
        for (const n of b.bottleNames) bottleNameToId.set(n, b._id);
      }
    }

    const sheets = [];
    const skippedSheets = [];
    let totalRows = 0;
    let validRows = 0;
    let invalidRows = 0;

    const isPgplCompany = /pgp/i.test(resolvedCompanyName);

    for (const sheetName of workbook.SheetNames) {
      const worksheet = workbook.Sheets[sheetName];
      const parseResult = isPgplCompany
        ? parsePgplDispatchSheet(worksheet, sheetName, bottles, matchBottleNameFromMaster)
        : parseDispatchSheet(worksheet, sheetName, bottles, rawBottles);

      if (parseResult.error) {
        skippedSheets.push({ sheetName, reason: parseResult.error });
        continue;
      }

      const sheetValidRows = parseResult.records.filter(r => r.isValid).length;
      const sheetInvalidRows = parseResult.records.length - sheetValidRows;

      // Grouped error summary per sheet
      const errorSummary = [];
      const invalidReasons = {};
      if (!parseResult.isSheetBottleValid && parseResult.records.length > 0) {
        const errBase = parseResult.sheetBottleMatch?.ambiguous
          ? `Sheet "${sheetName}": ${parseResult.sheetBottleMatch.suggestion}`
          : `Sheet "${sheetName}": bottle not found in master`;
        const msg = `${errBase} (${parseResult.records.length} rows)`;
        errorSummary.push(msg);
        invalidReasons[msg] = parseResult.records.length;
      }

      // Check existing records in DB using signature match consistent with commit
      let existingRecordsCount = 0;
      if (resolvedCompanyId && parseResult.isSheetBottleValid && parseResult.groups) {
        for (const grp of parseResult.groups) {
          const docDate = parseDate(grp.date);
          if (!docDate) continue;
          const startDay = new Date(docDate.getFullYear(), docDate.getMonth(), docDate.getDate(), 0, 0, 0, 0);
          const endDay = new Date(docDate.getFullYear(), docDate.getMonth(), docDate.getDate(), 23, 59, 59, 999);
          const query = {
            companyId: new mongoose.Types.ObjectId(resolvedCompanyId),
            isDeleted: false,
            dispatchDate: { $gte: startDay, $lte: endDay }
          };
          if (grp.gatePass) {
            query.gatePassNo = String(grp.gatePass).trim();
          } else {
            query.$or = [{ gatePassNo: null }, { gatePassNo: '' }, { gatePassNo: { $exists: false } }];
          }

          let existingDispatch = null;
          try {
            existingDispatch = await Dispatch.findOne(query).populate('items.variantId items.printingTypeId').lean();
          } catch (err) {
            // ignore find error in preview
          }

          if (existingDispatch && Array.isArray(existingDispatch.items)) {
            const existingSigCounts = new Map();
            for (const item of existingDispatch.items) {
              const itemVarName = item.printing || (item.variantId && item.variantId.variantName) || '';
              let itemBottleName = '';
              if (item.bottleId) {
                const bIdStr = String(item.bottleId._id || item.bottleId);
                const bDoc = previewBpbById.get(bIdStr) || bottles.find(b => String(b._id) === bIdStr);
                itemBottleName = bDoc ? (bDoc.plainBottleName || bDoc.bottleName) : (item.bottleId.plainBottleName || item.bottleId.bottleName || String(item.bottleId));
              } else {
                itemBottleName = item.productName || '';
              }
              const sig = getLineSig(itemBottleName, item.coatingShade, itemVarName, item.box, item.qty, item.totalQty);
              existingSigCounts.set(sig, (existingSigCounts.get(sig) || 0) + 1);
            }

            for (const line of grp.lines) {
              if (!line.isValid) continue;
              const lineBottle = parseResult.matchedBottleName || line.bottleId || sheetName;
              const lineSig = getLineSig(
                lineBottle,
                line.shade,
                line.variant,
                line.box,
                line.qty,
                line.total
              );
              const count = existingSigCounts.get(lineSig) || 0;
              if (count > 0) {
                existingSigCounts.set(lineSig, count - 1);
                line.existingPlans = '1';
                existingRecordsCount++;
              } else {
                line.existingPlans = '-';
              }
            }
          } else {
            for (const line of grp.lines) {
              line.existingPlans = '-';
            }
          }
        }
      }

      const detectedFormat = resolvedCompanyName && resolvedCompanyName !== 'UNKNOWN' ? resolvedCompanyName : 'TPP';

      sheets.push({
        sheetName,
        companyId: resolvedCompanyId,
        companyName: resolvedCompanyName,
        bottleName: parseResult.matchedBottleName || sheetName,
        matchedBottleName: parseResult.matchedBottleName,
        resolutionMethod: parseResult.resolutionMethod || 'OUTER',
        totalRows: parseResult.records.length,
        validRows: sheetValidRows,
        invalidRows: sheetInvalidRows,
        groupsCount: parseResult.groups ? parseResult.groups.length : 0,
        groups: parseResult.groups || [],
        existingRecordsCount,
        existingPlansCount: existingRecordsCount,
        detectedFormat,
        errorSummary,
        invalidReasons,
        bottleMatchDetails: {
          status: parseResult.isSheetBottleValid ? 'matched' : 'unmatched',
          bottleName: parseResult.matchedBottleName,
          matchNote: parseResult.sheetBottleMatch?.matchNote || null,
          isFuzzy: Boolean(parseResult.sheetBottleMatch?.isFuzzy),
          ambiguous: Boolean(parseResult.sheetBottleMatch?.ambiguous),
          suggestion: parseResult.sheetBottleMatch?.suggestion || null,
          suggestedBottles: parseResult.sheetBottleMatch?.suggestedBottles || []
        },
        stockBlock: parseResult.stockBlock || null,
        totalDispatchDiffNote: parseResult.totalDispatchDiffNote || null,
        rejectionRows: parseResult.rejectionRows || [],
        sumTotal: parseResult.sumTotal ?? 0,
        declaredTotal: parseResult.declaredTotal ?? null,
        records: parseResult.records
      });

      totalRows += parseResult.records.length;
      validRows += sheetValidRows;
      invalidRows += sheetInvalidRows;
    }

    const totalGroups = sheets.reduce((sum, s) => sum + (s.groupsCount || 0), 0);
    const detectedFormat = resolvedCompanyName && resolvedCompanyName !== 'UNKNOWN' ? resolvedCompanyName : 'TPP';

    res.json({
      success: true,
      data: {
        fileName: req.file.originalname,
        companyId: resolvedCompanyId,
        companyName: resolvedCompanyName,
        companyResolutionSource,
        detectedFormat,
        detectedCompanies: [detectedFormat],
        totalRows,
        validRows,
        invalidRows,
        existingPlansCount: sheets.reduce((sum, s) => sum + (s.existingPlansCount || 0), 0),
        totalGroups,
        sheets,
        skippedSheets
      }
    });
  } catch (error) {
    console.error('[DISPATCH IMPORTER] Preview Error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * Commit API - Imports valid records and applies multiset duplicate rule
 */
exports.commitDispatchImport = async (req, res) => {
  try {
    const { sheetsToImport, companyId } = req.body;

    if (!sheetsToImport || !Array.isArray(sheetsToImport)) {
      return res.status(400).json({ success: false, message: 'Invalid sheets data' });
    }

    const allCompanies = await Company.find({ isDeleted: { $ne: true } }).lean();
    let fallbackCompanyId = companyId || (req.body.previewData && req.body.previewData.companyId);
    if (!fallbackCompanyId && sheetsToImport.length > 0) {
      for (const s of sheetsToImport) {
        if (s.companyId) { fallbackCompanyId = s.companyId; break; }
        if (s.records && s.records[0]?.companyId) { fallbackCompanyId = s.records[0].companyId; break; }
      }
    }

    const commitTarget = resolveImportTargetCompany({
      filename: req.body?.fileName || req.body?.previewData?.fileName,
      requestedCompanyId: fallbackCompanyId,
      companies: allCompanies
    });

    if (!commitTarget.company) {
      return res.status(400).json({
        success: false,
        message: 'Could not determine target company for dispatch commit. Please include the company name in the file name (e.g. MCNORE, PGP, TPP) or import from inside that company.'
      });
    }

    const resolvedCompanyId = commitTarget.company._id.toString();
    const resolvedCompanyName = commitTarget.company.name;

    const rawBottles = await getImportMasterBottles(commitTarget.company._id);
    const allBottles = rawBottles.map(expandBottleWithAliases);
    const canonicalBottlePerBoxes = await BottlePerBox.find({ isDeleted: false }).lean();
    const bottleNameToId = new Map();
    for (const b of allBottles) {
      if (b.bottleName) bottleNameToId.set(b.bottleName, b._id);
      if (b.plainBottleName) bottleNameToId.set(b.plainBottleName, b._id);
      if (Array.isArray(b.bottleNames)) {
        for (const n of b.bottleNames) bottleNameToId.set(n, b._id);
      }
    }
    const bpbById = new Map(canonicalBottlePerBoxes.map(b => [String(b._id), b]));
    const resolveToCanonicalBottlePerBox = (candidateId, candidateName) => {
      if (candidateId && bpbById.has(String(candidateId))) {
        return bpbById.get(String(candidateId));
      }
      if (candidateName) {
        const directMatch = matchBottleNameFromMaster(candidateName, canonicalBottlePerBoxes);
        if (directMatch && !directMatch.unmatched && directMatch.bottleName !== 'MISSING') {
          return directMatch.matchedBottle || canonicalBottlePerBoxes.find(b => b.bottleName === directMatch.bottleName) || null;
        }
      }
      return null;
    };

    let totalValidRows = 0;
    let totalInvalidRows = 0;
    const invalidReasons = [];
    const validRecords = [];

    // Separate valid and invalid rows across sheets
    for (const sheet of sheetsToImport) {
      const records = sheet.records || [];
      const sheetValid = records.filter(r => r.isValid);
      const sheetInvalid = records.filter(r => !r.isValid);

      totalValidRows += sheetValid.length;
      totalInvalidRows += sheetInvalid.length;

      if (sheetInvalid.length > 0) {
        invalidReasons.push(`Sheet "${sheet.sheetName}": bottle not found in master (${sheetInvalid.length} rows)`);
      }

      for (const rec of sheetValid) {
        validRecords.push(rec);
      }
    }

    // If zero valid rows, return summary with grouped reasons
    if (totalValidRows === 0) {
      return res.json({
        success: true,
        message: 'No valid records to import',
        data: {
          dispatchImported: 0,
          dispatchSkipped: 0,
          totalValidRows: 0,
          invalidRows: totalInvalidRows,
          invalidReasons,
          skipSummary: [],
          skippedRecords: [],
          errors: []
        }
      });
    }

    // Resolve bottle IDs for valid records (prefer canonical BottlePerBox._id)
    for (const rec of validRecords) {
      let bId = bottleNameToId.get(rec.bottleId) || bottleNameToId.get(rec.bottleSheetName);
      if (!bId && rec.bottleId && String(rec.bottleId).match(/^[0-9a-f]{24}$/i)) {
        bId = new mongoose.Types.ObjectId(rec.bottleId);
      }
      if (!bId) {
        const m = matchBottleNameFromMaster(rec.bottleId || rec.bottleSheetName, allBottles);
        if (m.bottleName && m.bottleName !== 'MISSING') {
          bId = bottleNameToId.get(m.bottleName) || m._id;
        }
      }
      const matchedName = rec.bottleId && rec.bottleId !== 'MISSING' ? rec.bottleId : rec.bottleSheetName;
      const canonicalBpb = resolveToCanonicalBottlePerBox(bId, matchedName);
      rec.resolvedBottleId = canonicalBpb ? canonicalBpb._id : (bId || null);
      rec.resolvedPlainBottleName = canonicalBpb ? (canonicalBpb.plainBottleName || canonicalBpb.bottleName) : matchedName;
    }

    // Pre-fetch all variants and printingTypes for matching
    const allVariants = await Variant.find({ isDeleted: { $ne: true } }).lean();
    const allPrintingTypes = await PrintingType.find({ isDeleted: { $ne: true } }).lean();

    const normalizeText = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

    const findVariant = (vName) => {
      if (!vName) return null;
      const target = normalizeText(vName);
      return allVariants.find(v => normalizeText(v.variantName) === target);
    };

    const findPrintingType = (ptName) => {
      if (!ptName) return null;
      const target = normalizeText(ptName);
      return allPrintingTypes.find(pt => normalizeText(pt.name) === target);
    };

    // Group valid records into dispatch groups: company + bottle + date + gate pass
    const dispatchGroups = new Map();

    for (const rec of validRecords) {
      const docDate = parseDate(rec.date) || new Date();
      const dateKey = docDate.toISOString().slice(0, 10);
      const bKey = rec.resolvedBottleId ? String(rec.resolvedBottleId) : String(rec.bottleSheetName || 'NO_BOTTLE');
      const gpKey = String(rec.gatePass || '').trim().toUpperCase();

      const groupKey = `${resolvedCompanyId}__${bKey}__${dateKey}__${gpKey}`;
      if (!dispatchGroups.has(groupKey)) {
        dispatchGroups.set(groupKey, {
          groupKey,
          companyId: new mongoose.Types.ObjectId(resolvedCompanyId),
          bottleId: rec.resolvedBottleId,
          bottleSheetName: rec.bottleSheetName,
          docDate,
          gatePass: String(rec.gatePass || '').trim(),
          remarks: rec.remarks || '',
          records: []
        });
      }
      dispatchGroups.get(groupKey).records.push(rec);
    }

    let dispatchImported = 0;
    let dispatchSkipped = 0;
    let affectedGroupsCount = 0;
    const skipSummary = [];
    const skippedRecords = [];
    const errors = [];

    const getLineSig = (bottle, shade, variant, box, qty, total) => {
      const b = normalizeBottleName(bottle) || normalizeText(bottle);
      const s = normalizeText(shade);
      const v = normalizeText(variant);
      const bx = Number(box) || 0;
      const q = Number(qty) || 0;
      const t = Number(total) || 0;
      return `${b}__${s}__${v}__${bx}__${q}__${t}`;
    };

    for (const dGroup of dispatchGroups.values()) {
      const startDay = new Date(dGroup.docDate.getFullYear(), dGroup.docDate.getMonth(), dGroup.docDate.getDate(), 0, 0, 0, 0);
      const endDay = new Date(dGroup.docDate.getFullYear(), dGroup.docDate.getMonth(), dGroup.docDate.getDate(), 23, 59, 59, 999);

      const query = {
        companyId: dGroup.companyId,
        isDeleted: false,
        dispatchDate: { $gte: startDay, $lte: endDay }
      };
      if (dGroup.gatePass) {
        query.gatePassNo = dGroup.gatePass;
      } else {
        query.$or = [{ gatePassNo: null }, { gatePassNo: '' }, { gatePassNo: { $exists: false } }];
      }

      let existingDispatch = null;
      try {
        existingDispatch = await Dispatch.findOne(query);
      } catch (findErr) {
        console.error('[DISPATCH IMPORTER] Error finding existing dispatch:', findErr);
      }

      // Count existing matching lines in this dispatch
      const existingSigCounts = new Map();
      if (existingDispatch && Array.isArray(existingDispatch.items)) {
        for (const item of existingDispatch.items) {
          let itemVarName = item.printing || '';
          if (!itemVarName && item.variantId) {
            const vDoc = allVariants.find(v => String(v._id) === String(item.variantId));
            if (vDoc) itemVarName = vDoc.variantName;
          }

          let itemBottleName = '';
          if (item.bottleId) {
            const bIdStr = String(item.bottleId._id || item.bottleId);
            const bDoc = bpbById.get(bIdStr) || allBottles.find(b => String(b._id) === bIdStr);
            itemBottleName = bDoc ? (bDoc.plainBottleName || bDoc.bottleName) : (item.bottleId.plainBottleName || item.bottleId.bottleName || String(item.bottleId));
          } else {
            itemBottleName = item.productName || '';
          }

          const sig = getLineSig(itemBottleName, item.coatingShade, itemVarName, item.box, item.qty, item.totalQty);
          existingSigCounts.set(sig, (existingSigCounts.get(sig) || 0) + 1);
        }
      }

      // Multiset split: for file lines matching existing, skip first N, insert M - N
      const linesToInsert = [];
      const seenSigCounts = new Map();

      for (const rec of dGroup.records) {
        let recBottleName = '';
        if (rec.resolvedBottleId) {
          const bIdStr = String(rec.resolvedBottleId);
          const bDoc = bpbById.get(bIdStr) || allBottles.find(b => String(b._id) === bIdStr);
          recBottleName = bDoc ? (bDoc.plainBottleName || bDoc.bottleName) : (rec.resolvedPlainBottleName || rec.bottleId || rec.bottleSheetName || bIdStr);
        } else {
          recBottleName = rec.resolvedPlainBottleName || rec.bottleId || rec.bottleSheetName || '';
        }

        const recSig = getLineSig(
          recBottleName,
          rec.shade,
          rec.variant,
          rec.box,
          rec.qty,
          rec.total
        );

        const seen = seenSigCounts.get(recSig) || 0;
        const existingN = existingSigCounts.get(recSig) || 0;

        if (seen < existingN) {
          dispatchSkipped++;
          const reason = `Sheet "${rec.bottleSheetName}" Row ${rec.rowNumber}: Duplicate of existing entry (Gate Pass ${dGroup.gatePass || 'N/A'}, ${rec.variant || rec.shade || 'line'})`;
          skipSummary.push(reason);
          skippedRecords.push({
            rowNumber: rec.rowNumber,
            sheetName: rec.bottleSheetName,
            gatePass: dGroup.gatePass,
            reason: 'Duplicate of existing entry'
          });
          seenSigCounts.set(recSig, seen + 1);
        } else {
          linesToInsert.push(rec);
          seenSigCounts.set(recSig, seen + 1);
        }
      }

      if (linesToInsert.length > 0) {
        try {
          const newItems = linesToInsert.map(rec => {
            const box = Number(rec.box) || 0;
            const qty = Number(rec.qty) || 0;
            const totalQty = Number(rec.total) || (box * qty);

            const vDoc = findVariant(rec.variant);
            const ptDoc = findPrintingType(rec.printTypeName);

            return {
              bottleId: rec.resolvedBottleId,
              variantId: vDoc ? vDoc._id : null,
              coatingShade: rec.shade || null,
              printingTypeId: ptDoc ? ptDoc._id : null,
              detectedTextColor: rec.textColor || rec.organic || rec.foil || 'Not Detected',
              productName: rec.productText || null,
              printing: rec.variant || null,
              foil: rec.foil || null,
              organic: rec.organic || null,
              box,
              qty,
              totalQty
            };
          });

          if (existingDispatch && existingDispatch.isImported) {
            // Append to existing imported dispatch
            existingDispatch.items.push(...newItems);
            await existingDispatch.save();
            const plainBottleKeys = await computePlainBottleKeys(existingDispatch.items);
            await updatePlainBottleKeysAtomic(mongoose.connection.db, existingDispatch._id, plainBottleKeys);
          } else {
            const newDispatch = new Dispatch({
              dispatchDate: dGroup.docDate,
              gatePassNo: dGroup.gatePass || null,
              companyId: dGroup.companyId,
              items: newItems,
              remarks: dGroup.remarks || '',
              isImported: true,
              importedAt: new Date(),
              importBatchId: req.body?.batchId || `DISP-IMP-${Date.now()}`,
              source: 'EXCEL_IMPORT'
            });
            await newDispatch.save();
            // Update plainBottleKeys
            const plainBottleKeys = await computePlainBottleKeys(newItems);
            await updatePlainBottleKeysAtomic(mongoose.connection.db, newDispatch._id, plainBottleKeys);
          }

          dispatchImported += linesToInsert.length;
          affectedGroupsCount++;
        } catch (saveErr) {
          console.error(`[DISPATCH IMPORTER] Save error for group ${dGroup.groupKey}:`, saveErr);
          errors.push(`Group Gate Pass ${dGroup.gatePass}: ${saveErr.message}`);
        }
      }
    }

    // Reconcile identity: validRows = imported + skipped + errors
    const accounted = dispatchImported + dispatchSkipped + errors.length;
    console.log(`[DISPATCH IMPORTER] Reconcile Identity: valid (${totalValidRows}) = inserted (${dispatchImported}) + skipped (${dispatchSkipped}) + failed (${errors.length}) [sum=${accounted}] -> match: ${totalValidRows === accounted}`);


    let message = `Imported ${dispatchImported} of ${totalValidRows} valid lines in ${affectedGroupsCount} groups.`;
    if (dispatchSkipped > 0) {
      message += ` Skipped ${dispatchSkipped} (already existing).`;
    }

    res.json({
      success: true,
      message,
      data: {
        companyId: resolvedCompanyId,
        companyName: resolvedCompanyName,
        dispatchImported,
        dispatchSkipped,
        totalValidRows,
        invalidRows: totalInvalidRows,
        groupsCount: affectedGroupsCount,
        invalidReasons,
        skipSummary,
        skippedRecords,
        errors
      }
    });
  } catch (error) {
    console.error('[DISPATCH IMPORTER] Commit error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.splitDispatchProductName = splitDispatchProductName;
