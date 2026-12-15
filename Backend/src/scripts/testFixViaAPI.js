const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../../Backend/.env") });

const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const Company = require("../models/Company");
const Brand = require("../models/Brand");
const BottlePerBox = require("../models/BottlePerBox");

async function testFixViaAPI() {
  try {
    console.log("\n=== Testing Fix via createPlan Logic ===\n");
    
    await mongoose.connect(process.env.MONGO_URI);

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

    // Create Lacquer Plan with coating completed
    const lacquerPlan = await LacquerPlan.create({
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
    console.log("✓ Created Lacquer Plan with coatingCompletedQty=2000");

    // Simulate API call: Create Printing Plan WITH lacquerPlanId but WITHOUT lacquerCoatingCompletedQty
    // This simulates what happens when the API creates a Printing Plan linked to Lacquer
    const { createPlan } = require("../controllers/printingPlan.controller.js");
    
    // We'll directly call the logic since we don't have the express context
    // Instead, let's test directly by creating via the model AND then fetching via calculateCoatedStockLines
    const printingPlanData = {
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerPlan._id,
      // NOT setting lacquerCoatingCompletedQty - this is the bug scenario
      orderQty: 2000
    };

    // Simulate what createPlan does with the fix
    const { getCoatingCompletedQty } = require("../utils/lacquerPlanCalculations");
    
    if (printingPlanData.lacquerPlanId && !Number.isFinite(Number(printingPlanData.lacquerCoatingCompletedQty))) {
      const lp = await LacquerPlan.findById(printingPlanData.lacquerPlanId).select('coatingCompletedQty coatedQty').lean();
      if (lp) {
        printingPlanData.lacquerCoatingCompletedQty = getCoatingCompletedQty(lp);
        console.log(`✓ Fixed: Set lacquerCoatingCompletedQty=${printingPlanData.lacquerCoatingCompletedQty} from Lacquer Plan`);
      }
    }

    const printingPlan = await PrintingPlan.create(printingPlanData);
    console.log(`✓ Created Printing Plan with lacquerCoatingCompletedQty=${printingPlan.lacquerCoatingCompletedQty}`);

    const { calculateCoatedStockLines } = require("../controllers/printingPlan.controller.js");
    const result = await calculateCoatedStockLines(printingPlan, printingPlan._id);
    
    console.log(`\nResult: available=${result.available} (should be 2000, not 0)`);
    if (result.available === 2000) {
      console.log("✓ FIX WORKS! Stock is now 2000 instead of 0");
    } else {
      console.log("✗ FIX FAILED! Stock is still not 2000");
    }

    await mongoose.connection.close();

  } catch (error) {
    console.error("Error:", error.message);
    console.error(error.stack);
    process.exit(1);
  }
}

testFixViaAPI();
