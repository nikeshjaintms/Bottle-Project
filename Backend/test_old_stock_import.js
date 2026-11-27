/**
 * Test OLD STOCK row handling with bottle lookup fix.
 * 
 * The OLD STOCK row is a special case that should:
 * 1. Resolve the bottle from the sheet name (not from the OLD STOCK text in column D)
 * 2. Use company filtering like any other row
 * 3. Show as VALID when the bottle is found
 */

const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');
const xlsx = require('xlsx');
const Company = require('./src/models/Company');
const Brand = require('./src/models/Brand');
const BottleSpec = require('./src/models/Bottlespecs');
const { getImportMasterBottles } = require('./src/utils/getImportMasterBottles');
const { matchBottleNameFromMaster } = require('./src/utils/bottleMatching');

let testResults = {
    passed: 0,
    failed: 0,
    tests: []
};

function logTest(name, passed, expected, actual, details = '') {
    testResults.tests.push({
        name,
        passed,
        expected,
        actual,
        details
    });
    if (passed) {
        testResults.passed++;
        console.log(`✓ ${name}`);
    } else {
        testResults.failed++;
        console.log(`✗ ${name}`);
        console.log(`  Expected: ${expected}`);
        console.log(`  Actual: ${actual}`);
        if (details) console.log(`  Details: ${details}`);
    }
}

async function setup() {
    try {
        const mongoUri = process.env.MONGO_URI || 'mongodb://localhost:27017/shayona-test';
        console.log(`Connecting to MongoDB...`);
        
        await mongoose.connect(mongoUri);
        console.log('Connected to MongoDB');

        // Clear existing test data
        await Company.deleteMany({});
        await Brand.deleteMany({});
        await BottleSpec.deleteMany({});

        // Create companies
        console.log('Creating test companies...');
        const companies = {};
        const companyNames = ['MAHEK GLASS', 'MCNORE'];
        for (const compName of companyNames) {
            const comp = await Company.create({ name: compName });
            companies[compName] = comp;
        }

        // Create brands
        console.log('Creating test brands...');
        const brands = {};
        const brandMappings = [
            { company: 'MAHEK GLASS', brand: 'LEE COOPER' },
            { company: 'MCNORE', brand: 'SECRET TEMPTATION' }
        ];
        
        for (const { company, brand } of brandMappings) {
            const b = await Brand.create({
                companyId: companies[company]._id,
                name: brand
            });
            brands[`${company}:${brand}`] = b;
        }

        // Create bottles
        console.log('Creating test bottles...');
        const bottles = {};
        const bottleMappings = [
            { company: 'MAHEK GLASS', brand: 'LEE COOPER', name: '30 ML MONOLITH', code: 'LEE02' },
            { company: 'MCNORE', brand: 'SECRET TEMPTATION', name: '30 ML MONOLITH', code: 'Sec04' }
        ];
        
        for (const { company, brand, name, code } of bottleMappings) {
            const bottle = await BottleSpec.create({
                bottleName: name,
                code: code,
                brandId: brands[`${company}:${brand}`]._id,
                companyId: companies[company]._id,
                status: true
            });
            bottles[`${company}:${name}`] = bottle;
        }

        return { companies, brands, bottles };
    } catch (error) {
        console.error('Setup failed:', error);
        process.exit(1);
    }
}

async function runTests(companies, brands, bottles) {
    console.log('\n' + '='.repeat(60));
    console.log('Testing OLD STOCK Row Bottle Lookup');
    console.log('='.repeat(60) + '\n');

    // Test 1: OLD STOCK row should use sheet name for bottle resolution
    console.log('\nTest 1: OLD STOCK row resolution via sheet name (MAHEK GLASS)');
    const mahekBottles = await getImportMasterBottles(companies['MAHEK GLASS']._id);
    
    // Sheet name is "30 ML MONOLITH" - this is used for OLD STOCK rows
    const sheetMatch = matchBottleNameFromMaster('30 ML MONOLITH', mahekBottles);
    console.log(`  Sheet name: "30 ML MONOLITH"`);
    console.log(`  Match result: ${sheetMatch.unmatched ? 'UNMATCHED' : 'MATCHED'}`);
    console.log(`  Matched bottle: ${sheetMatch.plainBottleName}`);
    console.log(`  Match method: ${sheetMatch.matchMethod}`);
    
    logTest('OLD STOCK sheet resolution for MAHEK',
        !sheetMatch.unmatched && sheetMatch.matchMethod === 'EXACT',
        'EXACT match for 30 ML MONOLITH',
        `${sheetMatch.unmatched ? 'UNMATCHED' : 'MATCHED'} via ${sheetMatch.matchMethod}`
    );

    // Test 2: Same bottle for MCNORE should resolve differently
    console.log('\nTest 2: OLD STOCK row resolution via sheet name (MCNORE)');
    const mcnoreBottles = await getImportMasterBottles(companies['MCNORE']._id);
    const mcnoreMatch = matchBottleNameFromMaster('30 ML MONOLITH', mcnoreBottles);
    console.log(`  Sheet name: "30 ML MONOLITH"`);
    console.log(`  Match result: ${mcnoreMatch.unmatched ? 'UNMATCHED' : 'MATCHED'}`);
    console.log(`  Matched bottle: ${mcnoreMatch.plainBottleName}`);
    
    logTest('OLD STOCK sheet resolution for MCNORE',
        !mcnoreMatch.unmatched && mcnoreMatch.matchMethod === 'EXACT',
        'EXACT match for 30 ML MONOLITH',
        `${mcnoreMatch.unmatched ? 'UNMATCHED' : 'MATCHED'} via ${mcnoreMatch.matchMethod}`
    );

    // Verify they're different bottles
    logTest('OLD STOCK resolves to different bottles by company',
        sheetMatch.bottleId !== mcnoreMatch.bottleId,
        'Different bottle IDs',
        `MAHEK: ${sheetMatch.bottleId}, MCNORE: ${mcnoreMatch.bottleId}`
    );

    // Test 3: OLD STOCK text in column D should NOT be used for matching
    console.log('\nTest 3: OLD STOCK text should not cause matching issues');
    const oldStockMatch = matchBottleNameFromMaster('OLD STOCK', mahekBottles);
    console.log(`  Searching for: "OLD STOCK"`);
    console.log(`  Match result: ${oldStockMatch.unmatched ? 'UNMATCHED' : 'MATCHED'}`);
    
    logTest('OLD STOCK text does not match a bottle',
        oldStockMatch.unmatched,
        'Should be unmatched',
        oldStockMatch.unmatched ? 'UNMATCHED (correct)' : `MATCHED to ${oldStockMatch.plainBottleName} (wrong!)`
    );

    // Test 4: Sheet-level OLD STOCK row validation
    console.log('\nTest 4: Sheet-level OLD STOCK row would be VALID when sheet bottle is found');
    const isValid = !sheetMatch.unmatched;
    console.log(`  Sheet name matches a bottle: ${!sheetMatch.unmatched}`);
    console.log(`  Bottle code: ${bottles['MAHEK GLASS:30 ML MONOLITH'].code}`);
    
    logTest('OLD STOCK row validation status',
        isValid,
        'Should be VALID (bottle found)',
        isValid ? 'VALID (bottle found)' : 'INVALID (bottle not found)'
    );
}

async function cleanup() {
    console.log('\n' + '='.repeat(60));
    console.log('Cleaning up...');
    console.log('='.repeat(60) + '\n');

    try {
        await mongoose.connection.close();
        console.log('Disconnected from MongoDB');
    } catch (error) {
        console.error('Cleanup failed:', error);
    }
}

async function main() {
    try {
        const { companies, brands, bottles } = await setup();
        await runTests(companies, brands, bottles);
        
        console.log('\n' + '='.repeat(60));
        console.log('Test Results Summary');
        console.log('='.repeat(60));
        console.log(`Passed: ${testResults.passed}`);
        console.log(`Failed: ${testResults.failed}`);
        console.log(`Total: ${testResults.passed + testResults.failed}`);
        console.log('='.repeat(60) + '\n');

        if (testResults.failed > 0) {
            console.log('Failed tests:');
            testResults.tests.filter(t => !t.passed).forEach(t => {
                console.log(`  - ${t.name}: ${t.actual}`);
            });
        }

        await cleanup();
        process.exit(testResults.failed > 0 ? 1 : 0);
    } catch (error) {
        console.error('Test failed:', error);
        await cleanup();
        process.exit(1);
    }
}

main();
