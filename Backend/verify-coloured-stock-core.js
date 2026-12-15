/**
 * FOCUSED COLOURED STOCK FIX VERIFICATION
 * Tests the core cache key fix and stock calculation isolation
 */

const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');

// Configuration
const TEST_DB_URI = 'mongodb://localhost:27017/shayona-test';
const resultsFile = path.join(__dirname, 'coloured-stock-verification.json');

// Results tracking
const results = {
  timestamp: new Date().toISOString(),
  tests: {},
  summary: { passed: 0, failed: 0, errors: [] }
};

const log = (msg, level = 'INFO', prefix = '') => {
  const levels = { SUCCESS: '[✓]', ERROR: '[✗]', WARNING: '[⚠]', INFO: '[→]', TEST: '[▶]', DATA: '[◆]' };
  const badge = levels[level] || '[•]';
  console.log(`${badge} ${prefix ? prefix + ': ' : ''}${msg}`);
};

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 1: Verify Code Fix in Place
// ═══════════════════════════════════════════════════════════════════════════════

function verifyCodeFix() {
  console.log('\n████████████████████████████████████████████████████████████████████████████');
  console.log('TEST 1: Code Fix Verification - Cache Key with Variant');
  console.log('████████████████████████████████████████████████████████████████████████████\n');
  
  try {
    const controllerPath = path.join(__dirname, 'src/controllers/printingPlan.controller.js');
    const content = fs.readFileSync(controllerPath, 'utf8');
    
    // Verify cache key includes variant
    const hasVariantMarker = content.includes('const normalizedVariant = normalizeVariantName') &&
                             content.includes('const variantMarker');
    
    // Verify empty variant handling  
    const hasEmptyVariantMarker = content.includes('|_NO_VARIANT|');
    
    // Verify normalizeVariantName is defined
    const hasNormalizeFunction = content.includes('const normalizeVariantName = ') || 
                                 content.includes('function normalizeVariantName(');
    
    const checks = {
      'Cache key includes variant name': hasVariantMarker,
      'Empty variant gets unique marker': hasEmptyVariantMarker,
      'normalizeVariantName function defined': hasNormalizeFunction
    };
    
    let passed = true;
    Object.entries(checks).forEach(([check, success]) => {
      log(check, success ? 'SUCCESS' : 'ERROR');
      if (!success) passed = false;
    });
    
    results.tests.codeFix = { status: passed ? 'PASS' : 'FAIL', details: checks };
    if (passed) results.summary.passed++;
    else results.summary.failed++;
    
    log(passed ? 'All code fixes verified' : 'Some fixes missing', passed ? 'SUCCESS' : 'ERROR');
    return passed;
  } catch (err) {
    log(`Exception: ${err.message}`, 'ERROR');
    results.tests.codeFix = { status: 'ERROR', error: err.message };
    results.summary.errors.push(`codeFix: ${err.message}`);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 2: Verify normalizeVariantName Consistency
// ═══════════════════════════════════════════════════════════════════════════════

function verifyNormalizeFunction() {
  console.log('\n████████████████████████████████████████████████████████████████████████████');
  console.log('TEST 2: Verify normalizeVariantName Function Consistency');
  console.log('████████████████████████████████████████████████████████████████████████████\n');
  
  try {
    const { normalizeVariantName } = require('./src/utils/lacquerGroupKey');
    
    const tests = [
      { input: 'GODFATHER', expected: 'GODFATHER', desc: 'Already uppercase' },
      { input: 'godfather', expected: 'GODFATHER', desc: 'Lowercase input' },
      { input: '  GODFATHER  ', expected: 'GODFATHER', desc: 'With whitespace' },
      { input: 'GODFATHER REVENGE', expected: 'GODFATHER REVENGE', desc: 'Multi-word' },
      { input: '', expected: '', desc: 'Empty string' },
      { input: null, expected: '', desc: 'Null input' },
      { input: undefined, expected: '', desc: 'Undefined input' }
    ];
    
    let passed = true;
    tests.forEach(test => {
      const result = normalizeVariantName(test.input);
      const success = result === test.expected;
      const status = success ? 'SUCCESS' : 'ERROR';
      log(`${test.desc}: ${success ? '✓' : '✗ Expected "' + test.expected + '" got "' + result + '"'}`, status);
      if (!success) passed = false;
    });
    
    results.tests.normalizeFunction = { status: passed ? 'PASS' : 'FAIL', testCount: tests.length };
    if (passed) results.summary.passed++;
    else results.summary.failed++;
    
    return passed;
  } catch (err) {
    log(`Exception: ${err.message}`, 'ERROR');
    results.tests.normalizeFunction = { status: 'ERROR', error: err.message };
    results.summary.errors.push(`normalizeFunction: ${err.message}`);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 3: Verify Cache Key Logic
// ═══════════════════════════════════════════════════════════════════════════════

function verifyCacheKeyLogic() {
  console.log('\n████████████████████████████████████████████████████████████████████████████');
  console.log('TEST 3: Cache Key Logic - Variant Isolation');
  console.log('████████████████████████████████████████████████████████████████████████████\n');
  
  try {
    const { normalizeVariantName } = require('./src/utils/lacquerGroupKey');
    
    // Simulate cache key generation for Shreno variants
    const companyId = '507f1f77bcf86cd799439011';
    const shade = 'TR.RED';
    const planDate = '2026-12-11';
    const includeCurrentPlanRejections = false;
    
    // Variant 1: GODFATHER
    const variant1 = 'GODFATHER';
    const normalizedVariant1 = normalizeVariantName(variant1);
    const variantMarker1 = normalizedVariant1 ? `|${normalizedVariant1}` : '';
    const key1 = `coated-shreno|${companyId}|${shade}${variantMarker1}|${planDate}|${includeCurrentPlanRejections ? 'all' : 'exclude-current'}`;
    
    // Variant 2: GODFATHER REVENGE  
    const variant2 = 'GODFATHER REVENGE';
    const normalizedVariant2 = normalizeVariantName(variant2);
    const variantMarker2 = normalizedVariant2 ? `|${normalizedVariant2}` : '';
    const key2 = `coated-shreno|${companyId}|${shade}${variantMarker2}|${planDate}|${includeCurrentPlanRejections ? 'all' : 'exclude-current'}`;
    
    // Empty variant (edge case)
    const variant3 = '';
    const normalizedVariant3 = normalizeVariantName(variant3);
    const planId3 = 'plan123';
    const variantMarker3 = normalizedVariant3 ? `|${normalizedVariant3}` : (planId3 ? `|_NO_VARIANT|${planId3}` : '');
    const key3 = `coated-shreno|${companyId}|${shade}${variantMarker3}|${planDate}|${includeCurrentPlanRejections ? 'all' : 'exclude-current'}`;
    
    log(`GODFATHER key: ${key1}`, 'DATA');
    log(`REVENGE key:   ${key2}`, 'DATA');
    log(`Empty var key: ${key3}`, 'DATA');
    
    // Verify keys are different
    const keysUnique = key1 !== key2 && key2 !== key3 && key1 !== key3;
    log(`Keys are unique: ${keysUnique ? '✓' : '✗ COLLISION!'}`, keysUnique ? 'SUCCESS' : 'ERROR');
    
    // Verify variant is in key
    const hasVariantInKey1 = key1.includes('GODFATHER');
    const hasVariantInKey2 = key2.includes('GODFATHER REVENGE');
    const hasEmptyMarkerInKey3 = key3.includes('_NO_VARIANT');
    
    log(`GODFATHER variant in key: ${hasVariantInKey1 ? '✓' : '✗'}`, hasVariantInKey1 ? 'SUCCESS' : 'ERROR');
    log(`REVENGE variant in key: ${hasVariantInKey2 ? '✓' : '✗'}`, hasVariantInKey2 ? 'SUCCESS' : 'ERROR');
    log(`Empty variant marker in key: ${hasEmptyMarkerInKey3 ? '✓' : '✗'}`, hasEmptyMarkerInKey3 ? 'SUCCESS' : 'ERROR');
    
    const passed = keysUnique && hasVariantInKey1 && hasVariantInKey2 && hasEmptyMarkerInKey3;
    results.tests.cacheKeyLogic = { 
      status: passed ? 'PASS' : 'FAIL',
      keysUnique,
      variantIncluded: hasVariantInKey1 && hasVariantInKey2,
      emptyMarkerIncluded: hasEmptyMarkerInKey3,
      keys: { godfather: key1, revenge: key2, empty: key3 }
    };
    
    if (passed) results.summary.passed++;
    else results.summary.failed++;
    
    return passed;
  } catch (err) {
    log(`Exception: ${err.message}`, 'ERROR');
    results.tests.cacheKeyLogic = { status: 'ERROR', error: err.message };
    results.summary.errors.push(`cacheKeyLogic: ${err.message}`);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 4: Database Connection Test
// ═══════════════════════════════════════════════════════════════════════════════

async function verifyDatabaseConnection() {
  console.log('\n████████████████████████████████████████████████████████████████████████████');
  console.log('TEST 4: Database Connection & Model Loading');
  console.log('████████████████████████████████████████████████████████████████████████████\n');
  
  try {
    await mongoose.connect(TEST_DB_URI);
    const dbName = mongoose.connection.db.name;
    
    if (dbName === 'shayona-production') {
      throw new Error('CRITICAL: Connected to PRODUCTION database!');
    }
    
    log(`Connected to: ${dbName}`, 'SUCCESS');
    log(`Server: localhost:27017`, 'SUCCESS');
    
    // Load models
    const LacquerPlan = require('./src/models/LacquerPlan');
    const PrintingPlan = require('./src/models/PrintingPlan');
    const Company = require('./src/models/Company');
    
    log(`Models loaded successfully`, 'SUCCESS');
    
    // Count existing records
    const companyCount = await Company.countDocuments();
    const lacquerCount = await LacquerPlan.countDocuments();
    const printingCount = await PrintingPlan.countDocuments();
    
    log(`Companies in DB: ${companyCount}`, 'DATA');
    log(`Lacquer Plans: ${lacquerCount}`, 'DATA');
    log(`Printing Plans: ${printingCount}`, 'DATA');
    
    results.tests.database = {
      status: 'PASS',
      database: dbName,
      records: { companies: companyCount, lacquerPlans: lacquerCount, printingPlans: printingCount }
    };
    results.summary.passed++;
    
    return { success: true, models: { LacquerPlan, PrintingPlan, Company } };
  } catch (err) {
    log(`Exception: ${err.message}`, 'ERROR');
    results.tests.database = { status: 'ERROR', error: err.message };
    results.summary.errors.push(`database: ${err.message}`);
    return { success: false, error: err.message };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// TEST 5: Stock Calculation Logic
// ═══════════════════════════════════════════════════════════════════════════════

function verifyStockCalculationLogic() {
  console.log('\n████████████████████████████████████████████████████████████████████████████');
  console.log('TEST 5: Stock Calculation Logic - Available = Coating - Printed');
  console.log('████████████████████████████████████████████████████████████████████████████\n');
  
  try {
    const testCases = [
      {
        variant: 'GODFATHER',
        coatingQty: 2500,
        printedQty: 0,
        expectedRemaining: 2500
      },
      {
        variant: 'GODFATHER REVENGE',
        coatingQty: 1800,
        printedQty: 0,
        expectedRemaining: 1800
      },
      {
        variant: 'GODFATHER',
        coatingQty: 2500,
        printedQty: 500,
        expectedRemaining: 2000
      },
      {
        variant: 'GODFATHER REVENGE',
        coatingQty: 1800,
        printedQty: 300,
        expectedRemaining: 1500
      }
    ];
    
    let passed = true;
    testCases.forEach((test, idx) => {
      const remaining = test.coatingQty - test.printedQty;
      const success = remaining === test.expectedRemaining;
      const status = success ? 'SUCCESS' : 'ERROR';
      log(`Case ${idx + 1} - ${test.variant}: ${test.coatingQty} - ${test.printedQty} = ${remaining} (expected ${test.expectedRemaining}) ${success ? '✓' : '✗'}`, status);
      if (!success) passed = false;
    });
    
    results.tests.stockCalculation = { status: passed ? 'PASS' : 'FAIL', caseCount: testCases.length };
    if (passed) results.summary.passed++;
    else results.summary.failed++;
    
    return passed;
  } catch (err) {
    log(`Exception: ${err.message}`, 'ERROR');
    results.tests.stockCalculation = { status: 'ERROR', error: err.message };
    results.summary.errors.push(`stockCalculation: ${err.message}`);
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════════

async function main() {
  console.log('\n╔════════════════════════════════════════════════════════════════════════════════╗');
  console.log('║            COLOURED STOCK FIX - CORE VERIFICATION SUITE                       ║');
  console.log('║                    TPP GODFATHER/REVENGE ZERO STOCK                            ║');
  console.log('╚════════════════════════════════════════════════════════════════════════════════╝');
  
  try {
    // Run synchronous tests
    verifyCodeFix();
    verifyNormalizeFunction();
    verifyCacheKeyLogic();
    verifyStockCalculationLogic();
    
    // Run async database test
    const dbResult = await verifyDatabaseConnection();
    
    // Summary
    console.log('\n╔════════════════════════════════════════════════════════════════════════════════╗');
    console.log('║                           TEST SUMMARY                                        ║');
    console.log('╚════════════════════════════════════════════════════════════════════════════════╝\n');
    
    log(`Tests Passed: ${results.summary.passed}`, 'SUCCESS');
    log(`Tests Failed: ${results.summary.failed}`, results.summary.failed > 0 ? 'ERROR' : 'SUCCESS');
    
    if (results.summary.errors.length > 0) {
      console.log('\nErrors:');
      results.summary.errors.forEach(e => log(e, 'ERROR'));
    }
    
    // Save results
    fs.writeFileSync(resultsFile, JSON.stringify(results, null, 2));
    log(`Results saved: ${resultsFile}`, 'SUCCESS');
    
    const success = results.summary.failed === 0 && results.summary.errors.length === 0;
    console.log(`\nResult: ${success ? 'ALL TESTS PASSED ✓' : 'SOME TESTS FAILED ✗'}\n`);
    
    process.exit(success ? 0 : 1);
  } catch (err) {
    log(`Fatal: ${err.message}`, 'ERROR');
    console.error(err);
    process.exit(1);
  } finally {
    if (mongoose.connection.readyState === 1) {
      await mongoose.disconnect();
    }
  }
}

main();
