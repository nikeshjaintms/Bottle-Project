const test = require("node:test");
const assert = require("node:assert/strict");
const {
  getPrintingPlanCalculations,
  getPrintingStockWithAdjustment,
  getManualCoatedStockAdjustmentCorrection,
  initializeProducedQtyInitial,
  getColoredStockAdjustmentQty
} = require("./printingPlan.controller");

test("negative Ready quantity subtracts from a legacy row's displayed total", () => {
  const plan = {
    producedQty: 4000,
    qtyEntries: []
  };

  initializeProducedQtyInitial(plan, 4000);
  plan.qtyEntries.push({ subType: "ready", qty: -4000, rejectionSeparate: true });

  assert.equal(getPrintingPlanCalculations(plan).producedQty, 0);
});

test("Ready baseline initialization preserves existing entries and explicit baselines", () => {
  const legacyPlan = {
    producedQty: 4000,
    qtyEntries: [{ subType: "ready", qty: 1000 }]
  };
  initializeProducedQtyInitial(legacyPlan, 4000);
  assert.equal(legacyPlan.producedQtyInitial, 3000);

  const initializedPlan = {
    producedQty: 4000,
    producedQtyInitial: 2500,
    qtyEntries: [{ subType: "ready", qty: 1500 }]
  };
  initializeProducedQtyInitial(initializedPlan, 4000);
  assert.equal(initializedPlan.producedQtyInitial, 2500);
  assert.equal(getPrintingPlanCalculations(initializedPlan).producedQty, 4000);
});

test("manual coated stock decrements only when live stock cannot cover the Ready entry", () => {
  const plan = { stockAdjustmentQty: 5493 };
  const exhaustedLiveStock = {
    available: 0,
    lines: [{
      key: "company_bottle",
      companyId: "company",
      bottleId: "bottle",
      available: 0,
      coatedQty: 0,
      isDefault: true
    }]
  };
  const before = getPrintingStockWithAdjustment(plan, exhaustedLiveStock).selectedAvailable;
  const after = getPrintingStockWithAdjustment(plan, exhaustedLiveStock).selectedAvailable;
  const correction = getManualCoatedStockAdjustmentCorrection(before, after, -1);
  const correctedAfter = getPrintingStockWithAdjustment(
    { stockAdjustmentQty: plan.stockAdjustmentQty + correction },
    exhaustedLiveStock
  ).selectedAvailable;

  assert.equal(correctedAfter, 5492);

  const liveStockBefore = {
    available: 1000,
    lines: [{ ...exhaustedLiveStock.lines[0], available: 1000, coatedQty: 1000 }]
  };
  const liveStockAfter = {
    available: 900,
    lines: [{ ...exhaustedLiveStock.lines[0], available: 900, coatedQty: 1000 }]
  };
  assert.equal(
    getManualCoatedStockAdjustmentCorrection(
      getPrintingStockWithAdjustment(plan, liveStockBefore).selectedAvailable,
      getPrintingStockWithAdjustment(plan, liveStockAfter).selectedAvailable,
      -100
    ),
    0
  );
});

test("new Lacquer coating increases adjusted Printing stock when old ready qty masks live stock", () => {
  const plan = { stockAdjustmentQty: 5493 };
  const exhaustedLiveStock = {
    available: 0,
    lines: [{
      key: "company_bottle",
      companyId: "company",
      bottleId: "bottle",
      available: 0,
      coatedQty: 1000,
      isDefault: true
    }]
  };
  const before = getPrintingStockWithAdjustment(plan, {
    ...exhaustedLiveStock,
    lines: [{ ...exhaustedLiveStock.lines[0], coatedQty: 0 }]
  }).selectedAvailable;
  const after = getPrintingStockWithAdjustment(plan, exhaustedLiveStock).selectedAvailable;
  const correction = getManualCoatedStockAdjustmentCorrection(before, after, 1000);
  const correctedAfter = getPrintingStockWithAdjustment(
    { stockAdjustmentQty: plan.stockAdjustmentQty + correction },
    exhaustedLiveStock
  ).selectedAvailable;

  assert.equal(correctedAfter, 6493);

  const liveStockBefore = {
    available: 1000,
    lines: [{ ...exhaustedLiveStock.lines[0], available: 1000 }]
  };
  const liveStockAfter = {
    available: 2000,
    lines: [{ ...exhaustedLiveStock.lines[0], available: 2000 }]
  };
  assert.equal(
    getManualCoatedStockAdjustmentCorrection(
      getPrintingStockWithAdjustment(plan, liveStockBefore).selectedAvailable,
      getPrintingStockWithAdjustment(plan, liveStockAfter).selectedAvailable,
      1000
    ),
    0
  );
});

test("colored stock Edit uses the submitted Ready quantity instead of the stored Ready quantity", () => {
  const adjustment = getColoredStockAdjustmentQty({
    grossStock: 20000,
    liveStock: 10000,
    oldProducedQty: 0,
    oldReadyRejectionQty: 0,
    submittedProducedQty: 15000,
    submittedReadyRejectionQty: 0
  });

  assert.equal(adjustment, 5000);

  const stockResult = {
    available: 0,
    lines: [{
      key: "company_bottle",
      companyId: "company",
      bottleId: "bottle",
      available: 0,
      coatedQty: 0,
      isDefault: true
    }]
  };
  assert.equal(
    getPrintingStockWithAdjustment(
      { stockAdjustmentQty: adjustment },
      stockResult
    ).selectedAvailable,
    5000
  );
});

test("Lacquer stock increases remain visible when a persisted stock adjustment exists", () => {
  const stockResult = {
    available: 0,
    lines: [{
      key: "company_bottle",
      companyId: "company",
      bottleId: "bottle",
      available: 0,
      coatedQty: 0,
      isDefault: true
    }]
  };
  const plan = {
    importedStock: 20000,
    producedQty: 15000,
    qtyEntries: [],
    stockAdjustmentQty: 5000
  };

  assert.equal(
    getPrintingStockWithAdjustment(plan, stockResult).selectedAvailable,
    5000
  );

  const withLacquerEntry = {
    available: 1000,
    lines: [{ ...stockResult.lines[0], available: 1000, coatedQty: 1000 }]
  };
  assert.equal(
    getPrintingStockWithAdjustment(plan, withLacquerEntry).selectedAvailable,
    6000
  );
});
