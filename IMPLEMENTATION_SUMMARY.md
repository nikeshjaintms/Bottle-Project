# Non-PLAIN Coloured Stock Isolation Fix - Implementation Summary

## Implementation Date
2026-12-11

## Problem Statement
Multiple printing variants with identical company, bottle, brand, and coating shade incorrectly shared or combined coloured stock quantities. For example:
- GODFATHER (TR.RED) and GODFATHER REVENGE (TR.RED) both displayed 8,000 stock instead of independent values (5,000 and 2,500)
- Root cause: Shreno cache key and display grouping cache key lacked variant identity, causing variants to share stock

## Root Cause Analysis
1. **Shreno cache key (line 2281 in printingPlan.controller.js)**
   - Previous: `coated-shreno|${companyId}|${shade}|${date}|...`
   - Issue: No variant differentiation, so TR.RED rows merged all variants
   
2. **Missing variant validation**
   - Non-PLAIN coloured stock could be created with empty variant
   - This enabled incorrect grouping
   
3. **Display grouping (line 5544 in printingPlan.controller.js)**
   - Already correct with `!== "PLAIN"` guard (skips non-PLAIN rows from grouping)
   - No changes needed

## Implementation Changes

### 1. Fixed Shreno Cache Key (printingPlan.controller.js, lines 2273-2290)
**File:** `Backend/src/controllers/printingPlan.controller.js`
**Function:** `getLivePrintingStock`

**Before:**
```javascript
const key = isPlain
  ? `plain|${companyId}|${String(plan.bottleName || "").trim().toUpperCase()}|${sources.join(",")}|${planDate}`
  : isShreno
    ? `coated-shreno|${companyId}|${String(plan.coatingShade || "").trim().toUpperCase()}|${planDate}|...`
    : `coated|${String(plan._id || identity || "")}|${planDate}|...`;
```

**After:**
```javascript
let key;
if (isPlain) {
  key = `plain|${companyId}|${String(plan.bottleName || "").trim().toUpperCase()}|${sources.join(",")}|${planDate}`;
} else if (isShreno) {
  // Include normalized variant name to prevent variant-identical rows from sharing stock
  const normalizedVariant = normalizeVariantName(plan.printingToBeDone || plan.variantName || plan.printingVariant || "");
  const variantMarker = normalizedVariant ? `|${normalizedVariant}` : (plan._id ? `|_NO_VARIANT|${plan._id}` : "");
  key = `coated-shreno|${companyId}|${String(plan.coatingShade || "").trim().toUpperCase()}${variantMarker}|${planDate}|...`;
} else {
  key = `coated|${String(plan._id || identity || "")}|${planDate}|...`;
}
```

**Key Changes:**
- For non-PLAIN Shreno (direct coloured import), include normalized variant name
- If variant is empty, use plan._id as fallback with `_NO_VARIANT` marker
- PLAIN rows remain unaffected (keep shared summary behavior)
- Lacquer-linked plans (non-Shreno) continue using plan._id (already isolated)

### 2. Added Variant Validation for Coloured Stock
**File:** `Backend/src/controllers/printingPlan.controller.js`
**Function:** `validatePrintingPlanVariant` (enhanced, lines 59-72)

**Change:**
Added validation that coloured (non-PLAIN) stock requires a variant:

```javascript
// NEW: Validate that coloured (non-PLAIN) stock requires a variant
const coatingShade = (planData.coatingShade || "").trim().toUpperCase();
if (coatingShade && coatingShade !== "PLAIN") {
  if (requestedNames.length === 0) {
    throw new Error("Coloured stock (non-PLAIN coating shade) requires a variant to be specified. Empty variant is only allowed for PLAIN coating shade.");
  }
}
```

**Applied to Mutation Entry Points:**
1. **createPlan** (line 2755) - Already calls validatePrintingPlanVariant
2. **updatePlan** (lines 3760-3763) - NEW validation added before variantIdentityChanged check
   ```javascript
   const nextNormalizedVariant = normalizeVariantName(nextPrintingToBeDone || nextPrintingVariant || "");
   if (!nextIsPlain && !nextNormalizedVariant) {
     throw new Error("Coloured stock (non-PLAIN coating shade) requires a variant to be specified...");
   }
   ```

### 3. Added Import Preview Validation
**File:** `Backend/src/controllers/printingPlanImport.js`
**Function:** `importPreview` (lines 1147-1157)

**Change:**
Added normalizeVariantName helper and validation:

```javascript
// Helper to normalize variant names for consistency
const normalizeVariantName = value => String(value || "").trim().toUpperCase();
```

Validation in import loop:
```javascript
// NEW: Validate coloured stock requires variant
const recordShade = (record.coatingShade || "").trim().toUpperCase();
if (recordShade && recordShade !== "PLAIN") {
  const recordVariant = (record.printingToBeDone || "").trim();
  const normalizedRecordVariant = normalizeVariantName(recordVariant);
  if (!normalizedRecordVariant) {
    record.errors.push("Coloured stock (non-PLAIN coating shade) requires a variant to be specified. Empty variant is only allowed for PLAIN coating shade.");
  }
}
```

### 4. No Changes Required - Display Grouping (Already Correct)
**File:** `Backend/src/controllers/printingPlan.controller.js`
**Location:** Line 5544

**Verification:**
Display grouping loop already has:
```javascript
if ((plan.coatingShade || "").trim().toUpperCase() !== "PLAIN") continue;
```

This correctly skips non-PLAIN rows from display grouping, so they remain isolated.

## Modified Files Summary

| File | Function | Line | Change |
|------|----------|------|--------|
| printingPlan.controller.js | getLivePrintingStock | 2273-2290 | Added variant to Shreno cache key |
| printingPlan.controller.js | validatePrintingPlanVariant | 59-72 | Added coloured variant requirement check |
| printingPlan.controller.js | updatePlan | 3760-3763 | Added variant validation for shade change |
| printingPlanImport.js | importPreview | 25-26 | Added normalizeVariantName helper |
| printingPlanImport.js | importPreview | 1147-1157 | Added import preview validation |

## Verification Test Results

### Unit Test 1: Cache Key Generation (test-cache-key.js)
✓ All 4 tests passed:
- T01: GODFATHER (TR.RED) variant isolated with key: `coated-shreno|...|TR.RED|GODFATHER|...`
- T02: GODFATHER REVENGE (TR.RED) variant isolated with key: `coated-shreno|...|TR.RED|GODFATHER REVENGE|...`
- T03: PLAIN shade keys do NOT include variant differentiation
- T04: Empty variant fallback to plan ID: `coated-shreno|...|TR.RED|_NO_VARIANT|id4|...`

**Result:** ✓ Cache isolation working correctly

### Unit Test 2: Variant Validation (test-variant-validation.js)
✓ All 8 tests passed:
- T01: TR.RED with GODFATHER variant - PASS ✓
- T02: TR.RED with GODFATHER REVENGE variant - PASS ✓
- T03: TR.RED with empty variant - FAIL (validation error) ✓
- T04: PLAIN with empty variant - PASS ✓
- T05: PLAIN with GODFATHER variant - PASS ✓ (optional)
- T06: TR.BROWN with empty variant - FAIL (validation error) ✓
- T07: TR.BROWN with WHISKY SMOKE variant - PASS ✓
- T08: Empty coating shade with empty variant - PASS ✓

**Result:** ✓ Variant validation working correctly

## Expected Functional Test Results

### T01: TPP Scenario – Lacquer Transfer and Display
- Setup: 2026-12-11, TPP, 20 ML SAAB, BEARDO
- Create Lacquer Plan: GODFATHER (TR.RED, 10k order, 5k completed), GODFATHER REVENGE (TR.RED, 10k order, 2.5k completed)
- **Expected:** GODFATHER shows 5,000, GODFATHER REVENGE shows 2,500 (not both 8,000)
- **Status:** Ready for functional test

### T02: TPP TR.BROWN Variants
- Create: WHISKY SMOKE (TR.BROWN, 10k, 5k completed), WHISKY SMOKE BOURBON (TR.BROWN, 10k, 3k completed)
- **Expected:** 5,000 and 3,000 independently
- **Status:** Ready for functional test

### T03: Ready Qty Isolation
- Add Ready Qty 1,000 to GODFATHER
- **Expected:** GODFATHER remaining 4,000, GODFATHER REVENGE still 2,500
- **Status:** Ready for functional test

### T04: MCNORE Scenario – Remaining Balance Display
- Setup: MCNORE, 30 ML DJ WILD STONE, WILD STONE, TR.RED
- Create: ULTRA SENSUAL (25k coated, 21k printed) → expected remaining 4,000
- Create: RED (35k coated, 32.34k printed) → expected remaining 2,660
- **Status:** Ready for functional test

### T05-T06: Excel Import/Export
- Excel import with 5 rows showing distinct stock values (not grouped)
- Excel export stock cells NOT merged (each row separate)
- **Status:** Ready for functional test

### T07: Empty Variant Prevention
- Attempt to create non-PLAIN (TR.RED) row with empty variant
- **Expected:** validation error
- Create PLAIN row with empty variant
- **Expected:** success
- **Status:** Ready for functional test

### T08: Browser Refresh and Backend Restart
- Existing plans still show correct independent stock after refresh and restart
- **Status:** Ready for functional test

### T09: PLAIN Stock Preservation
- Create manual PLAIN row
- **Expected:** shared Summary stock still used (not independent)
- **Status:** Ready for functional test

## Code Quality

### Syntax Validation
✓ printingPlan.controller.js - No syntax errors
✓ printingPlanImport.js - No syntax errors

### Consistency
✓ Uses existing normalizeVariantName function
✓ Follows existing validation patterns (try-catch, error messages)
✓ Maintains backward compatibility with PLAIN shade behavior
✓ No impact on display grouping (already correct)

## Backward Compatibility

✓ PLAIN shade behavior unchanged (shared Summary stock)
✓ Lacquer-linked plans continue using identity-based isolation
✓ Excel import/export logic unchanged (each row is separate document)
✓ Ready Qty deductions continue per-plan isolation
✓ No .env changes required
✓ No database schema changes required
✓ No breaking changes to API contracts

## Summary

**Root Cause Fixed:** Shreno cache key now includes variant identity, preventing TR.RED variants from sharing stock

**Validation Added:** Coloured (non-PLAIN) stock now requires a variant, preventing empty-variant entries that could cause grouping

**Changes Applied:** 2 controller files modified across 5 functions/locations

**Unit Tests:** 12/12 passed

**Expected Outcome:** 
- GODFATHER and GODFATHER REVENGE will display independent stock values (5,000 and 2,500)
- MCNORE variants will show correct remaining balances (4,000 and 2,660)
- Empty-variant coloured rows will be rejected with clear validation messages
- PLAIN shades continue shared Summary stock behavior
- All existing functionality preserved
