const BottleSpec = require("../models/Bottlespecs");
const BottlePerBox = require("../models/BottlePerBox");
const Brand = require("../models/Brand");
const mongoose = require("mongoose");
const { normalizeBottleName: normalizeBottlePerBoxName } = require("./lacquerGroupKey");
const { matchVariantCandidates, resolvePlanVariants } = require("./variantLinkingHelper");

const getId = value => {
  const id = value?._id || value;
  if (id === null || id === undefined) return "";
  if (typeof id === "string" || typeof id === "number") return String(id);
  return typeof id.toHexString === "function" ? id.toHexString() : "";
};

const getObjectIds = values =>
  [...new Set(values.map(getId).filter(id => mongoose.Types.ObjectId.isValid(id)))];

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

const addPlanMasterDisplay = async rows => {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const bottleNames = rows.map(getBottleName).filter(Boolean);
  const specIds = getObjectIds(rows.map(row => row.itemId || row.bottleSpecId));
  const bottlePerBoxIds = getObjectIds(rows.map(row => row.plainBottleId || row.bottleId));
  const companyIds = getObjectIds(rows.map(row => row.companyId));
  const specBottleRegexes = buildTolerantRegexes(bottleNames, normalizeBottleSpecName, "[\\s\\-+]*");
  const bottlePerBoxRegexes = buildBottleRegexes(bottleNames);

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

  const [specs, bottlePerBoxes, brands] = await Promise.all([
    specConditions.length
      ? BottleSpec.find({ isDeleted: { $ne: true }, $or: specConditions }).select("_id bottleName").lean()
      : [],
    bottlePerBoxConditions.length
      ? BottlePerBox.find({ isDeleted: { $ne: true }, $or: bottlePerBoxConditions })
        .select("_id plainBottleName bottleName bottleNames")
        .lean()
      : [],
    companyIds.length
      ? Brand.find({ companyId: { $in: companyIds }, isDeleted: { $ne: true } }).select("_id name companyId").lean()
      : []
  ]);
  const variantResolutions = await resolvePlanVariants(rows);
  const specsById = new Map(specs.map(spec => [getId(spec), spec]));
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
  const brandsByCompany = new Map();
  for (const brand of brands) {
    const companyId = getId(brand.companyId);
    const companyBrands = brandsByCompany.get(companyId) || [];
    companyBrands.push(brand);
    brandsByCompany.set(companyId, companyBrands);
  }

  return rows.map((row, rowIndex) => {
    const bottleName = getBottleName(row);
    const normalizedBottleName = normalizeBottleSpecName(bottleName);
    const normalizedBottlePerBoxName = normalizeBottlePerBoxName(bottleName);
    const specId = getId(row.itemId || row.bottleSpecId);
    const spec = (specId && specsById.get(specId)) || specsByName.get(normalizedBottleName) || null;
    const bpbId = getId(row.plainBottleId || row.bottleId);
    const hasBottlePerBox = (bpbId && bottlePerBoxIdsFound.has(bpbId)) ||
      bottlePerBoxNamesFound.has(normalizedBottlePerBoxName);

    const companyBrands = brandsByCompany.get(getId(row.companyId)) || [];
    const storedBrandId = getId(row.brandId);
    const storedBrand = storedBrandId
      ? companyBrands.find(brand => getId(brand) === storedBrandId)
      : null;
    const textBrandMatch = !storedBrandId && row.brandName
      ? matchVariantCandidates(
        row.brandName,
        companyBrands.map(brand => ({ ...brand, variantName: brand.name }))
      ).candidate
      : null;
    const resolvedBrand = companyBrands.find(brand =>
      getId(brand) === variantResolutions[rowIndex].resolvedBrandId
    );
    const inferredBrand = storedBrand || textBrandMatch || resolvedBrand ||
      (!storedBrandId && !String(row.brandName || "").trim() && spec && companyBrands.length === 1
        ? companyBrands[0]
        : null);

    return {
      ...row,
      bottleNotInMaster: !hasBottlePerBox,
      bottleSpecNotInMaster: !spec,
      bottlePerBoxNotInMaster: !hasBottlePerBox,
      resolvedVariantId: variantResolutions[rowIndex].resolvedVariantId,
      resolvedVariantName: variantResolutions[rowIndex].resolvedVariantName,
      variantNotInMaster: variantResolutions[rowIndex].variantNotInMaster,
      variantLinkedToDifferentBottle: variantResolutions[rowIndex].variantLinkedToDifferentBottle,
      variantWrongCompanyOrBrand: variantResolutions[rowIndex].variantWrongCompanyOrBrand,
      variantAmbiguous: variantResolutions[rowIndex].variantAmbiguous,
      variantReason: variantResolutions[rowIndex].variantResolutionReason,
      variantStoredIdRejectedReason: variantResolutions[rowIndex].variantStoredIdRejectedReason,
      variantMatchedBy: variantResolutions[rowIndex].variantMatchedBy,
      matchedVariantName: variantResolutions[rowIndex].matchedVariantName,
      variantMatchedByShade: variantResolutions[rowIndex].variantMatchedByShade,
      brandNotInMaster: !inferredBrand,
      displayBrandId: inferredBrand ? inferredBrand._id : null,
      displayBrandName: inferredBrand ? inferredBrand.name : String(row.brandName || ""),
    };
  });
};

module.exports = { addPlanMasterDisplay };
