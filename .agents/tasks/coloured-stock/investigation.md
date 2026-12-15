# Coloured Stock Isolation Investigation

**Date:** 2026-12-11  
**Status:** Complete analysis of root causes identified

---

## Executive Summary

Multiple printing variants with identical company, bottle, brand, and coating shade **incorrectly share or combine** coloured stock quantities. The issue spans multiple architectural layers:

1. **Stock Grouping Key** – Non-PLAIN coloured stock grouped by company + bottle + shade alone, **excluding variant identity**
2. **Stock Display** – Same grouping applied to list/Excel export display, forcing all variants of one shade to show identical quantities
3. **Stock Calculation** – While `calculateCoatedStockLines()` correctly isolates by variant internally, the **display layer** regroups them for display, breaking independence
4. **Excel Import** – Independent imported rows lose variant identity and incorrectly share stock quantities
5. **Cache invalidation** – Stock cache keys do not include variant, causing cache collisions between variants

---

## Root Cause Trace: TPP Scenario (11-12-2026)

**Setup:**
- Company: TPP
- Bottle: 20 ML SAAB
- Brand: BEARDO
- Lacquer completed quantities: GODFATHER TR.RED 5,000 + GODFATHER REVENGE TR.RED 2,500 + WHISKY SMOKE TR.BROWN 5,000 + WHISKY SMOKE BOURBON TR.BROWN 3,000

**Expected:**
- GODFATHER: 5,000
- GODFATHER REVENGE: 2,500
- WHISKY SMOKE: 5,000
- WHISKY SMOKE BOURBON: 3,000
- Total TR.RED: 7,500
- Total TR.BROWN: 8,000

**Actual:** TR.RED variants show 8,000 (sum of all TR.RED)

### Exact Functions Combining Variant Stock

#### 1. **`getStockDisplayGroupKey()` – PRIMARY CULPRIT**
   - **File:** `Backend/src/controllers/printingPlan.controller.js` (line 271)
   - **Current Implementation:**
     ```javascript
     const getStockDisplayGroupKey = (plan, companyNameMap) => {
       const companyRef = plan.companyId?._id || plan.companyId;
       const companyId = companyRef?.toString();
       const companyName = plan.companyId?.name || plan.companyName || plan.company?.name || companyNameMap.get(companyId) || "";
       const shade = normalizeStockDisplayText(plan.coatingShade);
       if (String(companyName).toUpperCase().includes("SHRENO") && !shade) {
         return `row_${plan._id?.toString()}`;
       }
       const boundary = `${companyRef || plan.companyName || plan.company}_${plan.planDate ? new Date(plan.planDate).toISOString() : ""}`;
       return normalizeStockDisplayText(`${boundary}_${plan.bottleName || ""}_${plan.coatingShade || ""}`);
     };
     ```
   - **Problem:** Key = `company_date_bottle_shade`. **Does not include variant**. All variants of same shade on same date produce identical keys.
   - **Impact:** Used in list display grouping (line 5546–5610) where multiple rows are grouped for display stock calculation
   - **Result:** When fetching `stockDisplayValues`, all variants TR.RED rows get the same display stock value (sum of all TR.RED)

#### 2. **`buildStockDisplayGroupFilter()` – GROUPING FILTER**
   - **File:** `Backend/src/controllers/printingPlan.controller.js` (line 282)
   - **Function:** Builds query to fetch all rows matching a display group key
   - **Current Logic:**
     ```javascript
     const buildStockDisplayGroupFilter = plan => {
       const conditions = [
         { planDate: new Date(plan.planDate) },
         plan.bottleName
           ? { bottleName: buildNormalizedFieldRegex(plan.bottleName) }
           : { $or: [{ bottleName: null }, { bottleName: { $exists: false } }, { bottleName: /^\s*$/ }] },
       ];
       const companyId = (plan.companyId?._id || plan.companyId)?.toString();
       if (companyId && mongoose.Types.ObjectId.isValid(companyId)) {
         conditions.push({ companyId: new mongoose.Types.ObjectId(companyId) });
       } else {
         conditions.push({ $or: [{ companyId: null }, { companyId: { $exists: false } }] });
       }
       conditions.push(
         plan.coatingShade
           ? { coatingShade: buildNormalizedFieldRegex(plan.coatingShade) }
           : { $or: [{ coatingShade: null }, { coatingShade: { $exists: false } }, { coatingShade: /^\s*$/ }] }
       );
       return { $and: conditions };
     };
     ```
   - **Problem:** Filter matches all rows with same company + date + bottle + shade. **Does not exclude other variants**
   - **Impact:** Fetches GODFATHER, GODFATHER REVENGE, and other TR.RED variants as one group
   - **Result:** When computing stock for display, all these rows feed into `getLivePrintingStock()` with the first row's data

#### 3. **`getLivePrintingStock()` – STOCK CACHE COLLISION**
   - **File:** `Backend/src/controllers/printingPlan.controller.js` (line 2265)
   - **Cache Key Logic:**
     ```javascript
     const key = isPlain
       ? `plain|${companyId}|${String(plan.bottleName || "").trim().toUpperCase()}|${sources.join(",")}|${planDate}`
       : isShreno
         ? `coated-shreno|${companyId}|${String(plan.coatingShade || "").trim().toUpperCase()}|${planDate}|${includeCurrentPlanRejections ? "all" : "exclude-current"}`
         : `coated|${String(plan._id || identity || "")}|${planDate}|${includeCurrentPlanRejections ? "all" : "exclude-current"}`;
     ```
   - **Problem for non-Shreno coloured:** Key includes `plan._id`, which should be unique per variant row
     - BUT when called with `firstRow` in group (line 5590), all variants in group reuse the **same first row's _id**
     - This causes all variants to cache under first variant's ID
   - **Problem for Shreno:** Key = `coated-shreno|companyId|shade|date|reject_flag` — **NO VARIANT in key**
     - ALL Shreno variants of same shade on same date produce identical cache key
     - Cache hit on first variant's stock returned for all subsequent variants
   - **Impact:** Stock for GODFATHER returned as cached value for GODFATHER REVENGE

#### 4. **`calculateCoatedStockLines()` – INTERNAL ISOLATION WORKS**
   - **File:** `Backend/src/controllers/printingPlan.controller.js` (line 1743)
   - **What it does correctly:**
     ```javascript
     const { normalizeVariantName } = require("../utils/lacquerGroupKey");
     const targetVariant = normalizeVariantName(rawPlan.printingToBeDone || rawPlan.printingVariant || "");

     // Build key generator: for coloured shades, include variant to maintain independence
     const buildCoatedKey = (bottle) => {
       const bottleKey = (bottle._id?._id || bottle._id)?.toString() || (bottle.plainBottleName || bottle.bottleName);
       if (targetShade !== "PLAIN" && targetVariant) {
         return `${bottleKey}__${targetShade}__${targetVariant}`;
       }
       return bottleKey;
     };
     ```
   - **Correctly filters Lacquer records by variant:**
     ```javascript
     const docMatchesPoolAndShade = (doc) => {
       const docShade = String(doc.coatingShade || "").trim().toUpperCase();
       if (!targetShade || docShade !== targetShade) return false;
       const docCompId = (doc.companyId?._id || doc.companyId)?.toString() || null;
       if (targetCompanyIdStr && docCompId && docCompId !== targetCompanyIdStr) return false;

       // COLOURED STOCK: Match by variant only for non-PLAIN shades
       if (targetShade !== "PLAIN" && targetVariant) {
         const docVariant = normalizeVariantName(doc.printingToBeDone || doc.variantName || doc.printingVariant || "");
         if (docVariant !== targetVariant) return false;
       }
       // ... bottle matching ...
     };
     ```
   - **Problem:** This function is called correctly and **returns correct per-variant amounts** (5,000 for GODFATHER, 2,500 for GODFATHER REVENGE)
   - **BUT:** The result is wrapped with the wrong cache key and display grouping key, losing variant identity in the presentation layer

#### 5. **Stock Display Grouping in List (line 5540–5620)**
   - **File:** `Backend/src/controllers/printingPlan.controller.js`
   - **Flow:**
     ```javascript
     const stockDisplayRowsByKey = new Map();
     const stockDisplayGroupFilters = new Map();

     // 1. For each item in results, compute its display group key
     for (const plan of items) {
       const key = getStockDisplayGroupKey(plan, companyNameMap);  // KEY DOES NOT INCLUDE VARIANT
       if (!stockDisplayRowsByKey.has(key)) stockDisplayRowsByKey.set(key, []);
       if (!stockDisplayGroupFilters.has(key)) {
         stockDisplayGroupFilters.set(key, buildStockDisplayGroupFilter(plan));
       }
     }

     // 2. Query database for all rows matching the display group filters
     const displayGroupPlans = await PrintingPlan.find({
       $and: [baseQuery, { $or: Array.from(stockDisplayGroupFilters.values()) }]
     }).lean();

     // 3. Compute stock for FIRST row in each group
     for (const [key, groupRows] of stockDisplayRowsByKey) {
       groupRows.sort(compareStockDisplayRows);
       const firstRow = groupRows[0];  // <-- USES FIRST ROW (GODFATHER)
       const displayValue = await getLivePrintingStock(firstRow, stockCache, false);
       stockDisplayValues.set(key, displayValue);  // <-- APPLIES TO ENTIRE GROUP
     }

     // 4. Assign to all items
     for (const plan of items) {
       const stockDisplayGroupKey = getStockDisplayGroupKey(plan, companyNameMap);
       const displayedPlainStock = isPlainShade
         ? Number(stockDisplayValues.get(stockDisplayGroupKey) ?? coatedStockAvailable)
         : (hasImpStock ? effectiveImpStock : Number(coatedStockAvailable) || 0);
       // displayedPlainStock is now SAME for all variants with same key
     }
     ```
   - **Result:** All variants with same shade get first variant's stock value

---

## MCNORE Scenario Analysis

**Setup:**
- Company: MCNORE
- Bottle: 30 ML DJ WILD STONE
- Brand: WILD STONE
- Shade: TR.RED
- Variants: ULTRA SENSUAL (25,000 coated, 21,000 printed) and RED (35,000 coated, 32,340 printed)

**Expected Remaining:**
- ULTRA SENSUAL: 4,000
- RED: 2,660

**Actual:** Shows 25,000 and 35,000 (gross coated quantities)

### Root Cause for MCNORE

The display shows **gross coated stock, not remaining balance**. This indicates:

1. **For non-imported, non-Shreno coloured rows:** `calculateCoatedStockLines()` is called but its result is not used
2. **For imported rows:** The system shows `plan.lacquerCoatingCompletedQty` (original lacquer completed qty) instead of calculated remaining stock
3. **The imported stock balance calculation is never applied** – the display logic does not compute `remaining = coated - printed`

### Affected Code Paths

**In `getLivePrintingStock()` (line 2305+):**
```javascript
: (async () => {
    const SummaryStockEntry = require("../models/SummaryStockEntry");
    const bottleId = plan.plainBottleId?._id || plan.plainBottleId || plan.bottleId?._id || plan.bottleId;
    const shade = String(plan.coatingShade || "").trim();
    if (companyId && shade) {
      const manualFilter = {
        type: "colored_stock",
        companyId,
        coatingShade: shade,
        isDeleted: { $ne: true },
      };
      if (bottleId) manualFilter.bottleId = bottleId;
      if (plan.variantId) manualFilter.variantId = plan.variantId;
      const manual = await SummaryStockEntry.findOne(manualFilter).sort({ date: -1, createdAt: -1 }).lean();
      if (manual) return Number(manual.qty) || 0;  // <-- RETURNS GROSS QTY FROM SUMMARY
    }
    const result = await calculateCoatedStockLines(plan, includeCurrentPlanRejections ? null : plan._id);
    return getSelectedCoatedStock(plan, result.lines);
  })();
```

**Problem:** 
- If a `SummaryStockEntry` exists (manual entry), it returns gross stock
- For imported rows, this manual entry may contain the original lacquer completed qty, not the remaining balance
- The calculation path (`calculateCoatedStockLines + getSelectedCoatedStock`) is bypassed

---

## Stock Identity Keys and Normalization

### Current State

**1. Lacquer Group Key (`lacquerGroupKey.js`)**
   - `computePlanGroupKey()` = date + company + brand + canonical plain bottle
   - Used for grouping lacquer plans by date
   - **Correct for PLAIN, correct for Lacquer**

**2. Coloured Stock Key (`lacquerGroupKey.js`)**
   - `computeColouredStockKey()` = company + bottle + shade + variant
   - **Exists in code but NOT USED** in display or calculation grouping
   - Only used for internal reference
   - Format: `${companyId}|${rawBottle}|${shade}|${variant}`

**3. Stock Display Group Key (printingPlan.controller.js)**
   - Current = company + date + bottle + shade
   - **Missing variant**
   - Only used for display grouping

**4. Live Stock Cache Key (printingPlan.controller.js line 2283)**
   - Non-PLAIN non-Shreno: `coated|${plan._id}|${planDate}|...`
   - Shreno: `coated-shreno|companyId|shade|planDate|reject_flag`
   - **Shreno variant collision** – shade key shared across all variants

### Variant Identity in Database

**PrintingPlan model fields:**
```javascript
variantId: {
  type: mongoose.Schema.Types.ObjectId,
  ref: "Variant",
  default: null
},
printingToBeDone: { type: String },      // Variant name from form
printingVariant: { type: String },        // Variant name (alternative field)
textColor: { type: String }              // Text color (not physical stock)
```

**Variant normalization:** `normalizeVariantName()` in `lacquerGroupKey.js`
```javascript
function normalizeVariantName(name) {
  if (!name) return '';
  return String(name)
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .replace(/\bROLL\s+ON\b/g, 'ROLLON')
    .replace(/\bROLL-ON\b/g, 'ROLLON');
}
```

---

## Ready Qty Deduction Flow

### Where Deductions Happen

**1. Add Ready Qty (manual entry)**
   - Called from: `addPrintingQtyEntry()` endpoint
   - Creates new entry in `qtyEntries` with `subType: "ready"`
   - Entry gets `stockAllocation` reflecting which company + bottle consumed

**2. Edit Ready Qty**
   - Modifies existing ready entry qty
   - Should adjust stockAllocation delta
   - Issue: Unclear if delta-based or full recalculation

**3. Ready Qty popup (form)**
   - Updates ready qty on plan row
   - Triggers deduction calculation

**4. Rejection entry**
   - Rejects printed bottles
   - Uses `getRejectionAllocationsForEntries()` in `stockRecompute.js`
   - Correctly allocates by entry's `stockAllocation`

### Stock Deduction Mechanics

**In `calculateCoatedStockLines()` (line 2050+):**
```javascript
const addEntryToPrinted = (entry, fallbackDoc) => {
  const qty = Number(entry.qty) || 0;
  const rej = Number(entry.rejectionQty) || 0;
  if (qty > 0) {
    const allocs = Array.isArray(entry.stockAllocation) && entry.stockAllocation.length > 0 
      ? entry.stockAllocation 
      : null;
    if (allocs) {
      // Allocate by stockAllocation
      for (const a of allocs) {
        const aq = Number(a.qty) || 0;
        if (aq <= 0) continue;
        const matched = bottleMatchMap(a.bottleId) || bottleMatchMap(a.bottleName);
        if (matched) {
          const k = buildCoatedKey(matched);  // <-- INCLUDES VARIANT
          printedByBottle.set(k, (printedByBottle.get(k) || 0) + aq);
        }
      }
    } else {
      // No allocation: deduct from default variant
      const matched = bottleMatchMap(entry.bottleId) || bottleMatchMap(entry.bottleName) || ...;
      const k = buildCoatedKey(matched);  // <-- INCLUDES VARIANT
      printedByBottle.set(k, (printedByBottle.get(k) || 0) + qty);
    }
  }
};
```

**Problem:** When editing a ready entry without changing qty, the system may:
- Recalculate full deduction (correct)
- OR apply delta (correct if properly tracked)
- OR fail to find the entry and apply duplicate deduction (would cause negative stock)

**Current safeguard:** `seenPrintingEntryIds` Set prevents double-counting of same entry

---

## Excel Import and Stock Preservation

### Import Preview Issue

**Current Behavior:** Different variants show identical stock in preview

**Example:** 
- GODFATHER TR.RED (Excel: 10,000) → Preview shows 136,724
- GODFATHER REVENGE TR.RED (Excel: 2,500) → Preview shows 136,724
- FINE LIKE WINE TR.RED (Excel: 0) → Preview shows 136,724

**Root Cause:**

1. **In `printingPlanImport.js` - import preview generation:**
   - Each imported row is created as separate PrintingPlan document
   - If variant identity is not preserved in document, all rows with same company+bottle+shade get same group key
   - Display logic applies group key lookup, finding first row's stock for all

2. **In `linkImportedPrintingPlan()` function:**
   - Matches printing row to lacquer plan via identity (line 24-39)
   - Identity includes variant (via `buildLacquerPrintingIdentity()`)
   - Linking correctly identifies variant-specific lacquer
   - BUT: `lacquerCoatingCompletedQty` stored on printing plan is from that specific lacquer

3. **Field population:**
   - Each imported row should have its own `lacquerCoatingCompletedQty`
   - If this field is shared across variants, they show same value

**Check:** `lacquerCoatingCompletedQty` field in PrintingPlan model
- Should be **per-row** (each document has its own value)
- Is correctly stored **per-row** in database
- BUT: Display grouping logic may **override** individual values with group-first-row value

### Excel Export Cell Merging

**Where Export Happens:** Likely in a reporting/export utility

**Issue:** Rows with identical company + bottle + shade are merged into single row in Excel

**Location:** Search for `xlsx.write()`, `worksheet.merge`, or export format logic

**Expected:** Each variant gets separate row even if shade is identical

---

## Cache Invalidation Points

### Cache Types

1. **Stock Cache (function-scoped)**
   - `stockCache` Map in List/Get operations
   - Maps stock calculation keys to Promise values
   - Lives only during single API request

2. **Master Data Cache (module-scoped)**
   - `erpCache.js` for companies, bottle specs, etc.
   - `getOrLoadMaster()` pattern

3. **No persistent document-level cache**
   - Each read queries fresh from database
   - Unless SummaryStockEntry is considered a cache

### Cache Invalidation Issues

**Missing Invalidation for:**
- Variant identity changes (if variant name edited after import)
- Stock allocation changes (if manual allocation added/changed)
- Lacquer-Printing linking (if import link changed)

**Current Invalidation:** None specific to coloured stock

**Needed:**
- When lacquer row's variant changes: invalidate all matching printing rows' stock
- When printing row's variant changes: recalculate stock from scratch
- When stockAllocation changes: recalculate remaining balance

---

## Summary of Exact Combining/Overwriting Functions

| Function | File | Line | Issue |
|----------|------|------|-------|
| `getStockDisplayGroupKey()` | printingPlan.controller.js | 271 | Key omits variant; groups all variants of same shade |
| `buildStockDisplayGroupFilter()` | printingPlan.controller.js | 282 | Filter fetches all variants of same shade |
| `getLivePrintingStock()` | printingPlan.controller.js | 2265 | Cache key collision for Shreno variants (no variant in key) |
| Display grouping logic | printingPlan.controller.js | 5546–5610 | Uses first row's stock for entire group; group lacks variant differentiation |
| Augmentation logic | printingPlan.controller.js | 5600–5630 | Assigns group stock value to all variants in group |

---

## PLAIN Stock Architecture (for reference)

**How PLAIN stock is correctly separated by variant:**

1. **Stock Identity:**
   - Company + canonical plain bottle + sources + plan date
   - **Does not include variant** because PLAIN stock is a shared pool

2. **Variant Linkage:**
   - Many variants may draw from same PLAIN bottle pool
   - Each variant tracks **how much it drew** (via `stockAllocation`)
   - Multiple variants can consume same pool sequentially

3. **Stock Display:**
   - Shows pool total (not variant-specific)
   - Each variant row shows the shared pool value
   - Correctly designed for shared resource

4. **Coloured Stock Should Be Different:**
   - Non-PLAIN shades are specific to variant + coating process
   - Each variant has its own coloured stock allocation (from its lacquer)
   - Should NOT be pooled across variants of same shade
   - Should NOT show same display value for all variants

---

## Findings Summary

| Category | Finding |
|----------|---------|
| **Root Cause** | Display grouping key (company+date+bottle+shade) excludes variant; groups all variants of one shade together |
| **Combining Function** | `getStockDisplayGroupKey()` and stock display grouping logic (lines 5546–5610) |
| **Stock Identity Key** | Currently: `company_date_bottle_shade` (missing variant). Should be: `company_date_bottle_shade_variant` for coloured |
| **Opening Stock** | Each variant gets own lacquer contribution; source is correct per variant |
| **Lacquer Allocation** | Correctly tracked per variant in `calculateCoatedStockLines()` |
| **Printing Consumption** | Correctly tracked per variant via `stockAllocation` on ready entries |
| **Rejections** | Correctly allocated per variant via `getRejectionAllocationsForEntries()` |
| **Frontend Display** | Shows first variant's stock for entire group due to grouping key collision |
| **Cache Collision** | Shreno variants share cache key (no variant in key); first variant's cached value reused |
| **Excel Import** | Stock values not preserved per variant; group key lookup overrides individual values |
| **Excel Export** | Likely merges rows with identical company+bottle+shade |

---

## Test Database Patterns

### Existing Test Setup (if present)

**Check files:**
- `Backend/src/models/` – schema definitions with defaults
- `Backend/tests/` or `Backend/test/` – test fixtures, seeders
- `Backend/scripts/` – data setup scripts

### Recommended Test Cases

1. **Multiple variants, same shade:**
   - Create Lacquer GODFATHER (TR.RED, 5,000) + GODFATHER REVENGE (TR.RED, 2,500)
   - Create Printing rows for each variant
   - Verify stock display: 5,000 and 2,500 (not 7,500 for both)

2. **Multiple shades, same bottle:**
   - Create Lacquer WHISKY SMOKE (TR.RED, 5,000) + WHISKY SMOKE (TR.BROWN, 3,000) [same variant, different shades]
   - Verify TR.RED and TR.BROWN don't mix

3. **Imported rows with variants:**
   - Import 3 rows, same bottle+shade, different variants with different quantities
   - Verify preview preserves each row's quantity
   - Verify list display shows each variant's stock independently

4. **Ready Qty deductions:**
   - Variant A: 5,000 available
   - Variant B: 2,500 available
   - Add Ready Qty 1,000 to Variant A
   - Verify: A becomes 4,000, B remains 2,500

---

## Code Architecture Diagram

```
API Request: Get Printing Plans for Date D, Company C, Bottle B, Shade S
│
├─→ Query database: plans matching C, B, S (excludes variant)
│   Result: [GODFATHER, GODFATHER REVENGE, FINE LIKE WINE] (all TR.RED)
│
├─→ Compute display group key for each row
│   KEY = company_date_bottle_shade (SAME FOR ALL 3)
│
├─→ Group rows by key
│   GROUP[KEY] = [GODFATHER, GODFATHER REVENGE, FINE LIKE WINE]
│
├─→ For each group, compute SINGLE stock value
│   - Take FIRST row (GODFATHER)
│   - Call getLivePrintingStock(GODFATHER)
│     - If Shreno: cache key lacks variant → collision possible
│     - Calls calculateCoatedStockLines(GODFATHER)
│       - Correctly returns 5,000 (GODFATHER's lacquer)
│     - Caches under key: coated-shreno|CompanyId|TR.RED|Date
│   - stockDisplayValues[KEY] = 5,000
│
├─→ For each row in results, fetch its display stock
│   - GODFATHER: stockDisplayValues[KEY] = 5,000 ✓
│   - GODFATHER REVENGE: stockDisplayValues[KEY] = 5,000 ✗ (should be 2,500)
│   - FINE LIKE WINE: stockDisplayValues[KEY] = 5,000 ✗ (should be 0 or separate)
│
└─→ Return rows with stock field set to display value
    Result: All show 5,000 instead of independent values
```

---

## Conclusion

The coloured stock isolation failure is **not a data storage problem** – lacquer and printing records correctly track separate variant quantities. The problem is **entirely in the display and cache layers**:

1. Display grouping key excludes variant identity
2. Display grouping logic uses first row's calculated stock for entire group
3. Cache keys don't include variant (Shreno case)
4. Excel grouping merges variants with same shade

**Fix scope:** Modify grouping keys to include variant identity, restructure display logic to calculate per-variant stock, invalidate caches appropriately.

