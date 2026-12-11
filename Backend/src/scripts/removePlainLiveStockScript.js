const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const BottlePerBox = require('../models/BottlePerBox');
const PlainBottleStock = require('../models/PlainBottleStock');

/**
 * Script to remove/zero out Plain Bottle Avl (OpeningStock) and Live Stock (PlainBottleStock)
 * for a specific bottle (default: "8 ML SQ ROLL ON") or all bottles (--all).
 *
 * Usage:
 *   Dry run (preview only):
 *     node src/scripts/removePlainLiveStockScript.js
 *     node src/scripts/removePlainLiveStockScript.js --bottle="8 ML SQ ROLL ON"
 *     node src/scripts/removePlainLiveStockScript.js --all
 *
 *   Apply changes:
 *     node src/scripts/removePlainLiveStockScript.js --commit
 *     node src/scripts/removePlainLiveStockScript.js --bottle="8 ML SQ ROLL ON" --commit
 *     node src/scripts/removePlainLiveStockScript.js --all --commit
 */
async function removePlainLiveStock() {
  const args = process.argv.slice(2);
  const isCommit = args.includes('--commit');
  const bottleArg = args.find((a) => a.startsWith('--bottle='));
  const bottleName = bottleArg ? bottleArg.split('=')[1].replace(/^["']|["']$/g, '').trim() : null;
  const isAll = args.includes('--all') || !bottleName;

  const mongoUri = process.env.MONGO_URI || 'mongodb://localhost:27017/shayona-production';
  console.log(`[REMOVE-STOCK] Connecting to: ${mongoUri}`);
  await mongoose.connect(mongoUri);
  console.log(`[REMOVE-STOCK] Connected. Mode: ${isCommit ? 'COMMIT (will modify DB)' : 'DRY RUN (preview only)'}`);

  const db = mongoose.connection.db;

  try {
    let bottleFilter = {};
    let targetBottleIds = [];

    if (!isAll) {
      const escaped = bottleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const bottles = await BottlePerBox.find({
        $or: [
          { bottleName: new RegExp(`^${escaped}$`, 'i') },
          { plainBottleName: new RegExp(`^${escaped}$`, 'i') },
        ],
      }).lean();

      if (!bottles.length) {
        console.log(`[REMOVE-STOCK] No bottle found matching "${bottleName}".`);
        return;
      }

      targetBottleIds = bottles.map((b) => b._id);
      bottleFilter = { bottleId: { $in: targetBottleIds } };
      console.log(`[REMOVE-STOCK] Target bottle: "${bottleName}" (${targetBottleIds.length} matching doc(s))`);
    } else {
      console.log('[REMOVE-STOCK] Target: ALL bottles');
    }

    // 1. Check OpeningStock (qty > 0 and isActive: true)
    const openingQuery = isAll
      ? { qty: { $gt: 0 }, isActive: true }
      : { ...bottleFilter, qty: { $gt: 0 }, isActive: true };

    const openingDocs = await db.collection('openingstocks').find(openingQuery).toArray();
    console.log(`[REMOVE-STOCK] Found ${openingDocs.length} active openingstocks doc(s) with qty > 0.`);

    for (const doc of openingDocs) {
      console.log(
        `  - OpeningStock ${doc._id} (bottleName: ${doc.bottleName}, company: ${doc.company}, source: ${doc.sourceFileName}): qty=${doc.qty}`
      );
    }

    // 2. Check PlainBottleStock (cached live stock)
    const plainStockQuery = isAll ? {} : bottleFilter;
    const plainStockDocs = await PlainBottleStock.find(plainStockQuery).lean();
    console.log(`[REMOVE-STOCK] Found ${plainStockDocs.length} plainbottlestocks doc(s).`);

    for (const ps of plainStockDocs) {
      console.log(
        `  - PlainBottleStock ${ps._id} (bottleId: ${ps.bottleId}, companyId: ${ps.companyId}): ` +
          `available=${ps.available ?? ps.plainStock ?? 0}`
      );
    }

    if (!isCommit) {
      console.log('\n[REMOVE-STOCK] DRY RUN complete. Re-run with --commit to apply these changes.');
      return;
    }

    // Apply updates
    if (openingDocs.length > 0) {
      const opResult = await db.collection('openingstocks').updateMany(
        openingQuery,
        { $set: { qty: 0, isActive: false } }
      );
      console.log(`[REMOVE-STOCK] Updated ${opResult.modifiedCount} openingstocks doc(s) (qty set to 0, isActive set to false).`);
    }

    if (plainStockDocs.length > 0) {
      const psResult = await PlainBottleStock.deleteMany(plainStockQuery);
      console.log(`[REMOVE-STOCK] Deleted ${psResult.deletedCount} plainbottlestocks doc(s).`);
    }

    console.log('[REMOVE-STOCK] Done.');
  } finally {
    await mongoose.disconnect();
  }
}

removePlainLiveStock().catch((err) => {
  console.error('[REMOVE-STOCK] Error:', err);
  process.exit(1);
});
