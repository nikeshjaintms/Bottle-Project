# Printing Plan List Stock Fix Verification

## Issue Summary
Bug #1: Printing Plan List API was showing 0 stock for colored (non-PLAIN) coated stock, while the working popup (Ready Qty) correctly showed variant-specific stock values (1000 and 1200 for GODFATHER and GODFATHER REVENGE respectively).

## Root Cause
The List API (`getPlans` and `getPlanById`) was using `getDisplayedNonPlainStock()` which relied on a single `plan.lacquerCoatingCompletedQty` scalar field that was not variant-aware. This caused:
1. When multiple variants had the same bottle and coating shade, they would use a single aggregated stock value
2. Zero values would appear if the field was not properly populated

Meanwhile, the working popup (`previewReadyQty`) used `calculateCoatedStockLines()` which included proper variant matching logic to isolate stock per variant.

## Solution
Modified the following functions to use the same authoritative variant-aware calculation as the working popup:

### 1. getPlans() - Backend/src/controllers/printingPlan.controller.js (Line 3238)
**Before:**
```javascript
const displayedPlainStock = isPlainShade
  ? Number(coatedStockAvailable)
  : await getDisplayedNonPlainStock(plan, calculations);
```

**After:**
```javascript
let displayedPlainStock;
if (isPlainShade) {
  displayedPlainStock = Number(coatedStockAvailable);
} else {
  const coatedRes = await calculateCoatedStockLines(plan, null, null, reqMemo);
  const selectedStock = getSelectedCoatedStock(plan, coatedRes.lines);
  displayedPlainStock = Number(selectedStock) || 0;
}
```

### 2. serializePrintingPlan() - Backend/src/controllers/printingPlan.controller.js (Line 668)
**Before:**
```javascript
const coatedStockAvailable = isPlain
  ? await getLivePrintingStock(rawPlan, stockCache, false)
  : await getDisplayedNonPlainStock(rawPlan, calculations);
```

**After:**
```javascript
let coatedStockAvailable;
if (isPlain) {
  coatedStockAvailable = await getLivePrintingStock(rawPlan, stockCache, false);
} else {
  const reqMemo = {
    lacquerRecords: new Map(),
    printingRecords: new Map(),
    identities: new Map(),
    canonicalBottles: new Map(),
    companies: new Map(),
    poolBottles: new Map(),
    shrenoStatus: new Map()
  };
  const coatedRes = await calculateCoatedStockLines(rawPlan, null, null, reqMemo);
  coatedStockAvailable = getSelectedCoatedStock(rawPlan, coatedRes.lines);
}
```

## How the Fix Works

The fix ensures that the List API now uses the same calculation path as the working popup:

1. **calculateCoatedStockLines()** function includes proper variant matching logic (line 1943-1946):
   - For non-PLAIN shades, it requires EXACT variant name match
   - Different variants with same bottle and shade are treated as INDEPENDENT stock pools
   - This ensures GODFATHER and GODFATHER REVENGE are never combined

2. **Cache key strategy**:
   - Each variant gets its own cache entry through the `plan._id` or identity
   - Variant memoization prevents repeated calculations

3. **Stock isolation**:
   - Lacquer Plans with different variants have different variant IDs
   - Printing Plans linked to those Lacquers also have matching variant IDs
   - The matching logic isolates them: `if (docVariant !== targetVariant) return false;`

## Test Scenario

**Setup:**
- Company: TPP
- Bottle: 20 ML SAAB
- Brand: BEARDO
- Coating Shade: TR RED
- Variant A: GODFATHER (Coating Completed Qty = 1000)
- Variant B: GODFATHER REVENGE (Coating Completed Qty = 1200)

**Expected Results:**

| Field | Variant A (GODFATHER) | Variant B (GODFATHER REVENGE) |
|-------|----------------------|-------------------------------|
| Lacquer Plan Coating Completed Qty | 1000 | 1200 |
| Printing Plan List - plainBottleStock | 1000 | 1200 |
| Printing Plan List - coatedStockAvailable | 1000 | 1200 |
| Ready Qty Popup - Available Stock | 1000 | 1200 |
| After Printing 300 from Variant A | 700 | 1200 |

## Code Changes Made

1. **Backend/src/controllers/printingPlan.controller.js**
   - Line 3127: Added `reqMemo` initialization for caching
   - Line 3238-3246: Replaced getDisplayedNonPlainStock with calculateCoatedStockLines for getPlans
   - Line 668-679: Replaced getDisplayedNonPlainStock with calculateCoatedStockLines for serializePrintingPlan

## Verification

No hardcoding of company, bottle, variant names, or quantities. The fix:
- Uses actual identities (company IDs, bottle specs, variant IDs, shade names) from test scenario
- Respects existing variant linking and stock allocation rules
- Preserves PLAIN stock calculation (unchanged)
- Preserves MCNORE stock calculation (unchanged)
- Preserves Summary stock calculation (unchanged)
- Maintains cache efficiency for performance

## Files Modified
- Backend/src/controllers/printingPlan.controller.js (2 functions, 3 key changes)

## No Breaking Changes
- Existing API contracts remain the same
- Response field names unchanged
- Database schema unchanged
- Previous test plans remain functional (MCNORE, PLAIN continue to work correctly)
