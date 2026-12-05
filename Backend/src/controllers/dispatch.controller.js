const Dispatch = require("../models/Dispatch");
const Company = require("../models/Company");
const BottlePerBox = require("../models/BottlePerBox");
const BottleSpec = require("../models/Bottlespecs");
const Variant = require("../models/Variant");
const PrintingType = require("../models/PrintingType");
const mongoose = require("mongoose");
const { computePlainBottleKeys, updatePlainBottleKeysAtomic, normalizeBottleName } = require("../utils/computePlainBottleKeys");
const { updatePlanSoldAndPending } = require("../utils/planChallanSync");

exports.getBottleOptions = async (req, res) => {
  try {
    const { companyId } = req.query;

    if (!companyId) {
      return res.status(400).json({ message: "companyId is required" });
    }

    const db = mongoose.connection.db;
    const comp = await db.collection('companies').findOne({ _id: new mongoose.Types.ObjectId(companyId) });
    const isShreno = comp && /shreno/i.test(comp.name);

    const [allDispatches, masterBottles, allSpecs] = await Promise.all([
      db.collection('dispatches').find({
        companyId: new mongoose.Types.ObjectId(companyId),
        isDeleted: false
      }).project({ plainBottleKeys: 1, items: 1 }).toArray(),
      db.collection('bottleperboxes')
        .find({ isDeleted: { $ne: true } })
        .project({ plainBottleName: 1, bottleName: 1 })
        .toArray(),
      db.collection('bottlespecs')
        .find({ isDeleted: { $ne: true } })
        .project({ bottleName: 1 })
        .toArray()
    ]);

    const bpbById = new Map(masterBottles.map(b => [String(b._id), normalizeBottleName(b.plainBottleName || b.bottleName)]));
    const specById = new Map(allSpecs.map(s => [String(s._id), normalizeBottleName(s.bottleName)]));

    const optionsMap = new Map();
    let unmappedCount = 0;

    for (const d of allDispatches) {
      const docBottles = new Set();
      if (Array.isArray(d.plainBottleKeys) && d.plainBottleKeys.length > 0) {
        d.plainBottleKeys.forEach(k => {
          const norm = normalizeBottleName(k);
          if (norm) docBottles.add(norm);
        });
      }
      if (docBottles.size === 0 && Array.isArray(d.items)) {
        for (const it of d.items) {
          const bIdStr = it?.bottleId ? String(it.bottleId) : '';
          const resolved = (bIdStr && (bpbById.get(bIdStr) || specById.get(bIdStr)))
            || normalizeBottleName(it?.plainBottleName || it?.productName);
          if (resolved) docBottles.add(resolved);
        }
      }
      if (docBottles.size === 0) {
        unmappedCount += 1;
      } else {
        docBottles.forEach(name => {
          optionsMap.set(name, (optionsMap.get(name) || 0) + 1);
        });
      }
    }

    // Natural numeric sort
    const options = Array.from(optionsMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
      );

    res.json({ data: options, unmappedCount });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.getDispatchBottles = async (req, res) => {
  try {
    const { companyId } = req.query;

    if (!companyId) {
      return res.status(400).json({ message: "companyId is required" });
    }

    // Get all dispatches for this company and extract unique bottles
    const dispatches = await Dispatch.find({ companyId, isDeleted: false })
      .populate({
        path: 'items.bottleId',
        select: 'bottleName plainBottleName _id'
      });

    const bottleMap = new Map();
    dispatches.forEach(dispatch => {
      if (dispatch.items && Array.isArray(dispatch.items)) {
        dispatch.items.forEach(item => {
          if (item.bottleId) {
            const bottleId = item.bottleId._id || item.bottleId;
            const bottleName = item.bottleId.bottleName || item.bottleId.plainBottleName;
            if (!bottleMap.has(String(bottleId))) {
              bottleMap.set(String(bottleId), {
                _id: bottleId,
                bottleName: bottleName,
                plainBottleName: item.bottleId.plainBottleName || bottleName
              });
            }
          }
        });
      }
    });

    const bottles = Array.from(bottleMap.values());
    const mostRecentBottleId = dispatches.length > 0 && dispatches[0].items?.length > 0
      ? dispatches[0].items[0].bottleId?._id
      : (bottles.length > 0 ? bottles[0]._id : null);

    res.json({
      data: {
        bottles: bottles,
        mostRecentBottleId: mostRecentBottleId,
        company: { name: companyId }
      }
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.getAllDispatch = async (req, res) => {
  try {
    const { page, limit, search, pagination = "true", dateFrom, dateTo, searchPrinting, companyId, plainBottleName, financialYear } = req.query;
    const { getConnectedBottleInfo, itemMatchesConnectedBottles } = require('../utils/connectedBottlesHelper');
    const {
      getFinancialYearRange,
      getCurrentFinancialYear,
      getAvailableFinancialYears,
      parseFinancialYearParam
    } = require('../utils/financialYear');
    const andClauses = [{ isDeleted: false }];

    if (companyId) {
      andClauses.push({ companyId: new mongoose.Types.ObjectId(companyId) });
    }

    const fyParsed = parseFinancialYearParam(financialYear);
    if (!fyParsed.isValid) {
      return res.status(400).json({ success: false, message: fyParsed.message });
    }

    const fyRange = fyParsed.fyRange;
    const activeFY = fyParsed.activeFY;

    let effectiveFrom = null;
    let effectiveTo = null;

    if (fyRange) {
      effectiveFrom = fyRange.startDate;
      effectiveTo = fyRange.endDate;
    }

    if (dateFrom) {
      const f = new Date(dateFrom);
      f.setHours(0, 0, 0, 0);
      effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), f.getTime())) : f;
    }

    if (dateTo) {
      const t = new Date(dateTo);
      t.setHours(23, 59, 59, 999);
      effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), t.getTime())) : t;
    }

    if (effectiveFrom || effectiveTo) {
      const dateRange = {};
      if (effectiveFrom) dateRange.$gte = effectiveFrom;
      if (effectiveTo) dateRange.$lte = effectiveTo;
      if (!dateFrom && !dateTo) {
        andClauses.push({
          $or: [
            { dispatchDate: dateRange },
            { dispatchDate: null },
            { dispatchDate: { $exists: false } }
          ]
        });
      } else {
        andClauses.push({ dispatchDate: dateRange });
      }
    }

    let connectedInfo = null;
    if (plainBottleName) {
      if (plainBottleName === 'Unmapped') {
        andClauses.push({
          $or: [
            { plainBottleKeys: { $exists: false } },
            { plainBottleKeys: [] }
          ]
        });
      } else {
        connectedInfo = await getConnectedBottleInfo(companyId, plainBottleName);
        if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
          const matchingSpecs = await BottleSpec.find({
            bottleName: { $in: connectedInfo.bottleNames },
            isDeleted: { $ne: true }
          }).select('_id').lean();
          const allMatchIds = [...connectedInfo.bottleIds, ...matchingSpecs.map(s => s._id)];
          andClauses.push({
            $or: [
              { plainBottleKeys: { $in: connectedInfo.normalizedNames } },
              { "items.bottleId": { $in: allMatchIds } },
              { "items.plainBottleName": { $in: connectedInfo.bottleNames } },
              { "items.productName": { $in: connectedInfo.bottleNames } }
            ]
          });
        } else {
          const normalized = normalizeBottleName(plainBottleName);
          const matchingSpecs = await BottleSpec.find({
            bottleName: new RegExp(`^${String(plainBottleName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
            isDeleted: { $ne: true }
          }).select('_id').lean();
          andClauses.push({
            $or: [
              { plainBottleKeys: normalized || plainBottleName },
              { "items.productName": plainBottleName },
              ...(matchingSpecs.length ? [{ "items.bottleId": { $in: matchingSpecs.map(s => s._id) } }] : [])
            ]
          });
        }
      }
    }

    if (search) {
      const searchOr = [
        { gatePassNo: { $regex: search, $options: "i" } },
        { "items.plainBottleName": { $regex: search, $options: "i" } },
        { "items.productName": { $regex: search, $options: "i" } }
      ];
      const BottlePerBox = mongoose.model('BottlePerBox');
      const matchingBottles = await BottlePerBox.find({
        $or: [
          { plainBottleName: { $regex: search, $options: "i" } },
          { bottleName: { $regex: search, $options: "i" } }
        ],
        isDeleted: { $ne: true }
      }).select("_id plainBottleName bottleName").lean();

      if (matchingBottles.length > 0) {
        searchOr.push({
          "items.bottleId": { $in: matchingBottles.map(bottle => bottle._id) }
        });

        for (const mb of matchingBottles) {
          const searchConnected = await getConnectedBottleInfo(companyId, mb._id);
          if (searchConnected && searchConnected.bottleIds && searchConnected.bottleIds.length > 0) {
            searchOr.push({ plainBottleKeys: { $in: searchConnected.normalizedNames } });
            searchOr.push({ "items.bottleId": { $in: searchConnected.bottleIds } });
            searchOr.push({ "items.plainBottleName": { $in: searchConnected.bottleNames } });
          }
        }
      }
      andClauses.push({ $or: searchOr });
    }

    if (searchPrinting) {
      andClauses.push({ "items.printing": { $regex: searchPrinting, $options: "i" } });
    }

    const query = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

    const availableFYs = await getAvailableFinancialYears('dispatches');

    const allDispatches = await Dispatch.find(query)
      .populate('companyId', 'name')
      .lean()
      .sort({ dispatchDate: 1, createdAt: 1, _id: 1 });

    if (allDispatches.length > 0) {
      await batchPopulateItems(allDispatches);
    }

    const normTargetBottle = plainBottleName ? normalizeBottleName(plainBottleName) : null;
    const searchLower = search ? String(search).trim().toLowerCase() : '';
    const printingLower = searchPrinting ? String(searchPrinting).trim().toLowerCase() : '';

    const flatRows = [];
    for (const d of allDispatches) {
      const fullItems = Array.isArray(d.items) ? d.items : [];
      const docMatchesGatePass = searchLower && String(d.gatePassNo || '').toLowerCase().includes(searchLower);

      if (fullItems.length === 0) {
        if (!plainBottleName && !printingLower && (!searchLower || docMatchesGatePass)) {
          flatRows.push({ doc: d, item: null, fullItemCount: 0 });
        }
        continue;
      }

      for (const item of fullItems) {
        if (plainBottleName) {
          if (plainBottleName === 'Unmapped') {
            if (item.bottleId && !item.isUnmapped && item.plainBottleName) continue;
          } else if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
            const connMatch = itemMatchesConnectedBottles(item, connectedInfo);
            const itemNorm = normalizeBottleName(item.plainBottleName || item.productName);
            const nameMatch = itemNorm && connectedInfo.normalizedNames.includes(itemNorm.replace(/[\s\-+]+/g, ''));
            const directNameMatch = connectedInfo.bottleNames.some(bn => normalizeBottleName(bn) === itemNorm);
            if (!connMatch && !nameMatch && !directNameMatch) continue;
          } else {
            const itemNorm = normalizeBottleName(item.plainBottleName || item.productName);
            if (itemNorm !== normTargetBottle && String(item.plainBottleName || '') !== plainBottleName) continue;
          }
        }

        if (printingLower) {
          const printTxt = String(item.printing || item.variantName || '').toLowerCase();
          if (!printTxt.includes(printingLower)) continue;
        }

        if (searchLower && !docMatchesGatePass) {
          const bTxt = String(item.plainBottleName || '').toLowerCase();
          const pTxt = String(item.productName || '').toLowerCase();
          const vTxt = String(item.variantName || item.printing || '').toLowerCase();
          if (!bTxt.includes(searchLower) && !pTxt.includes(searchLower) && !vTxt.includes(searchLower)) continue;
        }

        flatRows.push({ doc: d, item, fullItemCount: fullItems.length });
      }
    }

    const regroupDispatchRows = (rowsSlice) => {
      const grouped = [];
      let current = null;
      for (const entry of rowsSlice) {
        const docIdStr = String(entry.doc._id);
        if (!current || String(current._id) !== docIdStr) {
          current = { ...entry.doc, _fullItemCount: entry.fullItemCount, items: [] };
          grouped.push(current);
        }
        if (entry.item) {
          current.items.push(entry.item);
        }
      }
      return grouped;
    };

    const total = flatRows.length;

    if (pagination === "false") {
      return res.json({
        data: regroupDispatchRows(flatRows),
        total,
        page: 1,
        limit: total,
        totalPages: 1,
        financialYear: activeFY,
        availableFinancialYears: availableFYs
      });
    }

    const parsedPage = Math.max(1, parseInt(page) || 1);
    const parsedLimit = Math.max(1, parseInt(limit) || 10);
    const skip = (parsedPage - 1) * parsedLimit;
    const dispatches = regroupDispatchRows(flatRows.slice(skip, skip + parsedLimit));

    res.json({
      data: dispatches,
      total,
      page: parsedPage,
      limit: parsedLimit,
      totalPages: Math.max(1, Math.ceil(total / parsedLimit)),
      financialYear: activeFY,
      availableFinancialYears: availableFYs
    });
  } catch (error) {
    console.error("Error fetching dispatches:", error);
    res.status(500).json({ message: "Internal server error" });
  }
};

exports.getFinancialYears = async (req, res) => {
  try {
    const { getFinancialYearsForModule } = require('../utils/financialYear');
    const data = await getFinancialYearsForModule('dispatch');
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

async function batchPopulateItems(dispatches) {
  const bottleIds = new Set();
  const variantIds = new Set();
  const printingTypeIds = new Set();

  dispatches.forEach(dispatch => {
    if (dispatch.items) {
      dispatch.items.forEach(item => {
        if (item.bottleId) bottleIds.add(String(item.bottleId));
        if (item.variantId) variantIds.add(String(item.variantId));
        if (item.printingTypeId) printingTypeIds.add(String(item.printingTypeId));
      });
    }
  });

  const [bottles, specs, variants, printingTypes] = await Promise.all([
    bottleIds.size > 0 ? mongoose.model('BottlePerBox').find(
      { _id: { $in: Array.from(bottleIds).map(id => new mongoose.Types.ObjectId(id)) } },
      'bottleName plainBottleName'
    ).lean() : Promise.resolve([]),
    bottleIds.size > 0 ? BottleSpec.find(
      { _id: { $in: Array.from(bottleIds).map(id => new mongoose.Types.ObjectId(id)) } },
      'bottleName'
    ).lean() : Promise.resolve([]),
    variantIds.size > 0 ? mongoose.model('Variant').find(
      { _id: { $in: Array.from(variantIds).map(id => new mongoose.Types.ObjectId(id)) } },
      'variantName'
    ).lean() : Promise.resolve([]),
    printingTypeIds.size > 0 ? mongoose.model('PrintingType').find(
      { _id: { $in: Array.from(printingTypeIds).map(id => new mongoose.Types.ObjectId(id)) } },
      'name'
    ).lean() : Promise.resolve([])
  ]);

  const bottleMap = new Map(bottles.map(b => [String(b._id), b]));
  const specMap = new Map(specs.map(s => [String(s._id), s]));
  const variantMap = new Map(variants.map(v => [String(v._id), v]));
  const printingMap = new Map(printingTypes.map(p => [String(p._id), p]));

  dispatches.forEach(dispatch => {
    if (dispatch.items) {
      dispatch.items.forEach(item => {
        if (item.bottleId) {
          const bottleData = bottleMap.get(String(item.bottleId));
          const specData = specMap.get(String(item.bottleId));
          if (bottleData) {
            item.plainBottleName = normalizeBottleName(bottleData.plainBottleName || bottleData.bottleName);
          } else if (specData && specData.bottleName) {
            item.plainBottleName = normalizeBottleName(specData.bottleName);
          }
        } else if (!item.plainBottleName) {
          item.plainBottleName = null;
          item.isUnmapped = true;
        }

        if (item.variantId) {
          const variantData = variantMap.get(String(item.variantId));
          if (variantData) {
            item.variantName = variantData.variantName;
          } else if (item.printing) {
            item.variantName = item.printing;
          }
        } else if (item.printing) {
          item.variantName = item.printing;
        }

        if (!item.coatingShade && item.productName) {
          item.coatingShadeHint = item.productName;
        }

        if (item.printingTypeId) {
          const printingData = printingMap.get(String(item.printingTypeId));
          if (printingData) {
            item.printTypeName = printingData.name;
          }
        }
      });
    }
  });
}

exports.getDispatchById = async (req, res) => {
  try {
    const dispatch = await Dispatch.findById(req.params.id)
      .populate('companyId', 'name')
      .lean();

    if (!dispatch || dispatch.isDeleted) {
      return res.status(404).json({ message: "Dispatch record not found" });
    }

    // Batch populate items with plainBottleName and variantName
    await batchPopulateItems([dispatch]);

    res.json({ dispatch, items: dispatch.items });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.createDispatch = async (req, res) => {
  try {
    const { dispatchDate, gatePassNo, companyId, remarks, items: rawItems } = req.body;
    if (companyId) {
      const comp = await Company.findById(companyId).lean();
      if (comp && comp.isStockSupplier) {
        return res.status(400).json({ success: false, message: "Stock supplier companies cannot be used for Dispatch." });
      }
    }

    let items = [];
    if (rawItems) {
      items = typeof rawItems === 'string' ? JSON.parse(rawItems) : rawItems;
    }

    if (!dispatchDate || !gatePassNo || !companyId || !items || !items.length) {
      return res.status(400).json({ message: "Missing required fields or items" });
    }

    // Check for existing Gate Pass Number
    const existingDispatch = await Dispatch.findOne({ gatePassNo, isDeleted: false });
    if (existingDispatch) {
      return res.status(400).json({ message: "Gate Pass No. already exists" });
    }

    const validatedItems = items.map(item => {
      // New schema: bottleId, variantId, coatingShade, printingTypeId, detectedTextColor
      // Old schema: productName, printing, foil, organic, additionalBox

      const bottleId = item.bottleId || null;
      const variantId = item.variantId || null;
      const coatingShade = item.coatingShade || null;
      const printingTypeId = item.printingTypeId || null;
      const detectedTextColor = item.detectedTextColor || "Not Detected";
      const box = Number(item.box) || 0;
      const qty = Number(item.qty) || 0;
      const totalQty = Number(item.totalQty) || (box * qty);

      // At least bottleId is required (productName is for old unmapped entries)
      if (!bottleId && !item.productName) {
        throw new Error("Missing required fields in item: bottleId or productName required");
      }

      if (box < 0 || qty < 0) {
        throw new Error("Box and Qty cannot be negative");
      }

      return {
        bottleId: bottleId || null,
        variantId,
        coatingShade,
        printingTypeId,
        detectedTextColor,
        box,
        qty,
        totalQty,
        // Keep old fields for backward compatibility
        productName: item.productName,
        printing: item.printing,
        foil: item.foil,
        organic: item.organic,
        additionalBox: Number(item.additionalBox) || 0,
        remarks: item.remarks
      };
    });

    const dispatch = new Dispatch({
      dispatchDate,
      gatePassNo,
      companyId,
      remarks,
      items: validatedItems,
      createdBy: req.user ? req.user.id : undefined
    });

    await dispatch.save();

    // Compute and set plainBottleKeys
    const plainBottleKeys = await computePlainBottleKeys(validatedItems);
    await updatePlainBottleKeysAtomic(mongoose.connection.db, dispatch._id, plainBottleKeys);

    // Populate references
    await dispatch.populate([
      { path: 'companyId', select: 'name' }
    ]);

    // Batch populate items
    const db = mongoose.connection.db;
    const bottleIds = validatedItems.filter(i => i.bottleId).map(i => new mongoose.Types.ObjectId(i.bottleId));
    const variantIds = validatedItems.filter(i => i.variantId).map(i => new mongoose.Types.ObjectId(i.variantId));
    const printingTypeIds = validatedItems.filter(i => i.printingTypeId).map(i => new mongoose.Types.ObjectId(i.printingTypeId));

    const [bottles, variants, printingTypes] = await Promise.all([
      bottleIds.length > 0 ? mongoose.model('BottlePerBox').find({ _id: { $in: bottleIds } }, 'bottleName plainBottleName').lean() : [],
      variantIds.length > 0 ? mongoose.model('Variant').find({ _id: { $in: variantIds } }, 'variantName').lean() : [],
      printingTypeIds.length > 0 ? mongoose.model('PrintingType').find({ _id: { $in: printingTypeIds } }, 'name').lean() : []
    ]);

    const bottleMap = new Map(bottles.map(b => [String(b._id), b]));
    const variantMap = new Map(variants.map(v => [String(v._id), v]));
    const printingMap = new Map(printingTypes.map(p => [String(p._id), p]));

    dispatch.items.forEach(item => {
      if (item.bottleId) item.bottleId = bottleMap.get(String(item.bottleId)) || item.bottleId;
      if (item.variantId) item.variantId = variantMap.get(String(item.variantId)) || item.variantId;
      if (item.printingTypeId) item.printingTypeId = printingMap.get(String(item.printingTypeId)) || item.printingTypeId;
    });

    res.status(201).json({
      message: "Dispatch created successfully",
      dispatch
    });

    // Update plan row sold and pending quantities asynchronously
    const planIds = (validatedItems || [])
      .filter(item => item.planId)
      .map(item => item.planId);
    if (planIds.length > 0) {
      try {
        const planTypes = new Map();
        for (const item of validatedItems || []) {
          if (item.planId && item.planType) {
            planTypes.set(String(item.planId), item.planType);
          }
        }
        const printingIds = planIds.filter((id) => planTypes.get(String(id)) !== "LacquerPlan");
        const lacquerIds = planIds.filter((id) => planTypes.get(String(id)) === "LacquerPlan");
        if (printingIds.length > 0) {
          await updatePlanSoldAndPending(printingIds, "PrintingPlan");
        }
        if (lacquerIds.length > 0) {
          await updatePlanSoldAndPending(lacquerIds, "LacquerPlan");
        }
      } catch (err) {
        console.error("Failed to update plan sold/pending:", err.message);
        // Don't throw - the dispatch was already created successfully
      }
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.updateDispatch = async (req, res) => {
  try {
    const { dispatchDate, gatePassNo, companyId, remarks, items: rawItems } = req.body;

    const dispatch = await Dispatch.findOne({ _id: req.params.id, isDeleted: false });
    if (!dispatch) {
      return res.status(404).json({ message: "Dispatch not found" });
    }

    // Check Gate Pass No uniqueness
    if (gatePassNo && gatePassNo !== dispatch.gatePassNo) {
      const existingDispatch = await Dispatch.findOne({ gatePassNo, isDeleted: false });
      if (existingDispatch) {
        return res.status(400).json({ message: "Gate Pass No. already exists" });
      }
    }

    let items = [];
    if (rawItems) {
      items = typeof rawItems === 'string' ? JSON.parse(rawItems) : rawItems;

      const validatedItems = items.map(item => {
        // New schema: bottleId, variantId, coatingShade, printingTypeId, detectedTextColor
        // Old schema: productName, printing, foil, organic, additionalBox

        const bottleId = item.bottleId || null;
        const variantId = item.variantId || null;
        const coatingShade = item.coatingShade || null;
        const printingTypeId = item.printingTypeId || null;
        const detectedTextColor = item.detectedTextColor || "Not Detected";
        const box = Number(item.box) || 0;
        const qty = Number(item.qty) || 0;
        const totalQty = Number(item.totalQty) || (box * qty);

        // At least bottleId is required (productName is for old unmapped entries)
        if (!bottleId && !item.productName) {
          throw new Error("Missing required fields in item: bottleId or productName required");
        }

        if (box < 0 || qty < 0) {
          throw new Error("Box and Qty cannot be negative");
        }

        return {
          bottleId: bottleId || null,
          variantId,
          coatingShade,
          printingTypeId,
          detectedTextColor,
          box,
          qty,
          totalQty,
          // Keep old fields for backward compatibility
          productName: item.productName,
          printing: item.printing,
          foil: item.foil,
          organic: item.organic,
          additionalBox: Number(item.additionalBox) || 0,
          remarks: item.remarks
        };
      });
      dispatch.items = validatedItems;
    }

    const wasImported = Boolean(dispatch.isImported);
    if (dispatchDate) dispatch.dispatchDate = dispatchDate;
    if (gatePassNo) dispatch.gatePassNo = gatePassNo;
    if (companyId) dispatch.companyId = companyId;
    if (remarks !== undefined) dispatch.remarks = remarks;
    if (wasImported) dispatch.isImported = true;

    await dispatch.save();

    // Recompute plainBottleKeys
    const plainBottleKeys = await computePlainBottleKeys(dispatch.items);
    await updatePlainBottleKeysAtomic(mongoose.connection.db, dispatch._id, plainBottleKeys);

    // Populate references
    await dispatch.populate([
      { path: 'companyId', select: 'name' }
    ]);

    // Batch populate items
    const db = mongoose.connection.db;
    const bottleIds = dispatch.items.filter(i => i.bottleId).map(i => new mongoose.Types.ObjectId(i.bottleId));
    const variantIds = dispatch.items.filter(i => i.variantId).map(i => new mongoose.Types.ObjectId(i.variantId));
    const printingTypeIds = dispatch.items.filter(i => i.printingTypeId).map(i => new mongoose.Types.ObjectId(i.printingTypeId));

    const [bottles, variants, printingTypes] = await Promise.all([
      bottleIds.length > 0 ? mongoose.model('BottlePerBox').find({ _id: { $in: bottleIds } }, 'bottleName plainBottleName').lean() : [],
      variantIds.length > 0 ? mongoose.model('Variant').find({ _id: { $in: variantIds } }, 'variantName').lean() : [],
      printingTypeIds.length > 0 ? mongoose.model('PrintingType').find({ _id: { $in: printingTypeIds } }, 'name').lean() : []
    ]);

    const bottleMap = new Map(bottles.map(b => [String(b._id), b]));
    const variantMap = new Map(variants.map(v => [String(v._id), v]));
    const printingMap = new Map(printingTypes.map(p => [String(p._id), p]));

    dispatch.items.forEach(item => {
      if (item.bottleId) item.bottleId = bottleMap.get(String(item.bottleId)) || item.bottleId;
      if (item.variantId) item.variantId = variantMap.get(String(item.variantId)) || item.variantId;
      if (item.printingTypeId) item.printingTypeId = printingMap.get(String(item.printingTypeId)) || item.printingTypeId;
    });

    res.json({
      message: "Dispatch updated successfully",
      dispatch
    });

    // Update plan row sold and pending quantities asynchronously
    const planIds = (dispatch.items || [])
      .filter(item => item.planId)
      .map(item => item.planId);
    if (planIds.length > 0) {
      try {
        const planTypes = new Map();
        for (const item of dispatch.items || []) {
          if (item.planId && item.planType) {
            planTypes.set(String(item.planId), item.planType);
          }
        }
        const printingIds = planIds.filter((id) => planTypes.get(String(id)) !== "LacquerPlan");
        const lacquerIds = planIds.filter((id) => planTypes.get(String(id)) === "LacquerPlan");
        if (printingIds.length > 0) {
          await updatePlanSoldAndPending(printingIds, "PrintingPlan");
        }
        if (lacquerIds.length > 0) {
          await updatePlanSoldAndPending(lacquerIds, "LacquerPlan");
        }
      } catch (err) {
        console.error("Failed to update plan sold/pending:", err.message);
        // Don't throw - the dispatch was already updated successfully
      }
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.updateDispatchItemRemark = async (req, res) => {
  try {
    const { id, itemId } = req.params;
    const { remarks } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({ success: false, message: "Invalid dispatch or item ID." });
    }
    if (typeof remarks !== "string") {
      return res.status(400).json({ success: false, message: "Remark must be a string." });
    }

    const dispatch = await Dispatch.findOne({ _id: id, isDeleted: false });
    if (!dispatch) {
      return res.status(404).json({ success: false, message: "Dispatch not found." });
    }

    const item = dispatch.items.id(itemId);
    if (!item) {
      return res.status(404).json({ success: false, message: "Dispatch item not found." });
    }

    item.remarks = remarks.trim();
    await dispatch.save();

    res.json({
      success: true,
      message: "Dispatch item remark updated successfully.",
      data: { dispatchId: dispatch._id, itemId: item._id, remarks: item.remarks }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.deleteDispatch = async (req, res) => {
  try {
    const dispatch = await Dispatch.findById(req.params.id);
    if (!dispatch || dispatch.isDeleted) {
      return res.status(404).json({ message: "Dispatch not found" });
    }

    // Store plan IDs before marking dispatch as deleted
    const planIds = (dispatch.items || [])
      .filter(item => item.planId)
      .map(item => item.planId);

    dispatch.isDeleted = true;
    await dispatch.save();

    res.json({ message: "Dispatch deleted successfully" });

    // Update plan row sold and pending quantities asynchronously
    if (planIds.length > 0) {
      try {
        const planTypes = new Map();
        for (const item of dispatch.items || []) {
          if (item.planId && item.planType) {
            planTypes.set(String(item.planId), item.planType);
          }
        }
        const printingIds = planIds.filter((id) => planTypes.get(String(id)) !== "LacquerPlan");
        const lacquerIds = planIds.filter((id) => planTypes.get(String(id)) === "LacquerPlan");
        if (printingIds.length > 0) {
          await updatePlanSoldAndPending(printingIds, "PrintingPlan");
        }
        if (lacquerIds.length > 0) {
          await updatePlanSoldAndPending(lacquerIds, "LacquerPlan");
        }
      } catch (err) {
        console.error("Failed to update plan sold/pending:", err.message);
        // Don't throw - the dispatch was already deleted successfully
      }
    }
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.deleteDispatchItem = async (req, res) => {
  try {
    const { id, itemId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(itemId)) {
      return res.status(400).json({ success: false, message: "Invalid dispatch or item ID." });
    }

    const dispatch = await Dispatch.findOne({ _id: id, isDeleted: false });
    if (!dispatch) {
      return res.status(404).json({ success: false, message: "Dispatch not found." });
    }

    const item = dispatch.items.id(itemId);
    if (!item) {
      return res.status(404).json({ success: false, message: "Dispatch item not found." });
    }

    item.deleteOne();
    const dispatchDeleted = dispatch.items.length === 0;
    if (dispatchDeleted) dispatch.isDeleted = true;
    await dispatch.save();

    const plainBottleKeys = await computePlainBottleKeys(dispatch.items);
    await updatePlainBottleKeysAtomic(mongoose.connection.db, dispatch._id, plainBottleKeys);

    res.json({
      success: true,
      message: dispatchDeleted ? "Last item and empty dispatch removed." : "Dispatch item removed.",
      data: {
        dispatchId: dispatch._id,
        itemId,
        remainingItems: dispatch.items.length,
        dispatchDeleted
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
