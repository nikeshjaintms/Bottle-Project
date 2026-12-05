const BottleSpec = require("../models/Bottlespecs");
const BottlePerBox = require("../models/BottlePerBox");
const Variant = require("../models/Variant");
const Brand = require("../models/Brand");
const mongoose = require("mongoose");
const { normalizeBottleName: normalizeBottlePerBoxName } = require("./lacquerGroupKey");
const { isVariantLinkedToPlainBottle, batchIsVariantLinkedToPlainBottle } = require("./variantLinkingHelper");

const getId = value => {
  const id = value?._id || value;
  if (id === null || id === undefined) return "";
  if (typeof id === "string" || typeof id === "number") return String(id);
  return typeof id.toHexString === "function" ? id.toHexString() : "";
};

const getObjectIds = values =>
  [...new Set(values.map(getId).filter(id => mongoose.Types.ObjectId.isValid(id)))];

const normalizeVariantName = value =>
  String(value || "").toUpperCase().replace(/[\s.]+/g, "");

const normalizeBottleSpecName = value =>
  String(value || "").toUpperCase().replace(/[\s\-+]+/g, "");

const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildTolerantRegexes = (names, normalize, separatorPattern) =>
  [...new Set(names.map(normalize).filter(Boolean))]
    .map(name => new RegExp(`^\\s*${[...name].map(escapeRegex).join(separatorPattern)}\\s*$`, "i"));

const buildBottleRegexes = names =>
  [...new Set(names.map(normalizeBottlePerBoxName).filter(Boolean))]
    .map(name => {
      const words = name.split(" ").map(word =>
        word === "ROLLON" ? "ROLL[\\s-]*ON" : escapeRegex(word)
      );
      return new RegExp(`^\\s*${words.join("\\s+")}\\s*$`, "i");
    });

const getBottleName = row =>
  row.plainBottleName || row.plainBottle || row.bottleName || "";

const getVariantName = row =>
  row.variantName ||
  row.printingToBeDone ||
  row.printingVariant ||
  row.variantId?.variantName ||
  "";

const addPlanMasterDisplay = async rows => {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const bottleNames = rows.map(getBottleName).filter(Boolean);
  const variantNames = rows.map(getVariantName).filter(Boolean);
  const specIds = getObjectIds(rows.map(row => row.itemId || row.bottleSpecId));
  const variantIds = getObjectIds(rows.map(row => row.variantId));
  const bottlePerBoxIds = getObjectIds(rows.map(row => row.plainBottleId || row.bottleId));
  const companyIds = getObjectIds(rows.map(row => row.companyId));
  const specBottleRegexes = buildTolerantRegexes(bottleNames, normalizeBottleSpecName, "[\\s\\-+]*");
  const bottlePerBoxRegexes = buildBottleRegexes(bottleNames);
  const variantRegexes = buildTolerantRegexes(variantNames, normalizeVariantName, "[\\s.]*");

  const specConditions = [];
  if (specIds.length) specConditions.push({ _id: { $in: specIds } });
  if (specBottleRegexes.length) specConditions.push({ bottleName: { $in: specBottleRegexes } });

  const bottlePerBoxConditions = [];
  if (bottlePerBoxIds.length) bottlePerBoxConditions.push({ _id: { $in: bottlePerBoxIds } });
  if (bottlePerBoxRegexes.length) {
    bottlePerBoxConditions.push(
      { plainBottleName: { $in: bottlePerBoxRegexes } },
      { bottleName: { $in: bottlePerBoxRegexes } },
      { bottleNames: { $in: bottlePerBoxRegexes } }
    );
  }

  const variantConditions = [];
  if (variantIds.length) variantConditions.push({ _id: { $in: variantIds } });
  if (variantRegexes.length) variantConditions.push({ variantName: { $in: variantRegexes } });

  const [specs, bottlePerBoxes, variants, brands] = await Promise.all([
    specConditions.length
      ? BottleSpec.find({ isDeleted: { $ne: true }, $or: specConditions }).select("_id bottleName").lean()
      : [],
    bottlePerBoxConditions.length
      ? BottlePerBox.find({ isDeleted: { $ne: true }, $or: bottlePerBoxConditions })
        .select("_id plainBottleName bottleName bottleNames")
        .lean()
      : [],
    variantConditions.length
      ? Variant.find({ isDeleted: { $ne: true }, $or: variantConditions }).select("_id variantName bottleSpecId").lean()
      : [],
    companyIds.length
      ? Brand.find({ companyId: { $in: companyIds }, isDeleted: { $ne: true } }).select("_id name companyId").lean()
      : []
  ]);

  const variantBottleSpecIds = getObjectIds(variants.map(variant => variant.bottleSpecId));
  const variantBottleSpecs = variantBottleSpecIds.length
    ? await BottleSpec.find({
      _id: { $in: variantBottleSpecIds },
      isDeleted: { $ne: true }
    }).select("_id bottleName").lean()
    : [];
  const specsById = new Map(specs.map(spec => [getId(spec), spec]));
  const variantSpecsById = new Map(variantBottleSpecs.map(spec => [getId(spec), spec]));
  const specsByName = new Map();
  for (const spec of specs) {
    const normalized = normalizeBottleSpecName(spec.bottleName);
    if (normalized && !specsByName.has(normalized)) specsByName.set(normalized, spec);
  }
  const bottlePerBoxIdsFound = new Set(bottlePerBoxes.map(getId));
  const bottlePerBoxNamesFound = new Set();
  for (const bottle of bottlePerBoxes) {
    for (const name of [bottle.plainBottleName, bottle.bottleName, ...(bottle.bottleNames || [])]) {
      const normalized = normalizeBottlePerBoxName(name);
      if (normalized) bottlePerBoxNamesFound.add(normalized);
    }
  }
  const variantsById = new Map(variants.map(variant => [getId(variant), variant]));
  const variantsByName = new Map();
  for (const variant of variants) {
    const normalized = normalizeVariantName(variant.variantName);
    if (!normalized) continue;
    const matches = variantsByName.get(normalized) || [];
    matches.push(variant);
    variantsByName.set(normalized, matches);
  }
  const brandsByCompany = new Map();
  for (const brand of brands) {
    const companyId = getId(brand.companyId);
    const companyBrands = brandsByCompany.get(companyId) || [];
    companyBrands.push(brand);
    brandsByCompany.set(companyId, companyBrands);
  }

  // For rows that have both a bottle and variant, batch-check if variant is linked to that bottle
  // Group by bottle to perform efficient batch queries
  const rowsWithBothBottleAndVariant = rows.filter(row => {
    const bottleName = getBottleName(row);
    const variantName = getVariantName(row);
    return bottleName && variantName;
  });

  const linkedCheckMap = new Map();
  if (rowsWithBothBottleAndVariant.length > 0) {
    // Group by bottle name to batch-check each bottle's variants
    const byBottle = new Map();
    for (const row of rowsWithBothBottleAndVariant) {
      const bottleName = getBottleName(row);
      const variantId = getId(row.variantId);
      const variantName = getVariantName(row);
      if (!byBottle.has(bottleName)) {
        byBottle.set(bottleName, []);
      }
      byBottle.get(bottleName).push({ row, variantId, variantName });
    }

    // Batch-check each bottle's variants
    for (const [bottleName, entries] of byBottle) {
      // Collect all variant IDs and names for this bottle
      const variantIds = entries
        .map(e => e.variantId)
        .filter(Boolean)
        .filter((id, idx, arr) => arr.indexOf(id) === idx); // unique
      
      const variantNames = entries
        .map(e => e.variantName)
        .filter(Boolean)
        .filter((name, idx, arr) => arr.indexOf(name) === idx); // unique
      
      // Batch-check with both IDs and names
      const allVariantsToCheck = [...variantIds, ...variantNames];
      if (allVariantsToCheck.length > 0) {
        const linkedMap = await batchIsVariantLinkedToPlainBottle(bottleName, allVariantsToCheck);
        for (const { row, variantId, variantName } of entries) {
          // For rows with variantId, use the ID
          if (variantId) {
            const key = `${bottleName}|${variantId}`;
            linkedCheckMap.set(key, linkedMap.get(variantId) ?? false);
          }
          // For rows without variantId (Printing rows), store by variant name
          if (variantName) {
            const nameKey = `${bottleName}|${variantName}`;
            linkedCheckMap.set(nameKey, linkedMap.get(variantName) ?? false);
          }
        }
      }
    }
  }

  return rows.map(row => {
    const bottleName = getBottleName(row);
    const normalizedBottleName = normalizeBottleSpecName(bottleName);
    const normalizedBottlePerBoxName = normalizeBottlePerBoxName(bottleName);
    const specId = getId(row.itemId || row.bottleSpecId);
    const spec = (specId && specsById.get(specId)) || specsByName.get(normalizedBottleName) || null;
    const bpbId = getId(row.plainBottleId || row.bottleId);
    const hasBottlePerBox = (bpbId && bottlePerBoxIdsFound.has(bpbId)) ||
      bottlePerBoxNamesFound.has(normalizedBottlePerBoxName);

    const variantId = getId(row.variantId);
    const variant = (variantId && variantsById.get(variantId)) || null;
    const variantName = getVariantName(row);
    const normalizedVariantName = normalizeVariantName(variantName);
    const matchingVariants = variant
      ? [variant]
      : (variantsByName.get(normalizedVariantName) || []);
    const variantInMaster = matchingVariants.length > 0;
    
    // Use the batch-checked result for variant linking status
    // For rows with variantId (Lacquer), check by ID
    // For rows without variantId (Printing), check by name
    // If variant is not in the master at all, it's considered not linked (star should show)
    // If variant is in the master but not linked to this bottle, it's linked to a different bottle (star should show)
    let isVariantLinked = false;
    if (bottleName && variantInMaster) {
      if (variantId) {
        // Lacquer row with variantId
        isVariantLinked = linkedCheckMap.get(`${bottleName}|${variantId}`) ?? false;
      } else if (variantName) {
        // Printing row without variantId, check by name
        isVariantLinked = linkedCheckMap.get(`${bottleName}|${variantName}`) ?? false;
      }
    }
    
    const variantLinkedToDifferentBottle = bottleName && variantInMaster && !isVariantLinked;

    const hasBrand = Boolean(getId(row.brandId) || String(row.brandName || "").trim());
    const companyBrands = brandsByCompany.get(getId(row.companyId)) || [];
    const inferredBrand = !hasBrand && spec && companyBrands.length === 1 ? companyBrands[0] : null;

    return {
      ...row,
      bottleNotInMaster: !hasBottlePerBox,
      bottleSpecNotInMaster: !spec,
      bottlePerBoxNotInMaster: !hasBottlePerBox,
      variantNotInMaster: !variantInMaster,
      variantLinkedToDifferentBottle,
      displayBrandId: inferredBrand ? inferredBrand._id : null,
      displayBrandName: inferredBrand ? inferredBrand.name : ""
    };
  });
};

module.exports = { addPlanMasterDisplay };
