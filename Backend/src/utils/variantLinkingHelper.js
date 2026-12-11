const BottlePerBox = require("../models/BottlePerBox");
const BottleSpec = require("../models/Bottlespecs");
const Variant = require("../models/Variant");
const Brand = require("../models/Brand");
const Company = require("../models/Company");
const mongoose = require("mongoose");
const { getConnectedBottleInfo } = require("./connectedBottlesHelper");

/**
 * Normalize a name for matching: uppercase and remove extra spaces, dashes, plus signs
 */
const normalizeBottleName = (value) =>
  String(value || "").toUpperCase().replace(/[\s\-+]+/g, "");

/**
 * Get ID string from various ID formats
 */
const getId = (value) => {
  const id = value?._id || value;
  if (id === null || id === undefined) return "";
  if (typeof id === "string" || typeof id === "number") return String(id);
  return typeof id.toHexString === "function" ? id.toHexString() : "";
};

const normalizeVariantName = value =>
  String(value || "")
    .toUpperCase()
    .replace(/&AMP;/g, "AND")
    .replace(/&/g, "AND")
    .replace(/[\s._-]+/g, "");

const getVariantEditLimit = length => length <= 4 ? 0 : (length <= 8 ? 1 : 2);

const damerauLevenshteinDistance = (left, right) => {
  const maxDistance = left.length + right.length;
  const matrix = Array.from({ length: left.length + 2 }, () =>
    Array(right.length + 2).fill(0)
  );
  matrix[0][0] = maxDistance;
  for (let i = 0; i <= left.length; i++) {
    matrix[i + 1][0] = maxDistance;
    matrix[i + 1][1] = i;
  }
  for (let j = 0; j <= right.length; j++) {
    matrix[0][j + 1] = maxDistance;
    matrix[1][j + 1] = j;
  }

  const lastSeen = new Map();
  for (let i = 1; i <= left.length; i++) {
    let lastMatchColumn = 0;
    for (let j = 1; j <= right.length; j++) {
      const previousRow = lastSeen.get(right[j - 1]) || 0;
      const previousColumn = lastMatchColumn;
      let substitutionCost = 1;
      if (left[i - 1] === right[j - 1]) {
        substitutionCost = 0;
        lastMatchColumn = j;
      }

      matrix[i + 1][j + 1] = Math.min(
        matrix[i][j] + substitutionCost,
        matrix[i + 1][j] + 1,
        matrix[i][j + 1] + 1,
        matrix[previousRow][previousColumn] +
          (i - previousRow - 1) + 1 + (j - previousColumn - 1)
      );
    }
    lastSeen.set(left[i - 1], i);
  }
  return matrix[left.length + 1][right.length + 1];
};

const normalizeShade = value =>
  String(value || "")
    .split("+")
    .flatMap(component => component.split(/[\s._-]+/))
    .map(component => normalizeVariantName(component))
    .filter(Boolean);

const getShadeDistance = (typedShade, candidateShade) => {
  const typed = normalizeShade(typedShade);
  const candidate = normalizeShade(candidateShade);
  if (!typed.length || typed.length !== candidate.length) return null;

  const findMinimumDistance = (typedIndex, usedIndexes, total) => {
    if (typedIndex === typed.length) return total;
    let minimum = Infinity;
    for (let candidateIndex = 0; candidateIndex < candidate.length; candidateIndex++) {
      if (usedIndexes.has(candidateIndex)) continue;
      const typedPart = typed[typedIndex];
      const candidatePart = candidate[candidateIndex];
      const distance = damerauLevenshteinDistance(typedPart, candidatePart);
      const limit = Math.min(
        getVariantEditLimit(typedPart.length),
        getVariantEditLimit(candidatePart.length)
      );
      if (distance > limit) continue;

      const nextUsedIndexes = new Set(usedIndexes);
      nextUsedIndexes.add(candidateIndex);
      minimum = Math.min(
        minimum,
        findMinimumDistance(typedIndex + 1, nextUsedIndexes, total + distance)
      );
    }
    return minimum;
  };

  const distance = findMinimumDistance(0, new Set(), 0);
  return Number.isFinite(distance) ? distance : null;
};

const matchVariantCandidates = (typedName, candidates, typedShade = "") => {
  const normalizedName = normalizeVariantName(typedName);
  if (!normalizedName) return { candidate: null, reason: "not_in_master" };

  const exactMatches = candidates.filter(candidate =>
    normalizeVariantName(candidate.variantName) === normalizedName
  );
  const nameMatches = exactMatches.length
    ? exactMatches.map(candidate => ({ candidate, distance: 0 }))
    : candidates
      .map(candidate => {
        const candidateName = normalizeVariantName(candidate.variantName);
        const distance = damerauLevenshteinDistance(normalizedName, candidateName);
        const limit = Math.min(
          getVariantEditLimit(normalizedName.length),
          getVariantEditLimit(candidateName.length)
        );
        return { candidate, distance, limit };
      })
      .filter(match => match.distance > 0 && match.distance <= match.limit);

  if (!nameMatches.length) return { candidate: null, reason: "not_in_master" };
  const bestDistance = Math.min(...nameMatches.map(match => match.distance));
  const bestMatches = nameMatches.filter(match => match.distance === bestDistance);
  if (bestMatches.length === 1) {
    return {
      candidate: bestMatches[0].candidate,
      distance: bestDistance,
      matchedBy: bestDistance ? "fuzzy" : "exact"
    };
  }

  const shadeMatches = bestMatches
    .map(match => ({
      ...match,
      shadeDistance: getShadeDistance(typedShade, match.candidate.coatingShade)
    }))
    .filter(match => match.shadeDistance !== null);
  if (shadeMatches.length) {
    const bestShadeDistance = Math.min(...shadeMatches.map(match => match.shadeDistance));
    const bestShadeMatches = shadeMatches.filter(match => match.shadeDistance === bestShadeDistance);
    if (bestShadeMatches.length === 1) {
      return {
        candidate: bestShadeMatches[0].candidate,
        distance: bestDistance,
        matchedBy: bestDistance ? "fuzzy" : "shade",
        matchedByShade: true
      };
    }
  }

  return { candidate: null, reason: "ambiguous" };
};

const escapeRegex = value => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildNormalizedVariantRegex = value => {
  const normalized = normalizeVariantName(value);
  return normalized
    ? new RegExp(`^\\s*${[...normalized].map(escapeRegex).join("[\\s._-]*")}\\s*$`, "i")
    : null;
};

const getPlanVariantName = row =>
  row?.variantName ||
  row?.printingToBeDone ||
  row?.printingVariant ||
  row?.variantId?.variantName ||
  "";

const getPlanBottleName = row =>
  row?.plainBottleName ||
  row?.plainBottle ||
  row?.bottleName ||
  "";

const loadPlainBottleVariantContext = async ({
  companyId,
  brandId,
  brandName,
  plainBottleId,
  bottleName,
  status,
  allowBrandInference = false
}) => {
  const companyIdString = getId(companyId);
  let company = companyIdString && mongoose.Types.ObjectId.isValid(companyIdString)
    ? await Company.findById(companyIdString).select("_id name").lean()
    : null;
  if (!company && companyId && typeof companyId === "string") {
    company = await Company.findOne({
      name: { $regex: new RegExp(`^${escapeRegex(companyId.trim())}$`, "i") },
      isDeleted: { $ne: true }
    }).select("_id name").lean();
  }
  if (!company) {
    return {
      variants: [],
      bottleLinkedVariantIds: new Set(),
      bottleNames: [],
      companyId: "",
      brandIds: new Set(),
      isShrenoCompany: false
    };
  }

  const isShrenoCompany = /shreno/i.test(company.name || "");
  const connection = await getConnectedBottleInfo(
    company._id,
    getId(plainBottleId) || plainBottleId || bottleName
  );
  const bottleNames = [...new Set([
    bottleName,
    ...(connection.bottleNames || [])
  ].map(name => String(name || "").trim()).filter(Boolean))];

  let companyBrands = await Brand.find({
    companyId: company._id,
    isDeleted: { $ne: true }
  }).select("_id name companyId").lean();

  const selectedBrandId = getId(brandId);
  let brandMatchedByInput = false;
  if (selectedBrandId) {
    const selectedBrand = companyBrands.find(brand => getId(brand) === selectedBrandId);
    if (!selectedBrand) {
      return {
        variants: [],
        bottleLinkedVariantIds: new Set(),
        bottleNames,
        companyId: getId(company),
        brandIds: new Set(),
        isShrenoCompany
      };
    }
    companyBrands = [selectedBrand];
    brandMatchedByInput = true;
  } else if (brandName) {
    const brandMatch = matchVariantCandidates(
      brandName,
      companyBrands.map(brand => ({ ...brand, variantName: brand.name }))
    );
    if (brandMatch.candidate) {
      companyBrands = [brandMatch.candidate];
      brandMatchedByInput = true;
    } else if (!allowBrandInference) {
      companyBrands = [];
    }
  } else {
    if (!allowBrandInference) {
      return {
        variants: [],
        bottleLinkedVariantIds: new Set(),
        bottleNames,
        companyId: getId(company),
        brandIds: new Set(),
        isShrenoCompany
      };
    }
  }

  if (companyBrands.length === 0) {
    return {
      variants: [],
      bottleLinkedVariantIds: new Set(),
      bottleNames,
      companyId: getId(company),
      brandIds: new Set(),
      isShrenoCompany
    };
  }

  if (bottleNames.length === 0) {
    return {
      variants: [],
      bottleLinkedVariantIds: new Set(),
      bottleNames,
      companyId: getId(company),
      brandIds: new Set(companyBrands.map(brand => getId(brand))),
      resolvedBrandId: companyBrands.length === 1 && (brandMatchedByInput || allowBrandInference)
        ? getId(companyBrands[0])
        : "",
      resolvedBrandName: companyBrands.length === 1 && (brandMatchedByInput || allowBrandInference)
        ? companyBrands[0].name || ""
        : "",
      isShrenoCompany
    };
  }

  const bottleNameRegexes = bottleNames.map(name =>
    new RegExp(`^${escapeRegex(name)}$`, "i")
  );
  const bottleSpecs = await BottleSpec.find({
    bottleName: { $in: bottleNameRegexes },
    isDeleted: { $ne: true }
  }).select("_id bottleName brandId variantId").lean();

  const linkedSpecIds = new Set(bottleSpecs.map(spec => getId(spec)));
  const bottleLinkedVariantIds = new Set();
  const directVariantIds = new Set();
  for (const spec of bottleSpecs) {
    if (spec.variantId) {
      const variantId = getId(spec.variantId);
      if (variantId) {
        directVariantIds.add(variantId);
        bottleLinkedVariantIds.add(variantId);
      }
    }
  }

  const variantQuery = {
    isDeleted: { $ne: true },
    $or: [
      { bottleSpecId: { $in: bottleSpecs.map(spec => spec._id) } },
      { _id: { $in: [...directVariantIds].filter(id => mongoose.Types.ObjectId.isValid(id)) } }
    ]
  };
  if (status === true) variantQuery.status = true;

  const variants = bottleSpecs.length > 0
    ? await Variant.find(variantQuery)
      .select("_id variantName bottleSpecId variantSize materialCode coatingShade image status detectedTextColor isHiddenInSgLabel isDeleted createdAt updatedAt")
      .populate({
        path: "bottleSpecId",
        select: "bottleName brandId printingTypeId printingColorId bottleSize",
        populate: [
          { path: "brandId", select: "name companyId", populate: { path: "companyId", select: "name" } },
          { path: "printingTypeId", select: "name" },
          { path: "printingColorId", select: "name" }
        ]
      })
      .sort({ createdAt: -1, _id: -1 })
      .lean()
    : [];

  for (const variant of variants) {
    if (linkedSpecIds.has(getId(variant.bottleSpecId))) {
      bottleLinkedVariantIds.add(getId(variant));
    }
  }

  const allowedBrandIds = new Set(companyBrands.map(brand => getId(brand)));
  const eligibleSpecs = bottleSpecs.filter(spec => allowedBrandIds.has(getId(spec.brandId)));
  const eligibleSpecIds = new Set(eligibleSpecs.map(spec => getId(spec)));
  const eligibleVariantIds = new Set(eligibleSpecs
    .map(spec => getId(spec.variantId))
    .filter(Boolean));
  for (const variant of variants) {
    if (eligibleSpecIds.has(getId(variant.bottleSpecId))) {
      eligibleVariantIds.add(getId(variant));
    }
  }

  const variantsById = new Map(variants.map(variant => [getId(variant), variant]));
  const eligibleVariants = [...eligibleVariantIds]
    .map(id => variantsById.get(id))
    .filter(Boolean)
    .filter(variant => {
      const ownerBrandId = getId(variant.bottleSpecId?.brandId);
      const ownerCompanyId = getId(variant.bottleSpecId?.brandId?.companyId);
      return (
        (!ownerBrandId || allowedBrandIds.has(ownerBrandId)) &&
        (!ownerCompanyId || ownerCompanyId === getId(company))
      );
    })
    .map(variant => ({
      ...variant,
      isLinked: true,
      connectedBottleName: variant.bottleSpecId?.bottleName || bottleNames[0]
    }));

  return {
    variants: eligibleVariants,
    bottleLinkedVariantIds,
    bottleNames,
    companyId: getId(company),
    brandIds: new Set(companyBrands.map(brand => getId(brand))),
    resolvedBrandId: companyBrands.length === 1 && (brandMatchedByInput || allowBrandInference)
      ? getId(companyBrands[0])
      : "",
    resolvedBrandName: companyBrands.length === 1 && (brandMatchedByInput || allowBrandInference)
      ? companyBrands[0].name || ""
      : "",
    isShrenoCompany
  };
};

const getVariantsForPlainBottle = async options =>
  (await loadPlainBottleVariantContext(options)).variants;

const resolvePlanVariants = async rows => {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const contextsByKey = new Map();
  const rowKeys = rows.map(row => {
    const key = [
      getId(row.companyId) || String(row.companyName || "").trim().toLowerCase(),
      getId(row.brandId) || String(row.brandName || "").trim().toLowerCase(),
      getId(row.plainBottleId || row.bottleId) || normalizeBottleName(getPlanBottleName(row))
    ].join("|");
    if (!contextsByKey.has(key)) {
      contextsByKey.set(key, {
        options: {
          companyId: row.companyId || row.companyName,
          brandId: row.brandId,
          brandName: row.brandName,
          plainBottleId: row.plainBottleId || row.bottleId,
          bottleName: getPlanBottleName(row),
          allowBrandInference: true
        },
        context: null
      });
    }
    return key;
  });

  await Promise.all([...contextsByKey.values()].map(async entry => {
    entry.context = await loadPlainBottleVariantContext(entry.options);
  }));

  const requestedNames = [...new Set(rows.map(getPlanVariantName).filter(Boolean))];
  const globalNameRegexes = requestedNames.map(buildNormalizedVariantRegex).filter(Boolean);
  const storedVariantIds = [...new Set(rows.map(row => getId(row.variantId)).filter(Boolean))]
    .filter(id => mongoose.Types.ObjectId.isValid(id));
  const globalVariants = globalNameRegexes.length || storedVariantIds.length
    ? await Variant.find({
      isDeleted: { $ne: true },
      $or: [
        ...(globalNameRegexes.length ? [{ variantName: { $in: globalNameRegexes } }] : []),
        ...(storedVariantIds.length ? [{ _id: { $in: storedVariantIds } }] : [])
      ]
    }).select("_id variantName bottleSpecId")
      .populate({
        path: "bottleSpecId",
        select: "brandId",
        populate: { path: "brandId", select: "companyId" }
      })
      .lean()
    : [];
  const globalVariantsById = new Map(globalVariants.map(variant => [getId(variant), variant]));
  const globalVariantsByName = new Map();
  for (const variant of globalVariants) {
    const normalized = normalizeVariantName(variant.variantName);
    const matches = globalVariantsByName.get(normalized) || [];
    matches.push(variant);
    globalVariantsByName.set(normalized, matches);
  }

  return rows.map((row, index) => {
    const context = contextsByKey.get(rowKeys[index]).context;
    const variantName = getPlanVariantName(row);
    const normalizedName = normalizeVariantName(variantName);
    const storedVariantId = getId(row.variantId);
    const storedVariant = storedVariantId ? globalVariantsById.get(storedVariantId) : null;
    const storedOwnerBrandId = getId(storedVariant?.bottleSpecId?.brandId);
    const storedOwnerCompanyId = getId(storedVariant?.bottleSpecId?.brandId?.companyId);
    const storedIdIsEligible = Boolean(
      storedVariant &&
      (
        context.variants.some(variant => getId(variant) === storedVariantId) ||
        (
          context.isShrenoCompany &&
          storedOwnerBrandId &&
          context.brandIds.has(storedOwnerBrandId) &&
          storedOwnerCompanyId === context.companyId
        )
      )
    );
    const storedIdWrongCompanyOrBrand = Boolean(
      storedVariant &&
      (
        (context.bottleLinkedVariantIds.has(storedVariantId) && !storedIdIsEligible) ||
        (storedOwnerBrandId && !context.brandIds.has(storedOwnerBrandId)) ||
        (storedOwnerCompanyId && storedOwnerCompanyId !== context.companyId)
      )
    );
    const storedIdRejectedReason = storedVariant
      ? (storedIdWrongCompanyOrBrand
        ? "wrong_company_or_brand"
        : (!context.bottleLinkedVariantIds.has(storedVariantId) ? "different_bottle" : null))
      : (storedVariantId ? "not_in_master" : null);

    if (storedIdIsEligible) {
      const eligibleStoredVariant = context.variants.find(variant =>
        getId(variant) === storedVariantId
      );
      const storedBrand = eligibleStoredVariant?.bottleSpecId?.brandId;
      const storedNameMatch = matchVariantCandidates(
        variantName,
        context.variants,
        row.coatingShade || row.colour || ""
      );
      const storedMatchByName = storedNameMatch.candidate &&
        getId(storedNameMatch.candidate) === storedVariantId &&
        storedNameMatch.matchedBy !== "exact";
      return {
        resolvedVariantId: storedVariantId,
        resolvedVariantName: storedVariant.variantName || variantName,
        variantNotInMaster: false,
        variantLinkedToDifferentBottle: false,
        variantWrongCompanyOrBrand: false,
        variantAmbiguous: false,
        variantResolutionReason: "variant_id",
        variantStoredIdRejectedReason: null,
        resolvedBrandId: getId(storedBrand) || context.resolvedBrandId,
        resolvedBrandName: storedBrand?.name || context.resolvedBrandName,
        variantMatchedBy: storedMatchByName ? storedNameMatch.matchedBy : "variant_id",
        matchedVariantName: storedMatchByName ? eligibleStoredVariant.variantName : null,
        variantMatchedByShade: Boolean(storedMatchByName && storedNameMatch.matchedByShade)
      };
    }

    const variantMatch = matchVariantCandidates(
      variantName,
      context.variants,
      row.coatingShade || row.colour || ""
    );
    if (variantMatch.candidate) {
      return {
        resolvedVariantId: getId(variantMatch.candidate),
        resolvedVariantName: variantMatch.candidate.variantName || variantName,
        variantNotInMaster: false,
        variantLinkedToDifferentBottle: false,
        variantWrongCompanyOrBrand: false,
        variantAmbiguous: false,
        variantResolutionReason: `${variantMatch.matchedBy}_name`,
        variantStoredIdRejectedReason: storedIdRejectedReason,
        variantMatchedBy: variantMatch.matchedBy,
        matchedVariantName: variantMatch.matchedBy === "exact"
          ? null
          : variantMatch.candidate.variantName,
        variantMatchedByShade: Boolean(variantMatch.matchedByShade),
        resolvedBrandId: getId(variantMatch.candidate.bottleSpecId?.brandId) || context.resolvedBrandId,
        resolvedBrandName: variantMatch.candidate.bottleSpecId?.brandId?.name || context.resolvedBrandName
      };
    }

    const globalExactMatches = globalVariantsByName.get(normalizedName) || [];
    if (context.isShrenoCompany) {
      const sameCompanyBrandMatches = globalExactMatches.filter(variant => {
        const ownerBrandId = getId(variant.bottleSpecId?.brandId);
        const ownerCompanyId = getId(variant.bottleSpecId?.brandId?.companyId);
        return (
          ownerBrandId &&
          context.brandIds.has(ownerBrandId) &&
          ownerCompanyId === context.companyId
        );
      });
      const shrenoVariantMatch = matchVariantCandidates(
        variantName,
        sameCompanyBrandMatches,
        row.coatingShade || row.colour || ""
      );
      if (shrenoVariantMatch.candidate) {
        const matchedVariant = shrenoVariantMatch.candidate;
        const matchedBrand = matchedVariant.bottleSpecId?.brandId;
        return {
          resolvedVariantId: getId(matchedVariant),
          resolvedVariantName: matchedVariant.variantName || variantName,
          variantNotInMaster: false,
          variantLinkedToDifferentBottle: false,
          variantWrongCompanyOrBrand: false,
          variantAmbiguous: false,
          variantResolutionReason: `company_brand_${shrenoVariantMatch.matchedBy}_name`,
          variantStoredIdRejectedReason: storedIdRejectedReason,
          variantMatchedBy: shrenoVariantMatch.matchedBy,
          matchedVariantName: shrenoVariantMatch.matchedBy === "exact"
            ? null
            : matchedVariant.variantName,
          variantMatchedByShade: Boolean(shrenoVariantMatch.matchedByShade),
          resolvedBrandId: getId(matchedBrand) || context.resolvedBrandId,
          resolvedBrandName: matchedBrand?.name || context.resolvedBrandName
        };
      }
    }

    const hasMasterMatch = globalExactMatches.length > 0 || Boolean(storedVariant);
    const hasSameCompanyBrandMatch = globalExactMatches.some(variant => {
      const ownerBrandId = getId(variant.bottleSpecId?.brandId);
      const ownerCompanyId = getId(variant.bottleSpecId?.brandId?.companyId);
      return (
        ownerBrandId &&
        context.brandIds.has(ownerBrandId) &&
        ownerCompanyId === context.companyId
      );
    });
    const hasWrongCompanyOrBrandMatch = !variantMatch.candidate && Boolean(
      storedIdWrongCompanyOrBrand ||
      (!hasSameCompanyBrandMatch && globalExactMatches.some(variant => {
        const variantId = getId(variant);
        const ownerBrandId = getId(variant.bottleSpecId?.brandId);
        const ownerCompanyId = getId(variant.bottleSpecId?.brandId?.companyId);
        return (
          (context.bottleLinkedVariantIds.has(variantId) && !context.variants.some(item => getId(item) === variantId)) ||
          (ownerBrandId && !context.brandIds.has(ownerBrandId)) ||
          (ownerCompanyId && ownerCompanyId !== context.companyId)
        );
      }))
    );
    const hasDifferentBottleMatch = !variantMatch.candidate && Boolean(
      (storedVariant && !context.bottleLinkedVariantIds.has(storedVariantId)) ||
      globalExactMatches.some(variant => !context.bottleLinkedVariantIds.has(getId(variant)))
    );

    return {
      resolvedVariantId: null,
      resolvedVariantName: variantName,
      variantNotInMaster: variantMatch.reason !== "ambiguous",
      variantLinkedToDifferentBottle: hasMasterMatch && hasDifferentBottleMatch,
      variantWrongCompanyOrBrand: hasWrongCompanyOrBrandMatch,
      variantAmbiguous: variantMatch.reason === "ambiguous",
      variantResolutionReason: variantMatch.reason === "ambiguous"
        ? "ambiguous"
        : (hasWrongCompanyOrBrandMatch
          ? "wrong_company_or_brand"
          : (hasDifferentBottleMatch ? "different_bottle" : "not_in_master")),
      variantStoredIdRejectedReason: storedIdRejectedReason,
      variantMatchedBy: null,
      matchedVariantName: null,
      variantMatchedByShade: false,
      resolvedBrandId: context.resolvedBrandId,
      resolvedBrandName: context.resolvedBrandName
    };
  });
};

/**
 * Check if a variant is linked to a plain bottle.
 * 
 * Rule: A variant belongs to a plain bottle if:
 * - It is linked to ANY of the plain bottle's bottle names (via Bottle Per Box record), OR
 * - It is linked to the plain bottle itself
 * 
 * Matching: by id first, otherwise normalised name
 * 
 * @param {string|ObjectId} plainBottleIdOrName - Plain bottle ID or name
 * @param {string|ObjectId} variantIdOrName - Variant ID or name
 * @param {Object} options - { plainBottleDoc, variantDoc, bottlePerBoxDoc } to avoid extra queries
 * @returns {Promise<boolean>} - true if variant is linked to plain bottle
 */
async function isVariantLinkedToPlainBottle(plainBottleIdOrName, variantIdOrName, options = {}) {
  // Get plain bottle document
  let plainBottle = options?.plainBottleDoc;
  if (!plainBottle) {
    const plainBottleId = getId(plainBottleIdOrName);
    const plainBottleName = typeof plainBottleIdOrName === 'string' ? plainBottleIdOrName : null;
    
    if (plainBottleId && mongoose.Types.ObjectId.isValid(plainBottleId)) {
      plainBottle = await BottlePerBox.findOne({
        _id: plainBottleId,
        isDeleted: false
      }).select("plainBottleName bottleName bottleNames").lean();
    } else if (plainBottleName) {
      plainBottle = await BottlePerBox.findOne({
        $or: [
          { plainBottleName: plainBottleName },
          { bottleName: plainBottleName },
          { bottleNames: plainBottleName }
        ],
        isDeleted: false
      }).select("plainBottleName bottleName bottleNames").lean();
    }
  }

  if (!plainBottle) return false;

  // Get variant document
  let variant = options?.variantDoc;
  if (!variant) {
    const variantId = getId(variantIdOrName);
    const variantName = typeof variantIdOrName === 'string' ? variantIdOrName : null;
    
    if (variantId && mongoose.Types.ObjectId.isValid(variantId)) {
      variant = await Variant.findOne({
        _id: variantId,
        isDeleted: false
      }).select("bottleSpecId variantName").lean();
    } else if (variantName) {
      variant = await Variant.findOne({
        variantName: { $regex: new RegExp(`^${variantName.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
        isDeleted: false
      }).select("bottleSpecId variantName").lean();
    }
  }

  if (!variant || !variant.bottleSpecId) return false;

  // Get the BottleSpec linked to this variant
  const variantSpec = await BottleSpec.findOne({
    _id: variant.bottleSpecId,
    isDeleted: false
  }).select("bottleName").lean();

  if (!variantSpec) return false;

  // Build set of all names for the plain bottle (normalized)
  const plainBottleNames = new Set([
    plainBottle.plainBottleName,
    plainBottle.bottleName,
    ...(Array.isArray(plainBottle.bottleNames) ? plainBottle.bottleNames : [])
  ]
    .filter(Boolean)
    .map(name => normalizeBottleName(name))
  );

  // Check if variant's BottleSpec matches any of the plain bottle's names
  const variantSpecName = normalizeBottleName(variantSpec.bottleName);
  return plainBottleNames.has(variantSpecName);
}

/**
 * Batch check if multiple variants are linked to a plain bottle.
 * Optimized for performance: one query per page, not per row.
 * 
 * @param {string|ObjectId} plainBottleIdOrName - Plain bottle ID or name
 * @param {Array<string|ObjectId>} variantIdsOrNames - Array of variant IDs or names
 * @returns {Promise<Map<string, boolean>>} - Map of variant ID/name to linking status
 */
async function batchIsVariantLinkedToPlainBottle(plainBottleIdOrName, variantIdsOrNames = []) {
  if (!Array.isArray(variantIdsOrNames) || variantIdsOrNames.length === 0) {
    return new Map();
  }

  // Get plain bottle document
  const plainBottleId = getId(plainBottleIdOrName);
  const plainBottleName = typeof plainBottleIdOrName === 'string' ? plainBottleIdOrName : null;
  
  let plainBottle;
  if (plainBottleId && mongoose.Types.ObjectId.isValid(plainBottleId)) {
    plainBottle = await BottlePerBox.findOne({
      _id: plainBottleId,
      isDeleted: false
    }).select("plainBottleName bottleName bottleNames").lean();
  } else if (plainBottleName) {
    plainBottle = await BottlePerBox.findOne({
      $or: [
        { plainBottleName: plainBottleName },
        { bottleName: plainBottleName },
        { bottleNames: plainBottleName }
      ],
      isDeleted: false
    }).select("plainBottleName bottleName bottleNames").lean();
  }

  if (!plainBottle) {
    const result = new Map();
    variantIdsOrNames.forEach(variant => {
      result.set(getId(variant) || variant, false);
    });
    return result;
  }

  // Build set of all names for the plain bottle (normalized)
  const plainBottleNames = new Set([
    plainBottle.plainBottleName,
    plainBottle.bottleName,
    ...(Array.isArray(plainBottle.bottleNames) ? plainBottle.bottleNames : [])
  ]
    .filter(Boolean)
    .map(name => normalizeBottleName(name))
  );

  // Get all variant IDs in one query
  const variantIds = variantIdsOrNames
    .map(v => getId(v))
    .filter(id => id && mongoose.Types.ObjectId.isValid(id));

  const variantNames = variantIdsOrNames
    .filter(v => typeof v === 'string' && !mongoose.Types.ObjectId.isValid(v));

  // Query all variants with one database call
  const variants = await Variant.find({
    $or: [
      { _id: { $in: variantIds } },
      { variantName: { $in: variantNames.map(name => new RegExp(`^${name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')) } }
    ],
    isDeleted: false
  }).select("_id variantName bottleSpecId").lean();

  if (variants.length === 0) {
    const result = new Map();
    variantIdsOrNames.forEach(variant => {
      result.set(getId(variant) || variant, false);
    });
    return result;
  }

  // Get all BottleSpecs in one query
  const specIds = variants
    .map(v => getId(v.bottleSpecId))
    .filter(id => id && mongoose.Types.ObjectId.isValid(id));

  const specs = specIds.length > 0
    ? await BottleSpec.find({
        _id: { $in: specIds },
        isDeleted: false
      }).select("_id bottleName").lean()
    : [];

  const specsById = new Map(specs.map(spec => [getId(spec), spec]));

  // Build result map
  const result = new Map();
  const resultByName = new Map(); // Track linking status by variant name
  
  for (const variant of variants) {
    const variantKey = getId(variant) || variant.variantName;
    const spec = specsById.get(getId(variant.bottleSpecId));
    
    if (spec) {
      const variantSpecName = normalizeBottleName(spec.bottleName);
      const isLinked = plainBottleNames.has(variantSpecName);
      result.set(variantKey, isLinked);
      
      // If this variant is linked, mark the name as linked too
      if (isLinked) {
        resultByName.set(variant.variantName, true);
      }
    } else {
      result.set(variantKey, false);
    }
  }
  
  // For variant names that weren't matched by ID, check if any variant with that name is linked
  for (const [name, isLinked] of resultByName) {
    if (isLinked) {
      result.set(name, true);
    }
  }

  // Add entries for variant IDs that weren't found, but DON'T override name lookups
  variantIdsOrNames.forEach(variant => {
    const key = getId(variant) || variant;
    if (!result.has(key)) {
      result.set(key, false);
    }
  });

  return result;
}

module.exports = {
  isVariantLinkedToPlainBottle,
  batchIsVariantLinkedToPlainBottle,
  normalizeBottleName,
  normalizeVariantName,
  matchVariantCandidates,
  getVariantsForPlainBottle,
  resolvePlanVariants
};
