/**
 * SHADE NORMALIZATION FIX - DIRECT VALIDATION
 * 
 * This script directly connects to MongoDB and tests:
 * 1. Lacquer-to-Printing shade matching
 * 2. SummaryStockEntry lookup with normalized shades
 * 3. Live printing stock calculations
 */

const mongoose = require("mongoose");
require("dotenv").config();

const MONGO_URI = process.env.MONGO_URI || "mongodb://localhost:27017/bottle";

async function testShadeNormalization() {
  console.log("\n╔════════════════════════════════════════════════════════╗");
  console.log("║  SHADE NORMALIZATION FIX - DIRECT VALIDATION        ║");
  console.log("╚════════════════════════════════════════════════════════╝\n");

  try {
    // Connect to MongoDB
    console.log("Connecting to MongoDB...");
    await mongoose.connect(MONGO_URI);
    console.log("✓ Connected\n");

    const db = mongoose.connection.db;

    // ========== TEST 1: Check existing test data ==========
    console.log("TEST 1: Checking TPP GODFATHER & GODFATHER REVENGE");
    console.log("─".repeat(60));

    const lacquerCol = db.collection("lacquerplans");
    const printingCol = db.collection("printingplans");
    const summaryCol = db.collection("summarystockentries");

    // Find GODFATHER Lacquer
    const godLacquer = await lacquerCol.findOne({
      variantName: "GODFATHER",
      companyName: "TPP",
    });

    if (!godLacquer) {
      console.log("✗ GODFATHER Lacquer not found");
      console.log("\nSearching for any TPP Lacquer plans...");
      const tppLacquers = await lacquerCol
        .find({ companyName: "TPP" })
        .limit(5)
        .toArray();
      console.log(`Found ${tppLacquers.length} TPP Lacquer plans:`);
      tppLacquers.forEach((p) => {
        console.log(`  - ${p.variantName}: Coating=${p.coatingCompletedQty}, Shade="${p.coatingShade}"`);
      });
    } else {
      console.log(`✓ GODFATHER Lacquer found`);
      console.log(`  Coating Completed Qty: ${godLacquer.coatingCompletedQty}`);
      console.log(`  Coating Shade (raw): "${godLacquer.coatingShade}"`);
      console.log(`  Coating Shade (normalized): "${String(godLacquer.coatingShade || "").trim().toUpperCase()}"`);
    }

    // Find GODFATHER REVENGE Lacquer
    const revengeLacquer = await lacquerCol.findOne({
      variantName: "GODFATHER REVENGE",
      companyName: "TPP",
    });

    if (!revengeLacquer) {
      console.log("✗ GODFATHER REVENGE Lacquer not found");
    } else {
      console.log(`✓ GODFATHER REVENGE Lacquer found`);
      console.log(`  Coating Completed Qty: ${revengeLacquer.coatingCompletedQty}`);
      console.log(`  Coating Shade (raw): "${revengeLacquer.coatingShade}"`);
      console.log(`  Coating Shade (normalized): "${String(revengeLacquer.coatingShade || "").trim().toUpperCase()}"`);
    }

    // Find GODFATHER Printing
    const godPrinting = await printingCol.findOne({
      variantName: "GODFATHER",
      companyName: "TPP",
    });

    if (!godPrinting) {
      console.log("✗ GODFATHER Printing not found");
      console.log("\nSearching for any TPP Printing plans...");
      const tppPrints = await printingCol
        .find({ companyName: "TPP" })
        .limit(5)
        .toArray();
      console.log(`Found ${tppPrints.length} TPP Printing plans:`);
      tppPrints.forEach((p) => {
        console.log(`  - ${p.variantName}: Shade="${p.coatingShade}"`);
      });
    } else {
      console.log(`✓ GODFATHER Printing found`);
      console.log(`  Coating Shade (raw): "${godPrinting.coatingShade}"`);
      console.log(`  Coating Shade (normalized): "${String(godPrinting.coatingShade || "").trim().toUpperCase()}"`);
    }

    // Find GODFATHER REVENGE Printing
    const revengePrinting = await printingCol.findOne({
      variantName: "GODFATHER REVENGE",
      companyName: "TPP",
    });

    if (!revengePrinting) {
      console.log("✗ GODFATHER REVENGE Printing not found");
    } else {
      console.log(`✓ GODFATHER REVENGE Printing found`);
      console.log(`  Coating Shade (raw): "${revengePrinting.coatingShade}"`);
      console.log(`  Coating Shade (normalized): "${String(revengePrinting.coatingShade || "").trim().toUpperCase()}"`);
    }

    // ========== TEST 2: Check SummaryStockEntry matching ==========
    if (godLacquer && godPrinting) {
      console.log("\n\nTEST 2: SummaryStockEntry Lookup Matching");
      console.log("─".repeat(60));

      const shade = String(godLacquer.coatingShade || "").trim().toUpperCase();
      const companyId = godLacquer.companyId || godLacquer.company;

      console.log(`Looking for SummaryStockEntry with:`);
      console.log(`  companyId: ${companyId}`);
      console.log(`  coatingShade: "${shade}"`);
      console.log(`  variantId: ${godLacquer.variantId}`);

      // Try to find matching SummaryStockEntry
      const filter = {
        type: "colored_stock",
        companyId,
        coatingShade: shade,
        isDeleted: { $ne: true },
      };

      if (godLacquer.variantId) filter.variantId = godLacquer.variantId;

      console.log(`\nFilter:`, JSON.stringify(filter, null, 2));

      const summary = await summaryCol
        .findOne(filter, { sort: { date: -1, createdAt: -1 } });

      if (summary) {
        console.log(`✓ Found matching SummaryStockEntry`);
        console.log(`  Qty: ${summary.qty}`);
        console.log(`  Date: ${summary.date}`);
      } else {
        console.log(`✗ No matching SummaryStockEntry found`);
        console.log(`\nSearching for related SummaryStockEntries...`);
        const related = await summaryCol
          .find({
            type: "colored_stock",
            coatingShade: { $regex: "RED", $options: "i" },
          })
          .limit(5)
          .toArray();
        console.log(`Found ${related.length} SummaryStockEntries with RED shade:`);
        related.forEach((s) => {
          console.log(`  - Qty: ${s.qty}, Shade: "${s.coatingShade}", Variant: ${s.variantId}`);
        });
      }
    }

    // ========== TEST 3: Check MCNORE data ==========
    console.log("\n\nTEST 3: MCNORE (Different Company)");
    console.log("─".repeat(60));

    const mcnoreLacquers = await lacquerCol
      .find({ companyName: "MCNORE" })
      .toArray();

    if (mcnoreLacquers.length === 0) {
      console.log("✗ No MCNORE Lacquer plans found");
    } else {
      console.log(`✓ Found ${mcnoreLacquers.length} MCNORE Lacquer plans:`);
      mcnoreLacquers.forEach((p) => {
        console.log(`  - ${p.variantName}: Coating=${p.coatingCompletedQty}, Shade="${p.coatingShade}"`);
      });
    }

    // ========== TEST 4: Check PLAIN stock ==========
    console.log("\n\nTEST 4: PLAIN Stock");
    console.log("─".repeat(60));

    const plainLacquers = await lacquerCol
      .find({ variantName: "PLAIN" })
      .limit(3)
      .toArray();

    if (plainLacquers.length === 0) {
      console.log("✗ No PLAIN Lacquer plans found");
    } else {
      console.log(`✓ Found ${plainLacquers.length} PLAIN Lacquer plans:`);
      plainLacquers.forEach((p) => {
        console.log(`  - Company: ${p.companyName}, Coating=${p.coatingCompletedQty}, Shade="${p.coatingShade}"`);
      });
    }

    // ========== DATABASE STATISTICS ==========
    console.log("\n\nDatabase Statistics");
    console.log("─".repeat(60));

    const lacquerCount = await lacquerCol.countDocuments();
    const printingCount = await printingCol.countDocuments();
    const summaryCount = await summaryCol.countDocuments();

    console.log(`Lacquer Plans: ${lacquerCount}`);
    console.log(`Printing Plans: ${printingCount}`);
    console.log(`Summary Stock Entries: ${summaryCount}`);

    // ========== SHADE CONSISTENCY CHECK ==========
    if (godLacquer && godPrinting && revengeLacquer && revengePrinting) {
      console.log("\n\nFINAL SHADE CONSISTENCY CHECK");
      console.log("─".repeat(60));

      const godLacquerNorm = String(godLacquer.coatingShade || "").trim().toUpperCase();
      const godPrintingNorm = String(godPrinting.coatingShade || "").trim().toUpperCase();
      const revengeLacquerNorm = String(revengeLacquer.coatingShade || "").trim().toUpperCase();
      const revengePrintingNorm = String(revengePrinting.coatingShade || "").trim().toUpperCase();

      console.log(`GODFATHER: Lacquer="${godLacquerNorm}" === Printing="${godPrintingNorm}" ? ${godLacquerNorm === godPrintingNorm ? "✓" : "✗"}`);
      console.log(`GODFATHER REVENGE: Lacquer="${revengeLacquerNorm}" === Printing="${revengePrintingNorm}" ? ${revengeLacquerNorm === revengePrintingNorm ? "✓" : "✗"}`);
      console.log(`Both same shade: "${godLacquerNorm}" === "${revengeLacquerNorm}" ? ${godLacquerNorm === revengeLacquerNorm ? "✓ (Both TR.RED)" : "✗"}`);
    }

    console.log("\n");
  } catch (error) {
    console.error("ERROR:", error.message);
    console.error(error.stack);
  } finally {
    await mongoose.disconnect();
    console.log("MongoDB connection closed.");
  }
}

testShadeNormalization();
