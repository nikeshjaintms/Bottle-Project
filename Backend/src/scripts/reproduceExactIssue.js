const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../../Backend/.env") });

const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const Company = require("../models/Company");
const Brand = require("../models/Brand");
const BottlePerBox = require("../models/BottlePerBox");

async function reproduceExactIssue() {
  try {
    console.log("\n=== Reproducing Exact Zero Stock Issue ===\n");
    
    await mongoose.connect(process.env.MONGO_URI);
    console.log("✓ Connected to MongoDB");

    // Find or create test data exactly as user described
    let company = await Company.findOne({ name: "TPP" });
    if (!company) {
      company = await Company.create({ name: "TPP" });
      console.log("✓ Created TPP company");
    }

    let brand = await Brand.findOne({ name: "BEARDO", companyId: company._id });
    if (!brand) {
      brand = await Brand.create({ name: "BEARDO", companyId: company._id });
      console.log("✓ Created BEARDO brand");
    }

    let bottle = await BottlePerBox.findOne({ plainBottleName: "20 ML SAAB" });
    if (!bottle) {
      bottle = await BottlePerBox.create({
        plainBottleName: "20 ML SAAB",
        bottleName: "20 ML SAAB",
        bottlePerBox: 100
      });
      console.log("✓ Created 20 ML SAAB bottle");
    }

    const planDate = new Date("2026-12-11");

    // Test 1: Lacquer Plans WITHOUT printingToBeDone (maybe that's the issue)
    console.log("\n=== Test 1: Lacquer Plans without explicit variant names ===\n");
    
    const lacquerGodfather1 = await LacquerPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      // NO printingToBeDone, variantName fields
      orderQty: 2000,
      coatingCompletedQty: 2000,
      process: "LACQUER"
    });
    console.log("✓ Created Lacquer without variant name");

    const printingGodfather1 = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerGodfather1._id,
      lacquerCoatingCompletedQty: 2000,
      orderQty: 2000
    });
    console.log("✓ Created Printing Plan linked to Lacquer without variant");

    const { calculateCoatedStockLines } = require("../controllers/printingPlan.controller.js");
    const result1 = await calculateCoatedStockLines(printingGodfather1, printingGodfather1._id);
    console.log(`Result: available=${result1.available}, lines=${result1.lines?.length || 0}`);

    // Test 2: Check if importedStock field causes zero
    console.log("\n=== Test 2: Printing Plan with importedStock field ===\n");
    
    const lacquerGodfather2 = await LacquerPlan.create({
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

    const printingGodfather2 = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerGodfather2._id,
      lacquerCoatingCompletedQty: 2000,
      orderQty: 2000,
      importedStock: 0  // Maybe this causes zero?
    });
    console.log("✓ Created Printing Plan with importedStock=0");

    const result2 = await calculateCoatedStockLines(printingGodfather2, printingGodfather2._id);
    console.log(`Result: available=${result2.available}, lines=${result2.lines?.length || 0}`);

    // Test 3: Check if lacquerCoatingCompletedQty missing causes issue
    console.log("\n=== Test 3: Printing Plan without lacquerCoatingCompletedQty ===\n");
    
    const lacquerGodfather3 = await LacquerPlan.create({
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

    const printingGodfather3 = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",
      printingToBeDone: "GODFATHER",
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerGodfather3._id,
      // NO lacquerCoatingCompletedQty field
      orderQty: 2000
    });
    console.log("✓ Created Printing Plan without lacquerCoatingCompletedQty");

    const result3 = await calculateCoatedStockLines(printingGodfather3, printingGodfather3._id);
    console.log(`Result: available=${result3.available}, lines=${result3.lines?.length || 0}`);

    // Test 4: Check if coatingShade with different casing causes issue
    console.log("\n=== Test 4: Lacquer Plan with lowercase shade ===\n");
    
    const lacquerGodfather4 = await LacquerPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "tr.red",  // lowercase
      printingToBeDone: "GODFATHER",
      orderQty: 2000,
      coatingCompletedQty: 2000,
      process: "LACQUER"
    });

    const printingGodfather4 = await PrintingPlan.create({
      planDate,
      companyId: company._id,
      brandId: brand._id,
      bottleName: "20 ML SAAB",
      plainBottle: "20 ML SAAB",
      coatingShade: "TR.RED",  // uppercase
      printingToBeDone: "GODFATHER",
      printingVariant: "GODFATHER",
      lacquerPlanId: lacquerGodfather4._id,
      lacquerCoatingCompletedQty: 2000,
      orderQty: 2000
    });
    console.log("✓ Created with case mismatch (Lacquer=lowercase, Printing=uppercase)");

    const result4 = await calculateCoatedStockLines(printingGodfather4, printingGodfather4._id);
    console.log(`Result: available=${result4.available}, lines=${result4.lines?.length || 0}`);

    await mongoose.connection.close();
    console.log("\n✓ All tests complete\n");

  } catch (error) {
    console.error("Error:", error.message);
    console.error(error.stack);
    process.exit(1);
  }
}

reproduceExactIssue();
