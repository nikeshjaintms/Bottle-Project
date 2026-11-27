import ExcelJS from 'exceljs';

/**
 * Builds a styled Ready To Dispatch ExcelJS Workbook matching the target dispatch sheet design.
 */
export async function buildReadyToDispatchWorkbook({
  record,
  formattedDate,
  groupsToExport,
  getFormattedDescription,
}) {
  const wb = new ExcelJS.Workbook();
  const sheetName = record.sheetTitle
    ? record.sheetTitle.slice(0, 30).replace(/[:\\/?*\[\]]/g, '_')
    : 'Ready_To_Dispatch';

  const ws = wb.addWorksheet(sheetName, {
    pageSetup: {
      paperSize: 9, // A4
      orientation: 'portrait',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      horizontalCentered: true,
    },
  });

  ws.columns = [
    { key: 'sr', width: 8 },
    { key: 'desc', width: 58 },
    { key: 'boxes', width: 13 },
    { key: 'qty', width: 14 },
    { key: 'weight', width: 12 },
    { key: 'totalWeight', width: 14 },
  ];

  const thinBlack = { style: 'thin', color: { argb: 'FF000000' } };
  const medBlack = { style: 'medium', color: { argb: 'FF000000' } };
  const centerAlign = { horizontal: 'center', vertical: 'middle', wrapText: true };

  // Row 1: Title
  const r1 = ws.addRow([record.sheetTitle || 'Ready to Dispatch Material', '', '', '', '', '']);
  ws.mergeCells('A1:F1');
  r1.height = 40;
  r1.getCell(1).font = { name: 'Calibri', size: 20, bold: true, color: { argb: 'FF0B72B9' } };
  r1.getCell(1).alignment = centerAlign;

  // Row 2: Date
  const r2 = ws.addRow([formattedDate || '', '', '', '', '', '']);
  ws.mergeCells('A2:F2');
  r2.height = 24;
  r2.getCell(1).font = { name: 'Calibri', size: 13, bold: true, color: { argb: 'FF00AEEF' } };
  r2.getCell(1).alignment = centerAlign;

  // Row 3: Table Header
  const r3 = ws.addRow(['sr.no', 'description', 'no.of boxes', 'produced qty', 'weight', 'total weight']);
  r3.height = 40;
  for (let c = 1; c <= 6; c++) {
    const cell = r3.getCell(c);
    cell.font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FFC00000' } };
    cell.alignment = centerAlign;
  }

  let srNo = 1;
  (groupsToExport || []).forEach((grp) => {
    const bottleRow = ws.addRow([srNo++, grp.plainBottleName || '', '', '', '', '']);
    bottleRow.height = 24;
    bottleRow.getCell(1).font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FFC00000' } };
    bottleRow.getCell(1).alignment = centerAlign;
    bottleRow.getCell(2).font = { name: 'Calibri', size: 12, bold: true, underline: true, color: { argb: 'FF1F77B4' } };
    bottleRow.getCell(2).alignment = centerAlign;
    for (let c = 3; c <= 6; c++) {
      bottleRow.getCell(c).alignment = centerAlign;
    }

    (grp.variantLines || []).forEach((vl) => {
      const descStr = getFormattedDescription(vl);
      const boxesVal = Number(vl.noOfBoxes) || 0;
      const qtyVal = Number(vl.producedQty) || 0;
      const hasWeight = vl.weight !== null && vl.weight !== undefined && vl.weight !== '';
      const weightVal = hasWeight ? Number(Number(vl.weight).toFixed(3)) : '-';
      const hasTotalWeight = vl.totalWeight !== null && vl.totalWeight !== undefined && vl.totalWeight !== '';
      const totalWeightVal = hasTotalWeight ? Number(Number(vl.totalWeight).toFixed(1)) : '-';

      const lineRow = ws.addRow(['', descStr, boxesVal, qtyVal, weightVal, totalWeightVal]);
      const wrappedLines = Math.max(1, Math.ceil(String(descStr || '').length / 48));
      lineRow.height = Math.max(24, wrappedLines * 18 + 8);

      for (let c = 1; c <= 6; c++) {
        const cell = lineRow.getCell(c);
        cell.font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FF000000' } };
        cell.alignment = centerAlign;
      }
      if (hasWeight) {
        lineRow.getCell(5).numFmt = '0.000';
      }
    });

    // Blank spacer row
    const spacerRow = ws.addRow(['', '', '', '', '', '']);
    spacerRow.height = 20;
    for (let c = 1; c <= 6; c++) {
      spacerRow.getCell(c).alignment = centerAlign;
    }
  });

  // Grand Totals row
  const totalBoxesCalc = (groupsToExport || []).reduce(
    (sum, g) => sum + (g.variantLines || []).reduce((s, l) => s + (Number(l.noOfBoxes) || 0), 0),
    0
  );
  const totalQtyCalc = (groupsToExport || []).reduce(
    (sum, g) => sum + (g.variantLines || []).reduce((s, l) => s + (Number(l.producedQty) || 0), 0),
    0
  );
  let totalWeightCalc = 0;
  let hasWeightCalc = false;
  (groupsToExport || []).forEach((g) => {
    (g.variantLines || []).forEach((l) => {
      if (l.totalWeight !== null && l.totalWeight !== undefined && l.totalWeight !== '') {
        totalWeightCalc += Number(l.totalWeight);
        hasWeightCalc = true;
      }
    });
  });

  const totalRow = ws.addRow([
    '',
    '',
    totalBoxesCalc,
    totalQtyCalc,
    '',
    hasWeightCalc ? Number(totalWeightCalc.toFixed(1)) : '-',
  ]);
  totalRow.height = 26;
  for (let c = 1; c <= 6; c++) {
    const cell = totalRow.getCell(c);
    cell.font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FFC00000' } };
    cell.alignment = centerAlign;
  }

  const lastRow = ws.rowCount;
  // Thin black borders on every cell in A3:F(lastRow), medium outer border, and medium top border on Total row
  for (let r = 3; r <= lastRow; r++) {
    const row = ws.getRow(r);
    for (let c = 1; c <= 6; c++) {
      row.getCell(c).border = {
        top: (r === 3 || r === lastRow) ? medBlack : thinBlack,
        bottom: r === lastRow ? medBlack : thinBlack,
        left: c === 1 ? medBlack : thinBlack,
        right: c === 6 ? medBlack : thinBlack,
      };
    }
  }

  ws.pageSetup.printArea = `A1:F${lastRow}`;

  const filename = `${(record.sheetTitle || 'Ready_To_Dispatch').replace(/\s+/g, '_')}_${new Date(
    record.dispatchDate || Date.now()
  )
    .toISOString()
    .slice(0, 10)}.xlsx`;

  return { wb, filename, sheetName, lastRow };
}
