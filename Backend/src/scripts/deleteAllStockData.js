const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../.env") });

const Incoming = require("../models/Incoming");
const Dispatch = require("../models/Dispatch");
const StockEntry = require("../models/StockEntry");
const PlainBottleStock = require("../models/PlainBottleStock");
const OpeningStock = require("../models/OpeningStock");
const PackingMaterialStock = require("../models/PackingMaterialStock");

async function deleteAllData() {
  try {
    // Connect to MongoDB
    await mongoose.connect(process.env.MONGO_URI);
    console.log("Connected to MongoDB");

    // Delete all Incoming records
    const incomingResult = await Incoming.deleteMany({});
    console.log(
      `✓ Deleted ${incomingResult.deletedCount} records from Incoming collection`
    );

    // Delete all Dispatch records
    const dispatchResult = await Dispatch.deleteMany({});
    console.log(
      `✓ Deleted ${dispatchResult.deletedCount} records from Dispatch collection`
    );

    // Delete all StockEntry records
    const stockEntryResult = await StockEntry.deleteMany({});
    console.log(
      `✓ Deleted ${stockEntryResult.deletedCount} records from StockEntry collection`
    );

    // Delete all PlainBottleStock records
    const plainBottleStockResult = await PlainBottleStock.deleteMany({});
    console.log(
      `✓ Deleted ${plainBottleStockResult.deletedCount} records from PlainBottleStock collection`
    );

    // Delete all OpeningStock records
    const openingStockResult = await OpeningStock.deleteMany({});
    console.log(
      `✓ Deleted ${openingStockResult.deletedCount} records from OpeningStock collection`
    );

    // Delete all PackingMaterialStock records
    const packingMaterialStockResult = await PackingMaterialStock.deleteMany({});
    console.log(
      `✓ Deleted ${packingMaterialStockResult.deletedCount} records from PackingMaterialStock collection`
    );

    console.log("\n✓ All data from incoming, dispatch, and stock modules has been deleted successfully");
    console.log("\nSummary:");
    console.log(`  - Incoming: ${incomingResult.deletedCount}`);
    console.log(`  - Dispatch: ${dispatchResult.deletedCount}`);
    console.log(`  - StockEntry: ${stockEntryResult.deletedCount}`);
    console.log(`  - PlainBottleStock: ${plainBottleStockResult.deletedCount}`);
    console.log(`  - OpeningStock: ${openingStockResult.deletedCount}`);
    console.log(`  - PackingMaterialStock: ${packingMaterialStockResult.deletedCount}`);

    await mongoose.connection.close();
    console.log("\nDatabase connection closed");
  } catch (error) {
    console.error("Error deleting data:", error.message);
    process.exit(1);
  }
}

deleteAllData();
