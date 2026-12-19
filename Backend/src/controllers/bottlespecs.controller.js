const BottleSpec = require("../models/Bottlespecs");
const BottlePerBox = require("../models/BottlePerBox");
const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const Variant = require("../models/Variant");
const Brand = require("../models/Brand");
const Company = require("../models/Company");
const { invalidateMasterCache } = require("../utils/erpCache");

// CREATE
exports.createSpec = async (req, res) => {
  try {
    const body = { ...req.body };
    if (typeof body.status === 'string') {
      body.status = body.status === 'active';
    }
    if (req.file) {
      body.image = `/uploads/${req.file.filename}`;
    }
    if (body.variantId === '') {
      body.variantId = null;
    }

    // Duplicate check for coating specs
    if (body.isCoating === 'true' || body.isCoating === true) {
      if (body.brandId && body.bottleName) {
        const dupQuery = {
          isDeleted: { $ne: true },
          isCoating: true,
          brandId: body.brandId,
          bottleName: { $regex: new RegExp(`^${body.bottleName.trim()}$`, 'i') },
        };
        // variantId: treat empty/null as the same
        if (!body.variantId) {
          dupQuery.$or = [
            { variantId: null },
            { variantId: { $exists: false } }
          ];
        } else {
          dupQuery.variantId = body.variantId;
        }
        const existing = await BottleSpec.findOne(dupQuery);
        if (existing) {
          if (body.upsert === true || body.upsert === 'true') {
            if (body.printingTypeId !== undefined) existing.printingTypeId = body.printingTypeId || null;
            if (body.printingColorId !== undefined) existing.printingColorId = body.printingColorId || null;
            if (body.code !== undefined) existing.code = body.code;
            if (body.status !== undefined) existing.status = body.status;
            existing.isCoating = true;
            if (body.isPrinting !== undefined) existing.isPrinting = body.isPrinting;
            await existing.save();
            const populated = await BottleSpec.findById(existing._id)
              .populate({ path: "brandId", populate: { path: "companyId" } })
              .populate("companyId")
              .populate("printingTypeId")
              .populate("printingColorId");
            invalidateMasterCache("summary_bottle_master_v1");
      return res.json(populated);
          }
          return res.status(409).json({
            success: false,
            message: `A coating spec for "${body.bottleName}" already exists for this brand.`
          });
        }
      }
    }

    // Duplicate check for printing/bottle specs
    if (body.isPrinting === 'true' || body.isPrinting === true) {
      if (body.brandId && body.bottleName && body.printingTypeId) {
        const existing = await BottleSpec.findOne({
          isDeleted: { $ne: true },
          isPrinting: true,
          brandId: body.brandId,
          bottleName: { $regex: new RegExp(`^${body.bottleName.trim()}$`, 'i') },
          printingTypeId: body.printingTypeId,
          printingColorId: body.printingColorId || null
        });
        if (existing) {
          if (body.upsert === true || body.upsert === 'true') {
            if (body.isCoating !== undefined) existing.isCoating = body.isCoating;
            if (body.status !== undefined) existing.status = body.status;
            await existing.save();
            const populated = await BottleSpec.findById(existing._id)
              .populate({ path: "brandId", populate: { path: "companyId" } })
              .populate("companyId")
              .populate("printingTypeId")
              .populate("printingColorId");
            invalidateMasterCache("summary_bottle_master_v1");
      return res.json(populated);
          }
          return res.status(409).json({
            success: false,
            message: `A bottle spec for "${body.bottleName}" with the same Printing Type and Color already exists.`
          });
        }
      }
    }

    const spec = await BottleSpec.create(body);

    // Automatically associate or create a corresponding BottlePerBox entry
    if (body.bottleName) {
      const BottlePerBox = require("../models/BottlePerBox");
      const { derivePlainBottleName } = require("../utils/derivePlainBottleName");
      const normalizedName = body.bottleName.trim().replace(/\s+/g, ' ');
      const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

      // Check if normalizedName already exists in any BottlePerBox (in bottleNames, plainBottleName, or bottleName)
      const existingPerBox = await BottlePerBox.findOne({
        isDeleted: { $ne: true },
        $or: [
          { bottleNames: new RegExp(`^${escapeRegExp(normalizedName)}$`, 'i') },
          { plainBottleName: new RegExp(`^${escapeRegExp(normalizedName)}$`, 'i') },
          { bottleName: new RegExp(`^${escapeRegExp(normalizedName)}$`, 'i') }
        ]
      });

      const newBpbValue = body.bottlePerBox !== undefined && body.bottlePerBox !== null && body.bottlePerBox !== "" ? parseFloat(body.bottlePerBox) : null;

      if (existingPerBox) {
        let changed = false;
        if (!existingPerBox.bottleNames.some(n => n.toLowerCase() === normalizedName.toLowerCase())) {
          existingPerBox.bottleNames.push(normalizedName);
          changed = true;
        }
        if (newBpbValue !== null && (existingPerBox.bottlePerBox === null || existingPerBox.bottlePerBox === undefined)) {
          existingPerBox.bottlePerBox = newBpbValue;
          changed = true;
        }
        if (changed) {
          await existingPerBox.save();
        }
      } else {
        // Derive base mold / plain bottle
        const derived = derivePlainBottleName(normalizedName);
        const targetPlain = (derived && derived.plainBottleName) ? derived.plainBottleName.trim() : normalizedName;

        const existingPlainDoc = await BottlePerBox.findOne({
          isDeleted: { $ne: true },
          plainBottleName: new RegExp(`^${escapeRegExp(targetPlain)}$`, 'i')
        });

        if (existingPlainDoc) {
          if (!existingPlainDoc.bottleNames.some(n => n.toLowerCase() === normalizedName.toLowerCase())) {
            existingPlainDoc.bottleNames.push(normalizedName);
          }
          if (newBpbValue !== null && (existingPlainDoc.bottlePerBox === null || existingPlainDoc.bottlePerBox === undefined)) {
            existingPlainDoc.bottlePerBox = newBpbValue;
          }
          await existingPlainDoc.save();
        } else {
          await BottlePerBox.create({
            plainBottleName: targetPlain,
            bottleName: targetPlain,
            bottleNames: Array.from(new Set([targetPlain, normalizedName])),
            bottlePerBox: newBpbValue,
            status: true,
            isDeleted: false
          });
        }
      }
    }

    const populated = await BottleSpec.findById(spec._id)
      .populate({
        path: "brandId",
        populate: { path: "companyId" }
      })
      .populate("companyId")
      .populate("printingTypeId")
      .populate("printingColorId");
    invalidateMasterCache("summary_bottle_master_v1");
    res.json(populated);
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// GET
exports.getSpecs = async (req, res) => {
  try {
    let { page, limit, search, pagination = "true", type, companyId } = req.query;

    let parsedPage = 1;
    if (page && page !== '') {
      parsedPage = parseInt(page) || 1;
      res.cookie('bottleSpecsPage', parsedPage, { maxAge: 86400000, httpOnly: true });
    } else if (req.cookies && req.cookies.bottleSpecsPage && !limit && pagination !== "false") {
      parsedPage = parseInt(req.cookies.bottleSpecsPage) || 1;
    }

    const parsedLimit = parseInt(limit) || 10;
    const skip = (parsedPage - 1) * parsedLimit;

    let query = { isDeleted: { $ne: true } };

    if (companyId) {
      const matchingBrands = await Brand.find({
        companyId,
        isDeleted: { $ne: true }
      }).select('_id');
      const brandIds = matchingBrands.map(b => b._id);
      query.brandId = { $in: brandIds };
    }

    if (type === 'coating') {
      // Coating specs: explicitly marked isCoating=true
      query.isCoating = true;
    } else if (type === 'printing') {
      // Printing specs: explicitly marked isPrinting=true
      // OR old records that have neither flag set (migrated from old DB)
      query.$and = [
        {
          $or: [
            { isPrinting: true },
            { isPrinting: { $exists: false } },
            { isPrinting: { $ne: true }, isCoating: { $ne: true } }
          ]
        }
      ];
    }

    if (search && search.trim() !== "") {
      const searchWord = search.trim();

      const searchTokens = searchWord.split(/[\W_]+/).filter(Boolean);
      let regexStr = "";

      if (searchTokens.length > 0) {
        const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        regexStr = searchTokens.map(escapeRegExp).join('[\\W_]+');
      } else {
        regexStr = searchWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }

      const wholeWordRegex = new RegExp(`(?:^|\\W)${regexStr}(?:\\W|$)`, "i");

      const matchingCompanies = await Company.find({
        isDeleted: { $ne: true },
        name: { $regex: wholeWordRegex }
      }).select('_id');
      const companyIds = matchingCompanies.map(c => c._id);

      const matchingBrands = await Brand.find({
        isDeleted: { $ne: true },
        $or: [
          { name: { $regex: wholeWordRegex } },
          { companyId: { $in: companyIds } }
        ]
      }).select('_id');
      const brandIds = matchingBrands.map(b => b._id);

      const matchingVariants = await Variant.find({
        isDeleted: { $ne: true },
        $or: [
          { variantName: { $regex: wholeWordRegex } },
          { variantSize: { $regex: wholeWordRegex } }
        ]
      }).select('_id bottleSpecId');

      const variantIds = matchingVariants.map(v => v._id);
      const parentSpecIds = matchingVariants.map(v => v.bottleSpecId).filter(id => id);

      const searchCondition = {
        $or: [
          { bottleName: { $regex: wholeWordRegex } },
          { code: { $regex: wholeWordRegex } },
          { variantId: { $in: variantIds } },
          { _id: { $in: parentSpecIds } },
          { brandId: { $in: brandIds } }
        ]
      };
      // Merge search with existing $and (type filter) if present, otherwise use $or directly
      if (query.$and) {
        query.$and.push(searchCondition);
      } else {
        query.$or = searchCondition.$or;
      }
    }

    const total = await BottleSpec.countDocuments(query);

    const populateOpts = [
      {
        path: "brandId",
        populate: { path: "companyId" }
      },
      "companyId",  // Also populate direct companyId for bottles created from Incoming
      "printingTypeId",
      "printingColorId",
      "coatingTypeId",
      "variantId"
    ];

    let specs;
    if (pagination === "false") {
      specs = await BottleSpec.find(query).sort({ createdAt: -1 }).populate(populateOpts);
      return res.json({ success: true, data: specs, total });
    } else {
      specs = await BottleSpec.find(query)
        .sort({ createdAt: -1 })
        .populate(populateOpts)
        .skip(skip)
        .limit(parsedLimit);
    }

    res.json({
      success: true,
      data: specs,
      page: parsedPage,
      totalPages: Math.ceil(total / parsedLimit),
      total,
    });
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// UPDATE
exports.updateSpec = async (req, res) => {
  try {
    const existingSpec = await BottleSpec.findById(req.params.id).lean();
    const oldBottleName = existingSpec?.bottleName ? existingSpec.bottleName.trim() : "";

    const body = { ...req.body };
    if (typeof body.status === 'string') {
      body.status = body.status === 'active';
    }
    if (req.file) {
      body.image = `/uploads/${req.file.filename}`;
    }
    const spec = await BottleSpec.findByIdAndUpdate(
      req.params.id,
      body,
      { returnDocument: "after" }
    ).populate({
      path: "brandId",
      populate: { path: "companyId" }
    })
      .populate("companyId")
      .populate("printingTypeId")
      .populate("printingColorId");

    const newBottleName = spec?.bottleName ? spec.bottleName.trim() : "";
    if (oldBottleName && newBottleName && oldBottleName !== newBottleName) {
      const escapedOld = oldBottleName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const oldNameRegex = new RegExp(`^${escapedOld}$`, "i");

      // 1. Sync BottlePerBox
      await BottlePerBox.updateMany(
        { bottleName: oldNameRegex },
        { $set: { bottleName: newBottleName } }
      );
      const bpbWithArray = await BottlePerBox.find({ bottleNames: oldNameRegex });
      for (const bpb of bpbWithArray) {
        bpb.bottleNames = (bpb.bottleNames || []).map(n =>
          oldNameRegex.test(String(n || "").trim()) ? newBottleName : n
        );
        await bpb.save();
      }

      // 2. Sync LacquerPlan
      await LacquerPlan.updateMany(
        { $or: [{ bottleId: spec._id }, { bottleName: oldNameRegex }] },
        { $set: { bottleName: newBottleName } }
      );
      await LacquerPlan.updateMany(
        { plainBottle: oldNameRegex },
        { $set: { plainBottle: newBottleName } }
      );

      // 3. Sync PrintingPlan
      await PrintingPlan.updateMany(
        { $or: [{ bottleId: spec._id }, { bottleName: oldNameRegex }] },
        { $set: { bottleName: newBottleName } }
      );
    }

    invalidateMasterCache("summary_bottle_master_v1");
    res.json(spec);
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// DELETE
exports.deleteSpec = async (req, res) => {
  try {
    await BottleSpec.findByIdAndUpdate(req.params.id, { isDeleted: true }, { returnDocument: 'after' });
    invalidateMasterCache("summary_bottle_master_v1");
    res.json({ msg: "Deleted" });
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// GET SHADES
exports.getCoatingShades = async (req, res) => {
  try {
    const Variant = require("../models/Variant");

    const specShades = await BottleSpec.distinct("coatingShade", { isDeleted: { $ne: true }, coatingShade: { $ne: null, $ne: "" } });
    const variantShades = await Variant.distinct("coatingShade", { isDeleted: { $ne: true }, coatingShade: { $ne: null, $ne: "" } });

    const allShades = [...new Set([...specShades, ...variantShades])].sort();

    res.json({ success: true, data: allShades });
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// GET BOTTLE NAMES (returns all bottle names from BottleSpec and BottlePerBox)
exports.getBottleNames = async (req, res) => {
  try {
    const BottlePerBox = require("../models/BottlePerBox");
    const specBottleNames = await BottleSpec.distinct("bottleName", { isDeleted: { $ne: true }, bottleName: { $ne: null, $ne: "" } });
    const bpbDocs = await BottlePerBox.find({ isDeleted: { $ne: true } }).select("bottleNames bottleName plainBottleName").lean();

    const namesSet = new Set();
    for (const name of specBottleNames) {
      if (name && name.trim()) namesSet.add(name.trim());
    }

    for (const doc of bpbDocs) {
      if (Array.isArray(doc.bottleNames)) {
        for (const n of doc.bottleNames) {
          if (n && n.trim()) namesSet.add(n.trim());
        }
      }
      if (doc.bottleName && doc.bottleName.trim()) namesSet.add(doc.bottleName.trim());
      if (doc.plainBottleName && doc.plainBottleName.trim()) namesSet.add(doc.plainBottleName.trim());
    }

    const allBottleNames = Array.from(namesSet).sort((a, b) => a.localeCompare(b));
    res.json({ success: true, data: allBottleNames });
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// GET BOTTLE CODES
exports.getBottleCodes = async (req, res) => {
  try {
    const bottleCodes = await BottleSpec.distinct("code", { isDeleted: { $ne: true }, code: { $ne: null, $ne: "" } });
    res.json({ success: true, data: bottleCodes });
  } catch (err) {
    res.status(500).json(err.message);
  }
};

// MIGRATE: Backfill isPrinting=true on old records that have neither flag set
// Call this once after deploying to live to fix old data.
// POST /api/bottle-spec/migrate-flags
exports.migrateFlags = async (req, res) => {
  try {
    // Records with coatingTypeId set → they are coating specs
    const coatingResult = await BottleSpec.updateMany(
      {
        isDeleted: { $ne: true },
        isCoating: { $ne: true },
        coatingTypeId: { $exists: true, $ne: null }
      },
      { $set: { isCoating: true, isPrinting: false } }
    );

    // Records with printingTypeId set (and no coatingTypeId) → printing specs
    const printingResult = await BottleSpec.updateMany(
      {
        isDeleted: { $ne: true },
        isPrinting: { $ne: true },
        isCoating: { $ne: true },
        printingTypeId: { $exists: true, $ne: null }
      },
      { $set: { isPrinting: true } }
    );

    // Remaining records with neither flag → treat as printing specs
    const remainingResult = await BottleSpec.updateMany(
      {
        isDeleted: { $ne: true },
        isPrinting: { $ne: true },
        isCoating: { $ne: true }
      },
      { $set: { isPrinting: true } }
    );

    res.json({
      success: true,
      message: `Migration complete.`,
      details: {
        coatingSpecsUpdated: coatingResult.modifiedCount,
        printingSpecsUpdated: printingResult.modifiedCount,
        remainingUpdated: remainingResult.modifiedCount
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
