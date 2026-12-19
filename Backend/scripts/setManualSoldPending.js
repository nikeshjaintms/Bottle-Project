const mongoose = require("mongoose");
const PrintingPlan = require("../src/models/PrintingPlan");
const LacquerPlan = require("../src/models/LacquerPlan");
const Company = require("../src/models/Company");
const {
  attachChallanSoldAndPending,
  getActiveChallanItemsForPlans,
  classifyStoredSoldPendingPlans,
  hasManualSoldPendingFields
} = require("../src/utils/planChallanSync");
const { computePlanBottleBreakdowns } = require("../src/utils/stockRecompute");
const {
  getPlanReadyQty,
  splitManualQtyAcrossBottleLines
} = require("../src/utils/lacquerPlanCalculations");

let connectionUri = "";

function parseArgs(argv) {
  const options = {};
  const valueOptions = new Set(["--uri", "--db", "--module", "--id", "--sold", "--pending", "--ids"]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (["--apply", "--clear", "--force", "--all-from-stored", "--clear-all"].includes(arg)) {
      const optionName = arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      options[optionName] = true;
      continue;
    }
    if (!valueOptions.has(arg) || index + 1 >= argv.length) {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
    options[arg.slice(2)] = argv[index + 1];
    index += 1;
  }
  return options;
}

function normalizeSnapshot(snapshot) {
  return (Array.isArray(snapshot) ? snapshot : []).map(line => ({
    bottleId: (line.bottleId?._id || line.bottleId)?.toString() || null,
    bottleName: String(line.bottleName || ""),
    readyQty: Number(line.readyQty) || 0,
    splitQty: Number(line.splitQty) || 0
  }));
}

function sameSnapshot(left, right) {
  return JSON.stringify(normalizeSnapshot(left)) === JSON.stringify(normalizeSnapshot(right));
}

function createReadyLines(plan, breakdown, readyQty) {
  const lines = (breakdown?.bottleBreakdown || []).map(line => ({
    bottleId: line.bottleId || null,
    bottleName: line.bottleName || plan.bottleName || "",
    readyQty: Math.max(0, Number(line.qty) || 0)
  }));
  if (!lines.length) {
    lines.push({
      bottleId: plan.plainBottleId || plan.bottleId || null,
      bottleName: plan.plainBottleName || plan.plainBottle || plan.bottleName || "",
      readyQty: Math.max(0, Number(readyQty) || 0)
    });
  }

  const lineTotal = lines.reduce((sum, line) => sum + line.readyQty, 0);
  if (lineTotal !== readyQty) {
    const correction = readyQty - lineTotal;
    if (correction >= 0) {
      const shares = splitManualQtyAcrossBottleLines(correction, lines, plan);
      lines.forEach((line, index) => {
        line.readyQty += shares[index];
      });
    } else {
      let remaining = -correction;
      const primaryShares = splitManualQtyAcrossBottleLines(remaining, lines, plan);
      for (let index = 0; index < lines.length && remaining > 0; index += 1) {
        const preferred = Math.min(lines[index].readyQty, primaryShares[index]);
        lines[index].readyQty -= preferred;
        remaining -= preferred;
      }
      for (let index = 0; index < lines.length && remaining > 0; index += 1) {
        const removed = Math.min(lines[index].readyQty, remaining);
        lines[index].readyQty -= removed;
        remaining -= removed;
      }
      if (remaining > 0) throw new Error("Bottle ready quantities do not reconcile to the shared ready total.");
    }
  }
  return lines;
}

function printState(label, values) {
  console.log(label);
  console.log(JSON.stringify(values, null, 2));
}

async function buildManualValues(plan, planType, sold, pending) {
  const manualBaseReadyQty = getPlanReadyQty(plan, planType);
  if (!Number.isFinite(manualBaseReadyQty) || manualBaseReadyQty < 0) {
    throw new Error("Shared ready quantity is invalid for this plan.");
  }
  const [computed] = await computePlanBottleBreakdowns([plan], {
    quantitySelector: row => getPlanReadyQty(row, planType)
  });
  const baseLines = createReadyLines(plan, computed, manualBaseReadyQty);
  const normalizeBottleName = value => String(value || "").trim().toUpperCase().replace(/\s+/g, "");
  const manualBaseReadyBreakdown = baseLines.map(line => {
    const lineId = (line.bottleId?._id || line.bottleId)?.toString();
    const lineName = normalizeBottleName(line.bottleName);
    const split = (plan.bottleSplits || []).find(candidate => {
      const candidateId = (candidate.bottleId?._id || candidate.bottleId)?.toString();
      const candidateName = normalizeBottleName(candidate.bottleName);
      return (lineId && candidateId === lineId) || (lineName && candidateName === lineName);
    });
    return {
      bottleId: line.bottleId,
      bottleName: line.bottleName,
      readyQty: line.readyQty,
      splitQty: Number(split?.qty) || 0
    };
  });
  const manualSoldByLine = splitManualQtyAcrossBottleLines(sold, baseLines, plan);
  const manualPendingByLine = splitManualQtyAcrossBottleLines(pending, baseLines, plan);
  return {
    values: {
      manualSoldQty: sold,
      manualPendingQty: pending,
      manualBaseReadyQty,
      manualBaseReadyBreakdown
    },
    perLine: baseLines.map((line, index) => ({
      bottleId: line.bottleId,
      bottleName: line.bottleName,
      readyQtyAtSet: line.readyQty,
      manualSoldQty: manualSoldByLine[index],
      manualPendingQty: manualPendingByLine[index]
    }))
  };
}

function getModelForModule(module) {
  return module === "lacquer"
    ? { Model: LacquerPlan, planType: "LacquerPlan", module: "lacquer" }
    : { Model: PrintingPlan, planType: "PrintingPlan", module: "printing" };
}

function storedQuantity(value) {
  if (value === undefined || value === null || value === "") return { valid: true, value: 0 };
  const quantity = Number(value);
  return {
    valid: Number.isFinite(quantity) && Number.isInteger(quantity) && quantity >= 0,
    value: quantity
  };
}

function safeErrorMessage(error) {
  let message = String(error?.message || "Operation failed.");
  message = message.replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi, "[redacted URI]");
  if (connectionUri) message = message.split(connectionUri).join("[redacted URI]");
  return message;
}

function displayedQuantity(value) {
  if (value === undefined || value === null) return null;
  const quantity = Number(value);
  return Number.isFinite(quantity) ? quantity : null;
}

function getModuleRows(plan, module, companyName, readyQty, shownPlan, storedSold, storedPending, manualValues) {
  return {
    module,
    planId: plan._id.toString(),
    company: companyName || plan.companyName || plan.companyId?.toString() || "",
    bottle: plan.plainBottleName || plan.plainBottle || plan.bottleName || "",
    shade: plan.coatingShade || plan.colour || "",
    variant: plan.variantName || plan.printingVariant || plan.variantId?.toString() || "",
    storedSold: storedSold.value,
    storedPending: storedPending.value,
    readyNow: readyQty,
    displayedSoldNow: displayedQuantity(shownPlan.soldQty),
    displayedPendingNow: displayedQuantity(shownPlan.dispatchPendingQty),
    plannedSold: manualValues.values.manualSoldQty,
    plannedPending: manualValues.values.manualPendingQty
  };
}

async function runBulkFromStored(options) {
  const modules = options.module === "both" ? ["printing", "lacquer"] : [options.module];
  const hasIdsOption = Object.prototype.hasOwnProperty.call(options, "ids");
  const selectedIds = hasIdsOption
    ? [...new Set(String(options.ids || "").split(",").map(value => value.trim()).filter(Boolean))]
    : null;
  if (hasIdsOption && !selectedIds.length) {
    throw new Error("--ids must contain at least one plan ObjectId.");
  }
  if (selectedIds && selectedIds.some(id => !mongoose.Types.ObjectId.isValid(id))) {
    throw new Error("--ids must be a comma-separated list of valid plan ObjectIds.");
  }
  const idFilter = selectedIds
    ? { _id: { $in: selectedIds.map(id => new mongoose.Types.ObjectId(id)) } }
    : {};
  const summary = {
    scanned: 0,
    eligible: 0,
    skipped: {
      hasActiveChallans: 0,
      hasManualFields: 0,
      storedEmpty: 0,
      alreadyEqual: 0,
      deleted: 0,
      invalidStoredValues: 0
    },
    failures: 0,
    mismatches: 0
  };
  const eligibleRows = [];

  for (const module of modules) {
    const { Model, planType } = getModelForModule(module);
    const plans = await Model.collection.find(idFilter).toArray();
    summary.scanned += plans.length;
    const activePlans = plans.filter(plan => !plan.isDeleted);
    const companyIds = [...new Set(activePlans
      .map(plan => (plan.companyId?._id || plan.companyId)?.toString())
      .filter(id => id && mongoose.Types.ObjectId.isValid(id)))]
      .map(id => new mongoose.Types.ObjectId(id));
    let companies = [];
    try {
      companies = await Company.find({ _id: { $in: companyIds } }).select("_id name").lean();
    } catch (error) {
      summary.failures += 1;
      console.error(`Failed to resolve ${module} company names: ${safeErrorMessage(error)}`);
    }
    const companyNames = new Map(companies.map(company => [company._id.toString(), company.name]));
    const eligibility = await classifyStoredSoldPendingPlans(plans, planType);
    for (const [reason, count] of Object.entries(eligibility.skipped)) {
      summary.skipped[reason] += count;
    }

    for (const plan of plans) {
      const eligibilityResult = eligibility.byPlanId.get(plan._id.toString());
      if (!eligibilityResult || eligibilityResult.reason !== "eligible") {
        if (eligibilityResult?.reason === "invalidStoredValues") {
          console.error(`Skipped ${module} ${plan._id}: stored Sold/Pending must be non-negative whole numbers.`);
        }
        continue;
      }
      const storedSold = eligibilityResult.storedSold;
      const storedPending = eligibilityResult.storedPending;

      try {
        const [shownPlan] = await attachChallanSoldAndPending([{ ...plan }], planType);
        const readyQty = getPlanReadyQty(plan, planType);
        const manualValues = await buildManualValues(plan, planType, storedSold.value, storedPending.value);
        const row = getModuleRows(
          plan,
          module,
          companyNames.get((plan.companyId?._id || plan.companyId)?.toString()),
          readyQty,
          shownPlan,
          storedSold,
          storedPending,
          manualValues
        );
        if (
          row.displayedSoldNow === storedSold.value &&
          row.displayedPendingNow === storedPending.value
        ) {
          summary.skipped.alreadyEqual += 1;
          continue;
        }
        eligibleRows.push({
          Model,
          planType,
          plan,
          module,
          manualValues,
          row
        });
      } catch (error) {
        summary.failures += 1;
        console.error(`Failed to prepare ${module} ${plan._id}: ${safeErrorMessage(error)}`);
      }
    }
  }

  summary.eligible = eligibleRows.length;
  console.log("Bulk manual Sold/Pending preview:");
  console.table(eligibleRows.map(item => item.row));

  if (options.apply) {
    for (const item of eligibleRows) {
      const { Model, planType, plan, module, manualValues, row } = item;
      try {
        const currentActive = await getActiveChallanItemsForPlans([plan._id]);
        const currentStats = currentActive.byPlan.get(plan._id.toString()) || { pieces: 0 };
        if (currentStats.pieces > 0) {
          summary.skipped.hasActiveChallans += 1;
          console.error(`Skipped ${module} ${plan._id}: ${currentStats.pieces} active challan/dispatch pieces appeared before apply.`);
          continue;
        }

        const latestPlan = await Model.collection.findOne({ _id: plan._id });
        if (!latestPlan || latestPlan.isDeleted) {
          throw new Error("Plan was deleted or could not be reloaded before apply.");
        }
        if (hasManualSoldPendingFields(latestPlan)) {
          summary.skipped.hasManualFields += 1;
          console.error(`Skipped ${module} ${plan._id}: manual fields appeared before apply.`);
          continue;
        }
        const latestSold = storedQuantity(latestPlan.soldQty);
        const latestPending = storedQuantity(latestPlan.dispatchPendingQty);
        if (
          !latestSold.valid ||
          !latestPending.valid ||
          latestSold.value !== row.storedSold ||
          latestPending.value !== row.storedPending ||
          getPlanReadyQty(latestPlan, planType) !== row.readyNow
        ) {
          throw new Error("Stored counters or ready quantity changed after preview; plan was not updated.");
        }

        const result = await Model.collection.updateOne(
          {
            _id: plan._id,
            isDeleted: { $ne: true },
            manualSoldQty: { $in: [null] },
            manualPendingQty: { $in: [null] },
            manualBaseReadyQty: { $in: [null] },
            manualBaseReadyBreakdown: { $in: [null, []] },
            manualSource: { $in: [null] }
          },
          {
            $set: {
              ...manualValues.values,
              manualSource: "bulk-stored"
            }
          }
        );
        const matchedCount = result.matchedCount !== undefined ? result.matchedCount : result.n;
        if (matchedCount !== 1) throw new Error("Plan was not updated; it may have changed or been deleted.");

        const savedPlan = await Model.collection.findOne({ _id: plan._id });
        if (!savedPlan) throw new Error("Updated plan could not be reloaded.");
        const [shownAfter] = await attachChallanSoldAndPending([{ ...savedPlan }], planType);
        const shownSold = Number(shownAfter.soldQty) || 0;
        const shownPending = Number(shownAfter.dispatchPendingQty) || 0;
        const matches = shownSold === row.plannedSold && shownPending === row.plannedPending;
        if (!matches) summary.mismatches += 1;
        console.log(`${matches ? "Applied" : "MISMATCH"} ${module} ${plan._id}: shown ${shownSold}/${shownPending}, planned ${row.plannedSold}/${row.plannedPending}`);
      } catch (error) {
        summary.failures += 1;
        console.error(`Failed to apply ${module} ${plan._id}: ${safeErrorMessage(error)}`);
      }
    }
  }

  console.log("Summary:");
  console.log(JSON.stringify(summary, null, 2));
}

async function runClearAll(options) {
  const modules = options.module === "both" ? ["printing", "lacquer"] : [options.module];
  const summary = { marked: 0, cleared: 0, failures: 0 };
  for (const module of modules) {
    const { Model, planType } = getModelForModule(module);
    const plans = await Model.collection.find({ manualSource: "bulk-stored" }).toArray();
    summary.marked += plans.length;
    for (const plan of plans) {
      try {
        const [beforePlan] = await attachChallanSoldAndPending([{ ...plan }], planType);
        if (!options.apply) {
          console.log(`Would clear ${module} ${plan._id}: shown ${beforePlan.soldQty}/${beforePlan.dispatchPendingQty}`);
          continue;
        }
        const result = await Model.collection.updateOne(
          { _id: plan._id, manualSource: "bulk-stored" },
          {
            $unset: {
              manualSoldQty: "",
              manualPendingQty: "",
              manualBaseReadyQty: "",
              manualBaseReadyBreakdown: "",
              manualSource: ""
            }
          }
        );
        const matchedCount = result.matchedCount !== undefined ? result.matchedCount : result.n;
        if (matchedCount !== 1) throw new Error("Plan no longer has the bulk-stored marker.");
        const clearedPlan = await Model.collection.findOne({ _id: plan._id });
        if (!clearedPlan) throw new Error("Cleared plan could not be reloaded.");
        const [afterPlan] = await attachChallanSoldAndPending([{ ...clearedPlan }], planType);
        summary.cleared += 1;
        console.log(`Cleared ${module} ${plan._id}: shown ${afterPlan.soldQty}/${afterPlan.dispatchPendingQty} (was ${beforePlan.soldQty}/${beforePlan.dispatchPendingQty})`);
      } catch (error) {
        summary.failures += 1;
        console.error(`Failed to clear ${module} ${plan._id}: ${safeErrorMessage(error)}`);
      }
    }
  }
  console.log("Clear-all summary:");
  console.log(JSON.stringify(summary, null, 2));
}

async function runSingle(options) {
  const isClear = Boolean(options.clear);
  if (!mongoose.Types.ObjectId.isValid(options.id)) throw new Error("--id must be a valid plan ObjectId.");
  if (!isClear) {
    for (const key of ["sold", "pending"]) {
      const value = Number(options[key]);
      if (options[key] === undefined || !Number.isInteger(value) || value < 0) {
        throw new Error(`--${key} must be a non-negative integer.`);
      }
      options[key] = value;
    }
  }

  const { Model, planType } = getModelForModule(options.module);
  const plan = await Model.findById(options.id).lean();
  if (!plan || plan.isDeleted) throw new Error("Plan row was not found or is deleted.");

  const activeItems = await getActiveChallanItemsForPlans([plan._id]);
  const activeStats = activeItems.byPlan.get(plan._id.toString()) || { pieces: 0 };
  if (activeStats.pieces > 0 && !options.force) {
    throw new Error(`Plan has ${activeStats.pieces} active challan/dispatch pieces; pass --force to continue.`);
  }

  const [beforePlan] = await attachChallanSoldAndPending([{ ...plan }], planType);
  printState("Before:", {
    manualSoldQty: plan.manualSoldQty ?? null,
    manualPendingQty: plan.manualPendingQty ?? null,
    manualBaseReadyQty: plan.manualBaseReadyQty ?? null,
    shownSoldQty: beforePlan.soldQty,
    shownPendingQty: beforePlan.dispatchPendingQty,
    activeChallanPieces: activeStats.pieces
  });

  if (isClear) {
    const clearPlan = { ...plan };
    delete clearPlan.manualSoldQty;
    delete clearPlan.manualPendingQty;
    delete clearPlan.manualBaseReadyQty;
    delete clearPlan.manualBaseReadyBreakdown;
    delete clearPlan.manualSource;
    const [normalPlan] = await attachChallanSoldAndPending([clearPlan], planType);
    printState("After:", {
      manualFields: "cleared",
      shownSoldQty: normalPlan.soldQty,
      shownPendingQty: normalPlan.dispatchPendingQty,
      perLine: normalPlan.pendingBreakdown || []
    });
    if (options.apply) {
      await mongoose.connection.db.collection(Model.collection.name).updateOne(
        { _id: plan._id },
        {
          $unset: {
            manualSoldQty: "",
            manualPendingQty: "",
            manualBaseReadyQty: "",
            manualBaseReadyBreakdown: "",
            manualSource: ""
          }
        }
      );
      const savedPlan = await Model.findById(plan._id).lean();
      const [afterPlan] = await attachChallanSoldAndPending([savedPlan], planType);
      printState("Applied after:", {
        shownSoldQty: afterPlan.soldQty,
        shownPendingQty: afterPlan.dispatchPendingQty,
        perLine: afterPlan.pendingBreakdown || []
      });
    }
    return;
  }

  const manualValues = await buildManualValues(plan, planType, options.sold, options.pending);
  const afterValues = {
    ...manualValues.values,
    perLine: manualValues.perLine
  };
  printState("After:", afterValues);

  if (!options.apply) return;

  const sameValues =
    Number(plan.manualSoldQty) === options.sold &&
    Number(plan.manualPendingQty) === options.pending &&
    Number(plan.manualBaseReadyQty) === manualValues.values.manualBaseReadyQty &&
    sameSnapshot(plan.manualBaseReadyBreakdown, manualValues.values.manualBaseReadyBreakdown);
  if (!sameValues) {
    await Model.updateOne(
      { _id: plan._id },
      {
        $set: manualValues.values
      }
    );
  }

  const savedPlan = await Model.findById(plan._id).lean();
  const [afterPlan] = await attachChallanSoldAndPending([savedPlan], planType);
  printState(sameValues ? "Applied after (unchanged):" : "Applied after:", {
    shownSoldQty: afterPlan.soldQty,
    shownPendingQty: afterPlan.dispatchPendingQty,
    soldBreakdown: afterPlan.soldBreakdown || [],
    pendingBreakdown: afterPlan.pendingBreakdown || []
  });
}

async function setManualSoldPending() {
  const options = parseArgs(process.argv.slice(2));
  const uri = options.uri || process.env.MONGO_URI;
  const dbName = options.db || process.env.DB_NAME;
  const isBulk = Boolean(options.allFromStored);
  const isClearAll = Boolean(options.clearAll);
  const hasIdsOption = Object.prototype.hasOwnProperty.call(options, "ids");
  if (!uri || !dbName) throw new Error("Provide --uri and --db, or set MONGO_URI and DB_NAME.");
  connectionUri = uri;
  if (isBulk && isClearAll) throw new Error("--all-from-stored and --clear-all cannot be used together.");
  if (options.clear && (isBulk || isClearAll)) throw new Error("--clear cannot be combined with a bulk mode.");
  if (hasIdsOption && !isBulk) throw new Error("--ids can only be used with --all-from-stored.");
  if ((isBulk || isClearAll) && (options.id || options.sold !== undefined || options.pending !== undefined)) {
    throw new Error("Bulk modes do not accept --id, --sold, or --pending.");
  }
  if ((isBulk || isClearAll) && options.force) {
    throw new Error("--force is only available in single-plan mode.");
  }
  if (!["printing", "lacquer", "both"].includes(options.module) ||
    (!isBulk && !isClearAll && options.module === "both")) {
    throw new Error("Bulk modes require --module printing, lacquer, or both; single-plan mode requires printing or lacquer.");
  }
  if (!isBulk && !isClearAll && options.force && !options.id) {
    throw new Error("--force is only available in single-plan mode.");
  }
  if (!isBulk && !isClearAll && !mongoose.Types.ObjectId.isValid(options.id)) {
    throw new Error("--id must be a valid plan ObjectId.");
  }

  await mongoose.connect(uri, { dbName, serverSelectionTimeoutMS: 10000 });
  if (isClearAll) return runClearAll(options);
  if (isBulk) return runBulkFromStored(options);
  return runSingle(options);
}

setManualSoldPending()
  .catch(error => {
    const code = error?.code || error?.name || "Error";
    console.error(`setManualSoldPending failed (${code}): ${safeErrorMessage(error)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
  });
