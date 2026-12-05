const mongoose = require('mongoose');
const Company = require('../models/Company');
const Brand = require('../models/Brand');
const BottlePerBox = require('../models/BottlePerBox');
const Variant = require('../models/Variant');
const LacquerPlan = require('../models/LacquerPlan');
const { resolveCanonicalPlainBottle, normalizeBottleName: normalizeBottleCanonical } = require('./lacquerGroupKey');

const PAGINATION_META_VERSION = 1;

function isExcelViewOnlyPlan(plan) {
  return Boolean(plan && plan.isExcelViewOnly === true);
}

/**
 * Load master-data lookup maps once per batch/request for paginationMeta generation.
 */
async function loadPaginationMetaContext() {
  const [companies, brands, bottlePerBoxes, variants] = await Promise.all([
    Company.find({}).select('_id name isDeleted').lean(),
    Brand.find({}).select('_id name companyId isDeleted').lean(),
    BottlePerBox.find({ isDeleted: { $ne: true } }).select('_id plainBottleName bottleName bottleNames').lean(),
    Variant.find({}).select('_id variantName').lean()
  ]);

  const companyById = new Map();
  const companiesByNormName = new Map();
  for (const c of companies) {
    companyById.set(String(c._id), c);
    if (c.isDeleted !== true && c.name) {
      const norm = String(c.name).trim().toLowerCase();
      if (!companiesByNormName.has(norm)) companiesByNormName.set(norm, []);
      companiesByNormName.get(norm).push(c);
    }
  }

  const brandById = new Map(brands.map(b => [String(b._id), b]));
  const variantById = new Map(variants.map(v => [String(v._id), v]));

  const bpbByAlias = new Map();
  for (const bpb of bottlePerBoxes) {
    const candidates = [bpb.plainBottleName, bpb.bottleName, ...(bpb.bottleNames || [])];
    for (const raw of candidates) {
      const norm = String(raw || '').trim().toLowerCase();
      if (norm && !bpbByAlias.has(norm)) {
        bpbByAlias.set(norm, bpb);
      }
    }
  }

  return {
    companyById,
    companiesByNormName,
    brandById,
    variantById,
    bpbByAlias,
    canonBottleCache: new Map(),
    lacquerById: new Map()
  };
}

function resolveCompanyForMeta(plan, ctx) {
  const directCid = plan.companyId?._id || plan.companyId;
  const directCompany = directCid ? ctx.companyById.get(String(directCid)) || null : null;

  const brandId = plan.brandId?._id || plan.brandId;
  const brandDoc = brandId ? ctx.brandById.get(String(brandId)) || null : null;
  const brandCompany = brandDoc?.companyId ? ctx.companyById.get(String(brandDoc.companyId)) || null : null;

  let nameCompany = null;
  if (plan.companyName !== undefined && plan.companyName !== null) {
    const norm = String(plan.companyName).trim().toLowerCase();
    const matches = ctx.companiesByNormName.get(norm);
    if (matches && matches.length > 0) {
      nameCompany = matches[0];
    }
  }

  const company = directCompany || nameCompany || brandCompany || null;
  const companyName = directCompany?.name ?? nameCompany?.name ?? brandCompany?.name ?? plan.companyName ?? 'Unassigned';
  const canonicalCompanyId = directCompany?._id || nameCompany?._id || brandCompany?._id || null;

  return { company, companyName, canonicalCompanyId, brandDoc };
}

/**
 * Build persisted paginationMeta for a PrintingPlan document,
 * matching the exact 13-field PRINTING_PLAN_PAGE_SORT semantics.
 */
async function buildPrintingPaginationMeta(plan, ctx) {
  const { companyName, canonicalCompanyId, brandDoc } = resolveCompanyForMeta(plan, ctx);

  let lacquerDoc = null;
  if (plan.lacquerPlanId) {
    const lid = String(plan.lacquerPlanId?._id || plan.lacquerPlanId);
    if (ctx.lacquerById.has(lid)) {
      lacquerDoc = ctx.lacquerById.get(lid);
    } else {
      lacquerDoc = await LacquerPlan.findById(lid).select('_id rowOrder rowSeq').lean();
      ctx.lacquerById.set(lid, lacquerDoc || null);
    }
  }

  const bottleNorm = String(plan.bottleName || '').trim().toLowerCase();
  const plainBottleMaster = ctx.bpbByAlias.get(bottleNorm) || null;
  const resolvedPlainBottle = plan.plainBottle ?? plan.plainBottleName ?? plainBottleMaster?.plainBottleName ?? plan.bottleName ?? '';

  const companySortName = String(companyName || '').toLowerCase();
  const bottleSortName = String(resolvedPlainBottle).trim().toLowerCase();

  const isShreno = /shreno/i.test(String(companyName || ''));
  const sourceGroupIdStr = String(plan.sourceGroupId || '');
  const sourceGroupPresence = isShreno ? 1 : (sourceGroupIdStr.length > 0 ? 0 : 1);
  const sourceGroupSortName = isShreno ? '' : sourceGroupIdStr.toLowerCase();

  const brandSortName = brandDoc?.name ?? plan.brandName ?? '';
  const brandPresence = String(brandSortName).length > 0 ? 0 : 1;
  const brandSortKey = String(brandSortName || '').toLowerCase();

  let rowOrderSort;
  if (lacquerDoc?.rowOrder !== undefined && lacquerDoc?.rowOrder !== null) {
    rowOrderSort = lacquerDoc.rowOrder;
  } else if (plan.rowOrder !== undefined && plan.rowOrder !== null && plan.rowOrder !== 1) {
    rowOrderSort = plan.rowOrder;
  } else if (lacquerDoc?.rowSeq !== undefined && lacquerDoc?.rowSeq !== null) {
    rowOrderSort = lacquerDoc.rowSeq;
  } else if (plan.rowSeq !== undefined && plan.rowSeq !== null) {
    rowOrderSort = plan.rowSeq;
  } else {
    rowOrderSort = 999999;
  }

  const printingSortName = String(plan.printingToBeDone || '').toLowerCase();
  const shadeSortName = String(plan.coatingShade || '').toLowerCase();
  const textSortName = String(plan.textColor || '').toLowerCase();

  const sizeMatch = String(resolvedPlainBottle).match(/(\d+(?:\.\d+)?)/);
  const bottleSortSize = sizeMatch ? Number(sizeMatch[1]) : 1e100;

  return {
    version: PAGINATION_META_VERSION,
    canonicalCompanyId: canonicalCompanyId ? new mongoose.Types.ObjectId(canonicalCompanyId) : null,
    companySortName,
    bottleSortSize: Number.isFinite(bottleSortSize) ? bottleSortSize : 1e100,
    bottleSortName,
    sourceGroupPresence,
    sourceGroupSortName,
    brandPresence,
    brandSortKey,
    rowOrderSort: Number(rowOrderSort),
    printingSortName,
    shadeSortName,
    textSortName,
    calculatedAt: new Date()
  };
}

/**
 * Build persisted paginationMeta for a LacquerPlan document,
 * matching canonical bottle resolution and poolKey semantics.
 */
async function buildLacquerPaginationMeta(plan, ctx) {
  const { company, companyName, canonicalCompanyId, brandDoc } = resolveCompanyForMeta(plan, ctx);
  const compIdStr = canonicalCompanyId ? String(canonicalCompanyId) : '';
  const rawBottle = plan.plainBottle || plan.plainBottleName || plan.bottleName;
  const cacheKey = `${compIdStr}::${rawBottle || ''}`;

  let canonicalBottle;
  if (ctx.canonBottleCache.has(cacheKey)) {
    canonicalBottle = await ctx.canonBottleCache.get(cacheKey);
  } else {
    const p = resolveCanonicalPlainBottle(rawBottle, compIdStr);
    ctx.canonBottleCache.set(cacheKey, p);
    canonicalBottle = await p;
  }

  const canonicalBottleNormalized = normalizeBottleCanonical(canonicalBottle);
  const dateStr = plan.planDate ? new Date(plan.planDate).toISOString().split('T')[0] : '';
  const blockCompStr = String(canonicalCompanyId || plan.companyName || 'UNASSIGNED').trim();
  const poolKey = `${dateStr}__${blockCompStr}__${canonicalBottleNormalized}${isExcelViewOnlyPlan(plan) ? '__excel' : ''}`;

  return {
    version: PAGINATION_META_VERSION,
    canonicalCompanyId: canonicalCompanyId ? new mongoose.Types.ObjectId(canonicalCompanyId) : null,
    companySortName: String(company?.name || companyName || '').trim().toLowerCase(),
    canonicalBottleNormalized,
    brandSortKey: String(brandDoc?.name || plan.brandName || '').trim().toLowerCase(),
    poolKey,
    calculatedAt: new Date()
  };
}

let _regenInFlight = false;

async function getRevisionCollection() {
  return mongoose.connection.db.collection('erprevisions');
}

async function getMasterRevision() {
  const col = await getRevisionCollection();
  const doc = await col.findOne({ _id: 'global' });
  return doc?.masterRevision || 0;
}

async function bumpMasterRevision() {
  const col = await getRevisionCollection();
  const res = await col.findOneAndUpdate(
    { _id: 'global' },
    { $inc: { masterRevision: 1 }, $set: { updatedAt: new Date() } },
    { upsert: true, returnDocument: 'after' }
  );
  return res?.masterRevision || 1;
}

async function invalidateAllPaginationMeta() {
  const PrintingPlan = require('../models/PrintingPlan');
  await bumpMasterRevision();
  await Promise.all([
    PrintingPlan.updateMany({ 'paginationMeta.version': { $gt: 0 } }, { $set: { 'paginationMeta.version': 0 } }),
    LacquerPlan.updateMany({ 'paginationMeta.version': { $gt: 0 } }, { $set: { 'paginationMeta.version': 0 } })
  ]);
}

/**
 * Bounded, revision-guarded background regeneration of stale paginationMeta.
 * Safe across multiple workers and concurrent master-data mutations.
 */
async function regenerateStalePaginationMeta({ batchSize = 200 } = {}) {
  if (_regenInFlight) return { skipped: true, reason: 'in_flight' };
  _regenInFlight = true;
  try {
    const PrintingPlan = require('../models/PrintingPlan');
    const revCol = await getRevisionCollection();
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + 30000);

    // Acquire cross-worker lease
    const lock = await revCol.findOneAndUpdate(
      {
        _id: 'regen_lock',
        $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lt: now } }]
      },
      { $set: { leaseUntil, lockedAt: now } },
      { upsert: true, returnDocument: 'after' }
    );
    if (!lock) return { skipped: true, reason: 'locked_by_other_worker' };

    const startRevision = await getMasterRevision();
    const ctx = await loadPaginationMetaContext();

    const [stalePrt, staleLac] = await Promise.all([
      PrintingPlan.find({ isDeleted: false, 'paginationMeta.version': { $ne: PAGINATION_META_VERSION } }).limit(batchSize).lean(),
      LacquerPlan.find({ isDeleted: false, isArchived: { $ne: true }, isSoftRemoved: { $ne: true }, isSibling: { $ne: true }, 'paginationMeta.version': { $ne: PAGINATION_META_VERSION } }).limit(batchSize).lean()
    ]);

    const prtOps = [];
    for (const doc of stalePrt) {
      const meta = await buildPrintingPaginationMeta(doc, ctx);
      prtOps.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { paginationMeta: meta } } } });
    }
    const lacOps = [];
    for (const doc of staleLac) {
      const meta = await buildLacquerPaginationMeta(doc, ctx);
      lacOps.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { paginationMeta: meta } } } });
    }

    // Revision guard: do not publish if master data changed during regeneration
    const currentRevision = await getMasterRevision();
    if (currentRevision !== startRevision) {
      return { aborted: true, reason: 'revision_changed', startRevision, currentRevision };
    }

    if (prtOps.length > 0) await PrintingPlan.bulkWrite(prtOps, { ordered: false });
    if (lacOps.length > 0) await LacquerPlan.bulkWrite(lacOps, { ordered: false });

    await revCol.updateOne({ _id: 'regen_lock' }, { $set: { leaseUntil: new Date(0) } });
    return { regeneratedPrinting: prtOps.length, regeneratedLacquer: lacOps.length };
  } finally {
    _regenInFlight = false;
  }
}

module.exports = {
  PAGINATION_META_VERSION,
  loadPaginationMetaContext,
  buildPrintingPaginationMeta,
  buildLacquerPaginationMeta,
  invalidateAllPaginationMeta,
  regenerateStalePaginationMeta,
  getMasterRevision,
  bumpMasterRevision
};
