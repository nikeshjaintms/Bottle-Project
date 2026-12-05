/**
 * Tests for Washing Normalizer Utility
 */

const { normalizeWashingVariant, hasWashingSuffix, formatDisplayBottleName } = require('../washingNormalizer');

// Test normalizeWashingVariant
console.log('Testing normalizeWashingVariant...');

const testCases = [
  {
    input: '20 ML SAAB-WASHING',
    expected: { baseBottleName: '20 ML SAAB', isWashing: true }
  },
  {
    input: '20 ML SAAB - WASHING',
    expected: { baseBottleName: '20 ML SAAB', isWashing: true }
  },
  {
    input: '20 ML SAAB (WASHING)',
    expected: { baseBottleName: '20 ML SAAB', isWashing: true }
  },
  {
    input: '20 ML SAAB /WASHING',
    expected: { baseBottleName: '20 ML SAAB', isWashing: true }
  },
  {
    input: '20 ML SAAB_WASHING',
    expected: { baseBottleName: '20 ML SAAB', isWashing: true }
  },
  {
    input: '20 ML SAAB-WOSHING',
    expected: { baseBottleName: '20 ML SAAB', isWashing: true }
  },
  {
    input: '20 ML SAAB WASH ING',
    expected: { baseBottleName: '20 ML SAAB', isWashing: true }
  },
  {
    input: '20 ML SAAB',
    expected: { baseBottleName: '20 ML SAAB', isWashing: false }
  },
  {
    input: '20 ML AG SAAB',
    expected: { baseBottleName: '20 ML AG SAAB', isWashing: false }
  },
  {
    input: '',
    expected: { baseBottleName: '', isWashing: false }
  },
  {
    input: null,
    expected: { baseBottleName: '', isWashing: false }
  }
];

let passed = 0;
let failed = 0;

testCases.forEach((testCase, index) => {
  const result = normalizeWashingVariant(testCase.input);
  const isPass = JSON.stringify(result) === JSON.stringify(testCase.expected);
  
  if (isPass) {
    passed++;
    console.log(`✓ Test ${index + 1} passed: "${testCase.input}"`);
  } else {
    failed++;
    console.log(`✗ Test ${index + 1} failed: "${testCase.input}"`);
    console.log(`  Expected: ${JSON.stringify(testCase.expected)}`);
    console.log(`  Got: ${JSON.stringify(result)}`);
  }
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);

// Test hasWashingSuffix
console.log('\n\nTesting hasWashingSuffix...');

const hasWashingTests = [
  { input: '20 ML SAAB - WASHING', expected: true },
  { input: '20 ML SAAB-WASHING', expected: true },
  { input: '20 ML SAAB', expected: false },
  { input: '20 ML AG SAAB', expected: false },
  { input: '', expected: false }
];

let hpassed = 0;
let hfailed = 0;

hasWashingTests.forEach((testCase, index) => {
  const result = hasWashingSuffix(testCase.input);
  const isPass = result === testCase.expected;
  
  if (isPass) {
    hpassed++;
    console.log(`✓ Test ${index + 1} passed: "${testCase.input}"`);
  } else {
    hfailed++;
    console.log(`✗ Test ${index + 1} failed: "${testCase.input}"`);
    console.log(`  Expected: ${testCase.expected}`);
    console.log(`  Got: ${result}`);
  }
});

console.log(`\nResults: ${hpassed} passed, ${hfailed} failed`);

// Test formatDisplayBottleName
console.log('\n\nTesting formatDisplayBottleName...');

const formatTests = [
  { baseBottle: '20 ML SAAB', isWashing: true, expected: '20 ML SAAB - WASHING' },
  { baseBottle: '20 ML SAAB', isWashing: false, expected: '20 ML SAAB' },
  { baseBottle: '', isWashing: true, expected: '' },
  { baseBottle: null, isWashing: true, expected: '' }
];

let fpassed = 0;
let ffailed = 0;

formatTests.forEach((testCase, index) => {
  const result = formatDisplayBottleName(testCase.baseBottle, testCase.isWashing);
  const isPass = result === testCase.expected;
  
  if (isPass) {
    fpassed++;
    console.log(`✓ Test ${index + 1} passed`);
  } else {
    ffailed++;
    console.log(`✗ Test ${index + 1} failed`);
    console.log(`  Expected: "${testCase.expected}"`);
    console.log(`  Got: "${result}"`);
  }
});

console.log(`\nResults: ${fpassed} passed, ${ffailed} failed`);

console.log('\n\n========== SUMMARY ==========');
console.log(`Total: ${passed + hpassed + fpassed} passed, ${failed + hfailed + ffailed} failed`);

if (failed + hfailed + ffailed === 0) {
  console.log('All tests passed!');
  process.exit(0);
} else {
  console.log('Some tests failed!');
  process.exit(1);
}
