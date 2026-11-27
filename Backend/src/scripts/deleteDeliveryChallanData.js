const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../.env") });

const DeliveryChallan = require("../models/DeliveryChallan");
const PendingSheet = require("../models/PendingSheet");

async function deleteAllData() {
  try {
    // Connect to MongoDB
    await mongoose.connect(process.env.MONGO_URI);
    console.log("Connected to MongoDB");

    // Delete all DeliveryChallan records
    const deliveryChallanResult = await DeliveryChallan.deleteMany({});
    console.log(
      `✓ Deleted ${deliveryChallanResult.deletedCount} records from DeliveryChallan collection`
    );

    // Delete all PendingSheet records
    const pendingSheetResult = await PendingSheet.deleteMany({});
    console.log(
      `✓ Deleted ${pendingSheetResult.deletedCount} records from PendingSheet collection`
    );

    console.log("\n✓ All data from delivery challan module has been deleted successfully");
    console.log("\nSummary:");
    console.log(`  - DeliveryChallan: ${deliveryChallanResult.deletedCount}`);
    console.log(`  - PendingSheet: ${pendingSheetResult.deletedCount}`);

    await mongoose.connection.close();
    console.log("\nDatabase connection closed");
  } catch (error) {
    console.error("Error deleting data:", error.message);
    process.exit(1);
  }
}

deleteAllData();
