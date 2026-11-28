/**
 * syncMissingBottlePerBox.js
 *
 * Identifies all bottles in BottleSpec (Design & Code) that do not have
 * a corresponding entry in BottlePerBox Master, and optionally inserts them.
 *
 * Modes:
 *   --dry-run (default): lists all missing bottles without modifying the database.
 *   --apply: inserts the missing bottles into BottlePerBox Master.
 *
 * Optional filter:
 *   --company=SHRENO   (filter BottleSpecs by company name; omit to check all companies)
 *
 * Usage:
 *   node src/scripts/syncMissingBottlePerBox.js --dry-run
 *   node src/scripts/syncMissingBottlePerBox.js --apply
 *   node src/scripts/syncMissingBottlePerBox.js --company=SHRENO --apply
 */

const mongoose = require('mongoose');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const BottleSpec = require('../models/Bottlespecs');
const BottlePerBox = require('../models/BottlePerBox');
const Brand = require('../models/Brand');
const Company = require('../models/Company');

const mongoUri = process.env.MONGO_URI || 'mongodb://localhost:27017/shayona-production';

async function run() {
  const isApply = process.argv.includes('--apply');
  const companyArg = process.argv.find((a) => a.startsWith('--company='));
  const companyFilter = companyArg ? companyArg.split('=')[1].trim() : null;

  console.log('='.repeat(75));
  console.log(`SYNC MISSING BOTTLE PER BOX — ${isApply ? 'APPLY MODE' : 'DRY RUN MODE'}`);
  if (companyFilter) console.log(`Company filter: ${companyFilter}`);
  console.log('='.repeat(75));

  await mongoose.connect(mongoUri);

  let specQuery = { isDeleted: { $ne: true } };
  if (companyFilter) {
    const companies = await Company.find({
      name: { $regex: new RegExp(companyFilter, 'i') },
      isDeleted: { $ne: true }
    }).select('_id name').lean();
    const companyIds = companies.map((c) => c._id);
    const brands = await Brand.find({ companyId: { $in: companyIds }, isDeleted: { $ne: true } }).select('_id').lean();
    const brandIds = brands.map((b) => b._id);
    specQuery.$or = [{ companyId: { $in: companyIds } }, { brandId: { $in: brandIds } }];
  }

  const specs = await BottleSpec.find(specQuery).select('bottleName code').lean();
  const existingBpb = await BottlePerBox.find({ isDeleted: { $ne: true } })
    .select('plainBottleName bottleName bottleNames')
    .lean();

  const existingNames = new Set();
  for (const b of existingBpb) {
    if (b.plainBottleName) existingNames.add(b.plainBottleName.trim().toUpperCase());
    if (b.bottleName) existingNames.add(b.bottleName.trim().toUpperCase());
    if (Array.isArray(b.bottleNames)) {
      for (const n of b.bottleNames) {
        if (n) existingNames.add(String(n).trim().toUpperCase());
      }
    }
  }

  const missingMap = new Map();
  for (const spec of specs) {
    const name = (spec.bottleName || '').trim();
    if (!name) continue;
    const key = name.toUpperCase();
    if (!existingNames.has(key) && !missingMap.has(key)) {
      missingMap.set(key, {
        plainBottleName: name,
        bottleName: name,
        bottleNames: [name],
        bottlePerBox: null,
        isActive: true,
        isDeleted: false
      });
    }
  }

  const missingList = Array.from(missingMap.values());
  console.log(`\nFound ${missingList.length} bottle(s) in BottleSpec missing from BottlePerBox:`);
  missingList.forEach((item, idx) => {
    console.log(`  ${idx + 1}. ${item.plainBottleName}`);
  });

  if (isApply && missingList.length > 0) {
    let inserted = 0;
    let skipped = 0;
    for (const item of missingList) {
      try {
        await BottlePerBox.create(item);
        inserted++;
      } catch (err) {
        if (err.code === 11000) {
          skipped++;
        } else {
          throw err;
        }
      }
    }
    console.log(`\nInserted ${inserted} missing bottle(s) into BottlePerBox Master (skipped ${skipped} duplicate/soft-deleted).`);
  } else if (!isApply && missingList.length > 0) {
    console.log('\nRun with --apply to insert these into BottlePerBox Master.');
  }

  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
