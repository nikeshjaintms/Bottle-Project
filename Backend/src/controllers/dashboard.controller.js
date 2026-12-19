const Production = require("../models/Production");
const CoatingProduction = require("../models/CoatingProduction");
const Variant = require("../models/Variant");
const BottleSpec = require("../models/Bottlespecs");
const Brand = require("../models/Brand");
const Company = require("../models/Company");
const Formula = require("../models/Formula");
const SgLabel = require("../models/SgLabel");
const SgLabelTwoTemplate = require("../models/SgLabelTwoTemplate");
const RawMaterial = require("../models/RawMaterial");
const StockEntry = require("../models/StockEntry");
const { getOrLoadStock } = require("../utils/erpCache");

const NOT_DELETED = { isDeleted: { $ne: true } };

/**
 * Build a UTC date range filter on a Date field for date (YYYY-MM-DD), month (YYYY-MM), or year (YYYY).
 */
function buildDateRangeFilter(type, value) {
  if (!value) return null;
  if (type === "date" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const start = new Date(`${value}T00:00:00.000Z`);
    const end = new Date(`${value}T23:59:59.999Z`);
    return { $gte: start, $lte: end };
  }
  if (type === "month" && /^\d{4}-\d{2}$/.test(value)) {
    const [y, m] = value.split("-").map(Number);
    const start = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
    return { $gte: start, $lte: end };
  }
  if (type === "year" && /^\d{4}$/.test(value)) {
    const y = Number(value);
    const start = new Date(Date.UTC(y, 0, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(y, 11, 31, 23, 59, 59, 999));
    return { $gte: start, $lte: end };
  }
  return null;
}

/**
 * GET /api/dashboard/summary
 * Lightweight, cached, server-side aggregated summary for Dashboard.jsx.
 */
exports.getDashboardSummary = async (req, res) => {
  try {
    const today = (req.query.today || new Date().toISOString().slice(0, 10)).trim();
    const printingFilterType = req.query.printingFilterType || "date";
    const printingFilterValue = (req.query.printingFilterValue || today).trim();
    const coatingFilterType = req.query.coatingFilterType || "date";
    const coatingFilterValue = (req.query.coatingFilterValue || today).trim();
    const stockFilterType = req.query.stockFilterType || "date";
    const stockFilterValue = (req.query.stockFilterValue || today).trim();

    const roleId = req.user?.role?._id?.toString() || "none";
    const roleName = (req.user?.role?.name || "").toLowerCase();
    const isSuper = roleName === "superadmin" || roleName === "admin";
    const perms = Array.isArray(req.user?.role?.permissions) ? req.user.role.permissions : [];
    const canRead = (subject) =>
      isSuper || perms.some((p) => (p.action === "read" || p.action === "manage") && (p.subject === subject || p.subject === "all"));

    const allowPrinting = canRead("production");
    const allowCoating = canRead("coating_production");
    const allowFormula = canRead("formula");
    const allowStock = canRead("stock_entry");
    const allowSgLabel = canRead("sg_label");
    const allowSgLabelTwo = canRead("sg_label_two");

    if (!allowPrinting && !allowCoating && !allowFormula && !allowStock && !allowSgLabel && !allowSgLabelTwo) {
      return res.status(403).json({ success: false, message: "Access denied: no dashboard module permissions" });
    }

    const cacheKey = `dashboard:summary:${roleId}:${today}:${printingFilterType}:${printingFilterValue}:${coatingFilterType}:${coatingFilterValue}:${stockFilterType}:${stockFilterValue}`;

    const { value: data, cacheHit } = await getOrLoadStock(cacheKey, async () => {
      const todayRange = buildDateRangeFilter("date", today);
      const printingRange = buildDateRangeFilter(printingFilterType, printingFilterValue);
      const coatingRange = buildDateRangeFilter(coatingFilterType, coatingFilterValue);
      const stockRange = buildDateRangeFilter(stockFilterType, stockFilterValue);

      const [
        printingAgg,
        printingFilteredAgg,
        coatingAgg,
        coatingFilteredAgg,
        activeVariants,
        totalVariants,
        printingSpecsCount,
        coatingSpecsCount,
        brandsCount,
        companiesCount,
        formulaTotal,
        formulaActive,
        sgCustomCount,
        sgLinkedVariantIds,
        sgTwoTotal,
        sgTwoActive,
        rawMaterialsCount,
        stockEntriesAgg,
      ] = await Promise.all([
        // 1. Printing totals + today's totals
        Production.aggregate([
          { $match: NOT_DELETED },
          {
            $group: {
              _id: null,
              totalPrinted: { $sum: { $ifNull: ["$totalPrinted", 0] } },
              totalEntries: { $sum: 1 },
              todayPrinted: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $gte: ["$date", todayRange.$gte] },
                        { $lte: ["$date", todayRange.$lte] },
                      ],
                    },
                    { $ifNull: ["$totalPrinted", 0] },
                    0,
                  ],
                },
              },
              todayEntries: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $gte: ["$date", todayRange.$gte] },
                        { $lte: ["$date", todayRange.$lte] },
                      ],
                    },
                    1,
                    0,
                  ],
                },
              },
              todayBoxes: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $gte: ["$date", todayRange.$gte] },
                        { $lte: ["$date", todayRange.$lte] },
                      ],
                    },
                    { $ifNull: ["$totalBoxes", 0] },
                    0,
                  ],
                },
              },
              todayExtra: {
                $sum: {
                  $cond: [
                    {
                      $and: [
                        { $gte: ["$date", todayRange.$gte] },
                        { $lte: ["$date", todayRange.$lte] },
                      ],
                    },
                    { $ifNull: ["$remainingBottles", 0] },
                    0,
                  ],
                },
              },
            },
          },
        ]),

        // 2. Printing filtered
        Production.aggregate([
          {
            $match: {
              ...NOT_DELETED,
              ...(printingRange ? { date: printingRange } : {}),
            },
          },
          {
            $group: {
              _id: null,
              printed: { $sum: { $ifNull: ["$totalPrinted", 0] } },
              entries: { $sum: 1 },
              variantIds: { $addToSet: "$variantId" },
              specIds: { $addToSet: "$bottleSpecId" },
            },
          },
        ]),

        // 3. Coating totals
        CoatingProduction.aggregate([
          { $match: NOT_DELETED },
          {
            $group: {
              _id: null,
              totalCoated: {
                $sum: {
                  $cond: [
                    { $gt: [{ $ifNull: ["$totalBottleCoated", 0] }, 0] },
                    { $ifNull: ["$totalBottleCoated", 0] },
                    { $ifNull: ["$totalActualCoatedBottle", 0] },
                  ],
                },
              },
              totalActual: { $sum: { $ifNull: ["$actualQuantity", 0] } },
              totalRejection: { $sum: { $ifNull: ["$rejectionQuantity", 0] } },
              totalBoxes: {
                $sum: {
                  $cond: [
                    { $gt: [{ $ifNull: ["$bottlePerBox", 0] }, 0] },
                    {
                      $floor: {
                        $divide: [
                          { $ifNull: ["$actualQuantity", 0] },
                          "$bottlePerBox",
                        ],
                      },
                    },
                    0,
                  ],
                },
              },
              totalEntries: { $sum: 1 },
            },
          },
        ]),

        // 4. Coating filtered
        CoatingProduction.aggregate([
          {
            $match: {
              ...NOT_DELETED,
              ...(coatingRange ? { date: coatingRange } : {}),
            },
          },
          {
            $group: {
              _id: null,
              coated: {
                $sum: {
                  $cond: [
                    { $gt: [{ $ifNull: ["$totalBottleCoated", 0] }, 0] },
                    { $ifNull: ["$totalBottleCoated", 0] },
                    { $ifNull: ["$totalActualCoatedBottle", 0] },
                  ],
                },
              },
              actual: { $sum: { $ifNull: ["$actualQuantity", 0] } },
              rejection: { $sum: { $ifNull: ["$rejectionQuantity", 0] } },
              boxes: {
                $sum: {
                  $cond: [
                    { $gt: [{ $ifNull: ["$bottlePerBox", 0] }, 0] },
                    {
                      $floor: {
                        $divide: [
                          { $ifNull: ["$actualQuantity", 0] },
                          "$bottlePerBox",
                        ],
                      },
                    },
                    0,
                  ],
                },
              },
              entries: { $sum: 1 },
            },
          },
        ]),

        // 5-12. Master counts
        Variant.countDocuments({ ...NOT_DELETED, status: { $ne: false } }),
        Variant.countDocuments(NOT_DELETED),
        BottleSpec.countDocuments({ ...NOT_DELETED, coatingTypeId: null }),
        BottleSpec.countDocuments({ ...NOT_DELETED, coatingTypeId: { $ne: null } }),
        Brand.countDocuments(NOT_DELETED),
        Company.countDocuments(NOT_DELETED),
        Formula.countDocuments(NOT_DELETED),
        Formula.countDocuments({ ...NOT_DELETED, status: true }),

        // 13-14. SG Label counts
        SgLabel.countDocuments({ ...NOT_DELETED, isHiddenInSgLabel: { $ne: true } }),
        SgLabel.distinct("variantId", {
          ...NOT_DELETED,
          isHiddenInSgLabel: { $ne: true },
          variantId: { $ne: null },
        }),

        // 15-16. SG Label 2 Template counts
        SgLabelTwoTemplate.countDocuments(NOT_DELETED),
        SgLabelTwoTemplate.countDocuments({ ...NOT_DELETED, status: { $ne: false } }),

        // 17-18. Stock Entry summary
        RawMaterial.countDocuments(NOT_DELETED),
        StockEntry.aggregate([
          {
            $match: {
              ...NOT_DELETED,
              ...(stockRange ? { date: stockRange } : {}),
            },
          },
          {
            $lookup: {
              from: "rawmaterials",
              localField: "rawMaterialId",
              foreignField: "_id",
              as: "rm",
            },
          },
          {
            $unwind: { path: "$rm", preserveNullAndEmptyArrays: true },
          },
          {
            $group: {
              _id: {
                unit: { $toUpper: { $ifNull: ["$rm.unit", "KG"] } },
                type: "$type",
              },
              total: { $sum: { $ifNull: ["$quantity", 0] } },
            },
          },
        ]),
      ]);

      const sgAutoCount = await Variant.countDocuments({
        ...NOT_DELETED,
        isHiddenInSgLabel: { $ne: true },
        _id: { $nin: sgLinkedVariantIds },
      });

      const pRow = printingAgg[0] || {};
      const pfRow = printingFilteredAgg[0] || {};
      const cRow = coatingAgg[0] || {};
      const cfRow = coatingFilteredAgg[0] || {};

      const totalCoated = cRow.totalCoated || 0;
      const totalRejection = cRow.totalRejection || 0;
      const cfCoated = cfRow.coated || 0;
      const cfRejection = cfRow.rejection || 0;

      const inByUnit = {};
      const outByUnit = {};
      for (const row of stockEntriesAgg) {
        const u = row._id?.unit || "KG";
        const val = Number(row.total) || 0;
        if (val <= 0) continue;
        if (row._id?.type === "IN") inByUnit[u] = (inByUnit[u] || 0) + val;
        else if (row._id?.type === "OUT") outByUnit[u] = (outByUnit[u] || 0) + val;
      }

      return {
        metrics: {
          todayPrinted: pRow.todayPrinted || 0,
          todayEntries: pRow.todayEntries || 0,
          todayBoxes: pRow.todayBoxes || 0,
          todayExtra: pRow.todayExtra || 0,
          totalPrinted: pRow.totalPrinted || 0,
          totalEntries: pRow.totalEntries || 0,
          activeVariants,
          totalVariants,
          companiesCount,
          brandsCount,
          specsCount: printingSpecsCount,
        },
        printingFiltered: {
          printed: pfRow.printed || 0,
          entries: pfRow.entries || 0,
          variantsCount: (pfRow.variantIds || []).filter(Boolean).length,
          specsCount: (pfRow.specIds || []).filter(Boolean).length,
        },
        coatingTotals: {
          totalCoated,
          totalActual: cRow.totalActual || 0,
          totalRejection,
          totalBoxes: cRow.totalBoxes || 0,
          totalRejectionPercentage:
            totalCoated > 0 ? ((totalRejection / totalCoated) * 100).toFixed(2) : "0.00",
          totalEntries: cRow.totalEntries || 0,
          coatingSpecsCount,
        },
        coatingFiltered: {
          coated: cfCoated,
          actual: cfRow.actual || 0,
          rejection: cfRejection,
          boxes: cfRow.boxes || 0,
          entries: cfRow.entries || 0,
          rejectionPercentage:
            cfCoated > 0 ? ((cfRejection / cfCoated) * 100).toFixed(2) : "0.00",
        },
        formulaMetrics: {
          total: formulaTotal,
          active: formulaActive,
          inactive: formulaTotal - formulaActive,
        },
        sgLabelMetrics: {
          total: sgCustomCount + sgAutoCount,
          customCount: sgCustomCount,
          autoCount: sgAutoCount,
        },
        sgLabelTwoMetrics: {
          total: sgTwoTotal,
          active: sgTwoActive,
          inactive: sgTwoTotal - sgTwoActive,
        },
        stockMetrics: {
          materialsCount: rawMaterialsCount,
          inByUnit,
          outByUnit,
        },
      };
    });

    res.set("X-Dashboard-Cache", cacheHit ? "HIT" : "MISS");
    return res.json({ success: true, data });
  } catch (err) {
    console.error("Dashboard summary error:", err);
    return res.status(500).json({ success: false, message: "Failed to load dashboard summary" });
  }
};
