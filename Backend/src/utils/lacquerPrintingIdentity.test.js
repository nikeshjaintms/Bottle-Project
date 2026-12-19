const test = require("node:test");
const assert = require("node:assert/strict");
const stockRecompute = require("./stockRecompute");
const { buildLacquerPrintingIdentity } = require("./lacquerPrintingIdentity");

test("re-link identity can ignore date without weakening the other match fields", async () => {
  const originalResolveBottlePerBoxDoc = stockRecompute.resolveBottlePerBoxDoc;
  stockRecompute.resolveBottlePerBoxDoc = async () => null;
  try {
    const plan = {
      planDate: new Date("2026-12-18T00:00:00Z"),
      companyId: "company-1",
      companyName: "TPP",
      brandId: "brand-1",
      bottleName: "20 ML SAAB",
      variantName: "GODFATHER",
      coatingShade: "TR RED"
    };
    const nextDay = { ...plan, planDate: new Date("2026-12-19T00:00:00Z") };

    assert.notEqual(
      await buildLacquerPrintingIdentity(plan),
      await buildLacquerPrintingIdentity(nextDay)
    );
    assert.equal(
      await buildLacquerPrintingIdentity(plan, null, { includeDate: false }),
      await buildLacquerPrintingIdentity(nextDay, null, { includeDate: false })
    );

    for (const changed of [
      { ...nextDay, companyId: "company-2" },
      { ...nextDay, brandId: "brand-2" },
      { ...nextDay, bottleName: "20 ML OTHER" },
      { ...nextDay, variantName: "GODFATHER REVENGE" },
      { ...nextDay, coatingShade: "GOLD" }
    ]) {
      assert.notEqual(
        await buildLacquerPrintingIdentity(plan, null, { includeDate: false }),
        await buildLacquerPrintingIdentity(changed, null, { includeDate: false })
      );
    }
  } finally {
    stockRecompute.resolveBottlePerBoxDoc = originalResolveBottlePerBoxDoc;
  }
});
