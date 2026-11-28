const ExcelJS = require("exceljs");
const mongoose = require("mongoose");
const Company = require("../models/Company");
const Incoming = require("../models/Incoming");
const Dispatch = require("../models/Dispatch");
const ShrenoIncoming = require("../models/ShrenoIncoming");
const BottlePerBox = require("../models/BottlePerBox");
const OpeningStock = require("../models/OpeningStock");
const { computeLivePlainStock } = require("./stockRecompute");
require("../models/Bottlespecs");
require("../models/Brand");
require("../models/CoatingType");
require("../models/PrintingType");
require("../models/PrintingColor");
require("../models/Variant");
require("../models/DeliveryChallan");
require("../models/ItemType");
require("../models/user");
const { getConnectedBottleInfo, normalizeName } = require("./connectedBottlesHelper");

/**
 * Format a Date to dd.mm.yy
 */
function formatDateDDMMYY(d) {
  if (!d) return "";
  const dateObj = new Date(d);
  if (isNaN(dateObj.getTime())) return String(d);
  const day = String(dateObj.getDate()).padStart(2, "0");
  const month = String(dateObj.getMonth() + 1).padStart(2, "0");
  const year = String(dateObj.getFullYear()).slice(-2);
  return `${day}.${month}.${year}`;
}

/**
 * Get Indian Financial Year (e.g. 2026-27)
 */
function getFinancialYear(d = new Date()) {
  const dateObj = new Date(d);
  const year = dateObj.getFullYear();
  const month = dateObj.getMonth() + 1; // 1-12
  if (month >= 4) {
    return `${year}-${String(year + 1).slice(-2)}`;
  }
  return `${year - 1}-${String(year).slice(-2)}`;
}

/**
 * Sanitize sheet name: remove illegal characters []:*?/\
 * Truncate to 31 chars, ensure uniqueness
 */
function sanitizeSheetName(name, existingNames = new Set()) {
  let clean = String(name || "Sheet")
    .replace(/[\[\]:*?/\\]/g, "")
    .trim();
  if (clean.length > 31) {
    clean = clean.slice(0, 31).trim();
  }
  if (!clean) clean = "Sheet";

  let finalName = clean;
  let counter = 1;
  while (existingNames.has(finalName.toUpperCase())) {
    const suffix = `_${counter}`;
    const base = clean.slice(0, 31 - suffix.length);
    finalName = `${base}${suffix}`;
    counter++;
  }
  existingNames.add(finalName.toUpperCase());
  return finalName;
}

/**
 * Natural sort for bottle sheet names (order by numeric size first)
 */
function compareBottleNames(a, b) {
  const parseSize = (str) => {
    if (!str) return 999999;
    const match = String(str).match(/(\d+(?:\.\d+)?)\s*(ML|OZ|GM|KG)/i);
    if (match) {
      let val = parseFloat(match[1]);
      const unit = match[2].toUpperCase();
      if (unit === "OZ") val *= 29.5735;
      if (unit === "KG") val *= 1000;
      return val;
    }
    const numMatch = String(str).match(/(\d+(?:\.\d+)?)/);
    if (numMatch) return parseFloat(numMatch[1]);
    return 999999;
  };

  const sizeA = parseSize(a);
  const sizeB = parseSize(b);
  if (sizeA !== sizeB) return sizeA - sizeB;
  return String(a || "").localeCompare(String(b || ""), undefined, { numeric: true, sensitivity: "base" });
}

/**
 * Build the Excel workbook for a company summary
 */
async function generateCompanySummaryWorkbook(companyId, fromDate = null, toDate = null, financialYear = null) {
  const company = await Company.findById(companyId).lean();
  if (!company) {
    throw new Error("Company not found");
  }

  const isShreno = Boolean(company.isShreno || (company.name && /shreno/i.test(company.name)));
  const {
    getFinancialYearRange,
    getCurrentFinancialYear,
    computeOldStockForBottles,
    computeShrenoOldStock
  } = require("./financialYear");

  const activeFY = financialYear || (fromDate || toDate ? null : getCurrentFinancialYear());
  const fyRange = getFinancialYearRange(activeFY);

  // Date filters
  let effectiveFrom = null;
  let effectiveTo = null;

  if (fyRange) {
    effectiveFrom = fyRange.startDate;
    effectiveTo = fyRange.endDate;
  }
  if (fromDate) {
    const f = new Date(fromDate);
    f.setHours(0, 0, 0, 0);
    effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), f.getTime())) : f;
  }
  if (toDate) {
    const t = new Date(toDate);
    t.setHours(23, 59, 59, 999);
    effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), t.getTime())) : t;
  }

  const dateFilter = {};
  if (effectiveFrom) dateFilter.$gte = effectiveFrom;
  if (effectiveTo) dateFilter.$lte = effectiveTo;
  const hasDateFilter = Object.keys(dateFilter).length > 0;

  const incomingQuery = { billToId: company._id, isDeleted: { $ne: true } };
  const dispatchQuery = { companyId: company._id, isDeleted: { $ne: true } };
  const shrenoQuery = { isDeleted: { $ne: true } };

  if (hasDateFilter) {
    incomingQuery.documentDate = dateFilter;
    dispatchQuery.dispatchDate = dateFilter;
    shrenoQuery.date = dateFilter;
  }

  // Load master data and company records in parallel (1 query per collection)
  const [allBottlePerBoxes, incomingDocs, dispatchDocs, shrenoDocs] = await Promise.all([
    BottlePerBox.find({ isDeleted: false }).lean(),
    Incoming.find(incomingQuery)
      .populate("items.bottleId", "bottleName plainBottleName")
      .sort({ documentDate: 1, createdAt: 1 })
      .lean(),
    Dispatch.find(dispatchQuery)
      .populate("items.printingTypeId", "name")
      .populate("items.variantId", "variantName")
      .sort({ dispatchDate: 1, createdAt: 1 })
      .lean(),
    isShreno
      ? ShrenoIncoming.find(shrenoQuery)
          .populate("items.itemType", "name")
          .populate("items.plainBottle", "bottleName plainBottleName")
          .sort({ date: 1, createdAt: 1 })
          .lean()
      : Promise.resolve([])
  ]);

  const bottleMasterMap = new Map();
  allBottlePerBoxes.forEach(b => {
    bottleMasterMap.set(b._id.toString(), b);
    if (b.plainBottleName) bottleMasterMap.set(b.plainBottleName.trim().toUpperCase(), b);
    if (b.bottleName) bottleMasterMap.set(b.bottleName.trim().toUpperCase(), b);
    if (Array.isArray(b.bottleNames)) {
      b.bottleNames.forEach(n => {
        if (n) bottleMasterMap.set(n.trim().toUpperCase(), b);
      });
    }
  });

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Shayona Production System";
  workbook.created = new Date();

  const fy = fyRange ? fyRange.label : getFinancialYear(toDate ? new Date(toDate) : new Date());
  const companyCleanName = (company.name || "COMPANY").replace(/[^a-zA-Z0-9_\-]/g, "_").toUpperCase();
  const filename = `${companyCleanName}_SUMMARY_${fy}.xlsx`;

  if (isShreno) {
    // ==================== SHRENO LAYOUT ====================
    await buildShrenoWorkbook(workbook, company, shrenoDocs, dispatchDocs, fyRange);
  } else {
    // ==================== NON-SHRENO LAYOUT ====================
    await buildNonShrenoWorkbook(workbook, company, incomingDocs, dispatchDocs, allBottlePerBoxes, bottleMasterMap, fyRange);
  }

  // If no sheets were created because there was no data, return null
  if (workbook.worksheets.length === 0) {
    return { success: false, workbook: null, filename, totalRecords: 0, isShreno };
  }

  return { success: true, workbook, filename, totalRecords: workbook.worksheets.length, isShreno };
}

/**
 * Build Non-Shreno workbook (TPP Layout)
 */
async function buildNonShrenoWorkbook(workbook, company, incomingDocs, dispatchDocs, allBottlePerBoxes, bottleMasterMap, fyRange = null) {
  const existingSheetNames = new Set();
  const companyName = company.name || "Company";
  const companyFullName = company.dispatchHeaderName || company.legalName || company.fullName || company.name || "Company";

  // 1. Group records by bottle / connected bottle group
  // Map of canonical bottle or connection group -> { incomingRows: [], dispatchRows: [] }
  const bottleGroupMap = new Map();

  // Helper to resolve a bottle reference to a canonical BottlePerBox doc
  const resolveDoc = (ref) => {
    if (!ref) return null;
    const refStr = (ref._id || ref).toString().trim();
    if (bottleMasterMap.has(refStr)) return bottleMasterMap.get(refStr);
    const upper = refStr.toUpperCase();
    if (bottleMasterMap.has(upper)) return bottleMasterMap.get(upper);
    return null;
  };

  // Pre-fetch connected bottle info for all unique bottles
  const connectedInfoCache = new Map();
  async function getConnInfo(bottleRef) {
    const key = (bottleRef?._id || bottleRef || '').toString();
    if (!key) return null;
    if (connectedInfoCache.has(key)) return connectedInfoCache.get(key);
    const info = await getConnectedBottleInfo(company._id, bottleRef);
    connectedInfoCache.set(key, info);
    return info;
  }

  // Process all incoming docs
  for (const inc of incomingDocs) {
    const docDate = inc.documentDate || inc.date;
    const challanNo = inc.deliveryNumber || inc.challanNo || "-";
    for (const item of inc.items || []) {
      const bDoc = resolveDoc(item.bottleId);
      const rawName = item.bottleName || (bDoc && (bDoc.plainBottleName || bDoc.bottleName)) || "Unknown";
      const connInfo = await getConnInfo(bDoc ? bDoc._id : rawName);

      let groupKey = "";
      let groupDisplayName = "";
      if (connInfo && connInfo.isConnected && connInfo.bottles.length > 1) {
        groupKey = `CONN_${connInfo.connection?._id || connInfo.bottleIds.slice().sort().join('_')}`;
        groupDisplayName = connInfo.bottles.map(b => b.plainBottleName || b.bottleName).join(" + ");
      } else if (bDoc) {
        groupKey = `BOT_${bDoc._id.toString()}`;
        groupDisplayName = bDoc.plainBottleName || bDoc.bottleName;
      } else {
        groupKey = `RAW_${rawName.toUpperCase()}`;
        groupDisplayName = rawName;
      }

      if (!bottleGroupMap.has(groupKey)) {
        bottleGroupMap.set(groupKey, {
          displayName: groupDisplayName,
          bottles: connInfo?.bottles || (bDoc ? [bDoc] : []),
          incomingRows: [],
          dispatchRows: []
        });
      }

      const box = Number(item.box) || 0;
      const qty = Number(item.qty) || (bDoc ? (bDoc.bottlePerBox || bDoc.boxQty || 0) : 0);
      const totalQty = Number(item.totalQty) || (box * qty);

      const isOldStock = Boolean(inc.isOldStock || inc.isOpeningBalance || /^\s*old\s*stock\s*$/i.test(String(challanNo || '')));
      bottleGroupMap.get(groupKey).incomingRows.push({
        isOldStock,
        date: isOldStock ? null : docDate,
        challanNo: isOldStock ? "" : challanNo,
        bottleName: rawName,
        box: isOldStock ? "" : box,
        qty: isOldStock ? "" : qty,
        totalQty,
        isImported: Boolean(inc.isImported)
      });
    }
  }

  // Process all dispatch docs
  for (const disp of dispatchDocs) {
    const docDate = disp.dispatchDate || disp.date;
    const gatePassNo = disp.gatePassNo || disp.dcNo || "-";
    const dispatchItemsByGroup = new Map();

    for (const item of disp.items || []) {
      const bDoc = resolveDoc(item.bottleId || item.productName);
      const rawName = (item.bottleId && (item.bottleId.bottleName || item.bottleId.plainBottleName)) ||
        item.productName || (bDoc && (bDoc.plainBottleName || bDoc.bottleName)) || "Unknown";
      const connInfo = await getConnInfo(bDoc ? bDoc._id : rawName);

      let groupKey = "";
      let groupDisplayName = "";
      if (connInfo && connInfo.isConnected && connInfo.bottles.length > 1) {
        groupKey = `CONN_${connInfo.connection?._id || connInfo.bottleIds.slice().sort().join('_')}`;
        groupDisplayName = connInfo.bottles.map(b => b.plainBottleName || b.bottleName).join(" + ");
      } else if (bDoc) {
        groupKey = `BOT_${bDoc._id.toString()}`;
        groupDisplayName = bDoc.plainBottleName || bDoc.bottleName;
      } else {
        groupKey = `RAW_${rawName.toUpperCase()}`;
        groupDisplayName = rawName;
      }

      if (!bottleGroupMap.has(groupKey)) {
        bottleGroupMap.set(groupKey, {
          displayName: groupDisplayName,
          bottles: connInfo?.bottles || (bDoc ? [bDoc] : []),
          incomingRows: [],
          dispatchRows: []
        });
      }

      const box = Number(item.box) || 0;
      const qty = Number(item.qty) || (bDoc ? (bDoc.bottlePerBox || bDoc.boxQty || 0) : 0);
      const loosePieces = Number(item.loosePieces || item.loose || 0);
      const totalQty = Number(item.totalQty) || (box * qty + loosePieces);

      const coating = item.coatingShade || "-";
      const printing = (item.variantId && item.variantId.variantName) || item.printing || "-";
      const foil = item.foil || item.foilDetail || "";
      const organic = item.detectedTextColor || (item.printingTypeId && item.printingTypeId.name) || item.organic || "";
      const remarks = item.remarks || "";

      if (!dispatchItemsByGroup.has(groupKey)) {
        dispatchItemsByGroup.set(groupKey, []);
      }
      dispatchItemsByGroup.get(groupKey).push({
        date: docDate,
        gatePassNo,
        coating,
        printing,
        foil,
        organic,
        box,
        loosePieces,
        qty,
        totalQty,
        remarks
      });
    }

    // Add grouped items to bottleGroupMap
    for (const [gKey, items] of dispatchItemsByGroup.entries()) {
      bottleGroupMap.get(gKey).dispatchRows.push({
        date: docDate,
        gatePassNo,
        items
      });
    }
  }

  // Ensure bottles with OLD STOCK as of prevClosingDate have entries in bottleGroupMap
  if (fyRange) {
    const { computeOldStockForBottles } = require("./financialYear");
    const oldStockResults = await computeOldStockForBottles(company._id, [], fyRange.prevClosingDate);
    for (const os of oldStockResults) {
      if (os.oldStock !== 0) {
        const bDoc = resolveDoc(os.bottleId) || resolveDoc(os.bottleName);
        const connInfo = await getConnInfo(bDoc ? bDoc._id : os.bottleName);
        let groupKey = "";
        let groupDisplayName = "";
        if (connInfo && connInfo.isConnected && connInfo.bottles.length > 1) {
          groupKey = `CONN_${connInfo.connection?._id || connInfo.bottleIds.slice().sort().join('_')}`;
          groupDisplayName = connInfo.bottles.map(b => b.plainBottleName || b.bottleName).join(" + ");
        } else if (bDoc) {
          groupKey = `BOT_${bDoc._id.toString()}`;
          groupDisplayName = bDoc.plainBottleName || bDoc.bottleName;
        } else {
          groupKey = `RAW_${(os.bottleName || "UNKNOWN").toUpperCase()}`;
          groupDisplayName = os.bottleName;
        }

        if (!bottleGroupMap.has(groupKey)) {
          bottleGroupMap.set(groupKey, {
            displayName: groupDisplayName,
            bottles: connInfo?.bottles || (bDoc ? [bDoc] : []),
            incomingRows: [],
            dispatchRows: []
          });
        }
      }
    }
  }

  // 2. Sort groups by bottle name (size first)
  const sortedGroupKeys = Array.from(bottleGroupMap.keys()).sort((kA, kB) => {
    const nameA = bottleGroupMap.get(kA).displayName;
    const nameB = bottleGroupMap.get(kB).displayName;
    return compareBottleNames(nameA, nameB);
  });

  // Prepend OLD STOCK rows for financial year exports
  if (fyRange) {
    const { computeOldStockForBottles } = require("./financialYear");
    for (const grp of bottleGroupMap.values()) {
      const oldStockResults = await computeOldStockForBottles(company._id, grp.bottles, fyRange.prevClosingDate);
      const isMultiBottle = grp.bottles && grp.bottles.length > 1;
      const osRows = [];
      for (const os of oldStockResults) {
        if (os.oldStock !== 0) {
          const bpb = Number(os.bottlePerBox) > 0 ? Number(os.bottlePerBox) : null;
          const box = (bpb && bpb > 0) ? parseFloat((os.oldStock / bpb).toFixed(2)) : "";
          const qty = bpb || "";
          osRows.push({
            isOldStock: true,
            date: null,
            challanNo: "",
            bottleName: isMultiBottle ? `OLD STOCK – ${os.bottleName}` : "OLD STOCK",
            box: box,
            qty: qty,
            totalQty: os.oldStock
          });
        }
      }
      if (osRows.length > 0) {
        grp.incomingRows.unshift(...osRows);
      }
    }
  }

  // 3. Create a sheet for each group that has incoming or dispatch
  for (const groupKey of sortedGroupKeys) {
    const grp = bottleGroupMap.get(groupKey);
    const incRows = grp.incomingRows;
    const dispGroups = grp.dispatchRows;

    // Skip bottles with 0 incoming AND 0 dispatch
    if (incRows.length === 0 && dispGroups.length === 0) {
      continue;
    }

    const sheetName = sanitizeSheetName(grp.displayName, existingSheetNames);
    const ws = workbook.addWorksheet(sheetName, {
      pageSetup: {
        orientation: "landscape",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        paperSize: 9
      },
      views: [{ state: "frozen", ySplit: 4 }]
    });

    // Setup column widths matching sample
    ws.columns = [
      { key: "A", width: 4.3 },   // sr.no
      { key: "B", width: 11.1 },  // date
      { key: "C", width: 18.3 },  // challan no
      { key: "D", width: 35 },    // bottle name
      { key: "E", width: 11.3 },  // box
      { key: "F", width: 9.9 },   // qty
      { key: "G", width: 12.4 },  // total
      { key: "H", width: 0.8 },   // separator (very narrow)
      { key: "I", width: 12.1 },  // dispatch date
      { key: "J", width: 10.3 },  // G. PASS NO
      { key: "K", width: 24.1 },  // coating
      { key: "L", width: 31.6 },  // printing
      { key: "M", width: 17.1 },  // foil
      { key: "N", width: 33.7 },  // organic
      { key: "O", width: 11.6 },  // box
      { key: "P", width: 8.6 },   // qty
      { key: "Q", width: 10.9 },  // total
      { key: "R", width: 11.7 }   // remarks
    ];

    // Common styling objects
    const fontCambria14BoldBlue = { name: "Cambria", size: 14, bold: true, color: { argb: "FF0070C0" } };
    const fontCambria12BoldCenter = { name: "Cambria", size: 12, bold: true };
    const fontCambria12Regular = { name: "Cambria", size: 12 };
    const fontCambria11BoldPurple = { name: "Cambria", size: 11, bold: true, color: { argb: "FF7030A0" } };
    const fontCambria11Bold = { name: "Cambria", size: 11, bold: true };
    const fontCambria11 = { name: "Cambria", size: 11 };
    const fontCambria14BoldBlackSummary = { name: "Cambria", size: 14, bold: true };

    const thinBorder = {
      top: { style: "thin", color: { argb: "FF000000" } },
      left: { style: "thin", color: { argb: "FF000000" } },
      bottom: { style: "thin", color: { argb: "FF000000" } },
      right: { style: "thin", color: { argb: "FF000000" } }
    };

    const mediumBorder = {
      top: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "medium", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      right: { style: "medium", color: { argb: "FF000000" } }
    };

    const mediumTopBottomBorder = {
      top: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "thin", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      right: { style: "thin", color: { argb: "FF000000" } }
    };

    const mediumLeftBorder = {
      top: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "medium", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      right: { style: "medium", color: { argb: "FF000000" } }
    };

    const mediumRightBorder = {
      top: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "medium", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      right: { style: "medium", color: { argb: "FF000000" } }
    };

    // --- ROW 2: Section Titles ---
    ws.mergeCells("A2:G2");
    const cellA2 = ws.getCell("A2");
    cellA2.value = `${companyName.toLowerCase()} - incoming`;
    cellA2.font = fontCambria14BoldBlue;
    cellA2.alignment = { horizontal: "center", vertical: "middle" };
    cellA2.border = {
      top: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "medium", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      right: { style: "thin", color: { argb: "FF000000" } }
    };

    // Apply medium border to all merged cells in A2:G2
    for (let col = 0; col < 7; col++) {
      const c = ws.getCell(1, 1 + col); // row 2, columns A-G
      c.border = col === 6 ? 
        { top: { style: "medium", color: { argb: "FF000000" } }, left: { style: "thin", color: { argb: "FF000000" } }, bottom: { style: "medium", color: { argb: "FF000000" } }, right: { style: "medium", color: { argb: "FF000000" } } } :
        { top: { style: "medium", color: { argb: "FF000000" } }, left: { style: col === 0 ? "medium" : "thin", color: { argb: "FF000000" } }, bottom: { style: "medium", color: { argb: "FF000000" } }, right: { style: "thin", color: { argb: "FF000000" } } };
    }

    ws.mergeCells("I2:Q2");
    const cellI2 = ws.getCell("I2");
    cellI2.value = `${companyFullName.toLowerCase()} - dispatch`;
    cellI2.font = fontCambria14BoldBlue;
    cellI2.alignment = { horizontal: "center", vertical: "middle" };
    cellI2.border = {
      top: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "thin", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      right: { style: "medium", color: { argb: "FF000000" } }
    };

    // Apply medium border to all merged cells in I2:Q2
    for (let col = 0; col < 9; col++) {
      const c = ws.getCell(1, 8 + col); // row 2, columns I-Q
      c.border = col === 8 ?
        { top: { style: "medium", color: { argb: "FF000000" } }, left: { style: "thin", color: { argb: "FF000000" } }, bottom: { style: "medium", color: { argb: "FF000000" } }, right: { style: "medium", color: { argb: "FF000000" } } } :
        { top: { style: "medium", color: { argb: "FF000000" } }, left: { style: col === 0 ? "thin" : "thin", color: { argb: "FF000000" } }, bottom: { style: "medium", color: { argb: "FF000000" } }, right: { style: "thin", color: { argb: "FF000000" } } };
    }

    // Column H: medium separator line
    ws.mergeCells("H2:H4");
    const cellH2 = ws.getCell("H2");
    cellH2.border = mediumBorder;
    for (let row = 1; row <= 3; row++) {
      ws.getCell(row, 8).border = mediumBorder;
    }

    ws.getRow(2).height = 23.25;

    // --- ROW 3 & 4: Headers ---
    // Incoming headers
    ws.mergeCells("A3:A4"); ws.getCell("A3").value = "sr.no"; ws.getCell("A3").font = fontCambria11BoldPurple;
    ws.mergeCells("B3:B4"); ws.getCell("B3").value = "date"; ws.getCell("B3").font = fontCambria11BoldPurple;
    ws.mergeCells("C3:C4"); ws.getCell("C3").value = "challan no"; ws.getCell("C3").font = fontCambria11BoldPurple;
    ws.mergeCells("D3:D4"); ws.getCell("D3").value = "bottle name"; ws.getCell("D3").font = fontCambria11BoldPurple;
    ws.mergeCells("E3:E4"); ws.getCell("E3").value = "box"; ws.getCell("E3").font = fontCambria11BoldPurple;
    ws.mergeCells("F3:F4"); ws.getCell("F3").value = "qty"; ws.getCell("F3").font = fontCambria11BoldPurple;
    ws.mergeCells("G3:G4"); ws.getCell("G3").value = "total"; ws.getCell("G3").font = fontCambria11BoldPurple;

    // Dispatch headers
    ws.mergeCells("I3:I4"); ws.getCell("I3").value = "dispatch date"; ws.getCell("I3").font = fontCambria11BoldPurple;
    ws.mergeCells("J3:J4"); ws.getCell("J3").value = "G. PASS NO"; ws.getCell("J3").font = fontCambria11BoldPurple;
    
    ws.mergeCells("K3:L3"); ws.getCell("K3").value = "product name"; ws.getCell("K3").font = { name: "Cambria", size: 11, bold: true, color: { argb: "FF00B050" } };
    ws.getCell("K4").value = "coating"; ws.getCell("K4").font = fontCambria11BoldPurple;
    ws.getCell("L4").value = "printing"; ws.getCell("L4").font = fontCambria11BoldPurple;
    
    ws.mergeCells("M3:N3"); ws.getCell("M3").value = "foil detail"; ws.getCell("M3").font = { name: "Cambria", size: 11, bold: true, color: { argb: "FF00B050" } };
    ws.getCell("M4").value = "foil"; ws.getCell("M4").font = fontCambria11BoldPurple;
    ws.getCell("N4").value = "organic"; ws.getCell("N4").font = fontCambria11BoldPurple;
    
    ws.mergeCells("O3:O4"); ws.getCell("O3").value = "box"; ws.getCell("O3").font = fontCambria11BoldPurple;
    ws.mergeCells("P3:P4"); ws.getCell("P3").value = "qty"; ws.getCell("P3").font = fontCambria11BoldPurple;
    ws.mergeCells("Q3:Q4"); ws.getCell("Q3").value = "total"; ws.getCell("Q3").font = fontCambria11BoldPurple;
    ws.mergeCells("R3:R4"); ws.getCell("R3").value = "remarks"; ws.getCell("R3").font = fontCambria11BoldPurple;

    // Apply borders to all header cells
    [3, 4].forEach(rNum => {
      ws.getRow(rNum).height = 18;
      const headerCols = ["A", "B", "C", "D", "E", "F", "G", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R"];
      headerCols.forEach(col => {
        const c = ws.getCell(`${col}${rNum}`);
        c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
        // Determine border style based on position
        let colIdx = col.charCodeAt(0) - 65; // A=0, B=1, ... Q=16
        let style = thinBorder;
        if (rNum === 3) {
          if (col === "A") style = { ...thinBorder, top: { style: "medium", color: { argb: "FF000000" } }, left: { style: "medium", color: { argb: "FF000000" } } };
          else if (col === "G") style = { ...thinBorder, top: { style: "medium", color: { argb: "FF000000" } }, right: { style: "medium", color: { argb: "FF000000" } } };
          else if (col === "I") style = { ...thinBorder, top: { style: "medium", color: { argb: "FF000000" } }, left: { style: "thin", color: { argb: "FF000000" } } };
          else if (col === "Q") style = { ...thinBorder, top: { style: "medium", color: { argb: "FF000000" } }, right: { style: "medium", color: { argb: "FF000000" } } };
          else if (col === "R") style = { ...thinBorder, top: { style: "medium", color: { argb: "FF000000" } }, right: { style: "medium", color: { argb: "FF000000" } } };
          else style = { ...thinBorder, top: { style: "medium", color: { argb: "FF000000" } } };
        } else if (rNum === 4) {
          if (col === "A") style = { ...thinBorder, left: { style: "medium", color: { argb: "FF000000" } }, bottom: { style: "medium", color: { argb: "FF000000" } } };
          else if (col === "G") style = { ...thinBorder, right: { style: "medium", color: { argb: "FF000000" } }, bottom: { style: "medium", color: { argb: "FF000000" } } };
          else if (col === "I") style = { ...thinBorder, bottom: { style: "medium", color: { argb: "FF000000" } } };
          else if (col === "Q") style = { ...thinBorder, right: { style: "medium", color: { argb: "FF000000" } }, bottom: { style: "medium", color: { argb: "FF000000" } } };
          else if (col === "R") style = { ...thinBorder, right: { style: "medium", color: { argb: "FF000000" } }, bottom: { style: "medium", color: { argb: "FF000000" } } };
          else style = { ...thinBorder, bottom: { style: "medium", color: { argb: "FF000000" } } };
        }
        c.border = style;
      });
    });

    // --- DATA ROWS (Row 5+) ---
    // Flatten dispatch rows for row-by-row rendering
    const flatDispatchRows = [];
    const dispatchMergeRanges = []; // { startRow, endRow }
    dispGroups.forEach(dg => {
      const startRow = 5 + flatDispatchRows.length;
      dg.items.forEach((item, itemIdx) => {
        flatDispatchRows.push({
          date: dg.date,
          gatePassNo: dg.gatePassNo,
          isFirstOfGroup: itemIdx === 0,
          ...item
        });
      });
      const endRow = 5 + flatDispatchRows.length - 1;
      if (endRow > startRow) {
        dispatchMergeRanges.push({ startRow, endRow });
      }
    });

    const maxDataRows = Math.max(incRows.length, flatDispatchRows.length);
    const startDataRow = 5;
    const endIncomingRow = incRows.length > 0 ? (startDataRow + incRows.length - 1) : startDataRow;
    const endDispatchRow = flatDispatchRows.length > 0 ? (startDataRow + flatDispatchRows.length - 1) : startDataRow;

    for (let i = 0; i < maxDataRows; i++) {
      const curRow = startDataRow + i;
      const incItem = incRows[i];
      const dispItem = flatDispatchRows[i];

      // Incoming cells
      if (incItem) {
        ws.getCell(`A${curRow}`).value = i + 1;
        if (incItem.isOldStock) {
          ws.getCell(`B${curRow}`).value = "";
          ws.getCell(`C${curRow}`).value = "";
          ws.getCell(`D${curRow}`).value = incItem.bottleName;
          ws.getCell(`E${curRow}`).value = "";
          ws.getCell(`F${curRow}`).value = "";
          ws.getCell(`G${curRow}`).value = incItem.totalQty;
        } else {
          ws.getCell(`B${curRow}`).value = formatDateDDMMYY(incItem.date);
          ws.getCell(`C${curRow}`).value = incItem.challanNo;
          ws.getCell(`D${curRow}`).value = incItem.bottleName;
          ws.getCell(`E${curRow}`).value = incItem.box;
          ws.getCell(`F${curRow}`).value = incItem.qty;
          ws.getCell(`G${curRow}`).value = { formula: `E${curRow}*F${curRow}` };
        }

        ["A", "B", "C", "D", "E", "F", "G"].forEach(col => {
          const c = ws.getCell(`${col}${curRow}`);
          c.font = fontCambria12Regular;
          c.alignment = { horizontal: col === "D" ? "left" : "center", vertical: "middle" };
          c.border = col === "G" ? { ...thinBorder, right: { style: "medium", color: { argb: "FF000000" } } } : thinBorder;
          if (col === "A" && i === 0) c.border = { ...c.border, top: { style: "medium", color: { argb: "FF000000" } } };
          if (col === "G" && i === 0) c.border = { ...c.border, top: { style: "medium", color: { argb: "FF000000" } } };
        });
      } else {
        // Empty incoming row (to match dispatch row height)
        ["A", "B", "C", "D", "E", "F", "G"].forEach(col => {
          const c = ws.getCell(`${col}${curRow}`);
          c.border = col === "G" ? { ...thinBorder, right: { style: "medium", color: { argb: "FF000000" } } } : thinBorder;
          if (col === "A" && i === 0) c.border = { ...c.border, top: { style: "medium", color: { argb: "FF000000" } } };
          if (col === "G" && i === 0) c.border = { ...c.border, top: { style: "medium", color: { argb: "FF000000" } } };
        });
      }

      // Dispatch cells
      if (dispItem) {
        ws.getCell(`I${curRow}`).value = formatDateDDMMYY(dispItem.date);
        ws.getCell(`J${curRow}`).value = dispItem.gatePassNo;
        ws.getCell(`K${curRow}`).value = dispItem.coating !== "-" ? dispItem.coating : "";
        ws.getCell(`L${curRow}`).value = dispItem.printing !== "-" ? dispItem.printing : "";
        ws.getCell(`M${curRow}`).value = dispItem.foil || "";
        ws.getCell(`N${curRow}`).value = dispItem.organic || "";

        // Box formatting: if loose pieces exist, 66+(40)
        if (dispItem.loosePieces && dispItem.loosePieces > 0) {
          ws.getCell(`O${curRow}`).value = `${dispItem.box}+(${dispItem.loosePieces})`;
          ws.getCell(`P${curRow}`).value = dispItem.qty;
          ws.getCell(`Q${curRow}`).value = { formula: `${dispItem.box}*${dispItem.qty}+${dispItem.loosePieces}` };
        } else {
          ws.getCell(`O${curRow}`).value = dispItem.box;
          ws.getCell(`P${curRow}`).value = dispItem.qty;
          ws.getCell(`Q${curRow}`).value = { formula: `O${curRow}*P${curRow}` };
        }
        ws.getCell(`R${curRow}`).value = dispItem.remarks || "";

        ["I", "J", "K", "L", "M", "N", "O", "P", "Q", "R"].forEach(col => {
          const c = ws.getCell(`${col}${curRow}`);
          c.font = fontCambria12Regular;
          c.alignment = { horizontal: ["K", "L", "M", "N", "R"].includes(col) ? "left" : "center", vertical: "middle" };
          c.border = col === "R" ? { ...thinBorder, right: { style: "medium", color: { argb: "FF000000" } } } : thinBorder;
          if (col === "I" && i === 0) c.border = { ...c.border, top: { style: "medium", color: { argb: "FF000000" } } };
          if (col === "R" && i === 0) c.border = { ...c.border, top: { style: "medium", color: { argb: "FF000000" } } };
        });
      } else {
        // Empty dispatch row
        ["I", "J", "K", "L", "M", "N", "O", "P", "Q", "R"].forEach(col => {
          const c = ws.getCell(`${col}${curRow}`);
          c.border = col === "R" ? { ...thinBorder, right: { style: "medium", color: { argb: "FF000000" } } } : thinBorder;
          if (col === "I" && i === 0) c.border = { ...c.border, top: { style: "medium", color: { argb: "FF000000" } } };
          if (col === "R" && i === 0) c.border = { ...c.border, top: { style: "medium", color: { argb: "FF000000" } } };
        });
      }

      ws.getRow(curRow).height = 19.5;
    }

    // Apply vertical merges for multi-product dispatches on date and gatePassNo
    dispatchMergeRanges.forEach(({ startRow, endRow }) => {
      ws.mergeCells(`I${startRow}:I${endRow}`);
      ws.mergeCells(`J${startRow}:J${endRow}`);
    });

    // --- TOTAL ROW ---
    const totalRow = Math.max(startDataRow + maxDataRows, startDataRow);

    ws.getCell(`A${totalRow}`).value = "TOTAL";
    ws.getCell(`E${totalRow}`).value = { formula: `SUM(E5:E${endIncomingRow})` };
    ws.getCell(`G${totalRow}`).value = { formula: `SUM(G5:G${endIncomingRow})` };

    ws.getCell(`I${totalRow}`).value = "TOTAL";
    ws.getCell(`Q${totalRow}`).value = { formula: `SUM(Q5:Q${endDispatchRow})` };

    const totalBorder = {
      top: { style: "medium", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "thin", color: { argb: "FF000000" } },
      right: { style: "thin", color: { argb: "FF000000" } }
    };

    ["A", "B", "C", "D", "E", "F", "G"].forEach((col, idx) => {
      const c = ws.getCell(`${col}${totalRow}`);
      c.font = fontCambria14BoldBlackSummary;
      c.alignment = { horizontal: "center", vertical: "middle" };
      if (idx === 0) c.border = { ...totalBorder, left: { style: "medium", color: { argb: "FF000000" } } };
      else if (idx === 6) c.border = { ...totalBorder, right: { style: "medium", color: { argb: "FF000000" } } };
      else c.border = totalBorder;
    });

    ["I", "J", "K", "L", "M", "N", "O", "P", "Q", "R"].forEach((col, idx) => {
      const c = ws.getCell(`${col}${totalRow}`);
      c.font = fontCambria14BoldBlackSummary;
      c.alignment = { horizontal: "center", vertical: "middle" };
      if (idx === 0) c.border = { ...totalBorder, left: { style: "thin", color: { argb: "FF000000" } } };
      else if (idx === 9) c.border = { ...totalBorder, right: { style: "medium", color: { argb: "FF000000" } } };
      else c.border = totalBorder;
    });

    // Apply borders to empty cells in total row
    ["B", "C", "D", "F"].forEach(col => {
      const c = ws.getCell(`${col}${totalRow}`);
      c.border = totalBorder;
    });

    ws.getRow(totalRow).height = 23.25;

    // --- 8-LINE STOCK POSITION BLOCK ---
    const spStartRow = totalRow + 3;

    // Check active OpeningStock snapshot for this bottle
    let activeOpeningDoc = null;
    try {
      if (bottleDoc && bottleDoc._id) {
        activeOpeningDoc = await OpeningStock.findOne({
          company: company._id,
          bottleId: bottleDoc._id,
          isActive: true
        }).lean();
      }
    } catch (e) {}

    let liveStockForExport = null;
    if (activeOpeningDoc && bottleDoc && bottleDoc._id) {
      try {
        const liveRes = await computeLivePlainStock(bottleDoc._id, company._id, new Date());
        liveStockForExport = liveRes.plainStock ?? liveRes.availableStock ?? 0;
      } catch (e) {}
    }

    const opSnap = activeOpeningDoc?.snapshot || {};
    const stockPosItems = [
      { label: "TOTAL DISPATCH", value: activeOpeningDoc ? (opSnap.totalDispatch ?? 0) : null, formula: activeOpeningDoc ? null : `Q${totalRow}` },
      { label: "COATED", value: activeOpeningDoc ? (opSnap.coated ?? 0) : null },
      { label: "READY TO DISPATCH", value: activeOpeningDoc ? (opSnap.readyToDispatch ?? 0) : null },
      { label: "PENDING ORDER", value: activeOpeningDoc ? (opSnap.pendingOrders ?? 0) : null },
      { label: "SHAYONA USE", value: activeOpeningDoc ? (opSnap.shayonaUse ?? 0) : null },
      { label: "PLAIN BOTTLE AVL", value: liveStockForExport !== null ? liveStockForExport : null, isPlainAvl: liveStockForExport === null },
      { label: "PLAIN REJECTION/BROKEN", value: activeOpeningDoc ? (opSnap.plainRejectionBroken ?? 0) : null },
      { label: "PROCESS REJECTION/BROKEN", value: activeOpeningDoc ? (opSnap.processRejectionBroken ?? 0) : null }
    ];

    const blockBorder = {
      top: { style: "thin", color: { argb: "FF000000" } },
      left: { style: "thin", color: { argb: "FF000000" } },
      bottom: { style: "thin", color: { argb: "FF000000" } },
      right: { style: "thin", color: { argb: "FF000000" } }
    };

    const blockOuterBorder = {
      top: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "medium", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      right: { style: "medium", color: { argb: "FF000000" } }
    };

    stockPosItems.forEach((item, idx) => {
      const r = spStartRow + idx;
      const cellD = ws.getCell(`D${r}`);
      const cellE = ws.getCell(`E${r}`);

      cellD.value = item.label;
      cellD.font = { name: "Cambria", size: 11, bold: true };
      cellD.alignment = { horizontal: "center", vertical: "middle" };

      // Determine border style
      let borderD = blockBorder;
      let borderE = blockBorder;
      if (idx === 0) {
        borderD = { ...blockOuterBorder, bottom: { style: "thin", color: { argb: "FF000000" } } };
        borderE = { ...blockOuterBorder, bottom: { style: "thin", color: { argb: "FF000000" } } };
      } else if (idx === 7) {
        borderD = { ...blockBorder, bottom: { style: "medium", color: { argb: "FF000000" } } };
        borderE = { ...blockBorder, bottom: { style: "medium", color: { argb: "FF000000" } } };
      }
      cellD.border = borderD;
      cellE.border = borderE;

      if (item.isPlainAvl) {
        // Incoming total minus all other 7 lines (but only TOTAL DISPATCH from summary)
        cellE.value = { formula: `G${totalRow}-E${spStartRow}-E${spStartRow + 1}-E${spStartRow + 2}-E${spStartRow + 3}-E${spStartRow + 4}-E${spStartRow + 6}-E${spStartRow + 7}` };
      } else if (item.formula) {
        cellE.value = { formula: item.formula };
      }
      // Leave other values empty (no default value, not even 0)

      cellE.font = { name: "Cambria", size: 14, bold: true };
      cellE.alignment = { horizontal: "center", vertical: "middle" };
    });
  }
}

/**
 * Build Shreno workbook (Trade Layout)
 */
async function buildShrenoWorkbook(workbook, company, shrenoDocs, dispatchDocs, fyRange = null) {
  const existingSheetNames = new Set();

  // 1. Group records by Shreno product / description
  const productGroupMap = new Map();

  for (const doc of shrenoDocs) {
    const docDate = doc.date;
    const challanNo = doc.challanNo || "-";
    for (const item of doc.items || []) {
      const prodName = item.description || (item.plainBottle && (item.plainBottle.bottleName || item.plainBottle.plainBottleName)) || "Product";
      const key = prodName.trim().toUpperCase();

      if (!productGroupMap.has(key)) {
        productGroupMap.set(key, {
          productName: prodName,
          bottleId: (item.plainBottle && (item.plainBottle._id || item.plainBottle)) || null,
          incomingRows: [],
          dispatchRows: []
        });
      }

      const box = Number(item.box) || 0;
      const qty = Number(item.qty) || 0;
      const totalQty = Number(item.totalQty) || (box * qty);

      const isOldStock = Boolean(doc.isOldStock || doc.isOpeningBalance || /^\s*old\s*stock\s*$/i.test(String(challanNo || '')));
      productGroupMap.get(key).incomingRows.push({
        isOldStock,
        srNo: productGroupMap.get(key).incomingRows.length + 1,
        poDate: isOldStock ? null : (doc.poDate || null),
        poNo: isOldStock ? "" : (doc.poNo || "-"),
        poOrderQty: isOldStock ? null : (doc.poOrderQty || null),
        description: prodName,
        date: isOldStock ? null : docDate,
        challanNo: isOldStock ? "" : challanNo,
        box: isOldStock ? "" : box,
        qty: isOldStock ? "" : qty,
        totalQty
      });
    }
  }

  // Group dispatch records by product name
  for (const disp of dispatchDocs) {
    const docDate = disp.dispatchDate || disp.date;
    const dcNo = disp.dcNo || disp.gatePassNo || "-";

    for (const item of disp.items || []) {
      const prodName = item.productName || (item.bottleId && (item.bottleId.bottleName || item.bottleId.plainBottleName)) || "Product";
      const key = prodName.trim().toUpperCase();

      if (!productGroupMap.has(key)) {
        productGroupMap.set(key, {
          productName: prodName,
          bottleId: (item.bottleId && (item.bottleId._id || item.bottleId)) || null,
          incomingRows: [],
          dispatchRows: []
        });
      }

      const box = Number(item.box) || 0;
      const qty = Number(item.qty) || 0;
      const totalQty = Number(item.totalQty) || (box * qty);

      productGroupMap.get(key).dispatchRows.push({
        date: docDate,
        dcNo,
        productName: prodName,
        box,
        qty,
        totalQty
      });
    }
  }

  // Ensure Shreno products with OLD STOCK as of prevClosingDate have entries in productGroupMap
  if (fyRange) {
    const { computeShrenoOldStockForBottles } = require("./financialYear");
    const oldStockResults = await computeShrenoOldStockForBottles([], fyRange.prevClosingDate);
    for (const os of oldStockResults) {
      if (os.oldStock !== 0) {
        const prodName = os.bottleName || "Product";
        const key = prodName.trim().toUpperCase();
        if (!productGroupMap.has(key)) {
          productGroupMap.set(key, {
            productName: prodName,
            bottleId: os.bottleId,
            incomingRows: [],
            dispatchRows: []
          });
        }
      }
    }
  }

  // Prepend OLD STOCK rows for Shreno products in financial year exports
  if (fyRange) {
    const { computeShrenoOldStock } = require("./financialYear");
    for (const grp of productGroupMap.values()) {
      if (grp.bottleId) {
        const oldStock = await computeShrenoOldStock(grp.bottleId, fyRange.prevClosingDate);
        if (oldStock !== 0) {
          grp.incomingRows.unshift({
            isOldStock: true,
            srNo: 1,
            poDate: null,
            poNo: "",
            poOrderQty: null,
            description: "OLD STOCK",
            date: null,
            challanNo: "",
            box: "",
            qty: "",
            totalQty: oldStock
          });
          for (let idx = 1; idx < grp.incomingRows.length; idx++) {
            grp.incomingRows[idx].srNo = idx + 1;
          }
        }
      }
    }
  }

  // 2. Sort products alphabetically / naturally
  const sortedProductKeys = Array.from(productGroupMap.keys()).sort((a, b) => compareBottleNames(a, b));

  // 3. Create a worksheet per product
  for (const pKey of sortedProductKeys) {
    const grp = productGroupMap.get(pKey);
    const incRows = grp.incomingRows;
    const dispRows = grp.dispatchRows;

    if (incRows.length === 0 && dispRows.length === 0) continue;

    const sheetName = sanitizeSheetName(grp.productName, existingSheetNames);
    const ws = workbook.addWorksheet(sheetName, {
      pageSetup: {
        orientation: "landscape",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        paperSize: 9
      },
      views: [{ state: "frozen", ySplit: 2 }]
    });

    ws.columns = [
      { key: "A", width: 6 },   // SR NO
      { key: "B", width: 12 },  // PO DATE
      { key: "C", width: 16 },  // PO NO
      { key: "D", width: 14 },  // PO ORDER QTY
      { key: "E", width: 36 },  // DESCRIPTION
      { key: "F", width: 13 },  // DATE
      { key: "G", width: 18 },  // CHALLAN NO
      { key: "H", width: 11 },  // NO OF BOX
      { key: "I", width: 8 },   // QTY
      { key: "J", width: 14 },  // INCOMING QTY
      { key: "K", width: 12 },  // DATE (dispatch)
      { key: "L", width: 10 },  // D C NO
      { key: "M", width: 45 },  // PRODUCT NAME
      { key: "N", width: 12 },  // BOX
      { key: "O", width: 10 },  // QTY
      { key: "P", width: 14 },  // DISPATCH QTY
      { key: "Q", width: 12 },  // DATE (rejection)
      { key: "R", width: 10 },  // D.C NO
      { key: "S", width: 22 },  // DESCRIPTION
      { key: "T", width: 12 },  // REJECTION
      { key: "U", width: 16 }   // REMARKS
    ];

    // Styling
    const fontCalibri16BoldGreen = { name: "Calibri", size: 16, bold: true, color: { argb: "FF00B050" } };
    const fontCalibri12BoldPurple = { name: "Calibri", size: 12, bold: true, color: { argb: "FF7030A0" } };
    const fontCalibri11 = { name: "Calibri", size: 11 };
    const fontCalibri14BoldBlue = { name: "Calibri", size: 14, bold: true, color: { argb: "FF00B0F0" } };

    const thinBorder = {
      top: { style: "thin", color: { argb: "FFD3D3D3" } },
      left: { style: "thin", color: { argb: "FFD3D3D3" } },
      bottom: { style: "thin", color: { argb: "FFD3D3D3" } },
      right: { style: "thin", color: { argb: "FFD3D3D3" } }
    };

    const headerBorder = {
      top: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "thin", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      right: { style: "thin", color: { argb: "FF000000" } }
    };

    // --- ROW 1: Section Titles ---
    ws.mergeCells("A1:J1");
    const cellA1 = ws.getCell("A1");
    cellA1.value = "SHRENO INCOMING";
    cellA1.font = fontCalibri16BoldGreen;
    cellA1.alignment = { horizontal: "center", vertical: "middle" };

    ws.mergeCells("K1:P1");
    const cellK1 = ws.getCell("K1");
    cellK1.value = "SHRENO DISPATCH";
    cellK1.font = fontCalibri16BoldGreen;
    cellK1.alignment = { horizontal: "center", vertical: "middle" };

    ws.mergeCells("Q1:U1");
    const cellQ1 = ws.getCell("Q1");
    cellQ1.value = "REJECTION DETAIL";
    cellQ1.font = fontCalibri16BoldGreen;
    cellQ1.alignment = { horizontal: "center", vertical: "middle" };

    ws.getRow(1).height = 28;

    // --- ROW 2: Headers ---
    const headers = [
      { col: "A", text: "SR NO " },
      { col: "B", text: "PO DATE" },
      { col: "C", text: "PO NO" },
      { col: "D", text: "PO ORDER QTY" },
      { col: "E", text: "DESCRIPTION" },
      { col: "F", text: "DATE" },
      { col: "G", text: "CHALLAN NO" },
      { col: "H", text: "NO OF BOX" },
      { col: "I", text: "QTY" },
      { col: "J", text: "INCOMING QTY" },
      { col: "K", text: "DATE" },
      { col: "L", text: "D C NO" },
      { col: "M", text: "PRODUCT NAME" },
      { col: "N", text: "BOX " },
      { col: "O", text: "QTY" },
      { col: "P", text: "DISPATCH QTY" },
      { col: "Q", text: "DATE " },
      { col: "R", text: "D.C NO" },
      { col: "S", text: "DESCRIPTION" },
      { col: "T", text: "REJECTION" },
      { col: "U", text: "REMARKS" }
    ];

    ws.getRow(2).height = 24;
    headers.forEach(({ col, text }) => {
      const c = ws.getCell(`${col}2`);
      c.value = text;
      c.font = fontCalibri12BoldPurple;
      c.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      c.border = headerBorder;
    });

    // --- DATA ROWS (Row 3+) ---
    const maxDataRows = Math.max(incRows.length, dispRows.length);
    const startDataRow = 3;

    let prevPoKey = null;

    for (let i = 0; i < maxDataRows; i++) {
      const curRow = startDataRow + i;
      const inc = incRows[i];
      const disp = dispRows[i];

      if (inc) {
        const curPoKey = (!inc.isOldStock && (inc.poNo || inc.poDate || inc.poOrderQty))
          ? `${inc.poDate ? formatDateDDMMYY(inc.poDate) : ""}|${String(inc.poNo || "").trim()}|${inc.poOrderQty || 0}`
          : null;
        const isFirstInPoGroup = !curPoKey || curPoKey !== prevPoKey;
        prevPoKey = curPoKey;

        ws.getCell(`A${curRow}`).value = isFirstInPoGroup ? inc.srNo : "";
        if (inc.isOldStock) {
          ws.getCell(`B${curRow}`).value = "";
          ws.getCell(`C${curRow}`).value = "";
          ws.getCell(`D${curRow}`).value = "";
          ws.getCell(`E${curRow}`).value = inc.description;
          ws.getCell(`F${curRow}`).value = "";
          ws.getCell(`G${curRow}`).value = "";
          ws.getCell(`H${curRow}`).value = "";
          ws.getCell(`I${curRow}`).value = "";
          ws.getCell(`J${curRow}`).value = inc.totalQty;
        } else {
          ws.getCell(`B${curRow}`).value = (isFirstInPoGroup && inc.poDate) ? formatDateDDMMYY(inc.poDate) : "";
          ws.getCell(`C${curRow}`).value = isFirstInPoGroup ? (inc.poNo || "") : "";
          ws.getCell(`D${curRow}`).value = isFirstInPoGroup ? (inc.poOrderQty || "") : "";
          ws.getCell(`E${curRow}`).value = inc.description;
          ws.getCell(`F${curRow}`).value = formatDateDDMMYY(inc.date);
          ws.getCell(`G${curRow}`).value = inc.challanNo;
          ws.getCell(`H${curRow}`).value = inc.box;
          ws.getCell(`I${curRow}`).value = inc.qty;
          ws.getCell(`J${curRow}`).value = { formula: `H${curRow}*I${curRow}` };
        }

        ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"].forEach(col => {
          const c = ws.getCell(`${col}${curRow}`);
          c.font = fontCalibri11;
          c.alignment = { horizontal: col === "E" ? "left" : "center", vertical: "middle" };
          c.border = thinBorder;
        });
      }

      if (disp) {
        ws.getCell(`K${curRow}`).value = formatDateDDMMYY(disp.date);
        ws.getCell(`L${curRow}`).value = disp.dcNo;
        ws.getCell(`M${curRow}`).value = disp.productName;
        ws.getCell(`N${curRow}`).value = disp.box;
        ws.getCell(`O${curRow}`).value = disp.qty;
        ws.getCell(`P${curRow}`).value = { formula: `N${curRow}*O${curRow}` };

        ["K", "L", "M", "N", "O", "P"].forEach(col => {
          const c = ws.getCell(`${col}${curRow}`);
          c.font = fontCalibri11;
          c.alignment = { horizontal: col === "M" ? "left" : "center", vertical: "middle" };
          c.border = thinBorder;
        });
      }
    }

    // --- TOTAL ROW ---
    const totalRow = Math.max(startDataRow + maxDataRows, startDataRow);
    const endIncRow = incRows.length > 0 ? (startDataRow + incRows.length - 1) : startDataRow;
    const endDispRow = dispRows.length > 0 ? (startDataRow + dispRows.length - 1) : startDataRow;

    ws.getCell(`A${totalRow}`).value = "TOTAL";
    ws.getCell(`D${totalRow}`).value = { formula: `SUM(D3:D${endIncRow})` };
    ws.getCell(`E${totalRow}`).value = "TOTAL";
    ws.getCell(`H${totalRow}`).value = { formula: `SUM(H3:H${endIncRow})` };
    ws.getCell(`J${totalRow}`).value = { formula: `SUM(J3:J${endIncRow})` };
    
    ws.getCell(`M${totalRow}`).value = "TOTAL";
    ws.getCell(`N${totalRow}`).value = { formula: `SUM(N3:N${endDispRow})` };
    ws.getCell(`P${totalRow}`).value = { formula: `SUM(P3:P${endDispRow})` };

    const totalBorder = {
      top: { style: "medium", color: { argb: "FF000000" } },
      bottom: { style: "medium", color: { argb: "FF000000" } },
      left: { style: "thin", color: { argb: "FF000000" } },
      right: { style: "thin", color: { argb: "FF000000" } }
    };

    const allCols = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M", "N", "O", "P", "Q", "R", "S", "T", "U"];
    allCols.forEach((col, idx) => {
      const c = ws.getCell(`${col}${totalRow}`);
      c.font = { name: "Calibri", size: 14, bold: true };
      c.alignment = { horizontal: "center", vertical: "middle" };
      let style = totalBorder;
      if (idx === 0) style = { ...totalBorder, left: { style: "medium", color: { argb: "FF000000" } } };
      if (idx === allCols.length - 1) style = { ...totalBorder, right: { style: "medium", color: { argb: "FF000000" } } };
      c.border = style;
    });

    ws.getRow(totalRow).height = 23.25;

    // --- TOTAL INCOMING & TOTAL DISPATCH (below summary) ---
    const incRowIdx = totalRow + 2;
    const dispRowIdx = totalRow + 3;

    ws.getCell(`M${incRowIdx}`).value = "TOTAL INCOMING";
    ws.getCell(`M${incRowIdx}`).font = { name: "Calibri", size: 12, bold: true };
    ws.getCell(`N${incRowIdx}`).value = { formula: `J${totalRow}` };
    ws.getCell(`N${incRowIdx}`).font = { name: "Calibri", size: 14, bold: true };
    ws.getCell(`N${incRowIdx}`).alignment = { horizontal: "center", vertical: "middle" };

    ws.getCell(`M${dispRowIdx}`).value = "TOTAL DISPATCH";
    ws.getCell(`M${dispRowIdx}`).font = { name: "Calibri", size: 12, bold: true };
    ws.getCell(`N${dispRowIdx}`).value = { formula: `P${totalRow}` };
    ws.getCell(`N${dispRowIdx}`).font = { name: "Calibri", size: 14, bold: true };
    ws.getCell(`N${dispRowIdx}`).alignment = { horizontal: "center", vertical: "middle" };
  }
}

module.exports = {
  generateCompanySummaryWorkbook,
  formatDateDDMMYY,
  getFinancialYear,
  sanitizeSheetName,
  compareBottleNames
};
