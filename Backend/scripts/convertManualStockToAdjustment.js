const mongoose = require("mongoose");
const PrintingPlan = require("../src/models/PrintingPlan");
const printingPlanController = require("../src/controllers/printingPlan.controller");
let activeMongoUri = null;

const parseArguments = args => {
  const options = { apply: false, uri: process.env.MONGO_URI, dbName: process.env.DB_NAME };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--apply") {
      options.apply = true;
    } else if (argument === "--uri" && args[index + 1]) {
      options.uri = args[++index];
    } else if (argument === "--db" && args[index + 1]) {
      options.dbName = args[++index];
    } else if (argument === "--help") {
      options.help = true;
    } else {
      throw new Error("Unknown or incomplete command-line argument.");
    }
  }
  return options;
};

const hasManualStock = value =>
  value !== null &&
  value !== undefined &&
  String(value).trim() !== "" &&
  Number.isFinite(Number(value)) &&
  Number(value) >= 0;

const hasAdjustment = plan =>
  plan.stockAdjustmentQty !== null &&
  plan.stockAdjustmentQty !== undefined &&
  Number.isFinite(Number(plan.stockAdjustmentQty));

const formatNumber = value => Number(value).toLocaleString("en-US");

const printTable = rows => {
  const columns = [
    ["COMPANY", row => row.company],
    ["BOTTLE", row => row.bottle],
    ["SHADE", row => row.shade],
    ["VARIANT", row => row.variant],
    ["CURRENT DISPLAY", row => formatNumber(row.legacyDisplay)],
    ["LIVE CALCULATION", row => formatNumber(row.liveCalculation)],
    ["PLANNED ADJUSTMENT", row => formatNumber(row.stockAdjustmentQty)]
  ];
  const widths = columns.map(([title, value]) =>
    Math.max(title.length, ...rows.map(row => String(value(row)).length))
  );
  const printLine = values =>
    console.log(values.map((value, index) => String(value).padEnd(widths[index])).join(" | "));

  printLine(columns.map(([title]) => title));
  printLine(widths.map(width => "-".repeat(width)));
  rows.forEach(row => printLine(columns.map(([, value]) => value(row))));
};

const getCompanyName = plan => {
  const company = plan.companyId;
  return company && typeof company === "object" ? company.name || "" : "";
};

const getVariantName = plan =>
  String(plan.printingToBeDone || plan.printingVariant || plan.variantName || "").trim();

const run = async () => {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log("Usage: node Backend/scripts/convertManualStockToAdjustment.js [--apply] [--uri <Mongo URI>] [--db <database name>]");
    console.log("Defaults: MONGO_URI and DB_NAME environment variables; dry-run unless --apply is supplied.");
    return;
  }
  if (!options.uri || !options.dbName) {
    throw new Error("Provide MONGO_URI and DB_NAME environment variables or --uri and --db arguments.");
  }

  activeMongoUri = options.uri;
  await mongoose.connect(options.uri, { dbName: options.dbName });
  if (mongoose.connection.name !== options.dbName) {
    throw new Error("Connected database does not match the requested database name.");
  }

  const plans = await PrintingPlan.find({ isDeleted: { $ne: true } })
    .populate("companyId", "name")
    .lean();
  const skipReasons = {
    noImportedStock: 0,
    adjustmentAlreadySet: 0,
    plainShade: 0,
    changedBeforeUpdate: 0
  };
  const candidates = [];
  let converted = 0;
  let mismatches = 0;

  for (const plan of plans) {
    if (!hasManualStock(plan.importedStock)) {
      skipReasons.noImportedStock += 1;
      continue;
    }
    if (hasAdjustment(plan)) {
      skipReasons.adjustmentAlreadySet += 1;
      continue;
    }
    if (String(plan.coatingShade || "").trim().toUpperCase() === "PLAIN") {
      skipReasons.plainShade += 1;
      continue;
    }

    const values = await printingPlanController.getManualStockAdjustmentConversionValues(plan);
    if (values.legacyDisplay === null || !Number.isFinite(values.legacyDisplay) ||
        !Number.isFinite(values.liveCalculation) || !Number.isFinite(values.stockAdjustmentQty)) {
      throw new Error(`Stock calculation returned a non-numeric value for Printing row ${plan._id}.`);
    }
    candidates.push({
      plan,
      company: getCompanyName(plan),
      bottle: String(plan.plainBottle || plan.bottleName || ""),
      shade: String(plan.coatingShade || ""),
      variant: getVariantName(plan),
      ...values
    });
  }

  if (!options.apply) {
    printTable(candidates);
  } else {
    for (const candidate of candidates) {
      const updateResult = await PrintingPlan.updateOne(
        {
          _id: candidate.plan._id,
          isDeleted: { $ne: true },
          importedStock: candidate.plan.importedStock,
          $or: [
            { stockAdjustmentQty: null },
            { stockAdjustmentQty: { $exists: false } }
          ]
        },
        { $set: { stockAdjustmentQty: candidate.stockAdjustmentQty } }
      );
      if (updateResult.modifiedCount !== 1) {
        skipReasons.changedBeforeUpdate += 1;
        continue;
      }

      converted += 1;
      const updatedPlan = await PrintingPlan.findById(candidate.plan._id).lean();
      const verified = await printingPlanController.getManualStockAdjustmentConversionValues(updatedPlan);
      if (verified.displayedAfterConversion !== candidate.legacyDisplay) {
        mismatches += 1;
        console.error(
          `MISMATCH row=${candidate.plan._id} before=${candidate.legacyDisplay} after=${verified.displayedAfterConversion}`
        );
      }
    }
  }

  const skipped = Object.values(skipReasons).reduce((sum, count) => sum + count, 0);
  console.log(`Mode: ${options.apply ? "APPLY" : "DRY-RUN"}`);
  console.log(`Rows scanned: ${plans.length}`);
  console.log(`Eligible rows: ${candidates.length}`);
  console.log(`Rows converted: ${converted}`);
  console.log(`Rows skipped: ${skipped}`);
  Object.entries(skipReasons).forEach(([reason, count]) => {
    console.log(`  ${reason}: ${count}`);
  });
  console.log(`Mismatches: ${mismatches}`);

  if (options.apply && mismatches > 0) {
    process.exitCode = 2;
  }
};

run()
  .catch(error => {
    const message = String(error?.message || error);
    const redactedMessage = [activeMongoUri, process.env.MONGO_URI]
      .filter(Boolean)
      .reduce((current, uri) => current.split(uri).join("[redacted Mongo URI]"), message);
    console.error(redactedMessage);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
