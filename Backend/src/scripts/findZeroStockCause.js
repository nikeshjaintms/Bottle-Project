const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../../Backend/.env") });

const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const Company = require("../models/Company");
const Brand = require("../models/Brand");
const BottlePerBox = require("../models/BottlePerBox");

async function findZeroStockCause() {
  try {
    console.log("\n=== Finding Zero Stock Cause ===\n");
    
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

    // Test: Create Lacquer Plan WITHOUT coatingCompletedQty or coatedQty
    console.log("=== Test: Lacquer Plan with NO coating completed qty ===\n");
    
    const lacquerNoCoating = await LacquerPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",
      orderQty: 2000,
      // NO coatingCompletedQty or coatedQty!
      process: "LACQUER"
    });
    console.log("✓ Created Lacquer Plan");

    const printingNoCoding = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerNoCoating._id,
      lacquerCoatingCompletedQty: 0,  // This will be 0 if not set properly
      orderQty: 2000
    });
    console.log("✓ Created Printing Plan with lacquerCoatingCompletedQty=0");

    const { calculateCoatedStockLines } = require("../controllers/printingPlan.controller.js");
    const result = await calculateCoatedStockLines(printingNoCoding, printingNoCoding._id);
    console.log(`Result: available=${result.available} (ZERO!)`);
    console.log(`Lines: ${JSON.stringify(result.lines, null, 2)}`);

    // Test: Check what happens if we don't set lacquerCoatingCompletedQty
    console.log("\n=== Test 2: Printing Plan without lacquerCoatingCompletedQty set ===\n");
    
    const lacquerGood = await LacquerPlan.create({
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

    const printingNoLacquerCoatingCompletedQty = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER REVENGE",
      printingVariant: "GODFATHER REVENGE",
      lacquerPlanId: lacquerGood._id,
      // NOT setting lacquerCoatingCompletedQty at all
      orderQty: 2000
    });
    console.log("✓ Created Printing Plan without lacquerCoatingCompletedQty field");

    const result2 = await calculateCoatedStockLines(printingNoLacquerCoatingCompletedQty, printingNoLacquerCoatingCompletedQty._id);
    console.log(`Result: available=${result2.available}`);

    // Test 3: Check if variant name mismatch causes the issue
    console.log("\n=== Test 3: Variant name mismatch between Lacquer and Printing ===\n");
    
    const lacquerWrongVariant = await LacquerPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "WRONG_VARIANT",  // Different variant name
      orderQty: 2000,
      coatingCompletedQty: 2000,
      process: "LACQUER"
    });

    const printingRightVariant = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",  // Different from Lacquer
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerWrongVariant._id,  // But linked to wrong variant Lacquer
      lacquerCoatingCompletedQty: 2000,
      orderQty: 2000
    });
    console.log("✓ Created with variant mismatch (Lacquer=WRONG_VARIANT, Printing=GODFATHER)");

    const result3 = await calculateCoatedStockLines(printingRightVariant, printingRightVariant._id);
    console.log(`Result: available=${result3.available} (should be ZERO because variants don't match)`);

    await mongoose.connection.close();
    console.log("\n✓ Tests complete\n");

  } catch (error) {
    console.error("Error:", error.message);
    console.error(error.stack);
    process.exit(1);
  }
}

findZeroStockCause();
