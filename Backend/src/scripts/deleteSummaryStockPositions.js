const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../.env") });

const Company = require("../models/Company");
const OpeningStock = require("../models/OpeningStock");

async function deleteSummaryStockPositions() {
  try {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("Connected to MongoDB");

    // 1. Clear bottle_stock_positions on all Company documents (Summary stock positions)
    const companyResult = await Company.updateMany(
      { bottle_stock_positions: { $exists: true } },
      { $unset: { bottle_stock_positions: "" } }
    );
    console.log(
      `✓ Cleared bottle_stock_positions from ${companyResult.modifiedCount} Company documents`
    );

    // 2. Clear snapshot on all OpeningStock documents (Imported summary stock positions)
    // Note: Keeps OpeningStock qty/asOfDate and all StockEntry / PlainBottleStock records intact.
    const openingResult = await OpeningStock.updateMany(
      { snapshot: { $exists: true } },
      { $unset: { snapshot: "" } }
    );
    console.log(
      `✓ Cleared summary snapshot from ${openingResult.modifiedCount} OpeningStock documents`
    );

    console.log("\n✓ Summary stock positions deleted successfully (stock entries untouched)");

    await mongoose.connection.close();
    console.log("Database connection closed");
  } catch (error) {
    console.error("Error deleting summary stock positions:", error.message);
    process.exit(1);
  }
}

deleteSummaryStockPositions();
