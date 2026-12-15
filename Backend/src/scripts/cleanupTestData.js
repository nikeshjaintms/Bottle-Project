const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../../Backend/.env") });

const LacquerPlan = require("../models/LacquerPlan");
const PrintingPlan = require("../models/PrintingPlan");

async function cleanup() {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("Connected to MongoDB");

    // Find and delete all TR.RED coating shade test records
    const lacquerResult = await LacquerPlan.deleteMany({
      coatingShade: "TR.RED"
    });
    console.log(`Deleted ${lacquerResult.deletedCount} Lacquer Plans with TR.RED shade`);

    const printingResult = await PrintingPlan.deleteMany({
      coatingShade: "TR.RED"
    });
    console.log(`Deleted ${printingResult.deletedCount} Printing Plans with TR.RED shade`);

    await mongoose.connection.close();
    console.log("Cleanup complete");
  } catch (error) {
    console.error("Error:", error.message);
    process.exit(1);
  }
}

cleanup();
