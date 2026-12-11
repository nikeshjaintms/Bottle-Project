const Variant = require("../models/Variant");
const BottleSpec = require("../models/Bottlespecs");
const Brand = require("../models/Brand");
const Company = require("../models/Company");
const SgLabel = require("../models/SgLabel");
const mongoose = require("mongoose");
const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
const { detectTextColor } = require('../services/textColor');
const { getVariantsForPlainBottle } = require("../utils/variantLinkingHelper");

const withMaterialCode = (variant) => {
  if (!variant) return variant;
  const data = typeof variant.toJSON === 'function' ? variant.toJSON() : variant;
  return { ...data, materialCode: data.materialCode ?? '' };
};

// Bounded LRU/TTL cache + in-flight request deduplication for getVariants
const VARIANT_CACHE_TTL_MS = 30 * 1000;
const VARIANT_CACHE_MAX_SIZE = 200;
const variantCache = new Map();
const inFlightVariantQueries = new Map();
let variantCacheVersion = 0;

const getVariantCacheKey = (req) => {
  const userScope = req.user ? `${req.user._id || ''}:${req.user.role || ''}:${req.user.companyId || ''}` : 'anon';
  const sortedQuery = Object.keys(req.query || {})
    .sort()
    .reduce((acc, k) => {
      acc[k] = req.query[k];
      return acc;
    }, {});
  return `${userScope}::${JSON.stringify(sortedQuery)}`;
};

const getCachedVariantResponse = (key) => {
  const entry = variantCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > VARIANT_CACHE_TTL_MS) {
    variantCache.delete(key);
    return null;
  }
  // Refresh LRU order
  variantCache.delete(key);
  variantCache.set(key, entry);
  return entry.data;
};

const setCachedVariantResponse = (key, data) => {
  if (variantCache.size >= VARIANT_CACHE_MAX_SIZE) {
    const oldestKey = variantCache.keys().next().value;
    if (oldestKey !== undefined) variantCache.delete(oldestKey);
  }
  variantCache.set(key, { data, ts: Date.now() });
};

exports.invalidateVariantCache = () => {
  variantCacheVersion += 1;
  variantCache.clear();
};

const VARIANT_SELECT_FIELDS = "bottleSpecId variantName variantSize materialCode coatingShade image status detectedTextColor isHiddenInSgLabel isDeleted createdAt updatedAt";
const VARIANT_POPULATE_OPTS = {
  path: "bottleSpecId",
  select: "bottleName brandId printingTypeId printingColorId bottleSize",
  populate: [
    { path: "brandId", select: "name companyId", populate: { path: "companyId", select: "name" } },
    { path: "printingTypeId", select: "name" },
    { path: "printingColorId", select: "name" }
  ]
};

// ✅ CREATE
exports.createVariant = async (req, res) => {
  try {
    const body = { ...req.body };
    // Convert status string to boolean
    if (typeof body.status === 'string') {
      body.status = body.status === 'active';
    }

    if (body.detectedTextColor && typeof body.detectedTextColor === 'string') {
      body.detectedTextColor = body.detectedTextColor.trim();
    }
    if (body.coatingShade && typeof body.coatingShade === 'string') {
      body.coatingShade = body.coatingShade.trim();
    }
    if (typeof body.materialCode === 'string') {
      body.materialCode = body.materialCode.trim();
    }

    // Duplicate check: same bottleSpecId + same variantName (case-insensitive)
    if (body.bottleSpecId && body.variantName) {
      const existing = await Variant.findOne({
        bottleSpecId: body.bottleSpecId,
        variantName: { $regex: new RegExp(`^${body.variantName.trim()}$`, 'i') },
        isDeleted: { $ne: true }
      });
      if (existing) {
        return res.status(409).json({
          success: false,
          message: `Variant "${body.variantName}" already exists for this bottle specification. Please use a different variant name.`
        });
      }
    }

    if (req.file) {
      body.image = `/uploads/${req.file.filename}`;
      if (!body.detectedTextColor || body.detectedTextColor === "Not Detected" || body.detectedTextColor === "Analysis Failed") {
        try {
          const colorResult = await detectTextColor(req.file.path);
          if (colorResult) {
            body.detectedTextColor = colorResult.name || `RGB(${colorResult.r}, ${colorResult.g}, ${colorResult.b})`;
          } else {
            body.detectedTextColor = "Not Detected";
          }
        } catch (err) {
          console.error("Text color detection failed:", err);
          body.detectedTextColor = "Detection Failed";
        }
      }
    }

    const variant = await Variant.create(body);

    // Auto-generate SG Label for the new variant
    if (variant.bottleSpecId && variant.coatingShade) {
      await SgLabel.create({
        bottleId: variant.bottleSpecId,
        coatingShade: variant.coatingShade,
        variantId: variant._id,
        detectedTextColor: variant.detectedTextColor && variant.detectedTextColor !== 'Not Detected' ? variant.detectedTextColor : null,
        isDeleted: false
      });
    }

    const populated = await Variant.findById(variant._id).populate({
      path: "bottleSpecId",
      populate: [
        { path: "brandId", populate: { path: "companyId" } },
        "printingTypeId",
        "printingColorId"
      ]
    });
    exports.invalidateVariantCache();
    res.json(withMaterialCode(populated));
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// ✅ GET ALL
exports.getVariants = async (req, res) => {
  try {
    const cacheKey = getVariantCacheKey(req);
    const useCache = req.query._nocache !== "1";
    if (useCache) {
      const cached = getCachedVariantResponse(cacheKey);
      if (cached) {
        return res.json(cached);
      }
      if (inFlightVariantQueries.has(cacheKey)) {
        const sharedPayload = await inFlightVariantQueries.get(cacheKey);
        return res.json(sharedPayload);
      }
    }

    const computePromise = (async () => {
    if (req.query.includeConnected === "true") {
      const { companyId, brandId, bottleName, status, page, limit, pagination } = req.query;
      if (!mongoose.Types.ObjectId.isValid(companyId || "")) {
        return res.status(400).json({ success: false, message: "A valid companyId is required to include connected bottle variants." });
      }
      if (!bottleName || !String(bottleName).trim()) {
        return res.status(400).json({ success: false, message: "A bottleName is required to include connected bottle variants." });
      }

      const company = await Company.findOne({ _id: companyId, isDeleted: { $ne: true } }).select("_id").lean();
      if (!company) {
        return res.status(400).json({ success: false, message: "The selected company was not found." });
      }

      let companyBrands = await Brand.find({ companyId: company._id, isDeleted: { $ne: true } }).select("_id").lean();
      if (brandId) {
        if (!mongoose.Types.ObjectId.isValid(brandId)) {
          return res.status(400).json({ success: false, message: "A valid brandId is required." });
        }
        const selectedBrand = companyBrands.find(brand => brand._id.toString() === brandId);
        if (!selectedBrand) {
          return res.status(400).json({ success: false, message: "The selected brand does not belong to the selected company." });
        }
        companyBrands = [selectedBrand];
      }

      const variants = await getVariantsForPlainBottle({
        companyId: company._id,
        brandId: companyBrands.length === 1 ? companyBrands[0]._id : null,
        bottleName: String(bottleName).trim(),
        status: status === "true" || status === true
      });
      const total = variants.length;

      if (pagination === "false") {
        return { success: true, data: variants.map(withMaterialCode), total };
      }

      const parsedPage = Math.max(1, parseInt(page, 10) || 1);
      const parsedLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 10));
      const pagedVariants = variants.slice((parsedPage - 1) * parsedLimit, parsedPage * parsedLimit);

      return {
        success: true,
        data: pagedVariants.map(withMaterialCode),
        page: parsedPage,
        totalPages: Math.ceil(total / parsedLimit),
        total
      };
    }

    let { page, limit, search, pagination, status } = req.query;

    let parsedPage = 1;
    if (page && page !== '') {
      parsedPage = parseInt(page) || 1;
      res.cookie('variantPage', parsedPage, { maxAge: 86400000, httpOnly: true }); // Save to cookie
    } else if (req.cookies && req.cookies.variantPage && !limit && pagination !== "false") {
      parsedPage = parseInt(req.cookies.variantPage) || 1;
    }

    const parsedLimit = Math.min(500, Math.max(1, parseInt(limit, 10) || 10));
    parsedPage = Math.max(1, parsedPage);
    const skip = (parsedPage - 1) * parsedLimit;

    let query = { isDeleted: { $ne: true } };

    if (status === 'true' || status === true) {
      query.status = true;
    }

    if (search && search.trim() !== "") {
      const searchWord = search.trim();
      
      // Split into alphanumeric words to allow flexible matching of spaces/special chars
      const searchTokens = searchWord.split(/[\W_]+/).filter(Boolean);
      let regexStr = "";
      
      if (searchTokens.length > 0) {
        // Escape each token and join with a pattern that matches any space or special character
        const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        regexStr = searchTokens.map(escapeRegExp).join('[\\W_]+');
      } else {
        // Fallback for purely special character searches
        regexStr = searchWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }
      
      // (?:^|\W) acts like \b but supports matching next to special characters
      const wholeWordRegex = new RegExp(`(?:^|\\W)${regexStr}(?:\\W|$)`, "i");
      
      // Search companies with whole word match
      const matchingCompanies = await Company.find({
        isDeleted: { $ne: true },
        name: { $regex: wholeWordRegex }
      }).select('_id').lean();
      const companyIds = matchingCompanies.map(c => c._id);
      
      // Search brands matching brand name OR matching companyId
      const matchingBrands = await Brand.find({
        isDeleted: { $ne: true },
        $or: [
          { name: { $regex: wholeWordRegex } },
          { companyId: { $in: companyIds } }
        ]
      }).select('_id').lean();
      const brandIds = matchingBrands.map(b => b._id);

      const matchingSpecs = await BottleSpec.find({
        isDeleted: { $ne: true },
        $or: [
          { bottleName: { $regex: wholeWordRegex } },
          { brandId: { $in: brandIds } }
        ]
      }).select('_id').lean();
      const specIds = matchingSpecs.map(s => s._id);

      query.$or = [
        { variantName: { $regex: wholeWordRegex } },
        { bottleSpecId: { $in: specIds } }
      ];
    }

    if (pagination === "false") {
      const [total, variants] = await Promise.all([
        Variant.countDocuments(query),
        Variant.find(query)
          .select(VARIANT_SELECT_FIELDS)
          .sort({ createdAt: -1, _id: -1 })
          .populate(VARIANT_POPULATE_OPTS)
          .lean()
      ]);
      return { success: true, data: variants.map(withMaterialCode), total };
    }

    const [total, variants] = await Promise.all([
      Variant.countDocuments(query),
      Variant.find(query)
        .select(VARIANT_SELECT_FIELDS)
        .sort({ createdAt: -1, _id: -1 })
        .populate(VARIANT_POPULATE_OPTS)
        .skip(skip)
        .limit(parsedLimit)
        .lean()
    ]);

    return {
      success: true,
      data: variants.map(withMaterialCode),
      page: parsedPage,
      totalPages: Math.ceil(total / parsedLimit),
      total,
    };
    })();

    const reqCacheVersion = variantCacheVersion;
    if (useCache) {
      inFlightVariantQueries.set(cacheKey, computePromise);
    }

    try {
      const payload = await computePromise;
      if (useCache && reqCacheVersion === variantCacheVersion) {
        setCachedVariantResponse(cacheKey, payload);
      }
      return res.json(payload);
    } finally {
      inFlightVariantQueries.delete(cacheKey);
    }
  } catch (err) {
    console.log("GET VARIANTS ERROR:", err);
    res.status(500).json(err.message);
  }
};

// ✅ UPDATE
exports.updateVariant = async (req, res) => {
  try {
    const body = { ...req.body };

    // Convert status string to boolean
    if (typeof body.status === 'string') {
      body.status = body.status === 'active';
    }

    if (body.detectedTextColor && typeof body.detectedTextColor === 'string') {
      body.detectedTextColor = body.detectedTextColor.trim();
    }
    if (body.coatingShade && typeof body.coatingShade === 'string') {
      body.coatingShade = body.coatingShade.trim();
    }
    if (typeof body.materialCode === 'string') {
      body.materialCode = body.materialCode.trim();
    }

    if (req.file) {
      body.image = `/uploads/${req.file.filename}`;
      if (!body.detectedTextColor || body.detectedTextColor === "Not Detected" || body.detectedTextColor === "Analysis Failed") {
        try {
          const colorResult = await detectTextColor(req.file.path);
          if (colorResult) {
            body.detectedTextColor = colorResult.name || `RGB(${colorResult.r}, ${colorResult.g}, ${colorResult.b})`;
          } else {
            body.detectedTextColor = "Not Detected";
          }
        } catch (err) {
          console.error("Text color detection failed:", err);
          body.detectedTextColor = "Detection Failed";
        }
      }
    }

    const variant = await Variant.findByIdAndUpdate(
      req.params.id,
      body,
      { returnDocument: 'after' }
    ).populate({
      path: "bottleSpecId",
      populate: [
        { path: "brandId", populate: { path: "companyId" } },
        "printingTypeId",
        "printingColorId"
      ]
    });

    exports.invalidateVariantCache();
    res.json(withMaterialCode(variant));

  } catch (err) {
    console.log("UPDATE VARIANT ERROR:", err);
    res.status(500).json({
      success: false,
      message: err.message
    });
  }
};

// ✅ DELETE
exports.deleteVariant = async (req, res) => {
  try {
    await Variant.findByIdAndUpdate(req.params.id, { isDeleted: true }, { returnDocument: 'after' });
    exports.invalidateVariantCache();
    res.json({ msg: "Variant Deleted" });
  } catch (err) {
    res.status(500).json(err.message);
  }
};
