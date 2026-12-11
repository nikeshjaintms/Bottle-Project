const mongoose = require('mongoose');
const Variant = require('../models/Variant');
const BottleSpec = require('../models/Bottlespecs');
const Brand = require('../models/Brand');
const Company = require('../models/Company');
const { getVariants, createVariant, updateVariant, deleteVariant, invalidateVariantCache } = require('../controllers/variant.controller');

const TEST_URI = 'mongodb://localhost:27017/bottle_erp_perf_test';

function mockRes() {
  const out = { statusCode: 200, body: null };
  return {
    status(c) { out.statusCode = c; return this; },
    cookie() { return this; },
    json(data) { out.body = data; return out; },
    _out: out,
  };
}

async function callGetVariants(query = {}) {
  const req = { query, cookies: {}, user: { _id: 'test-user', role: 'admin' } };
  const res = mockRes();
  const t0 = performance.now();
  await getVariants(req, res);
  const ms = performance.now() - t0;
  const payloadBytes = Buffer.byteLength(JSON.stringify(res._out.body || {}), 'utf8');
  return { ms, payloadBytes, status: res._out.statusCode, body: res._out.body };
}

async function run() {
  console.log(`[STRESS] Connecting to isolated DB: ${TEST_URI}`);
  await mongoose.connect(TEST_URI);
  await mongoose.connection.db.dropDatabase();
  await Variant.syncIndexes();

  const company = await Company.create({ name: 'Test Co', isDeleted: false });
  const brand = await Brand.create({ name: 'Test Brand', companyId: company._id, isDeleted: false });
  const spec = await BottleSpec.create({ bottleName: '8 ML SQ ROLL ON', brandId: brand._id, isDeleted: false });

  const sizes = [100, 1199, 5000, 10000, 50000];
  let currentCount = 0;

  for (const target of sizes) {
    const toInsert = target - currentCount;
    if (toInsert > 0) {
      const batch = [];
      const baseTime = Date.now() - target * 1000;
      for (let i = 0; i < toInsert; i++) {
        const idx = currentCount + i;
        batch.push({
          bottleSpecId: spec._id,
          variantName: `PERF VAR ${idx}`,
          variantSize: '8 ML',
          materialCode: `MC-${idx}`,
          coatingShade: idx % 2 === 0 ? 'Amber' : 'Clear',
          status: idx % 5 !== 0,
          isDeleted: false,
          createdAt: new Date(baseTime + idx * 1000),
          updatedAt: new Date(baseTime + idx * 1000),
        });
      }
      await Variant.insertMany(batch, { ordered: false });
      currentCount = target;
    }

    invalidateVariantCache();
    const cold = await callGetVariants({ page: '1', limit: '10', search: '' });
    const warm = await callGetVariants({ page: '1', limit: '10', search: '' });
    const midPage = Math.max(1, Math.ceil(target / 20));
    const mid = await callGetVariants({ page: String(midPage), limit: '10', search: '', _nocache: '1' });
    const lastPage = Math.ceil(target / 10);
    const last = await callGetVariants({ page: String(lastPage), limit: '10', search: '', _nocache: '1' });
    const searchRes = await callGetVariants({ page: '1', limit: '10', search: 'PERF VAR 42', _nocache: '1' });
    const activeRes = await callGetVariants({ page: '1', limit: '10', status: 'true', _nocache: '1' });

    console.log(
      `[N=${target}] cold=${cold.ms.toFixed(1)}ms (${cold.payloadBytes}B) | ` +
      `warm=${warm.ms.toFixed(1)}ms | mid(p${midPage})=${mid.ms.toFixed(1)}ms | ` +
      `last(p${lastPage})=${last.ms.toFixed(1)}ms | search=${searchRes.ms.toFixed(1)}ms (total=${searchRes.body.total}) | ` +
      `active=${activeRes.ms.toFixed(1)}ms (total=${activeRes.body.total}) | total=${cold.body.total}`
    );

    if (cold.body.total !== target) throw new Error(`Expected total=${target}, got ${cold.body.total}`);
    if (cold.body.data.length !== 10) throw new Error(`Expected 10 items, got ${cold.body.data.length}`);
  }

  // Explain executionStats at 50,000
  const explainRes = await Variant.find({ isDeleted: { $ne: true } })
    .sort({ createdAt: -1, _id: -1 })
    .skip(0)
    .limit(10)
    .explain('executionStats');
  const stats = explainRes.executionStats;
  console.log(`[EXPLAIN 50k] executionTimeMillis=${stats.executionTimeMillis}ms, totalDocsExamined=${stats.totalDocsExamined}, totalKeysExamined=${stats.totalKeysExamined}, nReturned=${stats.nReturned}`);

  // Regression: concurrent identical requests
  invalidateVariantCache();
  const [c1, c2] = await Promise.all([
    callGetVariants({ page: '2', limit: '10', search: '' }),
    callGetVariants({ page: '2', limit: '10', search: '' }),
  ]);
  console.log(`[CONCURRENT] c1=${c1.ms.toFixed(1)}ms, c2=${c2.ms.toFixed(1)}ms, sameTotal=${c1.body.total === c2.body.total}`);

  // Regression: create, update, delete + cache invalidation
  const createRes = mockRes();
  await createVariant({ body: { bottleSpecId: spec._id.toString(), variantName: 'NEW CACHE TEST', status: 'active' }, file: null }, createRes);
  const afterCreate = await callGetVariants({ page: '1', limit: '10', search: 'NEW CACHE TEST' });
  if (afterCreate.body.total !== 1) throw new Error('Cache invalidation failed after create');

  const createdId = createRes._out.body._id;
  await updateVariant({ params: { id: createdId.toString() }, body: { variantName: 'UPDATED CACHE TEST' }, file: null }, mockRes());
  const afterUpdate = await callGetVariants({ page: '1', limit: '10', search: 'UPDATED CACHE TEST' });
  if (afterUpdate.body.total !== 1) throw new Error('Cache invalidation failed after update');

  await deleteVariant({ params: { id: createdId.toString() } }, mockRes());
  const afterDelete = await callGetVariants({ page: '1', limit: '10', search: 'UPDATED CACHE TEST' });
  if (afterDelete.body.total !== 0) throw new Error('Cache invalidation failed after delete');

  console.log('[REGRESSION] Create, Update, Delete + Cache Invalidation PASSED');

  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
  console.log('[STRESS] Complete and cleaned up bottle_erp_perf_test.');
}

run().catch((err) => {
  console.error('[STRESS] FAILED:', err);
  process.exit(1);
});
