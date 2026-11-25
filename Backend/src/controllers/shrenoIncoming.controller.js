require('../models/ItemType');
const ShrenoIncoming = require('../models/ShrenoIncoming');

exports.createShrenoIncoming = async (req, res) => {
  try {
    const existing = await ShrenoIncoming.findOne({ challanNo: req.body.challanNo, isDeleted: false });
    if (existing) {
      return res.status(400).json({ success: false, message: 'Challan Number already exists' });
    }

    let createData = { ...req.body };
    if (createData.items && typeof createData.items === 'string') {
        createData.items = JSON.parse(createData.items);
    }



    let images = [];
    if (req.files && req.files.length > 0) {
      images = req.files.map(file => `/uploads/incoming/${file.filename}`);
    }

    const shrenoIncoming = new ShrenoIncoming({
      ...createData,
      images: images
    });
    await shrenoIncoming.save();
    res.status(201).json({ success: true, data: shrenoIncoming });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getShrenoIncomings = async (req, res) => {
  try {
    const { page = 1, limit = 10, search = '', bottleId, bottleName, fromDate, toDate, financialYear } = req.query;
    const { getConnectedBottleInfo, itemMatchesConnectedBottles } = require('../utils/connectedBottlesHelper');
    const {
      getFinancialYearRange,
      getCurrentFinancialYear,
      getAvailableFinancialYears,
      computeShrenoOldStockForBottles,
      parseFinancialYearParam
    } = require('../utils/financialYear');

    const fyParsed = parseFinancialYearParam(financialYear);
    if (!fyParsed.isValid) {
      return res.status(400).json({ success: false, message: fyParsed.message });
    }

    const fyRange = fyParsed.fyRange;
    const activeFY = fyParsed.activeFY;

    const andClauses = [{ isDeleted: false }];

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
      andClauses.push({ date: dateCondition });
    }

    let connectedInfo = null;
    const targetBottle = bottleId || bottleName;
    if (targetBottle && targetBottle !== 'all') {
      connectedInfo = await getConnectedBottleInfo(null, targetBottle);
      if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
        andClauses.push({ "items.plainBottle": { $in: connectedInfo.bottleIds } });
      }
    }

    if (search) {
      const searchOr = [{ challanNo: { $regex: search, $options: 'i' } }];
      const BottlePerBox = require('../models/BottlePerBox');
      const matchingBottles = await BottlePerBox.find({
        $or: [
          { plainBottleName: { $regex: search, $options: 'i' } },
          { bottleName: { $regex: search, $options: 'i' } }
        ],
        isDeleted: { $ne: true }
      }).select('_id').lean();

      if (matchingBottles.length > 0) {
        for (const mb of matchingBottles) {
          const searchConnected = await getConnectedBottleInfo(null, mb._id);
          if (searchConnected && searchConnected.bottleIds && searchConnected.bottleIds.length > 0) {
            searchOr.push({ "items.plainBottle": { $in: searchConnected.bottleIds } });
          }
        }
      }
      andClauses.push({ $or: searchOr });
    }

    const query = andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
    const total = await ShrenoIncoming.countDocuments(query);
    const parsedPage = parseInt(page) || 1;
    const parsedLimit = parseInt(limit) || 10;
    const skip = (parsedPage - 1) * parsedLimit;

    // OLD STOCK Row Calculation (Page 1 only, no search, FY active, fromDate <= FY start)
    let oldStockRows = [];
    const isSearchActive = Boolean(search && search.trim());
    const isFromAfterFyStart = fromDate && fyRange && new Date(fromDate).getTime() > fyRange.utcStartDate.getTime();
    const showOldStock = parsedPage === 1 && !isSearchActive && fyRange && !isFromAfterFyStart;

    if (showOldStock) {
      let targetBottles = [];
      if (targetBottle && targetBottle !== 'all') {
        if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
          targetBottles = connectedInfo.bottleIds;
        } else {
          targetBottles = [targetBottle];
        }
      }
      const oldStockResults = await computeShrenoOldStockForBottles(targetBottles, fyRange.prevClosingDate);
      oldStockRows = oldStockResults.map(r => ({
        _id: `old-stock-${r.bottleId}`,
        isOldStock: true,
        srNo: "—",
        date: fyRange.utcStartDate,
        displayDate: fyRange.displayDate,
        challanNo: "—",
        poNo: "—",
        bottleName: r.bottleName,
        bottleId: r.bottleId,
        oldStock: r.oldStock,
        totalQty: r.oldStock,
        isNegative: r.oldStock < 0,
        items: [{
          plainBottle: { _id: r.bottleId, bottleName: r.bottleName, plainBottleName: r.bottleName },
          quantity: r.oldStock,
          configuration: "—"
        }]
      }));
    }

    const availableFYs = await getAvailableFinancialYears();

    const oldStockQuery = {
      ...query,
      $or: [
        { challanNo: /^\s*old\s*stock\s*$/i },
        { deliveryNumber: /^\s*old\s*stock\s*$/i },
        { isOpeningBalance: true },
        { isOldStock: true }
      ]
    };

    const regularQuery = {
      ...query,
      challanNo: { $not: /^\s*old\s*stock\s*$/i },
      deliveryNumber: { $not: /^\s*old\s*stock\s*$/i },
      isOpeningBalance: { $ne: true },
      isOldStock: { $ne: true }
    };

    // if pagination=false
    if (req.query.pagination === 'false') {
      const oldStockDocs = await ShrenoIncoming.find(oldStockQuery)
        .populate('items.plainBottle')
        .populate('items.itemType')
        .lean();

      const regularDocs = await ShrenoIncoming.find(regularQuery)
        .populate('items.plainBottle')
        .populate('items.itemType')
        .sort({ createdAt: -1 })
        .lean();

      const incomings = [...oldStockDocs, ...regularDocs];

      if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
        incomings.forEach(inc => {
          if (inc.items && Array.isArray(inc.items)) {
            inc.items = inc.items.filter(item => itemMatchesConnectedBottles(item, connectedInfo));
          }
        });
      }

      return res.status(200).json({
        success: true,
        data: incomings,
        oldStockRows,
        total,
        financialYear: activeFY,
        availableFinancialYears: availableFYs
      });
    }

    const oldStockCount = await ShrenoIncoming.countDocuments(oldStockQuery);
    let incomings = [];

    if (parsedPage === 1) {
      const oldStockDocs = await ShrenoIncoming.find(oldStockQuery)
        .populate('items.plainBottle')
        .populate('items.itemType')
        .lean();

      const remainingLimit = Math.max(0, parsedLimit - oldStockDocs.length);
      const regularDocs = remainingLimit > 0
        ? await ShrenoIncoming.find(regularQuery)
            .populate('items.plainBottle')
            .populate('items.itemType')
            .sort({ createdAt: -1 })
            .limit(remainingLimit)
            .lean()
        : [];

      incomings = [...oldStockDocs, ...regularDocs];
    } else {
      const regularSkip = Math.max(0, skip - oldStockCount);
      incomings = await ShrenoIncoming.find(regularQuery)
        .populate('items.plainBottle')
        .populate('items.itemType')
        .sort({ createdAt: -1 })
        .skip(regularSkip)
        .limit(parsedLimit)
        .lean();
    }

    if (connectedInfo && connectedInfo.bottleIds && connectedInfo.bottleIds.length > 0) {
      incomings.forEach(inc => {
        if (inc.items && Array.isArray(inc.items)) {
          inc.items = inc.items.filter(item => itemMatchesConnectedBottles(item, connectedInfo));
        }
      });
    }

    res.status(200).json({
      success: true,
      data: incomings,
      oldStockRows,
      total,
      totalPages: Math.ceil(total / parsedLimit),
      page: parsedPage,
      financialYear: activeFY,
      availableFinancialYears: availableFYs
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getShrenoIncomingById = async (req, res) => {
  try {
    const shrenoIncoming = await ShrenoIncoming.findById(req.params.id)
      .populate('items.plainBottle')
      .populate('items.itemType');
    
    if (!shrenoIncoming || shrenoIncoming.isDeleted) {
      return res.status(404).json({ success: false, message: 'Shreno Incoming not found' });
    }
    res.status(200).json({ success: true, data: shrenoIncoming });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.updateShrenoIncoming = async (req, res) => {
  try {
    if (req.body.challanNo) {
      const existing = await ShrenoIncoming.findOne({ challanNo: req.body.challanNo, _id: { $ne: req.params.id }, isDeleted: false });
      if (existing) {
        return res.status(400).json({ success: false, message: 'Challan Number already exists' });
      }
    }

    let updateData = { ...req.body };
    if (updateData.items && typeof updateData.items === 'string') {
        updateData.items = JSON.parse(updateData.items);
    }



    if (req.files && req.files.length > 0) {
      updateData.images = req.files.map(file => `/uploads/incoming/${file.filename}`);
    }

    const existingShreno = await ShrenoIncoming.findById(req.params.id);
    if (existingShreno && existingShreno.isImported) {
      updateData.isImported = true;
    }
    const shrenoIncoming = await ShrenoIncoming.findByIdAndUpdate(
      req.params.id,
      updateData,
      { returnDocument: 'after', runValidators: true }
    ).populate('items.plainBottle').populate('items.itemType');

    if (!shrenoIncoming) {
      return res.status(404).json({ success: false, message: 'Shreno Incoming not found' });
    }
    res.status(200).json({ success: true, data: shrenoIncoming });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.deleteShrenoIncoming = async (req, res) => {
  try {
    const shrenoIncoming = await ShrenoIncoming.findByIdAndUpdate(
      req.params.id,
      { isDeleted: true },
      { returnDocument: 'after' }
    );
    if (!shrenoIncoming) {
      return res.status(404).json({ success: false, message: 'Shreno Incoming not found' });
    }
    res.status(200).json({ success: true, message: 'Shreno Incoming deleted successfully' });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

exports.getFinancialYears = async (req, res) => {
  try {
    const { getFinancialYearsForModule } = require('../utils/financialYear');
    const data = await getFinancialYearsForModule('shreno-incoming');
    res.json(data);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};
