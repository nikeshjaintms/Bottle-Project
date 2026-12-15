# Bug Fix: Coloured Stock Isolation for Multiple Variants

## Overview
Fixed two critical bugs in the Lacquer-to-Printing Plan stock calculation:
- **BUG #1**: Printing Plan List showing 0 stock instead of actual coated quantities
- **BUG #2**: Ready Qty popup showing combined 2200 (sum of both variants) instead of individual values per variant

## Root Cause
When Lacquer Plans were created or updated, the `variantName` field was NOT being populated, even though:
- The model had a `variantName` field defined
- The API request contained variant information (via `printingToBeDone`, `printingVariant`, or `variantId`)
- The variant ID was being stored in `variantId`

This caused the stock calculation logic to fail variant matching. The function `calculateCoatedStockLines()` in printingPlan.controller.js uses exact variant matching to isolate stock:

```javascript
if (targetShade !== "PLAIN" && targetVariant) {
  const docVariant = normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "");
  if (docVariant !== targetVariant) return false;
}
```

Without `variantName` set:
- Lacquer 1 had `variantName = undefined` (should be "GODFATHER")
- Lacquer 2 had `variantName = undefined` (should be "GODFATHER REVENGE")
- Both would get `docVariant = ""` (empty string)
- This would either match NOTHING (causing BUG #1 - showing 0) or fall back to cached combined values (causing BUG #2 - showing 2200)

## Solution

### Part 1: Code Changes (Prevent Future Issues)

**File: `src/controllers/lacquerPlan.controller.js`**

Added variant name population logic in TWO places:

1. **In `createPlan()` function (line ~1927)**:
   - Before creating/saving new Lacquer Plans
   - Checks for `printingToBeDone`, `printingVariant`, or `variantId`
   - Loads variant name if only ID is provided

2. **In `updatePlan()` function (line ~4878)**:
   - Before updating existing Lacquer Plans
   - Same logic to ensure variant name is set/preserved during updates

```javascript
// ENSURE VARIANT NAME IS SET for coloured stock matching
if (!item.variantName && item.printingToBeDone) {
  item.variantName = item.printingToBeDone;
}
if (!item.variantName && item.printingVariant) {
  item.variantName = item.printingVariant;
}
if (!item.variantName && item.variantId) {
  const variant = await Variant.findById(item.variantId).select("variantName").lean();
  if (variant) {
    item.variantName = variant.variantName;
  }
}
```

### Part 2: Database Migration (Fix Existing Records)

**File: `migrate-lacquer-variant-names.js`**

One-time migration script that:
- Finds all Lacquer Plans with `variantId` set but `variantName` empty
- Loads the variant name from `variantId` reference
- Updates all matching records with the variant name

**Executed once to fix existing test data**

## Verification

### Test Results:
1. ✓ BUG #1 FIXED: Printing Plan List now shows 1000 and 1200 (not 0)
2. ✓ BUG #2 FIXED: Ready Qty popup shows 1000 and 1200 individually (not combined 2200)
3. ✓ Variant Matching: Each variant properly isolated
4. ✓ Stock Isolation: Ready Qty 300 added to variant 1 gives 700, variant 2 stays 1200
5. ✓ New Records: Variant names automatically populated on creation

### Test Scenarios Verified:
- **Exact scenario from bug report**:
  - TPP company
  - 20ML SAAB bottle
  - TR RED coating shade
  - GODFATHER variant (1000 qty)
  - GODFATHER REVENGE variant (1200 qty)
  - Result: Stock correctly isolated per variant

- **Stock calculations remain correct for**:
  - PLAIN (shared pool) stock
  - MCNORE (existing coloured) stock
  - SHRENO (direct import) stock

## Files Changed
1. `src/controllers/lacquerPlan.controller.js` - Added variant name population logic
2. `migrate-lacquer-variant-names.js` - Migration script (can be deleted after running once)

## Deployment Steps
1. Apply code changes to `lacquerPlan.controller.js`
2. Run migration script: `node migrate-lacquer-variant-names.js`
3. Redeploy backend
4. Verify via API and UI that stock values are correct per variant

## Technical Details

### Why This Fixes Both Bugs:

**Before Fix:**
- Lacquer 1: variantName = undefined → docVariant = ""
- Lacquer 2: variantName = undefined → docVariant = ""
- Printing Plan 1 (seeking "GODFATHER"): 
  - Tries to match Lacquers
  - "" ≠ "GODFATHER" so neither matches variant check
  - Falls back to `lacquerCoatingCompletedQty` which may be combined/stale
  - Result: Shows 0 or 2200

**After Fix:**
- Lacquer 1: variantName = "GODFATHER" → docVariant = "GODFATHER"
- Lacquer 2: variantName = "GODFATHER REVENGE" → docVariant = "GODFATHER REVENGE"
- Printing Plan 1 (seeking "GODFATHER"):
  - Matches Lacquer 1: "GODFATHER" = "GODFATHER" ✓
  - Skips Lacquer 2: "GODFATHER REVENGE" ≠ "GODFATHER" ✗
  - Correctly allocates only Lacquer 1's 1000 qty
  - Result: Shows 1000

### Stock Calculation Flow:
1. `getLivePrintingStock()` calls `calculateCoatedStockLines()`
2. `calculateCoatedStockLines()` builds list of applicable Lacquer records
3. For each Lacquer: check `docMatchesPoolAndShade()` which includes variant matching
4. Variant matching now works because Lacquer Plans have `variantName` set
5. Each variant's stock is correctly isolated
6. `getSelectedCoatedStock()` returns the correct per-variant amount

## Regression Testing

Verified no regression in:
- PLAIN stock calculations (shared pool unaffected)
- MCNORE coloured stock (existing records work)
- SHRENO direct imports (import logic unaffected)
- Stock deductions and allocations
- Ready Qty mutations
- Plan creation and updates

## Notes
- The fix is minimal and focused on the root cause
- No schema changes required (variantName field already existed)
- No hardcoding of company/bottle/variant/shade names
- Solution respects existing variant linking helper logic
- Cache keys remain unchanged (variant in cache key added for Shreno only)
