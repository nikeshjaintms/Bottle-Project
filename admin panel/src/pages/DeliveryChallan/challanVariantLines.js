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
  bottleLines: undefined,
  availableBoxes: undefined,
  availableLoose: undefined,
  availablePieces: undefined,
  cappedMessage: null,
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

export const formatBottleBoxSummary = (boxes, loose) => {
  const b = Number(boxes) || 0;
  const l = Number(loose) || 0;
  if (b > 0 && l > 0) return `${b} + (1*${l})`;
  if (b > 0) return String(b);
  if (l > 0) return `(1*${l})`;
  return '';
};

export const buildBottleLinesFromAvailability = (availBottleLines, existingBottleLines = []) => {
  const existing = Array.isArray(existingBottleLines) ? existingBottleLines : [];
  if (!Array.isArray(availBottleLines) || availBottleLines.length === 0) {
    if (existing.length > 0) {
      return existing.map((ex) => ({
        ...ex,
        availableBoxes: Number(ex.availableBoxes) || 0,
        availableLoose: Number(ex.availableLoose) || 0,
        availablePieces: Number(ex.availablePieces) || 0,
      }));
    }
    return null;
  }

  return availBottleLines.map((ab) => {
    const abId = ab.bottleId ? String(ab.bottleId) : '';
    const abName = normalizeChallanKey(ab.bottleName);
    const matchedPlan = ab.matchingPlans?.[0] || null;
    const ex = existing.find((e) => {
      const eId = e.bottleId ? String(e.bottleId) : '';
      const eName = normalizeChallanKey(e.bottleName);
      return (abId && eId && abId === eId) || (abName && eName && abName === eName);
    });

    const bpb = Number(ex?.bottlePerBox) || Number(ab.bottlePerBox) || 1;
    const rawBoxVal = ex?.fullBox !== undefined && ex?.fullBox !== '' ? ex.fullBox : ex?.boxes;
    const rawLooseVal = ex?.looseQty !== undefined && ex?.looseQty !== '' ? ex.looseQty : ex?.loose;
    const fullBox = rawBoxVal !== undefined && rawBoxVal !== null && rawBoxVal !== '' ? String(rawBoxVal) : '';
    const looseQty = rawLooseVal !== undefined && rawLooseVal !== null && rawLooseVal !== '' ? String(rawLooseVal) : '';
    const numBoxes = Number(fullBox) || 0;
    const numLoose = Number(looseQty) || 0;
    const qty = numBoxes * bpb + numLoose;

    return {
      bottleId: ab.bottleId || ex?.bottleId || null,
      bottleName: ab.bottleName || ex?.bottleName || '',
      planId: ex?.planId || matchedPlan?.planId || ab.planId || null,
      planType: ex?.planType || matchedPlan?.planType || ab.planType || null,
      availableBoxes: Number(ab.availableBoxes) || 0,
      availableLoose: Number(ab.availableLoose) || 0,
      availablePieces: Number(ab.availablePieces) || 0,
      bottlePerBox: bpb,
      fullBox,
      looseQty,
      qty,
      box: formatBottleBoxSummary(numBoxes, numLoose),
      cappedMessage: ex?.cappedMessage || null,
    };
  });
};

export const updateBottleSubRow = (prevGroups, gIdx, lIdx, subIdx, field, rawVal) => {
  const next = [...prevGroups];
  const grp = next[gIdx];
  if (!grp?.variantLines?.[lIdx]?.bottleLines?.[subIdx]) return prevGroups;

  const nextLines = [...grp.variantLines];
  const targetLine = { ...nextLines[lIdx] };
  const nextSub = [...targetLine.bottleLines];
  const bl = { ...nextSub[subIdx] };

  let val = rawVal;
  let cappedMessage = null;
  if (field === 'fullBox' && val !== '' && val !== undefined && val !== null) {
    const num = Number(val);
    const maxB = Number(bl.availableBoxes) || 0;
    if (!isNaN(num) && num > maxB) {
      val = String(maxB);
      cappedMessage = `Only ${maxB} boxes + ${Number(bl.availableLoose) || 0} available for ${bl.bottleName}`;
    }
  } else if (field === 'looseQty' && val !== '' && val !== undefined && val !== null) {
    const num = Number(val);
    const maxL = Number(bl.availableLoose) || 0;
    if (!isNaN(num) && num > maxL) {
      val = String(maxL);
      cappedMessage = `Only ${Number(bl.availableBoxes) || 0} boxes + ${maxL} available for ${bl.bottleName}`;
    }
  }

  bl[field] = val;
  bl.cappedMessage = cappedMessage;
  const numBoxes = Number(bl.fullBox) || 0;
  const numLoose = Number(bl.looseQty) || 0;
  const bpb = Number(bl.bottlePerBox) || 1;
  bl.qty = numBoxes * bpb + numLoose;
  bl.box = formatBottleBoxSummary(numBoxes, numLoose);
  nextSub[subIdx] = bl;

  const totalQty = nextSub.reduce((s, r) => s + (Number(r.qty) || 0), 0);
  const totalBoxes = nextSub.reduce((s, r) => s + (Number(r.fullBox) || 0), 0);
  const totalLoose = nextSub.reduce((s, r) => s + (Number(r.looseQty) || 0), 0);
  const looseBoxCount = nextSub.reduce((s, r) => s + ((Number(r.looseQty) || 0) > 0 ? 1 : 0), 0);

  targetLine.bottleLines = nextSub;
  targetLine.total = totalQty;
  targetLine.fullBox = totalBoxes ? String(totalBoxes) : '';
  targetLine.looseQty = totalLoose ? String(totalLoose) : '';
  targetLine.boxCount = totalBoxes + looseBoxCount;
  targetLine.box = formatBottleBoxSummary(totalBoxes, totalLoose);

  nextLines[lIdx] = targetLine;
  next[gIdx] = { ...grp, variantLines: nextLines };
  return next;
};

export const serializeBottleLinesForPayload = (line) => {
  if (!Array.isArray(line?.bottleLines) || line.bottleLines.length <= 1) return undefined;
  const active = line.bottleLines
    .filter((bl) => (Number(bl.fullBox) || 0) > 0 || (Number(bl.looseQty) || 0) > 0 || (Number(bl.qty) || 0) > 0)
    .map((bl) => ({
      bottleId: bl.bottleId || null,
      bottleName: bl.bottleName || '',
      planId: bl.planId || null,
      planType: bl.planType || null,
      boxes: Number(bl.fullBox) || 0,
      loose: Number(bl.looseQty) || 0,
      bottlePerBox: Number(bl.bottlePerBox) || 1,
      qty: Number(bl.qty) || 0,
      box: bl.box || formatBottleBoxSummary(bl.fullBox, bl.looseQty),
    }));
  return active.length > 0 ? active : undefined;
};

export const getChallanAvailabilityError = (specGroups) => {
  if (!Array.isArray(specGroups)) return null;
  for (const g of specGroups) {
    for (const line of g.variantLines || []) {
      if (line.cappedMessage) return line.cappedMessage;
      if (Array.isArray(line.bottleLines) && line.bottleLines.length > 1) {
        for (const bl of line.bottleLines) {
          if (bl.availableBoxes === undefined || bl.availableBoxes === null) continue;
          const reqB = Number(bl.fullBox || 0);
          const reqL = Number(bl.looseQty || 0);
          const availB = Number(bl.availableBoxes || 0);
          const availL = Number(bl.availableLoose || 0);
          if (reqB > availB || reqL > availL) {
            return `Only ${availB} boxes + ${availL} available for ${bl.bottleName || g.plainBottle || g.title || 'this bottle'}`;
          }
        }
        continue;
      }
      if (line.availableBoxes === undefined || line.availableBoxes === null) continue;
      const reqBoxes = Number(line.fullBox || 0);
      const reqLoose = Number(line.looseQty || 0);
      const availBoxes = Number(line.availableBoxes || 0);
      const availLoose = Number(line.availableLoose || 0);
      if (reqBoxes > availBoxes || reqLoose > availLoose) {
        return `Only ${availBoxes} boxes + ${availLoose} available for ${line.bottleName || g.plainBottle || g.title || 'this bottle'}`;
      }
    }
  }
  return null;
};
