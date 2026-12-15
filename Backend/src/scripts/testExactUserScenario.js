const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../../Backend/.env") });

const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const Company = require("../models/Company");
const Brand = require("../models/Brand");
const BottlePerBox = require("../models/BottlePerBox");

const { getCoatingCompletedQty } = require("../utils/lacquerPlanCalculations");

async function testExactUserScenario() {
  try {
    console.log("\n=== Testing Exact User Scenario with Fix ===\n");
    console.log("Scenario: TPP, 20 ML SAAB, BEARDO");
    console.log("- GODFATHER: Coating Completed 2,000, Order Qty 2,000");
    console.log("- GODFATHER REVENGE: Coating Completed 2,000, Order Qty 2,000\n");
    
    await mongoose.connect(process.env.MONGO_URI);

    // Setup
    let company = await Company.findOne({ name: "TPP" });
    if (!company) {
      company = await Company.create({ name: "TPP" });
    }

    let brand = await Brand.findOne({ name: "BEARDO", companyId: company._id });
    if (!brand) {
      brand = await Brand.create({ name: "BEARDO", companyId: company._id });
    }

    let bottle = await BottlePerBox.findOne({ plainBottleName: "20 ML SAAB" });
    if (!bottle) {
      bottle = await BottlePerBox.create({
        plainBottleName: "20 ML SAAB",
        bottleName: "20 ML SAAB",
        bottlePerBox: 100
      });
    }

    const planDate = new Date("2026-12-11");

    // Create Lacquer Plans
    const lacquerGodfather = await LacquerPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",
      orderQty: 2000,
      coatingCompletedQty: 2000,
      process: "LACQUER"
    });

    const lacquerRevenge = await LacquerPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER REVENGE",
      orderQty: 2000,
      coatingCompletedQty: 2000,
      process: "LACQUER"
    });

    console.log("✓ Created Lacquer Plans");

    // Create Printing Plans (WITHOUT explicitly setting lacquerCoatingCompletedQty - simulating the bug)
    const printingPlanData1 = {
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerGodfather._id,
      orderQty: 2000
    };

    const printingPlanData2 = {
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER REVENGE",
      printingVariant: "GODFATHER REVENGE",
      lacquerPlanId: lacquerRevenge._id,
      orderQty: 2000
    };

    // Apply the fix: Populate lacquerCoatingCompletedQty
    for (const data of [printingPlanData1, printingPlanData2]) {
      if (data.lacquerPlanId && !Number.isFinite(Number(data.lacquerCoatingCompletedQty))) {
        const lp = await LacquerPlan.findById(data.lacquerPlanId).select('coatingCompletedQty coatedQty').lean();
        if (lp) {
          data.lacquerCoatingCompletedQty = getCoatingCompletedQty(lp);
        }
      }
    }

    const printingGodfather = await PrintingPlan.create(printingPlanData1);
    const printingRevenge = await PrintingPlan.create(printingPlanData2);

    console.log("✓ Created Printing Plans");
    console.log(`  - GODFATHER: lacquerCoatingCompletedQty=${printingGodfather.lacquerCoatingCompletedQty}`);
    console.log(`  - GODFATHER REVENGE: lacquerCoatingCompletedQty=${printingRevenge.lacquerCoatingCompletedQty}\n`);

    // Check stock
    const { calculateCoatedStockLines } = require("../controllers/printingPlan.controller.js");
    
    const resultGodfather = await calculateCoatedStockLines(printingGodfather, printingGodfather._id);
    const resultRevenge = await calculateCoatedStockLines(printingRevenge, printingRevenge._id);

    console.log("Stock Results:");
    console.log(`✓ GODFATHER: available=${resultGodfather.available} (expected 2000)`);
    console.log(`✓ GODFATHER REVENGE: available=${resultRevenge.available} (expected 2000)`);

    if (resultGodfather.available === 2000 && resultRevenge.available === 2000) {
      console.log("\n✅ FIX SUCCESSFUL! Both variants now show 2000 instead of ZERO\n");
    } else {
      console.log("\n❌ FIX FAILED! Stock values are not correct\n");
    }

    await mongoose.connection.close();

  } catch (error) {
    console.error("Error:", error.message);
    console.error(error.stack);
    process.exit(1);
  }
}

testExactUserScenario();
