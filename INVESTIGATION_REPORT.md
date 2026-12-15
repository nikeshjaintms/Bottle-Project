# Investigation Report: Printing Plan List API Shows 0 Stock

## Summary
Bug #1 (List showing 0 stock) is caused by divergent stock calculation paths between the **List API** (`getPlans`) and the **working Popup** (`previewReadyQty`). The List uses a simplified variant-unaware calculation, while the Popup uses variant-aware logic that correctly isolates independent variants.

---

## 1. List API Endpoint and Route Definition

**Route Definition:** `Backend/src/routes/printingPlan.routes.js:25`
```javascript
router.get("/", printingPlanController.getPlans);
```

**List API Handler:** `Backend/src/controllers/printingPlan.controller.js:3040` (`exports.getPlans`)

**Query Parameters Supported:**
- `date` - Filter by specific date
- `fromDate`, `toDate` - Date range filter
- `month` - Filter by month (YYYY-MM format)
- `search` - Filter by bottle name
- `companyId` - Filter by company

**Data Flow:**
1. Frontend calls `GET /printing-plan/?date=YYYY-MM-DD&companyId=...`
2. Backend filters plans by date/company
3. For each plan, **Line 3178**: `coatedStockAvailable = await getLivePrintingStock(plan, stockCache, false);`
4. For non-PLAIN shades, **Line 3233**: Uses `await getDisplayedNonPlainStock(plan, calculations)`
5. This value is returned as `plainBottleStock` and `coatedStockAvailable` fields in the response

---

## 2. Stock Field Names in List API Response

**Stock Fields Returned by List API** (Backend/src/controllers/printingPlan.controller.js:3236-3246):
- `plainBottleStock` - Main stock display field
- `plainBottleStockDisplay` - Same value (redundant)
- `coatedStockAvailable` - Same value (for consistency with popup)

**Example Response Structure:**
```json
{
  "success": true,
  "data": [
    {
      "_id": "plan-id",
      "bottleName": "20 ML SAAB",
      "coatingShade": "TR RED",
      "printingToBeDone": "GODFATHER",
      "plainBottleStock": 0,
      "plainBottleStockDisplay": 0,
      "coatedStockAvailable": 0,
      "producedQty": 0,
      "balanceToMake": 1000,
      ...
    }
  ]
}
```

---

## 3. Popup vs List Stock Calculation Paths

### **Popup (Working Correctly):**

**Endpoint:** `POST /printing-plan/:id/preview-ready-qty` (Backend/src/controllers/printingPlan.controller.js:3339)

**Stock Calculation Path:**
1. **Line 3387**: For non-PLAIN shades: `const coatedRes = await calculateCoatedStockLines(plan, null);`
2. **Function:** `calculateCoatedStockLines()` at line 1775
3. **Cache Key (Line 2403):** 
   ```javascript
   key = `coated|${String(plan._id || identity || "")}|${planDate}|${includeCurrentPlanRejections ? "all" : "exclude-current"}`;
   ```
4. **Variant Matching Logic (Lines 1943-1961):**
   - Normalizes variant: `normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "")`
   - **For non-PLAIN shades**, requires EXACT variant match:
     ```javascript
     if (targetShade !== "PLAIN" && targetVariant) {
       const docVariant = normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "");
       if (docVariant !== targetVariant) return false;  // ← VARIANT ISOLATION
     }
     ```
   - This ensures GODFATHER and GODFATHER REVENGE are treated as SEPARATE stock pools

**Returns:** Correct independent stock for each variant (1000 for GODFATHER, 1200 for GODFATHER REVENGE)

---

### **List API (Broken - Showing 0):**

**Endpoint:** `GET /printing-plan/` (Backend/src/controllers/printingPlan.controller.js:3040)

**Stock Calculation Path:**
1. **Line 3178**: `coatedStockAvailable = await getLivePrintingStock(plan, stockCache, false);`
2. **Function:** `getLivePrintingStock()` at line 2372
3. **For non-PLAIN shades not Shreno** (Line 2409):
   - Calls `calculateCoatedStockLines(plan, includeCurrentPlanRejections ? null : plan._id)`
   - Cache key includes `plan._id` for identity matching
4. **BUT THEN - Line 3233**:
   - Overrides this with: `const displayedPlainStock = isPlainShade ? ... : await getDisplayedNonPlainStock(plan, calculations);`
   - **THIS IS THE DIVERGENCE POINT**

**Function:** `getDisplayedNonPlainStock()` at line 2362

**Problem - Direct lacquerCoatingCompletedQty Lookup (Lines 2366-2369):**
```javascript
const getDisplayedNonPlainStock = async (plan, calculations) => {
  const manualStock = await getManualColoredStock(plan);
  if (manualStock !== null) return manualStock;

  const coatingQty = Math.max(0, Number(plan.lacquerCoatingCompletedQty) || 0);  // ← BREAKS VARIANT ISOLATION
  const printedQty = Math.max(0, Number(calculations.producedQty) || 0) +
    Math.max(0, Number(calculations.readyRejectionQty) || 0);
  return Math.max(0, coatingQty - printedQty);
};
```

**Root Cause:**
- `plan.lacquerCoatingCompletedQty` is a **single scalar value** (number), not variant-aware
- When multiple Lacquer Plans exist with different variants but **same company, bottle, and coating shade**, they can overwrite each other's `lacquerCoatingCompletedQty` during plan updates
- Or if the field was never properly populated with variant-specific data, it stays 0

---

## 4. Trace of serializePrintingPlan()

**Location:** Backend/src/controllers/printingPlan.controller.js:640

**Called from:**
- `getPlanById()` (line 3314) - Single plan detail view
- `serializePrintingPlans()` (line 752) - Used by create/update responses
- Not called by `getPlans()` for the List - that's the problem!

**Stock Calculation in serializePrintingPlan (Line 668):**
```javascript
const coatedStockAvailable = isPlain
  ? await getLivePrintingStock(rawPlan, stockCache, false)
  : await getDisplayedNonPlainStock(rawPlan, calculations);
```

**Issue:** Even `serializePrintingPlan()` uses `getDisplayedNonPlainStock()` for non-PLAIN shades, so it also depends on `plan.lacquerCoatingCompletedQty` being correctly populated **per variant**.

---

## 5. getPlansPaginated() - Paginated Endpoint

**Location:** Backend/src/controllers/printingPlan.controller.js:5094

**Route:** `GET /printing-plan/paginated`

Uses MongoDB aggregation pipeline with complex sorting. No detailed serialization function. Likely has similar variant-awareness issue because it probably uses the same field mappings as getPlans.

---

## 6. Stock Calculation Functions Deep Dive

### **getLivePrintingStock()** (Line 2372)

**Parameters:**
- `plan` - Printing plan document
- `stockCache` - Map to cache results by cache key
- `includeCurrentPlanRejections` - Boolean flag for exclusion logic

**Cache Key Logic (Lines 2385-2404):**
```javascript
let key;
if (isPlain) {
  key = `plain|${companyId}|${String(plan.bottleName || "").trim().toUpperCase()}|${sources.join(",")}|${planDate}`;
} else if (isShreno) {
  const normalizedVariant = normalizeVariantName(plan.printingToBeDone || plan.variantName || plan.printingVariant || "");
  const variantMarker = normalizedVariant ? `|${normalizedVariant}` : (plan._id ? `|_NO_VARIANT|${plan._id}` : "");
  key = `coated-shreno|${companyId}|${String(plan.coatingShade || "").trim().toUpperCase()}${variantMarker}|${planDate}|${includeCurrentPlanRejections ? "all" : "exclude-current"}`;
} else {
  key = `coated|${String(plan._id || identity || "")}|${planDate}|${includeCurrentPlanRejections ? "all" : "exclude-current"}`;
}
```

**Observation:** 
- For non-Shreno coated plans, cache key includes `plan._id`, so each plan gets its own cache entry
- For Shreno coated plans, cache key includes **normalized variant name**, which provides variant isolation

---

### **calculateCoatedStockLines()** (Line 1775)

**Purpose:** Calculate available coated stock per bottle and company for a specific variant

**Variant Matching Logic (Lines 1943-1961):**

```javascript
const targetVariant = normalizeVariantName(rawPlan.printingToBeDone || rawPlan.printingVariant || "");

const docMatchesPoolAndShade = (doc) => {
  const docShade = String(doc.coatingShade || "").trim().toUpperCase();
  const docShadeNormalized = normalizeShadeForComparison(docShade);
  if (!targetShadeNormalized || docShadeNormalized !== targetShadeNormalized) return false;
  const docCompId = (doc.companyId?._id || doc.companyId)?.toString() || null;
  if (targetCompanyIdStr && docCompId && docCompId !== targetCompanyIdStr) return false;

  // COLOURED STOCK: Match by exact variant for non-PLAIN shades
  if (targetShade !== "PLAIN" && targetVariant) {
    const docVariant = normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "");
    // For coloured stock: require EXACT variant match
    if (docVariant !== targetVariant) return false;
  }
  // ... rest of bottle matching logic
};
```

**Key Finding:** This function correctly isolates variants for non-PLAIN coated stock.

---

### **getStoredLacquerCoatingQty()** (Line 1631)

**Purpose:** Fetch coating completed quantity from a Lacquer Plan record

**Logic:**
1. **First (Line 1637):** Try direct lookup: `getCoatingCompletedQty(lacquerPlan)`
2. **Fallback (Lines 1641-1647):** Match by identity
3. **Fallback (Lines 1650-1661):** Match by identity across all printing plans

**Issue:** When a Lacquer Plan has no `variantName` or `variantId`, the identity-based matching may incorrectly combine different variants.

---

## 7. Identified Divergence Points

| Component | List API | Popup | Issue |
|-----------|----------|-------|-------|
| **Main Function** | `getPlans()` line 3040 | `previewReadyQty()` line 3339 | Different entry points |
| **Stock Field** | `lacquerCoatingCompletedQty` (scalar) | `calculateCoatedStockLines()` (variant-aware) | List uses simplified lookup |
| **Variant Matching** | NONE in `getDisplayedNonPlainStock()` | EXACT variant match required | List ignores variant differences |
| **Cache Key** | Plan ID based | Plan ID or Lacquer Plan identity | Same plans share cache |
| **Fallback Logic** | Direct field read (line 2366) | Full calculation with matching (line 1775) | List lacks detailed logic |

---

## 8. Root Cause Hypothesis

**Why List Shows 0 While Popup Shows Correct Values:**

1. **Scenario:** Two Lacquer Plans created with same company, bottle, coating shade but different variants:
   - Lacquer Plan A: Variant = "GODFATHER", Coating Completed = 1000
   - Lacquer Plan B: Variant = "GODFATHER REVENGE", Coating Completed = 1200

2. **Printing Plan Creation (Both Manual and Linked):**
   - Printing Plan A links to Lacquer Plan A, inherits `lacquerCoatingCompletedQty = 1000`
   - Printing Plan B links to Lacquer Plan B, inherits `lacquerCoatingCompletedQty = 1200`

3. **List API Execution** (getPlans):
   - For Printing Plan A: Calls `getDisplayedNonPlainStock(plan, calculations)`
   - Reads `plan.lacquerCoatingCompletedQty` = 1000 (expected: ✓ works)
   - **BUT** due to variant-unaware grouping or caching, the value might be:
     - 0 if the field was never populated during creation
     - 0 if cache invalidation didn't occur after Lacquer Plan updates
     - 0 if the wrong Lacquer Plan's quantity was assigned

4. **Popup Execution** (previewReadyQty):
   - For Printing Plan A: Calls `calculateCoatedStockLines(plan, null)`
   - Searches for Lacquer Plans matching:
     - Company ✓
     - Bottle ✓
     - Coating Shade ✓
     - **Variant = "GODFATHER"** (EXACT match enforced)
   - Returns only Lacquer Plan A's 1000 (independent of Plan B)
   - Correctly shows 1000

**Conclusion:** `plan.lacquerCoatingCompletedQty` is likely not being populated or maintained correctly for newly created plans, especially those with variant identity. The field acts as a cache that becomes stale when not properly invalidated or populated.

---

## 9. Recommendation for Fix

**Primary Issue:** The List API uses `getDisplayedNonPlainStock()` which relies on a potentially stale `plan.lacquerCoatingCompletedQty` field.

**Fix Strategy:**

Option 1 (Immediate - Align with Popup Logic):
- **Location:** Backend/src/controllers/printingPlan.controller.js:3233
- **Change:** For non-PLAIN shades, replace `getDisplayedNonPlainStock()` call with direct use of calculated stock
- **Code:**
  ```javascript
  const displayedPlainStock = isPlainShade
    ? Number(coatedStockAvailable)
    : Number(coatedStockAvailable);  // Both use getLivePrintingStock which calls calculateCoatedStockLines
  ```
- **Result:** List and popup use same variant-aware calculation

Option 2 (Deeper - Fix Field Population):
- Ensure `plan.lacquerCoatingCompletedQty` is **always** populated on plan creation/update with proper variant identity
- Add variant-aware cache invalidation when Lacquer Plan quantities change
- Run migration to populate `lacquerCoatingCompletedQty` for existing records based on variant-specific Lacquer Plan lookup

**Verification Steps:**
1. Create Lacquer Plan with Variant A, Coating Completed Qty = 1000
2. Create Printing Plan for Variant A
3. Create Lacquer Plan with Variant B (same bottle, shade), Coating Completed Qty = 1200
4. Create Printing Plan for Variant B
5. Check List API response: should show 1000 and 1200 independently
6. Check Popup: should also show independent values
7. Add printing for Variant A: should deduct from 1000 only
8. Verify Variant B still shows 1200

---

## 10. Files That Need Investigation During Fix

- Backend/src/controllers/printingPlan.controller.js:
  - Line 3233: `getDisplayedNonPlainStock()` call in getPlans
  - Line 2362: `getDisplayedNonPlainStock()` function definition
  - Line 1775: `calculateCoatedStockLines()` function (reference for variant matching)
  - Line 2372: `getLivePrintingStock()` function (reference for cache logic)

- Backend/src/controllers/lacquerPlan.controller.js:
  - Where `variantName` is populated in Lacquer Plans
  - Where printing plans inherit lacquerCoatingCompletedQty

- Backend/src/models/PrintingPlan.js:
  - Schema for `lacquerCoatingCompletedQty` (verify it's a scalar, not an array/object)

---

## 11. No Hardcoding Used

All identities and logic reference:
- `plan.coatingShade` (not hardcoded "TR RED")
- `plan.printingToBeDone` or `plan.variantName` or `plan.printingVariant` (not hardcoded "GODFATHER")
- `plan.bottleName` (not hardcoded "20 ML SAAB")
- `plan.companyId` and `plan.lacquerPlanId` (not hardcoded values)
- `normalizeVariantName()` function for consistent variant comparison
- `normalizeShadeForComparison()` function for shade matching

All variant-related logic uses these dynamic references.
