/**
 * Migration: Populate variantName from variantId for Lacquer Plans
 * This fixes the issue where variantName is undefined, breaking stock isolation
 */

const mongoose = require("mongoose");
const LacquerPlan = require("./src/models/LacquerPlan");
const Variant = require("./src/models/Variant");

async function connect() {
  try {
    await mongoose.connect(process.env.MONGO_URI || "mongodb://localhost:27017/shayona-production");
    console.log("✓ Connected to MongoDB");
  } catch (error) {
    console.error("✗ Failed to connect:", error.message);
    throw error;
  }
}

async function migrate() {
  console.log("=== Migrating Lacquer Plan Variant Names ===\n");
  
  // Find all Lacquer Plans without variantName but with variantId
  const lacquersToMigrate = await LacquerPlan.find({
    variantId: { $exists: true, $ne: null },
    $or: [
      { variantName: { $exists: false } },
      { variantName: null },
      { variantName: "" }
    ],
    isDeleted: { $ne: true }
  }).lean();
  
  console.log(`Found ${lacquersToMigrate.length} Lacquer Plans needing migration\n`);
  
  if (lacquersToMigrate.length === 0) {
    console.log("✓ No migration needed!");
    return;
  }
  
  // Load all variants once
  const allVariants = await Variant.find().select("_id variantName").lean();
  const variantMap = new Map(allVariants.map(v => [v._id.toString(), v.variantName]));
  
  // Update each lacquer plan
  let updated = 0;
  let errors = 0;
  
  for (const lacquer of lacquersToMigrate) {
    try {
      const variantId = (lacquer.variantId?._id || lacquer.variantId)?.toString();
      if (!variantId || !variantMap.has(variantId)) {
        console.log(`⚠ Skipped ${lacquer._id}: Variant ${variantId} not found`);
        continue;
      }
      
      const variantName = variantMap.get(variantId);
      
      await LacquerPlan.updateOne(
        { _id: lacquer._id },
        { 
          $set: { 
            variantName: variantName,
            printingToBeDone: variantName
          } 
        }
      );
      
      updated++;
      console.log(`✓ Updated ${lacquer._id}: Set variantName = "${variantName}"`);
    } catch (error) {
      errors++;
      console.error(`✗ Error updating ${lacquer._id}:`, error.message);
    }
  }
  
  console.log(`\n=== Migration Complete ===`);
  console.log(`Updated: ${updated}`);
  console.log(`Errors: ${errors}`);
  console.log(`Total: ${updated + errors}`);
  
  return { updated, errors };
}

async function run() {
  try {
    await connect();
    const result = await migrate();
    process.exit(result.errors > 0 ? 1 : 0);
  } catch (error) {
    console.error("\n✗ FATAL ERROR:", error.message);
    console.error(error.stack);
    process.exit(1);
  } finally {
    await mongoose.disconnect();
  }
}

run();
