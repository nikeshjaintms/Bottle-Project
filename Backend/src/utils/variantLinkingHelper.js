const BottlePerBox = require("../models/BottlePerBox");
const BottleSpec = require("../models/Bottlespecs");
const Variant = require("../models/Variant");
const mongoose = require("mongoose");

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
  normalizeBottleName
};
