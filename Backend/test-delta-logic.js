/**
 * Delta-based stockCoatedQty update logic test
 * Test scenarios as per requirements
 */
const mongoose = require('mongoose');
const LacquerPlan = require('./src/models/LacquerPlan');
const { 
  getCoatingCompletedQty, 
  getStockCoatedQty,
  computeDeltaStockCoatedQty,
  applyDeltaToStockAllocation
} = require('./src/utils/lacquerPlanCalculations');

const mongoUri = process.env.MONGO_TEST_URI || 'mongodb://localhost:27017/shayona-test-delta-20261215_133306';

async function connectDb() {
  try {
    await mongoose.connect(mongoUri);
    console.log(`✓ Connected to test database: ${mongoUri.split('/').pop()}`);
  } catch (err) {
    console.error('Failed to connect:', err.message);
    process.exit(1);
  }
}

async function disconnectDb() {
  await mongoose.disconnect();
  console.log('✓ Disconnected from database');
}

/**
 * T1: Row with coating 1000, stockCoatedQty 1000, allocation 1000.
 * Set raw coatingCompletedQty and coatedQty to 2000.
 * Add 1000 in app (form 2000 → 3000).
 * Result: screen 3000, stockCoatedQty 2000 (1000 + delta), allocation 2000
 */
async function testT1() {
  console.log('\n=== T1: Delta logic - add 1000 after DB edit ===');
  
  // Create test row
  const testRow = new LacquerPlan({
    planDate: new Date(),
    bottleName: 'TEST-BOTTLE-T1',
    companyId: new mongoose.Types.ObjectId(),
    brandId: new mongoose.Types.ObjectId(),
    orderQty: 5000,
    coatingCompletedQty: 1000,
    coatedQty: 1000,
    stockCoatedQty: 1000,
    boxQty: 500,
    noOfBoxes: 10,
    balanceToMake: 4000,
    status: false,
    stockAllocation: [
      { companyId: new mongoose.Types.ObjectId(), qty: 1000 }
    ]
  });
  
  await testRow.save();
  console.log('✓ Created test row with stockCoatedQty=1000');
  
  // Simulate DB edit: set raw coating qtys to 2000
  await LacquerPlan.updateOne(
    { _id: testRow._id },
    { $set: { coatingCompletedQty: 2000, coatedQty: 2000 } }
  );
  console.log('✓ DB edit: raw coatingCompletedQty → 2000');
  
  // Reload and simulate app addition of 1000
  let plan = await LacquerPlan.findById(testRow._id);
  const submittedCoatingQty = 3000; // User added 1000 to 2000
  
  const { newStockCoatedQty, delta } = computeDeltaStockCoatedQty(plan, submittedCoatingQty);
  console.log(`Delta computed: delta=${delta}, newStockCoatedQty=${newStockCoatedQty}`);
  console.log(`  Raw coating: ${getCoatingCompletedQty(plan)}`);
  console.log(`  Previous stock: ${getStockCoatedQty(plan)}`);
  console.log(`  Submitted: ${submittedCoatingQty}`);
  console.log(`  Expected: 2000, Got: ${newStockCoatedQty}`);
  
  if (newStockCoatedQty === 2000) {
    console.log('✓ T1 PASSED: stockCoatedQty correctly calculated as 2000');
    return true;
  } else {
    console.log(`✗ T1 FAILED: Expected 2000, got ${newStockCoatedQty}`);
    return false;
  }
}

/**
 * T2: Row without stockCoatedQty initially.
 * Add 1000 in app.
 * Result: screen, stockCoatedQty, and allocation all go up by 1000
 */
async function testT2() {
  console.log('\n=== T2: Old row (no stockCoatedQty) - add 1000 ===');
  
  // Create old-style row without stockCoatedQty
  const testRow = new LacquerPlan({
    planDate: new Date(),
    bottleName: 'TEST-BOTTLE-T2',
    companyId: new mongoose.Types.ObjectId(),
    brandId: new mongoose.Types.ObjectId(),
    orderQty: 5000,
    coatingCompletedQty: 500,
    coatedQty: 500,
    // NO stockCoatedQty
    boxQty: 500,
    noOfBoxes: 10,
    balanceToMake: 4500,
    status: false,
    stockAllocation: [
      { companyId: new mongoose.Types.ObjectId(), qty: 500 }
    ]
  });
  
  await testRow.save();
  console.log('✓ Created old-style row WITHOUT stockCoatedQty');
  
  // Simulate user adding 1000
  const submittedCoatingQty = 1500; // 500 + 1000
  
  const { newStockCoatedQty, delta } = computeDeltaStockCoatedQty(testRow, submittedCoatingQty);
  console.log(`Delta computed: delta=${delta}, newStockCoatedQty=${newStockCoatedQty}`);
  console.log(`  Raw coating: ${getCoatingCompletedQty(testRow)}`);
  console.log(`  Has stockCoatedQty: ${testRow.stockCoatedQty !== undefined}`);
  console.log(`  Submitted: ${submittedCoatingQty}`);
  console.log(`  Expected: 1500 (from submitted), Got: ${newStockCoatedQty}`);
  
  if (newStockCoatedQty === 1500) {
    console.log('✓ T2 PASSED: Old row uses submitted value');
    return true;
  } else {
    console.log(`✗ T2 FAILED: Expected 1500, got ${newStockCoatedQty}`);
    return false;
  }
}

/**
 * T3: Reduce coating by 500.
 * Result: stockCoatedQty reduces by 500
 */
async function testT3() {
  console.log('\n=== T3: Reduce coating by 500 ===');
  
  // Create test row
  const testRow = new LacquerPlan({
    planDate: new Date(),
    bottleName: 'TEST-BOTTLE-T3',
    companyId: new mongoose.Types.ObjectId(),
    brandId: new mongoose.Types.ObjectId(),
    orderQty: 5000,
    coatingCompletedQty: 2000,
    coatedQty: 2000,
    stockCoatedQty: 2000,
    boxQty: 500,
    noOfBoxes: 10,
    balanceToMake: 3000,
    status: false,
    stockAllocation: [
      { companyId: new mongoose.Types.ObjectId(), qty: 2000 }
    ]
  });
  
  await testRow.save();
  console.log('✓ Created test row with stockCoatedQty=2000');
  
  // User reduces by 500
  const submittedCoatingQty = 1500; // 2000 - 500
  
  const { newStockCoatedQty, delta } = computeDeltaStockCoatedQty(testRow, submittedCoatingQty);
  console.log(`Delta computed: delta=${delta}, newStockCoatedQty=${newStockCoatedQty}`);
  console.log(`  Raw coating: ${getCoatingCompletedQty(testRow)}`);
  console.log(`  Previous stock: ${getStockCoatedQty(testRow)}`);
  console.log(`  Submitted: ${submittedCoatingQty}`);
  console.log(`  Expected: 1500, Got: ${newStockCoatedQty}`);
  
  if (newStockCoatedQty === 1500) {
    console.log('✓ T3 PASSED: Reduction applied correctly');
    return true;
  } else {
    console.log(`✗ T3 FAILED: Expected 1500, got ${newStockCoatedQty}`);
    return false;
  }
}

/**
 * T4: Save without changes.
 * Result: Nothing changes
 */
async function testT4() {
  console.log('\n=== T4: Save without changes ===');
  
  // Create test row
  const testRow = new LacquerPlan({
    planDate: new Date(),
    bottleName: 'TEST-BOTTLE-T4',
    companyId: new mongoose.Types.ObjectId(),
    brandId: new mongoose.Types.ObjectId(),
    orderQty: 5000,
    coatingCompletedQty: 1500,
    coatedQty: 1500,
    stockCoatedQty: 1500,
    boxQty: 500,
    noOfBoxes: 10,
    balanceToMake: 3500,
    status: false,
    stockAllocation: [
      { companyId: new mongoose.Types.ObjectId(), qty: 1500 }
    ]
  });
  
  await testRow.save();
  console.log('✓ Created test row with stockCoatedQty=1500');
  
  // User saves without changing
  const submittedCoatingQty = 1500; // No change
  
  const { newStockCoatedQty, delta } = computeDeltaStockCoatedQty(testRow, submittedCoatingQty);
  console.log(`Delta computed: delta=${delta}, newStockCoatedQty=${newStockCoatedQty}`);
  console.log(`  Expected: 1500 (no change), Got: ${newStockCoatedQty}`);
  
  if (newStockCoatedQty === 1500 && delta === 0) {
    console.log('✓ T4 PASSED: No change detected and applied');
    return true;
  } else {
    console.log(`✗ T4 FAILED: Expected 1500 with delta=0, got ${newStockCoatedQty} with delta=${delta}`);
    return false;
  }
}

/**
 * T5: Multi-line allocation - add and check totals
 */
async function testT5() {
  console.log('\n=== T5: Multi-line allocation ===');
  
  const compId1 = new mongoose.Types.ObjectId();
  const compId2 = new mongoose.Types.ObjectId();
  
  // Create test row with 2-line allocation
  const testRow = new LacquerPlan({
    planDate: new Date(),
    bottleName: 'TEST-BOTTLE-T5',
    companyId: compId1,
    brandId: new mongoose.Types.ObjectId(),
    orderQty: 5000,
    coatingCompletedQty: 1000,
    coatedQty: 1000,
    stockCoatedQty: 1000,
    boxQty: 500,
    noOfBoxes: 10,
    balanceToMake: 4000,
    status: false,
    stockAllocation: [
      { companyId: compId1, qty: 600 },
      { companyId: compId2, qty: 400 }
    ]
  });
  
  await testRow.save();
  console.log('✓ Created test row with 2-line allocation (600+400=1000)');
  
  // Add 500
  const submittedCoatingQty = 1500;
  
  const { newStockCoatedQty, delta } = computeDeltaStockCoatedQty(testRow, submittedCoatingQty);
  const allocDelta = delta;
  
  // Apply delta to allocation
  const newAllocation = applyDeltaToStockAllocation(testRow.stockAllocation, testRow, allocDelta, 1000);
  const allocTotal = newAllocation.reduce((sum, a) => sum + (Number(a.qty) || 0), 0);
  
  console.log(`Delta: ${delta}, newStockCoatedQty: ${newStockCoatedQty}`);
  console.log(`Old allocation: ${testRow.stockAllocation.map(a => a.qty).join('+')}`);
  console.log(`New allocation: ${newAllocation.map(a => a.qty).join('+')}`);
  console.log(`Allocation total: ${allocTotal}, Expected: ${newStockCoatedQty}`);
  
  if (newStockCoatedQty === 1500 && allocTotal === 1500) {
    console.log('✓ T5 PASSED: Multi-line allocation updated correctly');
    return true;
  } else {
    console.log(`✗ T5 FAILED: Stock coated ${newStockCoatedQty}, Allocation total ${allocTotal}`);
    return false;
  }
}

/**
 * T6: Old row without stockCoatedQty
 */
async function testT6() {
  console.log('\n=== T6: Old row (no stockCoatedQty) ===');
  
  const testRow = new LacquerPlan({
    planDate: new Date(),
    bottleName: 'TEST-BOTTLE-T6',
    companyId: new mongoose.Types.ObjectId(),
    brandId: new mongoose.Types.ObjectId(),
    orderQty: 3000,
    coatingCompletedQty: 500,
    coatedQty: 500,
    // NO stockCoatedQty
    boxQty: 500,
    noOfBoxes: 6,
    balanceToMake: 2500,
    status: false
  });
  
  await testRow.save();
  console.log('✓ Created old row WITHOUT stockCoatedQty');
  
  // Test that it gets set from submitted value
  const submittedCoatingQty = 1500;
  const { newStockCoatedQty } = computeDeltaStockCoatedQty(testRow, submittedCoatingQty);
  
  console.log(`Submitted: ${submittedCoatingQty}, Result: ${newStockCoatedQty}`);
  
  if (newStockCoatedQty === submittedCoatingQty) {
    console.log('✓ T6 PASSED: Old row behaves as before (set from submitted)');
    return true;
  } else {
    console.log(`✗ T6 FAILED: Expected ${submittedCoatingQty}, got ${newStockCoatedQty}`);
    return false;
  }
}

async function runTests() {
  await connectDb();
  
  const results = {
    T1: await testT1(),
    T2: await testT2(),
    T3: await testT3(),
    T4: await testT4(),
    T5: await testT5(),
    T6: await testT6()
  };
  
  console.log('\n=== TEST SUMMARY ===');
  const passed = Object.values(results).filter(r => r).length;
  const total = Object.keys(results).length;
  
  for (const [test, result] of Object.entries(results)) {
    console.log(`${test}: ${result ? '✓ PASS' : '✗ FAIL'}`);
  }
  
  console.log(`\nTotal: ${passed}/${total} passed`);
  
  await disconnectDb();
  process.exit(passed === total ? 0 : 1);
}

runTests().catch(err => {
  console.error('Test error:', err);
  process.exit(1);
});
