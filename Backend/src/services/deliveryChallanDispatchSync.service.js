const mongoose = require("mongoose");
const DeliveryChallan = require("../models/DeliveryChallan");
const { matchBottleNameFromMaster } = require("../utils/bottleMatching");

function parseBoxCount(boxStr, looseQty = 0) {
  if (!boxStr) return Number(looseQty) > 0 ? 1 : 0;
  const str = String(boxStr).trim();
  const match = str.match(/^(\d+)\s*\+\s*\((\d+)\s*\*\s*(\d+)\)$/);
  if (match) return parseInt(match[1]) + parseInt(match[2]);
  const looseOnlyMatch = str.match(/^\((\d+)\s*\*\s*(\d+)\)$/);
  if (looseOnlyMatch) return parseInt(looseOnlyMatch[1]);
  const plusMatch = str.match(/^(\d+)\s*\+\s*(\d+)$/);
  if (plusMatch) return parseInt(plusMatch[1]) + 1;
  const num = parseInt(str);
  const baseNum = isNaN(num) ? 0 : num;
  if (Number(looseQty) > 0 && !str.includes('+') && !str.includes('*')) {
    return baseNum + 1;
  }
  return baseNum;
}

function resolveBottleFromTitle(title, allBottles) {
  if (!title) return null;
  let match = matchBottleNameFromMaster(title, allBottles);
  if (match && match.bottleName && match.bottleName !== "MISSING") {
    return allBottles.find(
      (b) => b.bottleName === match.bottleName || b.plainBottleName === match.bottleName
    );
  }
  const cleaned = title.replace(/\s*-\s*[A-Z0-9\s]+PC.*$/i, "").trim();
  if (cleaned && cleaned !== title) {
    match = matchBottleNameFromMaster(cleaned, allBottles);
    if (match && match.bottleName && match.bottleName !== "MISSING") {
      return allBottles.find(
        (b) => b.bottleName === match.bottleName || b.plainBottleName === match.bottleName
      );
    }
  }
  const normStrict = title.toUpperCase().replace(/[^A-Z0-9]/g, "");
  for (const b of allBottles) {
    const bStrict = (b.plainBottleName || b.bottleName || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    if (bStrict && (normStrict.includes(bStrict) || bStrict.includes(normStrict))) {
      return b;
    }
    for (const alt of b.bottleNames || []) {
      const altStrict = alt.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (altStrict && (normStrict.includes(altStrict) || altStrict.includes(normStrict))) {
        return b;
      }
    }
  }
  return null;
}

function extractCoatingShade(desc) {
  if (!desc) return null;
  const parts = desc.split(/[-+]/).map((s) => s.trim()).filter(Boolean);
  if (parts.length > 0) return parts[0];
  return null;
}

/**
 * Sync a DeliveryChallan document to the Dispatch collection
 * @param {Object|String} challanDocOrId - Mongoose document or ID
 */
async function syncChallanToDispatch(challanDocOrId) {
  try {
    const DeliveryChallan = mongoose.model("DeliveryChallan");
    const Dispatch = mongoose.model("Dispatch");
    const BottlePerBox = mongoose.model("BottlePerBox");
    const Variant = mongoose.model("Variant");

    let dc = challanDocOrId;
    if (typeof challanDocOrId === "string" || challanDocOrId instanceof mongoose.Types.ObjectId) {
      dc = await DeliveryChallan.findById(challanDocOrId).lean();
    } else if (typeof challanDocOrId.toObject === "function") {
      dc = challanDocOrId.toObject();
    }

    if (!dc) return null;

    if (dc.isDeleted) {
      await Dispatch.updateOne(
        { deliveryChallanId: dc._id },
        { $set: { isDeleted: true } }
      );
      return null;
    }

    const [allBottles, allVariants] = await Promise.all([
      BottlePerBox.find({ isDeleted: { $ne: true } }).lean(),
      Variant.find({ isDeleted: { $ne: true } }).lean(),
    ]);

    const plainBottleKeysSet = new Set();
    const items = [];

    for (const it of dc.items || []) {
      let matchedVariant = null;
      if (it.variantId) {
        matchedVariant = allVariants.find(
          (v) => String(v._id) === String(it.variantId)
        );
      }
      if (!matchedVariant && it.description) {
        const descUpper = it.description.toUpperCase();
        matchedVariant = allVariants.find((v) => {
          const vName = (v.variantName || "").trim().toUpperCase();
          if (vName.length < 3) return false;
          return descUpper.includes(vName);
        });
      }
      const coatingShade = extractCoatingShade(it.description);

      if (Array.isArray(it.bottleLines) && it.bottleLines.length > 0) {
        for (const bl of it.bottleLines) {
          const blBoxes = Number(bl.boxes) || 0;
          const blLoose = Number(bl.loose) || 0;
          const blUnit = Number(bl.bottlePerBox) || 1;
          const blQty = Number(bl.qty) || (blBoxes * blUnit + blLoose);
          if (blQty <= 0 && blBoxes <= 0 && blLoose <= 0) continue;
          const bDoc = bl.bottleId
            ? allBottles.find((b) => String(b._id) === String(bl.bottleId))
            : resolveBottleFromTitle(bl.bottleName, allBottles);
          const bId = bDoc ? bDoc._id : (bl.bottleId || null);
          const pName = bDoc ? (bDoc.plainBottleName || bDoc.bottleName) : (bl.bottleName || it.title || "Unmapped");
          if (pName && pName !== "Unmapped") {
            plainBottleKeysSet.add(pName.trim().toUpperCase());
          }
          const bCount = blBoxes + (blLoose > 0 ? 1 : 0);
          items.push({
            bottleId: bId || null,
            coatingShade: coatingShade || null,
            printingTypeId: null,
            detectedTextColor: matchedVariant?.detectedTextColor || "Not Detected",
            variantId: matchedVariant ? matchedVariant._id : null,
            productName: pName,
            printing: it.description || null,
            box: bCount,
            qty: blUnit,
            totalQty: blQty,
            planId: it.planId || null,
            planType: it.planType || null,
            boxes: blBoxes,
            loose: blLoose,
          });
        }
        continue;
      }

      const bottleDoc = it.bottleId
        ? allBottles.find((b) => String(b._id) === String(it.bottleId))
        : resolveBottleFromTitle(it.title, allBottles);
      const bottleId = bottleDoc ? bottleDoc._id : (it.bottleId || null);
      const plainName = bottleDoc
        ? bottleDoc.plainBottleName || bottleDoc.bottleName
        : it.bottleName || it.title || "Unmapped";

      if (plainName && plainName !== "Unmapped") {
        plainBottleKeysSet.add(plainName.trim().toUpperCase());
      }

      const looseQty = Number(it.loose) || 0;
      const fullBoxes = Number(it.boxes) || 0;
      let boxCount = parseBoxCount(it.box, looseQty);
      if (!boxCount) {
        boxCount = fullBoxes + (looseQty > 0 ? 1 : 0);
      }
      if (!boxCount && it.boxCount !== undefined && it.boxCount !== null) {
        boxCount = Number(it.boxCount) || 0;
      }
      if (looseQty > 0 && boxCount <= fullBoxes) {
        boxCount = fullBoxes + 1;
      }
      const unit = Number(it.unit) || 1;
      const total = Number(it.total) || (Number(it.boxes) * unit + looseQty) || (boxCount * unit);

      items.push({
        bottleId: bottleId || null,
        coatingShade: coatingShade || null,
        printingTypeId: null,
        detectedTextColor: matchedVariant?.detectedTextColor || "Not Detected",
        variantId: matchedVariant ? matchedVariant._id : null,
        productName: it.title || it.bottleName || null,
        printing: it.description || null,
        box: boxCount,
        qty: unit,
        totalQty: total,
        planId: it.planId || null,
        planType: it.planType || null,
        boxes: Number(it.boxes) || 0,
        loose: Number(it.loose) || 0,
      });
    }

    const plainBottleKeys = Array.from(plainBottleKeysSet);

    const dispatchData = {
      dispatchDate: dc.challanDate ? new Date(dc.challanDate) : new Date(dc.createdAt || Date.now()),
      gatePassNo: dc.challanNo,
      companyId: dc.companyId,
      deliveryChallanId: dc._id,
      challanType: dc.challanType || "shayoona",
      remarks: dc.remarks || "",
      items,
      plainBottleKeys,
      createdBy: dc.createdBy || null,
      isDeleted: false,
    };

    const updated = await Dispatch.findOneAndUpdate(
      { deliveryChallanId: dc._id },
      { $set: dispatchData, $setOnInsert: { createdAt: new Date() } },
      { upsert: true, returnDocument: "after" }
    );

    return updated;
  } catch (err) {
    console.error("syncChallanToDispatch error:", err.message);
    return null;
  }
}

/**
 * Mark linked dispatch as deleted
 */
async function deleteChallanDispatch(challanId) {
  try {
    const Dispatch = mongoose.model("Dispatch");
    await Dispatch.updateOne(
      { deliveryChallanId: challanId },
      { $set: { isDeleted: true } }
    );
  } catch (err) {
    console.error("deleteChallanDispatch error:", err.message);
  }
}

/**
 * Sync all existing Delivery Challans to Dispatch collection
 */
async function syncAllChallansToDispatch() {
  try {
    const DeliveryChallan = mongoose.model("DeliveryChallan");
    const dcs = await DeliveryChallan.find({ isDeleted: { $ne: true } }).lean();
    for (const dc of dcs) {
      await syncChallanToDispatch(dc);
    }
    console.log(`[Sync] Successfully synced ${dcs.length} Delivery Challans to Dispatch register.`);
  } catch (err) {
    console.error("syncAllChallansToDispatch error:", err.message);
  }
}

module.exports = {
  syncChallanToDispatch,
  deleteChallanDispatch,
  syncAllChallansToDispatch,
};

