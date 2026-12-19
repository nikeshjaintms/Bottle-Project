# Printing Stock Calculation Investigation Plan

## Task Summary
When a user sets a manual colored stock value M in the Edit page (via PUT /api/printing-plan/:id/colored-stock), subsequent quantity entries from list-page popups (PrintingQuantityModals) do NOT reduce the displayed stock. The stock should decrease by printed qty and rejected qty, then increase by the adjustment M.

## Root Cause (Preliminary)
The `updateColoredStock` endpoint (line 7217 in printingPlan.controller.js) correctly calculates and stores `stockAdjustmentQty` in the database. However, **the `addPrintingQtyEntry` function does NOT use `stockAdjustmentQty` when checking or computing stock availability for colored (non-PLAIN) rows**. The adjustment is only applied during the initial list load (`getPlans` serializer), but not during popup quantity entry validation and processing.

## Investigation Phases

### Phase 1: Trace - Which Functions Compute Stock? (Read-Only)

**Key Files to Examine:**
1. **Backend - Stock Calculation:**
   - `printingPlan.controller.js` - Main controller with all stock logic
   - `printingPlanStockDisplay.js` - Utility for stock display (unused for adjustment)
   - `stockRecompute.js` (utils) - If it handles lacquer/plain stock

2. **Backend - Endpoints:**
   - PUT `/printing-plan/:id/colored-stock` (line 7217) - **Sets stockAdjustmentQty** ✓
   - POST `/printing-plan/:id/add-ready-qty` → `addPrintingQtyEntry` (line 1204) - **May not use adjustment** ✗
   - GET `/printing-plan/:id` → `serializePrintingPlan` - Shows stock with adjustment
   - GET `/printing-plans` → `getPlans` (line 3800) - Shows list with adjustment

3. **Frontend - Stock Display & Entry:**
   - `EditPrintingPlan.jsx` (line 1726) - `saveColoredStock` - Sends qty to backend
   - `PrintingQuantityModals.jsx` (line ~1) - Popup that enters printed/rejected qty
   - `printingPlanCalcs.js` - Utility for stock calculations (frontend)

**Fields Involved:**
- `stockAdjustmentQty`: Manual adjustment stored after user edit (can be null)
- `importedStock`: Legacy field, old imported balance (deprecated for new adjustments)
- `plainBottleStock`: Display field for plain bottles
- `coatedStockAvailable`: Display field for colored bottles
- `producedQty`: Total printed quantity
- `qtyEntries`: Array of printed/rejected entries
- `readyRejectionQty`: Computed total rejected qty from qtyEntries
- `lacquerCoatingCompletedQty`: From parent lacquer plan (live calculation)

**Stock Formula (Expected):**
- For colored row WITH stockAdjustmentQty:
  - Available = lacquerCoatingCompletedQty + stockAdjustmentQty - producedQty - readyRejectionQty (never below 0)
- For colored row WITHOUT stockAdjustmentQty:
  - Available = lacquerCoatingCompletedQty - producedQty - readyRejectionQty (never below 0)
- For colored row WITH importedStock (legacy, no adjustment):
  - Available = importedStock - producedQty - readyRejectionQty (never below 0)

### Phase 2: Reproduce - Verify the Bug on Real Data

**Preconditions:**
1. Set up test database (clone of shayona-production)
2. Find or create test rows of each type:
   - Type A: `stockAdjustmentQty` present (new manual adjustment)
   - Type B: `importedStock` present, no `stockAdjustmentQty` (legacy)
   - Type C: Neither (pure lacquer-based)

**Steps for Each Row Type:**
1. Open Edit page
2. Enter stockAdjustmentQty = 10000 (or similar)
3. Save → verify backend stores it
4. Open list page → open popup for that row
5. Check popup's "available" field (should include adjustment)
6. Add printed qty 1000 → save
7. Check:
   - Database: `producedQty` should increase by 1000
   - List view: stock should be 10000 - 1000 = 9000
   - Edit page: stock should be 9000
   - Popup "available": should show 9000
8. Add rejected 100 → save
9. Check all three views: stock should be 9000 - 100 = 8900
10. Subtract 500 (negative entry) → save
11. Check all three views: stock should be 8900 + 500 = 9400

**Expected vs. Actual Comparison:**
- Record which row type fails at which step
- Note if "available" in popup is wrong

### Phase 3: Identify the Bug Location

**Hypothesis:** `addPrintingQtyEntry` function (line 1204) does not apply `stockAdjustmentQty` when:
1. Validating that popup qty does not exceed available stock (line ~1680)
2. Computing the response "available" field for display

**Key Code Lines to Check:**
- Line 1680: `const availableWithoutPlan = await calculateCoatedStock(plan, plan._id);` - **Does NOT pass adjustment**
- Line 1613: `const hasStockAdjustment = !isPlainShade && getPrintingStockAdjustmentQty(plan) !== null;` - **Recognized but not used**
- Line 1204-1700: **Entire `addPrintingQtyEntry` function** - must check if `getPrintingStockWithAdjustment` is called

**Compare with Working Path:**
- Line 2834: `getPrintingStockAdjustmentQty(plan)` - Defined ✓
- Line 2842: `getPrintingStockWithAdjustment(plan, stockResult)` - Applied in list ✓
- Line 1204+: **NOT applied in popup save** ✗

### Phase 4: Fix Strategy

**Two Scenarios:**

**Scenario A: Bug is in `addPrintingQtyEntry` validation**
- Locate where `calculateCoatedStock` is called (line ~1680)
- Wrap result with `getPrintingStockWithAdjustment(plan, calculatedStock)` before validation
- Apply same fix to rejection qty validation

**Scenario B: Bug is in response serialization**
- After saving entry, `serializePrintingPlan` should already apply adjustment
- If not, add adjustment application before returning response

**Fix Verification:**
- Retest all 4 steps (add printed, add rejected, subtract, lacquer addition)
- Verify 4 row types (A, B, C, plus sibling)
- Verify no regression: existing rows without adjustment still work
- Verify Excel import rows behavior unchanged

### Phase 5: Tests (Real Browser with Playwright)

**T1:** Row type A: M=10000; +1000→9000; +100 rej→8900; -500→9400 (all three screens)
**T2:** Row type B before/after conversion script (if applicable)
**T3:** Row type C: no adjustment (should behave as before)
**T4:** Lacquer popup +1000 on top of above → +1000
**T5:** Popup refuses qty > available (try available + 1)
**T6:** Reload page & server restart → numbers unchanged
**T7:** Sibling variant unchanged (variance test)
**T8:** 10 existing rows: compare before/after (expect 0 differences)
**T9:** No HTTP 400+ errors in console

---

## Deliverables

This plan will generate:
1. **Step 1 Summary:** Table of functions, fields read, adjustment inclusion
2. **Step 2 Findings:** Which row type fails, real example (company, bottle, variant, shade, M value, error)
3. **Step 3 Fix:** Files changed, lines changed, root cause sentence
4. **Step 4-9 Test Results:** Pass/fail table with real numbers
5. **NOT TESTED List:** Any step that cannot run in this environment

---

## Critical Constraints
- Never edit Backend\.env or print MONGO_URI
- Use mongodb://localhost:27017 as read-only; clone to fresh DB
- Run Backend on free port (never 5000); start with shell variables
- PowerShell 5.1 only (no &&, grep, head)
- Real headless Playwright (no fake)
- Scripts in $env:TEMP only
- Copy files to $env:TEMP\backup-popup-stock\ before editing
- No git commands
- Mark anything not run as NOT TESTED
