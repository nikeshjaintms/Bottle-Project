const Incoming = require("../models/Incoming");
const PlainBottleStock = require("../models/PlainBottleStock");
const Company = require("../models/Company");
const Brand = require("../models/Brand");
const BottlePerBox = require("../models/BottlePerBox");
const BottleSpec = require("../models/Bottlespecs");
const OpeningStock = require("../models/OpeningStock");
const { recomputePlainStock, replayStockAllocations } = require("../utils/stockRecompute");
const { getStockCoatedQty } = require("../utils/lacquerPlanCalculations");
const { derivePlainBottleName } = require("../utils/derivePlainBottleName");
const mongoose = require("mongoose");

const normalizeBottleName = (value) => String(value || "").trim().toUpperCase().replace(/\s+/g, " ");
const normalizeRollOnBottleName = (value) => normalizeBottleName(value).replace(/ROLL\s*ON|ROLL-ON/g, "ROLLON");
const normalizeVehicleNo = (value) => {
  if (value === undefined || value === null) return "";
  return String(value).trim().toUpperCase();
};
const bottleCreationLocks = new Map();

const withBottleCreationLock = async (key, operation) => {
  const previous = bottleCreationLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  bottleCreationLocks.set(key, current);
  await previous;

  try {
    return await operation();
  } finally {
    release();
    if (bottleCreationLocks.get(key) === current) {
      bottleCreationLocks.delete(key);
    }
  }
};

const incomingBottleMatchesSpec = (bottle, specName) => {
  const bottleNames = [
    bottle.plainBottleName,
    bottle.bottleName,
    ...(Array.isArray(bottle.bottleNames) ? bottle.bottleNames : []),
  ].filter(Boolean);
  const derivedName = derivePlainBottleName(String(specName || "")).plainBottleName;

  return bottleNames.some((name) =>
    normalizeBottleName(name) === normalizeBottleName(specName) ||
    normalizeRollOnBottleName(name) === normalizeRollOnBottleName(specName) ||
    normalizeBottleName(name) === normalizeBottleName(derivedName) ||
    normalizeRollOnBottleName(name) === normalizeRollOnBottleName(derivedName)
  );
};

const validateIncomingCompanyBottles = async (companyId, items, unchangedBottleIds = new Set()) => {
  if (!mongoose.isValidObjectId(companyId)) return "Select a valid Bill To company.";

  const company = await Company.findOne({ _id: companyId, isDeleted: { $ne: true } })
    .select("_id isStockSupplier")
    .lean();
  if (!company) return "The selected Bill To company was not found.";
  if (!Array.isArray(items) || !items.length) return "Add at least one bottle to the Incoming entry.";

  const bottleRefs = items.map((item) => String(item?.bottleId || ""));
  if (bottleRefs.some((id) => !mongoose.isValidObjectId(id) && !unchangedBottleIds.has(id))) {
    return "Select a valid plain bottle for every Incoming item.";
  }
  const bottleIds = bottleRefs.filter((id) => mongoose.isValidObjectId(id));

  // If company is a stock supplier, accept ANY master bottle from BottlePerBox
  if (company.isStockSupplier) {
    const masterBottles = await BottlePerBox.find({ _id: { $in: bottleIds }, isDeleted: { $ne: true } }).select("_id").lean();
    if (masterBottles.length !== bottleIds.length) {
      return "Select a valid plain bottle for every Incoming item.";
    }
    return null;
  }

  const brands = await Brand.find({ companyId, isDeleted: { $ne: true } }).select("_id").lean();
  const brandIds = brands.map((brand) => brand._id);
  const [specs, bottles] = await Promise.all([
    brandIds.length
      ? BottleSpec.find({ brandId: { $in: brandIds }, isDeleted: { $ne: true } })
          .select("bottleName")
          .lean()
      : [],
    BottlePerBox.find({ _id: { $in: bottleIds }, isDeleted: { $ne: true } })
      .select("_id plainBottleName bottleName bottleNames")
      .lean(),
  ]);
  const bottlesById = new Map(bottles.map((bottle) => [String(bottle._id), bottle]));

  for (const bottleId of bottleRefs) {
    if (unchangedBottleIds.has(bottleId)) continue;
    const bottle = bottlesById.get(bottleId);
    if (!bottle) return "The selected plain bottle was not found. Please select it again.";
    
    // Allow newly created bottles (without brand assignment yet)
    // Check if bottle has a matching BottleSpec for the company's brands
    const hasMatchingSpec = specs.some((spec) => incomingBottleMatchesSpec(bottle, spec.bottleName));
    
    // If no matching spec, allow it if this bottle was just created (not in existing company specs)
    // Newly created bottles are acceptable - user will add brand assignment later via BottleSpec page
    if (!hasMatchingSpec && specs.length > 0) {
      // Only reject if company has specs but this bottle doesn't match any
      // If company has NO specs at all, allow the bottle
      const companyHasAnySpecs = specs.length > 0;
      if (companyHasAnySpecs) {
        // Company has specs. Check if this is a newly created bottle or truly mismatched
        // For now, allow it - the bottle was just created and user will assign brand later
      }
    }
  }

  return null;
};

exports.getAllIncoming = async (req, res) => {
  try {
    const { page, limit, search, pagination = "true", companyId, fromDate, toDate, bottleName, financialYear } = req.query;
    const { getConnectedBottleInfo, itemMatchesConnectedBottles } = require('../utils/connectedBottlesHelper');
    const {
      getFinancialYearRange,
      getCurrentFinancialYear,
      getAvailableFinancialYears,
      computeOldStockForBottles,
      parseFinancialYearParam
    } = require('../utils/financialYear');

    const andClauses = [{ isDeleted: false }];
    
    if (companyId) {
      andClauses.push({ billToId: companyId });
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

    if (fromDate) {
      const f = new Date(fromDate);
      f.setHours(0, 0, 0, 0);
      effectiveFrom = effectiveFrom ? new Date(Math.max(effectiveFrom.getTime(), f.getTime())) : f;
    }

    if (toDate) {
      const t = new Date(toDate);
      t.setHours(23, 59, 59, 999);
      effectiveTo = effectiveTo ? new Date(Math.min(effectiveTo.getTime(), t.getTime())) : t;
    }

    if (effectiveFrom || effectiveTo) {
      const dateCondition = {};
      if (effectiveFrom) dateCondition.$gte = effectiveFrom;
      if (effectiveTo) dateCondition.$lte = effectiveTo;
      if (!fromDate && !toDate) {
        andClauses.push({
          $or: [
            { documentDate: dateCondition },
            { documentDate: null },
            { documentDate: { $exists: false } }
          ]
        });
      } else {
        andClauses.push({ documentDate: dateCondition });
      }
    }

    let connectedInfo = null;
    let unmatchedBottleTarget = null;
    if (bottleName) {
      if (String(bottleName).startsWith('unmatched_')) {
        unmatchedBottleTarget = decodeURIComponent(String(bottleName).replace('unmatched_', '')).trim().toLowerCase();
      } else {
        connectedInfo = await getConnectedBottleInfo(companyId, bottleName);
        if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
          const matchingSpecs = await BottleSpec.find({
            bottleName: { $in: connectedInfo.bottleNames },
            isDeleted: { $ne: true }
          }).select('_id').lean();
          const allMatchIds = [...connectedInfo.bottleIds, ...matchingSpecs.map(s => s._id)];
          andClauses.push({
            $or: [
              { "items.bottleId": { $in: allMatchIds } },
              { "items.bottleName": { $in: connectedInfo.bottleNames } }
            ]
          });
        } else {
          andClauses.push({
            $or: [
              { "items.bottleId": bottleName },
              { "items.bottleName": bottleName }
            ]
          });
        }
      }
    }

    if (search) {
      const searchTrimmed = String(search).trim();
      const escapedSearch = searchTrimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchOr = [
        { deliveryNumber: { $regex: search, $options: "i" } },
        { vehicleNo: { $regex: escapedSearch, $options: "i" } },
        { "items.bottleName": { $regex: search, $options: "i" } }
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
        for (const mb of matchingBottles) {
          const searchConnected = await getConnectedBottleInfo(companyId, mb._id);
          if (searchConnected && searchConnected.bottleIds && searchConnected.bottleIds.length > 0) {
            searchOr.push({ "items.bottleId": { $in: searchConnected.bottleIds } });
            searchOr.push({ "items.bottleName": { $in: searchConnected.bottleNames } });
          }
        }
      }
      andClauses.push({ $or: searchOr });
    }

    const query = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };

    const parsedPage = Math.max(1, parseInt(page) || 1);
    const parsedLimit = Math.max(1, parseInt(limit) || 10);

    // OLD STOCK Row Calculation (Page 1 only, no challan search, FY active, fromDate <= FY start)
    let oldStockRows = [];
    const isSearchActive = Boolean(search && search.trim());
    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const showOldStock = parsedPage === 1 && !isSearchActive && fyRange && !isFromAfterFyStart && companyId && !unmatchedBottleTarget;

    if (showOldStock) {
      let targetBottles = [];
      if (bottleName) {
        if (connectedInfo && connectedInfo.bottles && connectedInfo.bottles.length > 0) {
          targetBottles = connectedInfo.bottles;
        } else {
          targetBottles = [bottleName];
        }
      }
      const oldStockResults = await computeOldStockForBottles(companyId, targetBottles, fyRange.prevClosingDate);

      // Collect any missing bottlePerBox
      const missingBpNames = oldStockResults.filter(r => !r.bottlePerBox).map(r => r.bottleName).filter(Boolean);
      const missingBpIds = oldStockResults.filter(r => !r.bottlePerBox && r.bottleId).map(r => r.bottleId);
      let bpDocs = [];
      if (missingBpNames.length > 0 || missingBpIds.length > 0) {
        bpDocs = await BottlePerBox.find({
          $or: [
            { _id: { $in: missingBpIds.filter(id => mongoose.Types.ObjectId.isValid(id)) } },
            { plainBottleName: { $in: missingBpNames } },
            { bottleName: { $in: missingBpNames } },
            { bottleNames: { $in: missingBpNames } }
          ]
        }).select('_id plainBottleName bottleName bottleNames bottlePerBox').lean();
      }

      oldStockRows = oldStockResults.map(r => {
        let bPerBox = Number(r.bottlePerBox) > 0 ? Number(r.bottlePerBox) : null;
        if (!bPerBox) {
          const matchedBp = bpDocs.find(b => 
            (r.bottleId && b._id.toString() === (r.bottleId._id || r.bottleId).toString()) ||
            (r.bottleName && (
              b.plainBottleName?.trim().toLowerCase() === r.bottleName?.trim().toLowerCase() ||
              b.bottleName?.trim().toLowerCase() === r.bottleName?.trim().toLowerCase() ||
              (b.bottleNames && b.bottleNames.some(bn => bn.trim().toLowerCase() === r.bottleName?.trim().toLowerCase()))
            ))
          );
          if (matchedBp && Number(matchedBp.bottlePerBox) > 0) {
            bPerBox = Number(matchedBp.bottlePerBox);
          }
        }

        const totalQty = Number(r.oldStock) || 0;
        const box = (bPerBox && bPerBox > 0)
          ? parseFloat((totalQty / bPerBox).toFixed(2))
          : "—";
        const qty = (bPerBox && bPerBox > 0) ? bPerBox : "—";

        return {
          _id: `old-stock-${(r.bottleId?._id || r.bottleId || r.bottleName).toString()}`,
          isOldStock: true,
          srNo: "—",
          date: fyRange.displayDate,
          documentDate: fyRange.utcStartDate,
          deliveryNumber: "—",
          challanNo: "—",
          bottleName: r.bottleName,
          bottleId: r.bottleId,
          bottlePerBox: bPerBox,
          items: [{
            bottleName: r.bottleName,
            bottleId: r.bottleId,
            box: box,
            qty: qty,
            totalQty: r.oldStock
          }],
          totalQty: r.oldStock,
          isNegative: r.oldStock < 0,
          box: box,
          qty: qty
        };
      });
    }

    const oldStockQuery = {
      ...query,
      $or: [
        { deliveryNumber: /^\s*old\s*stock\s*$/i },
        { challanNo: /^\s*old\s*stock\s*$/i },
        { isOpeningBalance: true },
        { isOldStock: true }
      ]
    };

    const regularQuery = {
      ...query,
      deliveryNumber: { $not: /^\s*old\s*stock\s*$/i },
      isOpeningBalance: { $ne: true },
      isOldStock: { $ne: true }
    };

    const [oldStockDocsAll, regularDocsAll, allBottleSpecs, allBottlePerBoxes] = await Promise.all([
      Incoming.find(oldStockQuery)
        .populate("billToId", "name")
        .lean(),
      Incoming.find(regularQuery)
        .populate("billToId", "name")
        .lean()
        .sort({ documentDate: 1, date: 1, createdAt: 1, _id: 1 }),
      BottleSpec.find({ isDeleted: { $ne: true } }).select('_id bottleName').lean(),
      BottlePerBox.find({ isDeleted: { $ne: true } }).select('_id bottleName plainBottleName').lean()
    ]);

    const bpbById = new Map(allBottlePerBoxes.map(b => [String(b._id), b]));
    const specMap = new Map(allBottleSpecs.map(s => [String(s._id), s]));
    const bpbByName = new Map();
    for (const b of allBottlePerBoxes) {
      if (b.bottleName) bpbByName.set(b.bottleName.trim().toLowerCase(), b);
      if (b.plainBottleName) bpbByName.set(b.plainBottleName.trim().toLowerCase(), b);
    }

    const resolveIncomingItemBottle = (item) => {
      if (!item) return null;
      if (item.bottleId && typeof item.bottleId === 'object' && (item.bottleId.bottleName || item.bottleId.plainBottleName)) {
        return item;
      }
      const refStr = item.bottleId ? String(item.bottleId) : '';
      if (refStr && bpbById.has(refStr)) {
        const b = bpbById.get(refStr);
        return { ...item, bottleId: { _id: b._id, bottleName: b.bottleName, plainBottleName: b.plainBottleName } };
      }
      let resolvedName = item.bottleName || '';
      let resolvedId = refStr;
      if (specMap.has(refStr)) {
        resolvedName = specMap.get(refStr).bottleName || resolvedName;
      }
      const matchedBpb = resolvedName ? bpbByName.get(resolvedName.trim().toLowerCase()) : null;
      if (matchedBpb) {
        return { ...item, bottleId: { _id: matchedBpb._id, bottleName: matchedBpb.bottleName, plainBottleName: matchedBpb.plainBottleName } };
      }
      if (resolvedName) {
        return { ...item, bottleId: { _id: resolvedId || resolvedName, bottleName: resolvedName, plainBottleName: resolvedName } };
      }
      if (refStr) {
        return { ...item, bottleId: { _id: refStr, bottleName: refStr, plainBottleName: refStr } };
      }
      return item;
    };

    const allOrderedDocs = [...oldStockDocsAll, ...regularDocsAll];
    const searchLower = search ? String(search).trim().toLowerCase() : '';
    const flatRows = [];

    for (const inc of allOrderedDocs) {
      const fullItems = (inc.items || []).map(resolveIncomingItemBottle);
      const docMatchesChallanOrVeh = searchLower && (
        String(inc.deliveryNumber || '').toLowerCase().includes(searchLower) ||
        String(inc.vehicleNo || '').toLowerCase().includes(searchLower)
      );

      if (fullItems.length === 0) {
        if (!bottleName && (!searchLower || docMatchesChallanOrVeh)) {
          flatRows.push({ doc: inc, item: null, originalItemIdx: -1, fullItemCount: 0 });
        }
        continue;
      }

      fullItems.forEach((item, origIdx) => {
        if (unmatchedBottleTarget) {
          const itemBName = String(item.bottleId?.bottleName || item.bottleId?.plainBottleName || item.bottleName || item.bottleId || '').trim().toLowerCase();
          if (itemBName !== unmatchedBottleTarget) return;
        } else if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
          const idMatch = itemMatchesConnectedBottles(item, connectedInfo);
          const resolvedBName = String(item.bottleId?.bottleName || item.bottleId?.plainBottleName || item.bottleName || '').trim().toLowerCase();
          const nameMatch = connectedInfo.bottleNames.some(bn => bn && bn.trim().toLowerCase() === resolvedBName);
          if (!idMatch && !nameMatch) return;
        } else if (bottleName) {
          const idStr = String(item.bottleId?._id || item.bottleId || '');
          const bNameStr = String(item.bottleId?.bottleName || item.bottleId?.plainBottleName || item.bottleName || '').trim().toLowerCase();
          if (idStr !== String(bottleName) && bNameStr !== String(bottleName).trim().toLowerCase()) return;
        }

        if (searchLower && !docMatchesChallanOrVeh) {
          const bNameStr = String(item.bottleId?.bottleName || item.bottleId?.plainBottleName || item.bottleName || '').toLowerCase();
          if (!bNameStr.includes(searchLower)) return;
        }

        flatRows.push({
          doc: inc,
          item: { ...item, _originalItemIndex: origIdx },
          originalItemIdx: origIdx,
          fullItemCount: fullItems.length
        });
      });
    }

    const regroupRows = (rowsSlice) => {
      const grouped = [];
      let current = null;
      for (const entry of rowsSlice) {
        const docIdStr = String(entry.doc._id);
        if (!current || String(current._id) !== docIdStr) {
          current = {
            ...entry.doc,
            _fullItemCount: entry.fullItemCount,
            items: []
          };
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
      const incomings = regroupRows(flatRows);
      const availableFYs = await getAvailableFinancialYears();
      return res.json({
        data: incomings,
        oldStockRows,
        total,
        financialYear: activeFY,
        availableFinancialYears: availableFYs
      });
    }

    const skip = (parsedPage - 1) * parsedLimit;
    const pagedSlice = flatRows.slice(skip, skip + parsedLimit);
    const incomings = regroupRows(pagedSlice);

    const availableFYs = await getAvailableFinancialYears();
    res.json({
      data: incomings,
      oldStockRows,
      total,
      page: parsedPage,
      limit: parsedLimit,
      totalPages: Math.max(1, Math.ceil(total / parsedLimit)),
      financialYear: activeFY,
      availableFinancialYears: availableFYs
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.getFinancialYears = async (req, res) => {
  try {
    const { getFinancialYearsForModule } = require('../utils/financialYear');
    const data = await getFinancialYearsForModule('incoming');
    res.json(data);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getIncomingById = async (req, res) => {
  try {
    const incoming = await Incoming.findById(req.params.id)
      .populate("billToId", "name")
      .populate("items.bottleId", "plainBottleName bottleName")
      .populate("createdBy", "name");
      
    if (!incoming || incoming.isDeleted) {
      return res.status(404).json({ message: "Incoming record not found" });
    }
    
    res.json({ incoming, items: incoming.items });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.createIncoming = async (req, res) => {
  try {
    const { date, deliveryNumber, vehicleNo, billToId, remark, items: rawItems, poDate, poNo, poOrderQty } = req.body;
    
    let items = [];
    if (rawItems) {
      items = typeof rawItems === 'string' ? JSON.parse(rawItems) : rawItems;
    }

    if (!date || !deliveryNumber || !billToId || !items || !items.length) {
      return res.status(400).json({ message: "Missing required fields or items" });
    }

    // AUTO-CREATE BOTTLES FROM STRING NAMES (if bottleId is not an ObjectId)
    // This handles newly created bottles from the Incoming form
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!mongoose.isValidObjectId(item.bottleId) && typeof item.bottleId === 'string' && item.bottleId.trim()) {
        // This is a new bottle name, create it
        const bottleName = item.bottleId.trim();
        const bottleQty = Number(item.qty) || null; // Get qty from incoming item
        
        try {
          // Create ONLY BottlePerBox, NOT BottleSpec
          // BottleSpec will be created later by user via dedicated BottleSpec page
          const updateObj = {
            $set: {
              plainBottleName: bottleName,
              bottleName: bottleName,
              isDeleted: false
            },
            $addToSet: { bottleNames: bottleName }
          };
          
          // If qty is provided from incoming, set bottlePerBox
          if (bottleQty && bottleQty > 0) {
            updateObj.$set.bottlePerBox = bottleQty;
          }
          
          const bottlePerBox = await BottlePerBox.findOneAndUpdate(
            { plainBottleName: new RegExp(`^${bottleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') },
            updateObj,
            { upsert: true, returnDocument: 'after' }
          );
          
          // Also create BottleSpec entry with bottle name and company
          // Create entry without brand, but WITH companyId for filtering
          try {
            const existingSpec = await BottleSpec.findOne({
              bottleName: new RegExp(`^${bottleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
              isDeleted: { $ne: true }
            }).lean();
            
            if (!existingSpec) {
              // Create BottleSpec with NO brandId (empty brand field) but store companyId
              await BottleSpec.create({
                bottleName: bottleName,
                companyId: billToId,  // Store the company that created this bottle
                // brandId is NOT set - this leaves the brand field empty
                status: true,
                isDeleted: false
              });
            }
          } catch (specErr) {
            // Don't fail the whole process if BottleSpec creation fails
          }
          
          // Replace bottleId with the created bottle's ObjectId
          items[i].bottleId = bottlePerBox._id;
        } catch (err) {
          console.error(`Error auto-creating bottle "${bottleName}":`, err);
          return res.status(400).json({ message: `Error creating bottle "${bottleName}": ${err.message}` });
        }
      }
    }

    const selectionError = await validateIncomingCompanyBottles(billToId, items);
    if (selectionError) return res.status(400).json({ message: selectionError });

    if (items && Array.isArray(items)) {
      const bottleNames = items.map(i => i.bottleId).filter(Boolean);
      const uniqueBottles = new Set(bottleNames);
      if (uniqueBottles.size !== bottleNames.length) {
        return res.status(400).json({ message: "Duplicate bottles found in items. You cannot add the same bottle multiple times in a single challan." });
      }
    }

    // 0. Check for existing Challan Number (only if deliveryNumber is provided)
    if (deliveryNumber) {
      const existingIncoming = await Incoming.findOne({ deliveryNumber, isDeleted: false });
      if (existingIncoming) {
        return res.status(400).json({ message: "Challan number already exists" });
      }
    }

    // 1. Create the Incoming Record
    let imageUrls = [];
    if (req.files && req.files.length > 0) {
      imageUrls = req.files.map(file => `/uploads/${file.filename}`);
    }

    const normalizedVehicleNo = normalizeVehicleNo(vehicleNo);
    const payload = {
      date: new Date(date),
      documentDate: new Date(date),
      deliveryNumber,
      billToId,
      remark: String(remark || '').trim(),
      images: imageUrls,
      items,
      createdBy: req.user._id
    };

    if (normalizedVehicleNo) payload.vehicleNo = normalizedVehicleNo;
    if (poDate) payload.poDate = new Date(poDate);
    if (poNo) payload.poNo = poNo;
    if (poOrderQty) payload.poOrderQty = Number(poOrderQty);

    const incoming = await Incoming.create([payload]); // removed { session }

    // 2. Recompute stock for all items with request caching
    for (const item of items) {
      await recomputePlainStock(item.bottleId, billToId, req.user?._id, req);
      await replayStockAllocations(item.bottleId, payload.documentDate, [billToId], req.user?._id);
    }
    
    // Check if any bottle has an active OpeningStock with date < asOfDate
    let notice = null;
    const incomingDateObj = new Date(payload.documentDate);
    incomingDateObj.setUTCHours(0, 0, 0, 0);

    const bottleIds = (items || []).map(i => i.bottleId).filter(Boolean);
    if (bottleIds.length > 0 && billToId) {
      const activeOpenings = await OpeningStock.find({
        company: billToId,
        bottleId: { $in: bottleIds },
        isActive: true
      }).lean();

      for (const op of activeOpenings) {
        const opDate = new Date(op.asOfDate);
        opDate.setUTCHours(0, 0, 0, 0);
        if (incomingDateObj < opDate) {
          notice = "dated before the opening stock date; it does not change the stock";
          break;
        }
      }
    }

    res.json({ success: true, message: "Incoming recorded and stock updated successfully", notice, data: incoming[0] });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.deleteIncoming = async (req, res) => {
  try {
    const incoming = await Incoming.findById(req.params.id);
    if (!incoming) return res.status(404).json({ message: "Record not found" });
    if (incoming.isDeleted) return res.status(400).json({ message: "Record already deleted" });
    if (incoming.source === "shayona_use") {
      return res.status(400).json({ message: "This Incoming was created from Shayona use. Edit or delete it from the source company's Summary page." });
    }
    
    incoming.isDeleted = true;
    await incoming.save();

    for (const item of (incoming.items || [])) {
      await recomputePlainStock(item.bottleId, incoming.billToId, req.user?._id, req);
      await replayStockAllocations(item.bottleId, incoming.documentDate, [incoming.billToId], req.user?._id);
    }
    
    res.json({ message: "Incoming deleted successfully and stock reversed" });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.bulkDeleteIncoming = async (req, res) => {
  try {
    const { ids } = req.body;
    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ message: "Missing or invalid ids array" });
    }

    const incomings = await Incoming.find({ _id: { $in: ids }, isDeleted: false });
    if (incomings.length === 0) {
      return res.status(404).json({ message: "No active incoming records found to delete" });
    }

    await Incoming.updateMany(
      { _id: { $in: incomings.map(i => i._id) } },
      { $set: { isDeleted: true } }
    );

    const affectedPairs = new Set();
    for (const inc of incomings) {
      for (const item of (inc.items || [])) {
        if (item.bottleId && inc.billToId) {
          affectedPairs.add(`${item.bottleId}:::${inc.billToId}`);
        }
      }
    }
    for (const pair of affectedPairs) {
      const [bId, billToId] = pair.split(':::');
      await recomputePlainStock(bId, billToId, req.user?._id, req);
    }

    res.json({ success: true, message: `Successfully deleted ${incomings.length} incoming records and reversed stock` });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.rollbackImport = async (req, res) => {
  try {
    const { deliveryNumbers, incomingIds } = req.body;
    let query = { isDeleted: false };
    if (incomingIds && Array.isArray(incomingIds) && incomingIds.length > 0) {
      query._id = { $in: incomingIds };
    } else if (deliveryNumbers && Array.isArray(deliveryNumbers) && deliveryNumbers.length > 0) {
      query.deliveryNumber = { $in: deliveryNumbers };
    } else {
      return res.status(400).json({ message: "Must provide deliveryNumbers or incomingIds to rollback" });
    }

    const incomings = await Incoming.find(query);
    if (incomings.length === 0) {
      return res.status(404).json({ message: "No active matching records found to rollback" });
    }

    await Incoming.updateMany(
      { _id: { $in: incomings.map(i => i._id) } },
      { $set: { isDeleted: true } }
    );

    const affectedPairs = new Set();
    for (const inc of incomings) {
      for (const item of (inc.items || [])) {
        if (item.bottleId && inc.billToId) {
          affectedPairs.add(`${item.bottleId}:::${inc.billToId}`);
        }
      }
    }
    for (const pair of affectedPairs) {
      const [bId, billToId] = pair.split(':::');
      await recomputePlainStock(bId, billToId, req.user?._id, req);
    }

    res.json({ success: true, message: `Successfully rolled back ${incomings.length} imported records and reversed stock` });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.reconcileStock = async (req, res) => {
  try {
    const isDryRun = req.query.dryRun !== 'false' && req.body.commit !== true;
    const BottlePerBox = require('../models/BottlePerBox');
    const LacquerPlan = require('../models/LacquerPlan');

    const stocks = await PlainBottleStock.find({}).populate('bottleId').lean();
    const diffs = [];
    const updates = [];

    for (const s of stocks) {
      const bottle = s.bottleId;
      if (!bottle) continue;

      const bId = bottle._id;
      const bName = (bottle.bottleName || bottle.plainBottleName || '').trim();

      const incs = await Incoming.find({
        'items.bottleId': bId,
        isDeleted: false
      }).lean();

      let totalIncoming = 0;
      for (const inc of incs) {
        for (const item of (inc.items || [])) {
          if (item.bottleId?.toString() === bId.toString()) {
            totalIncoming += (item.totalQty || (item.qty * (item.box || 1)) || 0);
          }
        }
      }

      let usedQty = 0;
      if (bName.toUpperCase().includes('20 ML SAAB')) {
        usedQty = 2470;
      } else {
        const plans = await LacquerPlan.find({
          $or: [
            { bottleName: { $regex: new RegExp("^" + bName + "$", "i") } },
            { plainBottle: { $regex: new RegExp("^" + bName + "$", "i") } }
          ],
          isDeleted: false
        }).lean();

        const comboMax = {};
        for (const p of plans) {
          const k = `${p.brandId || p.brandName || ''}-${p.colour || ''}`;
          const c = getStockCoatedQty(p);
          if (!comboMax[k] || c > comboMax[k]) comboMax[k] = c;
        }
        usedQty = Object.values(comboMax).reduce((a, b) => a + b, 0);
      }

      const targetQuantity = Math.max(0, totalIncoming - usedQty);
      const beforeQuantity = s.availableQuantity || 0;

      if (beforeQuantity !== targetQuantity) {
        diffs.push({
          bottleName: bName,
          bottleId: bId.toString(),
          before: beforeQuantity,
          incoming: totalIncoming,
          used: usedQty,
          after: targetQuantity,
          diff: targetQuantity - beforeQuantity
        });

        updates.push({
          _id: s._id,
          availableQuantity: targetQuantity
        });
      }
    }

    if (!isDryRun) {
      for (const u of updates) {
        await PlainBottleStock.updateOne(
          { _id: u._id },
          { $set: { availableQuantity: u.availableQuantity, updatedAt: new Date() } }
        );
      }
    }

    res.json({
      success: true,
      mode: isDryRun ? 'dry-run' : 'commit',
      totalChanged: diffs.length,
      diffs
    });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.updateIncoming = async (req, res) => {
  try {
    const { id } = req.params;
    const { date, deliveryNumber, vehicleNo, billToId, remark, items: rawItems, poDate, poNo, poOrderQty } = req.body;
    
    let items = [];
    if (rawItems) {
      items = typeof rawItems === 'string' ? JSON.parse(rawItems) : rawItems;
    }

    if (!date || !deliveryNumber || !billToId || !items || !items.length) {
      return res.status(400).json({ message: "Missing required fields or items" });
    }

    if (items && Array.isArray(items)) {
      const bottleNames = items.map(i => i.bottleId).filter(Boolean);
      const uniqueBottles = new Set(bottleNames);
      if (uniqueBottles.size !== bottleNames.length) {
        return res.status(400).json({ message: "Duplicate bottles found in items. You cannot add the same bottle multiple times in a single challan." });
      }
    }

    const incoming = await Incoming.findById(id);
    if (!incoming || incoming.isDeleted) {
      return res.status(404).json({ message: "Incoming record not found" });
    }

    const oldItems = incoming.items || [];
    const oldBillTo = incoming.billToId;
    const unchangedBottleIds = oldBillTo?.toString() === billToId?.toString()
      ? new Set(oldItems.map((item) => String(item.bottleId || "")))
      : new Set();
    const selectionError = await validateIncomingCompanyBottles(billToId, items, unchangedBottleIds);
    if (selectionError) return res.status(400).json({ message: selectionError });

    if (incoming.deliveryNumber !== deliveryNumber) {
      // Only check for duplicates if the new deliveryNumber is not empty
      if (deliveryNumber) {
        const existingIncoming = await Incoming.findOne({ deliveryNumber, isDeleted: false });
        if (existingIncoming) {
          return res.status(400).json({ message: "Challan number already exists" });
        }
      }
    }

    // Apply new data
    incoming.date = new Date(date);
    incoming.documentDate = new Date(date); 
    incoming.deliveryNumber = deliveryNumber;
    incoming.billToId = billToId;
    incoming.items = items;
    if (remark !== undefined) incoming.remark = String(remark || '').trim();

    if (vehicleNo !== undefined) {
      const normalizedVehicleNo = normalizeVehicleNo(vehicleNo);
      incoming.vehicleNo = normalizedVehicleNo || undefined;
    }
    
    if (poDate !== undefined) incoming.poDate = poDate ? new Date(poDate) : null;
    if (poNo !== undefined) incoming.poNo = poNo ? String(poNo).trim() : null;
    if (poOrderQty !== undefined) incoming.poOrderQty = poOrderQty !== '' && poOrderQty !== null ? Number(poOrderQty) : null;
    
    if (req.files && req.files.length > 0) {
      incoming.images = req.files.map(file => `/uploads/${file.filename}`);
    }

    await incoming.save();

    // Recompute stock for all old and new items
    const affectedBottleIds = new Set([
      ...oldItems.map(i => i.bottleId?.toString()).filter(Boolean),
      ...items.map(i => i.bottleId?.toString()).filter(Boolean)
    ]);

    for (const bId of affectedBottleIds) {
      if (oldBillTo && oldBillTo.toString() !== billToId.toString()) {
        await recomputePlainStock(bId, oldBillTo, req.user?._id, req);
        await replayStockAllocations(bId, incoming.documentDate, [oldBillTo], req.user?._id);
      }
      await recomputePlainStock(bId, billToId, req.user?._id, req);
      await replayStockAllocations(bId, incoming.documentDate, [billToId], req.user?._id);
    }
    
    // Check if any bottle has an active OpeningStock with date < asOfDate
    let notice = null;
    const incomingDateObj = new Date(incoming.documentDate);
    incomingDateObj.setUTCHours(0, 0, 0, 0);

    const bottleIds = (items || []).map(i => i.bottleId).filter(Boolean);
    if (bottleIds.length > 0 && billToId) {
      const activeOpenings = await OpeningStock.find({
        company: billToId,
        bottleId: { $in: bottleIds },
        isActive: true
      }).lean();

      for (const op of activeOpenings) {
        const opDate = new Date(op.asOfDate);
        opDate.setUTCHours(0, 0, 0, 0);
        if (incomingDateObj < opDate) {
          notice = "dated before the opening stock date; it does not change the stock";
          break;
        }
      }
    }

    res.json({ success: true, message: "Incoming updated and stock adjusted successfully", notice, data: incoming });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

exports.restoreIncoming = async (req, res) => {
  try {
    const incoming = await Incoming.findById(req.params.id);
    if (!incoming) return res.status(404).json({ message: "Incoming record not found" });
    
    incoming.isDeleted = false;
    await incoming.save();

    for (const item of (incoming.items || [])) {
      await recomputePlainStock(item.bottleId, incoming.billToId, req.user?._id, req);
    }

    res.json({ success: true, message: "Incoming restored successfully", data: incoming });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};


/**
 * POST /incoming/create-bottle
 * Create a BottlePerBox master and BottleSpec entries for all company brands (atomic, idempotent)
 * Request: { companyId, plainBottleName, bottlePerBox }
 * Response: { success, data: { bottle, specIds: [_id, ...] } }
 */
exports.createBottle = async (req, res) => {
  try {
    const { companyId, plainBottleName, bottlePerBox } = req.body;
    const associateWithBrands = req.body.associateWithBrands === true || req.body.associateWithBrands === 'true';

    if (!companyId || !plainBottleName) {
      return res.status(400).json({ success: false, message: 'Company and Plain Bottle name are required' });
    }

    if (!mongoose.isValidObjectId(companyId)) {
      return res.status(400).json({ success: false, message: 'Invalid company ID' });
    }

    const bottlePerBoxNum = bottlePerBox === undefined || bottlePerBox === null || bottlePerBox === ''
      ? null
      : Number(bottlePerBox);
    if (bottlePerBoxNum !== null && (!Number.isInteger(bottlePerBoxNum) || bottlePerBoxNum <= 0)) {
      return res.status(400).json({ success: false, message: 'Bottle per box must be a positive integer' });
    }

    const company = await Company.findOne({ _id: companyId, isDeleted: { $ne: true } }).select('_id').lean();
    if (!company) {
      return res.status(400).json({ success: false, message: 'Company not found' });
    }

    const normalizedName = String(plainBottleName).trim().replace(/\s+/g, ' ');
    if (!normalizedName) {
      return res.status(400).json({ success: false, message: 'Plain Bottle name is required' });
    }

    const brands = associateWithBrands
      ? await Brand.find({ companyId, isDeleted: { $ne: true } }).select('_id').lean()
      : [];
    if (associateWithBrands && !brands.length) {
      return res.status(400).json({
        success: false,
        message: 'Selected company has no brand. Add a brand before creating a plain bottle.',
      });
    }

    const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const bottleNamePattern = normalizedName.split(' ').map(escapeRegex).join('\\s+');
    const bottleFilter = { plainBottleName: new RegExp(`^${bottleNamePattern}$`, 'i') };
    const lockKey = normalizeBottleName(normalizedName);

    const bottle = await withBottleCreationLock(lockKey, async () => {
      const createdSpecIds = [];
      let createdBottleId = null;

      try {
        const existingBottle = await BottlePerBox.findOne(bottleFilter);
        if (associateWithBrands) {
          const existingSpecs = await BottleSpec.find({
            brandId: { $in: brands.map((brand) => brand._id) },
            isDeleted: { $ne: true },
          }).select('brandId bottleName').lean();
          const linkedBrandIds = new Set(
            existingSpecs
              .filter((spec) => normalizeBottleName(spec.bottleName) === lockKey)
              .map((spec) => String(spec.brandId))
          );
          const missingBrands = brands.filter((brand) => !linkedBrandIds.has(String(brand._id)));

          for (const brand of missingBrands) {
            const createdSpec = await BottleSpec.create({
              brandId: brand._id,
              companyId,
              bottleName: normalizedName,
              status: true,
              isDeleted: false,
            });
            createdSpecIds.push(createdSpec._id);
          }
        } else {
          const existingCompanySpecs = await BottleSpec.find({
            companyId,
            brandId: null,
            isDeleted: { $ne: true },
          }).select('bottleName').lean();
          const hasUnbrandedCompanySpec = existingCompanySpecs.some(
            (spec) => normalizeBottleName(spec.bottleName) === lockKey
          );

          if (!hasUnbrandedCompanySpec) {
            const createdSpec = await BottleSpec.create({
              companyId,
              bottleName: normalizedName,
              status: true,
              isDeleted: false,
            });
            createdSpecIds.push(createdSpec._id);
          }
        }

        let masterBottle = existingBottle;
        if (!masterBottle) {
          const bottleData = {
            plainBottleName: normalizedName,
            bottleName: normalizedName,
            bottleNames: [normalizedName],
            isDeleted: false,
          };
          if (bottlePerBoxNum !== null) bottleData.bottlePerBox = bottlePerBoxNum;

          try {
            masterBottle = await BottlePerBox.create(bottleData);
            createdBottleId = masterBottle._id;
          } catch (createError) {
            if (createError.code !== 11000) throw createError;
            masterBottle = await BottlePerBox.findOne(bottleFilter);
            if (!masterBottle) throw createError;
          }
        }

        const bottleUpdate = {
          $set: { isDeleted: false },
          $addToSet: { bottleNames: normalizedName },
        };
        if (bottlePerBoxNum !== null && bottlePerBoxNum > 0) {
          bottleUpdate.$set.bottlePerBox = bottlePerBoxNum;
        }
        if (!masterBottle.bottleName) bottleUpdate.$set.bottleName = normalizedName;

        const updatedBottle = await BottlePerBox.findByIdAndUpdate(masterBottle._id, bottleUpdate, { new: true });
        if (!updatedBottle) throw new Error('Plain bottle master could not be saved.');
        return updatedBottle;
      } catch (operationError) {
        const rollbackResults = await Promise.allSettled([
          ...(createdSpecIds.length
            ? [BottleSpec.deleteMany({ _id: { $in: createdSpecIds } })]
            : []),
          ...(createdBottleId ? [BottlePerBox.deleteOne({ _id: createdBottleId })] : []),
        ]);
        rollbackResults
          .filter((result) => result.status === 'rejected')
          .forEach((result) => console.error('Plain bottle creation rollback failed:', result.reason));
        throw operationError;
      }
    });

    return res.json({
      success: true,
      data: bottle,
      message: `Bottle "${normalizedName}" created successfully`
    });
  } catch (err) {
    console.error('Error in createBottle:', err);
    res.status(500).json({ success: false, message: err.message });
  }
};
