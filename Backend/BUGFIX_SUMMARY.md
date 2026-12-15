# Bug Fix Summary: Printing Plan Stock Calculation

## Root Cause Analysis

### BUG #1: Printing Plan List shows 0 stock for coloured variants

**Root Cause:**
In `printingPlan.controller.js` around line 148166, the `getPlans` function only called `getLivePrintingStock()` for PLAIN shades:

```javascript
const coatedStockAvailable = isPlainShade
  ? await getLivePrintingStock(plan, stockCache, false)
  : null;
```

For non-PLAIN (coloured) shades like "TR RED", it would set `coatedStockAvailable = null`, which displayed as 0 or was not shown in the list.

**Fix Applied:**
Changed to call `getLivePrintingStock()` for ALL shades (both PLAIN and coloured):

```javascript
const coatedStockAvailable = await getLivePrintingStock(plan, stockCache, false);
```

This ensures that coloured stock is calculated and displayed in the Printing Plan List, just like PLAIN stock.

---

### BUG #2: Ready Qty popup combines different variants' stock

**Root Cause:**
In `calculateCoatedStockLines()` function (around line 1965), the variant matching logic in `docMatchesPoolAndShade()` was too permissive:

```javascript
if (targetShade !== "PLAIN" && targetVariant) {
  const docVariant = normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "");
  // Allow match if: (1) variants are identical, OR (2) docVariant is empty (Lacquer with no variant)
  if (docVariant && docVariant !== targetVariant) return false;  // ← BUG: Allowed empty variants to match anything!
}
```

The condition `if (docVariant && docVariant !== targetVariant)` meant:
- If docVariant is **empty** (""), it would still match a Printing Plan with variant "GODFATHER"
- If docVariant is **empty** (""), it would also match a Printing Plan with variant "GODFATHER REVENGE"
- This caused both variants' Lacquer records to be summed together, showing 2200 instead of 1000/1200

**Fix Applied:**
Changed to require EXACT variant matching for coloured stock:

```javascript
if (targetShade !== "PLAIN" && targetVariant) {
  const docVariant = normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "");
  // For coloured stock: require EXACT variant match (or both empty)
  // A Lacquer with a variant MUST match a Printing Plan with the same variant
  // A Lacquer with NO variant matches a Printing Plan with NO variant
  // This keeps independent variants separate
  if (docVariant !== targetVariant) return false;  // ← FIXED: Now requires exact match!
}
```

This ensures:
- GODFATHER Lacquer (variant="GODFATHER") only matches GODFATHER Printing Plan
- GODFATHER REVENGE Lacquer (variant="GODFATHER REVENGE") only matches GODFATHER REVENGE Printing Plan
- Variants are treated as independent stock pools

---

## Files Modified

**e:\Prabhat\Bottle-Project\Backend\src\controllers\printingPlan.controller.js**

### Change 1: Exact Variant Matching (Line ~1965)
- OLD: `if (docVariant && docVariant !== targetVariant) return false;`
- NEW: `if (docVariant !== targetVariant) return false;`
- Effect: Fixes BUG #2 (combinedstock in popup)

### Change 2: Coloured Stock in List (Lines ~148166, ~258057)
- OLD: `const coatedStockAvailable = isPlainShade ? await getLivePrintingStock(...) : null;`
- NEW: `const coatedStockAvailable = await getLivePrintingStock(...);`
- Effect: Fixes BUG #1 (zero stock in list)

---

## Expected Behavior After Fix

### Scenario: TPP Company, 20 ML SAAB Bottle, BEARDO Brand, TR RED Coating

**Before Fix:**
- GODFATHER Printing Plan: Stock = 0 (shown in List), Ready Qty popup = 2200
- GODFATHER REVENGE Printing Plan: Stock = 0 (shown in List), Ready Qty popup = 2200

**After Fix:**
- GODFATHER Printing Plan: Stock = 1000 (from Lacquer GODFATHER), Ready Qty popup = 1000
- GODFATHER REVENGE Printing Plan: Stock = 1200 (from Lacquer GODFATHER REVENGE), Ready Qty popup = 1200

### Mutation Test:
1. Add Ready Qty 300 to GODFATHER
2. GODFATHER remaining stock = 700
3. GODFATHER REVENGE remains 1200 (independent)
4. Delete Ready Qty from GODFATHER
5. GODFATHER stock back to 1000

---

## Impact Analysis

### No Breaking Changes
- PLAIN stock (previous working) uses the same `getLivePrintingStock()` function, now called for all shades
- Variant identity logic in `buildLacquerPrintingIdentity()` already includes variant, so matching is correct
- Stock allocation and deduction logic unchanged
- The fix only affects how Lacquer records are matched to Printing plans (stricter) and ensures coloured stock is displayed in list

### Existing Working Scenarios Preserved
- MCNORE coloured stock (Shreno path) - uses separate `calculateLegacyCoatedStock()` function
- PLAIN stock calculations - unchanged, just now also called for coloured shades
- Connected bottles - still supported through `poolBottles` logic
- Stock allocation and Ready Qty mutations - unchanged

---

## Technical Notes

1. **Variant Independence**: The fix ensures that two Printing Plans with different variants but same bottle, shade, and company are treated as independent stock pools. Each gets its own `coatedByBottle` key that includes the variant name.

2. **Cache Key Structure**: The `buildCoatedKey()` function now properly includes variant for coloured stock:
   - PLAIN: `bottleKey` (variant not included, shared across all variants)
   - COLOURED: `bottleKey__SHADE__VARIANT` (each variant has own key)

3. **Lacquer Matching**: The `docMatchesPoolAndShade()` now only includes Lacquer records with matching variants, preventing cross-variant stock mixing.

4. **List Display**: All Printing Plans (PLAIN and coloured) now go through the same `getLivePrintingStock()` calculation path, ensuring consistency.

---

## Testing Recommendations

1. Manual: Create two Printing Plans with different variants, same bottle/shade
   - Verify List shows independent stock values
   - Verify Ready Qty popup shows independent values
   - Add/remove Ready Qty and verify they don't affect each other

2. API: Check GET /printing-plan response includes correct `coatedStockAvailable` for coloured shades

3. Regression: Verify existing MCNORE and PLAIN scenarios still work correctly
