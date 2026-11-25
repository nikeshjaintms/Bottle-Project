const mongoose = require("mongoose");
const BottleGroup = require("../models/BottleGroup");
const BottlePerBox = require("../models/BottlePerBox");
const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const { resolveBottlePerBoxDoc } = require("../utils/stockRecompute");

// Helper to count blocking plan rows for a bottle
async function countBlockingPlanRowsForBottle(bottleDoc) {
  if (!bottleDoc) return 0;
  const bottleId = bottleDoc._id;
  const names = Array.from(new Set([
    bottleDoc.plainBottleName,
    bottleDoc.bottleName,
    ...(bottleDoc.bottleNames || [])
  ].filter(Boolean)));

  const nameRegexes = names.map(n => new RegExp("^" + String(n).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$", "i"));

  const matchCriteria = [
    { "stockAllocation.bottleId": bottleId },
    { "qtyEntries.stockAllocation.bottleId": bottleId }
  ];
  if (nameRegexes.length > 0) {
    matchCriteria.push({
      bottleName: { $in: nameRegexes },
      $or: [
        { "stockAllocation.0": { $exists: true } },
        { coatedQty: { $gt: 0 } },
        { coatingCompletedQty: { $gt: 0 } },
        { producedQty: { $gt: 0 } }
      ]
    });
  }

  const [lacquerCount, printingCount] = await Promise.all([
    LacquerPlan.countDocuments({
      isDeleted: false,
      $or: matchCriteria
    }),
    PrintingPlan.countDocuments({
      isDeleted: false,
      $or: matchCriteria
    })
  ]);

  return lacquerCount + printingCount;
}

/**
 * GET /api/bottle-groups
 * List with search and pagination
 */
exports.getBottleGroups = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.max(1, parseInt(req.query.limit) || 10);
    const search = (req.query.search || "").trim();

    const query = { isDeleted: false };
    if (search) {
      const searchRegex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      query.$or = [
        { name: searchRegex },
        { bottleNames: searchRegex }
      ];
    }

    const total = await BottleGroup.countDocuments(query);
    const groups = await BottleGroup.find(query)
      .populate("bottleIds", "plainBottleName bottleName bottlePerBox boxWeight")
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    res.status(200).json({
      success: true,
      data: groups,
      items: groups,
      total,
      totalPages: Math.ceil(total / limit) || 1,
      page,
      limit
    });
  } catch (error) {
    console.error("Error fetching bottle groups:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/bottle-groups/plain-bottles
 * Returns all canonical plain bottles from BottlePerBox with their bottlePerBox
 * and groupId (if already in an active group).
 */
exports.getPlainBottlesForGroup = async (req, res) => {
  try {
    const [bottles, activeGroups] = await Promise.all([
      BottlePerBox.find({ isDeleted: false })
        .select("plainBottleName bottleName bottlePerBox boxWeight")
        .sort({ plainBottleName: 1 })
        .lean(),
      BottleGroup.find({ isDeleted: false })
        .select("name bottleIds")
        .lean()
    ]);

    const bottleGroupMap = new Map();
    for (const g of activeGroups) {
      for (const bId of (g.bottleIds || [])) {
        bottleGroupMap.set(bId.toString(), { groupId: g._id, groupName: g.name || "Unnamed Group" });
      }
    }

    const result = bottles.map(b => {
      const assigned = bottleGroupMap.get(b._id.toString());
      return {
        _id: b._id,
        plainBottleName: b.plainBottleName || b.bottleName,
        bottleName: b.plainBottleName || b.bottleName,
        bottlePerBox: b.bottlePerBox ?? null,
        boxWeight: b.boxWeight ?? null,
        isInGroup: Boolean(assigned),
        groupId: assigned?.groupId || null,
        groupName: assigned?.groupName || null
      };
    });

    res.status(200).json({ success: true, data: result });
  } catch (error) {
    console.error("Error fetching plain bottles for group:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * GET /api/bottle-groups/:id
 */
exports.getBottleGroupById = async (req, res) => {
  try {
    const group = await BottleGroup.findOne({ _id: req.params.id, isDeleted: false })
      .populate("bottleIds", "plainBottleName bottleName bottlePerBox boxWeight")
      .lean();

    if (!group) {
      return res.status(404).json({ success: false, message: "Bottle group not found" });
    }

    res.status(200).json({ success: true, data: group });
  } catch (error) {
    console.error("Error fetching bottle group:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * POST /api/bottle-groups
 */
exports.createBottleGroup = async (req, res) => {
  try {
    const { name, bottleIds } = req.body;

    if (!Array.isArray(bottleIds) || bottleIds.length < 2) {
      return res.status(400).json({
        success: false,
        message: "A bottle group must contain at least 2 bottles."
      });
    }

    // Resolve canonical plain bottles
    const resolvedBottles = [];
    const seenIds = new Set();
    for (const bId of bottleIds) {
      const bp = await resolveBottlePerBoxDoc(bId);
      if (!bp || bp.isDeleted) {
        return res.status(400).json({
          success: false,
          message: `Invalid or deleted bottle: ${bId}`
        });
      }
      const bpIdStr = bp._id.toString();
      if (seenIds.has(bpIdStr)) {
        return res.status(400).json({
          success: false,
          message: `Duplicate bottle found in group: "${bp.plainBottleName || bp.bottleName}"`
        });
      }
      seenIds.add(bpIdStr);
      resolvedBottles.push(bp);
    }

    // Check if any bottle is already in an active group
    const canonicalIds = resolvedBottles.map(b => b._id);
    const conflictingGroup = await BottleGroup.findOne({
      isDeleted: false,
      bottleIds: { $in: canonicalIds }
    }).populate("bottleIds", "plainBottleName bottleName").lean();

    if (conflictingGroup) {
      const conflictBottle = resolvedBottles.find(b =>
        conflictingGroup.bottleIds.some(cb => cb._id.toString() === b._id.toString())
      );
      const bName = conflictBottle ? (conflictBottle.plainBottleName || conflictBottle.bottleName) : "A bottle";
      return res.status(400).json({
        success: false,
        message: `Bottle "${bName}" is already part of active group "${conflictingGroup.name || conflictingGroup._id}". A bottle can be in only one active group.`
      });
    }

    const bottleNames = resolvedBottles.map(b => b.plainBottleName || b.bottleName);

    const group = await BottleGroup.create({
      name: (name || "").trim(),
      bottleIds: canonicalIds,
      bottleNames,
      createdBy: req.user?._id,
      updatedBy: req.user?._id
    });

    const populated = await BottleGroup.findById(group._id)
      .populate("bottleIds", "plainBottleName bottleName bottlePerBox boxWeight")
      .lean();

    res.status(201).json({
      success: true,
      message: "Bottle group created successfully",
      data: populated
    });
  } catch (error) {
    console.error("Error creating bottle group:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * PUT /api/bottle-groups/:id
 */
exports.updateBottleGroup = async (req, res) => {
  try {
    const { name, bottleIds } = req.body;
    const group = await BottleGroup.findOne({ _id: req.params.id, isDeleted: false });

    if (!group) {
      return res.status(404).json({ success: false, message: "Bottle group not found" });
    }

    if (!Array.isArray(bottleIds) || bottleIds.length < 2) {
      return res.status(400).json({
        success: false,
        message: "A bottle group must contain at least 2 bottles."
      });
    }

    // Resolve new canonical plain bottles
    const resolvedBottles = [];
    const seenIds = new Set();
    for (const bId of bottleIds) {
      const bp = await resolveBottlePerBoxDoc(bId);
      if (!bp || bp.isDeleted) {
        return res.status(400).json({
          success: false,
          message: `Invalid or deleted bottle: ${bId}`
        });
      }
      const bpIdStr = bp._id.toString();
      if (seenIds.has(bpIdStr)) {
        return res.status(400).json({
          success: false,
          message: `Duplicate bottle found in group: "${bp.plainBottleName || bp.bottleName}"`
        });
      }
      seenIds.add(bpIdStr);
      resolvedBottles.push(bp);
    }

    const newCanonicalIds = resolvedBottles.map(b => b._id);
    const newIdStrings = new Set(newCanonicalIds.map(id => id.toString()));

    // Check removed bottles for blocking plan rows
    const oldBottleIds = (group.bottleIds || []).map(id => id.toString());
    for (const oldId of oldBottleIds) {
      if (!newIdStrings.has(oldId)) {
        const bp = await resolveBottlePerBoxDoc(oldId);
        const bName = bp ? (bp.plainBottleName || bp.bottleName) : oldId;
        const blockingCount = await countBlockingPlanRowsForBottle(bp);
        if (blockingCount > 0) {
          return res.status(400).json({
            success: false,
            message: `Cannot remove bottle "${bName}" because ${blockingCount} plan row(s) have allocations on it.`
          });
        }
      }
    }

    // Check if any added bottle is already in ANOTHER active group
    const conflictingGroup = await BottleGroup.findOne({
      _id: { $ne: group._id },
      isDeleted: false,
      bottleIds: { $in: newCanonicalIds }
    }).populate("bottleIds", "plainBottleName bottleName").lean();

    if (conflictingGroup) {
      const conflictBottle = resolvedBottles.find(b =>
        conflictingGroup.bottleIds.some(cb => cb._id.toString() === b._id.toString())
      );
      const bName = conflictBottle ? (conflictBottle.plainBottleName || conflictBottle.bottleName) : "A bottle";
      return res.status(400).json({
        success: false,
        message: `Bottle "${bName}" is already part of active group "${conflictingGroup.name || conflictingGroup._id}". A bottle can be in only one active group.`
      });
    }

    group.name = (name || "").trim();
    group.bottleIds = newCanonicalIds;
    group.bottleNames = resolvedBottles.map(b => b.plainBottleName || b.bottleName);
    group.updatedBy = req.user?._id;
    await group.save();

    const populated = await BottleGroup.findById(group._id)
      .populate("bottleIds", "plainBottleName bottleName bottlePerBox boxWeight")
      .lean();

    res.status(200).json({
      success: true,
      message: "Bottle group updated successfully",
      data: populated
    });
  } catch (error) {
    console.error("Error updating bottle group:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * DELETE /api/bottle-groups/:id
 */
exports.deleteBottleGroup = async (req, res) => {
  try {
    const group = await BottleGroup.findOne({ _id: req.params.id, isDeleted: false });

    if (!group) {
      return res.status(404).json({ success: false, message: "Bottle group not found" });
    }

    // Check all member bottles for blocking plan rows
    let totalBlocking = 0;
    const blockingDetails = [];
    for (const bId of (group.bottleIds || [])) {
      const bp = await resolveBottlePerBoxDoc(bId);
      if (bp) {
        const count = await countBlockingPlanRowsForBottle(bp);
        if (count > 0) {
          totalBlocking += count;
          blockingDetails.push(`"${bp.plainBottleName || bp.bottleName}" (${count} row${count > 1 ? "s" : ""})`);
        }
      }
    }

    if (totalBlocking > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete group because ${totalBlocking} plan row(s) have allocations on member bottles: ${blockingDetails.join(", ")}.`
      });
    }

    group.isDeleted = true;
    group.updatedBy = req.user?._id;
    await group.save();

    res.status(200).json({
      success: true,
      message: "Bottle group deleted successfully"
    });
  } catch (error) {
    console.error("Error deleting bottle group:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};
