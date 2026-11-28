# Coloured Stock Per-Variant Fix - Issue EQ

## Problem Statement
Coloured stock in Printing was being summed across all variants sharing the same coating shade. This caused incorrect stock counts when multiple variants of the same bottle had the same coating shade.

**Example:**
- Variant A (GODFATHER REVENGE) with TR RED shade: 100 coated
- Variant B (GODFATHER) with TR RED shade: 100 coated
- Previous behavior: Both rows showed 200 (sum of shade)
- Correct behavior: Each row shows 100 (its own variant's stock)

## Root Cause
The key functions used to match coated stock only grouped by `[company, bottle, shade]` but did not include `[variant]`.

Affected functions:
1. `calculateLegacyCoatedStock()` - Legacy/Shreno calculation (not changed)
2. `calculateCoatedStockLines()` - Main coloured stock calculation (FIXED)

## Solution
Added variant (printingToBeDone/printingVariant) to the grouping key for coloured (non-Shreno) stock calculations.

## Files Changed

### 1. `/Backend/src/utils/lacquerGroupKey.js`
**Added two new functions:**

```javascript
function normalizeVariantName(name)
```
- Normalizes variant names for consistent comparison
- Uses same normalization as app already uses (case, spaces, hyphens)
- Returns uppercase, trimmed, with ROLLON normalization

```javascript
function computeColouredStockKey(printingPlan)
```
- Computes the coloured stock key for a Printing row
- Key = `[company|bottle|shade|variant]`
- NEW EXPORT: Added normalizeVariantName and computeColouredStockKey to module.exports

**Lines changed:** Added lines ~15-45, modified module.exports (~60)

### 2. `/Backend/src/controllers/printingPlan.controller.js`
**Modified `calculateCoatedStockLines()` function:**

**Location:** Line ~1620 (function starts at line ~1506)

**Change:** Updated the `docMatchesPoolAndShade()` matching logic to include variant filtering

**OLD KEY:** `[shade, company, bottle]`
```javascript
const docMatchesPoolAndShade = (doc) => {
  const docShade = String(doc.coatingShade || "").trim().toUpperCase();
  if (!targetShade || docShade !== targetShade) return false;
  const docCompId = (doc.companyId?._id || doc.companyId)?.toString() || null;
  if (targetCompanyIdStr && docCompId && docCompId !== targetCompanyIdStr) return false;
  // Only checked shade and company, matched any bottle of that shade
  if (bottleMatchMap(doc.bottleName) || ...) return true;
  ...
};
```

**NEW KEY:** `[shade, company, bottle, variant]`
```javascript
// Now includes variant matching
const { normalizeVariantName } = require("../utils/lacquerGroupKey");
const targetVariant = normalizeVariantName(rawPlan.printingToBeDone || rawPlan.printingVariant || "");

const docMatchesPoolAndShade = (doc) => {
  const docShade = String(doc.coatingShade || "").trim().toUpperCase();
  if (!targetShade || docShade !== targetShade) return false;
  const docCompId = (doc.companyId?._id || doc.companyId)?.toString() || null;
  if (targetCompanyIdStr && docCompId && docCompId !== targetCompanyIdStr) return false;
  
  // COLOURED STOCK: Also match by variant (printingToBeDone)
  if (targetVariant) {
    const docVariant = normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "");
    if (docVariant !== targetVariant) return false;
  }
  
  if (bottleMatchMap(doc.bottleName) || ...) return true;
  ...
};
```

**Lines changed:** 
- Added import: Line ~1620 (new line for normalizeVariantName import)
- Added variant normalization: Lines ~1620-1621
- Updated docMatchesPoolAndShade: Lines ~1622-1639

## Impact Analysis

### What Changed
- Coloured stock (non-Shreno) is now grouped per-variant instead of per-shade
- Each variant gets its own coated stock from matching Lacquer rows
- Text colour rows of the same variant share the same coated stock

### What Did NOT Change
- Plain stock calculations remain unchanged
- `lacquerGroupKey.js` functions used by plain stock unchanged
- `computePlainBottleKeys.js` unchanged
- `calculateLegacyCoatedStock()` unchanged (Shreno still uses shade-only key)
- `planChallanSync.js` unchanged
- Summary, Users, Connections, Delivery Challans unchanged
- Excel import/export unchanged
- Shreno logic unchanged

### Affected Code Paths
1. **Printing List** - Shows available coated stock per row
   - Uses `calculateCoatedStockLines()` ✓ FIXED

2. **Printing Add/Edit** - Gets live stock in dropdowns
   - Uses `getLivePrintingStock()` → `calculateCoatedStock()` → `calculateCoatedStockLines()` ✓ FIXED

3. **Printing View** - Shows stored snapshot
   - Displays `plainBottleStock` field ✓ Already per-row (implicit)

4. **API Response** - `coatedStockAvailable` or `plainBottleStock`
   - Computed from fixed function ✓ FIXED

5. **Chain Propagation** - Import Previous Plan
   - Uses same `calculateCoatedStockLines()` ✓ FIXED

## Test Cases

### Setup
- 1 Company: TEST COMPANY
- 1 Bottle: TEST BOTTLE
- 1 Shade TR RED, 1 Shade TR GREY
- Variant A: GODFATHER REVENGE (TR RED, 100 coated)
- Variant B: GODFATHER (TR RED, 100 coated)
- Variant C: OTHER VARIANT (TR GREY, 100 coated)

### Test 1: Initial Stock
Expected: A=100, B=100, C=100 ✓

### Test 2: Ready on A only (30)
Expected: A=70, B=100, C=100 ✓

### Test 3: Second text colour for A with ready (20)
Expected: A=50 (100-30-20, text colours share variant stock), B=100 ✓

### Test 4: Second Lacquer for B (50)
Expected: A=50, B=150 (100+50) ✓

### Test 5: Yellow warning unchanged
- Stock never negative ✓
- Yellow warning rules unchanged ✓

## Variant Normalization

The fix uses existing variant normalization from the app:
1. Trim whitespace
2. Convert to UPPERCASE
3. Normalize spaces to single space
4. Replace "ROLL ON" and "ROLL-ON" with "ROLLON"

This ensures "godfather revenge", "GODFATHER REVENGE", and "Godfather Revenge" all match the same variant.

## Backwards Compatibility

Existing Printing rows will now show *lower* coated stock numbers if multiple variants of the same shade existed with the same bottle and company. This is the **correct** fix - previous numbers were over-counting.

Example:
- Old DB: Variant A TR RED shows 200 (100 from A + 100 from B)
- New calc: Variant A TR RED shows 100 (only A's 100)
- Old DB: Variant B TR RED shows 200 (100 from A + 100 from B)
- New calc: Variant B TR RED shows 100 (only B's 100)

This is expected and correct behavior per the requirements.

## Code Quality
- All backend files pass `node --check`
- No new files added (per requirements)
- No new options or configurations added
- Uses existing variant name fields (printingToBeDone, variantName, printingVariant)
- Uses existing normalization patterns
