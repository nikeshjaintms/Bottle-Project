const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../../Backend/.env") });

const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const Company = require("../models/Company");
const Brand = require("../models/Brand");
const BottlePerBox = require("../models/BottlePerBox");

async function investigateIssue() {
  try {
    console.log("\n=== Investigating GODFATHER/GODFATHER REVENGE Stock Issue ===\n");
    
    await mongoose.connect(process.env.MONGO_URI);
    console.log("✓ Connected to MongoDB:", process.env.MONGO_URI.split('/').pop());

    // Find or create test data
    let company = await Company.findOne({ name: "TPP" });
    if (!company) {
      company = await Company.create({ name: "TPP", isDeleted: false });
      console.log("✓ Created TPP company");
    }

    let brand = await Brand.findOne({ name: "BEARDO", companyId: company._id });
    if (!brand) {
      brand = await Brand.create({ name: "BEARDO", companyId: company._id, isDeleted: false });
      console.log("✓ Created BEARDO brand");
    }

    let bottle = await BottlePerBox.findOne({ plainBottleName: "20 ML SAAB" });
    if (!bottle) {
      bottle = await BottlePerBox.create({
        plainBottleName: "20 ML SAAB",
        bottleName: "20 ML SAAB",
        bottlePerBox: 100,
        isDeleted: false
      });
      console.log("✓ Created 20 ML SAAB bottle");
    }

    const planDate = new Date("2026-12-11");

    // Create Lacquer Plan with GODFATHER variant
    const lacquerGodfather = await LacquerPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      variantName: "GODFATHER",
      printingToBeDone: "GODFATHER",
      orderQty: 2000,
      coatingCompletedQty: 2000,
      coatedQtyInitial: 0,
      process: "LACQUER",
      isDeleted: false
    });
    console.log("\n✓ Created GODFATHER Lacquer Plan:", lacquerGodfather._id);

    // Create Lacquer Plan with GODFATHER REVENGE variant
    const lacquerRevenge = await LacquerPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      variantName: "GODFATHER REVENGE",
      printingToBeDone: "GODFATHER REVENGE",
      orderQty: 2000,
      coatingCompletedQty: 2000,
      coatedQtyInitial: 0,
      process: "LACQUER",
      isDeleted: false
    });
    console.log("✓ Created GODFATHER REVENGE Lacquer Plan:", lacquerRevenge._id);

    // Create Printing Plans linked to Lacquer Plans
    const printingGodfather = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      variantName: "GODFATHER",
      printingToBeDone: "GODFATHER",
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerGodfather._id,
      lacquerCoatingCompletedQty: 2000,
      orderQty: 2000,
      orderQtyInitial: 2000,
      producedQty: 0,
      producedQtyInitial: 0,
      isDeleted: false
    });
    console.log("✓ Created GODFATHER Printing Plan:", printingGodfather._id);

    const printingRevenge = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      variantName: "GODFATHER REVENGE",
      printingToBeDone: "GODFATHER REVENGE",
      printingVariant: "GODFATHER REVENGE",
      lacquerPlanId: lacquerRevenge._id,
      lacquerCoatingCompletedQty: 2000,
      orderQty: 2000,
      orderQtyInitial: 2000,
      producedQty: 0,
      producedQtyInitial: 0,
      isDeleted: false
    });
    console.log("✓ Created GODFATHER REVENGE Printing Plan:", printingRevenge._id);

    console.log("\n=== Fetching created plans ===\n");
    const ppGod = await PrintingPlan.findById(printingGodfather._id).lean();
    const ppRev = await PrintingPlan.findById(printingRevenge._id).lean();

    console.log("GODFATHER Printing Plan fields:");
    console.log(`  - printingToBeDone: "${ppGod.printingToBeDone}"`);
    console.log(`  - printingVariant: "${ppGod.printingVariant}"`);
    console.log(`  - variantName: "${ppGod.variantName}"`);
    console.log(`  - lacquerCoatingCompletedQty: ${ppGod.lacquerCoatingCompletedQty}`);

    console.log("\nGODFATHER REVENGE Printing Plan fields:");
    console.log(`  - printingToBeDone: "${ppRev.printingToBeDone}"`);
    console.log(`  - printingVariant: "${ppRev.printingVariant}"`);
    console.log(`  - variantName: "${ppRev.variantName}"`);
    console.log(`  - lacquerCoatingCompletedQty: ${ppRev.lacquerCoatingCompletedQty}`);

    console.log("\n=== Testing normalizeVariantName ===\n");
    const { normalizeVariantName } = require("../utils/lacquerGroupKey");
    
    const godNorm = normalizeVariantName(ppGod.printingToBeDone);
    const revNorm = normalizeVariantName(ppRev.printingToBeDone);
    
    console.log(`GODFATHER normalized: "${godNorm}"`);
    console.log(`GODFATHER REVENGE normalized: "${revNorm}"`);
    console.log(`Are they different? ${godNorm !== revNorm}`);

    console.log("\n=== Analyzing calculateCoatedStockLines ===\n");
    const { calculateCoatedStockLines } = require("../controllers/printingPlan.controller.js");
    
    const resultGod = await calculateCoatedStockLines(ppGod, ppGod._id);
    const resultRev = await calculateCoatedStockLines(ppRev, ppRev._id);

    console.log("GODFATHER stock result:");
    console.log(`  - available: ${resultGod.available}`);
    console.log(`  - lines count: ${resultGod.lines?.length || 0}`);
    if (resultGod.lines && resultGod.lines.length > 0) {
      resultGod.lines.forEach((line, idx) => {
        console.log(`    Line ${idx}: key="${line.key}", available=${line.available}, coatedQty=${line.coatedQty}`);
      });
    }

    console.log("\nGODFATHER REVENGE stock result:");
    console.log(`  - available: ${resultRev.available}`);
    console.log(`  - lines count: ${resultRev.lines?.length || 0}`);
    if (resultRev.lines && resultRev.lines.length > 0) {
      resultRev.lines.forEach((line, idx) => {
        console.log(`    Line ${idx}: key="${line.key}", available=${line.available}, coatedQty=${line.coatedQty}`);
      });
    }

    // Check Lacquer records
    console.log("\n=== Lacquer Plans in database ===\n");
    const allLacquerPlans = await LacquerPlan.find({
      companyId: company._id,
      coatingShade: "TR.RED"
    }).lean();
    console.log(`Found ${allLacquerPlans.length} Lacquer Plans with TR.RED shade:`);
    allLacquerPlans.forEach(lp => {
      const coatingComplete = require("../utils/lacquerPlanCalculations").getCoatingCompletedQty(lp);
      console.log(`  - Variant: "${lp.variantName || lp.printingToBeDone}", Coating Completed: ${coatingComplete}`);
    });

    await mongoose.connection.close();
    console.log("\n✓ Investigation complete\n");

  } catch (error) {
    console.error("Error:", error.message);
    console.error(error.stack);
    process.exit(1);
  }
}

investigateIssue();
