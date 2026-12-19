const test = require("node:test");
const assert = require("node:assert/strict");
const {
  applyDeltaToStockAllocation,
  computeDeltaStockCoatedQty,
  getPrintingReadyQty,
  splitManualQtyAcrossBottleLines
} = require("./lacquerPlanCalculations");

const companyId = "6a157db97b06f31e23fd0eb1";

test("stock coating quantity follows the saved snapshot by raw-quantity delta", () => {
  const plan = {
    coatingCompletedQty: 2000,
    coatedQty: 2000,
    stockCoatedQty: 1000
  };

  assert.equal(computeDeltaStockCoatedQty(plan, 3000).newStockCoatedQty, 2000);
  assert.equal(computeDeltaStockCoatedQty(plan, 1500).newStockCoatedQty, 500);
  assert.equal(computeDeltaStockCoatedQty(plan, 500).newStockCoatedQty, 0);
});

test("multi-line allocations retain the no-op offset and exactly match the adjusted total", () => {
  const plan = {
    coatingCompletedQty: 2000,
    coatedQty: 2000,
    stockCoatedQty: 1000,
    stockAllocation: [
      { companyId, bottleId: "6a157db97b06f31e23fd0eb2", qty: 600 },
      { companyId, bottleId: "6a157db97b06f31e23fd0eb3", qty: 400 }
    ]
  };

  const noOp = applyDeltaToStockAllocation(
    [{ ...plan.stockAllocation[0], qty: 1200 }, { ...plan.stockAllocation[1], qty: 800 }],
    plan,
    0,
    2000
  );
  assert.deepEqual(noOp.map(allocation => allocation.qty), [600, 400]);

  const increased = applyDeltaToStockAllocation(
    [{ ...plan.stockAllocation[0], qty: 1200 }, { ...plan.stockAllocation[1], qty: 800 }],
    plan,
    500,
    2000
  );
  assert.deepEqual(increased.map(allocation => allocation.qty), [900, 600]);
  assert.equal(increased.reduce((sum, allocation) => sum + allocation.qty, 0), 1500);
});

test("legacy rows without a stock snapshot continue from their raw quantity", () => {
  const plan = {
    coatingCompletedQty: 1000,
    coatedQty: 1000,
    stockAllocation: [{ companyId, qty: 1000 }]
  };

  assert.equal(computeDeltaStockCoatedQty(plan, 1500).newStockCoatedQty, 1500);
});

test("manual quantities split proportionally with rounding assigned to the primary bottle", () => {
  const plan = {
    plainBottleId: "primary",
    plainBottleName: "Primary"
  };
  const lines = [
    { bottleId: "primary", bottleName: "Primary", readyQty: 2 },
    { bottleId: "connected", bottleName: "Connected", readyQty: 1 }
  ];

  assert.deepEqual(splitManualQtyAcrossBottleLines(5, lines, plan), [4, 1]);
});

test("manual quantities go to the primary bottle when no line has ready quantity", () => {
  const plan = { bottleName: "Primary" };
  const lines = [
    { bottleName: "Connected", readyQty: 0 },
    { bottleName: "Primary", readyQty: 0 }
  ];

  assert.deepEqual(splitManualQtyAcrossBottleLines(7, lines, plan), [0, 7]);
});

test("printing ready quantity uses its opening baseline plus active ready entries", () => {
  const plan = {
    producedQty: 500,
    producedQtyInitial: 300,
    qtyEntries: [
      { subType: "ready", qty: 200 },
      { subType: "ready", qty: 100, isDeleted: true }
    ]
  };

  assert.equal(getPrintingReadyQty(plan), 500);
});
