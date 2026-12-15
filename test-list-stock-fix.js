/**
 * Test script to verify the Printing Plan List API shows correct per-variant stock values.
 * 
 * Test Scenario:
 * - Company: TPP
 * - Bottle: 20 ML SAAB
 * - Brand: BEARDO
 * - Coating Shade: TR RED
 * - Two variants with independent coated stock:
 *   - Variant A (GODFATHER): Coating Completed Qty = 1000
 *   - Variant B (GODFATHER REVENGE): Coating Completed Qty = 1200
 */

const mongoose = require('mongoose');
const PrintingPlan = require('./src/models/PrintingPlan');
const LacquerPlan = require('./src/models/LacquerPlan');
const Company = require('./src/models/Company');
const Brand = require('./src/models/Brand');
const BottleSpec = require('./src/models/Bottlespecs');
const Variant = require('./src/models/Variant');

// Load controller functions we need to test
const {
  calculateCoatedStockLines,
  calculateCoatedStock
} = require('./src/controllers/printingPlan.controller');

const getSelectedCoatedStock = (plan, lines) => {
  const currentAllocations = Array.isArray(plan?.stockAllocation) ? plan.stockAllocation : [];
  const initialAllocations = Array.isArray(plan?.stockAllocationInitial) ? plan.stockAllocationInitial : [];
  const allocations = [
    ...(currentAllocations.length > 0 ? currentAllocations : initialAllocations),
    ...(Array.isArray(plan?.carriedStockAllocation) ? plan.carriedStockAllocation : [])
  ];
  const lineKeys = Array.from(new Set(allocations.map(allocation => {
    const companyId = (allocation?.companyId?._id || allocation?.companyId)?.toString();
    const bottleId = (allocation?.bottleId?._id || allocation?.bottleId)?.toString();
    return companyId && bottleId ? `${companyId}_${bottleId}` : "";
  }).filter(Boolean)));

  if (lineKeys.length === 0 || !lines || lines.length === 0) {
    return lines?.[0]?.available ?? 0;
  }

  let total = 0;
  for (const line of lines) {
    if (lineKeys.some(key => line.key?.includes(key))) {
      total += Number(line.available) || 0;
    }
  }
  return total;
};

async function test() {
  try {
    // Connect to database
    await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/shayona-test', {
      useNewUrlParser: true,
      useUnifiedTopology: true
    });
    console.log('✓ Connected to database');

    // Find or get TPP company
    let tppCompany = await Company.findOne({ name: /^TPP$/i });
    if (!tppCompany) {
      console.error('✗ TPP company not found');
      process.exit(1);
    }
    console.log(`✓ Found TPP company: ${tppCompany._id}`);

    // Find or get BEARDO brand
    let beardoBrand = await Brand.findOne({ name: /^BEARDO$/i, companyId: tppCompany._id });
    if (!beardoBrand) {
      console.error('✗ BEARDO brand not found for TPP');
      process.exit(1);
    }
    console.log(`✓ Found BEARDO brand: ${beardoBrand._id}`);

    // Find or get 20 ML SAAB bottle spec
    let bottleSpec = await BottleSpec.findOne({ 
      brandId: beardoBrand._id,
      bottleName: /20\s*ML\s*SAAB/i 
    });
    if (!bottleSpec) {
      console.error('✗ 20 ML SAAB bottle spec not found');
      process.exit(1);
    }
    console.log(`✓ Found 20 ML SAAB bottle spec: ${bottleSpec._id}`);

    // Get today's date at midnight
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const testDate = new Date(today);

    // Find or create variant A (GODFATHER)
    let variantA = await Variant.findOne({
      bottleSpecId: bottleSpec._id,
      variantName: /^GODFATHER$/i
    });
    if (!variantA) {
      console.log('! Creating GODFATHER variant');
      variantA = await Variant.create({
        variantName: 'GODFATHER',
        bottleSpecId: bottleSpec._id,
        isDeleted: false
      });
    }
    console.log(`✓ Found/Created GODFATHER variant: ${variantA._id}`);

    // Find or create variant B (GODFATHER REVENGE)
    let variantB = await Variant.findOne({
      bottleSpecId: bottleSpec._id,
      variantName: /^GODFATHER\s+REVENGE$/i
    });
    if (!variantB) {
      console.log('! Creating GODFATHER REVENGE variant');
      variantB = await Variant.create({
        variantName: 'GODFATHER REVENGE',
        bottleSpecId: bottleSpec._id,
        isDeleted: false
      });
    }
    console.log(`✓ Found/Created GODFATHER REVENGE variant: ${variantB._id}`);

    // Clean up: Delete any old test lacquer plans created today (in case of previous test runs)
    const startOfDay = new Date(testDate);
    startOfDay.setUTCHours(0, 0, 0, 0);
    const endOfDay = new Date(testDate);
    endOfDay.setUTCHours(23, 59, 59, 999);

    await LacquerPlan.deleteMany({
      companyId: tppCompany._id,
      brandId: beardoBrand._id,
      planDate: { $gte: startOfDay, $lte: endOfDay },
      coatingShade: /^TR\s*RED$/i
    });
    console.log('✓ Cleaned up old test lacquer plans');

    // Create Lacquer Plan A with GODFATHER variant and 1000 Coating Completed Qty
    const lacquerPlanA = await LacquerPlan.create({
      companyId: tppCompany._id,
      brandId: beardoBrand._id,
      bottleName: bottleSpec.bottleName || '20 ML SAAB',
      plainBottle: bottleSpec.plainBottleName || bottleSpec.bottleName,
      itemId: bottleSpec._id,
      coatingShade: 'TR RED',
      printingToBeDone: 'GODFATHER',
      variantId: variantA._id,
      variantName: 'GODFATHER',
      planDate: testDate,
      process: 'LC',
      orderQty: 1000,
      producedQtyInitial: 1000,
      producedQty: 1000,
      coatingCompletedQty: 1000,
      status: true,
      isDeleted: false
    });
    console.log(`✓ Created Lacquer Plan A (GODFATHER): ID=${lacquerPlanA._id}, Coating Completed=1000`);

    // Create Lacquer Plan B with GODFATHER REVENGE variant and 1200 Coating Completed Qty
    const lacquerPlanB = await LacquerPlan.create({
      companyId: tppCompany._id,
      brandId: beardoBrand._id,
      bottleName: bottleSpec.bottleName || '20 ML SAAB',
      plainBottle: bottleSpec.plainBottleName || bottleSpec.bottleName,
      itemId: bottleSpec._id,
      coatingShade: 'TR RED',
      printingToBeDone: 'GODFATHER REVENGE',
      variantId: variantB._id,
      variantName: 'GODFATHER REVENGE',
      planDate: testDate,
      process: 'LC',
      orderQty: 1200,
      producedQtyInitial: 1200,
      producedQty: 1200,
      coatingCompletedQty: 1200,
      status: true,
      isDeleted: false
    });
    console.log(`✓ Created Lacquer Plan B (GODFATHER REVENGE): ID=${lacquerPlanB._id}, Coating Completed=1200`);

    // Clean up: Delete any old test printing plans created today
    await PrintingPlan.deleteMany({
      companyId: tppCompany._id,
      brandId: beardoBrand._id,
      planDate: { $gte: startOfDay, $lte: endOfDay },
      coatingShade: /^TR\s*RED$/i,
      $or: [
        { printingToBeDone: /^GODFATHER$/i },
        { printingVariant: /^GODFATHER$/i },
        { printingToBeDone: /^GODFATHER\s+REVENGE$/i },
        { printingVariant: /^GODFATHER\s+REVENGE$/i }
      ]
    });
    console.log('✓ Cleaned up old test printing plans');

    // Create Printing Plan A with GODFATHER variant
    const printingPlanA = await PrintingPlan.create({
      companyId: tppCompany._id,
      brandId: beardoBrand._id,
      bottleName: bottleSpec.bottleName || '20 ML SAAB',
      plainBottle: bottleSpec.plainBottleName || bottleSpec.bottleName,
      itemId: bottleSpec._id,
      coatingShade: 'TR RED',
      printingToBeDone: 'GODFATHER',
      variantId: variantA._id,
      variantName: 'GODFATHER',
      planDate: testDate,
      lacquerPlanId: lacquerPlanA._id,
      lacquerCoatingCompletedQty: 1000,
      orderQty: 1000,
      producedQtyInitial: 0,
      producedQty: 0,
      orderQtyInitial: 1000,
      status: false,
      isDeleted: false
    });
    console.log(`✓ Created Printing Plan A (GODFATHER): ID=${printingPlanA._id}`);

    // Create Printing Plan B with GODFATHER REVENGE variant
    const printingPlanB = await PrintingPlan.create({
      companyId: tppCompany._id,
      brandId: beardoBrand._id,
      bottleName: bottleSpec.bottleName || '20 ML SAAB',
      plainBottle: bottleSpec.plainBottleName || bottleSpec.bottleName,
      itemId: bottleSpec._id,
      coatingShade: 'TR RED',
      printingToBeDone: 'GODFATHER REVENGE',
      variantId: variantB._id,
      variantName: 'GODFATHER REVENGE',
      planDate: testDate,
      lacquerPlanId: lacquerPlanB._id,
      lacquerCoatingCompletedQty: 1200,
      orderQty: 1200,
      producedQtyInitial: 0,
      producedQty: 0,
      orderQtyInitial: 1200,
      status: false,
      isDeleted: false
    });
    console.log(`✓ Created Printing Plan B (GODFATHER REVENGE): ID=${printingPlanB._id}`);

    // Test: Calculate stock for Printing Plan A
    console.log('\n--- Testing calculateCoatedStockLines for GODFATHER variant ---');
    const reqMemo = {
      lacquerRecords: new Map(),
      printingRecords: new Map(),
      identities: new Map(),
      canonicalBottles: new Map(),
      companies: new Map(),
      poolBottles: new Map(),
      shrenoStatus: new Map()
    };

    const coatedResA = await calculateCoatedStockLines(printingPlanA, null, null, reqMemo);
    console.log(`Coated Stock Lines for Plan A:`);
    console.log(`  Total Available: ${coatedResA.available}`);
    console.log(`  Lines: ${JSON.stringify(coatedResA.lines, null, 2)}`);

    const selectedStockA = getSelectedCoatedStock(printingPlanA, coatedResA.lines);
    console.log(`  Selected Stock A: ${selectedStockA}`);

    // Test: Calculate stock for Printing Plan B
    console.log('\n--- Testing calculateCoatedStockLines for GODFATHER REVENGE variant ---');
    const coatedResB = await calculateCoatedStockLines(printingPlanB, null, null, reqMemo);
    console.log(`Coated Stock Lines for Plan B:`);
    console.log(`  Total Available: ${coatedResB.available}`);
    console.log(`  Lines: ${JSON.stringify(coatedResB.lines, null, 2)}`);

    const selectedStockB = getSelectedCoatedStock(printingPlanB, coatedResB.lines);
    console.log(`  Selected Stock B: ${selectedStockB}`);

    // Verify results
    console.log('\n--- Verification Results ---');
    console.log(`Expected Stock A (GODFATHER): 1000`);
    console.log(`Actual Stock A: ${selectedStockA}`);
    console.log(`Result A: ${selectedStockA === 1000 ? '✓ PASS' : '✗ FAIL'}`);

    console.log(`\nExpected Stock B (GODFATHER REVENGE): 1200`);
    console.log(`Actual Stock B: ${selectedStockB}`);
    console.log(`Result B: ${selectedStockB === 1200 ? '✓ PASS' : '✗ FAIL'}`);

    if (selectedStockA === 1000 && selectedStockB === 1200) {
      console.log('\n✓ TEST PASSED: Variant-specific stock is correctly isolated');
      process.exit(0);
    } else {
      console.error('\n✗ TEST FAILED: Stock values do not match expected variant-specific amounts');
      process.exit(1);
    }

  } catch (error) {
    console.error('Test error:', error);
    process.exit(1);
  }
}

test();
