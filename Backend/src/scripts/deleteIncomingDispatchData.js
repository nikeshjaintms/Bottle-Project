const mongoose = require("mongoose");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../../.env") });

const Incoming = require("../models/Incoming");
const Dispatch = require("../models/Dispatch");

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

    console.log("\n✓ All data from incoming and dispatch modules has been deleted successfully");

    await mongoose.connection.close();
    console.log("Database connection closed");
  } catch (error) {
    console.error("Error deleting data:", error.message);
    process.exit(1);
  }
}

deleteAllData();
