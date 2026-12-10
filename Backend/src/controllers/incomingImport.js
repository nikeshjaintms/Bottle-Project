const xlsx = require('xlsx');
const mongoose = require('mongoose');
const Company = require('../models/Company');
const BottlePerBox = require('../models/BottlePerBox');
const PlainBottleStock = require('../models/PlainBottleStock');
const Incoming = require('../models/Incoming');
const Dispatch = require('../models/Dispatch');
const Brand = require('../models/Brand');
const BottleSpec = require('../models/Bottlespecs');
const OpeningStock = require('../models/OpeningStock');
const BottleConnection = require('../models/BottleConnection');
const { recomputePlainStock } = require('../utils/stockRecompute');
const { matchBottleNameFromMaster, normalizeBottleForMatching, levenshteinDistance, getSimilarityScore, normalizeBottle } = require('../utils/bottleMatching');
const { resolveCompanyFromFilename, resolveImportTargetCompany } = require('../utils/companyFromFilename');
const { getImportMasterBottles } = require('../utils/getImportMasterBottles');
const { normalizeWashingVariant } = require('../utils/washingNormalizer');
const {
    getCellWithMerge,
    detectShrenoIncomingHeader,
    parseShrenoWorksheet,
    VEHICLE_HEADER_REGEX,
    DISPATCH_SECTION_HEADER_REGEX,
    normalizeVehicleNo,
    extractLabelledVehicleNo
} = require('../utils/shrenoIncomingExcelParser');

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
            const beforeParen = parenMatch[1].trim();
            const insideParen = parenMatch[2].trim();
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
        rawBottleNames: Array.isArray(bottle.bottleNames) ? [...bottle.bottleNames] : [],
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

    // 1. Bottles in BottleSpec for THIS company
    const companyBrands = await Brand.find({ companyId: comp._id, isDeleted: { $ne: true } }).select('_id').lean();
    const companyBrandIds = companyBrands.map(b => b._id);
    const companySpecs = await BottleSpec.find({ brandId: { $in: companyBrandIds }, isDeleted: { $ne: true } }).select('bottleName').lean();
    const companyBottleNames = new Set(companySpecs.map(s => (s.bottleName || '').trim()).filter(Boolean));

    // 2. Bottles in BottleSpec for OTHER companies
    const otherBrands = await Brand.find({ companyId: { $ne: comp._id }, isDeleted: { $ne: true } }).select('_id').lean();
    const otherBrandIds = otherBrands.map(b => b._id);
    const otherSpecs = await BottleSpec.find({ brandId: { $in: otherBrandIds }, isDeleted: { $ne: true } }).select('bottleName').lean();
    const otherBottleNames = new Set(otherSpecs.map(s => (s.bottleName || '').trim()).filter(Boolean));

    // 3. Names of other companies (e.g. SFP, SHRENO, MCNORE)
    const otherCompanyNamesList = allCompanies
        .filter(c => String(c._id) !== String(comp._id))
        .map(c => c.name.trim())
        .filter(n => n.length >= 3 && !['THE', 'AND'].includes(n.toUpperCase()));

    return expandedBottles.filter(b => {
        const allNames = [b.bottleName, b.plainBottleName, ...(b.bottleNames || [])].filter(Boolean);

        // If bottle belongs to this company's specs, definitely include
        const inThisCompany = allNames.some(n => companyBottleNames.has(n.trim()));
        if (inThisCompany) return true;

        // If bottle belongs to another company's specs and not this company, exclude
        const inOtherCompany = allNames.some(n => otherBottleNames.has(n.trim()));
        if (inOtherCompany) return false;

        // If bottle explicitly contains another company's name/code, exclude
        const hasOtherCompanyName = otherCompanyNamesList.some(compName => 
            allNames.some(n => new RegExp(`\\b${compName}\\b`, 'i').test(n))
        );
        if (hasOtherCompanyName) return false;

        // Generic / unassigned bottle: allow as fallback
        return true;
    });
};

/**
 * Parse dates from various formats
 */
const parseDate = (value) => {
    if (!value) return null;
    
    // If it's a number (Excel serial date)
    if (typeof value === 'number') {
        // Excel dates are stored as days since January 0, 1900
        const excelEpoch = new Date(1900, 0, 1);
        const date = new Date(excelEpoch.getTime() + (value - 1) * 24 * 60 * 60 * 1000);
        return isNaN(date.getTime()) ? null : date;
    }
    
    // If it's a string, try multiple formats
    if (typeof value === 'string') {
        const trimmed = String(value).trim();
        if (!trimmed) return null;
        
        // Try DD.MM.YY or DD.MM.YYYY format (most common in these workbooks)
        const dotMatch = trimmed.match(/^(\d{1,2})\.(\d{1,2})\.(\d{2,4})$/);
        if (dotMatch) {
            let day = parseInt(dotMatch[1]);
            let month = parseInt(dotMatch[2]);
            let year = parseInt(dotMatch[3]);
            
            // Convert 2-digit year to 4-digit (26 -> 2026, etc.)
            if (year < 100) {
                year = year < 50 ? year + 2000 : year + 1900;
            }
            
            const date = new Date(year, month - 1, day);
            if (!isNaN(date.getTime())) return date;
        }
        
        // Try DD/MM/YY or DD/MM/YYYY format
        const slashMatch = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
        if (slashMatch) {
            let day = parseInt(slashMatch[1]);
            let month = parseInt(slashMatch[2]);
            let year = parseInt(slashMatch[3]);
            
            if (year < 100) {
                year = year < 50 ? year + 2000 : year + 1900;
            }
            
            const date = new Date(year, month - 1, day);
            if (!isNaN(date.getTime())) return date;
        }
        
        // Fallback: try standard Date parsing
        const date = new Date(trimmed);
        return isNaN(date.getTime()) ? null : date;
    }
    
    // If it's already a Date object
    if (value instanceof Date) {
        return isNaN(value.getTime()) ? null : value;
    }
    
    return null;
};

/**
 * Check if row is skippable (blank padding or total row)
 * A row is skippable if:
 * - It's completely empty, OR
 * - It contains only generic labels (TOTAL, SUBTOTAL, etc.) and no meaningful data
 * - Column D (bottle name) contains a known summary label (PLAIN BOTTLE AVL, etc.)
 */
const isSkippableRow = (rowData) => {
    if (!rowData || rowData.length === 0) return true;
    
    // Rule 1: Check column D (index 3) explicitly for summary labels (stock position labels)
    const bottleNameCol = String(rowData[3] || '').trim().toUpperCase();
    const summaryLabels = [
        'PLAIN BOTTLE AVL',
        'PLAIN BOTTLE AVAILABLE',
        'PLAIN JAR AVL',
        'PLAIN JAR AVAILABLE',
        'TOTAL',
        'SUB TOTAL',
        'NET TOTAL',
        'GRAND TOTAL',
        'TOTAL INCOMING',
        'TOTAL DISPATCH',
        'COATED',
        'COATING OK',
        'READY TO DISPATCH',
        'SAMPLE',
        'SAMPLES',
        'SAMPLS',
        'PROCESS REJECTION/BROKEN',
        'PLAIN REJECTION/BROKEN',
        'BOTTLE PROBLEM',
        'REJECTION/BROKEN',
        'REJECTION / BROKEN',
        'PENDING ORDER',
        'PENDING ORDERS',
        'SHAYONA USE',
        'AROMA USE'
    ];
    
    for (const label of summaryLabels) {
        if (bottleNameCol === label) {
            return true;
        }
    }
    
    // Rule 2: Check for footer/summary labels across entire row
    const footerLabels = [
        'TOTAL', 'SUB TOTAL', 'NET TOTAL', 'GRAND TOTAL',
        'TOTAL INCOMING', 'TOTAL DISPATCH',
        'COATED', 'READY TO DISPATCH',
        'PLAIN JAR AVL', 'SAMPLE',
        'PROCESS REJECTION/BROKEN', 'PLAIN REJECTION/BROKEN'
    ];
    
    const rowText = rowData.map(c => String(c || '').trim()).join(' | ');
    const upperRowText = rowText.toUpperCase();
    
    for (const label of footerLabels) {
        if (upperRowText.includes(label.toUpperCase())) {
            return true;
        }
    }
    
    // Rule 3: Row is entirely empty
    const nonEmptyCount = rowData.filter(c => c !== null && c !== undefined && String(c).trim() !== '').length;
    if (nonEmptyCount === 0) return true;
    
    // Rule 4: Check if this is an OLD STOCK row (special case - no date/challan required)
    const bottle = String(rowData[3] || '').trim();
    if (bottle.toUpperCase() === 'OLD STOCK') {
        // OLD STOCK rows are valid data, don't skip them
        return false;
    }
    
    // Rule 5: Row must have a serial number (sr.no in column A) OR numeric box/qty/total (continuation row)
    const srNo = String(rowData[0] || '').trim();
    if (!srNo) {
        const hasNumericData = [rowData[4], rowData[5], rowData[6]].some(v => {
            if (v === null || v === undefined) return false;
            const s = String(v).replace(/,/g, '').trim();
            return s !== '' && !isNaN(parseFloat(s));
        });
        return !hasNumericData;
    }
    
    // Rule 6: Check if sr.no looks like a number (not a header like "SR.NO")
    if (isNaN(parseInt(srNo))) return true;
    
    // Row has sr.no and is not empty - it's a data row
    // Don't skip here; let parsing handle validation of individual fields
    return false;
};


/**
 * Parse TPP format (cols A-G for Incoming at row 3 headers)
 * 
 * CRITICAL: Bottle identity is resolved from SHEET NAME for ALL rows, not per-row lookup.
 * The bottleNameText in column D is descriptive text within that bottle's sheet and is NOT
 * used for bottle identity resolution. This ensures consistent per-bottle-sheet processing.
 */
const parseTppIncoming = (rowData, rowIndex, allBottles, sheetName = null, sheetBottleId = null, sheetBottleMatch = null) => {
    // Columns: A(sr.no) B(date) C(challan no) D(bottle name) E(box) F(qty) G(total)
    const srNo = String(rowData[0] || '').trim();
    const date = rowData[1];
    const challanNo = String(rowData[2] || '').trim();
    const bottleNameText = String(rowData[3] || '').trim();
    const box = rowData[4];
    const qty = rowData[5];
    const totalQty = rowData[6];

    // DIAGNOSTIC LOGGING: Trace raw cell values for debugging combined sheet issues
    if (rowIndex < 10 || rowIndex % 5 === 0) { // Log first 10 rows and every 5th row after

    }

    const record = {
        excelRowNumber: rowIndex + 1,
        isValid: true,
        errors: [],
        isContinuationRow: false,
        sourceFormat: 'TPP',
        recordType: 'INCOMING',
        isWashing: false
    };

    record.isOpeningBalance = false;

    // CRITICAL: PO fields (poDate, poNo, poOrderQty) are NOT supported in DEFAULT/TPP format
    // They are only for SHRENO imports. Set them explicitly to null.
    record.poDate = null;
    record.poNo = null;
    record.poOrderQty = null;

    // Validate SR.NO (serial number) - only error if provided and not a number
    if (srNo && isNaN(parseInt(srNo))) {
        record.errors.push("INVALID SR.NO");
    }

    // CRITICAL: Reject rows where bottle name column contains known summary labels
    const summaryLabelsInBottleCol = [
        'PLAIN BOTTLE AVL',
        'PLAIN BOTTLE AVAILABLE',
        'PLAIN JAR AVL',
        'PLAIN JAR AVAILABLE',
        'TOTAL',
        'SUB TOTAL',
        'NET TOTAL',
        'GRAND TOTAL',
        'TOTAL INCOMING',
        'TOTAL DISPATCH',
        'COATED',
        'COATING OK',
        'READY TO DISPATCH',
        'SAMPLE',
        'SAMPLES',
        'SAMPLS',
        'PROCESS REJECTION/BROKEN',
        'PLAIN REJECTION/BROKEN',
        'BOTTLE PROBLEM',
        'REJECTION/BROKEN',
        'REJECTION / BROKEN',
        'PENDING ORDER',
        'PENDING ORDERS',
        'SHAYONA USE',
        'AROMA USE'
    ];
    
    const bottleNameUpper = bottleNameText.toUpperCase();
    if (bottleNameUpper && summaryLabelsInBottleCol.includes(bottleNameUpper)) {
        record.errors.push(`Summary label "${bottleNameText}" found in bottle name column - this row contains stock position summary, not a data row`);
        record.isValid = false;
        return record;
    }

    // Check if this is an "OLD STOCK" opening balance row (special marker in bottle column)
    const isOldStock = bottleNameText.toUpperCase() === 'OLD STOCK';

    if (isOldStock) {
        // OLD STOCK rows: no date/challan required
        record.isOpeningBalance = true;
        record.incomingDate = null;
        record.challanNo = 'OLD STOCK';
        record.noOfBox = 0;
        record.qty = 0;
        record.totalQty = !isNaN(parseFloat(totalQty)) ? parseFloat(totalQty) : 0;

        // Keep today's behaviour exactly for OLD STOCK:
        record.bottleNameRaw = (sheetBottleId && sheetBottleId !== 'MISSING') ? sheetBottleId : (sheetName || 'MISSING');
        if (!sheetBottleId || sheetBottleId === 'MISSING') {
            record.errors.push(sheetBottleMatch?.ambiguous
                ? `Sheet "${sheetName}": ${sheetBottleMatch.suggestion}`
                : `Sheet "${sheetName}": bottle not found in master`);
        } else if (sheetBottleMatch?.matchNote) {
            record.matchNote = sheetBottleMatch.matchNote;
        }
    } else {
        // Normal challan-based incoming row
        record.incomingDate = parseDate(date);
        record.challanNo = challanNo || null;
        record.noOfBox = !isNaN(parseFloat(box)) ? parseFloat(box) : 0;
        record.qty = !isNaN(parseFloat(qty)) ? parseFloat(qty) : 0;
        record.totalQty = !isNaN(parseFloat(totalQty)) ? parseFloat(totalQty) : (record.noOfBox * record.qty);

        // Validation checks for incoming date: optional, only error if provided but invalid
        if (date !== null && date !== undefined && String(date).trim() !== '' && (!record.incomingDate || isNaN(record.incomingDate.getTime()))) {
            record.errors.push("INVALID DATE");
        }

        // Validation checks for quantities: optional, only error if provided and not a valid number
        const boxRaw = rowData[4];
        const qtyRaw = rowData[5];
        const totalQtyRaw = rowData[6];

        if (boxRaw !== null && boxRaw !== undefined && String(boxRaw).trim() !== '' && isNaN(parseFloat(boxRaw))) {
            record.errors.push("INVALID BOX");
        }

        if (qtyRaw !== null && qtyRaw !== undefined && String(qtyRaw).trim() !== '' && isNaN(parseFloat(qtyRaw))) {
            record.errors.push("INVALID QTY");
        }

        if (totalQtyRaw !== null && totalQtyRaw !== undefined && String(totalQtyRaw).trim() !== '' && isNaN(parseFloat(totalQtyRaw))) {
            record.errors.push("INVALID TOTAL QTY");
        }

        // BOTTLE RESOLUTION via shared tolerant matcher (exact -> normalized -> strict fuzzy)
        if (bottleNameText) {
            const rowBottleText = bottleNameText.trim().replace(/\s+/g, ' ');
            
            // Extract washing suffix BEFORE matching against master
            const washingNormalized = normalizeWashingVariant(rowBottleText);
            const baseBottleName = washingNormalized.baseBottleName;
            const isWashing = washingNormalized.isWashing;
            
            const rowMatch = matchBottleNameFromMaster(baseBottleName, allBottles);

            if (!rowMatch.unmatched && rowMatch.matchedBottle) {
                const matchedBottle = rowMatch.matchedBottle;
                record.bottleNameRaw = matchedBottle.plainBottleName || matchedBottle.bottleName || baseBottleName;
                record.bottleId = matchedBottle._id ? String(matchedBottle._id) : null;
                record.isWashing = isWashing;
                if (rowMatch.matchNote) {
                    record.matchNote = rowMatch.matchNote;
                }
            } else {
                record.bottleNameRaw = baseBottleName;
                record.isWashing = isWashing;
                if (rowMatch.suggestedBottles?.length > 0) {
                    record.suggestedBottles = rowMatch.suggestedBottles;
                }
                record.errors.push(rowMatch.ambiguous
                    ? `Bottle "${baseBottleName}": ${rowMatch.suggestion}`
                    : `Bottle "${baseBottleName}": bottle not found in master`);
            }
        } else {
            // Column D is empty: keep today's behaviour exactly
            record.bottleNameRaw = (sheetBottleId && sheetBottleId !== 'MISSING') ? sheetBottleId : (sheetName || 'MISSING');
            if (!sheetBottleId || sheetBottleId === 'MISSING') {
                record.errors.push(sheetBottleMatch?.ambiguous
                    ? `Sheet "${sheetName}": ${sheetBottleMatch.suggestion}`
                    : `Sheet "${sheetName}": bottle not found in master`);
            } else if (sheetBottleMatch?.matchNote) {
                record.matchNote = sheetBottleMatch.matchNote;
            }
        }
    }

    record.isValid = record.errors.length === 0;
    return record;
};

/**
 * Parse SHRENO format (cols A-J for Incoming)
 * 
 * CRITICAL: Bottle identity is resolved from SHEET NAME for ALL rows, not per-row lookup.
 * The description in column E is descriptive text within that bottle's sheet and is NOT
 * used for bottle identity resolution. This ensures consistent per-bottle-sheet processing.
 */
const parseShrenoIncoming = (rowData, rowIndex, allBottles, sheetName = null, sheetBottleId = null, sheetBottleMatch = null) => {
    // Columns: A(SR NO) B(PO DATE) C(PO NO) D(PO ORDER QTY) E(DESCRIPTION) F(DATE) G(CHALLAN NO) H(NO OF BOX) I(QTY) J(INCOMING QTY)
    const srNo = String(rowData[0] || '').trim();
    const poDate = rowData[1];
    const poNo = String(rowData[2] || '').trim();
    const poOrderQty = rowData[3];
    const description = String(rowData[4] || '').trim();
    const incomingDate = rowData[5];
    const challanNo = String(rowData[6] || '').trim();
    const noOfBox = rowData[7];
    const qty = rowData[8];
    const incomingQty = rowData[9];

    // DIAGNOSTIC LOGGING: Trace raw cell values for debugging combined sheet issues
    if (rowIndex < 10 || rowIndex % 5 === 0) { // Log first 10 rows and every 5th row after

    }

    const record = {
        excelRowNumber: rowIndex + 1,
        isValid: true,
        errors: [],
        isContinuationRow: false,
        sourceFormat: 'SHRENO',
        recordType: 'INCOMING'
    };

    // Check if this is an "OLD STOCK" opening balance row (special marker in description column)
    const isOldStock = description.toUpperCase() === 'OLD STOCK';
    record.isOpeningBalance = isOldStock;

    // Validate SR.NO (serial number) - only error if provided and not a number
    if (srNo && isNaN(parseInt(srNo))) {
        record.errors.push("INVALID SR.NO");
    }

    // CRITICAL: Reject rows where description column contains known summary labels
    const summaryLabelsInDescCol = [
        'PLAIN BOTTLE AVL',
        'PLAIN BOTTLE AVAILABLE',
        'PLAIN JAR AVL',
        'PLAIN JAR AVAILABLE',
        'TOTAL',
        'SUB TOTAL',
        'NET TOTAL',
        'GRAND TOTAL',
        'TOTAL INCOMING',
        'TOTAL DISPATCH',
        'COATED',
        'COATING OK',
        'READY TO DISPATCH',
        'SAMPLE',
        'SAMPLES',
        'SAMPLS',
        'PROCESS REJECTION/BROKEN',
        'PLAIN REJECTION/BROKEN',
        'BOTTLE PROBLEM',
        'REJECTION/BROKEN',
        'REJECTION / BROKEN',
        'PENDING ORDER',
        'PENDING ORDERS',
        'SHAYONA USE',
        'AROMA USE'
    ];
    
    const descriptionUpper = description.toUpperCase();
    if (descriptionUpper && summaryLabelsInDescCol.includes(descriptionUpper)) {
        record.errors.push(`Summary label "${description}" found in description column - this row contains stock position summary, not a data row`);
        record.isValid = false;
        return record;
    }

    if (isOldStock) {
        // OLD STOCK rows: no date/challan required
        record.poDate = null;
        record.poNo = null;
        record.poOrderQty = null;
        record.incomingDate = null;
        record.challanNo = 'OLD STOCK';
        record.noOfBox = 0;
        record.qty = 0;
        record.totalQty = !isNaN(parseFloat(incomingQty)) ? parseFloat(incomingQty) : 0;

        // Keep today's behaviour exactly for OLD STOCK:
        record.bottleNameRaw = (sheetBottleId && sheetBottleId !== 'MISSING') ? sheetBottleId : (sheetName || 'MISSING');
        if (!sheetBottleId || sheetBottleId === 'MISSING') {
            record.errors.push(sheetBottleMatch?.ambiguous
                ? `Sheet "${sheetName}": ${sheetBottleMatch.suggestion}`
                : `Sheet "${sheetName}": bottle not found in master`);
        } else if (sheetBottleMatch?.matchNote) {
            record.matchNote = sheetBottleMatch.matchNote;
        }
    } else {
        // Normal challan-based incoming row
        record.poDate = parseDate(poDate);
        record.poNo = poNo || null;
        record.poOrderQty = !isNaN(parseFloat(poOrderQty)) ? parseFloat(poOrderQty) : null;
        
        record.incomingDate = parseDate(incomingDate);
        record.challanNo = challanNo || null;
        record.noOfBox = !isNaN(parseFloat(noOfBox)) ? parseFloat(noOfBox) : 0;
        record.qty = !isNaN(parseFloat(qty)) ? parseFloat(qty) : 0;
        record.totalQty = !isNaN(parseFloat(incomingQty)) ? parseFloat(incomingQty) : (record.noOfBox * record.qty);

        // BOTTLE RESOLUTION via shared tolerant matcher:
        if (description) {
            const rowBottleText = description.trim().replace(/\s+/g, ' ');
            const rowMatch = matchBottleNameFromMaster(rowBottleText, allBottles);

            if (!rowMatch.unmatched && rowMatch.matchedBottle) {
                const matchedBottle = rowMatch.matchedBottle;
                record.bottleNameRaw = matchedBottle.plainBottleName || matchedBottle.bottleName || rowBottleText;
                record.bottleId = matchedBottle._id ? String(matchedBottle._id) : null;
                if (rowMatch.matchNote) {
                    record.matchNote = rowMatch.matchNote;
                }
            } else {
                record.bottleNameRaw = rowBottleText;
                if (rowMatch.suggestedBottles?.length > 0) {
                    record.suggestedBottles = rowMatch.suggestedBottles;
                }
                record.errors.push(rowMatch.ambiguous
                    ? `Bottle "${rowBottleText}": ${rowMatch.suggestion}`
                    : `Bottle "${rowBottleText}": bottle not found in master`);
            }
        } else {
            record.bottleNameRaw = (sheetBottleId && sheetBottleId !== 'MISSING') ? sheetBottleId : (sheetName || 'MISSING');
            if (!sheetBottleId || sheetBottleId === 'MISSING') {
                record.errors.push(sheetBottleMatch?.ambiguous
                    ? `Sheet "${sheetName}": ${sheetBottleMatch.suggestion}`
                    : `Sheet "${sheetName}": bottle not found in master`);
            } else if (sheetBottleMatch?.matchNote) {
                record.matchNote = sheetBottleMatch.matchNote;
            }
        }

        // Validation checks for PO fields: optional, only error if provided but invalid
        const poDatRaw = rowData[1];
        const poOrderQtyRaw = rowData[3];

        if (poDatRaw !== null && poDatRaw !== undefined && String(poDatRaw).trim() !== '' && (!record.poDate || isNaN(record.poDate.getTime()))) {
            record.errors.push("INVALID PO DATE");
        }

        if (poOrderQtyRaw !== null && poOrderQtyRaw !== undefined && String(poOrderQtyRaw).trim() !== '' && (isNaN(parseFloat(poOrderQtyRaw)) || parseFloat(poOrderQtyRaw) < 0)) {
            record.errors.push("INVALID PO QUANTITY");
        }

        // Validation checks for incoming date: optional, only error if provided but invalid
        const incomingDateRaw = rowData[5];
        if (incomingDateRaw !== null && incomingDateRaw !== undefined && String(incomingDateRaw).trim() !== '' && (!record.incomingDate || isNaN(record.incomingDate.getTime()))) {
            record.errors.push("INVALID DATE");
        }

        // Validation checks for quantities: optional, only error if provided and not a valid number
        const boxRaw = rowData[7];
        const qtyRaw = rowData[8];
        const incomingQtyRaw = rowData[9];

        if (boxRaw !== null && boxRaw !== undefined && String(boxRaw).trim() !== '' && isNaN(parseFloat(boxRaw))) {
            record.errors.push("INVALID BOX");
        }

        if (qtyRaw !== null && qtyRaw !== undefined && String(qtyRaw).trim() !== '' && isNaN(parseFloat(qtyRaw))) {
            record.errors.push("INVALID QTY");
        }

        if (incomingQtyRaw !== null && incomingQtyRaw !== undefined && String(incomingQtyRaw).trim() !== '' && isNaN(parseFloat(incomingQtyRaw))) {
            record.errors.push("INVALID INCOMING QTY");
        }
    }

    record.isValid = record.errors.length === 0;
    return record;
};

/**
 * Import Preview
 */

/**
 * Parse cell number from Excel value
 */
const parseCellNumber = (val) => {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number') return isNaN(val) ? null : val;
    const cleaned = String(val).replace(/,/g, '').trim();
    const num = Number(cleaned);
    return isNaN(num) ? null : num;
};

/**
 * Extract 8-line stock position block from an Excel sheet
 * TPP format: Column D has labels, Column E has values. PLAIN BOTTLE AVL = opening live stock.
 * SHRENO format: Column M has labels, Column N has values. Opening stock = TOTAL INCOMING - TOTAL DISPATCH.
 */
const extractStockPositionBlock = (sheet, sheetFormat = 'DEFAULT') => {
    if (!sheet) return null;
    const rows = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: null });
    const block = {
        totalDispatch: null,
        coated: null,
        readyToDispatch: null,
        pendingOrders: null,
        shayonaUse: null,
        plainBottleAvailable: null,
        plainRejectionBroken: null,
        processRejectionBroken: null,
        totalIncoming: null,
        sample: null,
        cellsUsed: {}
    };

    let foundAny = false;
    for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!row || !Array.isArray(row)) continue;
        for (let c = 0; c < row.length; c++) {
            const rawText = String(row[c] || '').trim().toUpperCase().replace(/\s+/g, ' ');
            if (!rawText) continue;

            let key = null;
            if (rawText === 'TOTAL DISPATCH') key = 'totalDispatch';
            else if (rawText === 'COATED' || rawText === 'COATING OK') key = 'coated';
            else if (rawText === 'READY TO DISPATCH') key = 'readyToDispatch';
            else if (rawText === 'PENDING ORDER' || rawText === 'PENDING ORDERS') key = 'pendingOrders';
            else if (rawText === 'SHAYONA USE' || rawText === 'AROMA USE') key = 'shayonaUse';
            else if (rawText === 'PLAIN BOTTLE AVL' || rawText === 'PLAIN BOTTLE AVAILABLE' || rawText === 'PLAIN JAR AVL' || rawText === 'PLAIN JAR AVAILABLE') key = 'plainBottleAvailable';
            else if (rawText === 'PLAIN REJECTION/BROKEN' || rawText.includes('PLAIN REJECTION') || rawText === 'BOTTLE PROBLEM') key = 'plainRejectionBroken';
            else if (rawText === 'PROCESS REJECTION/BROKEN' || rawText.includes('PROCESS REJECTION') || rawText.includes('PROCESS REJ/') || rawText.includes('COATING REJECTION') || rawText.includes('PRINTING REJECTION')) key = 'processRejectionBroken';
            else if (rawText === 'REJECTION/BROKEN' || rawText === 'REJECTION / BROKEN') key = 'plainRejectionBroken';
            else if (rawText === 'TOTAL INCOMING') key = 'totalIncoming';
            else if (rawText === 'SAMPLE' || rawText === 'SAMPLES' || rawText === 'SAMPLS') key = 'sample';

            if (key && (block[key] === null || key === 'processRejectionBroken')) {
                // In both formats the value is immediately in the next column (c + 1)
                const cellVal = row[c + 1];
                const parsed = parseCellNumber(cellVal);
                if (block[key] === null) {
                    block[key] = parsed;
                    const colLetter = xlsx.utils.encode_col(c + 1);
                    block.cellsUsed[key] = colLetter + (r + 1);
                } else if (parsed !== null) {
                    block[key] += parsed;
                }
                if (parsed !== null) {
                    foundAny = true;
                }
            }
        }
    }

    let openingQty = null;
    if (sheetFormat === 'SHRENO') {
        if (block.plainBottleAvailable !== null) {
            openingQty = block.plainBottleAvailable;
        } else if (block.totalIncoming !== null || block.totalDispatch !== null) {
            openingQty = (block.totalIncoming || 0) - (block.totalDispatch || 0);
        }
    } else {
        if (block.plainBottleAvailable !== null) {
            openingQty = block.plainBottleAvailable;
        }
    }

    return {
        block,
        openingQty,
        foundAny,
        cellsUsed: block.cellsUsed
    };
};

const SNAPSHOT_NUMERIC_KEYS = [
    'totalDispatch',
    'coated',
    'readyToDispatch',
    'pendingOrders',
    'shayonaUse',
    'plainBottleAvailable',
    'plainRejectionBroken',
    'processRejectionBroken',
    'totalIncoming',
    'sample'
];

const pickNumericSnapshotFields = (rawSnapshot) => {
    const clean = {};
    if (!rawSnapshot || typeof rawSnapshot !== 'object') return clean;
    for (const k of SNAPSHOT_NUMERIC_KEYS) {
        const val = rawSnapshot[k];
        if (val !== null && val !== undefined && val !== '' && !isNaN(Number(val))) {
            clean[k] = Number(val);
        }
    }
    return clean;
};

const resolveCanonicalBottlePerBoxDoc = (bottleRef, bottleName, rawBottlePerBoxes = [], rawBottleSpecs = []) => {
    const refStr = bottleRef ? String(bottleRef._id || bottleRef).trim() : '';
    if (refStr) {
        const byId = rawBottlePerBoxes.find(b => String(b._id) === refStr);
        if (byId) return byId;
    }

    let nameToMatch = bottleName || '';
    if (!nameToMatch && refStr) {
        const specDoc = rawBottleSpecs.find(s => String(s._id) === refStr);
        if (specDoc && specDoc.bottleName) {
            nameToMatch = specDoc.bottleName;
        }
    }
    if (!nameToMatch) return null;

    const match = matchBottleNameFromMaster(nameToMatch, rawBottlePerBoxes);
    if (match && !match.unmatched && match.bottleName && match.bottleName !== 'MISSING') {
        return match.matchedBottle || rawBottlePerBoxes.find(b => b.bottleName === match.bottleName) || null;
    }
    return null;
};

const getDefaultOpeningBottle = async (bottle, rawBottlePerBoxes = []) => {
    if (!bottle?._id) return { bottle, connectedBottleIds: [] };
    const canonicalBottle = resolveCanonicalBottlePerBoxDoc(
        bottle._id,
        bottle.plainBottleName || bottle.bottleName,
        rawBottlePerBoxes
    ) || bottle;
    const connection = await BottleConnection.findOne({
        bottles: canonicalBottle._id,
        isDeleted: { $ne: true }
    })
        .populate('bottles', 'plainBottleName bottleName bottleNames')
        .lean();
    const members = (connection?.bottles || []).filter(member => member && !member.isDeleted);
    const connectedBottleIds = members.length > 1
        ? members.map(member => member._id)
        : [canonicalBottle._id];
    return {
        bottle: members[0] || canonicalBottle,
        connectedBottleIds
    };
};

const upsertOpeningStockItems = async ({ openingItems = [], commitCompanyId, fileAsOfDate, fileName, userId, req }) => {
    if (!commitCompanyId || !Array.isArray(openingItems) || openingItems.length === 0) {
        return { totalOpeningsSaved: 0, totalOpeningsReplaced: 0 };
    }

    const [rawBottlePerBoxes, rawBottleSpecs] = await Promise.all([
        BottlePerBox.find({ isDeleted: { $ne: true } }).lean(),
        BottleSpec.find({ isDeleted: { $ne: true } }).select('_id bottleName').lean()
    ]);

    const lastOpeningByBottle = new Map();
    for (const opItem of openingItems) {
        if (!opItem) continue;
        const canonicalBpb = resolveCanonicalBottlePerBoxDoc(
            opItem.bottleId,
            opItem.plainBottleName || opItem.bottleName || opItem.sheetName,
            rawBottlePerBoxes,
            rawBottleSpecs
        );
        const openingTarget = canonicalBpb
            ? await getDefaultOpeningBottle(canonicalBpb, rawBottlePerBoxes)
            : { bottle: null, connectedBottleIds: [] };
        const targetBottle = openingTarget.bottle || canonicalBpb;
        const resolvedBottleId = targetBottle ? targetBottle._id.toString() : (opItem.bottleId ? String(opItem.bottleId) : '');
        if (!resolvedBottleId || !mongoose.Types.ObjectId.isValid(resolvedBottleId)) continue;

        const rawQty = opItem.openingQty;
        const hasNumericQty = rawQty !== null && rawQty !== undefined && rawQty !== '' && !isNaN(Number(rawQty));
        const nonNullSnapshot = pickNumericSnapshotFields(opItem.stockPosition || opItem.snapshot || {});
        if (!hasNumericQty && Object.keys(nonNullSnapshot).length === 0) continue;

        lastOpeningByBottle.set(resolvedBottleId, {
            ...opItem,
            bottleId: resolvedBottleId,
            bottleName: targetBottle ? (targetBottle.bottleName || targetBottle.plainBottleName) : opItem.bottleName,
            plainBottleName: targetBottle ? (targetBottle.plainBottleName || targetBottle.bottleName) : (opItem.plainBottleName || opItem.bottleName),
            connectedBottleIds: openingTarget.connectedBottleIds,
            openingQty: hasNumericQty ? Number(rawQty) : null,
            hasNumericQty,
            nonNullSnapshot
        });
    }

    let totalOpeningsSaved = 0;
    let totalOpeningsReplaced = 0;

    for (const opItem of lastOpeningByBottle.values()) {
        const companyObjId = new mongoose.Types.ObjectId(commitCompanyId);
        const bottleObjId = new mongoose.Types.ObjectId(opItem.bottleId);
        const groupBottleIds = Array.isArray(opItem.connectedBottleIds) && opItem.connectedBottleIds.length > 0
            ? opItem.connectedBottleIds.map(id => new mongoose.Types.ObjectId(id))
            : [bottleObjId];
        const groupBottleIdStrings = new Set(groupBottleIds.map(id => String(id)));
        const groupBottleNames = new Set(
            rawBottlePerBoxes
                .filter(bottle => groupBottleIdStrings.has(String(bottle._id)))
                .flatMap(bottle => [bottle.bottleName, bottle.plainBottleName, ...(bottle.bottleNames || [])])
                .filter(Boolean)
                .map(name => name.trim().toLowerCase())
        );
        groupBottleNames.add(String(opItem.bottleName || '').trim().toLowerCase());
        groupBottleNames.add(String(opItem.plainBottleName || '').trim().toLowerCase());
        const matchingSpecIds = rawBottleSpecs
            .filter(s => s.bottleName && groupBottleNames.has(s.bottleName.trim().toLowerCase()))
            .map(s => s._id);

        const existingActive = await OpeningStock.findOne({
            company: companyObjId,
            bottleId: { $in: [...groupBottleIds, ...matchingSpecIds] },
            isActive: true
        }).sort({ updatedAt: -1 });

        const importNow = new Date();
        let savedOpeningId;
        if (existingActive) {
            const mergedSnapshot = {
                ...(existingActive.snapshot && typeof existingActive.snapshot.toObject === 'function'
                    ? existingActive.snapshot.toObject()
                    : (existingActive.snapshot || {})),
                ...opItem.nonNullSnapshot
            };
            await OpeningStock.collection.updateOne(
                { _id: existingActive._id },
                {
                    $set: {
                        bottleId: bottleObjId,
                        bottleName: opItem.bottleName,
                        canonicalPlainBottle: opItem.plainBottleName || opItem.bottleName,
                        qty: opItem.hasNumericQty ? opItem.openingQty : Number(existingActive.qty || 0),
                        asOfDate: new Date(fileAsOfDate || importNow),
                        sourceFileName: fileName || 'EXCEL_IMPORT',
                        snapshot: mergedSnapshot,
                        createdAt: importNow,
                        updatedAt: importNow,
                        importedAt: importNow
                    }
                }
            );
            savedOpeningId = existingActive._id;
            totalOpeningsSaved++;
            totalOpeningsReplaced++;
        } else {
            const newOpening = new OpeningStock({
                company: companyObjId,
                bottleId: bottleObjId,
                bottleName: opItem.bottleName,
                canonicalPlainBottle: opItem.plainBottleName || opItem.bottleName,
                qty: opItem.hasNumericQty ? opItem.openingQty : 0,
                asOfDate: new Date(fileAsOfDate || importNow),
                sourceFileName: fileName || 'EXCEL_IMPORT',
                snapshot: opItem.nonNullSnapshot,
                createdBy: userId || null,
                isActive: true,
                createdAt: importNow,
                updatedAt: importNow,
                importedAt: importNow
            });
            await newOpening.save();
            await OpeningStock.updateOne(
                { _id: newOpening._id },
                { $set: { createdAt: importNow, importedAt: importNow } }
            );
            savedOpeningId = newOpening._id;
            totalOpeningsSaved++;
        }

        if (groupBottleIds.length > 1) {
            await OpeningStock.updateMany(
                {
                    company: companyObjId,
                    bottleId: { $in: [...groupBottleIds, ...matchingSpecIds] },
                    isActive: true,
                    _id: { $ne: savedOpeningId }
                },
                { $set: { isActive: false, replacedAt: importNow, replacedBy: userId || null } }
            );
        }

        if (opItem.hasNumericQty) {
            await recomputePlainStock(opItem.bottleId, commitCompanyId, userId, req);
        }
    }

    return { totalOpeningsSaved, totalOpeningsReplaced };
};

exports.importPreview = async (req, res) => {

    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ success: false, message: 'No file uploaded' });
        }

        const fileBuffer = req.file.buffer;
        const workbook = xlsx.read(fileBuffer, { type: 'buffer' });

        const allCompanies = await Company.find({ isDeleted: { $ne: true } }).lean();
        const rawBottles = await BottlePerBox.find({ isDeleted: { $ne: true } }).lean();

        // Pre-detect format from all sheets to determine company
        let hasShrenoFormat = false;
        for (const sheetName of workbook.SheetNames) {
            const sheet = workbook.Sheets[sheetName];
            const data = xlsx.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: null });
            const row1Text = (data && data[0])
                ? data[0].map(cell => String(cell || '').trim().toUpperCase()).join(' ')
                : '';
            if (row1Text.includes('SHRENO')) {
                hasShrenoFormat = true;
                break;
            }
            if (sheet && sheet['!ref']) {
                const maxR = xlsx.utils.decode_range(sheet['!ref']).e.r;
                if (detectShrenoIncomingHeader(sheet, maxR).isShrenoHeader) {
                    hasShrenoFormat = true;
                    break;
                }
            }
        }

        // Resolve target company:
        // 1. Explicit company match in uploaded filename (e.g. mcnore -> MCNORE, pgp -> PGP GLASS JAMBUSAR)
        // 2. Requested companyId (when imported from inside a company's list page without company in filename)
        // 3. SHRENO row-1 marker fallback when neither filename nor requestedCompanyId matched
        const companyTarget = resolveImportTargetCompany({
            filename: req.file.originalname,
            requestedCompanyId: req.body?.companyId,
            companies: allCompanies,
            fallbackSheetCompanyName: hasShrenoFormat ? 'SHRENO' : null
        });

        if (!companyTarget.company) {
            return res.status(400).json({
                success: false,
                message: `Could not identify company from file name "${req.file.originalname}". Please include the company name in the file name (e.g. MCNORE, PGP, TPP) or import from inside that company.`
            });
        }

        const resolvedCompany = { _id: companyTarget.company._id, name: companyTarget.company.name };
        const companyResolutionSource = companyTarget.source;

        // Use BottleSpec as the master source for imports, with BottlePerBox as fallback
        const allBottles = await getImportMasterBottles(resolvedCompany._id);

        const allRecords = [];

        // Parse sheets
        for (const sheetName of workbook.SheetNames) {
            const sheet = workbook.Sheets[sheetName];
            const data = xlsx.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: null });

            // CRITICAL: Detect format per-sheet from row 1 marker or 10-col SHRENO header, NOT from filename
            // FORMAT DETECTION: Binary choice - SHRENO or DEFAULT
            // SHRENO requires specific column schema (PO DATE, PO NO, PO ORDER QTY, DESCRIPTION, etc.)
            // All other companies use the same generic/default schema
            let sheetFormat = 'DEFAULT'; // Default schema for all non-SHRENO companies
            if (data && data[0]) {
                const row1 = data[0];
                const row1Text = row1.map(cell => String(cell || '').trim().toUpperCase()).join(' ');
                if (row1Text.includes('SHRENO')) {
                    sheetFormat = 'SHRENO';
                }
            }
            if (sheetFormat !== 'SHRENO' && sheet && sheet['!ref']) {
                const maxR = xlsx.utils.decode_range(sheet['!ref']).e.r;
                if (detectShrenoIncomingHeader(sheet, maxR).isShrenoHeader) {
                    sheetFormat = 'SHRENO';
                }
            }

            let incomingRecords = [];
            let sheetBottleId = 'MISSING';
            let sheetBottleMatch = { suggestedBottles: [] };
            let shrenoChecksum = null;
            let shrenoPoOnlyCount = 0;
            let hasSheetVehicleCol = false;
            const isPgpTarget = /pgp|pgpl/i.test(resolvedCompany?.name || '');
            let hasSheetPoCol = false;
            let defaultPoOnlyCount = 0;

            if (sheetFormat === 'SHRENO') {
                // Dedicated SHRENO parser: resolves !merges across A..J, reads every delivery row
                // (without requiring SR NO, PO NO, or DESCRIPTION), skips PO-only rows, stops before TOTAL row,
                // inherits PO fields & bottle description, and matches bottle master using TPP's multi-stage matcher.
                const shrenoParsed = parseShrenoWorksheet({
                    sheet,
                    sheetName,
                    exactBottles: allBottles,
                    resolvedCompany,
                    parseDate
                });
                incomingRecords = shrenoParsed.incomingRecords;
                shrenoChecksum = shrenoParsed.checksum;
                shrenoPoOnlyCount = shrenoParsed.poOnlyRowsCount;
                hasSheetVehicleCol = Boolean(shrenoParsed.hasVehicleNoColumn);
            } else {
            let headerRowIndex = -1;

            // Detect header row (DEFAULT/TPP format)
            for (let i = 0; i < Math.min(5, data.length); i++) {
                const row = data[i];
                if (row && row[0]) {
                    const colA = String(row[0] || '').trim().toUpperCase();
                    if (colA.includes('SR') && (colA.includes('NO') || colA === 'SR.')) {
                        headerRowIndex = i;
                        break;
                    }
                }
            }

            // Fallback: if not found in first 5 rows, assume row 3 (index 2)
            if (headerRowIndex === -1) {
                headerRowIndex = 2;
            }

            if (headerRowIndex === -1) continue;

            // Check raw worksheet header for a Vehicle No column or labelled cell above header (in incoming columns only)
            const sheetRef = sheet && sheet['!ref'] ? xlsx.utils.decode_range(sheet['!ref']) : null;
            const rawMaxRow = sheetRef ? sheetRef.e.r : 0;
            const rawMaxCol = sheetRef ? sheetRef.e.c : 0;
            let rawHeaderRowIdx = -1;
            if (sheetRef) {
                for (let r = 0; r <= Math.min(6, rawMaxRow); r++) {
                    const aTxt = String(getCellWithMerge(sheet, r, 0).value || '').trim().toUpperCase();
                    if (aTxt.includes('SR') && (aTxt.includes('NO') || aTxt === 'SR.')) {
                        rawHeaderRowIdx = r;
                        break;
                    }
                }
                if (rawHeaderRowIdx === -1) rawHeaderRowIdx = Math.min(headerRowIndex, rawMaxRow);
            }

            const defaultColMap = {};
            let defaultIncomingMaxCol = Math.min(rawMaxCol, 12);
            if (sheetRef && rawHeaderRowIdx !== -1) {
                const headerPatterns = {
                    srNo: /^sr\.?\s*no\.?$|^sr\.?$|^sl\.?\s*no\.?$/i,
                    poDate: /^p\.?\s*o\.?\s*date$/i,
                    poNo: /^p\.?\s*o\.?\s*no\.?$/i,
                    poOrderQty: /^p\.?\s*o\.?\s*(?:order\s*)?qty$/i,
                    date: /^(?:challan\s*)?date$/i,
                    challanNo: /^(?:challan|delivery)\s*(?:no\.?|number|#)?$/i,
                    vehicleNo: VEHICLE_HEADER_REGEX,
                    bottleName: /^(?:bottle\s*name|description|item\s*name|particulars)$/i,
                    box: /^(?:no\.?\s*of\s*box(?:es)?|box(?:es)?)$/i,
                    qty: /^qty$/i,
                    total: /^(?:total(?:\s*qty)?|incoming\s*qty)$/i
                };
                for (let c = 0; c <= Math.min(rawMaxCol, 15); c++) {
                    const hTxt = String(getCellWithMerge(sheet, rawHeaderRowIdx, c).value || '').trim().replace(/\s+/g, ' ');
                    if (!hTxt) continue;
                    if (c >= 6 && DISPATCH_SECTION_HEADER_REGEX.test(hTxt)) {
                        defaultIncomingMaxCol = c - 1;
                        break;
                    }
                    for (const [k, rx] of Object.entries(headerPatterns)) {
                        if (defaultColMap[k] === undefined && rx.test(hTxt)) {
                            defaultColMap[k] = c;
                            if (c > defaultIncomingMaxCol || defaultIncomingMaxCol === Math.min(rawMaxCol, 12)) {
                                // track highest incoming col seen cleanly below
                            }
                            break;
                        }
                    }
                }
                const mappedCols = Object.values(defaultColMap).filter(v => typeof v === 'number');
                if (mappedCols.length > 0) {
                    defaultIncomingMaxCol = Math.max(...mappedCols);
                }
            }

            const defaultLabelledVehicleNo = (sheetRef && rawHeaderRowIdx > 0)
                ? extractLabelledVehicleNo(sheet, rawHeaderRowIdx - 1, defaultIncomingMaxCol, getCellWithMerge)
                : '';
            hasSheetVehicleCol = defaultColMap.vehicleNo !== undefined || Boolean(defaultLabelledVehicleNo);
            hasSheetPoCol = defaultColMap.poDate !== undefined || defaultColMap.poNo !== undefined || defaultColMap.poOrderQty !== undefined;
            defaultPoOnlyCount = 0;

            if ((hasSheetVehicleCol || (isPgpTarget && hasSheetPoCol)) && sheetRef) {
                // Sheet has a Vehicle No column, labelled cell, or PGP PO columns: resolve columns dynamically & inherit per-challan/PO values
                sheetBottleMatch = matchBottleNameFromMaster(sheetName, allBottles);
                sheetBottleId = sheetBottleMatch.bottleName;

                const colSr = defaultColMap.srNo ?? 0;
                const colPoDate = defaultColMap.poDate ?? -1;
                const colPoNo = defaultColMap.poNo ?? -1;
                const colPoOrderQty = defaultColMap.poOrderQty ?? -1;
                const colDate = defaultColMap.date ?? -1;
                const colChallan = defaultColMap.challanNo ?? -1;
                const colVeh = defaultColMap.vehicleNo ?? -1;
                const colBottle = defaultColMap.bottleName ?? (colChallan !== -1 ? 3 : 3);
                const colBox = defaultColMap.box ?? 4;
                const colQty = defaultColMap.qty ?? 5;
                const colTotal = defaultColMap.total ?? 6;

                let endDataRow = rawMaxRow;
                for (let r = rawHeaderRowIdx + 1; r <= rawMaxRow; r++) {
                    let isTotalRow = false;
                    for (let c = 0; c <= defaultIncomingMaxCol; c++) {
                        const cellTxt = String(getCellWithMerge(sheet, r, c).value || '').trim().toUpperCase();
                        if (/^(?:GRAND\s*|SUB\s*|NET\s*)?TOTAL$/i.test(cellTxt)) {
                            isTotalRow = true;
                            break;
                        }
                    }
                    if (isTotalRow) {
                        endDataRow = r - 1;
                        break;
                    }
                }

                const footerLabelsSet = new Set([
                    'TOTAL', 'SUB TOTAL', 'NET TOTAL', 'GRAND TOTAL',
                    'TOTAL INCOMING', 'TOTAL DISPATCH', 'COATED',
                    'READY TO DISPATCH', 'PLAIN JAR AVL', 'SAMPLE',
                    'PROCESS REJECTION/BROKEN', 'PLAIN REJECTION/BROKEN'
                ]);
                const vehicleByChallan = new Map();
                let lastChallanNo = null;
                let lastDate = null;
                let lastVehicleNo = defaultLabelledVehicleNo || '';
                let lastBottleText = '';
                let lastPo = { poDate: null, poNo: null, poOrderQty: null };

                for (let r = rawHeaderRowIdx + 1; r <= endDataRow; r++) {
                    const srRaw = getCellWithMerge(sheet, r, colSr).value;
                    const poDateRaw = colPoDate !== -1 ? getCellWithMerge(sheet, r, colPoDate).value : null;
                    const poNoRaw = colPoNo !== -1 ? getCellWithMerge(sheet, r, colPoNo).value : null;
                    const poOrderQtyRaw = colPoOrderQty !== -1 ? getCellWithMerge(sheet, r, colPoOrderQty).value : null;
                    const dateRaw = colDate !== -1 ? getCellWithMerge(sheet, r, colDate).value : null;
                    const challanRaw = colChallan !== -1 ? getCellWithMerge(sheet, r, colChallan).value : null;
                    const vehRaw = colVeh !== -1 ? getCellWithMerge(sheet, r, colVeh).value : null;
                    const bottleRaw = colBottle !== -1 ? getCellWithMerge(sheet, r, colBottle).value : null;
                    const boxRaw = colBox !== -1 ? getCellWithMerge(sheet, r, colBox).value : null;
                    const qtyRaw = colQty !== -1 ? getCellWithMerge(sheet, r, colQty).value : null;
                    const totalRaw = colTotal !== -1 ? getCellWithMerge(sheet, r, colTotal).value : null;

                    const hasValCell = (v) => v !== undefined && v !== null && String(v).trim() !== '';
                    const incomingVals = [srRaw, poDateRaw, poNoRaw, poOrderQtyRaw, dateRaw, challanRaw, vehRaw, bottleRaw, boxRaw, qtyRaw, totalRaw];
                    if (!incomingVals.some(hasValCell)) continue;

                    const bottleText = hasValCell(bottleRaw) ? String(bottleRaw).trim() : '';
                    const srStr = hasValCell(srRaw) ? String(srRaw).trim() : '';
                    const rowUpper = incomingVals.map(v => String(v || '').trim().toUpperCase());
                    if (rowUpper.some(t => footerLabelsSet.has(t))) continue;
                    if (srStr.toUpperCase().startsWith('SR') && bottleText.toUpperCase().includes('BOTTLE')) continue;

                    const isOldStock = bottleText.toUpperCase() === 'OLD STOCK';
                    let effPoDate = null;
                    let effPoNo = null;
                    let effPoOrderQty = null;
                    let rowPoDateParsed = null;
                    let rowPoQtyNum = null;
                    if (isPgpTarget && hasSheetPoCol && !isOldStock) {
                        const rowHasPoNo = hasValCell(poNoRaw);
                        const rowHasPoDate = hasValCell(poDateRaw);
                        const rowHasPoQty = hasValCell(poOrderQtyRaw);
                        rowPoDateParsed = rowHasPoDate ? parseDate(poDateRaw) : null;
                        rowPoQtyNum = rowHasPoQty ? parseFloat(String(poOrderQtyRaw).replace(/,/g, '').trim()) : null;
                        const rowPoNoStr = rowHasPoNo ? String(poNoRaw).trim() : null;
                        if (rowHasPoNo || rowHasPoDate || rowHasPoQty) {
                            effPoDate = rowPoDateParsed;
                            effPoNo = rowPoNoStr;
                            effPoOrderQty = (rowPoQtyNum !== null && !isNaN(rowPoQtyNum) && rowPoQtyNum >= 0) ? rowPoQtyNum : null;
                            lastPo = { poDate: effPoDate, poNo: effPoNo, poOrderQty: effPoOrderQty };
                        } else {
                            effPoDate = lastPo.poDate;
                            effPoNo = lastPo.poNo;
                            effPoOrderQty = lastPo.poOrderQty;
                        }
                    }

                    const hasDeliveryVal =
                        hasValCell(dateRaw) || hasValCell(challanRaw) || hasValCell(vehRaw) ||
                        hasValCell(boxRaw) || hasValCell(qtyRaw) || hasValCell(totalRaw) || isOldStock;
                    if (!hasDeliveryVal) {
                        if (isPgpTarget && hasSheetPoCol && !isOldStock && (hasValCell(poDateRaw) || hasValCell(poNoRaw) || hasValCell(poOrderQtyRaw))) {
                            defaultPoOnlyCount++;
                        }
                        continue;
                    }

                    const isContinuation = !hasValCell(srRaw) && !isOldStock;
                    if (srStr && isNaN(parseInt(srStr, 10)) && !isOldStock) continue;

                    const challanStr = hasValCell(challanRaw) ? String(challanRaw).trim() : '';
                    const parsedRowDate = hasValCell(dateRaw) ? parseDate(dateRaw) : null;
                    const directVeh = normalizeVehicleNo(vehRaw);

                    const record = {
                        excelRowNumber: r + 1,
                        isValid: true,
                        errors: [],
                        isContinuationRow: isContinuation,
                        sourceFormat: 'TPP',
                        recordType: 'INCOMING',
                        isOpeningBalance: isOldStock,
                        poDate: isOldStock ? null : effPoDate,
                        poNo: isOldStock ? null : effPoNo,
                        poOrderQty: isOldStock ? null : effPoOrderQty,
                        bottleResolutionMethod: sheetBottleId !== 'MISSING' ? 'SHEET_LEVEL' : 'ROW_SELF',
                        companyId: resolvedCompany._id ? resolvedCompany._id.toString() : null,
                        companyName: resolvedCompany.name,
                        sheetName
                    };

                    if (isPgpTarget && hasSheetPoCol && !isOldStock) {
                        if (hasValCell(poDateRaw) && (!rowPoDateParsed || isNaN(rowPoDateParsed.getTime()))) {
                            record.errors.push("INVALID PO DATE");
                        }
                        if (hasValCell(poOrderQtyRaw) && (isNaN(rowPoQtyNum) || rowPoQtyNum < 0)) {
                            record.errors.push("INVALID PO QUANTITY");
                        }
                    }

                    if (isOldStock) {
                        record.incomingDate = null;
                        record.challanNo = 'OLD STOCK';
                        record.vehicleNo = null;
                        record.noOfBox = 0;
                        record.qty = 0;
                        record.totalQty = !isNaN(parseFloat(String(totalRaw ?? '').replace(/,/g, '')))
                            ? parseFloat(String(totalRaw).replace(/,/g, ''))
                            : 0;
                        record.bottleNameRaw = (sheetBottleId && sheetBottleId !== 'MISSING') ? sheetBottleId : (sheetName || 'MISSING');
                        if (!sheetBottleId || sheetBottleId === 'MISSING') {
                            record.errors.push(`Sheet "${sheetName}": bottle not found in master`);
                        }
                    } else {
                        let effChallan = challanStr || null;
                        let effDate = parsedRowDate;

                        if (isContinuation && !effChallan && !hasValCell(dateRaw) && (lastChallanNo || lastDate)) {
                            effChallan = lastChallanNo;
                            effDate = lastDate;
                        }

                        let effVeh = directVeh;
                        const chKey = effChallan ? effChallan.toUpperCase() : '';
                        if (effVeh) {
                            if (chKey) vehicleByChallan.set(chKey, effVeh);
                            lastVehicleNo = effVeh;
                        } else if (chKey && vehicleByChallan.has(chKey)) {
                            effVeh = vehicleByChallan.get(chKey);
                        } else if (isContinuation && !challanStr && !hasValCell(dateRaw) && lastVehicleNo) {
                            effVeh = lastVehicleNo;
                        } else if (defaultLabelledVehicleNo) {
                            effVeh = defaultLabelledVehicleNo;
                        } else {
                            effVeh = null;
                        }

                        if (effChallan) lastChallanNo = effChallan;
                        if (effDate) lastDate = effDate;
                        if (effVeh) lastVehicleNo = effVeh;

                        const parseNumCell = (v) => {
                            if (!hasValCell(v)) return null;
                            const n = parseFloat(String(v).replace(/,/g, '').trim());
                            return isNaN(n) ? NaN : n;
                        };
                        const boxNum = parseNumCell(boxRaw);
                        const qtyNum = parseNumCell(qtyRaw);
                        const totNum = parseNumCell(totalRaw);

                        record.incomingDate = effDate;
                        record.challanNo = effChallan;
                        record.vehicleNo = effVeh;
                        record.noOfBox = (boxNum !== null && !isNaN(boxNum)) ? boxNum : 0;
                        record.qty = (qtyNum !== null && !isNaN(qtyNum)) ? qtyNum : 0;
                        record.totalQty = (totNum !== null && !isNaN(totNum)) ? totNum : (record.noOfBox * record.qty);

                        if (hasValCell(dateRaw) && (!parsedRowDate || isNaN(parsedRowDate.getTime()))) {
                            record.errors.push("INVALID DATE");
                        }
                        if (hasValCell(boxRaw) && isNaN(boxNum)) record.errors.push("INVALID BOX");
                        if (hasValCell(qtyRaw) && isNaN(qtyNum)) record.errors.push("INVALID QTY");
                        if (hasValCell(totalRaw) && isNaN(totNum)) record.errors.push("INVALID TOTAL QTY");

                        const effectiveBottleText = bottleText || (isContinuation ? lastBottleText : '');
                        if (bottleText) lastBottleText = bottleText;
                        if (effectiveBottleText) {
                            const rowBottleText = effectiveBottleText.replace(/\s+/g, ' ');
                            const rowMatch = matchBottleNameFromMaster(rowBottleText, allBottles);
                            if (!rowMatch.unmatched && rowMatch.matchedBottle) {
                                const matchedBottle = rowMatch.matchedBottle;
                                record.bottleNameRaw = matchedBottle.plainBottleName || matchedBottle.bottleName || rowBottleText;
                                record.bottleId = matchedBottle._id ? String(matchedBottle._id) : null;
                                if (rowMatch.matchNote) {
                                    record.matchNote = rowMatch.matchNote;
                                }
                            } else {
                                record.bottleNameRaw = rowBottleText;
                                if (rowMatch.suggestedBottles?.length > 0) {
                                    record.suggestedBottles = rowMatch.suggestedBottles;
                                }
                                record.errors.push(rowMatch.ambiguous
                                    ? `Bottle "${rowBottleText}": ${rowMatch.suggestion}`
                                    : `Bottle "${rowBottleText}": bottle not found in master`);
                            }
                        } else {
                            record.bottleNameRaw = (sheetBottleId && sheetBottleId !== 'MISSING') ? sheetBottleId : (sheetName || 'MISSING');
                            if (!sheetBottleId || sheetBottleId === 'MISSING') {
                                record.errors.push(sheetBottleMatch?.ambiguous
                                    ? `Sheet "${sheetName}": ${sheetBottleMatch.suggestion}`
                                    : `Sheet "${sheetName}": bottle not found in master`);
                            } else if (sheetBottleMatch?.matchNote) {
                                record.matchNote = sheetBottleMatch.matchNote;
                            }
                        }
                    }

                    record.isValid = record.errors.length === 0;
                    incomingRecords.push(record);
                }
            } else {

            // OUTER → INNER FALLBACK LOGIC
            // Step 1: Try to match the sheet name to a master bottle
            sheetBottleMatch = matchBottleNameFromMaster(sheetName, allBottles);
            sheetBottleId = sheetBottleMatch.bottleName;
            let sheetBottleResolutionMethod = 'OUTER';



            // Step 2: If outer (sheet name) didn't match, we need to try inner (row text) fallback
            // First, collect all rows and attempt inner matching for each
            let innerRowResults = []; // Track {rowIndex, rowBottleId, bottleNameText, isOldStock}
            let distinctBottlesFound = new Set(); // Track unique bottles found via inner matching
            
            if (sheetBottleId === 'MISSING') {
                // Outer failed - try to match rows individually to understand what bottles are in this sheet

                for (let i = headerRowIndex + 1; i < data.length; i++) {
                    const row = data[i];
                    
                    // Get row bottle text based on format
                    let bottleNameText = '';
                    let isOldStock = false;
                    
                    if (sheetFormat === 'SHRENO') {
                        // SHRENO format: column E (index 4) has description
                        bottleNameText = String(row[4] || '').trim();
                    } else {
                        // DEFAULT format: column D (index 3) has bottle name
                        bottleNameText = String(row[3] || '').trim();
                    }
                    
                    isOldStock = bottleNameText.toUpperCase() === 'OLD STOCK';
                    
                    // Skip skippable rows
                    if (isSkippableRow(row)) {

                        continue;
                    }
                    
                    // Try to match this row's bottle text
                    const innerMatch = matchBottleNameFromMaster(bottleNameText, allBottles);
                    const innerBottleId = innerMatch.bottleName;
                    
                    innerRowResults.push({
                        rowIndex: i,
                        rowBottleId: innerBottleId,
                        bottleNameText: bottleNameText,
                        isOldStock: isOldStock,
                        isSkippable: isSkippableRow(row)
                    });

                    
                    // Track distinct bottles found (excluding MISSING)
                    if (innerBottleId !== 'MISSING' && !isOldStock) {
                        distinctBottlesFound.add(innerBottleId);
                    }
                }
                
                // IMPORTANT: Determine sheet-level bottle once from inner results
                // If exactly one distinct bottle was found across all rows, use it for the entire sheet

                
                if (distinctBottlesFound.size === 1) {
                    sheetBottleId = Array.from(distinctBottlesFound)[0];
                    sheetBottleResolutionMethod = 'INNER_FALLBACK_SINGLE';


                } else if (distinctBottlesFound.size > 1) {
                    // Multiple distinct bottles found - this is ambiguous, leave as MISSING
                    // Rows with their own matching text will resolve to their text; others remain MISSING
                    sheetBottleResolutionMethod = 'INNER_AMBIGUOUS';

                } else {
                    // No bottles found in any row
                    sheetBottleResolutionMethod = 'INNER_NONE';

                }
            }

            // Parse data rows (starting after header)

            for (let i = headerRowIndex + 1; i < data.length; i++) {
                const row = data[i];
                
                // Log every row to track iteration
                const srNoVal = String(row[0] || '').trim();
                let bottleVal = '';
                if (sheetFormat === 'SHRENO') {
                    bottleVal = String(row[4] || '').trim();
                } else {
                    bottleVal = String(row[3] || '').trim();
                }
                

                
                // Skip blank padding rows and TOTAL rows
                if (isSkippableRow(row)) {

                    continue;
                }



                // **CRITICAL BOTTLE DETERMINATION PHASE:**
                // Step 1: If sheet has a pre-resolved bottle (from outer or inner matching), USE IT for all rows
                // Step 2: Otherwise, try per-row matching as fallback
                // This ensures once a sheet's bottle is known, ALL rows in that sheet inherit it
                
                let resolvedBottleId = sheetBottleId; // Start with sheet-level resolution
                let resolutionMethod = sheetBottleId !== 'MISSING' ? 'SHEET_LEVEL' : null;
                

                
                // If sheet-level bottle wasn't resolved, try per-row fallback logic
                if (sheetBottleId === 'MISSING') {
                    // Inner-loop fallback: use per-row and sheet-wide analysis
                    const rowResult = innerRowResults.find(r => r.rowIndex === i);
                    
                    if (rowResult && rowResult.rowBottleId !== 'MISSING') {
                        // Row's own bottle text matched
                        resolvedBottleId = rowResult.rowBottleId;
                        resolutionMethod = 'ROW_SELF';

                    } else if (distinctBottlesFound.size === 1) {
                        // Only one distinct bottle found across entire sheet - all rows inherit it
                        resolvedBottleId = Array.from(distinctBottlesFound)[0];
                        resolutionMethod = 'SHEET_FALLBACK_SINGLE';

                    } else if (distinctBottlesFound.size > 1) {
                        // Ambiguous - multiple bottles in sheet, can't pick one for rows with no text
                        resolvedBottleId = 'MISSING';
                        resolutionMethod = 'AMBIGUOUS';

                    } else {
                        // No bottles found anywhere - remain MISSING
                        resolvedBottleId = 'MISSING';
                        resolutionMethod = 'NO_BOTTLES';

                    }
                }

                let record;
                if (sheetFormat === 'SHRENO') {
                    // SHRENO-specific parser: 10-column schema with PO info
                    record = parseShrenoIncoming(row, i, allBottles, sheetName, resolvedBottleId, sheetBottleMatch);
                } else {
                    // DEFAULT parser: generic 7-column schema for all non-SHRENO companies
                    record = parseTppIncoming(row, i, allBottles, sheetName, resolvedBottleId, sheetBottleMatch);
                }

                // Add resolution method and format to record for debugging
                record.bottleResolutionMethod = resolutionMethod;
                record.sourceFormat = sheetFormat;
                
                record.companyId = resolvedCompany._id ? resolvedCompany._id.toString() : null;
                record.companyName = resolvedCompany.name;
                record.sheetName = sheetName;

                incomingRecords.push(record);

            }
                let lastTppDate = null;
                let lastTppChallan = null;
                let lastTppBottleNameRaw = null;
                let lastTppBottleId = null;
                for (let idx = 0; idx < incomingRecords.length; idx++) {
                    const r = incomingRecords[idx];
                    if (r.isOpeningBalance) continue;
                    if (!r.incomingDate && !r.challanNo && (lastTppDate || lastTppChallan)) {
                        r.incomingDate = lastTppDate;
                        r.challanNo = lastTppChallan;
                        r.isContinuationRow = true;
                        if ((!r.bottleNameRaw || r.bottleNameRaw === 'MISSING') && lastTppBottleNameRaw) {
                            r.bottleNameRaw = lastTppBottleNameRaw;
                            r.bottleId = lastTppBottleId || r.bottleId;
                            r.errors = (r.errors || []).filter(e => !e.includes('bottle not found in master'));
                            r.isValid = r.errors.length === 0;
                        }
                    } else {
                        if (r.incomingDate) lastTppDate = r.incomingDate;
                        if (r.challanNo) lastTppChallan = r.challanNo;
                        if (r.bottleNameRaw && r.bottleNameRaw !== 'MISSING') {
                            lastTppBottleNameRaw = r.bottleNameRaw;
                            lastTppBottleId = r.bottleId || null;
                        }
                    }
                }
            } // end unchanged DEFAULT/TPP branch without vehicle column
            } // end DEFAULT/TPP parser branch

            if (incomingRecords.length > 0) {
                // Resolve all candidate bottle names for this sheet
                const candidateBottleNames = new Set();
                if (sheetName) candidateBottleNames.add(sheetName.trim());
                if (sheetBottleId && sheetBottleId !== 'MISSING') candidateBottleNames.add(sheetBottleId.trim());

                // Find matching bottle document from allBottles
                const matchedBottleMaster = allBottles.find(b => 
                    (b.bottleName && candidateBottleNames.has(b.bottleName)) ||
                    (b.plainBottleName && candidateBottleNames.has(b.plainBottleName)) ||
                    (Array.isArray(b.bottleNames) && b.bottleNames.some(alias => candidateBottleNames.has(alias)))
                );

                if (matchedBottleMaster) {
                    if (matchedBottleMaster.plainBottleName) candidateBottleNames.add(matchedBottleMaster.plainBottleName);
                    if (matchedBottleMaster.bottleName) candidateBottleNames.add(matchedBottleMaster.bottleName);
                    if (Array.isArray(matchedBottleMaster.bottleNames)) {
                        matchedBottleMaster.bottleNames.forEach(n => { if (n) candidateBottleNames.add(n); });
                    }
                }

                // Also check if any record in incomingRecords has a resolved bottleNameRaw
                for (const r of incomingRecords) {
                    if (r.bottleNameRaw && r.bottleNameRaw !== 'MISSING') {
                        candidateBottleNames.add(r.bottleNameRaw);
                    }
                }

                // Collect bottle ObjectIds for querying existing INCOMING records (not lacquer/printing plans)
                const bottleDocIds = [];
                const pushBottleId = (idVal) => {
                    if (idVal && mongoose.Types.ObjectId.isValid(idVal) && !bottleDocIds.some(id => String(id) === String(idVal))) {
                        bottleDocIds.push(new mongoose.Types.ObjectId(idVal));
                    }
                };
                if (matchedBottleMaster?._id) pushBottleId(matchedBottleMaster._id);
                for (const r of incomingRecords) {
                    pushBottleId(r.bottleId);
                    const canonicalBpb = resolveCanonicalBottlePerBoxDoc(
                        r.bottleId,
                        r.bottleNameRaw,
                        rawBottles
                    );
                    if (canonicalBpb?._id) pushBottleId(canonicalBpb._id);
                }
                for (const b of allBottles) {
                    if (candidateBottleNames.has(b.bottleName) || candidateBottleNames.has(b.plainBottleName)) {
                        pushBottleId(b._id);
                    }
                }
                for (const b of rawBottles) {
                    if (candidateBottleNames.has(b.bottleName) || candidateBottleNames.has(b.plainBottleName)) {
                        pushBottleId(b._id);
                    }
                }

                const Incoming = require('../models/Incoming');
                let existingIncomings = [];
                if (bottleDocIds.length > 0) {
                    try {
                        const incomingQuery = {
                            isDeleted: false,
                            'items.bottleId': { $in: bottleDocIds }
                        };
                        if (resolvedCompany?._id) {
                            incomingQuery.billToId = resolvedCompany._id;
                        }
                        existingIncomings = await Incoming.find(incomingQuery).lean();
                    } catch (e) {
                        console.error('[INCOMING IMPORT PREVIEW] Error fetching existing incomings:', e.message);
                    }
                }

                let existingRecordsCount = 0;

                // For each record, check if it ALREADY exists in the Incoming database (duplicate check)
                for (const record of incomingRecords) {
                    record.existingPlans = '-';
                    record.isAlreadyImported = false;

                    if (!record.isValid) {
                        continue;
                    }

                    let isMatch = false;
                    const challan = record.challanNo ? String(record.challanNo).trim().toUpperCase() : null;
                    const recDate = record.incomingDate instanceof Date && !isNaN(record.incomingDate.getTime()) ? record.incomingDate : null;
                    const recTotal = Number(record.totalQty) || 0;
                    const rawRecBottleId = record.bottleId ? String(record.bottleId) : (allBottles.find(b => {
                        const targetNorm = String(record.bottleNameRaw || '').trim().replace(/\s+/g, ' ').toUpperCase();
                        const pName = String(b.plainBottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
                        if (pName === targetNorm) return true;
                        const bName = String(b.bottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
                        if (bName === targetNorm) return true;
                        if (Array.isArray(b.bottleNames)) {
                            return b.bottleNames.some(alias => String(alias || '').trim().replace(/\s+/g, ' ').toUpperCase() === targetNorm);
                        }
                        return false;
                    })?._id?.toString() || null);
                    const canonicalBpbForDup = resolveCanonicalBottlePerBoxDoc(
                        rawRecBottleId,
                        record.bottleNameRaw,
                        rawBottles
                    );
                    const recBottleId = canonicalBpbForDup?._id ? String(canonicalBpbForDup._id) : rawRecBottleId;

                    if (record.isOpeningBalance) {
                        for (const inc of existingIncomings) {
                            const incChallan = inc.deliveryNumber ? String(inc.deliveryNumber).trim().toUpperCase() : null;
                            const isEarlierImport = Boolean(inc.isImported) || inc.source === 'EXCEL_IMPORT';
                            const sameCompany = !record.companyId || !inc.billToId || String(inc.billToId) === String(record.companyId);
                            if (!sameCompany || !isEarlierImport || incChallan !== 'OLD STOCK') continue;

                            const hasMatchingOldStock = Array.isArray(inc.items) && inc.items.some(it => {
                                const itBottle = String(it.bottleId?._id || it.bottleId || '');
                                return recBottleId && String(recBottleId) === itBottle && Number(it.totalQty) === recTotal;
                            });
                            if (hasMatchingOldStock) {
                                isMatch = true;
                                break;
                            }
                        }
                    } else if (record.sourceFormat === 'SHRENO') {
                        const recBox = Number(record.noOfBox) || 0;
                        const recQty = Number(record.qty) || 0;
                        for (const inc of existingIncomings) {
                            const sameCompany = !record.companyId || !inc.billToId || String(inc.billToId) === String(record.companyId);
                            if (!sameCompany) continue;

                            const incChallan = inc.deliveryNumber ? String(inc.deliveryNumber).trim().toUpperCase() : null;
                            const hasMatchingItem = Array.isArray(inc.items) && inc.items.some(it => {
                                const itBottle = String(it.bottleId?._id || it.bottleId || '');
                                const isSameBottle = recBottleId && String(recBottleId) === itBottle;
                                return isSameBottle && Number(it.totalQty) === recTotal;
                            });
                            if (!hasMatchingItem) continue;

                            if (challan && incChallan && challan === incChallan) {
                                if (recDate && inc.documentDate) {
                                    const incDate = new Date(inc.documentDate);
                                    const sameDay = recDate.getUTCFullYear() === incDate.getUTCFullYear() &&
                                                    recDate.getUTCMonth() === incDate.getUTCMonth() &&
                                                    recDate.getUTCDate() === incDate.getUTCDate();
                                    if (sameDay) {
                                        isMatch = true;
                                        break;
                                    }
                                } else {
                                    isMatch = true;
                                    break;
                                }
                            } else if (!challan && !incChallan && recDate && inc.documentDate) {
                                const incDate = new Date(inc.documentDate);
                                const sameDay = recDate.getUTCFullYear() === incDate.getUTCFullYear() &&
                                                recDate.getUTCMonth() === incDate.getUTCMonth() &&
                                                recDate.getUTCDate() === incDate.getUTCDate();
                                if (sameDay) {
                                    isMatch = true;
                                    break;
                                }
                            } else if (!challan && !incChallan && !recDate) {
                                const isEarlierImport = Boolean(inc.isImported) || inc.source === 'EXCEL_IMPORT';
                                const hasExactMissingDateItem = Array.isArray(inc.items) && inc.items.some(it => {
                                    const itBottle = String(it.bottleId?._id || it.bottleId || '');
                                    return recBottleId && String(recBottleId) === itBottle &&
                                        Number(it.totalQty) === recTotal &&
                                        Number(it.box) === recBox &&
                                        Number(it.qty) === recQty;
                                });
                                const samePo = !record.poNo || !inc.poNo || String(record.poNo).trim() === String(inc.poNo).trim();
                                if (isEarlierImport && hasExactMissingDateItem && samePo) {
                                    isMatch = true;
                                    break;
                                }
                            }
                        }
                    } else {
                        for (const inc of existingIncomings) {
                            const incChallan = inc.deliveryNumber ? String(inc.deliveryNumber).trim().toUpperCase() : null;

                            const hasMatchingBottle = Array.isArray(inc.items) && inc.items.some(it => {
                                const itBottle = String(it.bottleId?._id || it.bottleId || '');
                                return recBottleId && String(recBottleId) === itBottle;
                            });

                            // Match Rule 1: Same challan / delivery number (when provided) and matching bottle
                            if (challan && incChallan && challan === incChallan && hasMatchingBottle) {
                                isMatch = true;
                                break;
                            }

                            // Match Rule 2: Same date and matching bottle totalQty
                            if (recDate && inc.documentDate) {
                                const incDate = new Date(inc.documentDate);
                                const sameDay = recDate.getUTCFullYear() === incDate.getUTCFullYear() &&
                                                recDate.getUTCMonth() === incDate.getUTCMonth() &&
                                                recDate.getUTCDate() === incDate.getUTCDate();
                                if (sameDay) {
                                    const hasMatchingItem = Array.isArray(inc.items) && inc.items.some(it => {
                                        const itBottle = String(it.bottleId?._id || it.bottleId || '');
                                        const isSameBottle = recBottleId && String(recBottleId) === itBottle;
                                        return isSameBottle && Number(it.totalQty) === recTotal;
                                    });
                                    if (hasMatchingItem) {
                                        isMatch = true;
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    if (isMatch) {
                        record.isAlreadyImported = true;
                        record.existingPlans = '1';
                        existingRecordsCount++;
                    }
                }

                const sheetSummary = {
                    sheetName,
                    incomingRecords,
                    totalRows: incomingRecords.length,
                    validRows: incomingRecords.filter(r => r.isValid).length,
                    invalidRows: incomingRecords.filter(r => !r.isValid).length,
                    existingRecordsCount: existingRecordsCount,
                    existingPlansCount: existingRecordsCount,
                    detectedFormat: sheetFormat,  // ADD: Format detected from row 1 marker
                    hasVehicleNoColumn: Boolean(hasSheetVehicleCol || incomingRecords.some(r => Boolean(r.vehicleNo && String(r.vehicleNo).trim()))),
                    hasPoColumns: Boolean(isPgpTarget && hasSheetPoCol),
                    poOnlyRowsCount: shrenoPoOnlyCount || defaultPoOnlyCount || 0,
                    checksum: shrenoChecksum || null,
                    invalidReasons: {},
                    bottleMatchDetails: null,
                    bottleResolutionMethod: sheetFormat === 'SHRENO' ? 'TPP_MATCHER' : (sheetBottleId !== 'MISSING' ? 'OUTER' : 'INNER_FALLBACK')
                };
                


                // If outer bottle matching failed (DEFAULT/TPP only), add suggestions from inner fallback
                if (sheetFormat !== 'SHRENO' && sheetBottleId === 'MISSING') {
                    // Collect distinct bottles found in rows
                    const distinctBottles = {};
                    for (const record of incomingRecords) {
                        if (record.bottleNameRaw && record.bottleNameRaw !== 'MISSING') {
                            if (!distinctBottles[record.bottleNameRaw]) {
                                // Find the bottle in allBottles to get plainBottleName
                                const bottle = allBottles.find(b => b.bottleName === record.bottleNameRaw);
                                distinctBottles[record.bottleNameRaw] = bottle ? bottle.plainBottleName || bottle.bottleName : record.bottleNameRaw;
                            }
                        }
                    }
                    
                    const distinctBottlesList = Object.entries(distinctBottles).map(([bottleName, plainBottleName]) => ({
                        bottleName,
                        plainBottleName
                    }));
                    
                    if (distinctBottlesList.length > 0) {
                        sheetSummary.bottleMatchDetails = {
                            status: 'inner_fallback_used',
                            searchText: sheetName,
                            resolutionMethod: 'INNER_FALLBACK',
                            suggestion: `Sheet name "${sheetName}" did not match a master bottle. Using bottles detected in rows: ${distinctBottlesList.map(b => b.plainBottleName).join(', ')}`,
                            detectedBottles: distinctBottlesList
                        };
                    }
                } else if (sheetBottleMatch.suggestedBottles && sheetBottleMatch.suggestedBottles.length > 0 && sheetBottleId === 'MISSING') {
                    // Original fuzzy matching suggestions (for completeness)
                    sheetSummary.bottleMatchDetails = {
                        status: 'ambiguous_or_unmatched',
                        searchText: sheetName,
                        suggestion: sheetBottleMatch.suggestion,
                        suggestedBottles: sheetBottleMatch.suggestedBottles.map(c => ({
                            bottleName: c.bottleName,
                            plainBottleName: c.plainBottleName,
                            similarity: (c.similarity * 100).toFixed(1) + '%'
                        }))
                    };
                }

                // Build invalid reasons
                for (const record of incomingRecords) {
                    if (!record.isValid) {
                        for (const err of record.errors) {
                            sheetSummary.invalidReasons[err] = (sheetSummary.invalidReasons[err] || 0) + 1;
                        }
                    }
                }

                allRecords.push(sheetSummary);
            }
        }

        // Collect distinct detected formats across all sheets
        const detectedFormats = new Set();
        for (const sheet of allRecords) {
            if (sheet.detectedFormat) {
                detectedFormats.add(sheet.detectedFormat);
            }
        }
        const detectedFormatsList = Array.from(detectedFormats).sort();



        // Opening stock preview collection
        const openingStockItems = [];
        const unmatchedSheets = [];
        const unreadableSheets = [];
        const defaultAsOfDate = new Date().toISOString().split('T')[0];

        for (const sheetName of workbook.SheetNames) {
            const sheet = workbook.Sheets[sheetName];
            const sheetSummary = allRecords.find(s => s.sheetName === sheetName);
            const sheetFormat = sheetSummary ? sheetSummary.detectedFormat : 'DEFAULT';
            const spResult = extractStockPositionBlock(sheet, sheetFormat);

            if (!spResult || !spResult.foundAny) {
                // If it was a skipped/empty sheet (like Sheet1 or empty), record as unreadable only if it had data
                if (sheetSummary) {
                    unreadableSheets.push({ sheetName, reason: 'Stock position block not found' });
                }
                continue;
            }

            // Find matched bottle for this sheet
            // Sheet's opening stock position belongs to the sheet's master bottle
            let matchedBottleDoc = null;
            let matchedOpeningTarget = null;
            const sheetMatch = matchBottleNameFromMaster(sheetName, allBottles);
            if (!sheetMatch.unmatched && sheetMatch.bottleName && sheetMatch.bottleName !== 'MISSING') {
                matchedBottleDoc = sheetMatch.matchedBottle || allBottles.find(b => b.bottleName === sheetMatch.bottleName);
            }
            if (!matchedBottleDoc) {
                const rawSheetMatch = matchBottleNameFromMaster(sheetName, rawBottles);
                if (!rawSheetMatch.unmatched && rawSheetMatch.bottleName && rawSheetMatch.bottleName !== 'MISSING') {
                    matchedBottleDoc = rawSheetMatch.matchedBottle || rawBottles.find(b => b.bottleName === rawSheetMatch.bottleName);
                }
            }

            const incomingBottleCandidates = [];
            const seenIncomingBottleIds = new Set();
            for (const record of sheetSummary?.incomingRecords || []) {
                if (!record.bottleNameRaw || record.bottleNameRaw === 'MISSING') continue;
                const candidate = resolveCanonicalBottlePerBoxDoc(
                    record.bottleId,
                    record.bottleNameRaw,
                    rawBottles
                ) || allBottles.find(b =>
                    String(b._id) === String(record.bottleId || '') ||
                    b.bottleName === record.bottleNameRaw ||
                    b.plainBottleName === record.bottleNameRaw ||
                    (Array.isArray(b.bottleNames) && b.bottleNames.includes(record.bottleNameRaw))
                );
                if (candidate && !seenIncomingBottleIds.has(String(candidate._id))) {
                    seenIncomingBottleIds.add(String(candidate._id));
                    incomingBottleCandidates.push(candidate);
                }
            }

            const connectedIncomingCandidates = [];
            for (const candidate of incomingBottleCandidates) {
                const openingTarget = await getDefaultOpeningBottle(candidate, rawBottles);
                if (openingTarget.connectedBottleIds.length > 1) {
                    connectedIncomingCandidates.push({ candidate, openingTarget });
                }
            }

            if (incomingBottleCandidates.length === 1) {
                matchedBottleDoc = incomingBottleCandidates[0];
                matchedOpeningTarget = connectedIncomingCandidates.find(
                    item => String(item.candidate._id) === String(matchedBottleDoc._id)
                )?.openingTarget || null;
            } else if (!matchedBottleDoc && connectedIncomingCandidates.length > 0) {
                const connectedGroupKeys = new Set(
                    connectedIncomingCandidates.map(item => item.openingTarget.connectedBottleIds.map(String).sort().join(':'))
                );
                if (connectedGroupKeys.size === 1) {
                    matchedBottleDoc = connectedIncomingCandidates[0].candidate;
                    matchedOpeningTarget = connectedIncomingCandidates[0].openingTarget;
                }
            }

            if (!matchedBottleDoc) {
                unmatchedSheets.push({
                    sheetName,
                    format: sheetFormat,
                    openingQty: spResult.openingQty,
                    stockPosition: spResult.block,
                    reason: 'Sheet does not match any master bottle'
                });
                continue;
            }

            const canonicalOpeningBpb = resolveCanonicalBottlePerBoxDoc(
                matchedBottleDoc._id,
                matchedBottleDoc.plainBottleName || matchedBottleDoc.bottleName || sheetName,
                rawBottles
            );
            const { bottle: defaultOpeningBottle, connectedBottleIds } = matchedOpeningTarget ||
                await getDefaultOpeningBottle(canonicalOpeningBpb || matchedBottleDoc, rawBottles);
            const openingBottleId = defaultOpeningBottle ? defaultOpeningBottle._id : matchedBottleDoc._id;
            const openingBottleName = defaultOpeningBottle
                ? (defaultOpeningBottle.bottleName || defaultOpeningBottle.plainBottleName)
                : matchedBottleDoc.bottleName;
            const openingPlainName = defaultOpeningBottle
                ? (defaultOpeningBottle.plainBottleName || defaultOpeningBottle.bottleName)
                : (matchedBottleDoc.plainBottleName || matchedBottleDoc.bottleName);

            // Check if active OpeningStock already exists (match canonical BottlePerBox._id or legacy BottleSpec._id)
            const existingActive = resolvedCompany._id ? await OpeningStock.findOne({
                company: resolvedCompany._id,
                bottleId: { $in: [...connectedBottleIds, openingBottleId, matchedBottleDoc._id] },
                isActive: true
            }).sort({ updatedAt: -1 }).lean() : null;

            const hasAnyNumericBlock = Object.keys(pickNumericSnapshotFields(spResult.block)).length > 0;

            openingStockItems.push({
                sheetName,
                bottleId: openingBottleId.toString(),
                bottleName: openingBottleName,
                plainBottleName: openingPlainName,
                connectedBottleIds: connectedBottleIds.map(id => String(id)),
                format: sheetFormat,
                openingQty: spResult.openingQty,
                stockPosition: spResult.block,
                cellsUsed: spResult.cellsUsed,
                currentActiveOpening: existingActive ? {
                    _id: existingActive._id.toString(),
                    qty: existingActive.qty,
                    asOfDate: existingActive.asOfDate,
                    createdAt: existingActive.createdAt,
                    sourceFileName: existingActive.sourceFileName
                } : null,
                hasExisting: Boolean(existingActive),
                replace: true, // Always replace existing across uploads (Prompt CU)
                status: (spResult.openingQty !== null || hasAnyNumericBlock) ? 'READY' : 'BLANK_IGNORED'
            });
        }

        return res.status(200).json({
            success: true,
            data: {
                fileName: req.file.originalname,
                companyName: resolvedCompany.name,
                companyId: resolvedCompany._id ? resolvedCompany._id.toString() : null,
                companyResolutionSource,
                detectedCompanies: detectedFormatsList.length > 0 ? detectedFormatsList : ['TPP'],
                totalRows: allRecords.reduce((acc, s) => acc + s.totalRows, 0),
                validRows: allRecords.reduce((acc, s) => acc + s.validRows, 0),
                invalidRows: allRecords.reduce((acc, s) => acc + s.invalidRows, 0),
                sheets: allRecords,
                openingStockPreview: {
                    asOfDate: defaultAsOfDate,
                    items: openingStockItems,
                    unmatchedSheets,
                    unreadableSheets
                }
            }
        });
    } catch (error) {
        console.error("[INCOMING IMPORT ERROR]", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * Import Commit - creates Incoming records and updates PlainBottleStock
 * Supports both SHRENO and DEFAULT format imports
 */
exports.commitImport = async (req, res) => {
    try {
        const { sheetsToImport } = req.body;

        if (!sheetsToImport || !Array.isArray(sheetsToImport)) {
            return res.status(400).json({ success: false, message: 'Invalid payload' });
        }


        
        // CRITICAL: Log the incoming payload structure
        let totalRecordsInPayload = 0;
        let totalValidRecordsInPayload = 0;
        for (const sheet of sheetsToImport) {
            const sheetValid = sheet.incomingRecords ? sheet.incomingRecords.filter(r => r.isValid).length : 0;
            totalRecordsInPayload += sheet.incomingRecords ? sheet.incomingRecords.length : 0;
            totalValidRecordsInPayload += sheetValid;

        }


        let totalIncomingImported = 0;
        let totalBottlesUpdated = 0;
        let totalSkipped = 0;
        let plansCreated = 0;
        const skippedRecords = []; // Track skipped records with reasons

        const allCompanies = await Company.find({ isDeleted: { $ne: true } }).lean();
        const rawBottles = await BottlePerBox.find({ isDeleted: { $ne: true } }).lean();

        let fallbackSheetCompanyId = req.body && req.body.companyId ? req.body.companyId : null;
        let hasShrenoFormatInCommit = false;
        for (const s of sheetsToImport) {
            if (!fallbackSheetCompanyId && s.incomingRecords && s.incomingRecords.length > 0) {
                const withComp = s.incomingRecords.find(r => r.companyId);
                if (withComp) fallbackSheetCompanyId = withComp.companyId;
            }
            if (s.detectedFormat === 'SHRENO' || s.incomingRecords?.some(r => r.sourceFormat === 'SHRENO')) {
                hasShrenoFormatInCommit = true;
            }
        }

        const commitTarget = resolveImportTargetCompany({
            filename: req.body?.fileName,
            requestedCompanyId: fallbackSheetCompanyId,
            companies: allCompanies,
            fallbackSheetCompanyName: hasShrenoFormatInCommit ? 'SHRENO' : null
        });

        if (!commitTarget.company) {
            return res.status(400).json({
                success: false,
                message: 'Could not determine target company for import commit. Please include the company name in the file name (e.g. MCNORE, PGP, TPP) or import from inside that company.'
            });
        }

        const authoritativeCompany = commitTarget.company;
        const authoritativeCompanyId = authoritativeCompany._id;
        const commitBottles = await getCompanyFilteredBottles(authoritativeCompanyId, allCompanies, rawBottles);

        for (const sheetData of sheetsToImport) {
            const { sheetName, incomingRecords } = sheetData;

            
            const validRecords = incomingRecords.filter(r => r.isValid);


            if (validRecords.length === 0) {

                continue;
            }

            // Resolve bottle IDs from names using authoritative company's filtered bottles (with all-master + BottleSpec fallback)
            const bottleNameToId = new Map();
            const allBottles = commitBottles;
            const expandedAllMasterBottles = rawBottles.map(expandBottleWithAliases);
            const allMasterBottleSpecs = await BottleSpec.find({ isDeleted: { $ne: true } }).select('_id bottleName plainBottle').lean();

            
            for (const record of validRecords) {
                if (!bottleNameToId.has(record.bottleNameRaw)) {
                    let bottle = null;
                    if (record.bottleId) {
                        bottle = allBottles.find(b => String(b._id) === String(record.bottleId))
                            || expandedAllMasterBottles.find(b => String(b._id) === String(record.bottleId));
                    }
                    if (!bottle && record.bottleNameRaw) {
                        const fallbackMatch = matchBottleNameFromMaster(record.bottleNameRaw, allBottles);
                        if (fallbackMatch && !fallbackMatch.unmatched && fallbackMatch.bottleName !== 'MISSING') {
                            bottle = fallbackMatch.matchedBottle || allBottles.find(b => b.bottleName === fallbackMatch.bottleName) || null;
                        }
                    }
                    if (!bottle && record.bottleNameRaw) {
                        const globalMatch = matchBottleNameFromMaster(record.bottleNameRaw, expandedAllMasterBottles);
                        if (globalMatch && !globalMatch.unmatched && globalMatch.bottleName !== 'MISSING') {
                            bottle = globalMatch.matchedBottle || expandedAllMasterBottles.find(b => b.bottleName === globalMatch.bottleName) || null;
                        }
                    }
                    if (!bottle && record.bottleNameRaw) {
                        const specMatch = matchBottleNameFromMaster(record.bottleNameRaw, allMasterBottleSpecs);
                        if (specMatch && !specMatch.unmatched && specMatch.bottleName !== 'MISSING') {
                            bottle = specMatch.matchedBottle || allMasterBottleSpecs.find(s => s.bottleName === specMatch.bottleName) || null;
                        }
                    }
                    if (!bottle && record.bottleId && mongoose.Types.ObjectId.isValid(String(record.bottleId))) {
                        bottle = allMasterBottleSpecs.find(s => String(s._id) === String(record.bottleId)) || null;
                    }
                    if (!bottle) {
                        console.warn(`[INCOMING IMPORT COMMIT] Bottle name "${record.bottleNameRaw}" not found in master.`);
                    }
                    bottleNameToId.set(record.bottleNameRaw, bottle ? bottle._id : null);
                }
            }

            // Create Incoming records with duplicate detection
            const incomingDocs = [];
            const docSourceRecordMap = []; // Map: docIndex -> sourceRecord
            const stockBulkOps = [];
            
            // CRITICAL FIX: Don't check for duplicates against rows we just inserted in the same batch!
            // First pass: collect all rows that should be inserted
            const rowsToInsert = [];
            
            for (const record of validRecords) {
                const bottleId = bottleNameToId.get(record.bottleNameRaw);
                if (!bottleId) {
                    console.warn(`[INCOMING IMPORT COMMIT] Row ${record.excelRowNumber}: Bottle "${record.bottleNameRaw}" ID not found`);
                    totalSkipped++;
                    skippedRecords.push({
                        excelRowNumber: record.excelRowNumber,
                        reason: `Bottle "${record.bottleNameRaw}" ID not found`
                    });
                    continue;
                }
                
                rowsToInsert.push({ record, bottleId });
            }
            

            
            // Second pass: check only against EXISTING database records (not against rows in this batch)
            for (const { record, bottleId } of rowsToInsert) {
                // For OLD STOCK (opening balance), don't set a date - it's historical stock without a specific incoming date
                const docDate = record.isOpeningBalance ? null : record.incomingDate;
                const itemQty = record.qty;
                

                
                // Query for exact duplicate - CRITICAL: Only check against existing DB records with isDeleted: false
                // For OLD STOCK (isOpeningBalance), effectiveDate on save is new Date(), so match on company + bottle + totalQty + deliveryNumber='OLD STOCK' + isImported (ignoring documentDate).
                const duplicateQuery = record.isOpeningBalance
                    ? {
                        billToId: authoritativeCompanyId,
                        deliveryNumber: 'OLD STOCK',
                        $or: [{ isImported: true }, { source: 'EXCEL_IMPORT' }],
                        items: {
                            $elemMatch: {
                                bottleId: bottleId,
                                totalQty: Number(record.totalQty) || 0,
                                isWashing: record.isWashing || false
                            }
                        },
                        isDeleted: false
                    }
                    : (!docDate
                        ? {
                            billToId: authoritativeCompanyId,
                            deliveryNumber: record.challanNo || null,
                            ...(record.poNo ? { poNo: record.poNo } : {}),
                            $or: [{ isImported: true }, { source: 'EXCEL_IMPORT' }],
                            'items.bottleId': bottleId,
                            'items.box': record.noOfBox,
                            'items.qty': itemQty,
                            'items.totalQty': record.totalQty,
                            'items.isWashing': record.isWashing || false,
                            isDeleted: false
                        }
                        : {
                            billToId: authoritativeCompanyId,
                            documentDate: docDate,
                            deliveryNumber: record.challanNo || null,
                            'items.bottleId': bottleId,
                            'items.box': record.noOfBox,
                            'items.qty': itemQty,
                            'items.totalQty': record.totalQty,
                            'items.isWashing': record.isWashing || false,
                            isDeleted: false  // CRITICAL: Only non-deleted records count as existing
                        });
                
                const existingDuplicate = await Incoming.findOne(duplicateQuery);

                if (existingDuplicate) {

                    totalSkipped++;
                    skippedRecords.push({
                        excelRowNumber: record.excelRowNumber,
                        reason: `Duplicate of existing entry (ID: ${existingDuplicate._id})`
                    });
                    continue;
                } else {

                }

                // For records without a date, use today's date as documentDate
                const effectiveDate = docDate || new Date();
                const importBatchId = req.body?.batchId || `INC-IMP-${Date.now()}`;
                const normRecordVeh = normalizeVehicleNo(record.vehicleNo);
                const incomingRecord = new Incoming({
                    date: effectiveDate,
                    documentDate: effectiveDate,
                    deliveryNumber: record.challanNo || null,
                    ...(normRecordVeh ? { vehicleNo: normRecordVeh } : {}),
                    billToId: authoritativeCompanyId,
                    createdBy: req.user?._id || null,
                    isImported: true,
                    importedAt: new Date(),
                    importBatchId: importBatchId,
                    source: 'EXCEL_IMPORT',
                    items: [
                        {
                            bottleId,
                            box: Number(record.noOfBox) || 0,
                            qty: Number(itemQty) || 0,
                            totalQty: Number(record.totalQty) || 0,
                            isWashing: record.isWashing || false
                        }
                    ]
                });

                // Add PO fields when populated by SHRENO or PGP parsers
                if (record.poDate) incomingRecord.poDate = record.poDate;
                if (record.poNo) incomingRecord.poNo = record.poNo;
                if (record.poOrderQty !== null && record.poOrderQty !== undefined) incomingRecord.poOrderQty = record.poOrderQty;

                incomingDocs.push(incomingRecord);
                docSourceRecordMap.push(record); // ADD: Map the record to this doc

                // Add stock update operation
                stockBulkOps.push({
                    updateOne: {
                        filter: { bottleId },
                        update: {
                            $inc: { availableQuantity: record.totalQty }
                        },
                        upsert: true
                    }
                });
            }



            // Insert Incoming records
            if (incomingDocs.length > 0) {
                try {
                    for (let i = 0; i < incomingDocs.length; i++) {
                        const doc = incomingDocs[i];
                        const sourceRecord = docSourceRecordMap[i]; // Use the mapping
                        try {
                            const saved = await doc.save();

                            totalIncomingImported++;
                        } catch (docErr) {
                            console.error(`[INCOMING IMPORT COMMIT] FAILED to save Row ${sourceRecord.excelRowNumber}: ${docErr.message}`, docErr);
                            totalSkipped++;
                            skippedRecords.push({
                                excelRowNumber: sourceRecord.excelRowNumber,
                                reason: `Save error: ${docErr.message}`
                            });
                        }
                    }
                } catch (err) {
                    console.error(`[INCOMING IMPORT COMMIT] Error in save loop: ${err.message}`, err);
                }
            }

            // Import is display-only: do NOT update PlainBottleStock
            // stockBulkOps omitted to satisfy Prompt AW requirement
        }

        // --- OPENING STOCK COMMIT ---
        const openingItems = req.body.openingStockData?.items || req.body.openingStockItems || [];
        const fileAsOfDate = req.body.openingStockData?.asOfDate || req.body.asOfDate || new Date();
        await upsertOpeningStockItems({
            openingItems,
            commitCompanyId: authoritativeCompanyId,
            fileAsOfDate,
            fileName: req.body.fileName || 'EXCEL_IMPORT',
            userId: req.user?._id || null,
            req
        });

        // Build response message with skip details
        let message = `Imported ${totalIncomingImported} of ${totalValidRecordsInPayload} valid incoming records`;
        if (totalSkipped > 0) {
            message += `, Skipped ${totalSkipped} duplicate(s)`;
        }
        if (plansCreated > 0) {
            message += `, Created ${plansCreated} dispatch plan(s)`;
        }




        return res.status(200).json({
            success: true,
            message: message,
            data: {
                companyId: authoritativeCompanyId.toString(),
                companyName: authoritativeCompany.name,
                incomingImported: totalIncomingImported,
                plansCreated: plansCreated,
                bottlesUpdated: totalBottlesUpdated,
                skipped: totalSkipped,
                validRowsReceived: totalValidRecordsInPayload,
                skippedRecords: totalSkipped > 0 ? skippedRecords : undefined
            }
        });
    } catch (error) {
        console.error("[INCOMING IMPORT COMMIT ERROR]", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


// Aliases for incoming import workflow
exports.previewImportExcel = exports.importPreview;
exports.commitImportExcel = exports.commitImport;
exports.extractStockPositionBlock = extractStockPositionBlock;
exports.resolveCanonicalBottlePerBoxDoc = resolveCanonicalBottlePerBoxDoc;
exports.getDefaultOpeningBottle = getDefaultOpeningBottle;
exports.pickNumericSnapshotFields = pickNumericSnapshotFields;
exports.upsertOpeningStockItems = upsertOpeningStockItems;
