const Variant = require("../models/Variant");
const BottleSpec = require("../models/Bottlespecs");
const Brand = require("../models/Brand");
const Company = require("../models/Company");
const SgLabel = require("../models/SgLabel");
const mongoose = require("mongoose");
const { getConnectedBottleInfo } = require("../utils/connectedBottlesHelper");
const { detectTextColor } = require('../services/textColor');
const { batchIsVariantLinkedToPlainBottle } = require("../utils/variantLinkingHelper");

const withMaterialCode = (variant) => {
  if (!variant) return variant;
  const data = typeof variant.toJSON === 'function' ? variant.toJSON() : variant;
  return { ...data, materialCode: data.materialCode ?? '' };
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
    res.json(withMaterialCode(populated));
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// ✅ GET ALL
exports.getVariants = async (req, res) => {
  try {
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

      const connectedInfo = await getConnectedBottleInfo(company._id, String(bottleName).trim());
      const primaryBottle = connectedInfo.primaryBottle || null;
      const connectedBottles = Array.isArray(connectedInfo.bottles) ? connectedInfo.bottles : [];
      const orderedBottles = primaryBottle
        ? [
            primaryBottle,
            ...connectedBottles.filter(bottle => bottle._id.toString() !== primaryBottle._id.toString())
          ]
        : connectedBottles;
      const bottleGroups = (orderedBottles.length > 0 ? orderedBottles : [{
        plainBottleName: String(bottleName).trim(),
        bottleName: String(bottleName).trim(),
        bottleNames: [String(bottleName).trim()]
      }]).map((bottle, groupOrder) => ({
        bottleId: (bottle._id?._id || bottle._id)?.toString() || null,
        bottleName: String(bottle.plainBottleName || bottle.bottleName || bottle.bottleNames?.[0] || bottleName).trim(),
        groupOrder,
        names: new Set([
          bottle.plainBottleName,
          bottle.bottleName,
          ...(Array.isArray(bottle.bottleNames) ? bottle.bottleNames : [])
        ].filter(Boolean).map(name => String(name).trim().toUpperCase()))
      }));

      const specQuery = {
        brandId: { $in: companyBrands.map(brand => brand._id) },
        isDeleted: { $ne: true }
      };
      const allGroupNames = Array.from(new Set(bottleGroups.flatMap(group => [...group.names])));
      if (allGroupNames.length > 0) {
        specQuery.bottleName = {
          $in: allGroupNames.map(name => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, "i"))
        };
      }
      const specs = await BottleSpec.find(specQuery).select("_id bottleName").lean();
      const specIds = specs.map(spec => spec._id);
      const variantQuery = { bottleSpecId: { $in: specIds }, isDeleted: { $ne: true } };
      if (status === "true" || status === true) variantQuery.status = true;
      const populateOpts = {
        path: "bottleSpecId",
        populate: [
          { path: "brandId", populate: { path: "companyId" } },
          "printingTypeId",
          "printingColorId"
        ]
      };
      const candidates = specIds.length > 0
        ? await Variant.find(variantQuery).sort({ createdAt: -1 }).populate(populateOpts).lean()
        : [];
      const variantsByBottleGroup = [];
      const assignedSpecIds = new Set();
      for (const group of bottleGroups) {
        const groupSpecIds = new Set(specs
          .filter(spec => group.names.has(String(spec.bottleName || "").trim().toUpperCase()) && !assignedSpecIds.has(spec._id.toString()))
          .map(spec => {
            assignedSpecIds.add(spec._id.toString());
            return spec._id.toString();
          }));
        variantsByBottleGroup.push(candidates.filter(variant =>
          groupSpecIds.has((variant.bottleSpecId?._id || variant.bottleSpecId)?.toString())
        ));
      }

      const seenVariantNames = new Set();
      const variants = [];
      variantsByBottleGroup.forEach((groupVariants, groupOrder) => {
        groupVariants.forEach(variant => {
          const variantName = String(variant.variantName || "").trim().toUpperCase();
          if (!variantName || seenVariantNames.has(variantName)) return;
          seenVariantNames.add(variantName);
          variants.push({
            ...variant,
            connectedBottleId: bottleGroups[groupOrder].bottleId,
            connectedBottleName: bottleGroups[groupOrder].bottleName,
            bottleGroupOrder: bottleGroups[groupOrder].groupOrder
          });
        });
      });

      // Batch check if each variant is linked to the primary bottle (plain bottle)
      const plainBottle = bottleGroups[0]; // Primary bottle is first in the list
      const variantIds = variants.map(v => v._id);
      const linkedMap = await batchIsVariantLinkedToPlainBottle(plainBottle?.bottleName || bottleName, variantIds);

      // Add isLinked field to each variant
      const variantsWithLinking = variants.map(variant => ({
        ...variant,
        isLinked: linkedMap.get(variant._id.toString()) ?? false
      }));

      const total = variantsWithLinking.length;
      if (pagination === "false") {
        return res.json({ success: true, data: variantsWithLinking.map(withMaterialCode), total });
      }
      const parsedPage = Math.max(1, parseInt(page, 10) || 1);
      const parsedLimit = Math.max(1, parseInt(limit, 10) || 10);
      return res.json({
        success: true,
        data: variantsWithLinking.slice((parsedPage - 1) * parsedLimit, parsedPage * parsedLimit).map(withMaterialCode),
        page: parsedPage,
        totalPages: Math.ceil(total / parsedLimit),
        total
      });
    }

    let { page, limit, search, pagination, status } = req.query;

    let parsedPage = 1;
    if (page && page !== '') {
      parsedPage = parseInt(page) || 1;
      res.cookie('variantPage', parsedPage, { maxAge: 86400000, httpOnly: true }); // Save to cookie
    } else if (req.cookies && req.cookies.variantPage && !limit && pagination !== "false") {
      parsedPage = parseInt(req.cookies.variantPage) || 1;
    }

    const parsedLimit = parseInt(limit) || 10;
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

    const total = await Variant.countDocuments(query);

    const populateOpts = {
      path: "bottleSpecId",
      populate: [
        { path: "brandId", populate: { path: "companyId" } },
        "printingTypeId",
        "printingColorId"
      ]
    };

    let variants;
    if (pagination === "false") {
      variants = await Variant.find(query).sort({ createdAt: -1 }).populate(populateOpts).lean();
      return res.json({ success: true, data: variants.map(withMaterialCode), total });
    } else {
      variants = await Variant.find(query)
        .sort({ createdAt: -1 })
        .populate(populateOpts)
        .skip(skip)
        .limit(parsedLimit).lean();
    }

    res.json({
      success: true,
      data: variants.map(withMaterialCode),
      page: parsedPage,
      totalPages: Math.ceil(total / parsedLimit),
      total,
    });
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
    res.json({ msg: "Variant Deleted" });
  } catch (err) {
    res.status(500).json(err.message);
  }
};
