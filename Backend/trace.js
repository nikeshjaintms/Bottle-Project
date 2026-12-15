#!/usr/bin/env node
const axios = require('axios');
const { MongoClient, ObjectId } = require('mongodb');

const BASE_URL = 'http://localhost:5140/api';
const MONGO_URI = 'mongodb://localhost:27017/shayona-trace-copy';

const printingRowId = '6b20d26702196a1a6d47913b';
const lacquerRowId = '6b20d26702196a1a6d479135';

let client = null;
let db = null;
let token = null;

async function connectMongo() {
  try {
    client = new MongoClient(MONGO_URI);
    await client.connect();
    db = client.db('shayona-trace-copy');
    console.log('✓ Connected to MongoDB: shayona-trace-copy');
  } catch (error) {
    console.error('MongoDB connection error:', error.message);
    process.exit(1);
  }
}

async function loginAdmin() {
  try {
    const response = await axios.post(`${BASE_URL}/auth/login`, {
      email: 'admin@trace.local',
      password: 'admin123'
    });
    token = response.data.token;
    console.log('\n✓ Admin logged in');
  } catch (error) {
    console.error('Login error:', error.response?.data || error.message);
    process.exit(1);
  }
}

async function getPrintingRowStored() {
  try {
    const doc = await db.collection('printingplans').findOne({ _id: new ObjectId(printingRowId) });
    if (!doc) {
      console.error('Printing row not found');
      return null;
    }
    console.log('\n' + '='.repeat(60));
    console.log('PRINTING ROW', printingRowId, '(STORED FIELDS)');
    console.log('='.repeat(60));
    console.log('bottleName:', doc.bottleName);
    console.log('coatingShade:', doc.coatingShade);
    console.log('plainBottleStock:', doc.plainBottleStock);
    console.log('lacquerCoatingCompletedQty:', doc.lacquerCoatingCompletedQty);
    console.log('coatedQtyInitial:', doc.coatedQtyInitial);
    console.log('balanceToMake:', doc.balanceToMake);
    console.log('completed:', doc.completed);
    console.log('noOfBoxes:', doc.noOfBoxes);
    console.log('boxQty:', doc.boxQty);
    console.log('soldQty:', doc.soldQty);
    console.log('sentToReadyQty:', doc.sentToReadyQty);
    console.log('lacquerPlanId:', doc.lacquerPlanId);
    console.log('printingToBeDone:', doc.printingToBeDone);
    console.log('companyId:', doc.companyId);
    return doc;
  } catch (error) {
    console.error('Error fetching Printing row:', error.message);
    return null;
  }
}

async function getLacquerRowStored() {
  try {
    const doc = await db.collection('lacquerplans').findOne({ _id: new ObjectId(lacquerRowId) });
    if (!doc) {
      console.error('Lacquer row not found');
      return null;
    }
    console.log('\n' + '='.repeat(60));
    console.log('LACQUER ROW', lacquerRowId, '(STORED FIELDS)');
    console.log('='.repeat(60));
    console.log('bottleName:', doc.bottleName);
    console.log('coatingShade:', doc.coatingShade);
    console.log('coatedQtyInitial:', doc.coatedQtyInitial);
    console.log('coatingCompletedQty:', doc.coatingCompletedQty);
    console.log('coatedQty:', doc.coatedQty);
    console.log('balanceToMake:', doc.balanceToMake);
    console.log('completed:', doc.completed);
    console.log('noOfBoxes:', doc.noOfBoxes);
    console.log('boxQty:', doc.boxQty);
    console.log('soldQty:', doc.soldQty);
    console.log('companyId:', doc.companyId);
    console.log('qtyEntries count:', (doc.qtyEntries || []).length);
    if (doc.qtyEntries && doc.qtyEntries.length > 0) {
      console.log('First 3 qtyEntries:');
      doc.qtyEntries.slice(0, 3).forEach((e, i) => {
        console.log(`  [${i}] type: ${e.type}, subType: ${e.subType}, qty: ${e.qty}, rejectionQty: ${e.rejectionQty}`);
      });
    }
    return doc;
  } catch (error) {
    console.error('Error fetching Lacquer row:', error.message);
    return null;
  }
}

async function callPrintingListAPI() {
  try {
    console.log('\n' + '='.repeat(60));
    console.log('CALLING PRINTING LIST API');
    console.log('='.repeat(60));
    const response = await axios.get(`${BASE_URL}/printing`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const rows = response.data.data || response.data;
    const targetRow = Array.isArray(rows) ? rows.find(r => r._id === printingRowId) : null;
    if (targetRow) {
      console.log('Response fields for printing row:');
      console.log('plainBottleStock:', targetRow.plainBottleStock);
      console.log('coatedStockAvailable:', targetRow.coatedStockAvailable);
      console.log('plainStock:', targetRow.plainStock);
      console.log('livePlainStock:', targetRow.livePlainStock);
      console.log('availableStock:', targetRow.availableStock);
      console.log('balanceToMake:', targetRow.balanceToMake);
      console.log('completed:', targetRow.completed);
      console.log('lacquerCoatingCompletedQty:', targetRow.lacquerCoatingCompletedQty);
      return targetRow;
    } else {
      console.log('Row not found in API response');
      return null;
    }
  } catch (error) {
    console.error('Error calling Printing List API:', error.response?.data || error.message);
    return null;
  }
}

async function callPrintingEditAPI() {
  try {
    console.log('\n' + '='.repeat(60));
    console.log('CALLING PRINTING EDIT API');
    console.log('='.repeat(60));
    const response = await axios.get(`${BASE_URL}/printing/${printingRowId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const data = response.data.data || response.data;
    console.log('Response fields:');
    console.log('plainBottleStock:', data.plainBottleStock);
    console.log('plainBottleStockDisplay:', data.plainBottleStockDisplay);
    console.log('coatedStockAvailable:', data.coatedStockAvailable);
    console.log('balanceToMake:', data.balanceToMake);
    console.log('completed:', data.completed);
    console.log('lacquerCoatingCompletedQty:', data.lacquerCoatingCompletedQty);
    return data;
  } catch (error) {
    console.error('Error calling Printing Edit API:', error.response?.data || error.message);
    return null;
  }
}

async function callAddReadyPopupAPI() {
  try {
    console.log('\n' + '='.repeat(60));
    console.log('CALLING ADD READY POPUP PREVIEW API');
    console.log('='.repeat(60));
    const entryDate = '15-12-2026';
    const payload = { entryDate, readyQty: 2000 };
    console.log('Payload:', JSON.stringify(payload));
    
    const response = await axios.post(
      `${BASE_URL}/printing/${printingRowId}/preview-ready-qty`,
      payload,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const data = response.data.data || response.data;
    console.log('Response:');
    console.log(JSON.stringify(data, null, 2));
    return data;
  } catch (error) {
    console.error('Error calling Add Ready popup API:', error.response?.data || error.message);
    return null;
  }
}

async function callLacquerAPI() {
  try {
    console.log('\n' + '='.repeat(60));
    console.log('CALLING LACQUER API');
    console.log('='.repeat(60));
    const response = await axios.get(`${BASE_URL}/lacquer`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const rows = response.data.data || response.data;
    const targetRow = Array.isArray(rows) ? rows.find(r => r._id === lacquerRowId) : null;
    if (targetRow) {
      console.log('Response fields for lacquer row:');
      console.log('coatingCompletedQty:', targetRow.coatingCompletedQty);
      console.log('coatedQty:', targetRow.coatedQty);
      console.log('balanceToMake:', targetRow.balanceToMake);
      console.log('completed:', targetRow.completed);
      console.log('coatedQtyInitial:', targetRow.coatedQtyInitial);
      return targetRow;
    } else {
      console.log('Lacquer row not found in API response');
      return null;
    }
  } catch (error) {
    console.error('Error calling Lacquer API:', error.response?.data || error.message);
    return null;
  }
}

async function runTrace() {
  try {
    await connectMongo();
    await loginAdmin();

    const printingStored = await getPrintingRowStored();
    const lacquerStored = await getLacquerRowStored();
    const printingList = await callPrintingListAPI();
    const printingEdit = await callPrintingEditAPI();
    const readyPopup = await callAddReadyPopupAPI();
    const lacquerList = await callLacquerAPI();

    console.log('\n' + '='.repeat(60));
    console.log('TRACE PHASE 1 COMPLETE');
    console.log('='.repeat(60));

  } catch (error) {
    console.error('Trace error:', error.message);
  } finally {
    if (client) await client.close();
    process.exit(0);
  }
}

runTrace();
