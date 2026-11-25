const makeEmptyLine = (template = {}, id) => ({
  ...template,
  id: id || `line_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
  variantId: '',
  materialCode: '',
  materialCodeDirty: true,
  description: '',
  box: '',
  fullBox: '',
  looseBox: template.looseBox || '1',
  looseQty: '',
  total: '',
  boxCount: 0,
  rate: '',
  taxableValue: '',
  jobWorkRate: '',
  jobWorkTaxableValue: '',
  remarks: '',
});

export const withTrailingEmptyVariantLine = (lines) => {
  const currentLines = Array.isArray(lines) ? lines : [];
  if (!currentLines.length) return [makeEmptyLine()];
  const lastLine = currentLines[currentLines.length - 1];
  return lastLine.variantId
    ? [...currentLines, makeEmptyLine(lastLine, `empty_after_${lastLine.id}`)]
    : currentLines;
};

export const setChallanVariantLine = (lines, lineIndex, selectedVariant, updateLine) => {
  const nextLines = withTrailingEmptyVariantLine(lines);
  if (lineIndex < 0 || lineIndex >= nextLines.length) return nextLines;
  nextLines[lineIndex] = updateLine(nextLines[lineIndex], selectedVariant);
  return withTrailingEmptyVariantLine(nextLines);
};

export const normalizeChallanKey = (val) => String(val || '').trim().toLowerCase().replace(/\s+/g, ' ');

export const getEffectiveLineAvailability = (specGroups, currentGroupIndex, currentLineIndex) => {
  if (!Array.isArray(specGroups)) return null;
  const currentGroup = specGroups[currentGroupIndex];
  if (!currentGroup) return null;
  const currentLine = currentGroup.variantLines?.[currentLineIndex];
  if (!currentLine) return null;

  const curBId = String(currentGroup.plainBottleId || currentLine.bottleId || '');
  const curBName = normalizeChallanKey(currentLine.bottleName || currentGroup.plainBottle || currentGroup.title);
  const curVId = String(currentLine.variantId || '');
  const curDesc = normalizeChallanKey(currentLine.description);

  if (!curVId && !curDesc) {
    return null;
  }

  let rawBoxes = currentLine.availableBoxes;
  let rawLoose = currentLine.availableLoose;
  let bpb = Number(currentLine.unit) || Number(currentLine.bottlePerBox) || 1;
  let bottleName = currentLine.bottleName || currentGroup.plainBottle || currentGroup.title || '';

  if (rawBoxes === undefined || rawBoxes === null) {
    for (let g = 0; g < specGroups.length; g++) {
      const gObj = specGroups[g];
      const gBId = String(gObj.plainBottleId || '');
      const gBName = normalizeChallanKey(gObj.plainBottle || gObj.title);
      for (const l of gObj.variantLines || []) {
        if (l.availableBoxes !== undefined && l.availableBoxes !== null) {
          const lBId = String(l.bottleId || gBId);
          const lBName = normalizeChallanKey(l.bottleName || gBName);
          const lVId = String(l.variantId || '');
          const lDesc = normalizeChallanKey(l.description);
          const bMatch = (curBId && lBId && curBId === lBId) || (curBName && lBName && curBName === lBName);
          const vMatch = (curVId && lVId && curVId === lVId) || (curDesc && lDesc && curDesc === lDesc);
          if (bMatch && vMatch) {
            rawBoxes = l.availableBoxes;
            rawLoose = l.availableLoose;
            bpb = Number(l.unit) || Number(l.bottlePerBox) || bpb;
            if (!bottleName) bottleName = l.bottleName || gBName;
            break;
          }
        }
      }
      if (rawBoxes !== undefined && rawBoxes !== null) break;
    }
  }

  if (rawBoxes === undefined || rawBoxes === null) {
    return null;
  }

  const numRawBoxes = Number(rawBoxes) || 0;
  const numRawLoose = Number(rawLoose) || 0;

  let priorBoxes = 0;
  let priorLoose = 0;

  for (let gIdx = 0; gIdx < specGroups.length; gIdx++) {
    const grp = specGroups[gIdx];
    const grpBId = String(grp.plainBottleId || '');
    const grpBName = normalizeChallanKey(grp.plainBottle || grp.title);
    const lines = grp.variantLines || [];

    for (let lIdx = 0; lIdx < lines.length; lIdx++) {
      if (gIdx === currentGroupIndex && lIdx === currentLineIndex) {
        break;
      }
      const line = lines[lIdx];
      const lineBId = String(line.bottleId || grpBId);
      const lineBName = normalizeChallanKey(line.bottleName || grpBName);
      const lineVId = String(line.variantId || '');
      const lineDesc = normalizeChallanKey(line.description);

      const bottleMatches = (curBId && lineBId && curBId === lineBId) || (curBName && lineBName && curBName === lineBName);
      const variantMatches = (curVId && lineVId && curVId === lineVId) || (curDesc && lineDesc && curDesc === lineDesc);

      if (bottleMatches && variantMatches) {
        priorBoxes += Number(line.fullBox) || 0;
        priorLoose += Number(line.looseQty) || 0;
      }
    }
    if (gIdx === currentGroupIndex) break;
  }

  const effBoxes = Math.max(0, numRawBoxes - priorBoxes);
  const effLoose = Math.max(0, numRawLoose - priorLoose);
  const effPieces = effBoxes * bpb + effLoose;

  return {
    availableBoxes: effBoxes,
    availableLoose: effLoose,
    availablePieces: effPieces,
    rawBoxes: numRawBoxes,
    rawLoose: numRawLoose,
    priorBoxes,
    priorLoose,
    bottleName,
    bottlePerBox: bpb
  };
};

export const capChallanLineQuantity = (field, value, effAvail) => {
  if (!effAvail || value === '' || value === undefined || value === null) {
    return { value, capped: false, message: null };
  }

  const num = Number(value);
  if (isNaN(num)) {
    return { value, capped: false, message: null };
  }

  if (field === 'fullBox') {
    const maxBoxes = effAvail.availableBoxes;
    if (num > maxBoxes) {
      return {
        value: String(maxBoxes),
        capped: true,
        message: `Only ${effAvail.availableBoxes} boxes + ${effAvail.availableLoose} available for ${effAvail.bottleName}`
      };
    }
  } else if (field === 'looseQty') {
    const maxLoose = effAvail.availableLoose;
    if (num > maxLoose) {
      return {
        value: String(maxLoose),
        capped: true,
        message: `Only ${effAvail.availableBoxes} boxes + ${effAvail.availableLoose} available for ${effAvail.bottleName}`
      };
    }
  }

  return { value, capped: false, message: null };
};
