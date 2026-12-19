/**
 * Bounded in-memory cache with versioned invalidation and in-flight deduplication
 * for Bottle Project ERP master data, stock calculations, and totals.
 */

const MASTER_TTL_MS = 60 * 1000; // 60s fallback TTL
const STOCK_TTL_MS = 15 * 1000;  // 15s fallback TTL for stock/totals
const MAX_STOCK_ENTRIES = 500;

let stockVersion = 1;
let masterVersion = 1;
const masterCache = new Map(); // key -> { value, expiresAt, version }
const stockCache = new Map();  // key -> { value, expiresAt, version }
const inFlight = new Map();    // key -> Promise

function getMasterVersion() {
  return masterVersion;
}

function getStockVersion() {
  return stockVersion;
}

function invalidateStockCache() {
  stockVersion++;
  stockCache.clear();
}

function invalidateMasterCache(keys = null) {
  masterVersion++;
  if (!keys) {
    masterCache.clear();
  } else {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) masterCache.delete(k);
  }
  invalidateStockCache();
}

async function getOrLoadMaster(key, loader, ttlMs = MASTER_TTL_MS) {
  const now = Date.now();
  const genAtStart = masterVersion;
  const hit = masterCache.get(key);
  if (hit && hit.expiresAt > now && hit.version === genAtStart) {
    return hit.value;
  }
  const inflightKey = `master:${genAtStart}:${key}`;
  if (inFlight.has(inflightKey)) {
    return inFlight.get(inflightKey);
  }
  const p = Promise.resolve()
    .then(loader)
    .then((val) => {
      if (masterVersion === genAtStart) {
        masterCache.set(key, { value: val, expiresAt: Date.now() + ttlMs, version: genAtStart });
      }
      return val;
    })
    .finally(() => {
      inFlight.delete(inflightKey);
    });
  inFlight.set(inflightKey, p);
  return p;
}

async function getOrLoadStock(key, loader, ttlMs = STOCK_TTL_MS) {
  const now = Date.now();
  const versionAtStart = stockVersion;
  const fullKey = `${versionAtStart}:${key}`;
  const hit = stockCache.get(fullKey);
  if (hit && hit.expiresAt > now && hit.version === versionAtStart) {
    return { value: hit.value, cacheHit: true };
  }
  const inflightKey = `stock:${fullKey}`;
  if (inFlight.has(inflightKey)) {
    const value = await inFlight.get(inflightKey);
    return { value, cacheHit: true };
  }
  const p = Promise.resolve()
    .then(loader)
    .then((val) => {
      // Prevent stale in-flight calculations from repopulating invalidated caches
      if (stockVersion === versionAtStart) {
        if (stockCache.size >= MAX_STOCK_ENTRIES) {
          const oldestKey = stockCache.keys().next().value;
          if (oldestKey !== undefined) stockCache.delete(oldestKey);
        }
        stockCache.set(fullKey, {
          value: val,
          expiresAt: Date.now() + ttlMs,
          version: versionAtStart
        });
      }
      return val;
    })
    .finally(() => {
      inFlight.delete(inflightKey);
    });
  inFlight.set(inflightKey, p);
  const value = await p;
  return { value, cacheHit: false };
}

module.exports = {
  getMasterVersion,
  getStockVersion,
  invalidateStockCache,
  invalidateMasterCache,
  getOrLoadMaster,
  getOrLoadStock
};
