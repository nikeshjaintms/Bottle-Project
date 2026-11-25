const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../.env") });

const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");
const PrintingPlanComponent = require("../models/PrintingPlanComponent");
const Production = require("../models/Production");
const CoatingProduction = require("../models/CoatingProduction");
const ReadyToDispatch = require("../models/ReadyToDispatch");

async function deleteAllData() {
  try {
    // Connect to MongoDB
    await mongoose.connect(process.env.MONGO_URI);
    console.log("Connected to MongoDB");

    // Delete all LacquerPlan records
    const lacquerPlanResult = await LacquerPlan.deleteMany({});
    console.log(
      `✓ Deleted ${lacquerPlanResult.deletedCount} records from LacquerPlan collection`
    );

    // Delete all PrintingPlan records
    const printingPlanResult = await PrintingPlan.deleteMany({});
    console.log(
      `✓ Deleted ${printingPlanResult.deletedCount} records from PrintingPlan collection`
    );

    // Delete all PrintingPlanComponent records
    const printingPlanComponentResult = await PrintingPlanComponent.deleteMany({});
    console.log(
      `✓ Deleted ${printingPlanComponentResult.deletedCount} records from PrintingPlanComponent collection`
    );

    // Delete all Production records
    const productionResult = await Production.deleteMany({});
    console.log(
      `✓ Deleted ${productionResult.deletedCount} records from Production collection`
    );

    // Delete all CoatingProduction records
    const coatingProductionResult = await CoatingProduction.deleteMany({});
    console.log(
      `✓ Deleted ${coatingProductionResult.deletedCount} records from CoatingProduction collection`
    );

    // Delete all ReadyToDispatch records
    const readyToDispatchResult = await ReadyToDispatch.deleteMany({});
    console.log(
      `✓ Deleted ${readyToDispatchResult.deletedCount} records from ReadyToDispatch collection`
    );

    console.log("\n✓ All data from lacquer and printing plan modules has been deleted successfully");
    console.log("\nSummary:");
    console.log(`  - LacquerPlan: ${lacquerPlanResult.deletedCount}`);
    console.log(`  - PrintingPlan: ${printingPlanResult.deletedCount}`);
    console.log(`  - PrintingPlanComponent: ${printingPlanComponentResult.deletedCount}`);
    console.log(`  - Production: ${productionResult.deletedCount}`);
    console.log(`  - CoatingProduction: ${coatingProductionResult.deletedCount}`);
    console.log(`  - ReadyToDispatch: ${readyToDispatchResult.deletedCount}`);

    await mongoose.connection.close();
    console.log("\nDatabase connection closed");
  } catch (error) {
    console.error("Error deleting data:", error.message);
    process.exit(1);
  }
}

deleteAllData();
