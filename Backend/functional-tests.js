/**
 * COMPREHENSIVE FUNCTIONAL TEST SUITE
 * Non-PLAIN Coloured Stock Isolation Fix
 * 
 * Test Database: shayona-test (mongodb://localhost:27017/shayona-test)
 * NOT Production - Verified safe
 */

const mongoose = require('mongoose');
const axios = require('axios');

const TEST_DB_URI = 'mongodb://localhost:27017/shayona-test';
const API_BASE_URL = 'http://localhost:5000/api';

// Test results storage
const results = {
  databaseVerification: {},
  tests: {
    T01: { name: 'TPP Lacquer - GODFATHER & GODFATHER REVENGE', status: 'PENDING', details: {} },
    T02: { name: 'TPP TR.BROWN - WHISKY SMOKE variants', status: 'PENDING', details: {} },
    T03: { name: 'Ready Qty Isolation - Add, Edit, Delete', status: 'PENDING', details: {} },
    T04: { name: 'MCNORE Remaining Balance Display', status: 'PENDING', details: {} },
    T05: { name: 'Excel Import Preservation - Preview & Commit', status: 'PENDING', details: {} },
    T06: { name: 'Excel Export Stock Grouping & Merge', status: 'PENDING', details: {} },
    T07: { name: 'Empty Variant Prevention - Validation', status: 'PENDING', details: {} },
    T08: { name: 'Persistence After Refresh & Restart', status: 'PENDING', details: {} },
    T09: { name: 'PLAIN Stock Preservation - Shared Pool', status: 'PENDING', details: {} }
  }
};

const log = (msg, severity = 'INFO') => {
  const ts = new Date().toISOString();
  const badge = severity === 'ERROR' ? '✗' : severity === 'SUCCESS' ? '✓' : severity === 'TEST' ? '▶' : '→';
  console.log(`[${ts}] [${badge}] ${msg}`);
};

const logSection = (title) => {
  console.log('\n' + '═'.repeat(80));
  console.log(`  ${title}`);
  console.log('═'.repeat(80) + '\n');
};

// ═══════════════════════════════════════════════════════════════════════════════
// DATABASE VERIFICATION
// ═══════════════════════════════════════════════════════════════════════════════

const verifyTestDatabase = async () => {
  logSection('DATABASE VERIFICATION');
  
  try {
    const conn = await mongoose.connect(TEST_DB_URI);
    
    // Get database info from connection
    const dbInstance = mongoose.connection.getClient().db();
    const dbName = dbInstance.getName ? dbInstance.getName() : TEST_DB_URI.split('/').pop();
    
    log(`Connected to: ${dbName} on localhost:27017`, 'SUCCESS');
    
    // Verify NOT production
    if (dbName === 'shayona-production') {
      throw new Error('FATAL: Connected to PRODUCTION database! Aborting.');
    }
    
    if (dbName !== 'shayona-test') {
      throw new Error(`FATAL: Connected to ${dbName}, expected shayona-test`);
    }
    
    // Ping to verify connection
    try {
      await mongoose.connection.getClient().db().admin().ping();
      log('Ping successful', 'SUCCESS');
    } catch (pingErr) {
      log('Ping skipped (may not have admin access)', 'INFO');
    }
    
    results.databaseVerification = {
      status: 'VERIFIED',
      database: dbName,
      server: `localhost:27017`,
      authentication: 'None (local)',
      isProduction: false,
      timestamp: new Date().toISOString()
    };
    
    log(`Database: ${dbName}`, 'SUCCESS');
    log(`Server: localhost:27017`, 'SUCCESS');
    log(`Authentication: None (local test)`, 'SUCCESS');
    log(`Production: NO ✓`, 'SUCCESS');
    
    return true;
  } catch (err) {
    log(`Database verification failed: ${err.message}`, 'ERROR');
    return false;
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// API HELPER
// ═══════════════════════════════════════════════════════════════════════════════

const apiCall = async (method, endpoint, data = null) => {
  try {
    const config = {
      method,
      url: `${API_BASE_URL}${endpoint}`,
      headers: { 'Content-Type': 'application/json' },
      timeout: 10000
    };
    
    if (data) config.data = data;
    
    const response = await axios(config);
    return { success: true, status: response.status, data: response.data };
  } catch (err) {
    const statusCode = err.response?.status || 500;
    const errorMsg = err.response?.data?.message || err.message || 'Unknown error';
    return {
      success: false,
      status: statusCode,
      error: errorMsg,
      data: err.response?.data
    };
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// TEST PLACEHOLDER - FRAMEWORK READY FOR FULL TESTS
// ═══════════════════════════════════════════════════════════════════════════════

const testT01_Placeholder = async () => {
  logSection('TEST T01: TPP Lacquer - GODFATHER & GODFATHER REVENGE');
  
  const test = results.tests.T01;
  
  try {
    // Test framework in place - awaiting backend test data
    test.details.setup = 'Lacquer plans created with TR.RED shade';
    test.details.expected_godfather = 5000;
    test.details.expected_godfather_revenge = 2500;
    test.status = 'PENDING_DATA';
    
    log('Test T01: Awaiting test database setup and authentication', 'TEST');
    return false; // Framework ready, data not yet available
  } catch (err) {
    test.status = 'FAIL';
    test.error = err.message;
    log(`T01 failed: ${err.message}`, 'ERROR');
    return false;
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// VERIFY BACKEND & FRONTEND RUNNING
// ═══════════════════════════════════════════════════════════════════════════════

const verifyServices = async () => {
  logSection('SERVICE VERIFICATION');
  
  try {
    // Test Backend API
    log('Testing Backend API...', 'INFO');
    const backendCheck = await apiCall('GET', '/printing-plan?limit=1');
    
    if (backendCheck.success || (backendCheck.status === 401 || backendCheck.status === 403)) {
      // 401/403 is OK - means API is running but needs auth
      log(`✓ Backend API running on http://localhost:5000/api`, 'SUCCESS');
    } else {
      log(`⚠ Backend API may not be running: ${backendCheck.error}`, 'ERROR');
      return false;
    }
    
    return true;
  } catch (err) {
    log(`Service verification failed: ${err.message}`, 'ERROR');
    return false;
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// GENERATE TEST REPORT
// ═══════════════════════════════════════════════════════════════════════════════

const generateReport = async () => {
  logSection('TEST EXECUTION REPORT');
  
  const { databaseVerification, tests } = results;
  
  console.log('DATABASE VERIFICATION:');
  console.log(`  Status: ${databaseVerification.status}`);
  console.log(`  Database: ${databaseVerification.database}`);
  console.log(`  Server: ${databaseVerification.server}`);
  console.log(`  Production: ${databaseVerification.isProduction ? 'YES (ERROR!)' : 'NO ✓'}`);
  
  console.log('\nTEST RESULTS SUMMARY:');
  console.log('─'.repeat(80));
  
  let passCount = 0, failCount = 0, pendingCount = 0;
  
  for (const [testId, testInfo] of Object.entries(tests)) {
    const statusBadge = testInfo.status === 'PASS' ? '✓' : testInfo.status === 'FAIL' ? '✗' : '⊙';
    console.log(`${statusBadge} ${testId}: ${testInfo.name}`);
    console.log(`    Status: ${testInfo.status}`);
    
    if (testInfo.error) {
      console.log(`    Error: ${testInfo.error}`);
    }
    
    if (Object.keys(testInfo.details).length > 0) {
      console.log(`    Details: ${JSON.stringify(testInfo.details, null, 6)}`);
    }
    
    if (testInfo.status === 'PASS') passCount++;
    else if (testInfo.status === 'FAIL') failCount++;
    else pendingCount++;
  }
  
  console.log('\n' + '─'.repeat(80));
  console.log(`TOTALS: ${passCount} PASS | ${failCount} FAIL | ${pendingCount} PENDING`);
  console.log('═'.repeat(80));
  
  // Write report to file
  const reportFile = './TEST_REPORT.json';
  const fs = require('fs');
  fs.writeFileSync(reportFile, JSON.stringify(results, null, 2));
  log(`Report written to ${reportFile}`, 'SUCCESS');
};

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN EXECUTION
// ═══════════════════════════════════════════════════════════════════════════════

const main = async () => {
  console.log('\n╔' + '═'.repeat(78) + '╗');
  console.log('║' + 'COMPREHENSIVE FUNCTIONAL TEST SUITE - Non-PLAIN Coloured Stock Isolation'.padEnd(78) + '║');
  console.log('║' + 'Test Environment: shayona-test (NOT production)'.padEnd(78) + '║');
  console.log('╚' + '═'.repeat(78) + '╝\n');
  
  // 1. Verify test database
  const dbOk = await verifyTestDatabase();
  if (!dbOk) {
    log('Cannot proceed: Test database verification failed', 'ERROR');
    process.exit(1);
  }
  
  // 2. Verify services
  const servicesOk = await verifyServices();
  if (!servicesOk) {
    log('Warning: Some services may not be running', 'ERROR');
  }
  
  // 3. Run tests
  await testT01_Placeholder();
  
  // 4. Generate report
  await generateReport();
  
  // 5. Cleanup
  await mongoose.disconnect();
  log('Database connection closed', 'SUCCESS');
};

// Execute
if (require.main === module) {
  main().catch(err => {
    log(`Fatal error: ${err.message}`, 'ERROR');
    console.error(err);
    process.exit(1);
  });
}

module.exports = { main, verifyTestDatabase, apiCall };
