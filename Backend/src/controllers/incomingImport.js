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
const { recomputePlainStock } = require('../utils/stockRecompute');
const { matchBottleNameFromMaster, normalizeBottleForMatching, levenshteinDistance, getSimilarityScore, normalizeBottle } = require('../utils/bottleMatching');

/**
 * Reused from Printing Plan Import - resolves company from filename
 */
const resolveCompanyFromFilename = (filename, companyMasters) => {
    if (!filename) return { companyId: null, companyName: 'UNKNOWN', matched: false, source: 'filename' };
    const original = String(filename).toUpperCase();

    let clean = original.replace(/\.[A-Z0-9]+$/i, '');

    const genericWords = [
        'INCOMING', 'DISPATCH', 'SUMMARY', 'TRADE', 'TPP', 'PLAN', 'SHEET', 'PLANT',
        'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'SEPT', 'OCT', 'NOV', 'DEC',
        '2024', '2025', '2026', '2027', 'XLS', 'XLSX'
    ];

    for (const gw of genericWords) {
        const regex = new RegExp(`\\b${gw}\\b`, 'ig');
        clean = clean.replace(regex, ' ');
    }

    clean = clean.replace(/[0-9().\-_]/g, ' ');
    clean = clean.replace(/\s+/g, ' ').trim();

    if (!clean) clean = original;

    const sortedMasters = [...companyMasters].sort((a, b) => (b.name || '').length - (a.name || '').length);

    for (const c of sortedMasters) {
        const dbName = String(c.name).toUpperCase().trim();
        if (clean.includes(dbName) || original.includes(dbName)) {
            return {
                companyId: c._id.toString(),
                companyName: c.name,
                matched: true,
                source: 'filename'
            };
        }
    }

    return {
        companyId: null,
        companyName: clean || 'UNKNOWN',
        matched: false,
        source: 'filename'
    };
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
 */
const isSkippableRow = (rowData) => {
    if (!rowData || rowData.length === 0) return true;
    
    // Rule 1: Check for footer/summary labels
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
    
    // Rule 2: Row is entirely empty
    const nonEmptyCount = rowData.filter(c => c !== null && c !== undefined && String(c).trim() !== '').length;
    if (nonEmptyCount === 0) return true;
    
    // Rule 3: Check if this is an OLD STOCK row (special case - no date/challan required)
    const bottle = String(rowData[3] || '').trim();
    if (bottle.toUpperCase() === 'OLD STOCK') {
        // OLD STOCK rows are valid data, don't skip them
        return false;
    }
    
    // Rule 4: Row must have a serial number (sr.no in column A) to be data
    // Without a sr.no, it's padding/header/footer and should be skipped
    const srNo = String(rowData[0] || '').trim();
    if (!srNo) return true;
    
    // Rule 5: Check if sr.no looks like a number (not a header like "SR.NO")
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
const parseTppIncoming = (rowData, rowIndex, allBottles, sheetName = null, sheetBottleId = null) => {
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
        recordType: 'INCOMING'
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
            record.errors.push(`Sheet "${sheetName}": bottle not found in master`);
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

        // BOTTLE RESOLUTION:
        // For each data row, read the bottle name from column D (trim and ignore case and extra spaces, exact name only, no fuzzy matching)
        // If column D is empty, keep today's behaviour exactly
        if (bottleNameText) {
            const rowBottleText = bottleNameText.trim().replace(/\s+/g, ' ');
            const targetNorm = rowBottleText.toUpperCase();

            // Match against allBottles (plain bottle master for this company)
            // Exact name only (ignoring case and extra spaces, no fuzzy matching)
            const matchedBottle = allBottles.find(b => {
                const pName = String(b.plainBottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
                if (pName === targetNorm) return true;
                const bName = String(b.bottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
                if (bName === targetNorm) return true;
                if (Array.isArray(b.bottleNames)) {
                    return b.bottleNames.some(alias => String(alias || '').trim().replace(/\s+/g, ' ').toUpperCase() === targetNorm);
                }
                return false;
            });

            if (matchedBottle) {
                // Exact bottle exists in master
                record.bottleNameRaw = matchedBottle.plainBottleName || matchedBottle.bottleName || rowBottleText;
                record.bottleId = matchedBottle._id ? String(matchedBottle._id) : null;
            } else {
                // Bottle does not exist in master
                record.bottleNameRaw = rowBottleText;
                record.errors.push(`Bottle "${rowBottleText}": bottle not found in master`);
            }
        } else {
            // Column D is empty: keep today's behaviour exactly
            record.bottleNameRaw = (sheetBottleId && sheetBottleId !== 'MISSING') ? sheetBottleId : (sheetName || 'MISSING');
            if (!sheetBottleId || sheetBottleId === 'MISSING') {
                record.errors.push(`Sheet "${sheetName}": bottle not found in master`);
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
const parseShrenoIncoming = (rowData, rowIndex, allBottles, sheetName = null, sheetBottleId = null) => {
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
            record.errors.push(`Sheet "${sheetName}": bottle not found in master`);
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

        // BOTTLE RESOLUTION:
        if (description) {
            const rowBottleText = description.trim().replace(/\s+/g, ' ');
            const targetNorm = rowBottleText.toUpperCase();

            const matchedBottle = allBottles.find(b => {
                const pName = String(b.plainBottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
                if (pName === targetNorm) return true;
                const bName = String(b.bottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
                if (bName === targetNorm) return true;
                if (Array.isArray(b.bottleNames)) {
                    return b.bottleNames.some(alias => String(alias || '').trim().replace(/\s+/g, ' ').toUpperCase() === targetNorm);
                }
                return false;
            });

            if (matchedBottle) {
                record.bottleNameRaw = matchedBottle.plainBottleName || matchedBottle.bottleName || rowBottleText;
                record.bottleId = matchedBottle._id ? String(matchedBottle._id) : null;
            } else {
                record.bottleNameRaw = rowBottleText;
                record.errors.push(`Bottle "${rowBottleText}": bottle not found in master`);
            }
        } else {
            record.bottleNameRaw = (sheetBottleId && sheetBottleId !== 'MISSING') ? sheetBottleId : (sheetName || 'MISSING');
            if (!sheetBottleId || sheetBottleId === 'MISSING') {
                record.errors.push(`Sheet "${sheetName}": bottle not found in master`);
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
        cellsUsed: {}
    };

    let foundAny = false;
    for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!row || !Array.isArray(row)) continue;
        for (let c = 0; c < row.length; c++) {
            const rawText = String(row[c] || '').trim().toUpperCase();
            if (!rawText) continue;

            let key = null;
            if (rawText === 'TOTAL DISPATCH') key = 'totalDispatch';
            else if (rawText === 'COATED') key = 'coated';
            else if (rawText === 'READY TO DISPATCH') key = 'readyToDispatch';
            else if (rawText === 'PENDING ORDER' || rawText === 'PENDING ORDERS') key = 'pendingOrders';
            else if (rawText === 'SHAYONA USE') key = 'shayonaUse';
            else if (rawText === 'PLAIN BOTTLE AVL' || rawText === 'PLAIN BOTTLE AVAILABLE') key = 'plainBottleAvailable';
            else if (rawText === 'PLAIN REJECTION/BROKEN' || rawText.includes('PLAIN REJECTION')) key = 'plainRejectionBroken';
            else if (rawText === 'PROCESS REJECTION/BROKEN' || rawText.includes('PROCESS REJECTION')) key = 'processRejectionBroken';
            else if (rawText === 'TOTAL INCOMING') key = 'totalIncoming';

            if (key && block[key] === null) {
                // In both formats the value is immediately in the next column (c + 1)
                const cellVal = row[c + 1];
                const parsed = parseCellNumber(cellVal);
                block[key] = parsed !== null ? parsed : 0;
                const colLetter = xlsx.utils.encode_col(c + 1);
                block.cellsUsed[key] = colLetter + (r + 1);
                foundAny = true;
            }
        }
    }

    let openingQty = null;
    if (sheetFormat === 'SHRENO') {
        if (block.plainBottleAvailable !== null && block.plainBottleAvailable > 0) {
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

exports.importPreview = async (req, res) => {

    try {
        if (!req.file || !req.file.buffer) {
            return res.status(400).json({ success: false, message: 'No file uploaded' });
        }

        const fileBuffer = req.file.buffer;
        const workbook = xlsx.read(fileBuffer, { type: 'buffer' });

        const allCompanies = await Company.find({ isDeleted: { $ne: true } }).lean();
        const rawBottles = await BottlePerBox.find({ isDeleted: false }).lean();

        // Pre-detect format from all sheets to determine company
        let hasShrenoFormat = false;
        for (const sheetName of workbook.SheetNames) {
            const sheet = workbook.Sheets[sheetName];
            const data = xlsx.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: null });
            if (data && data[0]) {
                const row1 = data[0];
                const row1Text = row1.map(cell => String(cell || '').trim().toUpperCase()).join(' ');
                if (row1Text.includes('SHRENO')) {
                    hasShrenoFormat = true;
                    break;
                }
            }
        }

        // Resolve company
        let resolvedCompany;
        if (hasShrenoFormat) {
            // If SHRENO format detected, use SHRENO company
            const shrenoCompany = allCompanies.find(c => c.name === 'SHRENO');
            if (shrenoCompany) {
                resolvedCompany = shrenoCompany;
            } else {
                // Fallback if SHRENO company doesn't exist in database
                resolvedCompany = { _id: null, name: 'SHRENO' };
            }
        } else {
            // Use filename-based company resolution for DEFAULT format
            const companyResolution = resolveCompanyFromFilename(req.file.originalname, allCompanies);
            resolvedCompany = companyResolution.matched 
                ? allCompanies.find(c => String(c._id) === companyResolution.companyId) 
                : { _id: null, name: companyResolution.companyName };
        }

        // Override if user explicitly selected company
        if (req.body && req.body.companyId) {
            const c = allCompanies.find(c => String(c._id) === String(req.body.companyId));
            if (c) resolvedCompany = { _id: c._id, name: c.name };
        }

        const allBottles = await getCompanyFilteredBottles(resolvedCompany?._id, allCompanies, rawBottles);

        const allRecords = [];

        // Parse sheets
        for (const sheetName of workbook.SheetNames) {
            const sheet = workbook.Sheets[sheetName];
            const data = xlsx.utils.sheet_to_json(sheet, { header: 1, blankrows: false, defval: null });

            // CRITICAL: Detect format per-sheet from row 1 marker, NOT from filename
            // FORMAT DETECTION: Binary choice - SHRENO or DEFAULT
            // SHRENO requires specific column schema (PO DATE, PO NO, PO ORDER QTY, DESCRIPTION, etc.)
            // All other companies use the same generic/default schema
            let sheetFormat = 'DEFAULT'; // Default schema for all non-SHRENO companies
            if (data && data[0]) {
                const row1 = data[0];
                const row1Text = row1.map(cell => String(cell || '').trim().toUpperCase()).join(' ');
                
                // SHRENO is the only format with its own dedicated column schema
                if (row1Text.includes('SHRENO')) {
                    sheetFormat = 'SHRENO';

                } else {

                }
            }

            let incomingRecords = [];
            let headerRowIndex = -1;

            // Detect header row (same logic for both formats, they both have SR NO in column A)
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

            // OUTER → INNER FALLBACK LOGIC
            // Step 1: Try to match the sheet name to a master bottle
            const sheetBottleMatch = matchBottleNameFromMaster(sheetName, allBottles);
            let sheetBottleId = sheetBottleMatch.bottleName;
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
                    record = parseShrenoIncoming(row, i, allBottles, sheetName, resolvedBottleId);
                } else {
                    // DEFAULT parser: generic 7-column schema for all non-SHRENO companies
                    record = parseTppIncoming(row, i, allBottles, sheetName, resolvedBottleId);
                }

                // Add resolution method and format to record for debugging
                record.bottleResolutionMethod = resolutionMethod;
                record.sourceFormat = sheetFormat;
                
                record.companyId = resolvedCompany._id ? resolvedCompany._id.toString() : null;
                record.companyName = resolvedCompany.name;
                record.sheetName = sheetName;

                incomingRecords.push(record);

            }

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
                if (matchedBottleMaster?._id) bottleDocIds.push(matchedBottleMaster._id);
                for (const b of allBottles) {
                    if (candidateBottleNames.has(b.bottleName) || candidateBottleNames.has(b.plainBottleName)) {
                        if (b._id && !bottleDocIds.some(id => String(id) === String(b._id))) {
                            bottleDocIds.push(b._id);
                        }
                    }
                }

                const Incoming = require('../models/Incoming');
                let existingIncomings = [];
                try {
                    const incomingQuery = { isDeleted: false };
                    if (bottleDocIds.length > 0) {
                        incomingQuery['items.bottleId'] = { $in: bottleDocIds };
                    }
                    if (resolvedCompany?._id) {
                        incomingQuery.billToId = resolvedCompany._id;
                    }
                    existingIncomings = await Incoming.find(incomingQuery).lean();
                } catch (e) {
                    console.error('[INCOMING IMPORT PREVIEW] Error fetching existing incomings:', e.message);
                }

                let existingRecordsCount = 0;

                // For each record, check if it ALREADY exists in the Incoming database (duplicate check)
                for (const record of incomingRecords) {
                    record.existingPlans = '-';
                    record.isAlreadyImported = false;

                    if (!record.isValid || record.isOpeningBalance) {
                        continue;
                    }

                    let isMatch = false;
                    const challan = record.challanNo ? String(record.challanNo).trim().toUpperCase() : null;
                    const recDate = record.incomingDate instanceof Date && !isNaN(record.incomingDate.getTime()) ? record.incomingDate : null;
                    const recTotal = Number(record.totalQty) || 0;
                    const recBottleId = record.bottleId ? String(record.bottleId) : (allBottles.find(b => {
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
                    invalidReasons: {},
                    bottleMatchDetails: null,
                    bottleResolutionMethod: sheetBottleId !== 'MISSING' ? 'OUTER' : 'INNER_FALLBACK'
                };
                


                // If outer bottle matching failed, add suggestions from inner fallback
                if (sheetBottleId === 'MISSING') {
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
            const sheetMatch = matchBottleNameFromMaster(sheetName, allBottles);
            if (!sheetMatch.unmatched && sheetMatch.bottleName && sheetMatch.bottleName !== 'MISSING') {
                matchedBottleDoc = allBottles.find(b => b.bottleName === sheetMatch.bottleName);
            }

            if (!matchedBottleDoc && sheetSummary && sheetSummary.incomingRecords && sheetSummary.incomingRecords.length > 0) {
                const firstWithBottle = sheetSummary.incomingRecords.find(r => r.bottleNameRaw && r.bottleNameRaw !== 'MISSING');
                if (firstWithBottle) {
                    matchedBottleDoc = allBottles.find(b =>
                        b.bottleName === firstWithBottle.bottleNameRaw ||
                        b.plainBottleName === firstWithBottle.bottleNameRaw ||
                        (Array.isArray(b.bottleNames) && b.bottleNames.includes(firstWithBottle.bottleNameRaw))
                    );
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

            // Check if active OpeningStock already exists
            const existingActive = resolvedCompany._id ? await OpeningStock.findOne({
                company: resolvedCompany._id,
                bottleId: matchedBottleDoc._id,
                isActive: true
            }).lean() : null;

            openingStockItems.push({
                sheetName,
                bottleId: matchedBottleDoc._id.toString(),
                bottleName: matchedBottleDoc.bottleName,
                plainBottleName: matchedBottleDoc.plainBottleName || matchedBottleDoc.bottleName,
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
                replace: !existingActive, // Skipped by default if already has an active record
                status: existingActive ? 'EXISTS_SKIPPED' : 'READY'
            });
        }

        return res.status(200).json({
            success: true,
            data: {
                fileName: req.file.originalname,
                companyName: resolvedCompany.name,
                companyId: resolvedCompany._id ? resolvedCompany._id.toString() : null,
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

        for (const sheetData of sheetsToImport) {
            const { sheetName, incomingRecords } = sheetData;

            
            const validRecords = incomingRecords.filter(r => r.isValid);


            if (validRecords.length === 0) {

                continue;
            }

            // Resolve bottle IDs from names
            const bottleNameToId = new Map();
            const rawBottles = await BottlePerBox.find({ isDeleted: false }).lean();
            const allCompanies = await Company.find({ isDeleted: { $ne: true } }).lean();
            let commitCompanyId = req.body && req.body.companyId ? req.body.companyId : null;
            if (!commitCompanyId && validRecords.length > 0 && validRecords[0].companyId) {
                commitCompanyId = validRecords[0].companyId;
            }
            const allBottles = await getCompanyFilteredBottles(commitCompanyId, allCompanies, rawBottles);

            
            for (const record of validRecords) {
                if (!bottleNameToId.has(record.bottleNameRaw)) {
                    let bottle = null;
                    if (record.bottleId) {
                        bottle = allBottles.find(b => String(b._id) === String(record.bottleId));
                    }
                    if (!bottle) {
                        const targetNorm = String(record.bottleNameRaw || '').trim().replace(/\s+/g, ' ').toUpperCase();
                        bottle = allBottles.find(b => {
                            const pName = String(b.plainBottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
                            if (pName === targetNorm) return true;
                            const bName = String(b.bottleName || '').trim().replace(/\s+/g, ' ').toUpperCase();
                            if (bName === targetNorm) return true;
                            if (Array.isArray(b.bottleNames)) {
                                return b.bottleNames.some(alias => String(alias || '').trim().replace(/\s+/g, ' ').toUpperCase() === targetNorm);
                            }
                            return false;
                        });
                    }
                    if (!bottle) {
                        console.warn(`[INCOMING IMPORT COMMIT] Bottle name "${record.bottleNameRaw}" not found in master. Available bottles:`, allBottles.map(b => b.bottleName));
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
                const duplicateQuery = {
                    billToId: new mongoose.Types.ObjectId(record.companyId),
                    documentDate: docDate,
                    deliveryNumber: record.challanNo || null,
                    'items.bottleId': bottleId,
                    'items.box': record.noOfBox,
                    'items.qty': itemQty,
                    'items.totalQty': record.totalQty,
                    isDeleted: false  // CRITICAL: Only non-deleted records count as existing
                };
                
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
                const incomingRecord = new Incoming({
                    date: effectiveDate,
                    documentDate: effectiveDate,
                    deliveryNumber: record.challanNo || null,
                    billToId: new mongoose.Types.ObjectId(record.companyId),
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
                            totalQty: Number(record.totalQty) || 0
                        }
                    ]
                });

                // Only add PO fields for SHRENO format (where they come from the parser)
                // For DEFAULT format, PO fields are never populated, so they won't be added
                if (record.sourceFormat === 'SHRENO') {
                    if (record.poDate) incomingRecord.poDate = record.poDate;
                    if (record.poNo) incomingRecord.poNo = record.poNo;
                    if (record.poOrderQty) incomingRecord.poOrderQty = record.poOrderQty;
                }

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
        let totalOpeningsSaved = 0;
        let totalOpeningsReplaced = 0;
        let totalOpeningsSkipped = 0;

        for (const opItem of openingItems) {
            if (!opItem.bottleId || opItem.openingQty === null || opItem.openingQty === undefined) {
                continue;
            }

            const commitCompanyId = req.body.companyId || (sheetsToImport.length > 0 && sheetsToImport[0].incomingRecords?.[0]?.companyId);
            if (!commitCompanyId) continue;

            const existingActive = await OpeningStock.findOne({
                company: new mongoose.Types.ObjectId(commitCompanyId),
                bottleId: new mongoose.Types.ObjectId(opItem.bottleId),
                isActive: true
            });

            if (existingActive) {
                if (opItem.replace === true) {
                    // Mark old record as replaced / inactive
                    existingActive.isActive = false;
                    existingActive.replacedAt = new Date();
                    existingActive.replacedBy = req.user?._id || null;
                    await existingActive.save();
                    totalOpeningsReplaced++;
                } else {
                    totalOpeningsSkipped++;
                    continue; // Skip without overwriting
                }
            }

            // Create new active OpeningStock record
            const newOpening = new OpeningStock({
                company: new mongoose.Types.ObjectId(commitCompanyId),
                bottleId: new mongoose.Types.ObjectId(opItem.bottleId),
                bottleName: opItem.bottleName,
                canonicalPlainBottle: opItem.plainBottleName || opItem.bottleName,
                qty: Number(opItem.openingQty) || 0,
                asOfDate: new Date(fileAsOfDate),
                sourceFileName: req.body.fileName || 'EXCEL_IMPORT',
                snapshot: opItem.stockPosition || opItem.snapshot || {},
                createdBy: req.user?._id || null,
                isActive: true
            });

            await newOpening.save();
            totalOpeningsSaved++;

            // Recompute live plain stock for this bottle immediately
            await recomputePlainStock(opItem.bottleId, commitCompanyId, req.user?._id, req);
        }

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
