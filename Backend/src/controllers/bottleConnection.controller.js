const mongoose = require("mongoose");
const BottleConnection = require("../models/BottleConnection");
const BottlePerBox = require("../models/BottlePerBox");
const { resolveBottlePerBoxDoc } = require("../utils/stockRecompute");
const { invalidateMasterCache } = require("../utils/erpCache");

/**
 * Helper to validate bottles array and ensure:
 * 1. Bottles resolve to canonical plain bottles
 * 2. Minimum 2 distinct canonical bottles
 * 3. No duplicate canonical bottles (different spellings resolving to same bottle)
 * 4. No bottle already linked in another active connection globally
 */
async function validateConnectionData(rawBottles, excludeConnectionId = null) {
  if (!Array.isArray(rawBottles) || rawBottles.length < 2) {
    return { error: "A connection must link at least 2 distinct plain bottles." };
  }

  const canonicalDocs = [];
  const canonicalIds = [];

  for (const b of rawBottles) {
    const bp = await resolveBottlePerBoxDoc(b);
    if (!bp) {
      return { error: `Bottle "${b}" could not be resolved to a valid plain bottle in master.` };
    }
    const idStr = bp._id.toString();
    if (canonicalIds.includes(idStr)) {
      return {
        error: `Duplicate canonical bottle "${bp.plainBottleName || bp.bottleName}". Two spellings of the same bottle cannot be linked as separate bottles.`
      };
    }
    canonicalIds.push(idStr);
    canonicalDocs.push(bp);
  }

  if (canonicalIds.length < 2) {
    return { error: "A connection must link at least 2 distinct plain bottles." };
  }

  // Conflict check: one bottle belongs to at most one active connection across the system
  const conflictQuery = {
    isDeleted: false,
    bottles: { $in: canonicalIds.map(id => new mongoose.Types.ObjectId(id)) }
  };
  if (excludeConnectionId) {
    conflictQuery._id = { $ne: excludeConnectionId };
  }

  const conflictingConnection = await BottleConnection.findOne(conflictQuery)
    .populate("bottles", "plainBottleName bottleName")
    .lean();

  if (conflictingConnection) {
    const conflictBottle = (conflictingConnection.bottles || []).find(b =>
      canonicalIds.includes(b._id.toString())
    );
    const bName = conflictBottle ? (conflictBottle.plainBottleName || conflictBottle.bottleName) : "One of the selected bottles";
    return {
      error: `Bottle "${bName}" is already linked in connection "${conflictingConnection.name || 'Unnamed'}".`
    };
  }

  return { canonicalIds, canonicalDocs };
}

// GET /api/bottle-connections
exports.getBottleConnections = async (req, res) => {
  try {
    const filter = { isDeleted: false };
    const parsedPage = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 10));
    const skip = (parsedPage - 1) * parsedLimit;
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";

    if (search) {
      const searchRegex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const matchingBottleIds = await BottlePerBox.find({
        isDeleted: { $ne: true },
        $or: [
          { plainBottleName: searchRegex },
          { bottleName: searchRegex },
          { bottleNames: searchRegex }
        ]
      }).distinct("_id");

      filter.$or = [
        { name: searchRegex },
        { bottles: { $in: matchingBottleIds } }
      ];
    }

    const [total, connections] = await Promise.all([
      BottleConnection.countDocuments(filter),
      BottleConnection.find(filter)
        .populate("bottles", "plainBottleName bottleName bottlePerBox boxWeight bottleNames")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parsedLimit)
        .lean()
    ]);

    res.status(200).json({
      success: true,
      data: connections,
      page: parsedPage,
      totalPages: Math.ceil(total / parsedLimit),
      total
    });
  } catch (error) {
    console.error("Error fetching bottle connections:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/bottle-connections/:id
exports.getBottleConnectionById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid connection ID." });
    }

    const connection = await BottleConnection.findOne({ _id: id, isDeleted: false })
      .populate("bottles", "plainBottleName bottleName bottlePerBox boxWeight bottleNames")
      .lean();

    if (!connection) {
      return res.status(404).json({ success: false, message: "Connection not found." });
    }

    res.status(200).json({
      success: true,
      data: connection
    });
  } catch (error) {
    console.error("Error fetching bottle connection:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /api/bottle-connections
exports.createBottleConnection = async (req, res) => {
  try {
    const { name, bottles } = req.body;
    const validation = await validateConnectionData(bottles);
    if (validation.error) {
      return res.status(400).json({ success: false, message: validation.error });
    }

    const connection = await BottleConnection.create({
      name: (name || "").trim(),
      bottles: validation.canonicalIds,
      createdBy: req.user?._id || null,
      updatedBy: req.user?._id || null
    });

    const populated = await BottleConnection.findById(connection._id)
      .populate("bottles", "plainBottleName bottleName bottlePerBox boxWeight bottleNames")
      .lean();
    invalidateMasterCache("summary_bottle_master_v1");

    res.status(201).json({
      success: true,
      data: populated,
      message: "Bottle connection created successfully."
    });
  } catch (error) {
    console.error("Error creating bottle connection:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /api/bottle-connections/:id
exports.updateBottleConnection = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid connection ID." });
    }

    const existing = await BottleConnection.findOne({ _id: id, isDeleted: false });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Connection not found." });
    }

    const { name, bottles } = req.body;
    const validation = await validateConnectionData(bottles, existing._id);
    if (validation.error) {
      return res.status(400).json({ success: false, message: validation.error });
    }

    if (name !== undefined) existing.name = (name || "").trim();
    existing.bottles = validation.canonicalIds;
    existing.updatedBy = req.user?._id || null;

    await existing.save();
    invalidateMasterCache("summary_bottle_master_v1");

    const populated = await BottleConnection.findById(existing._id)
      .populate("bottles", "plainBottleName bottleName bottlePerBox boxWeight bottleNames")
      .lean();

    res.status(200).json({
      success: true,
      data: populated,
      message: "Bottle connection updated successfully."
    });
  } catch (error) {
    console.error("Error updating bottle connection:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// DELETE /api/bottle-connections/:id
exports.deleteBottleConnection = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid connection ID." });
    }

    const existing = await BottleConnection.findOne({ _id: id, isDeleted: false });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Connection not found." });
    }

    existing.isDeleted = true;
    existing.deletedAt = new Date();
    existing.deletedBy = req.user?._id || null;
    await existing.save();
    invalidateMasterCache("summary_bottle_master_v1");

    res.status(200).json({
      success: true,
      message: "Bottle connection deleted successfully."
    });
  } catch (error) {
    console.error("Error deleting bottle connection:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/bottle-connections/plain-bottles
exports.getPlainBottles = async (req, res) => {
  try {
    // Active connections globally
    const connections = await BottleConnection.find({
      isDeleted: false
    }).lean();

    const linkedBottleMap = new Map(); // bottleId -> connectionName
    for (const conn of connections) {
      for (const bId of (conn.bottles || [])) {
        linkedBottleMap.set(bId.toString(), conn.name || "Connected");
      }
    }

    // All active plain bottles from master
    const bottles = await BottlePerBox.find({ isDeleted: false })
      .select("plainBottleName bottleName bottlePerBox boxWeight bottleNames")
      .sort({ plainBottleName: 1 })
      .lean();

    const results = bottles.map(b => {
      const bId = b._id.toString();
      return {
        _id: b._id,
        plainBottleName: b.plainBottleName || b.bottleName,
        bottleName: b.bottleName || b.plainBottleName,
        bottlePerBox: b.bottlePerBox,
        isLinked: linkedBottleMap.has(bId),
        connectionName: linkedBottleMap.get(bId) || null
      };
    });

    res.status(200).json({
      success: true,
      data: results
    });
  } catch (error) {
    console.error("Error fetching plain bottles:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Alias for backwards compatibility
exports.getCompanyPlainBottles = exports.getPlainBottles;
