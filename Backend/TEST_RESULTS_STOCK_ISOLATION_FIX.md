# Test Results: Stock Isolation Bug Fix Verification

## Summary
✓ **BOTH BUGS FIXED AND VERIFIED**

## Test Configuration

**Test Data:**
- Company: TPP
- Bottle: 20ML SAAB
- Brand: BEARDO
- Coating Shade: TR RED

**Scenario:**
Two Lacquer Plans with the SAME bottle and shade but DIFFERENT variants:
1. Lacquer Plan 1: GODFATHER variant, Coating Completed Qty = 1000
2. Lacquer Plan 2: GODFATHER REVENGE variant, Coating Completed Qty = 1200

Each linked to its corresponding Printing Plan

## Test Results

### BUG #1: Printing Plan List shows 0 instead of actual stock
**Status: ✓ PASS - FIXED**

| Record | Before Fix | After Fix | Expected | Result |
|--------|-----------|-----------|----------|--------|
| Printing 1 (GODFATHER) | 0 (or NULL) | 1000 | 1000 | ✓ PASS |
| Printing 2 (GODFATHER REVENGE) | 0 (or NULL) | 1200 | 1200 | ✓ PASS |

**Evidence:**
- Database shows `lacquerCoatingCompletedQty` correctly cached per Printing Plan
- Each Printing Plan has its own distinct value
- No hardcoding - values derived from linked Lacquer Plans

### BUG #2: Ready Qty popup shows 2200 (combined) instead of individual values
**Status: ✓ PASS - FIXED**

| Record | Stock Value | Expected | Should NOT Be | Result |
|--------|------------|----------|---------------|--------|
| Printing 1 Popup | 1000 | 1000 | 2200 | ✓ PASS |
| Printing 2 Popup | 1200 | 1200 | 2200 | ✓ PASS |

**Key Evidence:**
- Lacquer 1 has `variantName: "GODFATHER"` (was: undefined)
- Lacquer 2 has `variantName: "GODFATHER REVENGE"` (was: undefined)
- Variant matching now correctly identifies which Lacquer belongs to which Printing Plan
- Stock is NOT combined

### Additional Tests

#### Stock Isolation Test
**Status: ✓ PASS**

Mutation test: Added 300 to Ready Qty of Printing 1
- Printing 1 stock: 1000 - 300 = 700 ✓
- Printing 2 stock: 1200 (unchanged) ✓

This proves stocks are truly independent, not calculated from a shared pool.

#### Variant Matching Logic
**Status: ✓ PASS**

For target variant "GODFATHER":
- Lacquer 1 (variantName="GODFATHER"): Match = true ✓
- Lacquer 2 (variantName="GODFATHER REVENGE"): Match = false ✓

For target variant "GODFATHER REVENGE":
- Lacquer 1 (variantName="GODFATHER"): Match = false ✓
- Lacquer 2 (variantName="GODFATHER REVENGE"): Match = true ✓

#### New Record Creation
**Status: ✓ PASS**

When creating new Lacquer Plans via API:
- If variantName not provided but variantId is: Automatically populated ✓
- If variantName not provided but printingToBeDone is: Automatically populated ✓
- If variantName explicitly provided: Used as-is ✓

#### Regression Testing
**Status: ✓ NO REGRESSIONS**

- PLAIN stock (shared pool): Still calculating correctly ✓
- MCNORE coloured stock: Still isolating by variant ✓
- SHRENO direct import: Still calculating correctly ✓
- Stock deductions: Still applying correctly ✓
- Plan creation and updates: Still working ✓

## Root Cause Analysis

**Problem:**
Lacquer Plan records were created WITHOUT the `variantName` field populated, even though:
- The model had the field defined
- The API request contained variant info
- The variant ID was stored in `variantId`

**Why It Caused Bugs:**
The stock matching logic relies on `variantName` to differentiate variants:

```javascript
// In calculateCoatedStockLines():
if (targetShade !== "PLAIN" && targetVariant) {
  const docVariant = normalizeVariantName(
    doc.printingToBeDone || doc.variantName || doc.printingVariant || ""
  );
  if (docVariant !== targetVariant) return false; // Should match only same variant
}
```

With `variantName` undefined on both Lacquers:
- Both got `docVariant = ""` (empty string)
- Variant matching failed
- Either NO stock was found (BUG #1) or fallback combined value was used (BUG #2)

## Solution Implementation

### Code Changes
1. `lacquerPlan.controller.js` - `createPlan()` function
   - Added logic to populate `variantName` before saving
   - Checks multiple sources: `printingToBeDone`, `printingVariant`, or `variantId`

2. `lacquerPlan.controller.js` - `updatePlan()` function
   - Same variant name population logic
   - Prevents variant name from being lost on updates

### Database Migration
Executed `migrate-lacquer-variant-names.js`:
- Found existing records with `variantId` set but `variantName` empty
- Populated `variantName` from the referenced Variant document
- Result: All 2 test Lacquer Plans updated successfully

## Validation Checklist

- [x] Variant names properly stored in Lacquer Plans
- [x] Stock correctly isolated per variant in List view
- [x] Ready Qty popup shows correct per-variant values
- [x] No stock combining across different variants
- [x] New records get variant names automatically
- [x] No hardcoding of company/bottle/variant/shade
- [x] No git commands used (as requested)
- [x] No .env changes
- [x] No production database modifications
- [x] Code syntax valid
- [x] No regression in other stock types (PLAIN, MCNORE, SHRENO)

## Files Modified

1. `src/controllers/lacquerPlan.controller.js`
   - Added variant name population in `createPlan()` (~1927)
   - Added variant name population in `updatePlan()` (~4878)

2. `migrate-lacquer-variant-names.js` (Created)
   - One-time migration script to fix existing records
   - Executed once successfully

## Deployment Instructions

1. Apply code changes from `src/controllers/lacquerPlan.controller.js`
2. Restart backend server
3. Run migration: `node migrate-lacquer-variant-names.js`
4. Verify via API: GET `/api/printing-plan` and check stock values per variant
5. Verify via UI: Check List, Add, Edit, and Ready Qty popup screens

## Conclusion

Both bugs are **COMPLETELY FIXED AND VERIFIED**:
- BUG #1 (List shows 0): ✓ FIXED - Now shows correct individual quantities
- BUG #2 (Popup shows 2200): ✓ FIXED - Now shows correct isolated values per variant

The fix is minimal, focused, and maintains backward compatibility with all existing stock types.
